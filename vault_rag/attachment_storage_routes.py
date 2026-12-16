"""Authenticated local UI routes for configured attachment sources.

Only this management interface accepts storage configuration. MCP file tools
receive asset identities and byte ranges, never server credentials or URLs.
"""
from __future__ import annotations

import asyncio
import copy
import hashlib
import json
import re
import sqlite3
import threading
import uuid
from urllib.parse import quote, urlsplit

from fastapi import APIRouter, Request
from starlette.responses import JSONResponse, Response, StreamingResponse

from vault_rag.attachment_policy import DEFAULT_EXTENSIONS
from vault_rag.local_state import ConflictError
from vault_rag.managed_attachment_scope import ReviewProblem
from vault_rag.remote_webdav import RemoteStorageError, validate_source, is_private_http_host
from vault_rag.http_cache import conditional_file


async def _review_call(operation, *args, **kwargs):
    """Never return absolute local paths, URLs or raw exception strings."""
    try:
        return await asyncio.to_thread(operation, *args, **kwargs)
    except ReviewProblem as exc:
        problem = exc
    except PermissionError:
        problem = ReviewProblem('access', 403)
    except TimeoutError:
        problem = ReviewProblem('timeout', 504)
    except (InterruptedError, sqlite3.OperationalError):
        problem = ReviewProblem('busy', 503)
    except OSError:
        problem = ReviewProblem('scan')
    except ConflictError:
        problem = ReviewProblem('changed', 409)
    except ValueError:
        # Configuration errors are identified at the source. Never advise
        # re-saving a working server for an unrelated local review failure.
        problem = ReviewProblem('review')
    detail = {'kind': problem.kind, 'line': problem.line}
    if problem.kind == 'project' and problem.project:
        detail['project'] = problem.project
    return JSONResponse({'error': 'Original review did not complete', 'error_code': 'original_review',
                         'review': detail}, status_code=problem.status)


def storage_id(value):
    try:
        return uuid.UUID(str(value)).hex
    except (ValueError, TypeError, AttributeError):
        raise ValueError('Invalid attachment storage ID') from None


def public_settings(remote, root=None):
    result = remote.status(root)
    profiles = []
    for source in result['sources']:
        profiles.append({
            'storage_id':source['id'], 'type':source.get('type','webdav'), 'name':source.get('name',''),
            'base_url':source['base_url'], 'remote_root':source.get('remote_root',''),
            'upload_directory':source.get('upload_directory','Incoming'),
            'metadata_directory':source.get('metadata_directory','Incoming/LeafLoomCatalog/v1'),
            'username':source.get('username',''), 'enabled':source.get('enabled',True),
            'connection_hint':source.get('connection_hint','direct'),
            'scan_roots':source.get('scan_roots',['']), 'scan_paused':source.get('scan_paused',False),
            'membership_mode':source.get('membership_mode', source.get('connection',{}).get('membership_mode','discover')),
            'password_saved':source.get('password_saved',False),
            'connection':source.get('connection',{'state':'unconfigured'}),
        })
    pending = sum(count for state,count in result.get('jobs',{}).items()
                  if state not in {'completed','cancelled','planned'})
    return dict(root=result['root'], revision=result['revision'], storages=profiles,
                allowed_extensions=result['allowed_extensions'], default_extensions=list(DEFAULT_EXTENSIONS),
                default_storage_id=result['default_source'], cache_limit_bytes=result['cache_max_bytes'],
                outbox_limit_bytes=result['outbox_max_bytes'], cache=result['cache'],
                outbox={**result['outbox'],'pending':pending})


