import {WorkspaceHeading} from './workspace-heading';
import {useCallback,useEffect,useRef,useState} from 'react';
import {Archive,ArrowDownUp,ArrowLeft,ArrowRight,Check,CheckCircle2,ChevronDown,Download,Expand,File,FileText,Film,Folder,FolderInput,Grid2X2,Image as ImageIcon,Info,LayoutList,Loader2,Music,Paperclip,PanelRight,Pencil,RefreshCw,Search,ShieldCheck,Sparkles,Trash2,Upload,X,ZoomIn,ZoomOut} from 'lucide-react';
import {api,csrf,invalidate,media} from './api';
import {Diagnostic,t,useLocale} from './i18n';
import {Modal} from './ui';
import {VideoPlayer,AudioPlayer,PdfPreview} from './media';
import {DirectoryTree} from './tree';
import {AttachmentMetadataEditor} from './attachment-metadata';
import {AttachmentServerRefresh} from './attachment-server-refresh';
import {AttachmentGroupBar,GroupMembership,useAttachmentGroups} from './attachment-groups';
import './attachments.css';

type Item={path:string,name:string,size:number,mtime:number,mime:string,has_thumbnail?:boolean,asset_id?:string,storage_id?:string,source?:'local'|'remote',cache_state?:'none'|'partial'|'complete',tags?:string[],category?:string,description?:string,cover_id?:string,attachment_uid?:string,personal_metadata?:{tags?:string[],category?:string,description?:string},official_metadata?:{title?:string,summary_zh?:string,description?:string,url?:string,publisher?:string,compatibility?:string|unknown[]|Record<string,unknown>},metadata_revision?:string|number,capabilities?:{rename:boolean,move:boolean,trash:boolean}};
type Page={result_summary?:{files:number,bytes:number,kinds:Record<string,number>,by_source?:{local:{files:number,bytes:number},remote:{files:number,bytes:number}}},items:Item[],cursor:string|null,total:number,warning?:string,warning_detail?:string,storages?:{storage_id:string,name:string,enabled:boolean}[],summary:{files:number,bytes:number,kinds:Record<string,number>,by_source?:{local:{files:number,bytes:number},remote:{files:number,bytes:number}}}};
type Index={allowed_extensions?:string[],state:string,usable:boolean,storage_mode?:string,default_storage_id?:string,local_index?:{state:string,usable:boolean,error?:string,progress?:{done:number},last_scanned_at?:number},folder?:string,error?:string,progress?:{done:number}};
type Job={id:string,root:string,kind?:string,state:string,phase?:string,stage?:string,destination:string,created_at:number,error?:string,progress?:{done:number,total:number},summary?:{files:number,bytes:number,notes:number,excluded?:number,blockers?:number},moves?:{source:string,destination:string,size:number}[],blockers?:{path:string,reason:string}[],exclusions?:{path:string,reason:string}[],references?:string[],results?:{path:string,state:string}[]};
type Detail=Item&{protected:boolean};
type UploadItem={id:string,file:globalThis.File,progress:number,state:'pending'|'uploading'|'waiting'|'completed'|'failed',job_id?:string,error?:string};
const kinds=['all','image','pdf','audio','video','other'];
const activeJob=(job:Job)=>['planning','running','rolling_back'].includes(job.state);
const formatSize=(bytes:number)=>{const units=['B','KB','MB','GB','TB'];let i=0;while(bytes>=1024&&i<4){bytes/=1024;i++;}return new Intl.NumberFormat(undefined,{maximumFractionDigits:i?1:0}).format(bytes)+' '+units[i];};
const category=(item:Item)=>item.mime.startsWith('image/')?'image':item.mime==='application/pdf'?'pdf':item.mime.startsWith('audio/')?'audio':item.mime.startsWith('video/')?'video':'other';
function FileIcon({item,size=28}:{item:Item,size?:number}){const Icon=category(item)==='image'?ImageIcon:category(item)==='pdf'?FileText:category(item)==='video'?Film:category(item)==='audio'?Music:/\.(zip|rar|7z)$/i.test(item.path)?Archive:File;return <Icon size={size} strokeWidth={1.35} aria-hidden="true"/>;}
function Thumb({item,root}:{item:Item,root:string}){const [failed,setFailed]=useState(false);useEffect(()=>setFailed(false),[root,item.cover_id,item.mtime,item.has_thumbnail]);return item.cover_id&&!failed?<img loading="lazy" decoding="async" src={'/api/asset-library/covers/'+encodeURIComponent(item.cover_id)+'?'+new URLSearchParams({root})} alt="" onError={()=>setFailed(true)}/>: (item.has_thumbnail||category(item)==='image')&&!/\.svg$/i.test(item.path)&&!failed?<img loading="lazy" decoding="async" src={'/api/attachments/thumbnail?'+new URLSearchParams({root,path:item.path,v:String(item.mtime)})} alt="" onError={()=>setFailed(true)}/>:<FileIcon item={item}/>;}
function Picture({item,root}:{item:Item,root:string}){
 const [scale,setScale]=useState(1),[offset,setOffset]=useState({x:0,y:0}),[failed,setFailed]=useState(false);const image=useRef<HTMLImageElement>(null),drag=useRef<{x:number,y:number,ox:number,oy:number}|undefined>(undefined);
 return <div className="aw-picture"><div className="aw-image-stage" onPointerDown={event=>{if(scale<=1)return;drag.current={x:event.clientX,y:event.clientY,ox:offset.x,oy:offset.y};event.currentTarget.setPointerCapture(event.pointerId);}} onPointerMove={event=>{const p=drag.current;if(p)setOffset({x:p.ox+event.clientX-p.x,y:p.oy+event.clientY-p.y});}} onPointerUp={()=>{drag.current=undefined;}} onPointerCancel={()=>{drag.current=undefined;}}>
  {failed?<p className="aw-preview-fallback">{t('aw.previewUnavailable')}</p>:<img ref={image} src={media(item.path,false,root)} alt={item.name} draggable={false} style={{transform:`translate(${offset.x}px,${offset.y}px) scale(${scale})`}} onError={()=>setFailed(true)}/>}
 </div><div className="aw-zoom"><button aria-label={t('缩小')} onClick={()=>setScale(value=>Math.max(.1,value/1.3))}><ZoomOut size={15}/></button><span>{Math.round(scale*100)}%</span><button aria-label={t('放大')} onClick={()=>setScale(value=>Math.min(12,value*1.3))}><ZoomIn size={15}/></button><i/><button onClick={()=>{setScale(1);setOffset({x:0,y:0});}}>{t('aw.fit')}</button><button onClick={()=>{if(image.current){setScale(Math.min(12,image.current.naturalWidth/(image.current.clientWidth||1)));setOffset({x:0,y:0});}}}>1:1</button></div></div>;
}
function Cover({item,root}:{item:Item,root:string}){
 const [failed,setFailed]=useState(false);
 return failed?<div className="aw-preview-fallback"><FileIcon item={item} size={56}/><p>{t('aw.downloadHint')}</p></div>:<div className="aw-cover-stage"><img src={'/api/asset-library/covers/'+encodeURIComponent(item.cover_id!)+'?'+new URLSearchParams({root})} alt={item.name} onError={()=>setFailed(true)}/></div>;
}
function Preview({item,root,active}:{item:Item,root:string,active:boolean}){
 if(!active)return null;
 const type=category(item);
 if(type==='image')return <Picture key={root+item.path} item={item} root={root}/>;
 if(type==='pdf')return <PdfPreview className="aw-pdf" path={item.path} root={root} title={item.name}/>;
 if(type==='video')return <VideoPlayer key={root+item.path} path={item.path} root={root} active stateKey={'attachment:'+root+'\n'+item.path}/>;
 if(type==='audio')return <div className="aw-audio"><Music size={54} strokeWidth={1}/><AudioPlayer key={root+item.path} path={item.path} root={root} active stateKey={'attachment:'+root+'\n'+item.path}/><p>{t('aw.codecHint')}</p></div>;
 if(item.cover_id)return <Cover key={root+item.cover_id} item={item} root={root}/>;
 return <div className="aw-preview-fallback"><FileIcon item={item} size={56}/><h3>{t('aw.noPreview')}</h3><p>{t('aw.downloadHint')}</p></div>;
}
const compatibilityText=(value:unknown):string=>value===null||value===undefined?t('al.unknown'):typeof value==='boolean'?t(value?'al.supported':'al.unsupported'):Array.isArray(value)?value.map(compatibilityText).join(' · '):typeof value==='object'?JSON.stringify(value,null,2):String(value);
function CompatibilityInfo({value}:{value:unknown}){
 if(value===null||value===undefined)return null;
 const fields=typeof value==='object'&&!Array.isArray(value)?Object.entries(value):null;
 const text=fields?'':compatibilityText(value);
 if(fields?!fields.length:!text)return null;
 return <div className="aw-compatibility"><h4>{t('al.compatibility')}</h4>{fields?<dl>{fields.map(([key,value])=><div key={key}><dt>{key}</dt><dd>{compatibilityText(value)}</dd></div>)}</dl>:<p>{text}</p>}</div>;
}
function JobProgress({job}:{job:Job}){const locale=useLocale(),p=job.progress,stage=job.state==='planning'?'aw.stage.'+(job.stage||'discover'):'aw.phase.'+(job.phase||'planning');return <><div className="aw-progress-label"><span>{activeJob(job)?t(stage):t('aw.state.'+job.state)}</span>{activeJob(job)&&p&&<small>{p.total>0?`${p.done.toLocaleString()} / ${p.total.toLocaleString()}`:t('aw.processed',{count:p.done.toLocaleString(locale)})}</small>}</div>{activeJob(job)&&<progress aria-label={t('migration.progress')} {...(p&&p.total>0?{value:Math.min(p.done,p.total),max:p.total}:{})}/>}</>;}

