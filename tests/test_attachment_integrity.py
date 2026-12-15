"""Never mistake metadata, cached bytes, or an interrupted job for an original."""
import hashlib
import json
import time
import unittest
from unittest.mock import patch

from tests import test_remote_attachments as fixtures
from tests.test_remote_attachments import SOURCE
from vault_rag.attachment_server_catalog import APPLY_BATCH, sync_catalog
from vault_rag.local_state import ConflictError


class IntegrityTests(unittest.TestCase):
    setUp = fixtures.RemoteAttachmentTests.setUp
    tearDown = fixtures.RemoteAttachmentTests.tearDown
    manager_for_config = fixtures.RemoteAttachmentTests.manager_for_config
    put = fixtures.RemoteAttachmentTests.put

    def test_default_publish_guard_and_batched_cold_and_warm_pull(self):
        root = str(self.root)
        self.dav.files['Incoming/a.png'] = b'original'
        self.assertTrue(self.manager.scan(root, SOURCE)['ok'])
        self.assertEqual(sync_catalog(self.manager, root, SOURCE), {'published': 1, 'members': 1})
        # Generate a second batch without pre-seeding the device's receipts.
        name, value = next((name, json.loads(data)) for name, data in self.dav.files.items()
                           if '/members/' in name)
        folder = name.rsplit('/', 1)[0]
        for n in range(APPLY_BATCH):
            entry = dict(value, path=f'Incoming/{n}.png', asset_id=f'{n + 1:032x}', aliases=[f'Notes/{n}.png'])
            content = json.dumps(entry).encode()
            self.dav.files[f'{folder}/{hashlib.sha256(content).hexdigest()}.json'] = content
        for expected in (APPLY_BATCH, 0):
            self.dav.calls.clear()
            with patch.object(self.manager, '_db', wraps=self.manager._db) as opened:
                result = sync_catalog(self.manager, root, SOURCE, publish_local=False)
                self.assertEqual(result['members'], APPLY_BATCH + 1)
                self.assertLess(opened.call_count, 12)
            self.assertEqual(sum(method == 'GET' for method, _ in self.dav.calls), expected)
            self.assertFalse(any(method in {'PUT', 'DELETE'} for method, _ in self.dav.calls))
        with self.assertRaises(InterruptedError):
            sync_catalog(self.manager, root, SOURCE, guard=lambda: self.fail_if_publishing())

    def test_normal_app_only_refresh_cannot_republish_stale_device_data(self):
        root = str(self.root)
        self.dav.files['Incoming/a.png'] = b'original'
        self.manager.scan(root, SOURCE)
        sync_catalog(self.manager, root, SOURCE)
        settings = self.manager._settings(root)
        settings['sources'][0]['membership_mode'] = 'app_only'
        self.manager.save(root, settings)
        for remove in (False, True):
            if remove:
                self.dav.files.clear()
            self.dav.calls.clear()
            self.manager.start_scan(root, SOURCE)
            deadline = time.monotonic() + 10
            while (root, SOURCE) in self.manager.scan_threads:
                if time.monotonic() > deadline:
                    self.fail('Catalog pull did not finish')
                time.sleep(.01)
            self.assertEqual(self.manager.status(root)['sources'][0]['connection']['scan_state'], 'completed')
            self.assertFalse(any(method in {'GET', 'PUT', 'DELETE', 'MKCOL'} for method, _ in self.dav.calls))
            self.assertFalse(any(path == 'Incoming/a.png' for _, path in self.dav.calls))
            if remove:
                self.assertEqual(self.dav.files, {})

    @staticmethod
    def fail_if_publishing():
        raise InterruptedError('cancelled by fixture')

    def test_rejected_batch_leaves_no_partial_alias_or_receipt(self):
        root = str(self.root)
        directory = self.manager._source(SOURCE)['metadata_directory'] + '/attachments/v1/members'
        self.dav.directories.add(directory)
        for n in (1, 2):
            record = {'schema': 'leafloom.attachment-member.v1', 'asset_id': f'{n:032x}', 'path': f'Incoming/{n}.png',
                      'size': 1, 'mtime': '', 'etag': '', 'mime': 'image/png', 'sha256': '', 'aliases': ['same.png']}
            data = json.dumps(record).encode()
            self.dav.files[f'{directory}/{hashlib.sha256(data).hexdigest()}.json'] = data
        with self.assertRaises(ConflictError):
            sync_catalog(self.manager, root, SOURCE, publish_local=False)
        with self.manager._db(root) as db:
            for table in ('assets', 'aliases', 'reference_records'):
                self.assertEqual(db.execute('SELECT COUNT(*) FROM ' + table).fetchone()[0], 0)

    def test_resume_never_drops_local_bytes_if_remote_disappeared_or_changed(self):
        root = str(self.root)
        for phase in ('mapped', 'releasing'):
            for damage in ('missing', 'corrupt'):
                with self.subTest(phase=phase, damage=damage):
                    path = f'_attachments/{phase}-{damage}.png'
                    source = self.put(path, b'original')
                    plan = self.manager.migration_plan(root, SOURCE, [path])
                    stop = (patch('vault_rag.attachment_server_references.publish') if phase == 'mapped'
                            else patch.object(self.manager, '_finish_release'))
                    with stop as operation:
                        operation.side_effect = RuntimeError('interrupted')
                        first = self.manager.migrate(root, plan['id'])
                    item = first['items'][0]
                    self.assertEqual(item['state'], phase)
                    if damage == 'missing':
                        del self.dav.files[item['remote_path']]
                    else:
                        self.dav.files[item['remote_path']] = b'corrupt!'
                    self.dav.calls.clear()
                    recovered = self.manager.migrate(root, plan['id'])
                    self.assertNotEqual(recovered['state'], 'completed')
                    self.assertEqual(source.read_bytes(), b'original')
                    self.assertFalse(any(method in {'PUT', 'DELETE'} for method, _ in self.dav.calls))
                    self.dav.files[item['remote_path']] = b'original'
                    self.assertEqual(self.manager.migrate(root, plan['id'])['state'], 'completed')

    def test_clear_eviction_missing_and_reopen_preserve_replaced_vault_files(self):
        root = str(self.root)
        for action in ('clear', 'evict', 'missing', 'open'):
            with self.subTest(action=action):
                path = f'_attachments/{action}.png'
                original = self.put(path, b'original')
                job = self.manager.migration_plan(root, SOURCE, [path])
                item = self.manager.migrate(root, job['id'])['items'][0]
                self.assertEqual(self.manager.materialize(root, path), original)
                replacement = original.with_suffix('.new')
                replacement.write_bytes(b'new edit')
                replacement.replace(original)
                if action == 'clear':
                    self.manager.clear_cache(root)
                elif action == 'evict':
                    with self.manager.lock:
                        self.manager._evict(root, reserve=self.manager._settings(root)['cache_max_bytes'])
                elif action == 'missing':
                    del self.dav.files[item['remote_path']]
                    self.assertTrue(self.manager.scan(root, SOURCE)['ok'])
                else:
                    cached = self.manager.materialize(root, asset_id=item['asset_id'])
                    self.assertNotEqual(cached, original)
                    self.assertEqual(cached.read_bytes(), b'original')
                self.assertEqual(original.read_bytes(), b'new edit')
                self.manager.clear_cache(root)
                self.assertEqual(original.read_bytes(), b'new edit')

    def test_unrelated_upload_target_is_not_staging_and_cannot_be_evicted(self):
        root = str(self.root)
        for suffix in ('png', 'mp4'):
            with self.subTest(suffix=suffix):
                path = '_attachments/already-there.' + suffix
                original = self.put(path, b'local bytes')
                try:
                    self.manager.queue_upload(root, SOURCE, path, b'other bytes')
                except ConflictError:
                    pass
                self.manager.process_pending()
                self.manager.clear_cache(root)
                self.assertEqual(original.read_bytes(), b'local bytes')

    def test_promote_never_removes_or_adopts_user_replacement(self):
        root = str(self.root)
        for suffix in ('png', 'mp4'):
            with self.subTest(suffix=suffix):
                path = '_attachments/staged.' + suffix
                original = self.put(path, b'original')
                job = self.manager.queue_upload(root, SOURCE, path, original)
                replacement = original.with_suffix('.new')
                replacement.write_bytes(b'new edit')
                replacement.replace(original)
                self.manager.process_pending()
                self.assertEqual(self.dav.files[job['remote_path']], b'original')
                self.manager.clear_cache(root)
                self.assertEqual(original.read_bytes(), b'new edit')

    def test_outbox_is_an_independent_snapshot_during_in_place_edit(self):
        root = str(self.root)
        path = '_attachments/in-place.png'
        source = self.put(path, b'original')
        job = self.manager.queue_upload(root, SOURCE, path, source)
        source.write_bytes(b'new edit')
        self.manager.process_pending()
        self.assertEqual(self.dav.files[job['remote_path']], b'original')
        self.manager.clear_cache(root)
        self.assertEqual(source.read_bytes(), b'new edit')

    def test_identical_replacement_is_not_adopted_during_open(self):
        root = str(self.root)
        path = '_attachments/peer.png'
        source = self.put(path, b'original')
        plan = self.manager.migration_plan(root, SOURCE, [path])
        item = self.manager.migrate(root, plan['id'])['items'][0]
        self.assertEqual(self.manager.materialize(root, path), source)
        other = source.with_suffix('.copy')
        other.write_bytes(b'original')
        other.replace(source)
        self.manager.materialize(root, asset_id=item['asset_id'])
        self.manager.clear_cache(root)
        self.assertEqual(source.read_bytes(), b'original')

    def test_resume_repairs_missing_metadata_before_release(self):
        root = str(self.root)
        path = '_attachments/repaired.png'
        source = self.put(path, b'original')
        old_id = self.manager.stat(root, path)['asset_id']
        plan = self.manager.migration_plan(root, SOURCE, [path])
        with patch.object(self.manager, '_finish_release', side_effect=RuntimeError('interrupted')):
            first = self.manager.migrate(root, plan['id'])
        item = first['items'][0]
        self.assertEqual(item['state'], 'releasing')
        self.dav.files = {item['remote_path']: b'original'}
        self.dav.directories.clear()
        self.assertTrue(source.exists())
        self.assertEqual(self.manager.migrate(root, plan['id'])['state'], 'completed')
        self.assertFalse(source.exists())
        records = [json.loads(data) for name, data in self.dav.files.items() if name.endswith('.json')]
        self.assertTrue(any(old_id in entry.get('asset_ids', []) for entry in records))
        self.assertTrue(any(entry.get('asset_id') == item['asset_id'] and path in entry['aliases'] for entry in records))

    def test_invalid_catalog_records_do_not_create_receipts(self):
        root = str(self.root)
        namespace = self.manager._source(SOURCE)['metadata_directory']
        directory = namespace + '/attachments/v1/members'
        self.dav.directories.add(directory)
        record = {'schema': 'leafloom.attachment-member.v1', 'asset_id': 'f' * 32, 'path': 'Incoming/x.png',
                  'size': 1, 'mtime': '', 'etag': '', 'mime': 'image/png', 'sha256': '', 'aliases': ['x.png']}
        for update in ({'sha256': 'INVALID'}, {'size': True}, {'size': []}, {'size': -1}, {'size': 2 ** 64},
                       {'path': namespace + '/events/event.json'}, {'path': '../escape.png'}, {'aliases': ['/absolute.png']}):
            with self.subTest(update=update):
                data = json.dumps({**record, **update}).encode()
                self.dav.files = {f'{directory}/{hashlib.sha256(data).hexdigest()}.json': data}
                with self.assertRaises(ValueError):
                    sync_catalog(self.manager, root, SOURCE, publish_local=False)
                with self.manager._db(root) as db:
                    for table in ('assets', 'reference_records', 'aliases'):
                        self.assertEqual(db.execute('SELECT COUNT(*) FROM ' + table).fetchone()[0], 0)