def save_settings(remote, body):
    if not isinstance(body,dict) or set(body)-{'root','revision','storages','default_storage_id','cache_limit_bytes','outbox_limit_bytes','allowed_extensions'}:
        raise ValueError('Unsupported attachment storage setting')
    root = body.get('root')
    if not isinstance(root,str) or not root:raise ValueError('Select a connected folder')
    profiles = body.get('storages')
    if not isinstance(profiles,list) or len(profiles)>32:raise ValueError('Invalid attachment sources')
    sources = []
    allowed = {'type','storage_id','name','base_url','remote_root','upload_directory','metadata_directory','username','connection_hint','enabled','scan_roots','scan_paused','membership_mode'}
    existing={source['id']:source for source in remote._settings(root)['sources']}
    for source in profiles:
        if not isinstance(source,dict) or set(source)-allowed:raise ValueError('Unsupported attachment source setting')
        key = storage_id(source.get('storage_id'))
        value = {key:value for key,value in source.items() if key!='storage_id'}
        if 'metadata_directory' not in value and key in existing:
            value['metadata_directory']=validate_source(existing[key])['metadata_directory']
        old=existing.get(key,{})
        for field in ('remote_root','upload_directory','connection_hint','scan_roots','scan_paused','membership_mode'):
            if field not in value and field in old:value[field]=old[field]
        address=value.get('base_url','')
        protocol='smb' if address.startswith(('smb://','\\\\')) else 'webdav'
        value.update(id=key,type=protocol,secret_ref='attachment:'+key)
        try:
            address = urlsplit(value.get('base_url',''))
            value['allow_private_http'] = address.scheme=='http' and is_private_http_host(address.hostname)
        except (ValueError, TypeError):
            value['allow_private_http'] = False
        sources.append(value)
    default = body.get('default_storage_id','local')
    if default!='local':default=storage_id(default)
    policy = {'allowed_extensions': body['allowed_extensions']} if 'allowed_extensions' in body else {}
    remote.save(root,dict(sources=sources,default_source=default,**policy,
        cache_max_bytes=body.get('cache_limit_bytes',2*1024**3),
        outbox_max_bytes=body.get('outbox_limit_bytes',10*1024**3)),body.get('revision'))
    return public_settings(remote,root)


def replace_credentials(remote, body):
    """Validate the complete update before changing the in-memory credential map."""
    if not isinstance(body,dict) or set(body)-{'replace','entries','sync_sequence'} or not isinstance(body.get('entries'),dict):
        raise ValueError('Invalid attachment credentials')
    if type(body.get('replace',False)) is not bool or len(body['entries'])>1024:
        raise ValueError('Invalid attachment credentials')
    sequence=body.get('sync_sequence')
    if sequence is not None and (type(sequence)is not int or not 1<=sequence<=2**53-1 or body.get('replace')is not True):
        raise ValueError('Invalid attachment credential sequence')
    try:
        names={source['id']:source.get('username','') for source in remote._settings()['sources']}
    except (ValueError,FileNotFoundError):
        names={}
    with remote.lock:
        # A timed-out desktop POST can still reach this lock after a newer save
        # or clear. Never let that late snapshot restore a superseded password.
        if sequence is not None and sequence<=getattr(remote,'desktop_credential_sequence',0):
            return {'ok':True,'password_saved':bool(remote.credentials),'superseded':True}
        current={} if body.get('replace') else copy.copy(remote.credentials)
        for key,value in body['entries'].items():
            key=storage_id(key)
            if value is None:
                current.pop(key,None);continue
            if (not isinstance(value,dict) or set(value)-{'password','revision'} or
                    not isinstance(value.get('password'),str) or not value['password'] or
                    '\0' in value['password'] or
                    len(value['password'].encode('utf-8'))>4096 or
                    not isinstance(value.get('revision'),str) or
                    not re.fullmatch(r'[A-Za-z0-9_-]{1,128}',value['revision'])):
                raise ValueError('Invalid attachment credentials')
            current[key]=(names.get(key,''),value['password'],value['revision'],'local')
        entries=[dict(source_id=key,username=value[0],password=value[1],revision=value[2],owner=value[3])
                 for key,value in current.items()]
        remote.replace_credentials(entries)
        if sequence is not None:remote.desktop_credential_sequence=sequence
    return {'ok':True,'password_saved':bool(current)}


