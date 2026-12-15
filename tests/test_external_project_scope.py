"""Regression: a connected server must not depend on an external editor registration."""
from __future__ import annotations

import json
from pathlib import Path
import unittest
from unittest.mock import patch

from tests import test_attachment_automation as uploads
from tests.standalone_project import make_project, make_legacy
from vault_rag.design_locations import DesignLocations, vault_projects
from vault_rag.html_projects import HtmlProjects


class ExternalProjectScope(unittest.TestCase):
    client_for = uploads.ManagedOriginalTests.client_for
    old = uploads.ManagedOriginalTests.old
    preview = uploads.ManagedOriginalTests.preview
    post = uploads.ManagedOriginalTests.post
    status = uploads.ManagedOriginalTests.status

    def setUp(self):
        self.peer = self.client_for()
        self.root = str(self.peer.root)
        self.sites = self.peer.app.state.websites
        self.old(self.peer)
        self.peer.put(uploads.NOTE, uploads.TEXT.encode())

    def review(self):
        p = self.peer
        connection = p.request('POST', '/api/attachments/storage/test', json={
            'root': self.root, 'storage_id': uploads.SOURCE,
        }).json()
        self.assertEqual(connection['state'], 'ready')
        review = self.preview(p)
        self.assertEqual(review['paths'], [uploads.PATH])
        self.assertEqual(review['folders'], [])
        self.assertFalse(self.status(p)['enabled'])
        self.assertFalse(any(method == 'PUT' for method, _ in p.dav.calls))

    def detached(self):
        p = self.peer
        self.assertEqual(p.request('GET', '/api/html-projects', params={'root': self.root}).json()['projects'], [])
        self.assertEqual(p.request('GET', '/api/design/projects').json()['projects'], [])
        self.assertEqual(p.request('GET', '/api/design/workspace').json()['meta'], {})

    def open(self, project):
        result = self.peer.request('POST', '/api/design/external', json={'root': self.root, 'path': str(project)}).json()
        self.assertTrue(result['project']['external'])
        self.assertTrue(result['project']['readOnly'])
        self.assertEqual(result['project']['directory'], project.as_posix())
        return result['project']

    def test_open_document_preview_and_reopen_never_register_or_write(self):
        p = self.peer
        outside = make_project(p.home)
        content = {file: file.read_bytes() for file in outside.rglob('*') if file.is_file()}
        saved = p.config.path.read_bytes()
        self.detached()
        files = p.remote.runtime.files
        workspace = files.state_path('design-studio', 'workspace.json')
        with patch.object(files, 'changed', wraps=files.changed) as changed:
            item = self.open(outside)
            self.assertTrue(item['html_project_id'])
            body = {'root': self.root, 'directory': item['directory']}
            doc = p.request('GET', '/api/design/document', params=dict(body, view='true')).json()
            self.assertTrue(doc['readOnly'])
            self.assertEqual(doc['document']['id'], 'outside-doc')
            preview = p.request('POST', '/api/design/session', json=body).json()
            self.assertEqual(preview['entry'], '/Design/studio/runtime.html')
            html = p.request('POST', '/api/html-projects', json=dict(body, entry=item['entry'])).json()
            self.assertTrue(html['external'])
            self.assertNotIn('vault', html)
            self.assertEqual(html['id'], item['html_project_id'])
            self.detached()
            self.assertFalse(workspace.exists())
            self.assertFalse(self.sites.registry_file.exists())
            self.assertEqual(self.sites.projects, [])
            self.assertEqual(p.config.path.read_bytes(), saved)
            changed.assert_not_called()
        self.review()
        self.assertEqual(content, {file: file.read_bytes() for file in outside.rglob('*') if file.is_file()})
        # A restarted process cannot reuse the old ID or write permission.
        self.assertIsNone(DesignLocations(p.config).project(item['directory']))
        self.assertIsNone(HtmlProjects(p.config, self.sites.port)._project(self.root, html['id']))
        state = p.request('GET', '/api/design/workspace').json()
        p.request('POST', '/api/design/external/remove', json=dict(
            body, expected_revision=state['revision'], operation_id='close-outside'))
        self.assertIsNone(self.sites._project(self.root, html['id']))
        self.assertNotIn(preview['id'], self.sites.sessions)
        self.assertNotEqual(self.open(outside)['html_project_id'], html['id'])
        self.assertFalse(self.sites.registry_file.exists())

    def test_edits_undo_and_reopening_stay_in_external_document_and_local_history(self):
        p = self.peer
        project = make_project(p.home)
        item = self.open(project)
        body = {'root': self.root, 'directory': item['directory']}
        file = project / 'Design/studio/project.json'
        original = file.read_bytes()
        vault_history = p.remote.runtime.files.state_path('design-studio', 'outside-doc')
        local_history = p.config.directory / 'external-design-history'
        self.assertFalse(local_history.exists())
        self.assertFalse(vault_history.exists())
        with patch.object(p.remote.runtime.files, 'changed') as changed:
            enabled = p.request('POST', '/api/design/external/enable', json=body).json()
            self.assertFalse(enabled['project']['readOnly'])
            self.assertEqual(file.read_bytes(), original)
            saved = p.request('POST', '/api/design/operations', json=dict(
                body, expected_revision=enabled['revision'], operation_id='update-standalone',
                commands=[{'type': 'page.update', 'page_id': 'cover', 'patch': {'name': 'Revised'}}],
            )).json()
            self.assertEqual(json.loads(file.read_bytes())['pages'][0]['name'], 'Revised')
            self.assertEqual(saved['document']['id'], 'outside-doc')
            self.assertTrue(any(local_history.rglob('history.sqlite3')))
            self.assertFalse(vault_history.exists())
            p.request('POST', '/api/design/history', json=dict(
                body, action='undo', expected_revision=saved['revision'], operation_id='undo-standalone'))
            self.assertEqual(json.loads(file.read_bytes())['pages'][0]['name'], 'Cover')
            changed.assert_not_called()
        self.detached()
        self.review()
        other = p.home / 'Other'
        other.mkdir()
        p.config.save({'root': str(other)})
        p.config.save({'root': self.root})
        self.assertIsNone(self.sites.locations.project(item['directory']))
        self.assertIsNone(self.sites._project(self.root, item['html_project_id']))
        reopened = self.open(project)
        self.assertTrue(reopened['readOnly'])
        self.assertEqual(reopened['id'], item['id'])

    def test_standalone_import_and_preview_are_declared_session_only(self):
        p = self.peer
        project = make_project(p.home)
        directory = self.open(project)['directory']
        body = {'root': self.root, 'directory': directory}
        enabled = p.request('POST', '/api/design/external/enable', json=body).json()
        image = uploads.image()
        saved = p.request('POST', '/api/design/assets', params=dict(body, name='Portrait.png',
                          expected_revision=enabled['revision'], operation_id='import-standalone'),
                          content=image).json()
        asset = saved['asset']['path']
        self.assertEqual((project / asset).read_bytes(), image)
        url = '/api/design/external/image'
        params = {'directory': directory, 'image': asset}
        result = p.request('GET', url, params=params)
        self.assertEqual(result.content, image)
        self.assertIn('no-store', result.headers['Cache-Control'])
        for invalid in ('_attachments/Outside.png', 'Design/studio/project.json', '../vault/_attachments/Coast.png'):
            p.request('GET', url, params=dict(params, image=invalid), expected=400)
        self.detached()
        self.review()
        self.sites.close_external(directory)
        p.request('GET', url, params=params, expected=400)

    def test_legacy_html_authorization_can_edit_without_overwriting_other_boards(self):
        p = self.peer
        project = make_legacy(p.home)
        item = self.open(project)
        self.assertFalse(item['managed'])
        body = {'root': self.root, 'directory': item['directory']}
        page = p.request('POST', '/api/html-sessions', json=dict(
            body, path=item['entry'], project_id=item['html_project_id'])).json()
        self.assertEqual(page['entry'], '/index.html')
        values = dict(body, board_id='main', transforms={'title': {'tx': 14}})
        p.request('POST', '/api/design/projects/transforms', json=values, expected=400)
        with patch.object(p.remote.runtime.files, 'changed') as changed:
            p.request('POST', '/api/design/external/enable', json=body)
            p.request('POST', '/api/design/projects/transforms', json=values)
            p.request('POST', '/api/design/projects/screens', json=dict(body, screen_id='main', name='After'))
            changed.assert_not_called()
        self.assertFalse((project / 'Design/studio/runtime.html').exists())
        design = project / 'Design'
        update = json.loads((design / 'layer-transforms.json').read_bytes())['boards']
        self.assertEqual(update['main']['title']['tx'], 14)
        self.assertEqual(update['other']['title']['tx'], 7)
        self.assertEqual(json.loads((design / 'screens.json').read_bytes())['screens'][0]['name'], 'After')
        self.assertFalse(self.sites.registry_file.exists())
        self.detached()
        self.review()

    def test_vault_project_registration_edit_and_history_remain_local(self):
        p = self.peer
        body = {'root': self.root, 'directory': 'Projects/InVault'}
        created = p.request('POST', '/api/design/projects', json=dict(body, name='Local', managed=True)).json()
        project = created['project']
        self.assertFalse(project.get('external'))
        self.assertTrue(self.sites.registry_file.exists())
        self.assertEqual(self.sites.list(self.root)['projects'][0]['directory'], body['directory'])
        doc = p.request('GET', '/api/design/document', params=body).json()
        page = doc['document']['pages'][0]
        p.request('POST', '/api/design/operations', json=dict(
            body, expected_revision=doc['revision'], operation_id='vault-edit',
            commands=[{'type': 'page.update', 'page_id': page['id'], 'patch': {'name': 'Local edit'}}],
        ))
        reread = p.request('GET', '/api/design/document', params=body).json()
        self.assertEqual(reread['document']['pages'][0]['name'], 'Local edit')
        self.assertTrue(p.remote.runtime.files.state_path(
            'design-studio', doc['document']['id'], 'history.sqlite3').is_file())
        self.assertFalse((p.config.directory / 'external-design-history').exists())
        self.old(p, 'Projects/InVault/Design/Assets/Local.png')
        self.review()

    def test_old_external_registry_and_recents_are_dormant_without_deleting_them(self):
        p = self.peer
        outside = make_project(p.home)
        directory = outside.as_posix()
        old = dict(id='obsolete', directory=directory, entry=directory+'/Design/studio/runtime.html',
                   vault=self.root, spa=False)
        self.sites.registry_file.write_text(json.dumps([old]), encoding='utf-8')
        self.sites.projects = [old]
        legacy = [{'path': directory, 'writable': True}]
        p.config.data['design_external_projects'] = legacy
        workspace = p.remote.runtime.files.state_path('design-studio', 'workspace.json')
        workspace.parent.mkdir(parents=True, exist_ok=True)
        workspace.write_text(json.dumps({'version': 1, 'meta': {directory: {'favorite': True, 'deleted': True}},
                                         'library': {}, 'history': [], 'cursor': 0}), encoding='utf-8')
        before = {file: file.read_bytes() for file in (self.sites.registry_file, workspace)}
        self.assertIsNone(self.sites._project(self.root, 'obsolete'))
        self.assertEqual(self.sites.locations.entries(), [])
        self.detached()
        self.review()
        self.assertNotEqual(self.open(outside)['html_project_id'], 'obsolete')
        # A disconnected volume must not be consulted even for a stat.
        moved = outside.rename(p.home / 'Disconnected')
        original = Path.stat

        def guard(path, *args, **kwargs):
            if path.is_relative_to(outside):
                raise AssertionError('Attempted to inspect an external directory during vault discovery')
            return original(path, *args, **kwargs)

        with patch.object(Path, 'stat', guard):
            self.detached()
            self.review()
        self.assertTrue(moved.is_dir())
        from scripts.localize_html_attachments import plan
        with patch('builtins.print'):
            self.assertEqual(plan(p.config, self.sites)['registry'], [])
        self.assertEqual(p.config.data['design_external_projects'], legacy)
        self.assertEqual(before, {file: file.read_bytes() for file in before})

    def test_absolute_vault_registration_is_normalized_and_protects_its_files(self):
        p = self.peer
        self.old(p, '_attachments/Website/Shared.png')
        entry = p.put('_attachments/Website/index.html', b'<img src="Shared.png">')
        directory = entry.parent
        created = p.request('POST', '/api/html-projects', json={
            'root': self.root, 'directory': str(directory), 'entry': str(entry),
        }).json()
        self.assertEqual(created['directory'], '_attachments/Website')
        self.assertFalse(created.get('external'))
        self.assertTrue(self.sites.registry_file.exists())
        self.sites.projects = [dict(created, directory=str(directory), entry=str(entry))]
        self.assertEqual(self.sites.list(self.root)['projects'], [created])
        self.review()

    def test_foreign_absolute_keys_are_ignored_but_bad_local_paths_block(self):
        for key in (r'D:\Studio\Demo', 'D:/Studio/Demo', '/Volumes/Offline/Studio', '//server/share/Example'):
            with self.subTest(key=key):
                if Path(key).is_relative_to(self.peer.root):
                    continue
                self.sites.projects = [{'vault': self.root, 'directory': key, 'entry': key+'/index.html'}]
                self.review()
        for key in ('../Private', 'C:ambiguous', 'Folder/../Project', '//bad/ambiguous'):
            with self.subTest(key=key):
                self.sites.projects = [{'vault': self.root, 'directory': key}]
                failed = self.post(self.peer, 'preview', folders=[], storage_id=uploads.SOURCE, expected=409)
                self.assertEqual(failed['review']['kind'], 'registry')
                self.assertNotIn(self.root, str(failed))
                self.assertNotIn(key, str(failed))
                self.assertIsNone(self.peer.remote.managed.review)

    def test_link_or_junction_is_not_an_external_permission(self):
        p = self.peer
        foreign = make_project(p.home)
        link = p.root / 'Link'
        try:
            link.symlink_to(foreign, target_is_directory=True)
        except OSError:
            self.skipTest('No symlink privilege')
        with self.assertRaises(ValueError):
            self.sites.locations.open_external(link)
        self.sites.projects = [{'vault': self.root, 'directory': str(link), 'entry': str(link / 'index.html')}]
        result = self.post(p, 'preview', folders=[], storage_id=uploads.SOURCE, expected=409)
        self.assertEqual(result['review']['kind'], 'registry')
        self.assertFalse(any(method == 'PUT' for method, _ in p.dav.calls))

    def test_project_link_is_not_followed_by_in_vault_discovery(self):
        p = self.peer
        outside = make_project(p.home)
        folder = p.root / 'Internal'
        folder.mkdir()
        try:
            (folder / 'Design').symlink_to(outside / 'Design', target_is_directory=True)
        except OSError:
            self.skipTest('No symlink privilege')
        self.detached()
        self.assertFalse(self.sites.registry_file.exists())

    def test_windows_case_slashes_and_sibling_boundaries(self):
        # Pure parsing only: these never point at a real computer or share.
        root = r'D:\Notes'
        rows = [{'vault': 'd:/notes', 'directory': directory, 'entry': directory+'/index.html'} for directory in
                (r'd:\NOTES\Site', 'D:/Notes2/Other', 'E:/Notes/Other', '/external/Foreign')]
        self.assertEqual(vault_projects(rows, root), [
            {'vault': root, 'directory': 'Site', 'entry': 'Site/index.html'},
        ])
        with self.assertRaises(ValueError):
            vault_projects([dict(rows[0], entry='C:/Other/index.html')], root)

    def test_bom_saved_types_and_non_ascii_names_do_not_block_review(self):
        p = self.peer
        path = p.remote._state('settings.json')
        original = json.loads(path.read_text(encoding='utf-8'))
        for suffixes in (None, ['png', '.MP4', '.custom']):
            data = json.loads(json.dumps(original))
            data['sources'][0]['name'] = '示例存储・ライブラリ'
            if suffixes is None:
                data.pop('allowed_extensions', None)
            else:
                data['allowed_extensions'] = suffixes
            path.write_text(json.dumps(data, ensure_ascii=False), encoding='utf-8-sig')
            self.review()
        for value in ('.png', {'png': True}):
            path.write_text(json.dumps(dict(original, allowed_extensions=value)), encoding='utf-8')
            result = self.post(p, 'preview', folders=[], storage_id=uploads.SOURCE, expected=400)
            self.assertEqual(result['review']['kind'], 'settings')

    def test_incomplete_disabled_policy_is_safe_and_corrupt_policy_stays_paused(self):
        p = self.peer

        def write(value):
            with p.remote._db(self.root) as db:
                db.execute('INSERT OR REPLACE INTO managed_policy VALUES(1,?)', (json.dumps(value),))

        write({'enabled': False})
        self.assertEqual(self.status(p)['days'], 30)
        self.review()
        for value in ('false', {'enabled': 'false'}, {'enabled': True}, {'enabled': False, 'cleanup': 'true'}):
            with self.subTest(value=value):
                write(value)
                p.remote.managed.tick()
                failed = p.request('GET', uploads.URL, params={'root': self.root}, expected=409).json()
                self.assertEqual(failed['review']['kind'], 'policy')
                self.assertNotIn(self.root, str(failed))
                self.assertFalse(any(method == 'PUT' for method, _ in p.dav.calls))
                with p.remote._db(self.root) as db:
                    self.assertEqual(json.loads(db.execute('SELECT data FROM managed_policy').fetchone()[0]), value)