type AttachmentProps={root:string,active?:boolean,onStorage:()=>void,onDownloads?:()=>void,onOpen?:(path:string)=>void,onChanged?:()=>void};
export function Attachments(props:AttachmentProps){return <AttachmentFiles {...props}/>;}
function AttachmentFiles({root,active=true,onOpen,onChanged,onDownloads,onStorage}:AttachmentProps){
 const locale=useLocale();
 const groupState=useAttachmentGroups(root,active);
 const [groupId,setGroupId]=useState('');
 const activeGroup=groupState.data.groups.find(group=>group.id===groupId);
 useEffect(()=>{if(groupId&&!groupState.data.groups.some(g=>g.id===groupId))setGroupId('');},[groupState.data.groups,groupId]);
 const [index,setIndex]=useState<Index>(),[page,setPage]=useState<Page>(),[query,setQuery]=useState(''),[kind,setKind]=useState('all'),[sort,setSort]=useState('modified:desc'),[cursor,setCursor]=useState(''),[cursors,setCursors]=useState<string[]>([]),[layout,setLayout]=useState<'grid'|'list'>(()=>{try{return localStorage.getItem('attachments-layout')==='list'?'list':'grid';}catch{return 'grid';}});
 const [sourceFilter,setSourceFilter]=useState('all');
 const [infoOpen,setInfoOpen]=useState(()=>{try{return localStorage.getItem('attachments-info-open')==='true';}catch{return false;}}),[overview,setOverview]=useState(false),[listUpdated,setListUpdated]=useState(false);
 const [compact,setCompact]=useState(()=>window.matchMedia('(max-width:760px)').matches);
 useEffect(()=>{
  const query=window.matchMedia('(max-width:760px)');
  const update=()=>setCompact(query.matches);
  query.addEventListener('change',update);return()=>query.removeEventListener('change',update);
 },[]);
 const toggleInfo=(value:boolean)=>{setInfoOpen(value);try{localStorage.setItem('attachments-info-open',String(value));}catch{}};
 const cursorRef=useRef(cursor);cursorRef.current=cursor;
 const pageRef=useRef(page);pageRef.current=page;
 const storageOptions=useRef<NonNullable<Page['storages']>>([]);
 const listingBusy=useRef(false),listingQueued=useRef(false),listingFailed=useRef(false),listingVersion=useRef(0);
 const quietRefresh=useCallback(()=>{if(cursorRef.current){setListUpdated(true);return;}if(listingFailed.current)return;if(listingBusy.current){listingQueued.current=true;return;}setRevision(value=>value+1);},[]);
 useEffect(()=>{listingVersion.current++;listing.current?.abort();setSourceFilter('all');setIndex(undefined);setPage(undefined);pageRef.current=undefined;storageOptions.current=[];statusMarker.current='';policyMarker.current=undefined;observed.current.clear();setCursor('');setCursors([]);setSelected([]);setFocused(undefined);setDetail(undefined);setError('');setListUpdated(false);},[root]);
 const [selected,setSelected]=useState<string[]>([]),[focused,setFocused]=useState<Item>(),[detail,setDetail]=useState<Detail>(),[expanded,setExpanded]=useState(false),[loading,setLoading]=useState(false),[error,setError]=useState(''),[revision,setRevision]=useState(0);
 const [jobs,setJobs]=useState<Job[]>([]),[jobId,setJobId]=useState(''),[showTasks,setShowTasks]=useState(false),[busy,setBusy]=useState(false),[operation,setOperation]=useState<{kind:string,paths:string[]}>(),[operationValue,setOperationValue]=useState(''),[confirmation,setConfirmation]=useState<{job:Job,action:'execute'|'rollback'|'resume'}>();
 const [uploads,setUploads]=useState<UploadItem[]>([]),[message,setMessage]=useState(''),[staleJobs,setStaleJobs]=useState<Set<string>>(new Set());
 const life=useRef<AbortController>(new AbortController()),listing=useRef<AbortController|undefined>(undefined),uploading=useRef(false),requests=useRef<XMLHttpRequest[]>([]),input=useRef<HTMLInputElement>(null),scroller=useRef<HTMLDivElement>(null),scrollPosition=useRef(0),statusMarker=useRef(''),policyMarker=useRef<string|undefined>(undefined),observed=useRef(new Map<string,string>()),tasksButton=useRef<HTMLButtonElement>(null);
 const localIndex=index?.local_index||index,localReady=!!localIndex?.usable,indexBuilding=localIndex?.state==='building';
 const ready=!!index?.usable&&index.state!=='unsupported',job=jobs.find(value=>value.id===jobId)||jobs[0],running=jobs.some(activeJob),mutating=jobs.some(j=>['running','rolling_back'].includes(j.state));
 const refresh=useCallback(()=>{listingVersion.current++;listing.current?.abort();listingFailed.current=false;setLoading(true);setCursor('');setCursors([]);setSelected([]);setListUpdated(false);setRevision(value=>value+1);},[]);
 const poll=useCallback(async()=>{
  const signal=life.current.signal;
  try{
   const [status,result]=await Promise.all([api<Index>('attachments/status?'+new URLSearchParams({root}),undefined,'GET',{signal,force:true}),api<{jobs:Job[]}>('attachments/migrations',undefined,'GET',{signal,force:true})]);
   if(signal.aborted)return;
   const policy=JSON.stringify(status.allowed_extensions);
   if(policyMarker.current!==undefined&&policyMarker.current!==policy){setPage(undefined);setFocused(undefined);setDetail(undefined);setExpanded(false);refresh();}
   policyMarker.current=policy;setIndex(status);setJobs(result.jobs.filter(j=>j.root===root&&['rename','move','trash'].includes(j.kind||'')));
   // Progress/count changes do not invalidate the user's current read. Queue
   // background updates; only explicit filters replace the visible snapshot.
   const marker=JSON.stringify([status.state,status.usable,status.storage_mode,status.default_storage_id,status.local_index?.state,status.local_index?.usable]);
   if(marker!==statusMarker.current){statusMarker.current=marker;quietRefresh();}
   for(const value of result.jobs){const previous=observed.current.get(value.id);if(previous&&previous!==value.state&&['completed','rolled_back'].includes(value.state)){refresh();onChanged?.();}observed.current.set(value.id,value.state);}
  }catch(reason){if(!signal.aborted)setError((reason as Error).message);}
 },[root,refresh,quietRefresh,onChanged]);
 useEffect(()=>{const controller=new AbortController();life.current=controller;void poll();
  let refreshTimer=0;
  const changed=(event:Event)=>{
   const change=(event as CustomEvent).detail;
   if(change?.type==='attachment-policy'&&change.root===root){
    window.clearTimeout(refreshTimer);listing.current?.abort();setPage(undefined);setFocused(undefined);setDetail(undefined);setExpanded(false);refresh();
   }else{
    // Coalesce generic vault-data-changed (including end-of-scan files) so an
    // in-flight catalog read is not aborted and immediately restarted.
    window.clearTimeout(refreshTimer);
    refreshTimer=window.setTimeout(()=>quietRefresh(),1500);
   }
   setStaleJobs(current=>new Set([...current,...[...observed.current].filter(([,state])=>state==='ready').map(([id])=>id)]));
   void poll();
  };
  window.addEventListener('vault-data-changed',changed);
  return()=>{controller.abort();listing.current?.abort();requests.current.forEach(request=>request.abort());window.clearTimeout(refreshTimer);window.removeEventListener('vault-data-changed',changed);};
 },[poll,quietRefresh,refresh,root]);
 useEffect(()=>{if(!running&&!indexBuilding)return;const timer=window.setInterval(()=>void poll(),1200);return()=>window.clearInterval(timer);},[running,indexBuilding,poll]);
 useEffect(()=>{if(!active){setExpanded(false);setShowTasks(false);setOperation(undefined);setConfirmation(undefined);}},[active]);
 useEffect(()=>{if(!active)return;requestAnimationFrame(()=>{if(scroller.current)scroller.current.scrollTop=scrollPosition.current;});},[active]);
 useEffect(()=>{
  if(!ready)return;
  const parent=new AbortController();listing.current?.abort();listing.current=parent;
  const version=++listingVersion.current;
  let disposed=false,localTimer=0,mergedTimer=0;listingBusy.current=true;listingQueued.current=false;listingFailed.current=false;
  const current=()=>!disposed&&version===listingVersion.current;
  const [field,order]=sort.split(':'),source=sourceFilter==='all'?'all':sourceFilter==='local'?'local':'remote',storage_id=sourceFilter.startsWith('storage:')?sourceFilter.slice(8):'';
  // Group membership can require more work than the unfiltered catalog.
  const timeoutMs=groupId?45000:20000;
  const load=(nextSource:string,nextCursor:string,signal:AbortSignal)=>api<Page>('attachments?'+new URLSearchParams({root,query:query.trim(),kind,source:nextSource,storage_id,sort:field,order,cursor:nextCursor,group_id:groupId,limit:'100'}),undefined,'GET',{signal,force:true});
  const timer=window.setTimeout(async()=>{
   setLoading(true);let completed=false,paintedLocal=false;
   const detailOf=(timedOut:boolean,reason:unknown)=>timedOut?'aw.listTimeout':(reason as Error).message||'aw.listFailed';
   const noteCatalog=()=>{
    listingFailed.current=false;setError('');
    setPage(current=>{
     const base=current||{items:[],cursor:null,total:0,summary:{files:0,bytes:0,kinds:{},by_source:{local:{files:0,bytes:0},remote:{files:0,bytes:0}}},storages:storageOptions.current};
     return {...base,warning:'cache_unavailable',storages:base.storages?.length?base.storages:storageOptions.current};
    });
   };
   try{
    // All paints the local index first. The saved server catalog is a second
    // read: if it is slow or fails, the local grid stays and the center does
    // not turn into a retry.
    if(source==='all'&&!cursor){
     const localAbort=new AbortController();
     const stopLocal=()=>localAbort.abort();
     parent.signal.addEventListener('abort',stopLocal,{once:true});
     localTimer=window.setTimeout(()=>localAbort.abort(),timeoutMs);
     try{
      const local=await load('local','',localAbort.signal);
      if(!current())return;
      if(local.storages?.length)storageOptions.current=local.storages;
      setPage(local);setError('');setFocused(current=>current&&(local.items.find(item=>item.path===current.path)||current));paintedLocal=true;
     }catch{if(!current())return;}
     finally{window.clearTimeout(localTimer);parent.signal.removeEventListener('abort',stopLocal);}
    }
    if(!current())return;
    let timedOut=false;
    mergedTimer=window.setTimeout(()=>{timedOut=true;parent.abort();},timeoutMs);
    try{
     const result=await load(source,cursor,parent.signal);
     if(!current()||parent.signal.aborted)return;
     storageOptions.current=result.storages||[];setPage(result);setError('');setFocused(current=>current&&(result.items.find(item=>item.path===current.path)||current));completed=!result.warning;
    }catch(reason){
     if(!current()||(!timedOut&&parent.signal.aborted))return;
     if((reason as {status?:number}).status===409&&cursor){setListUpdated(true);return;}
     const detail=detailOf(timedOut,reason);
     if(paintedLocal||source==='remote'||!!storage_id){noteCatalog();return;}
     if(source==='all'&&pageRef.current){noteCatalog();return;}
     listingFailed.current=true;setError(detail);
    }
   }finally{
    window.clearTimeout(mergedTimer);
    if(current()){
     listingBusy.current=false;setLoading(false);
     const queued=listingQueued.current;listingQueued.current=false;
     // Scan notifications can arrive faster than a large catalog can be read.
     // Coalesce them instead of repeatedly aborting the only usable response.
     if(completed&&queued){if(cursorRef.current)setListUpdated(true);else setRevision(value=>value+1);}
    }
   }
  },query?250:0);
  return()=>{disposed=true;window.clearTimeout(timer);window.clearTimeout(localTimer);window.clearTimeout(mergedTimer);parent.abort();if(listing.current===parent)listingBusy.current=false;};
 },[root,ready,query,kind,sourceFilter,sort,cursor,revision,groupId,groupState.data.groups.find(g=>g.id===groupId)?.revision]);
 useEffect(()=>{setDetail(current=>current?.path===focused?.path?current:undefined);if(!focused||!active)return;const controller=new AbortController();void api<Detail>('attachments/details?'+new URLSearchParams({root,path:focused.path}),undefined,'GET',{signal:controller.signal,force:true}).then(result=>{if(!controller.signal.aborted)setDetail(result);}).catch(reason=>{if(!controller.signal.aborted)setMessage((reason as Error).message);});return()=>controller.abort();},[focused?.path,active,root,revision]);
 const filter=(change:()=>void)=>{
  // An old page belongs to its previous filters. Keep snapshots only for quiet
  // refreshes, never beneath a newly selected group/source/search context.
  listingVersion.current++;listing.current?.abort();pageRef.current=undefined;
  change();listingFailed.current=false;setPage(undefined);setError('');setListUpdated(false);setLoading(true);
  setCursor('');setCursors([]);setSelected([]);setFocused(undefined);setDetail(undefined);setExpanded(false);setRevision(value=>value+1);
  if(scroller.current)scroller.current.scrollTop=0;scrollPosition.current=0;
 };
 const accept=(result:Job)=>{setJobs(current=>[result,...current.filter(j=>j.id!==result.id)]);setJobId(result.id);setShowTasks(true);void poll();};
 const initialize=async()=>{if(busy)return;setBusy(true);setError('');try{await api('attachments/initialize',{root},'POST',{signal:life.current.signal});await poll();}catch(reason){if(!life.current.signal.aborted)setError((reason as Error).message);}finally{if(!life.current.signal.aborted)setBusy(false);}};
 const act=async(value:Job,action:string)=>{if(busy)return;setBusy(true);setConfirmation(undefined);try{accept(await api<Job>('attachments/migrations/'+value.id+'/'+action,{root,...(action==='cancel'?{}:{confirm:true})},'POST',{signal:life.current.signal}));}catch(reason){if(!life.current.signal.aborted)setError((reason as Error).message);}finally{if(!life.current.signal.aborted)setBusy(false);}};
 const planOperation=async()=>{if(!operation||busy)return;setBusy(true);try{const result=await api<Job>('attachments/operations',{root,kind:operation.kind,paths:operation.paths,destination:operationValue.trim(),name:operationValue.trim()},'POST',{signal:life.current.signal});setOperation(undefined);accept(result);}catch(reason){if(!life.current.signal.aborted)setError((reason as Error).message);}finally{if(!life.current.signal.aborted)setBusy(false);}};
 const openOperation=(value:string,paths:string[])=>{setError('');setOperation({kind:value,paths});setOperationValue(value==='rename'?paths[0].split('/').pop()||'':index?.folder||'_attachments');};
 const reprepare=async(value:Job)=>{if(busy)return;setBusy(true);try{const isOrganize=!value.kind||value.kind==='organize';const body=isOrganize?{root,destination:value.destination}:{root,kind:value.kind,paths:value.moves?.map(item=>item.source)||[],destination:value.destination,name:value.kind==='rename'?value.moves?.[0]?.destination.split('/').pop():''};accept(await api<Job>('attachments/'+(isOrganize?'migrations':'operations'),body,'POST',{signal:life.current.signal}));}catch(reason){if(!life.current.signal.aborted)setError((reason as Error).message);}finally{if(!life.current.signal.aborted)setBusy(false);}};
 const uploadFiles=async(files:globalThis.File[])=>{
  if(uploading.current||mutating||!files.length)return;
  if(files.length>100){setError(t('aw.limit'));return;}uploading.current=true;setShowTasks(true);
  const queue=files.map(file=>({id:crypto.randomUUID(),file,progress:0,state:'pending' as const}));setUploads(current=>[...queue,...current].slice(0,200));
  const update=(id:string,values:Partial<UploadItem>)=>{if(!life.current.signal.aborted)setUploads(current=>current.map(item=>item.id===id?{...item,...values}:item));};
  let next=0;
  const worker=async()=>{while(next<queue.length&&!life.current.signal.aborted){const item=queue[next++];if(!index?.allowed_extensions?.some(extension=>item.file.name.toLowerCase().endsWith(extension))){update(item.id,{state:'failed',error:t('at.notAllowed')});continue;}update(item.id,{state:'uploading'});try{const result=await new Promise<{path:string,job_id?:string,remote_saved?:boolean,pending?:boolean}>((resolve,reject)=>{const xhr=new XMLHttpRequest();requests.current.push(xhr);xhr.open('POST','/api/upload?'+new URLSearchParams({root,name:item.file.name,central:'true',unique:'true'}));xhr.setRequestHeader('X-Vault-CSRF',csrf);xhr.upload.onprogress=event=>{if(event.lengthComputable)update(item.id,{progress:Math.round(event.loaded/event.total*100)});};xhr.onload=()=>{if(xhr.status>=200&&xhr.status<300){try{const result=JSON.parse(xhr.responseText);if(typeof result.path!=='string')throw new Error();resolve(result);}catch{reject(new Error(t('aw.uploadFailed')));}}else{let text=t('aw.uploadFailed');try{text=JSON.parse(xhr.responseText).error||text;}catch{}reject(new Error(text));}};xhr.onerror=()=>reject(new Error(t('aw.uploadFailed')));xhr.onabort=()=>reject(new Error(t('aw.cancelled')));xhr.onloadend=()=>{requests.current=requests.current.filter(request=>request!==xhr);};xhr.send(item.file);});update(item.id,{state:result.remote_saved===false||result.pending||result.job_id&&result.remote_saved!==true?'waiting':'completed',progress:100,job_id:result.job_id});}catch(reason){update(item.id,{state:'failed',error:(reason as Error).message});}}};
  await Promise.all([worker(),worker()]);uploading.current=false;if(!life.current.signal.aborted){invalidate();refresh();void poll();}
 };
 useEffect(()=>{if(!uploads.some(item=>item.state==='waiting'&&item.job_id))return;const timer=window.setInterval(()=>{void api<{jobs:{id?:string,job_id?:string,state:string,remote_saved?:boolean,error?:string}[]}>('attachments/storage/jobs?'+new URLSearchParams({root}),undefined,'GET',{signal:life.current.signal,force:true}).then(result=>{if(life.current.signal.aborted)return;setUploads(current=>current.map(item=>{if(item.state!=='waiting')return item;const job=result.jobs.find(job=>(job.job_id||job.id)===item.job_id);return job?.remote_saved?{...item,state:'completed'}:job&&['failed','cancelled','conflict'].includes(job.state)?{...item,state:'failed',error:job.error}:item;}));}).catch(()=>{});},1500);return()=>window.clearInterval(timer);},[uploads.some(item=>item.state==='waiting'&&item.job_id),root]);
 const startDownload=async(paths:string[])=>{try{
  const items=paths.map(path=>page?.items.find(item=>item.path===path)||focused).filter((item):item is Item=>!!item&&paths.includes(item.path));
  if(items.length!==paths.length)throw new Error(t('ag.selectionChanged'));
  const locals=items.filter(item=>item.source!=='remote').map(item=>item.path);
  for(const item of items.filter(item=>item.source==='remote'))await api('asset-downloads',{root,asset_id:item.asset_id},'POST',{signal:life.current.signal});
  if(locals.length)await api('attachments/downloads',{root,paths:locals},'POST',{signal:life.current.signal});
  onDownloads?.();
 }catch(reason){if(!life.current.signal.aborted)setError((reason as Error).message);}};
 const cacheLocal=async(paths:string[])=>{
  setBusy(true);setMessage('');
  try{
   await api('attachments/cache',{root,paths},'POST',{signal:life.current.signal});
   if(!life.current.signal.aborted){setMessage(t('am.cacheReady'));refresh();}
  }catch(reason){if(!life.current.signal.aborted)setMessage((reason as Error).message);}
  finally{if(!life.current.signal.aborted)setBusy(false);}
 };

 // On narrow screens the inspector occupies the entire browser pane.
 // Never replace the file list with an empty, non-dismissible inspector.
 const showingInfo=infoOpen&&(!compact||!!focused);
 const choose=(item:Item)=>{setFocused(item);setMessage('');if(compact)setInfoOpen(true);};
 const pickAll=()=>setSelected(selected.length===page?.items.length?[]:page?.items.map(item=>item.path)||[]);
 const setView=(value:'grid'|'list')=>{setLayout(value);try{localStorage.setItem('attachments-layout',value);}catch{}};
 const keyboard=(event:React.KeyboardEvent)=>{if((event.target as HTMLElement).matches('input,select,textarea')||!page?.items.length)return;const keys=['ArrowLeft','ArrowRight','ArrowDown','ArrowUp'];if(!keys.includes(event.key))return;event.preventDefault();const at=page.items.findIndex(item=>item.path===focused?.path);let step=event.key==='ArrowLeft'||event.key==='ArrowUp'?-1:1;if(layout==='grid'&&['ArrowUp','ArrowDown'].includes(event.key)){const grid=scroller.current?.querySelector('.aw-items');if(grid)step*=getComputedStyle(grid).gridTemplateColumns.split(' ').length;}const item=page.items[Math.max(0,Math.min(page.items.length-1,at+step))];choose(item);scroller.current?.querySelector<HTMLButtonElement>('[data-path="'+CSS.escape(item.path)+'"]')?.focus();};
 const writable=!!detail&&detail.path===focused?.path&&!detail.protected&&!mutating&&!running;
 const can=(operation:'rename'|'move'|'trash')=>writable&&(detail?.capabilities?.[operation]??detail?.source!=='remote');
 const canBatch=(operation:'move'|'trash')=>!running&&selected.every(path=>{const item=page?.items.find(item=>item.path===path);return item&&(item.capabilities?.[operation]??item.source!=='remote');});
 const visibleStats=page?.result_summary||page?.summary;
 const listWarning=page?.warning==='cache_unavailable'?(sourceFilter==='all'||sourceFilter==='local'?'aw.cacheSkipped':'aw.cacheUnavailable'):page?.warning==='local_group_uncached'?'aw.localGroupUncached':page?.warning==='local_catalog_missing'&&localReady?'aw.localCatalogMissing':'';
 const activeCount=jobs.filter(activeJob).length+uploads.filter(item=>item.state==='uploading'||item.state==='pending'||item.state==='waiting').length;
 return <div className="attachment-hub" hidden={!active}><AttachmentGroupBar groups={groupState.data.groups} selected={groupId} onSelect={id=>filter(()=>setGroupId(id))} update={groupState.update} pending={groupState.data.pending} sync={groupState.data.sync.state} storages={storageOptions.current}/>{groupState.error&&<p className="aw-alert" role="alert"><Diagnostic message={groupState.error}/></p>}<section className="attachment-workspace" aria-label={t('attachments.title')} onDragOver={event=>{if(event.dataTransfer.types.includes('Files'))event.preventDefault();}} onDrop={event=>{event.preventDefault();if(ready)void uploadFiles(Array.from(event.dataTransfer.files));}}>
  <WorkspaceHeading className="aw-header aw-compact-header" title={activeGroup?.name||t('attachments.title')}><div className="aw-header-actions">{ready&&<button className="primary" disabled={mutating||uploading.current} onClick={()=>input.current?.click()}><Upload size={15}/>{t('aw.upload')}</button>}<button onClick={onDownloads}><Download size={15}/>{t('dl.title')}</button>{(uploads.length>0||jobs.length>0)&&<button ref={tasksButton} onClick={()=>setShowTasks(true)}><Archive size={15}/>{t('aw.activity')}{activeCount>0&&<b className="aw-counter">{activeCount}</b>}</button>}<button className="aw-overview-toggle" aria-label={t('aw.overview')} title={t('aw.overview')} onClick={()=>setOverview(true)}><Info size={15}/><span>{t('aw.overview')}</span></button><AttachmentServerRefresh key={root} root={root} active={active} onStorage={onStorage}/><button className="aw-inspect-toggle" aria-label={t('aw.information')} title={t('aw.information')} aria-pressed={showingInfo} disabled={compact&&!focused} aria-controls="attachment-information" onClick={()=>toggleInfo(!showingInfo)}><PanelRight size={15}/><span>{t('aw.information')}</span></button></div></WorkspaceHeading>
  <input ref={input} type="file" accept={index?.allowed_extensions?.join(',')} multiple hidden onChange={event=>{void uploadFiles(Array.from(event.target.files||[]));event.target.value='';}}/>
  {(error||index?.error)&&<div className="aw-alert" role="alert"><Diagnostic message={error||index!.error!}/><button onClick={()=>{setError('');refresh();void poll();}}>{t('重试')}</button></div>}
  {ready&&!localReady&&<div className="aw-alert" role="status"><p>{t(indexBuilding?'aw.localCatalogBuilding':'aw.localCatalogMissing')}</p>{localIndex?.error&&<p><Diagnostic message={localIndex.error}/></p>}{indexBuilding&&<small>{t('aw.processed',{count:(localIndex?.progress?.done||0).toLocaleString(locale)})}</small>}<button disabled={busy||indexBuilding||localIndex?.state==='unsupported'} onClick={()=>void initialize()}>{t(indexBuilding?'aw.building':'aw.initialize')}</button></div>}
  {listWarning&&<div className="aw-alert" role="status"><p>{t(listWarning)}</p>{page?.warning==='cache_unavailable'&&<button onClick={refresh}>{t('重试')}</button>}</div>}
  {!ready?<div className="aw-onboarding"><div className="aw-onboarding-icon"><Paperclip size={42} strokeWidth={1.2}/></div><h2>{t(running||indexBuilding?'aw.preparing':'aw.startTitle')}</h2><p>{t('aw.startHint')}</p>{running&&job?<div className="aw-onboarding-progress"><JobProgress job={job}/><button onClick={()=>setShowTasks(true)}>{t('aw.viewTask')}<ArrowRight size={15}/></button></div>:<button className="primary" disabled={!index||busy||indexBuilding||index.state==='unsupported'} onClick={()=>void initialize()}><Sparkles size={16}/>{t(indexBuilding?'aw.building':'aw.initialize')}</button>}<span className="aw-onboarding-safe"><ShieldCheck size={14}/>{t('aw.previewOnly')}</span></div>:<>
  <div className="aw-toolbar"><label className="aw-source-filter"><span>{t('aw.sourceFilter')}</span><select aria-label={t('aw.sourceFilter')} value={sourceFilter} onChange={event=>filter(()=>setSourceFilter(event.target.value))}><option value="all">{t('aw.sourceAll')}</option><option value="local">{t('aw.sourceLocal')}</option><option value="remote">{t('aw.sourceRemote')}</option>{!!page?.storages?.length&&<optgroup label={t('aw.sourceServers')}>{page.storages.map(storage=><option key={storage.storage_id} value={'storage:'+storage.storage_id}>{storage.name||t('as.unnamed')}{storage.enabled?'':' · '+t('aw.sourceDisabled')}</option>)}</optgroup>}</select></label><div className="aw-search"><Search size={17}/><input type="search" placeholder={t('aw.searchPlaceholder')} aria-label={t('attachments.searchLabel')} value={query} onChange={event=>filter(()=>setQuery(event.target.value))}/>{query&&<button className="icon-button" aria-label={t('aw.clearSearch')} onClick={()=>filter(()=>setQuery(''))}><X size={14}/></button>}</div><div className="aw-toolbar-right"><ArrowDownUp size={15}/><select aria-label={t('aw.sort')} value={sort} onChange={event=>filter(()=>setSort(event.target.value))}>{['modified:desc','modified:asc','name:asc','name:desc','size:desc','size:asc'].map(value=><option key={value} value={value}>{t('aw.sort.'+value.replace(':','.'))}</option>)}</select><div className="aw-layout-switch" role="group" aria-label={t('attachments.title')}><button title={t('aw.grid')} aria-label={t('aw.grid')} aria-pressed={layout==='grid'} onClick={()=>setView('grid')}><Grid2X2 size={16}/></button><button title={t('aw.list')} aria-label={t('aw.list')} aria-pressed={layout==='list'} onClick={()=>setView('list')}><LayoutList size={17}/></button></div><button className="icon-button" aria-label={t('aw.indexRefresh')} title={t('aw.indexRefreshHint')} onClick={refresh}><RefreshCw size={16} className={loading?'aw-spin':''}/></button></div></div>
  <nav className="aw-filters" aria-label={t('aw.types')}>{kinds.map(value=><button key={value} aria-pressed={kind===value} onClick={()=>filter(()=>setKind(value))}>{t('aw.type.'+value)}<span>{page?((value==='all'?page.summary.files:page.summary.kinds[value])??0).toLocaleString(locale):'—'}</span></button>)}</nav>
  <div className={'aw-body '+(showingInfo?'has-preview':'info-collapsed')}>
   <div className="aw-browser"><div className="aw-selection">{listUpdated&&<button onClick={refresh}>{t('aw.listUpdated')}</button>}<label><input type="checkbox" aria-label={t('aw.selectPage')} checked={!!page?.items.length&&selected.length===page.items.length} onChange={pickAll}/><span role="status">{!page?(loading?t('aw.loading'):error?t('aw.listFailed'):''):selected.length?t('aw.selected',{count:selected.length}):t('aw.results',{count:page.total})}</span></label>{selected.length>0?<div className="aw-batch-actions"><GroupMembership groups={groupState.data.groups} paths={selected} current={groupId} update={groupState.update} onUpdated={refresh}/><button onClick={()=>openOperation('move',selected)} disabled={!canBatch('move')}><FolderInput size={14}/>{t('aw.move')}</button><button onClick={()=>void startDownload(selected)}><Download size={14}/>{t('下载')}</button><button disabled={busy||!selected.some(path=>page?.items.find(item=>item.path===path)?.source==='remote')} onClick={()=>void cacheLocal(selected.filter(path=>page?.items.find(item=>item.path===path)?.source==='remote'))}><Archive size={14}/>{t('am.cacheLocal')}</button><button onClick={()=>openOperation('trash',selected)} disabled={!canBatch('trash')}><Trash2 size={14}/>{t('aw.recycle')}</button><button className="icon-button" aria-label={t('aw.clearSelection')} onClick={()=>setSelected([])}><X size={14}/></button></div>:<small>{t('aw.selectHint')}</small>}</div>
   <div ref={scroller} className="aw-file-scroll" onScroll={event=>{scrollPosition.current=event.currentTarget.scrollTop;}} onKeyDown={keyboard} aria-busy={loading}>
    {loading&&!page?<div className="aw-loading" role="status"><Loader2 className="aw-spin"/>{activeGroup?t('ag.loading',{name:activeGroup.name}):t('aw.loading')}</div>:!page&&error?<div className="aw-empty"><Info size={32}/><p>{t('aw.listFailed')}</p><p><Diagnostic message={error}/></p><button onClick={refresh}>{t('重试')}</button></div>:page?.items.length?<ul className={'aw-items '+layout} aria-label={t('aw.files')}>{page.items.map(item=><li key={item.path} className={'aw-card '+(focused?.path===item.path?'focused ':'')+(selected.includes(item.path)?'checked':'')}>
     <label className="aw-check"><input type="checkbox" aria-label={t('aw.selectFile',{name:item.name})} checked={selected.includes(item.path)} onChange={event=>setSelected(current=>event.target.checked?[...current,item.path]:current.filter(path=>path!==item.path))}/></label>
     <button className="aw-file-open" data-path={item.path} aria-pressed={focused?.path===item.path} onClick={()=>choose(item)}><span className={'aw-thumb '+category(item)}><Thumb item={item} root={root}/><span className="aw-file-extension">{item.name.split('.').pop()?.toUpperCase()}</span></span><span className="aw-file-copy"><strong title={item.name}>{item.name}</strong><small title={item.path}>{item.path.includes('/')?item.path.slice(0,item.path.lastIndexOf('/')):t('知识库根目录')}</small><span className="aw-file-meta"><span>{formatSize(item.size)}</span><span>{t(item.source==='remote'?'am.remote':'am.local')}</span><time dateTime={new Date(item.mtime*1000).toISOString()}>{new Date(item.mtime*1000).toLocaleDateString(locale,{month:'short',day:'numeric'})}</time></span>{(item.category||!!item.tags?.length)&&<span className="aw-file-tags">{[item.category,...(item.tags||[])].filter(Boolean).slice(0,4).map((tag,i)=><small key={i}>{tag}</small>)}</span>}</span></button>
    </li>)}</ul>:<div className="aw-empty"><Search size={34} strokeWidth={1.25}/>{listWarning?<p>{t(listWarning)}</p>:<><h3>{t('attachments.empty')}</h3><p>{t('aw.emptyHint')}</p></>}{query&&<button onClick={()=>filter(()=>{setQuery('');setKind('all');})}>{t('aw.clearSearch')}</button>}</div>}
   </div><footer className="aw-pagination"><span>{page?t('aw.pageRange',{start:page.total?cursors.length*100+1:0,end:cursors.length*100+page.items.length,total:page.total}):loading?t('aw.loading'):''}</span><div><button aria-label={t('aw.previous')} disabled={!cursors.length||loading} onClick={()=>{setCursor(cursors[cursors.length-1]);setCursors(current=>current.slice(0,-1));setSelected([]);}}><ArrowLeft size={15}/></button><button aria-label={t('aw.next')} disabled={!page?.cursor||loading} onClick={()=>{setCursors(current=>[...current,cursor]);setCursor(page!.cursor!);setSelected([]);}}><ArrowRight size={15}/></button></div></footer></div>
   <aside id="attachment-information" hidden={!showingInfo} className="aw-preview" aria-label={t('aw.preview')}>
    {focused?<><header><button className="icon-button aw-back" aria-label={t('aw.backToFiles')} onClick={()=>toggleInfo(false)}><ArrowLeft size={17}/></button><span>{t('aw.preview')}</span><div>{(category(focused)!=='other'||!!(detail?.cover_id||focused.cover_id))&&<button className="icon-button" aria-label={t('aw.expand')} onClick={()=>setExpanded(true)}><Expand size={16}/></button>}<button className="icon-button" aria-label={t('关闭')} onClick={()=>toggleInfo(false)}><X size={16}/></button></div></header><div className="aw-preview-content"><Preview key={root+focused.path} item={{...focused,...(detail?.path===focused.path?detail:{})}} root={root} active={active&&infoOpen&&!expanded}/></div><div className="aw-details"><div className="aw-detail-name"><FileIcon item={focused} size={20}/><h2>{focused.name}</h2></div><dl><dt>{t('aw.location')}</dt><dd title={focused.path}>{focused.path}</dd><dt>{t('aw.size')}</dt><dd>{formatSize(focused.size)}</dd><dt>{t('aw.modified')}</dt><dd>{new Date(focused.mtime*1000).toLocaleString(locale)}</dd><dt>{t('aw.format')}</dt><dd>{focused.mime}</dd><dt>{t('am.source')}</dt><dd>{t(focused.source==='remote'?'am.remote':'am.local')}</dd>{focused.source==='remote'&&<><dt>{t('am.cache')}</dt><dd>{t('am.cache.'+(detail?.cache_state||focused.cache_state||'none'))}</dd></>}</dl>{detail?.official_metadata&&Object.keys(detail.official_metadata).length>0&&<section className="aw-official"><h3>{t('ag.sourceInfo')}</h3><strong>{detail.official_metadata.title}</strong><p>{detail.description}</p>{detail.official_metadata.publisher&&<p>{detail.official_metadata.publisher}</p>}<CompatibilityInfo value={detail.official_metadata.compatibility}/>{detail.official_metadata.url&&/^https:\/\//.test(detail.official_metadata.url)&&<a href={detail.official_metadata.url} target="_blank" rel="noopener noreferrer">{t('ag.sourceLink')}</a>}</section>}{detail?.path===focused.path&&<AttachmentMetadataEditor key={root+focused.path} root={root} item={detail} onSaved={result=>{setDetail(current=>current&&({...current,...result}));refresh();}}/>}{detail?.protected&&<p className="aw-protected"><ShieldCheck size={14}/>{t('aw.protected')}</p>}{message&&<p role="status" className="error"><Diagnostic message={message}/></p>}{focused.source==='remote'&&(detail?.cache_state||focused.cache_state)!=='complete'&&<button className="aw-download" disabled={busy} onClick={()=>void cacheLocal([focused.path])}><Archive size={15}/>{t('am.cacheLocal')}</button>}{focused.source==='remote'?<button className="aw-download" onClick={()=>void startDownload([focused.path])}><Download size={15}/>{t('dl.download')}</button>:<a className="button aw-download" href={media(focused.path,true,root)} download><Download size={15}/>{t('dl.download')}</a>}<GroupMembership groups={groupState.data.groups} paths={[focused.path]} current={groupId} update={groupState.update} onUpdated={refresh}/><div className="aw-detail-actions"><button disabled={!can('rename')} onClick={()=>openOperation('rename',[focused.path])}><Pencil size={14}/>{t('重命名')}</button><button disabled={!can('move')} onClick={()=>openOperation('move',[focused.path])}><FolderInput size={14}/>{t('aw.move')}</button><button disabled={!can('trash')} onClick={()=>openOperation('trash',[focused.path])}><Trash2 size={14}/>{t('aw.recycle')}</button></div>{window.leafloomDesktop&&focused.source!=='remote'&&<button className="text-link" onClick={()=>void window.leafloomDesktop!.revealFile(focused.path).catch(reason=>setMessage(reason.message))}>{t('在文件管理器中显示')}</button>}</div></>:<div className="aw-preview-empty"><div><ImageIcon size={35} strokeWidth={1}/></div><h3>{t('aw.selectPreview')}</h3><p>{t('aw.selectPreviewHint')}</p><span>PNG · JPG · PDF · MP4 · MP3</span></div>}
   </aside>
  </div></>}
  {overview&&<Modal title={t('aw.overview')} onClose={()=>setOverview(false)} className="aw-overview"><div className="pad"><p>{t('aw.catalogHelp')}</p><p>{t(index?.default_storage_id&&index.default_storage_id!=='local'?'aw.saveServer':'aw.saveLocal',{name:storageOptions.current.find(storage=>storage.storage_id===index?.default_storage_id)?.name||t('as.unnamed')})}</p>  <div className="aw-stats"><div><Paperclip size={18}/><span>{t('aw.total')}<strong>{visibleStats?.files.toLocaleString(locale)??'—'}</strong></span></div>{(sourceFilter==='all'||sourceFilter==='local')&&<div><Archive size={18}/><span>{t('aw.localOriginalBytes')}<strong>{!localReady?'—':sourceFilter==='all'?(visibleStats?.by_source?formatSize(visibleStats!.by_source.local.bytes):'—'):page?formatSize(visibleStats!.bytes):'—'}</strong></span></div>}{sourceFilter!=='local'&&<div><Archive size={18}/><span>{t(sourceFilter.startsWith('storage:')?'aw.serverOriginalBytes':'aw.remoteOriginalBytes')}<strong>{sourceFilter==='all'?(visibleStats?.by_source?formatSize(visibleStats!.by_source.remote.bytes):'—'):page?formatSize(visibleStats!.bytes):'—'}</strong></span></div>}</div><p className="aw-space-note"><ShieldCheck size={13}/>{t('aw.originalBytesHelp')}</p>
</div></Modal>}
  {expanded&&focused&&<Modal title={focused.name} onClose={()=>setExpanded(false)} wide className="aw-expanded"><Preview item={{...focused,...(detail?.path===focused.path?detail:{})}} root={root} active={active}/><a className="button" href={media(focused.path,true,root)} download><Download size={14}/>{t('下载原文件')}</a></Modal>}
  {operation&&<Modal title={t('aw.operation.'+operation.kind)} onClose={()=>{if(!busy)setOperation(undefined);}} className="aw-operation"><div className="pad">{error&&<p className="aw-alert" role="alert"><Diagnostic message={error}/></p>}<p className="subtle">{t('aw.selected',{count:operation.paths.length})}</p><ul className="aw-operation-files">{operation.paths.map(path=><li key={path}><Paperclip size={14}/><span title={path}>{path}</span></li>)}</ul>{operation.kind==='trash'?<p>{t('aw.recyclePrepare')}</p>:<label className="aw-operation-label">{t(operation.kind==='rename'?'aw.newName':'migration.destination')}<input value={operationValue} onChange={event=>setOperationValue(event.target.value)} autoFocus/>{operation.kind==='move'&&<details><summary>{t('aw.chooseFolder')}</summary><button onClick={()=>setOperationValue('')}>{t('知识库根目录')}</button><DirectoryTree selected={operationValue} onFolder={setOperationValue} onOpen={()=>{}} refresh={revision} manage={()=>{}} dirsOnly/></details>}</label>}<footer><button onClick={()=>setOperation(undefined)} disabled={busy}>{t('取消')}</button><button className="primary" onClick={()=>void planOperation()} disabled={busy||operation.kind==='rename'&&!operationValue.trim()}>{busy?<Loader2 size={14} className="aw-spin"/>:<ShieldCheck size={14}/>} {t('aw.checkOperation')}</button></footer></div></Modal>}
  {showTasks&&<Modal title={t('aw.activity')} onClose={()=>setShowTasks(false)} wide className="aw-tasks"><div className="aw-tasks-content">{error&&<p className="aw-alert" role="alert"><Diagnostic message={error}/></p>}


   {!!uploads.length&&<section className="aw-small-task"><h3><Upload size={16}/>{t('aw.uploads')}</h3>{uploads.map(item=><div className="aw-upload-row" key={item.id}><span title={item.file.name}>{item.file.name}</span>{item.state==='uploading'?<small>{item.progress}%</small>:item.state==='completed'?<CheckCircle2 size={15}/>:<small>{t('aw.result.'+item.state)}</small>}{item.error&&<p className="error"><Diagnostic message={item.error}/></p>}{item.state==='failed'&&<button disabled={uploading.current} onClick={()=>void uploadFiles([item.file])}>{t('重试')}</button>}</div>)}</section>}
   {job&&<section className="aw-job"><div className="aw-job-heading"><strong>{t('aw.operation.'+(job.kind||'organize'))}</strong><span className={'aw-job-state '+job.state}>{t('aw.state.'+job.state)}</span></div><JobProgress job={job}/>{job.summary&&job.state!=='planning'&&<div className="aw-plan-stats"><div><strong>{job.summary.files}</strong><small>{t('aw.attachments')}</small></div><div><strong>{formatSize(job.summary.bytes)}</strong><small>{t('aw.totalSize')}</small></div><div><strong>{job.summary.notes}</strong><small>{t('aw.affectedNotes')}</small></div></div>}
   {job.error&&<p className="aw-alert" role="alert"><Diagnostic message={job.error}/></p>}
   {staleJobs.has(job.id)&&job.state==='ready'&&<p className="aw-alert">{t('aw.stale')}<button disabled={busy} onClick={()=>void reprepare(job)}>{t('aw.recheck')}</button></p>}{job.state==='ready'&&!staleJobs.has(job.id)&&<div className="aw-plan-ready"><ShieldCheck size={18}/><p>{t(job.kind==='trash'?'aw.recycleWarning':'aw.planReady')}</p></div>}
   {!!job.references?.length&&<details className="aw-task-details" open={job.kind==='trash'}><summary>{t('aw.references',{count:job.references.length})}</summary><p className="subtle">{t(job.kind==='trash'?'aw.recycleLinks':'aw.rewriteLinks')}</p>{job.references.map(path=><button key={path} className="text-link" onClick={()=>{setShowTasks(false);onOpen?.(path);}}>{path}<ArrowRight size={12}/></button>)}</details>}
   {!!job.blockers?.length&&<div className="aw-alert"><strong>{t('migration.blockers')}</strong><p>{t('migration.blockedHelp')}</p><details className="aw-task-details"><summary>{t('migration.blockerCount',{shown:job.blockers.length,total:job.summary?.blockers??job.blockers.length})}</summary>{job.blockers.map((item,i)=><p key={i}><code>{item.path}</code><br/><Diagnostic message={item.reason}/></p>)}</details></div>}
   {!!job.moves?.length&&<details className="aw-task-details"><summary>{t('migration.moves',{shown:job.moves.length,total:job.summary?.files??job.moves.length})}</summary>{job.moves.map(item=><div key={item.source} className="aw-move-row"><span>{item.source}</span><ArrowRight size={12}/><span>{job.kind==='trash'?t('aw.recycle'):item.destination}</span></div>)}</details>}
   {!!job.exclusions?.length&&<details className="aw-task-details"><summary>{t('migration.exclusionCount',{shown:job.exclusions.length,total:job.summary?.excluded??job.exclusions.length})}</summary>{job.exclusions.map((item,i)=><p key={i}><code>{item.path}</code><br/><Diagnostic message={item.reason}/></p>)}</details>}
   {!!job.results?.length&&<details className="aw-task-details"><summary>{t('aw.fileResults')} · {Math.min(200,job.summary?.files??0)} / {job.summary?.files??0}</summary>{job.results.map(item=><div className="aw-result-row" key={item.path}><span>{item.path}</span><small>{t('aw.result.'+item.state)}</small></div>)}</details>}
   <div className="aw-job-actions">{job.state==='ready'&&<button className="primary" disabled={busy||staleJobs.has(job.id)} onClick={()=>setConfirmation({job,action:'execute'})}><Check size={15}/>{t(job.kind==='trash'?'aw.confirmRecycle':'aw.confirmOperation')}</button>}{activeJob(job)&&<button disabled={busy} onClick={()=>void act(job,'cancel')}>{t('aw.stop')}</button>}{['completed','conflict','interrupted','failed'].includes(job.state)&&<button disabled={busy} onClick={()=>setConfirmation({job,action:'rollback'})}>{t('aw.restore')}</button>}{['interrupted','failed'].includes(job.state)&&<button disabled={busy} onClick={()=>setConfirmation({job,action:'resume'})}>{t('migration.resume')}</button>}</div>
</section>}
   {jobs.length>1&&<section className="aw-history"><h3>{t('migration.history')}</h3>{jobs.slice(0,20).map(item=><button key={item.id} className={item.id===job?.id?'active':''} onClick={()=>setJobId(item.id)}><span>{t('aw.operation.'+(item.kind||'organize'))}<small>{new Date(item.created_at*1000).toLocaleString(locale)}{item.summary?' · '+t('aw.selected',{count:item.summary.files}):''}</small></span><span>{t('aw.state.'+item.state)}</span></button>)}</section>}

  </div></Modal>}
  {confirmation&&<Modal title={t(confirmation.action==='execute'?'aw.confirmTitle':confirmation.action==='rollback'?'aw.restoreTitle':'aw.resumeTitle')} onClose={()=>setConfirmation(undefined)} className="aw-confirmation"><div className="pad"><div className="aw-confirm-icon"><ShieldCheck size={28}/></div><p>{t(confirmation.action==='execute'?(confirmation.job.kind==='trash'?'aw.recycleLinks':'aw.executeHint'):'migration.confirm.'+confirmation.action)}</p><div className="aw-confirm-summary"><strong>{t('aw.selected',{count:confirmation.job.summary?.files??0})}</strong><span>{confirmation.job.kind==='trash'?t('aw.recycle'):confirmation.job.destination||t('知识库根目录')}</span></div><footer><button onClick={()=>setConfirmation(undefined)}>{t('取消')}</button><button className="primary" disabled={busy||confirmation.action==='execute'&&staleJobs.has(confirmation.job.id)} onClick={()=>void act(confirmation.job,confirmation.action)}>{t(confirmation.action==='execute'&&confirmation.job.kind==='trash'?'aw.confirmRecycle':'aw.confirmContinue')}</button></footer></div></Modal>}
 </section></div>;
}
