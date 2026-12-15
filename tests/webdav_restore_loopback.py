"""Optional real HTTP WebDAV restore, with an ephemeral, loopback-only WsgiDAV."""
from __future__ import annotations

import hashlib
from io import BytesIO
from pathlib import Path
import shutil
import sys
import tempfile
import threading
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
        def bounded(environ, start_response):
            # wsgiref exposes the raw socket. The DAV application expects an
            # input stream that reaches EOF at Content-Length, not TCP close.
            stream = environ['wsgi.input']
            environ['wsgi.input'] = BytesIO(stream.read(int(environ.get('CONTENT_LENGTH') or 0)))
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
