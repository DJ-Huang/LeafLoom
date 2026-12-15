"""Optional real HTTP WebDAV restore, with an ephemeral, loopback-only WsgiDAV."""
from __future__ import annotations

import base64
import hashlib
from io import BytesIO
from pathlib import Path
import shutil
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
from wsgiref.simple_server import WSGIRequestHandler, make_server

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from tests.test_remote_attachments import SOURCE, SECRET
from vault_rag.attachment_server_catalog import sync_catalog
from vault_rag.attachment_verification import verify_original
from vault_rag.local_state import LocalConfig
from vault_rag.remote_attachments import RemoteAttachments


class QuietHandler(WSGIRequestHandler):
    def log_message(self, *args):
        pass


class LoopbackRestore(unittest.TestCase):
    def setUp(self):
        from wsgidav.wsgidav_app import WsgiDAVApp
        temp = tempfile.TemporaryDirectory(prefix='leafloom-dav-')
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.share = self.home / 'share'
        (self.share / 'Incoming').mkdir(parents=True)
        app = WsgiDAVApp({
            'provider_mapping': {'/': str(self.share)},
            'http_authenticator': {'accept_basic': True, 'accept_digest': False, 'default_to_digest': False},
            'simple_dc': {'user_mapping': {'*': {'leafloom': {'password': SECRET}}}},
            'verbose': 0, 'logging': {'enable': False},
        })
        self.gets = []
        def bounded(environ, start_response):
            if environ['REQUEST_METHOD'] == 'GET':
                self.gets.append((environ['PATH_INFO'], environ.get('HTTP_RANGE')))
            # wsgiref exposes the raw socket. The DAV application expects an
            # input stream that reaches EOF at Content-Length, not TCP close.
            stream = environ['wsgi.input']
            environ['wsgi.input'] = BytesIO(stream.read(int(environ.get('CONTENT_LENGTH') or 0)))
            if getattr(self, 'before_http', None):
                response = self.before_http(environ, start_response)
                if response is not None:
                    return response
            return app(environ, start_response)

        server = make_server('127.0.0.1', 0, bounded, handler_class=QuietHandler)
        self.addCleanup(server.server_close)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 5)
        self.addCleanup(server.shutdown)
        self.url = 'http://127.0.0.1:' + str(server.server_port) + '/'

    def client(self, device):
        root = self.home / device / 'vault'
        root.mkdir(parents=True)
        config = LocalConfig(root.parent / 'state')
        config.save({'root': str(root)})
        with patch.object(RemoteAttachments, '_loop', return_value=None):
            manager = RemoteAttachments(config)
        self.addCleanup(manager.stop)
        self.connect(manager, root)
        return root, manager

    def connect(self, manager, root):
        manager.save(str(root), {'sources': [{
            'id': SOURCE, 'username': 'leafloom', 'base_url': self.url, 'allow_private_http': True,
            'upload_directory': 'Incoming', 'membership_mode': 'app_only',
        }], 'default_source': SOURCE})
        manager.set_credentials(SOURCE, 'leafloom', SECRET)

    def test_skill_note_and_copy_are_not_uploads_but_mcp_and_editor_send_originals(self):
        """Separate the common Skill write, disk copy, explicit uploads and list sync."""
        from starlette.testclient import TestClient
        from vault_rag.web_server import create_app
        vault = self.home / 'policy'
        vault.mkdir()
        config = LocalConfig(self.home / 'policy-state')
        root = str(vault)
        config.save({'root': root, 'include_roots': ['']})
        with patch.object(RemoteAttachments, '_loop', return_value=None):
            app = create_app(config, start_background=False)
        remote = app.state.remote_attachments
        with TestClient(app, base_url=app.state.websites.ui_origin, client=('127.0.0.1', 2345)) as client:
            client.get('/')
            csrf = {'X-Vault-CSRF': client.get('/api/session').json()['csrf']}

            def editor(name, body):
                response = client.post('/api/upload', headers=csrf, content=body, params={
                    'root':root, 'name':name, 'central':'true', 'unique':'true'})
                self.assertEqual(response.status_code, 200, response.text)
                return response.json()

            prior = editor('prior.png', b'old local original')
            self.connect(remote, vault)
            later = vault / '_attachments' / 'later.png'
            later.write_bytes(b'direct copy')
            mcp = app.state.mcp_access.configure('local', enabled=True, write=True)['token']
            prefix = 'http://127.0.0.1:' + str(config.data.get('port', 18080))
            rev = config.data['revision']
            skill = {'Authorization':'Bearer ' + (config.directory / 'leafloom-skill-token').read_text().strip()}
            note = '![[' + prior['path'] + ']]\n![[_attachments/later.png]]\n'
            created = client.post(prefix + '/api/leafloom/note-create', headers=skill,
                                  json={'path':'capture.md', 'text':'# Capture\n', 'workspace_revision':rev})
            self.assertEqual(created.status_code, 200, created.text)
            updated = client.post(prefix + '/api/leafloom/note-update', headers=skill,
                                  json={'path':'capture.md', 'text':note, 'workspace_revision':rev,
                                        'expected_revision':created.json()['revision']})
            self.assertEqual(updated.status_code, 200, updated.text)
            self.assertTrue(remote.scan(root, SOURCE)['ok'])
            remote.process_pending()
            self.assertFalse(remote.jobs(root))
            self.assertEqual([p for p in self.share.rglob('*.png')], [])
            web = editor('pasted.png', b'editor upload')
            self.assertTrue(web['pending'])
            original = b'mcp upload'
            mcp_upload = client.post(prefix + '/mcp',
                headers={'Accept': 'application/json, text/event-stream','Authorization':'Bearer ' + mcp},
                json={'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':'vault_files_update','arguments':{
                    'workspace_revision':rev,'operation_id':'d'*32,
                    'request':{'action':'upload','source':'base64','name':'supplied.png',
                               'data_base64':base64.b64encode(original).decode(),
                               'sha256':hashlib.sha256(original).hexdigest()}}}})
            self.assertEqual(mcp_upload.status_code, 200)
            self.assertFalse(mcp_upload.json()['result'].get('isError'))
            remote.process_pending()
            self.assertCountEqual([p.read_bytes() for p in self.share.rglob('*.png')], [original, b'editor upload'])
            self.assertEqual((vault / prior['path']).read_bytes(), b'old local original')
            self.assertEqual(later.read_bytes(), b'direct copy')
            self.assertEqual((vault / 'capture.md').read_text(), note)

    def test_background_worker_finds_direct_copy_and_skill_link_after_opt_in(self):
        from starlette.testclient import TestClient
        from vault_rag import attachment_automation as auto
        from vault_rag.web_server import create_app
        vault = self.home / 'automatic'
        (vault / '_attachments').mkdir(parents=True)
        (vault / 'Media').mkdir()
        config = LocalConfig(self.home / 'automatic-state')
        root = str(vault)
        config.save({'root': root, 'include_roots': ['']})
        old = vault / '_attachments' / 'Archive.png'
        old.write_bytes(b'previously local')
        (vault / 'Media' / 'Untouched.png').write_bytes(b'not an attachment')
        # Only shorten the clock. Do not call process_pending, poll or tick.
        with patch.object(auto, 'SETTLE', 0), patch.object(auto, 'INTERVAL', 1):
            app = create_app(config, start_background=False)
            remote = app.state.remote_attachments
            self.addCleanup(remote.stop)
            self.connect(remote, vault)
            with TestClient(app, base_url=app.state.websites.ui_origin, client=('127.0.0.1', 2346)) as client:
                client.get('/')
                headers = {'X-Vault-CSRF': client.get('/api/session').json()['csrf']}
                endpoint = '/api/attachments/storage/automation'
                def action(kind, **values):
                    response = client.post(endpoint, headers=headers, json={'root': root, 'action': kind, **values})
                    self.assertEqual(response.status_code, 200, response.text)
                    return response.json()
                preview = action('preview', storage_id=SOURCE, folders=['Media'])
                self.assertEqual(preview['paths'], ['_attachments/Archive.png'])
                self.assertFalse(list(self.share.rglob('*.png')))
                state = action('enable', token=preview['token'], include_existing=True, cleanup=False,
                               batch=8, days=30, confirmed=True)
                (vault / '_attachments' / 'New.png').write_bytes(b'new copy')
                linked = vault / 'Media' / 'Picture.png'
                linked.write_bytes(b'explicitly linked')
                note = '# Capture\n\n![[_attachments/New.png]]\n\n![linked](Media/Picture.png)\n'
                app.state.mcp_access.configure('local', enabled=True, write=True)
                skill = {'Authorization':'Bearer ' + (config.directory / 'leafloom-skill-token').read_text().strip()}
                created = client.post('http://127.0.0.1:' + str(config.data.get('port', 18080)) + '/api/leafloom/note-create',
                                      headers=skill, json={'path':'capture.md', 'text':note,
                                                           'workspace_revision':config.data['revision']})
                self.assertEqual(created.status_code, 200, created.text)
                deadline = time.monotonic() + 25
                while time.monotonic() < deadline:
                    current = client.get(endpoint, params={'root': root}).json()
                    if current['counts'].get('retained') == 3:
                        break
                    time.sleep(.15)
                self.assertEqual(current['counts'], {'retained': 3}, current)
                self.assertCountEqual([p.read_bytes() for p in self.share.rglob('*.png')],
                                      [old.read_bytes(), linked.read_bytes(), b'new copy'])
                self.assertEqual((vault / 'capture.md').read_text(), note)
                for name in ('_attachments/Archive.png', '_attachments/New.png', 'Media/Picture.png'):
                    result = client.get('/api/media', params={'root':root, 'path':name})
                    self.assertEqual(result.status_code, 200)
                    self.assertEqual(result.content, (vault / name).read_bytes())
                    self.assertEqual(remote.stat(root, name)['storage_id'], SOURCE)
                action('stop', revision=state['revision'])
                self.assertFalse(client.get(endpoint, params={'root':root}).json()['enabled'])

    def test_real_dav_range_on_either_side_of_the_materialization_cap(self):
        from starlette.testclient import TestClient
        from vault_rag.web_server import create_app
        limit = 64 * 1024**2
        tail = bytes(range(103))
        vault = self.home / 'playback'
        vault.mkdir()
        key = str(vault)
        config = LocalConfig(self.home / 'playback-state')
        config.save({'root': key})
        with patch.object(RemoteAttachments, '_loop', return_value=None):
            app = create_app(config, start_background=False)
        remote = app.state.remote_attachments
        self.connect(remote, vault)
        remote.save(key, {**remote._settings(key), 'cache_max_bytes': limit})
        with TestClient(app, base_url=app.state.websites.ui_origin, client=('127.0.0.1', 2345)) as client:
            client.get('/')
            self.assertEqual(client.get('/api/session').status_code, 200)
            for size in (limit - 1, limit, limit + 1):
                with self.subTest(size=size):
                    # Sparse filler is intentional: exercise content length, offsets
                    # and the suffix bytes over HTTP, not codec support.
                    filename = f'clip-{size}.mp4'
                    original = self.share / 'Incoming' / filename
                    with original.open('wb') as f:
                        f.seek(size - len(tail))
                        f.write(tail)
                    self.assertTrue(remote.scan(key, SOURCE, force_full=True)['ok'])
                    item = next(row for row in remote.list(key)['items'] if row['name'] == filename)
                    self.assertEqual(remote.status(key)['cache']['used_bytes'], 0)
                    self.gets.clear()
                    result = client.get('/api/media', params={'root':key, 'path':item['path']},
                                        headers={'Range':f'bytes=-{len(tail)}'})
                    interval = f'{size-len(tail)}-{size-1}'
                    self.assertEqual(result.status_code, 206)
                    self.assertEqual(result.headers['content-range'], f'bytes {interval}/{size}')
                    self.assertEqual(result.content, tail)
                    self.assertEqual(self.gets, [('/Incoming/' + filename, None if size <= limit else 'bytes=' + interval)])
                    expected = size if size <= limit else len(tail)
                    self.assertEqual(remote.status(key)['cache']['used_bytes'], expected)
                    remote.clear_cache(key)

    def test_copy_both_stores_and_verify_uncached_http(self):
        root, manager = self.client('source')
        name = '_attachments/素材 01.mp4'
        data = bytes(range(256)) * 8193
        digest = hashlib.sha256(data).hexdigest()
        source = root / name
        source.parent.mkdir()
        source.write_bytes(data)
        (root / 'note.md').write_text('[](<'+name+'>)', encoding='utf-8')
        old_id = manager.stat(str(root), name)['asset_id']
        job = manager.migration_plan(str(root), SOURCE, [name])
        done = manager.migrate(str(root), job['id'])
        self.assertEqual(done['state'], 'completed', done.get('error'))
        self.assertFalse(source.exists())
        # Snapshot both stores and replace the server-side tree with its backup.
        restored, client = self.client('target')
        shutil.copytree(root, restored, dirs_exist_ok=True)
        backup = self.home / 'backup'
        shutil.copytree(self.share, backup)
        (self.share / 'Incoming').rename(self.home / 'old-server')
        shutil.copytree(backup / 'Incoming', self.share / 'Incoming')
        key = str(restored)
        self.assertEqual(sync_catalog(client, key, SOURCE, publish_local=False)['members'], 1)
        self.assertEqual(client.stat(key, asset_id=old_id)['asset_id'], done['items'][0]['asset_id'])
        self.assertEqual(client.status(key)['cache']['used_bytes'], 0)
        result = verify_original(client, key, SOURCE, name, digest)
        self.assertEqual(result['status'], 'matched', result)
        self.assertEqual(client.status(key)['cache']['used_bytes'], 0)
        self.assertEqual(client.read_range(key, name, 17, 303)[0], data[17:304])
        self.assertEqual(hashlib.sha256(client.materialize(key, name).read_bytes()).hexdigest(), digest)
        server_original = self.share / done['items'][0]['remote_path']
        server_original.unlink()
        self.assertEqual(verify_original(client, key, SOURCE, name, digest)['status'], 'missing')
        self.assertEqual((backup / done['items'][0]['remote_path']).read_bytes(), data)


if __name__ == '__main__':
    unittest.main()
