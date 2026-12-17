"""Automatic original transfer policy on synthetic vaults and provider doubles.

Real WebDAV and the isolated browser restore entry point run separately. Never
use an existing vault, environment credential, or personal network location.
"""
from __future__ import annotations

import base64
import hashlib
import io
import json
import os
from pathlib import Path
import time
import unittest
from unittest.mock import patch

from PIL import Image
from tests import test_attachment_recovery as recovery
from tests.test_attachment_storage_api import CREDENTIAL_REVISION
from tests.test_remote_attachments import SECRET, SOURCE
from vault_rag import attachment_automation as auto
from vault_rag.local_state import ConflictError
from vault_rag.remote_attachments import RemoteAttachments
from vault_rag.remote_webdav import RemoteStorageError

URL = '/api/attachments/storage/automation'
PATH = '_attachments/Coast.png'
NOTE = 'Notebook/Brief.md'
TEXT = '![Harbour](../_attachments/Coast.png)\n'


def image():
    data = io.BytesIO()
    Image.new('RGB', (601, 389), (80, 130, 180)).save(data, 'PNG')
    return data.getvalue()


def originals(peer):
    return {k: v for k, v in peer.dav.files.items() if k.endswith(('.png', '.pdf', '.mp4'))}


class ManagedOriginalTests(unittest.TestCase):
    client_for = recovery.RestoreTests.client_for

    def setUp(self):
        # Advance the scheduler explicitly without wall-clock sleeps.
        for key in ('SETTLE', 'INTERVAL'):
            guard = patch.object(auto, key, 0)
            guard.start()
            self.addCleanup(guard.stop)

    def post(self, peer, action, *, expected=200, **values):
        return peer.request('POST', URL, expected=expected, json={
            'root': str(peer.root), 'action': action, **values,
        }).json()

    def status(self, peer):
        return peer.request('GET', URL, params={'root': str(peer.root)}).json()

    def preview(self, peer, folders=None):
        return self.post(peer, 'preview', folders=folders or [], storage_id=SOURCE)

    def enable(self, peer, *, folders=None, existing=True, cleanup=False, days=30, batch=8):
        review = self.preview(peer, folders)
        return self.post(peer, 'enable', token=review['token'], include_existing=existing,
                         cleanup=cleanup, days=days, batch=batch, confirmed=True)

    def expire(self, peer):
        with peer.remote._db(str(peer.root)) as db:
            db.execute('UPDATE managed_originals SET accessed=1,due=1')

    def old(self, peer, name=PATH, data=None):
        path = peer.put(name, data or image())
        age = time.time() - 60 * auto.DAY
        os.utime(path, (age, age))
        return path

    def test_inspect_external_attachment_without_uploading_or_mutating_policy(self):
        peer = self.client_for()
        root = str(peer.root)
        linked = 'Media/External.png'
        peer.put(linked, image())
        self.old(peer)
        self.assertEqual(self.post(peer, 'diagnose', path=linked)['state'], 'disabled')
        self.enable(peer, folders=['Media'], existing=False)

        def inspect(path, expected):
            before = self.status(peer)
            peer.dav.calls.clear()
            result = self.post(peer, 'diagnose', path=path)
            self.assertEqual(result['state'], expected, result)
            self.assertEqual(result['path'], path)
            self.assertFalse(result['changed'])
            self.assertEqual(peer.dav.calls, [])
            self.assertNotIn(SECRET, str(result))
            self.assertEqual(self.status(peer), before)
            return result

        inspect(PATH, 'excluded')
        inspect(linked, 'not_linked')
        inspect('Media/missing.png', 'missing')
        inspect(peer.put('Outside/Other.png', image()).relative_to(peer.root).as_posix(), 'outside_scope')
        peer.put(NOTE, '![new diagram](../Media/External.png)\n')
        inspect(linked, 'eligible')
        peer.remote.managed.tick()
        peer.remote.managed.tick()
        inspect(linked, 'retained')
        self.assertEqual(originals(peer).popitem()[1], image())
        for invalid in ('../secret.png', '/tmp/picture.png', 'https://fixture.invalid/a.png'):
            result = self.post(peer, 'diagnose', path=invalid, expected=400)
            self.assertEqual(result['review']['kind'], 'diagnosticPath')
            self.assertNotIn(invalid, str(result))
        peer.request('POST', URL, expected=403, headers={
            'Authorization': 'Bearer ' + (peer.config.directory / 'auth-token').read_text().strip(),
        }, json={'root': root, 'action': 'diagnose', 'path': linked})

    def test_policy_never_inferred_from_default_server_or_preview_or_bearer(self):
        peer = self.client_for()
        root = str(peer.root)
        self.old(peer)
        self.assertFalse(self.status(peer)['enabled'])
        self.assertFalse(self.status(peer)['cleanup'])
        item = self.preview(peer)
        self.assertEqual((item['count'], item['bytes'], item['paths']), (1, len(image()), [PATH]))
        self.assertNotIn(SECRET, str(item))
        self.assertNotIn(root, str(item))
        peer.remote.managed.tick()
        self.assertEqual(peer.dav.calls, [])
        options = dict(token=item['token'], include_existing=True, cleanup=False, days=30, batch=8, confirmed=True)
        for change in ({'days': 0}, {'days': True}, {'batch': 33}, {'cleanup': 1}, {'confirmed': False},
                       {'include_existing': 'false'}, {'unknown': True}):
            self.post(peer, 'enable', expected=400, **{**options, **change})
        peer.request('POST', URL, expected=403, headers={
            'Authorization': 'Bearer ' + (peer.config.directory / 'auth-token').read_text().strip(),
        }, json={'root': root, 'action': 'enable', **options})
        self.post(peer, 'preview', expected=409, storage_id='b' * 32, folders=[])
        peer.remote.set_credentials(SOURCE, 'fixture', 'changed', revision='new')
        self.post(peer, 'enable', expected=409, **options)
        peer.configure(default='local')
        self.post(peer, 'preview', expected=400, storage_id=SOURCE, folders=[])
        self.assertFalse(self.status(peer)['enabled'])
        self.assertFalse(originals(peer))

    def test_preview_accepts_empty_extra_folders_and_zero_backlog_without_consent(self):
        for create in (False, True):
            with self.subTest(previous_file=create):
                peer = self.client_for()
                if create:
                    self.old(peer)
                root = str(peer.root)
                self.assertEqual(peer.request('POST', '/api/attachments/storage/test',
                                              json={'root':root, 'storage_id':SOURCE}).json()['state'], 'ready')
                review = self.preview(peer, [])
                self.assertFalse(review['changed'])
                self.assertEqual(review['count'], int(create))
                self.assertFalse(self.status(peer)['enabled'])
                self.assertEqual(originals(peer), {})
                self.post(peer, 'enable', token=review['token'], include_existing=False,
                          cleanup=False, media=False, days=30, batch=8, confirmed=True)
                peer.remote.managed.tick()
                self.assertEqual(originals(peer), {})
                self.old(peer, '_attachments/New.png')
                peer.remote.managed.tick()
                peer.remote.managed.tick()
                self.assertEqual(list(originals(peer).values()), [image()])
                self.assertEqual(self.status(peer)['counts'].get('excluded', 0), int(create))

    def test_actionable_scope_failures_are_local_sanitized_and_do_not_reuse_consent(self):
        for reason, code in (('folder',400), ('managed',400), ('credentials',400), ('project',409),
                             ('limit',400), ('vault',409), ('access',403), ('timeout',504), ('scan',400)):
            with self.subTest(reason=reason):
                peer = self.client_for()
                previous = self.preview(peer)
                root = str(peer.root)
                values = {'root':root, 'action':'preview', 'storage_id':SOURCE, 'folders':[]}
                private = 'private-' + SECRET
                if reason == 'folder':
                    peer.put('Media/a.png', image())
                    values['folders'] = ['Media', 'Missing']
                elif reason == 'managed':
                    peer.put('_attachments', b'blocked by file')
                elif reason == 'credentials':
                    peer.remote.credentials.clear()
                elif reason == 'vault':
                    values['root'] = 'old-' + root
                elif reason == 'project':
                    peer.put('Site/index.html', b'\xff\xfe')
                elif reason == 'limit':
                    self.old(peer)
                from vault_rag import managed_attachment_scope as scope
                faults = {'access':PermissionError(private), 'timeout':TimeoutError(private), 'scan':OSError(private)}
                with patch.object(scope, 'LIMIT', 0 if reason == 'limit' else scope.LIMIT), \
                        patch.object(scope, 'discover_project_dependencies',
                                     side_effect=faults.get(reason, scope.discover_project_dependencies)):
                    result = peer.request('POST', URL, json=values, expected=code)
                expected = {'kind':reason, 'line':2 if reason=='folder' else None}
                if reason == 'project':
                    expected['project'] = 'Site/index.html'
                self.assertEqual(result.json()['review'], expected)
                self.assertNotIn(SECRET, result.text)
                self.assertNotIn(root, result.text)
                self.assertNotIn('token', result.json())
                self.post(peer, 'enable', expected=409, token=previous['token'], include_existing=True,
                          cleanup=False, media=False, days=30, batch=8, confirmed=True)
                self.assertFalse(self.status(peer)['enabled'])
                self.assertEqual(originals(peer), {})

    def test_preview_prunes_cache_but_never_promises_an_excluded_or_disabled_scope(self):
        from vault_rag import managed_attachment_scope as scope
        peer = self.client_for()
        self.old(peer)
        for i in range(4):
            peer.put(f'_attachments/_remote/old/{i}.png', image())
            peer.put(f'_attachments/cache/{i}.png', image())
        with patch.object(scope, 'LIMIT', 1):
            self.assertEqual(self.preview(peer)['paths'], [PATH])
        with patch.dict(peer.remote.config.data, {'exclude_roots': ['_attachments']}):
            self.assertEqual(self.post(peer, 'preview', storage_id=SOURCE, folders=[],
                                       expected=400)['review']['kind'], 'excluded')
        with patch.object(scope, 'extensions_for', return_value=('.svg', '.exe')):
            self.assertEqual(self.post(peer, 'preview', storage_id=SOURCE, folders=[],
                                       expected=400)['review']['kind'], 'types')
        self.assertFalse(self.status(peer)['enabled'])

    def test_late_preview_cannot_restore_an_earlier_scope_after_a_failed_retry(self):
        from vault_rag.managed_attachment_scope import ReviewProblem
        peer = self.client_for()
        worker = peer.remote.managed
        root = str(peer.root)
        snapshot = worker._candidates(root, [], False)

        def reordered(*_):
            with self.assertRaises(ReviewProblem):
                worker.preview(root, ['Missing'], SOURCE)
            return snapshot

        with patch.object(worker, '_candidates', side_effect=reordered), self.assertRaises(ReviewProblem) as stale:
            worker.preview(root, [], SOURCE)
        self.assertEqual(stale.exception.kind, 'changed')
        self.assertIsNone(worker.review)
        self.assertFalse(self.status(peer)['enabled'])

    def test_scope_managed_and_explicitly_reviewed_linked_media_only(self):
        peer = self.client_for()
        self.old(peer)
        for name in ('Media/link.png', 'Media/blue sky.png', 'Media/unlinked.png', 'Media/code.png',
                     'Media/unused.pdf', 'Media/archive.zip', 'Media/readme.md', 'Private/receipt.png',
                     '_attachments/site/panel.png', '_attachments/project/logo.png', '_attachments/global.png',
                     '_attachments/node_modules/third.png', '_attachments/.trash/hidden.png',
                     '_attachments/_remote/server.png', '_attachments/cache/p.png', '_attachments/runtime.exe',
                     '_attachments/draft.png.partial', '_attachments/local/assets.png', '_attachments/local/.git/test.png',
                     '_attachments/DesignProject/banner.png', '_attachments/Registered/asset.png'):
            peer.put(name, name)
        peer.put('_attachments/site/index.html', '<img src="../global.png">')
        peer.put('_attachments/project/package.json', '{}')
        peer.put('_attachments/local/.git/HEAD', 'test')
        peer.put('_attachments/DesignProject/design/studio/project.json', '{}')
        peer.put(NOTE, TEXT + '![[Media/link.png|420]]\n![Sky](../Media/blue%20sky.png)\n'
                 '[zip](../Media/archive.zip)\n[private](../Private/receipt.png)\n'
                 '![bare](unlinked.png)\n~~~\n![example](../Media/code.png)\n~~~\n'
                 '<!-- ![[Media/unused.pdf]] -->\n')
        with patch.object(peer.remote.managed, 'websites') as registry:
            registry.projects = [{'vault': str(peer.root), 'directory': '_attachments/Registered'}]
            self.assertEqual(self.preview(peer)['paths'], [PATH])
            self.assertEqual(set(self.preview(peer, ['Media'])['paths']), {PATH, 'Media/link.png', 'Media/blue sky.png'})
            self.enable(peer, folders=['Media'])
            peer.remote.managed.tick()
            self.assertCountEqual(originals(peer).values(), [image(), b'Media/link.png', b'Media/blue sky.png'])
        for folder in ('.', '..', '/', '*', 'missing', 'Media/../Private', '.cache', '_attachments/_remote'):
            self.post(peer, 'preview', expected=400, folders=[folder], storage_id=SOURCE)

    def test_legacy_manifest_cannot_grant_consent_on_another_device(self):
        from contextlib import closing
        import sqlite3
        from vault_rag.attachment_state import _copy
        peer = self.client_for()
        self.old(peer)
        self.enable(peer, cleanup=True)
        path = peer.remote.manifest_path(str(peer.root))
        target = peer.home / 'restored-manifest.sqlite'
        _copy(path, target)
        with closing(sqlite3.connect(target)) as db:
            self.assertFalse(auto._policy(db)['enabled'])
            self.assertEqual(db.execute('SELECT count(*) FROM managed_originals').fetchone()[0], 0)
        self.assertTrue(self.status(peer)['enabled'])
        self.assertFalse(originals(peer))

    def test_no_symlink_hardlink_or_outside_files(self):
        peer = self.client_for()
        path = self.old(peer)
        external = peer.home / 'unrelated.png'
        external.write_bytes(b'not part of vault')
        try:
            (path.parent / 'external.png').symlink_to(external)
            (path.parent / 'other').symlink_to(peer.home, target_is_directory=True)
            os.link(external, path.parent / 'hard.png')
        except OSError:
            self.skipTest('Filesystem does not allow link fixtures')
        self.assertEqual(self.preview(peer)['paths'], [PATH])
        self.enable(peer)
        path.unlink()
        path.symlink_to(external)
        peer.remote.managed.tick()
        self.assertFalse(originals(peer))
        self.assertEqual(external.read_bytes(), b'not part of vault')

    def test_future_only_stability_pause_batch_rate_and_known_alias_exclusion(self):
        peer = self.client_for()
        self.old(peer)
        self.assertEqual(self.enable(peer, existing=False, batch=1)['counts'], {'excluded': 1})
        self.old(peer, '_attachments/a.png')
        self.old(peer, '_attachments/b.png')
        with patch.object(auto, 'SETTLE', 45):
            peer.remote.managed.tick()
            self.assertEqual(self.status(peer)['counts'], {'excluded': 1, 'pending': 2})
            self.assertFalse(originals(peer))
        self.expire(peer)
        with patch.object(auto, 'INTERVAL', 60):
            peer.remote.managed.tick()
            state = self.status(peer)
            self.assertEqual(len(originals(peer)), 1)
            self.post(peer, 'check', revision=state['revision'])
            peer.remote.managed.tick()
            self.assertEqual(len(originals(peer)), 1)
        self.post(peer, 'stop', revision=state['revision'])
        self.post(peer, 'check', revision=state['revision'], expected=409)
        peer.remote.managed.next_check.clear()
        peer.remote.managed.tick()
        self.assertEqual(len(originals(peer)), 1)
        self.assertFalse(self.status(peer)['enabled'])
        self.assertEqual(self.preview(peer)['paths'], [PATH])

    def test_preview_cannot_authorize_files_that_appeared_before_confirmation(self):
        peer = self.client_for()
        self.old(peer)
        review = self.preview(peer)
        self.old(peer, '_attachments/Unexpected.png')
        self.post(peer, 'enable', expected=409, token=review['token'], include_existing=False,
                  cleanup=False, days=30, batch=8, confirmed=True)
        self.assertFalse(self.status(peer)['enabled'])
        self.assertFalse(originals(peer))

    def test_partial_network_write_is_quarantined_across_retry_and_server_scans(self):
        peer = self.client_for()
        root = str(peer.root)
        path = self.old(peer)
        self.enable(peer)
        peer.dav.interrupt_put = True
        peer.remote.managed.tick()
        self.assertEqual(self.status(peer)['counts'], {'retry': 1})
        self.assertEqual(path.read_bytes(), image())
        partial = next(iter(originals(peer)))
        self.assertEqual(peer.dav.files[partial], image()[:3])
        with peer.remote._db(root) as db:
            interrupted = json.loads(db.execute('SELECT journal FROM managed_originals').fetchone()[0])
            self.assertIn(partial, peer.remote._reserved_paths(db, SOURCE))
        peer.request('POST', '/api/attachments/storage/test', json={'root':root, 'storage_id':SOURCE})
        self.assertTrue(peer.remote.scan(root, SOURCE)['ok'])
        peer.remote.managed.tick()
        self.assertEqual(self.status(peer)['counts'], {'retained': 1})
        current = peer.remote.stat(root, PATH)
        self.assertEqual(current['asset_id'], interrupted['items'][0]['asset_id'])
        self.assertNotEqual(current['remote_path'], partial)
        self.assertEqual(peer.dav.files[current['remote_path']], image())
        self.assertTrue(peer.remote.scan(root, SOURCE)['ok'])
        with peer.remote._db(root) as db:
            self.assertEqual(peer.remote._reserved_paths(db, SOURCE), {partial})
            self.assertIsNone(db.execute('SELECT id FROM assets WHERE path=?', (partial,)).fetchone())
        self.assertEqual(peer.dav.files[partial], image()[:3])
        self.assertEqual(path.read_bytes(), image())
        self.assertFalse(any(method == 'DELETE' for method, _ in peer.dav.calls))

    def test_source_changes_deletions_and_name_collisions_do_not_overwrite(self):
        peer = self.client_for()
        first = self.old(peer)
        second = self.old(peer, '_attachments/gone.png')
        self.enable(peer)
        first.write_bytes(b'changed locally before sending')
        second.unlink()
        peer.remote.managed.tick()
        self.assertEqual(self.status(peer)['counts'], {'conflict': 2})
        self.assertFalse(originals(peer))
        self.assertEqual(first.read_bytes(), b'changed locally before sending')
        self.assertFalse(second.exists())
        peer.put('_attachments/one/Coast.png', b'one')
        peer.put('_attachments/two/Coast.png', b'two')
        peer.remote.managed.tick()
        peer.remote.managed.tick()
        self.assertCountEqual(originals(peer).values(), [b'one', b'two'])
        self.assertEqual(len(set(originals(peer))), 2)
        self.assertFalse(any(method == 'DELETE' for method, _ in peer.dav.calls))

    def test_restart_after_metadata_failure_reuses_remote_path_and_original_id(self):
        peer = self.client_for()
        path = self.old(peer)
        root = str(peer.root)
        old = peer.remote.stat(root, PATH)
        peer.remote.update_metadata(root, PATH, {'description': 'Study', 'tags': ['coast']})
        self.enable(peer)
        with patch('vault_rag.attachment_server_catalog.publish_member',
                   side_effect=RemoteStorageError('provider_offline', 'unreachable')):
            peer.remote.managed.tick()
        self.assertEqual(self.status(peer)['counts'], {'retry': 1})
        self.assertEqual(len(originals(peer)), 1)
        self.assertEqual(path.read_bytes(), image())
        with peer.remote._db(root) as db:
            journal = json.loads(db.execute('SELECT journal FROM managed_originals').fetchone()[0])
        item = journal['items'][0]
        self.assertEqual(item['state'], 'mapped')
        with patch.object(RemoteAttachments, '_loop', return_value=None):
            fresh = RemoteAttachments(peer.config)
        self.addCleanup(fresh.stop)
        fresh.transports[SOURCE] = peer.transport
        fresh.set_credentials(SOURCE, 'leafloom', SECRET, revision=CREDENTIAL_REVISION)
        fresh.managed.tick()
        self.assertEqual(fresh.managed.status(root)['counts'], {'retained': 1})
        self.assertEqual(fresh.stat(root, PATH)['asset_id'], item['asset_id'])
        restored = fresh.stat(root, asset_id=old['asset_id'])
        self.assertEqual((restored['asset_id'], restored['description'], restored['tags']),
                         (item['asset_id'], 'Study', ['coast']))
        self.assertEqual([url for method, url in peer.dav.calls if method == 'PUT' and url.endswith('.png')],
                         [recovery.fixtures.BASE_URL + item['remote_path']])
        self.assertEqual(path.read_bytes(), image())

    def test_offline_queue_keeps_local_version_and_never_changes_target_silently(self):
        peer = self.client_for()
        path = self.old(peer)
        self.enable(peer)
        peer.dav.offline = True
        peer.remote.managed.tick()
        self.assertEqual(self.status(peer)['counts'], {'retry': 1})
        self.assertEqual(path.read_bytes(), image())
        self.assertFalse(originals(peer))
        peer.dav.offline = False
        peer.configure(default='local')
        peer.remote.managed.tick()
        self.assertEqual(self.status(peer)['issue'], 'settings')
        self.assertFalse(originals(peer))
        peer.configure(default=SOURCE)
        # A connection check, not a default-location toggle, clears provider backoff.
        peer.remote.managed.tick()
        self.assertEqual(self.status(peer)['counts'], {'retry': 1})
        peer.request('POST', '/api/attachments/storage/test',
                     json={'root': str(peer.root), 'storage_id': SOURCE})
        peer.remote.managed.tick()
        self.assertEqual(self.status(peer)['counts'], {'retained': 1})
        self.assertEqual(list(originals(peer).values()), [image()])
        self.assertEqual(path.read_bytes(), image())

    def test_managed_retained_copy_is_not_a_second_local_asset_or_lru_cache(self):
        peer = self.client_for()
        path = self.old(peer)
        peer.put(NOTE, TEXT)
        peer.initialize()
        root = str(peer.root)
        self.enable(peer)
        peer.remote.managed.tick()
        self.expire(peer)
        peer.remote.managed.tick()
        peer.remote.clear_cache(root)
        self.assertTrue(path.is_file())
        item = peer.remote.stat(root, PATH)
        self.assertEqual(item['storage_id'], SOURCE)
        self.assertEqual(item['cache_state'], 'complete')
        listed = peer.request('GET', '/api/attachments', params={'root': root}).json()
        self.assertEqual([(v['path'], v['storage_id']) for v in listed['items']], [(PATH, SOURCE)])
        peer.dav.offline = True
        content = peer.request('GET', '/api/media', params={'root': root, 'path': PATH}).content
        self.assertEqual(content, image())
        self.assertEqual(self.status(peer)['counts'], {'retained': 1})
        self.assertEqual((peer.root / NOTE).read_text(), TEXT)

    def test_retained_original_stays_readable_without_claiming_a_missing_server_copy(self):
        from vault_rag.attachment_verification import verify_original
        peer = self.client_for()
        root = str(peer.root)
        path = self.old(peer)
        peer.put(NOTE, TEXT)
        peer.initialize()
        self.enable(peer, cleanup=True)
        peer.remote.managed.tick()
        del peer.dav.files[next(iter(originals(peer)))]
        self.assertTrue(peer.remote.scan(root, SOURCE, force_full=True)['ok'])
        self.assertEqual(verify_original(peer.remote, root, SOURCE, PATH)['status'], 'missing')
        self.assertEqual(peer.remote.stat(root, PATH)['state'], 'missing')
        self.assertEqual(peer.request('GET', '/api/media', params={'root':root, 'path':PATH}).content, image())
        local = peer.request('GET', '/api/attachments', params={'root':root, 'source':'local'}).json()
        self.assertIn(PATH, [item['path'] for item in local['items']])
        self.expire(peer)
        peer.remote.managed.tick()
        self.assertEqual(path.read_bytes(), image())
        self.assertFalse(originals(peer))

    def test_timed_release_keeps_thumbnail_then_reopens_original_by_unchanged_note_link(self):
        for protocol in ('webdav', 'smb'):
            with self.subTest(protocol=protocol):
                peer = self.client_for(protocol)
                root = str(peer.root)
                path = self.old(peer)
                peer.put(NOTE, TEXT)
                self.enable(peer, cleanup=True)
                peer.remote.managed.tick()
                self.assertEqual(self.status(peer)['counts'], {'retained': 1})
                asset = peer.remote.stat(root, PATH)['asset_id']
                peer.remote.managed.tick()
                self.assertTrue(path.is_file(), 'Recent transfers have a full grace period')
                self.expire(peer)
                peer.remote.managed.tick()
                state = self.status(peer)
                self.assertEqual(state['counts'], {'released': 1}, state)
                self.assertFalse(path.exists())
                params = {'root': root, 'path': PATH}
                preview = peer.request('GET', '/api/attachments/thumbnail', params=params).content
                self.assertNotEqual(preview, image())
                with Image.open(io.BytesIO(preview)) as thumb:
                    self.assertEqual(thumb.format, 'WEBP')
                    self.assertEqual(max(thumb.size), 256)
                self.assertFalse(path.exists(), 'Grid preview must not transfer the original')
                self.assertEqual(peer.request('GET', '/api/resolve', params={
                    'target': '../' + PATH, 'source': NOTE,
                }).json()['candidates'], [PATH])
                full = peer.request('GET', '/api/media', params=params).content
                self.assertEqual(hashlib.sha256(full).digest(), hashlib.sha256(image()).digest())
                self.assertEqual(peer.remote.stat(root, PATH)['asset_id'], asset)
                self.assertEqual(path.read_bytes(), image())
                self.assertEqual((peer.root / NOTE).read_text(), TEXT)
                peer.remote.clear_cache(root)
                peer.remote.managed.tick()
                self.assertTrue(path.is_file())
                self.assertEqual(self.status(peer)['counts'], {'retained': 1})
                self.assertEqual(self.preview(peer)['count'], 0)

    def test_cleanup_fails_closed_on_faults_changes_shared_and_active_or_recent_copies(self):
        for fault in ('offline', 'missing', 'corrupt', 'catalog', 'reference', 'busy', 'shared',
                      'short-name', 'css', 'text', 'database', 'unlinked', 'unreadable', 'changed', 'recent', 'broken'):
            with self.subTest(fault=fault):
                peer = self.client_for()
                path = self.old(peer, data=b'invalid-image' if fault == 'broken' else image())
                peer.put(NOTE, TEXT)
                root = str(peer.root)
                self.enable(peer, cleanup=True)
                peer.remote.managed.tick()
                self.expire(peer)
                asset = peer.remote.stat(root, PATH)['asset_id']
                remote = next(iter(originals(peer)))
                if fault == 'offline':
                    peer.dav.offline = True
                elif fault == 'missing':
                    del peer.dav.files[remote]
                elif fault == 'corrupt':
                    peer.dav.files[remote] = b'!' * len(image())
                elif fault == 'catalog':
                    del peer.dav.files[next(k for k in peer.dav.files if '/members/' in k)]
                elif fault == 'reference':
                    del peer.dav.files[next(k for k in peer.dav.files if k.endswith('.json') and '/members/' not in k)]
                elif fault == 'unreadable':
                    peer.put('Notebook/Unknown.md', b'\xff\xfe')
                elif fault == 'unlinked':
                    (peer.root / NOTE).unlink()
                elif fault == 'busy':
                    self.addCleanup(peer.remote.acquire_cache_read(root, asset))
                elif fault == 'shared':
                    peer.put('Notebook/Other.md', TEXT)
                elif fault == 'short-name':
                    peer.put('Notebook/Other.md', '![[Coast.png|160]]')
                elif fault == 'css':
                    peer.put('Notebook/Other.md', '<div style="background:url(../_attachments/Coast.png)"></div>')
                elif fault == 'text':
                    peer.put('Notebook/Other.txt', 'See ../_attachments/Coast%2Epng')
                elif fault == 'database':
                    peer.put('Notebook/Other.base', '{"cover":"_attachments/Coast.png"}')
                elif fault == 'changed':
                    path.write_bytes(b'replacement')
                elif fault == 'recent':
                    self.assertEqual(peer.request('GET', '/api/media',
                                                 params={'root': root, 'path': PATH}).content, image())
                before = path.read_bytes()
                peer.remote.managed.tick()
                self.assertEqual(path.read_bytes(), before)
                self.assertNotIn('released', self.status(peer)['counts'])
                self.assertFalse(any(method == 'DELETE' for method, _ in peer.dav.calls))

    def test_restart_with_equal_length_and_restored_mtime_never_releases_the_replacement(self):
        peer = self.client_for()
        root = str(peer.root)
        path = self.old(peer)
        peer.put(NOTE, TEXT)
        self.enable(peer, cleanup=True)
        peer.remote.managed.tick()
        self.assertEqual(self.status(peer)['counts'], {'retained': 1})
        self.expire(peer)
        original = path.stat()
        replacement = image()[:-1] + bytes([image()[-1] ^ 1])
        path.write_bytes(replacement)
        os.utime(path, ns=(original.st_atime_ns, original.st_mtime_ns))
        self.assertEqual((path.stat().st_size, path.stat().st_mtime_ns),
                         (original.st_size, original.st_mtime_ns))
        # Simulate a filesystem without a useful change stamp. Even here the
        # full hash, rather than A's receipt or timestamps, must protect B.
        from vault_rag.managed_attachment_scope import identity
        with peer.remote._db(root) as db:
            db.execute('UPDATE managed_originals SET identity=?', (auto._json(identity(path.stat())),))
        with patch.object(RemoteAttachments, '_loop', return_value=None):
            fresh = RemoteAttachments(peer.config)
        self.addCleanup(fresh.stop)
        fresh.transports[SOURCE] = peer.transport
        fresh.set_credentials(SOURCE, 'leafloom', SECRET, revision=CREDENTIAL_REVISION)
        fresh.managed.tick()
        self.assertEqual(fresh.managed.status(root)['counts'], {'conflict': 1})
        self.assertEqual(path.read_bytes(), replacement)
        self.assertEqual(peer.request('GET', '/api/media', params={'root':root, 'path':PATH}).content, replacement)
        self.assertEqual(list(originals(peer).values()), [image()])
        self.assertEqual((peer.root / NOTE).read_text(), TEXT)

    def test_media_requires_expanded_consent_and_a_fresh_local_preview_lease(self):
        peer = self.client_for()
        name = '_attachments/Clip.mp4'
        path = self.old(peer, name, b'synthetic recording')
        peer.put(NOTE, TEXT.replace(PATH, name))
        self.enable(peer, cleanup=True)  # earlier image-only approval
        peer.remote.managed.tick()
        self.expire(peer)
        peer.remote.managed.tick()
        self.assertEqual(self.status(peer)['items'][0]['reason'], 'protected')
        self.assertFalse(peer.remote.managed.posters.pending)
        self.post(peer, 'stop', revision=self.status(peer)['revision'])
        root = str(peer.root)
        self.post(peer, 'enable', token=self.preview(peer)['token'], confirmed=True, include_existing=True,
                  media=True, cleanup=True, days=30, batch=8)
        self.expire(peer)
        peer.remote.managed.tick()
        self.assertEqual(self.status(peer)['items'][0]['reason'], 'preview')
        lease = self.post(peer, 'claim-preview')
        self.assertEqual(lease['mime'], 'video/mp4')
        token = lease['token']
        self.assertNotIn('token', self.post(peer, 'claim-preview'))
        with self.assertRaises(ConflictError):
            peer.remote.managed.posters.source(root, 'not-the-lease')
        self.assertEqual(peer.request('GET', URL+'/preview', params={'root':root,'token':token}).content,
                         path.read_bytes())
        self.post(peer, 'finish-preview', token=token, image='')
        self.assertEqual(self.status(peer)['items'][0]['reason'], 'unsupportedPreview')
        with self.assertRaises(ConflictError):
            peer.remote.managed.posters.finish(root, token, '')
        self.expire(peer)
        peer.remote.managed.tick()
        lease = self.post(peer, 'claim-preview')
        self.post(peer, 'stop', revision=self.status(peer)['revision'])
        with self.assertRaises(ConflictError):
            peer.remote.managed.posters.finish(root, lease['token'], '')
        self.assertEqual(path.read_bytes(), b'synthetic recording')

    def test_preview_is_not_authority_to_release_an_unseekable_or_modified_video(self):
        for fault in ('range', 'preview', 'replacement', 'offline', 'blank', 'oversize', 'changed-note'):
            with self.subTest(fault=fault):
                peer = self.client_for()
                name = '_attachments/Clip.mp4'
                path = self.old(peer, name, b'video original' * 50)
                note = TEXT.replace(PATH, name)
                peer.put(NOTE, note)
                self.post(peer, 'enable', token=self.preview(peer)['token'], confirmed=True, include_existing=True,
                          media=True, cleanup=True, days=30, batch=8)
                remote = peer.remote
                remote.managed.tick()
                self.expire(peer)
                remote.managed.tick()
                token = self.post(peer, 'claim-preview')['token']
                output = io.BytesIO()
                thumbnail = Image.new('RGB', (300 if fault=='oversize' else 160, 84), 'navy')
                if fault != 'blank':
                    thumbnail.paste('orange', (23,22,68,47))
                thumbnail.save(output, 'WEBP')
                payload = base64.b64encode(output.getvalue()).decode()
                if fault in {'blank','oversize'}:
                    with self.assertRaises(ValueError):
                        remote.managed.posters.finish(str(peer.root), token, payload)
                else:
                    self.post(peer, 'finish-preview', token=token, image=payload)
                if fault == 'range':
                    peer.dav.bad_range = True
                elif fault == 'preview':
                    files = remote._files().state_path('remote-attachment-thumbnails')
                    next(files.glob('poster-*.webp')).write_bytes(b'corrupt')
                elif fault == 'replacement':
                    path.write_bytes(b'video replaced' * 50)
                elif fault == 'offline':
                    peer.dav.offline = True
                elif fault == 'changed-note':
                    original = remote.managed._verify_link

                    def second_link(*args):
                        value = original(*args)
                        peer.put('Notebook/Another.md', note)
                        return value
                    remote.managed._verify_link = second_link
                before = path.read_bytes()
                remote.managed.tick()
                self.assertEqual(path.read_bytes(), before)
                self.assertNotIn('released', self.status(peer)['counts'])
                self.assertFalse(any(method=='DELETE' for method,_ in peer.dav.calls))

    def test_progress_counts_this_batch_only_and_summary_never_walks_the_library(self):
        peer = self.client_for()
        self.old(peer)
        self.enable(peer, existing=False)
        mgr = peer.remote.managed
        mgr.tick()
        self.assertEqual(self.status(peer)['progress']['total'], 0)
        self.old(peer, '_attachments/Next.png')
        mgr.tick()
        mgr.tick()
        with patch.object(auto, 'discover', side_effect=AssertionError('Unexpected scan')):
            status = peer.request('GET', URL, params={'root': str(peer.root), 'summary': 'true'}).json()
        self.assertEqual(status['items'], [])
        self.assertEqual(status['counts'], {'excluded': 1, 'retained': 1})
        progress = status['progress']
        self.assertEqual((progress['verified'], progress['total']), (1, 1))

    def test_external_replacement_after_release_cannot_inherit_old_receipt(self):
        peer = self.client_for()
        path = self.old(peer)
        peer.put(NOTE, TEXT)
        self.enable(peer, cleanup=True)
        mgr = peer.remote.managed
        mgr.tick()
        self.expire(peer)
        mgr.tick()
        self.assertFalse(path.exists())
        path.write_bytes(b'manual replacement')
        mgr.tick()
        self.assertEqual(self.status(peer)['counts'], {'conflict': 1})
        self.assertEqual(self.status(peer)['progress']['verified'], 0)
        self.assertEqual(path.read_bytes(), b'manual replacement')

    def test_stopping_during_verification_preserves_the_only_local_original(self):
        peer = self.client_for()
        path = self.old(peer)
        peer.put(NOTE, TEXT)
        revision = self.enable(peer, cleanup=True)['revision']
        peer.remote.managed.tick()
        self.expire(peer)
        verify = peer.remote.managed._verify_link

        def stop(*args):
            current = verify(*args)
            peer.remote.managed.action(str(peer.root), revision, 'stop')
            return current

        with patch.object(peer.remote.managed, '_verify_link', stop):
            peer.remote.managed.tick()
        self.assertFalse(self.status(peer)['enabled'])
        self.assertEqual(path.read_bytes(), image())
        self.assertFalse(any(path.parent.glob('.leafloom-retire-*')))

    def test_application_upload_and_direct_copy_share_policy_without_a_second_put(self):
        peer = self.client_for()
        self.enable(peer)
        root = str(peer.root)
        response = peer.request('POST', '/api/upload', params={
            'name': 'Editor.png', 'central': 'true', 'root': root,
        }, content=image()).json()
        peer.remote.process_pending()
        target = peer.root / response['path']
        peer.remote.clear_cache(root)
        self.assertEqual(target.read_bytes(), image())
        self.old(peer)
        for _ in range(3):
            peer.remote.managed.tick()
        self.assertEqual(self.status(peer)['counts'], {'retained': 2})
        self.assertEqual(len(originals(peer)), 2)
        self.assertEqual(sum(m == 'PUT' and u.endswith('.png') for m, u in peer.dav.calls), 2)
        self.assertEqual(peer.remote.stat(root, response['path'])['storage_id'], SOURCE)

    def test_interrupted_release_claim_is_recovered_but_never_overwrites_a_new_file(self):
        for replacement in (True, False):
            with self.subTest(replacement=replacement):
                peer = self.client_for()
                path = self.old(peer)
                self.enable(peer, cleanup=True)
                peer.remote.managed.tick()
                marker = 'a' * 32
                claim = path.with_name('.leafloom-retire-' + marker)
                with peer.remote._db(str(peer.root)) as db:
                    db.execute("UPDATE managed_originals SET state='releasing',claim=?", (marker,))
                path.rename(claim)
                if replacement:
                    path.write_bytes(b'different')
                peer.remote.managed.tick()
                if replacement:
                    self.assertEqual(path.read_bytes(), b'different')
                    self.assertEqual(claim.read_bytes(), image())
                    self.assertEqual(self.status(peer)['counts'], {'conflict': 1})
                else:
                    self.assertEqual(path.read_bytes(), image())
                    self.assertFalse(claim.exists())
                    self.assertEqual(self.status(peer)['counts'], {'retained': 1})


if __name__ == '__main__':
    unittest.main()