def public_job(value):
    result=dict(value)
    result['job_id']='remote:'+result['id']
    transfer=result.pop('transfer',None) or {}
    result.pop('_speed_marks',None);result.pop('_transfer_saved_at',None)
    if result.get('kind')=='upload':
        result['remote_saved']=result.get('state')=='completed'
        result['pending']=not result['remote_saved']
        if result.get('requested_path'):result['path']=result['requested_path']
    if result.get('kind')=='migration':
        items=result.get('items',[])
        released=sum(item.get('size',0) for item in items if item.get('state')=='released')
        current=next((item for item in items if item.get('state') in {'uploading','mapped','releasing'}),None)
        file_total=transfer.get('file_bytes_total') or ((current or {}).get('size',0) if result.get('state')=='running' else 0)
        file_done=transfer.get('file_bytes_done',0) if result.get('state')=='running' else 0
        if current and current.get('state') in {'mapped','releasing'}:file_done=file_total or current.get('size',0)
        result['summary']={'files':len(items),'bytes':result.get('total_bytes',0)}
        result['progress']={'done':result.get('completed',0),'total':len(items),
                            'bytes_done':transfer.get('bytes_done',released),
                            'bytes_total':transfer.get('bytes_total',result.get('total_bytes',0)),
                            'speed_bps':transfer.get('speed_bps',0) if result.get('state')=='running' else 0,
                            'file_bytes_done':file_done,'file_bytes_total':file_total,
                            'phase':transfer.get('phase','') if result.get('state')=='running' else ''}
    return result


class _CacheReadResponse(Response):
    def __init__(self,response,release):
        super().__init__(status_code=response.status_code,headers=dict(response.headers))
        self.response,self.release=response,release

    async def __call__(self,scope,receive,send):
        try:await self.response(scope,receive,send)
        finally:self.release()


async def remote_media(remote, request, item, root, download=False):
    try:
        if download:return await _remote_media(remote,request,item,root,download=True)
        release=await asyncio.to_thread(remote.acquire_cache_read,root,item['asset_id'])
        try:return _CacheReadResponse(await _remote_media(remote,request,item,root),release)
        except BaseException:
            release()
            raise
    except RemoteStorageError as error:
        if error.code=='remote_not_found':raise RemoteStorageError('remote_asset_missing','missing') from None
        raise


async def _remote_media(remote, request, item, root, download=False, _retried=False):
    """Serve existing LeafLoom URLs without exposing a NAS URL to the browser."""
    if item.get('state')=='missing':raise RemoteStorageError('remote_asset_missing','missing')
    settings=remote._settings(root)
    name=item.get('name') or item['path'].rsplit('/',1)[-1]
    # A remote server controls both names and MIME metadata. All remote inline
    # responses receive a sandbox so mislabeled active content cannot inherit
    # the management interface's origin or run scripts.
    sandbox={'Content-Security-Policy':"sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:;",
             'X-Content-Type-Options':'nosniff'}
    mime=item.get('mime') or 'application/octet-stream'
    if not re.fullmatch(r'[\w.+-]+/[\w.+-]+',mime):mime='application/octet-stream'
    size=int(item['size'])
    if size<=min(settings['cache_max_bytes'],64*1024*1024) or item.get('state')=='pending':
        target=await asyncio.to_thread(remote.materialize,root,asset_id=item['asset_id'],cache_first=not download)
        return conditional_file(target,request,headers=sandbox,identity=root+item['asset_id'],
            filename=name,media_type=mime,
            content_disposition_type='attachment' if download else 'inline')
    identity=[root,item['asset_id'],item.get('etag'),item.get('mtime'),size]
    # Preserve existing validators until the first confirmed missing transition.
    # A recreated object can reuse size/time/ETag while containing new bytes.
    if item.get('content_generation',0):identity.append(item['content_generation'])
    version=json.dumps(identity,sort_keys=True)
    etag='"'+hashlib.sha256(version.encode()).hexdigest()+'"'
    headers={'ETag':etag,'Accept-Ranges':'bytes','Cache-Control':'private, no-cache',**sandbox}
    headers['Content-Disposition']=('attachment' if download else 'inline')+"; filename*=utf-8''"+quote(name,safe='')
    start,end,status=0,max(0,size-1),200
    selected=request.headers.get('range','')
    if selected and request.headers.get('if-range',etag)==etag:
        match=re.fullmatch(r'bytes=(\d*)-(\d*)',selected)
        try:
            if not match or not any(match.groups()) or not size:raise ValueError()
            first,last=match.groups()
            if first:
                start=int(first);end=min(size-1,int(last)) if last else size-1
            else:
                suffix=int(last)
                if suffix<=0:raise ValueError()
                start=max(0,size-suffix);end=size-1
            if start>=size or start>end:raise ValueError()
        except ValueError:
            return Response(status_code=416,headers={**headers,'Content-Range':'bytes */'+str(size)})
        status=206;headers['Content-Range']=f'bytes {start}-{end}/{size}'
    headers['Content-Length']=str(end-start+1 if size else 0)
    block=8*1024*1024
    first_end=min(end,start+block-1)
    first,current=await asyncio.to_thread(remote.read_range,root,asset_id=item['asset_id'],start=start,end=first_end,cache_first=not download)
    # A listing may omit ETag or lag behind the server. read_range revalidates
    # uncached bytes before returning them; build browser validators and Range
    # headers from that same version, including when returning a 304.
    if (any(current.get(key)!=item.get(key) for key in ('size','etag','mtime','mime')) or
            current.get('content_generation',0)!=item.get('content_generation',0)):
        if _retried:raise ConflictError('Attachment changed while opening')
        return await _remote_media(remote,request,current,root,download,_retried=True)
    if len(first)!=(first_end-start+1 if size else 0) or current['size']!=size:
        raise ConflictError('Attachment changed while opening')
    if etag in [tag.strip() for tag in request.headers.get('if-none-match','').split(',')]:
        return Response(status_code=304,headers=headers)
    def stream():
        yield first
        position=first_end+1
        while position<=end:
            last=min(end,position+block-1)
            chunk,metadata=remote.read_range(root,asset_id=item['asset_id'],start=position,end=last,cache_first=not download)
            if (len(chunk)!=last-position+1 or metadata['size']!=size or
                    metadata.get('etag')!=current.get('etag') or metadata.get('mtime')!=current.get('mtime') or
                    metadata.get('content_generation',0)!=current.get('content_generation',0)):
                raise ConflictError('Attachment changed while reading')
            yield chunk;position=last+1
    return StreamingResponse(stream(),status_code=status,headers=headers,media_type=mime)


