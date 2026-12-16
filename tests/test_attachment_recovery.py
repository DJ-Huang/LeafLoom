"""Cold restore through UI APIs. Fictional WebDAV and filesystem-shaped SMB only."""
import hashlib
import shutil
import threading
import unittest
from unittest.mock import patch

import httpx

from tests import test_attachment_storage_api as fixtures
from tests.test_remote_attachments import SECRET, SOURCE
from tests.test_remote_smb import Peer
from vault_rag.attachment_server_catalog import sync_catalog
from vault_rag.attachment_verification import verify_original


VERIFY = '/api/attachments/storage/verify'
PATH = '_attachments/素材 01.png'
NOTE = 'Notes/scene.md'
TEXT = '![original](<../' + PATH + '>)\n'
ORIGINAL = b'original\x00bytes' * 1024
DIGEST = hashlib.sha256(ORIGINAL).hexdigest()


class RestoreTests(unittest.TestCase):
    def client_for(self, protocol='webdav'):
        peer = fixtures.AttachmentStorageApiTests()
        self.addCleanup(peer.doCleanups)
        peer.setUp()
        address = 'smb://nas/share/' if protocol == 'smb' else fixtures.BASE_URL
        if protocol == 'smb':
            peer.share = peer.home / 'share'
            (peer.share / 'Incoming').mkdir(parents=True)
            peer.remote.transports[SOURCE] = Peer(peer.share)
        with patch.object(fixtures, 'BASE_URL', address):
            peer.configure(default=SOURCE)
        return peer

    def verify(self, peer, path=PATH, sha256='', expected='matched'):
        result = peer.request('POST', VERIFY, json={
            'root': str(peer.root), 'storage_id': SOURCE, 'path': path, 'sha256': sha256,
        }).json()
        self.assertEqual(result['status'], expected, result)
        self.assertFalse(result['changed'])
        self.assertNotIn(SECRET, str(result))
        self.assertNotIn(fixtures.BASE_URL, str(result))
        if expected not in {'matched', 'unverified'}:
            self.assertNotIn('sha256', result)
        return result

    def restore(self, protocol, *, fault=''):
        source = self.client_for(protocol)
        original = source.put(PATH, ORIGINAL)
        source.put(NOTE, TEXT)
        previous = source.remote.stat(str(source.root), PATH)['asset_id']
        plan = source.request('POST', '/api/attachments/storage/migrations', json={
            'root': str(source.root), 'storage_id': SOURCE, 'paths': [PATH],
        }).json()
        self.assertEqual(plan['items'][0]['sha256'], DIGEST)
        source.request('POST', '/api/attachments/storage/jobs/' + plan['job_id'] + '/execute',
                       json={'root': str(source.root), 'confirm': True})
        result = source.wait_job(plan['job_id'])
        self.assertEqual(result['state'], 'completed', result)
        self.assertFalse(original.exists())
        item = result['items'][0]
        physical = item['remote_path']
        # Restore ONLY vault files and a separate copy of the server. Never
        # copy the old device state, manifest, jobs, thumbnails or range cache.
        target = self.client_for(protocol)
        shutil.copytree(source.root, target.root, dirs_exist_ok=True)
        if protocol == 'webdav':
            target.dav.files = dict(source.dav.files)
            target.dav.directories = set(source.dav.directories)
            if fault == 'missing':
                del target.dav.files[physical]
            elif fault == 'corrupt':
                target.dav.files[physical] = b'!' * len(ORIGINAL)
            elif fault == 'metadata':
                target.dav.files = {physical: ORIGINAL}
                target.dav.directories.clear()
        else:
            shutil.copytree(source.share, target.share, dirs_exist_ok=True)
            if fault == 'missing':
                (target.share / physical).unlink()
            elif fault == 'corrupt':
                (target.share / physical).write_bytes(b'!' * len(ORIGINAL))
        root = str(target.root)
        summary = sync_catalog(target.remote, root, SOURCE, publish_local=False)
        self.assertEqual(summary['members'], 0 if fault == 'metadata' else 1)
        self.assertEqual((target.root / NOTE).read_text(), TEXT)
        self.assertFalse((target.root / PATH).exists())
        if fault != 'metadata':
            self.assertEqual(target.remote.stat(root, PATH)['asset_id'], item['asset_id'])
            self.assertEqual(target.remote.stat(root, asset_id=previous)['asset_id'], item['asset_id'])
            self.assertEqual(target.request('GET', '/api/resolve', params={
                'target': '../' + PATH, 'source': NOTE,
            }).json()['candidates'], [PATH])
        return target, item

    def test_inventory_distinguishes_remote_dependency_from_local_file_and_cache(self):
        target, item = self.restore('webdav')
        root = str(target.root)
        self.assertTrue(target.remote.scan(root, SOURCE)['ok'])
        params = {'root': root, 'storage_id': SOURCE}

        def local_observation():
            target.dav.calls.clear()
            response = target.request('GET', '/api/attachments/storage/inventory', params=params).json()
            self.assertFalse(response['changed'])
            self.assertEqual(target.dav.calls, [])
            self.assertNotIn(SECRET, str(response))
            entries = {entry['path']: entry for entry in response['items']}
            self.assertIn(PATH, entries, response)
            return entries[PATH]['local']

        self.assertEqual(local_observation(), 'remote_needed')
        local = target.put(PATH, b'not verified')
        self.assertEqual(local_observation(), 'local_present')
        with target.remote.lock, target.remote._db(root) as db:
            db.execute('INSERT INTO cache(asset_id,file,size,sha256,etag,mtime,accessed,verified,identity)'
                       ' VALUES(?,?,?,?,?,?,?,?,?)',
                       (item['asset_id'], 'vault:' + PATH, len(ORIGINAL), DIGEST, '', '', 0, 0, ''))
        self.assertEqual(local_observation(), 'remote_needed')
        self.assertEqual(local.read_bytes(), b'not verified')
        self.assertEqual((target.root / NOTE).read_text(), TEXT)

    def assert_cold(self, peer):
        with peer.remote._db(str(peer.root)) as db:
            self.assertEqual(db.execute('SELECT COUNT(*) FROM cache').fetchone()[0], 0)
            self.assertEqual(db.execute('SELECT COUNT(*) FROM ranges').fetchone()[0], 0)

    def test_empty_device_original_link_and_sha256_round_trip(self):
        for protocol in ('webdav', 'smb'):
            with self.subTest(protocol=protocol):
                target, item = self.restore(protocol)
                self.assert_cold(target)
                receipt = self.verify(target)
                self.assertEqual((receipt['asset_id'], receipt['sha256'], receipt['reference']),
                                 (item['asset_id'], DIGEST, 'catalog'))
                self.assertEqual(self.verify(target, sha256=DIGEST.upper())['reference'], 'manifest')
                self.verify(target, sha256='0' * 64, expected='mismatch')
                self.assert_cold(target)
                params = {'root': str(target.root), 'path': PATH}
                for _ in range(2):
                    content = target.request('GET', '/api/media', params=params).content
                    self.assertEqual(hashlib.sha256(content).hexdigest(), DIGEST)
                    target.remote.clear_cache(str(target.root))
                    self.assert_cold(target)
                self.assertEqual((target.root / NOTE).read_text(), TEXT)
                self.assertFalse(any(m in {'PUT', 'DELETE', 'MKCOL'} for m, _ in target.dav.calls))

    def test_negative_restores_report_which_part_is_missing(self):
        for protocol in ('webdav', 'smb'):
            for fault in ('missing', 'corrupt'):
                with self.subTest(protocol=protocol, fault=fault):
                    target, _ = self.restore(protocol, fault=fault)
                    self.verify(target, expected='missing' if fault == 'missing' else 'mismatch')
                    self.assert_cold(target)
                    if fault == 'missing':
                        result = target.request('GET', '/api/media', expected=404, params={
                            'root': str(target.root), 'path': PATH,
                        })
                        self.assertEqual(result.json()['error_code'], 'remote_asset_missing')
        target, _ = self.restore('webdav', fault='metadata')
        self.verify(target, expected='unmapped')
        self.assert_cold(target)

    def test_thumbnail_or_warm_cache_cannot_mask_deleted_or_corrupt_original(self):
        target, item = self.restore('webdav')
        params = {'root': str(target.root), 'path': PATH}
        self.assertEqual(target.request('GET', '/api/media', params=params).content, ORIGINAL)
        physical = item['remote_path']
        del target.dav.files[physical]
        self.verify(target, expected='missing')
        target.dav.files[physical] = b'!' * len(ORIGINAL)
        self.verify(target, expected='mismatch')
        target.dav.files[physical] = ORIGINAL
        target.dav.offline = True
        self.verify(target, expected='unavailable')
        with target.remote._db(str(target.root)) as db:
            cache = db.execute('SELECT file FROM cache WHERE asset_id=?', (item['asset_id'],)).fetchone()
        self.assertIsNotNone(cache)
        self.assertEqual(target.remote._cache_file_path(str(target.root), cache[0]).read_bytes(), ORIGINAL)

    def test_unknown_checksum_reports_readability_not_integrity(self):
        peer = self.client_for()
        root = str(peer.root)
        peer.dav.files['Incoming/other.png'] = ORIGINAL
        self.assertTrue(peer.remote.scan(root, SOURCE)['ok'])
        data = self.verify(peer, 'Incoming/other.png', expected='unverified')
        self.assertEqual((data['sha256'], data['reference']), (DIGEST, 'none'))
        self.verify(peer, 'Incoming/other.png', DIGEST)
        self.verify(peer, 'other.png', expected='unmapped')
        self.assert_cold(peer)
        for bad in ({'path': '../other.png'}, {'path': 'https://elsewhere.invalid/x'},
                    {'path': '/absolute'}, {'path': 'x', 'sha256': 'bad'}, {'path': 'x', 'url': 'x'}):
            peer.request('POST', VERIFY, expected=400, json={'root': root, 'storage_id': SOURCE, **bad})
        self.assertEqual(peer.client.post(VERIFY, json={}).status_code, 403)

    def test_interrupted_stream_and_cooperative_cancel_never_issue_success(self):
        for mode in ('cancel', 'disconnect', 'truncated'):
            with self.subTest(mode=mode):
                peer, item = self.restore('webdav')
                cancel = threading.Event()

                class Partial(httpx.SyncByteStream):
                    def __iter__(self):
                        yield ORIGINAL[:128]
                        if mode == 'disconnect':
                            raise httpx.ReadError('fictional disconnect')
                        if mode == 'cancel':
                            cancel.set()
                            yield ORIGINAL[128:]

                def intercept(request):
                    response = peer.dav(request)
                    if request.method == 'GET' and request.url.path.endswith(item['remote_path']):
                        return httpx.Response(200, headers=response.headers, stream=Partial())
                    return response

                peer.remote.transports[SOURCE] = httpx.MockTransport(intercept)
                result = verify_original(peer.remote, str(peer.root), SOURCE, PATH, DIGEST, cancelled=cancel)
                self.assertEqual(result['status'], 'cancelled' if mode == 'cancel' else 'unavailable')
                self.assertNotIn('sha256', result)
                self.assert_cold(peer)
                self.assertEqual(peer.dav.files[item['remote_path']], ORIGINAL)

    def test_bounded_inventory_reports_missing_and_pending_without_fetching_originals(self):
        peer = self.client_for()
        root = str(peer.root)
        for n in range(103):
            peer.dav.files[f'Incoming/{n:03d}.png'] = b'fixture'
        self.assertTrue(peer.remote.scan(root, SOURCE)['ok'])
        del peer.dav.files['Incoming/001.png']
        self.assertTrue(peer.remote.scan(root, SOURCE)['ok'])
        peer.remote.queue_upload(root, SOURCE, '_attachments/pending.png', b'pending')
        peer.dav.calls.clear()
        params = {'root': root, 'storage_id': SOURCE}
        endpoint = '/api/attachments/storage/inventory'
        first = peer.request('GET', endpoint, params=params).json()
        self.assertEqual((first['ready'], first['missing'], first['pending']), (102, 1, 1))
        self.assertEqual(len(first['items']), 100)
        second = peer.request('GET', endpoint, params={**params, 'after': first['next']}).json()
        self.assertEqual((len(second['items']), second['next']), (3, ''))
        self.assertEqual(len({item['asset_id'] for item in first['items'] + second['items']}), 103)
        self.verify(peer, '_attachments/pending.png', expected='not_ready')
        peer.request('GET', endpoint, params={**params, 'after': 'bad'}, expected=400)
        self.assertEqual(peer.dav.calls, [])