def attachment_storage_router(remote, runtime, workspace):
    router=APIRouter()
    workers={}

    @router.get('/api/attachments/storage')
    async def settings(root:str=''):
        return await asyncio.to_thread(public_settings,remote,root or None)

    @router.put('/api/attachments/storage')
    async def save(request:Request):
        value=await asyncio.to_thread(save_settings,remote,await request.json())
        runtime.publish('attachment-policy',[])
        return value

    @router.post('/api/attachments/storage/credentials')
    async def credentials(request:Request):
        try:return await asyncio.to_thread(replace_credentials,remote,await request.json())
        except (ValueError,TypeError):raise ValueError('Invalid attachment credentials') from None

    @router.post('/api/attachments/storage/test')
    async def test(request:Request):
        body=await request.json()
        return await asyncio.to_thread(remote.test,body['root'],storage_id(body['storage_id']))

    @router.post('/api/attachments/storage/scan-pause')
    async def pause_scan(request:Request):
        body=await request.json()
        if type(body.get('paused'))is not bool:raise ValueError('Invalid automatic scan setting')
        return await asyncio.to_thread(remote.pause_scan,body['root'],storage_id(body['storage_id']),body['paused'])

    @router.post('/api/attachments/storage/scan')
    async def scan(request:Request):
        body=await request.json()
        force_full=body.get('force_full',False)
        if type(force_full)is not bool:raise ValueError('Invalid attachment scan mode')
        return await asyncio.to_thread(remote.start_scan,body['root'],storage_id(body['storage_id']),force_full=force_full)

    @router.get('/api/attachments/storage/automation')
    async def automatic_status(root: str, summary: bool = False):
        return await _review_call(remote.managed.status, root, summary_only=summary)

    @router.get('/api/attachments/storage/automation/preview')
    async def preview_source(request: Request, root: str, token: str):
        path, mime, release = await asyncio.to_thread(remote.managed.posters.source, root, token)
        try:
            response = conditional_file(path, request, media_type=mime, headers={
                'Content-Security-Policy': "sandbox; default-src 'none'",
                'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
            })
            return _CacheReadResponse(response, release)
        except BaseException:
            release()
            raise

    @router.post('/api/attachments/storage/automation')
    async def automatic_action(request: Request):
        body = await request.json()
        if not isinstance(body, dict):
            raise ValueError('Invalid original transfer request')
        action, root = body.get('action'), body.get('root')
        keys = set(body) - {'action', 'root'}
        if action == 'diagnose' and keys == {'path'}:
            return await _review_call(remote.managed.diagnose, root, body['path'])
        if action == 'preview' and keys == {'folders', 'storage_id'}:
            return await _review_call(remote.managed.preview, root, body['folders'], storage_id(body['storage_id']))
        if action == 'claim-preview' and not keys:
            return await asyncio.to_thread(remote.managed.posters.claim, root)
        if action == 'finish-preview' and keys == {'token', 'image'}:
            return await asyncio.to_thread(remote.managed.posters.finish, root, body['token'], body['image'])
        if (action == 'enable' and keys - {'media'} == {'token', 'include_existing', 'cleanup', 'days', 'batch', 'confirmed'}
                and body.get('confirmed') is True):
            return await _review_call(remote.managed.enable, root, body['token'], body['include_existing'],
                                      body['cleanup'], body['days'], body['batch'], media=body.get('media', False))
        if action in ('stop', 'check', 'retry') and keys == {'revision'}:
            return await _review_call(remote.managed.action, root, body['revision'], action)
        raise ValueError('Preview and explicitly confirm the original transfer policy')

    @router.get('/api/attachments/storage/inventory')
    async def inventory_page(root:str, storage_id:str, after:str=''):
        from vault_rag.attachment_verification import inventory
        return await asyncio.to_thread(inventory,remote,root,storage_id,after)

    @router.post('/api/attachments/storage/verify')
    async def verify(request:Request):
        from vault_rag.attachment_verification import verify_original
        body=await request.json()
        if not isinstance(body,dict) or set(body)-{'root','storage_id','path','sha256'}:
            raise ValueError('Invalid attachment verification request')
        cancel=threading.Event()
        task=asyncio.create_task(asyncio.to_thread(
            verify_original,remote,body.get('root'),storage_id(body.get('storage_id')),
            body.get('path'),body.get('sha256',''),cancelled=cancel))
        try:
            while not task.done():
                await asyncio.wait({task},timeout=.2)
                if not task.done() and await request.is_disconnected():
                    cancel.set()
            return await task
        finally:
            cancel.set()

    @router.post('/api/attachments/storage/references')
    async def sync_references(request:Request):
        from vault_rag.attachment_server_references import sync
        body=await request.json()
        return await asyncio.to_thread(sync,remote,body['root'],storage_id(body['storage_id']))

    @router.post('/api/attachments/storage/catalog')
    async def sync_catalog(request:Request):
        body=await request.json()
        publish_local=body.get('publish_local',True)
        if type(publish_local) is not bool:raise ValueError('Invalid catalog sync setting')
        return await asyncio.to_thread(remote.start_catalog_sync,body['root'],storage_id(body['storage_id']),publish_local=publish_local)

    @router.post('/api/attachments/storage/catalog-import')
    async def import_catalog(request:Request):
        body=await request.json()
        return await asyncio.to_thread(remote.start_catalog_import,body['root'],storage_id(body['storage_id']))

    @router.post('/api/attachments/storage/membership-mode')
    async def membership_mode(request:Request):
        from vault_rag.attachment_server_catalog import set_membership_mode
        body=await request.json()
        mode=body.get('membership_mode')
        if mode not in {'discover','app_only'}:raise ValueError('Invalid attachment membership mode')
        return await asyncio.to_thread(set_membership_mode,remote,body['root'],storage_id(body['storage_id']),mode)

    @router.post('/api/attachments/cache/clear')
    async def clear(request:Request):
        body=await request.json()
        await asyncio.to_thread(remote.clear_cache,body['root'])
        return await asyncio.to_thread(public_settings,remote,body['root'])

    @router.post('/api/attachments/cache')
    async def ensure_cache(request:Request):
        """Materialize selected remote attachments into the vault cache."""
        body=await request.json()
        root=body['root']
        paths=body.get('paths') or []
        if not isinstance(paths,list) or not 1<=len(paths)<=100 or any(not isinstance(p,str) for p in paths):
            raise ValueError('Select between 1 and 100 attachments')
        items=[]
        for path in paths:
            item=await asyncio.to_thread(remote.stat,root,path=path)
            if item.get('storage_id',item.get('source_id','local'))=='local':
                items.append(item);continue
            await asyncio.to_thread(remote.materialize,root,path=path,asset_id=item.get('asset_id',''))
            items.append(await asyncio.to_thread(remote.stat,root,path=path))
        return {'items':items}

    @router.post('/api/attachments/cache')
    async def cache(request:Request):
        """Materialize selected remote attachments into the vault disk cache."""
        body=await request.json()
        root=body['root']
        paths=body.get('paths')
        if not isinstance(paths,list) or not 1<=len(paths)<=100 or any(not isinstance(p,str) for p in paths):
            raise ValueError('Select between 1 and 100 attachments')
        items=[]
        for path in paths:
            target=await asyncio.to_thread(remote.materialize,root,path)
            detail=await asyncio.to_thread(workspace.details,root,path)
            items.append(detail)
            # Touch the path so callers can assert the cache file exists without
            # exposing absolute filesystem locations to the UI.
            if not target.is_file():
                raise FileNotFoundError('Attachment cache is unavailable')
        runtime.publish('files',list(paths))
        return {'items':items}

    @router.patch('/api/attachments/metadata')
    async def metadata(request:Request):
        body=await request.json()
        root=body['root'];path=body.get('path','');asset_id=body.get('asset_id','')
        if bool(path)==bool(asset_id):raise ValueError('Select exactly one attachment path or asset ID')
        if not body.get('metadata_revision'):raise ConflictError('Read the current attachment metadata before updating')
        patch={key:body[key] for key in ('tags','category','description') if key in body}
        value=await asyncio.to_thread(remote.update_metadata,root,path,patch,body['metadata_revision'],asset_id=asset_id)
        runtime.publish('files',[value['path']])
        return await asyncio.to_thread(workspace.details,root,value['path'])

    @router.get('/api/attachments/storage/jobs')
    async def jobs(root:str):
        return {'jobs':[public_job(job) for job in await asyncio.to_thread(remote.jobs,root,owner='local')]}

    @router.get('/api/attachments/storage/jobs/{key}')
    async def job(key:str,root:str):
        if key.startswith('remote:'):key=key[7:]
        return public_job(await asyncio.to_thread(remote.job,root,key))

    @router.post('/api/attachments/storage/migrations')
    async def migration(request:Request):
        body=await request.json()
        value=await asyncio.to_thread(remote.migration_plan,body['root'],storage_id(body['storage_id']),body.get('paths'))
        return public_job(value)

    @router.post('/api/attachments/storage/jobs/{key}/{action}')
    async def operation(request:Request,key:str,action:str):
        if key.startswith('remote:'):key=key[7:]
        body=await request.json();root=body['root']
        value=await asyncio.to_thread(remote.job,root,key)
        if action not in {'execute','resume','cancel'}:raise ValueError('Invalid attachment job action')
        if action!='cancel' and body.get('confirm') is not True:raise ValueError('Confirm the reviewed attachment operation')
        if value['kind']=='migration' and action!='cancel':
            remote._root(root)
            if value.get('blockers'):raise ConflictError('Resolve project dependency blockers before migration')
            if key in workers and workers[key].is_alive():return public_job(value)
            value=await asyncio.to_thread(remote.job,root,key,'resume')
            def run():
                try:remote.migrate(root,key)
                finally:runtime.publish('files',[])
            thread=threading.Thread(target=run,daemon=True,name='attachment-migration-'+key[:8])
            workers[key]=thread;thread.start()
            return public_job({**value,'state':'queued'})
        return public_job(await asyncio.to_thread(remote.job,root,key,'resume' if action=='execute' else action))

    return router
