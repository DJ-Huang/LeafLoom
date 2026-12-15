"""Workspace moves/history and shared-library dependency integrity."""
import copy
import io
import json
from pathlib import Path
import shutil
import tempfile
from types import SimpleNamespace
import unittest
import zipfile
from unittest.mock import patch

from vault_rag.design_documents import DesignDocuments
from vault_rag.design_locations import DesignLocations
from vault_rag.design_workspace import DesignWorkspace, _walk, _srcset_urls
from vault_rag.local_state import ConflictError, Files, LocalConfig


class DesignWorkspaceTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name) / 'vault'
        self.root.mkdir()
        self.config = LocalConfig(Path(self.temp.name) / 'config')
        self.config.save({'root': str(self.root), 'include_roots': ['Projects']})
        self.files = Files(self.config)
        self.events = []
        runtime = SimpleNamespace(events=SimpleNamespace(publish=lambda kind, **value: self.events.append({'type': kind, **value})))
        self.studio = SimpleNamespace(config=self.config, files=self.files, runtime=runtime,
                                      locations=DesignLocations(self.config),
                                      _project_summary=self.summary, _find_spec_file=lambda project: project / 'Design/project-spec.json')
        self.docs = DesignDocuments(self.studio)
        self.workspace = DesignWorkspace(self.studio, self.docs)
        self.directory = 'Projects/Pets'
        self.project = self.create(self.directory)

    def tearDown(self):
        self.temp.cleanup()

    def summary(self, project, root):
        spec = project / 'Design/project-spec.json'
        if not spec.is_file():
            return None
        value = json.loads(spec.read_text())['project']
        try:
            directory = project.relative_to(root).as_posix()
            external = False
        except ValueError:
            directory = project.as_posix()
            external = True
        entry = self.studio.locations.project(directory) if external else None
        return {'id': value['id'], 'name': value['name'], 'directory': directory,
                'external': external, 'readOnly': bool(external and not (entry or {}).get('writable'))}

    def create_external(self, name='External'):
        project = self.root.parent / name
        (project / 'Design/studio').mkdir(parents=True)
        (project / 'Design/project-spec.json').write_text(json.dumps({'project': {'id': name, 'name': 'External Design'}}))
        document = {'schemaVersion': 1, 'id': 'external-doc', 'name': 'External Design',
                    'pages': [{'id': 'home', 'name': 'Home', 'width': 720, 'height': 1560, 'nodes': []}],
                    'assets': {}, 'components': {}, 'styles': {}, 'scripts': {}}
        (project / 'Design/studio/project.json').write_text(json.dumps(document))
        return project

    def create(self, directory):
        project = self.root / directory
        (project / 'Design').mkdir(parents=True)
        (project / 'Design/project-spec.json').write_text(json.dumps({'project': {'id': directory, 'name': 'Pet Home'}}))
        return self.docs.create(directory, 'Pet Home')

    def manage(self, action, operation_id, **options):
        return self.workspace.manage(self.directory, action, self.workspace.state()['revision'], operation_id, **options)

    def test_library_binding_snapshot_is_portable_without_cross_project_links(self):
        commands = [
            {'type': 'component.create', 'component': {'id': 'bound-card', 'name': 'Bound card', 'node': {'id': 'bound-title', 'type': 'text', 'props': {'text': 'Source'}}}},
            {'type': 'binding.set', 'key': 'campaign.title', 'kind': 'text', 'value': 'Source'},
            {'type': 'node.bind', 'page_id': 'component:bound-card', 'node_id': 'bound-title', 'key': 'campaign.title'},
            {'type': 'variant.set', 'variant': {'id': 'ja', 'values': {'campaign.title': {'value': '翻訳', 'sourceRevision': 1}}}},
        ]
        source = self.docs.apply(self.directory, commands, self.project['revision'], 'bind-library-source')
        state = self.workspace.publish(self.directory, 'component', 'bound-card', self.workspace.state()['revision'], 'publish-bound-card')
        item_id = state['items'][0]['id']
        published = self.workspace._load()['library'][item_id]
        self.assertEqual(published['value']['node']['props'], {'text': 'Source'})
        self.assertEqual(self.docs.read(self.directory)['document'], source['document'])
        fresh = self.create('Projects/Fresh')
        imported = self.workspace.import_library('Projects/Fresh', item_id, fresh['revision'], 'import-bound-fresh')['document']
        imported_node = next(iter(imported['components'].values()))['node']
        self.assertEqual(imported_node['props'], {'text': 'Source'})
        collision = self.create('Projects/Collision')
        collision = self.docs.apply('Projects/Collision', [{'type': 'binding.set', 'key': 'campaign.title', 'kind': 'text', 'value': 'Unrelated destination'}], collision['revision'], 'collision-binding')
        imported = self.workspace.import_library('Projects/Collision', item_id, collision['revision'], 'import-bound-collision')['document']
        self.assertEqual(imported['bindings']['campaign.title']['value'], 'Unrelated destination')
        self.assertEqual(next(iter(imported['components'].values()))['node']['props'], {'text': 'Source'})

    def test_metadata_history_uses_deltas_and_receipts_survive_branching(self):
        revision = self.workspace.state()['revision']
        changed = self.manage('rename', 'rename-pets', value='A new name')
        self.assertEqual(changed['meta'][self.directory]['name'], 'A new name')
        self.assertEqual(self.events[-1]['type'], 'files')
        self.assertTrue('delta' in self.workspace._load()['history'][0])
        self.assertEqual(self.workspace.manage(self.directory, 'rename', revision, 'rename-pets', value='A new name')['revision'], changed['revision'])
        with self.assertRaises(ConflictError):
            self.workspace.manage(self.directory, 'rename', changed['revision'], 'rename-pets', value='Different')
        undone = self.workspace.history('undo', changed['revision'])
        self.assertNotIn(self.directory, undone['meta'])
        self.manage('favorite', 'favorite-pets', value=True)
        replay = self.workspace.manage(self.directory, 'rename', revision, 'rename-pets', value='A new name')
        self.assertNotIn('name', replay['meta'][self.directory])
        self.assertFalse(replay['history']['can_redo'])

    def test_permanent_delete_requires_confirmation_revision_and_preserves_other_history(self):
        other = 'Projects/Other'
        self.create(other)
        self.manage('rename', 'rename-before-purge', value='Removed project')
        deleted = self.manage('delete', 'delete-for-purge')
        trash = self.workspace._path(deleted['meta'][self.directory]['trash'])
        history = self.workspace._state(self.project['document']['id'])
        state = self.workspace.manage(other, 'favorite', deleted['revision'], 'favorite-survivor', value=True)
        with self.assertRaises(ValueError):
            self.workspace.purge_trash([self.directory], state['revision'], 'purge-one-project')
        with self.assertRaises(ConflictError):
            self.workspace.purge_trash([self.directory], deleted['revision'], 'purge-one-project', confirm=True)
        self.assertTrue(trash.exists())
        purged = self.workspace.purge_trash([self.directory], state['revision'], 'purge-one-project', confirm=True)
        self.assertEqual(purged['deleted'], 1)
        self.assertFalse(trash.exists())
        self.assertFalse(history.exists())
        self.assertNotIn(self.directory, purged['meta'])
        self.assertTrue((self.root / other).exists())
        undone = self.workspace.history('undo', purged['revision'])
        self.assertNotIn('favorite', undone['meta'].get(other, {}))
        self.assertFalse(undone['history']['can_undo'])
        redone = self.workspace.history('redo', undone['revision'])
        self.assertTrue(redone['meta'][other]['favorite'])
        replay = self.workspace.purge_trash([self.directory], state['revision'], 'purge-one-project', confirm=True)
        self.assertTrue(replay['replayed'])
        self.assertEqual(replay['deleted'], 1)
        self.assertNotIn(self.directory, replay['meta'])

    def test_clear_project_trash_removes_legacy_and_managed_only(self):
        legacy = self.root / 'Projects/Legacy'
        (legacy / 'Design').mkdir(parents=True)
        (legacy / 'Design/project-spec.json').write_text(json.dumps({'project': {'id': 'legacy', 'name': 'Legacy'}}))
        (legacy / 'art.bin').write_bytes(b'original artwork')
        live = self.create('Projects/Live')
        blob = self.workspace._state('library-blobs', 'retained')
        blob.parent.mkdir(parents=True)
        blob.write_bytes(b'shared media')
        deleted = self.manage('delete', 'delete-managed-trash')
        state = self.workspace.manage('Projects/Legacy', 'delete', deleted['revision'], 'delete-legacy-trash')
        paths = [self.workspace._path(value['trash']) for value in state['meta'].values() if value.get('deleted')]
        cleared = self.workspace.purge_trash(None, state['revision'], 'clear-project-trash', confirm=True)
        self.assertEqual(cleared['deleted'], 2)
        self.assertFalse(any(value.get('deleted') for value in cleared['meta'].values()))
        self.assertTrue(all(not path.exists() for path in paths))
        self.assertEqual(blob.read_bytes(), b'shared media')
        self.assertEqual(self.docs.read('Projects/Live')['document']['id'], live['document']['id'])
        with self.assertRaises(ValueError):
            self.workspace.purge_trash(['Projects/Live'], cleared['revision'], 'purge-live-project', confirm=True)

    def test_permanent_delete_recovers_after_partial_filesystem_cleanup(self):
        deleted = self.manage('delete', 'delete-before-cleanup')
        trash = self.workspace._path(deleted['meta'][self.directory]['trash'])
        history = self.workspace._state(self.project['document']['id'])
        original = __import__('shutil').rmtree
        def locked(path, *args, **kwargs):
            if path == history:
                raise OSError('History temporarily locked')
            return original(path, *args, **kwargs)
        with patch('vault_rag.design_workspace.shutil.rmtree', side_effect=locked):
            with self.assertRaises(OSError):
                self.workspace.purge_trash(None, deleted['revision'], 'recover-permanent-delete', confirm=True)
        self.assertFalse(trash.exists())
        self.assertTrue(history.exists())
        self.assertTrue(self.workspace._state('workspace-pending.json').exists())
        state = DesignWorkspace(self.studio, self.docs).state()
        self.assertNotIn(self.directory, state['meta'])
        self.assertFalse(history.exists())
        self.assertFalse(self.workspace._state('workspace-pending.json').exists())

    def test_permanent_delete_rejects_unowned_paths_and_shared_history_names(self):
        deleted = self.manage('delete', 'delete-path-guard')
        original = self.workspace._load()
        invalid = copy.deepcopy(original)
        invalid['meta'][self.directory]['trash'] = 'Projects/Live'
        self.workspace._state('workspace.json').write_text(json.dumps(invalid))
        with self.assertRaises(ValueError):
            self.workspace.purge_trash(None, deleted['revision'], 'purge-path-guard', confirm=True)
        self.workspace._state('workspace.json').write_text(json.dumps(original))
        trash = self.workspace._path(original['meta'][self.directory]['trash'])
        document = trash / 'Design/studio/project.json'
        original_document = document.read_bytes()
        content = json.loads(original_document);content['id'] = 'library-blobs'
        document.write_text(json.dumps(content))
        shared = self.workspace._state('library-blobs', 'safe')
        shared.parent.mkdir(parents=True);shared.write_bytes(b'keep')
        with self.assertRaises(ValueError):
            self.workspace.purge_trash(None, deleted['revision'], 'purge-reserved-name', confirm=True)
        self.assertTrue(trash.exists())
        self.assertEqual(shared.read_bytes(), b'keep')
        document.write_bytes(original_document)
        victim = self.root / 'unrelated.txt';victim.write_text('keep original')
        try:
            (trash / 'external-link').symlink_to(victim)
        except OSError as error:
            self.skipTest(f'Symlink creation unavailable: {error}')
        with self.assertRaises(ValueError):
            self.workspace.purge_trash(None, deleted['revision'], 'purge-linked-content', confirm=True)
        self.assertEqual(victim.read_text(), 'keep original')

    def test_managed_move_undo_keeps_newer_design_edits_and_history(self):
        self.manage('move', 'move-pets', destination='Projects/Moved')
        value = self.docs.read('Projects/Moved')
        value = self.docs.apply('Projects/Moved', [{'type': 'project.update', 'patch': {'name': 'After move'}}], value['revision'], 'edit-after-move')
        undone = self.workspace.history('undo', self.workspace.state()['revision'])
        self.assertEqual(undone['relocation'], {'source': 'Projects/Moved', 'destination': self.directory})
        restored = self.docs.read(self.directory)
        self.assertEqual(restored['document']['name'], 'After move')
        restored = self.docs.history(self.directory, 'undo', restored['revision'], 'undo-after-move')
        self.assertEqual(restored['document']['name'], 'Pet Home')
        redone = self.workspace.history('redo', self.workspace.state()['revision'])
        self.assertEqual(redone['relocation'], {'source': self.directory, 'destination': 'Projects/Moved'})

    def test_delete_restore_and_creation_history_rebind_owner(self):
        deleted = self.manage('delete', 'delete-pets')
        self.assertFalse((self.root / self.directory).exists())
        self.assertTrue(deleted['meta'][self.directory]['deleted'])
        self.workspace.history('undo', deleted['revision'])
        self.assertEqual(self.docs.read(self.directory)['document']['id'], self.project['document']['id'])
        # A separate workspace can undo creation after editing, without losing
        # either the edited document or its independent project history.
        self.workspace.record_creation(self.directory)
        value = self.docs.read(self.directory)
        self.docs.apply(self.directory, [{'type': 'project.update', 'patch': {'name': 'Edited creation'}}], value['revision'], 'edit-created')
        self.workspace.history('undo', self.workspace.state()['revision'])
        self.workspace.history('redo', self.workspace.state()['revision'])
        self.assertEqual(self.docs.read(self.directory)['document']['name'], 'Edited creation')

    def test_synced_history_supports_move_restore_and_trash_purge(self):
        def foreign_owner(directory):
            db = self.docs._database(self.project['document']['id'])
            try:
                with db:
                    db.execute('UPDATE meta SET owner=? WHERE id=1', ('D:\\Knowledge\n' + directory,))
            finally:
                db.close()

        foreign_owner(self.directory)
        moved = self.manage('move', 'move-synced-project', destination='Projects/Moved')
        foreign_owner('Projects/Moved')
        self.workspace.history('undo', moved['revision'])
        self.assertEqual(self.docs.read(self.directory)['document'], self.project['document'])
        deleted = self.manage('delete', 'delete-synced-project')
        foreign_owner(deleted['meta'][self.directory]['trash'])
        self.manage('restore', 'restore-synced-project')
        self.assertEqual(self.docs.read(self.directory)['document'], self.project['document'])
        deleted = self.manage('delete', 'delete-synced-again')
        foreign_owner(deleted['meta'][self.directory]['trash'])
        purged = self.workspace.purge_trash([self.directory], deleted['revision'], 'purge-synced-project', confirm=True)
        self.assertEqual(purged['deleted'], 1)

    def test_interrupted_move_recovers_and_rebinds_idempotently(self):
        original_write = __import__('vault_rag.design_workspace', fromlist=['atomic_write']).atomic_write

        def write(path, data):
            if path.name == 'workspace.json' and b'"move-pets"' in data:
                raise OSError('simulated interruption after move')
            return original_write(path, data)

        with patch('vault_rag.design_workspace.atomic_write', side_effect=write):
            with self.assertRaises(OSError):
                self.manage('move', 'move-pets', destination='Projects/Moved')
        self.assertTrue((self.root / 'Projects/Moved').is_dir())
        state = self.workspace.state()
        self.assertEqual(self.docs.read('Projects/Moved')['document']['id'], self.project['document']['id'])
        self.assertTrue(state['history']['can_undo'])
        replay = self.workspace.manage(self.directory, 'move', 'stale', 'move-pets', destination='Projects/Moved')
        self.assertEqual(state['revision'], replay['revision'])

    def test_move_cannot_target_private_state_or_existing_directory(self):
        with self.assertRaises(ValueError):
            self.manage('move', 'invalid-private', destination='.vault-rag/design-studio/other')
        (self.root / 'Projects/Existing').mkdir()
        with self.assertRaises(ConflictError):
            self.manage('move', 'invalid-exists', destination='Projects/Existing')
        self.assertTrue((self.root / self.directory).is_dir())
        self.assertFalse(self.workspace.state()['history']['can_undo'])

    def test_restore_specific_trash_item_preserves_other_workspace_actions(self):
        self.manage('delete', 'delete-pets')
        self.create('Projects/Dogs')
        self.workspace.manage('Projects/Dogs', 'favorite', self.workspace.state()['revision'], 'favorite-dogs', value=True)
        restored = self.manage('restore', 'restore-pets')
        self.assertTrue(restored['meta']['Projects/Dogs']['favorite'])
        self.assertNotIn('deleted', restored['meta'][self.directory])
        self.assertEqual(self.docs.read(self.directory)['document']['id'], self.project['document']['id'])
        self.workspace.history('undo', restored['revision'])
        self.assertFalse((self.root / self.directory).exists())

    def test_copy_assigns_independent_project_and_document_identity(self):
        self.workspace.copy_project(self.directory, 'Projects/Copy')
        value = self.docs.read('Projects/Copy')
        self.assertNotEqual(value['document']['id'], self.project['document']['id'])
        self.assertFalse(value['history']['can_undo'])
        self.assertNotEqual(self.summary(self.root / 'Projects/Copy', self.root)['id'], self.summary(self.root / self.directory, self.root)['id'])

    def test_finish_migration_only_accepts_declared_variants_and_retains_source_board_count(self):
        document = copy.deepcopy(self.project['document'])
        source_id = document['pages'][0]['id']
        document['migration'] = {'status': 'capture_required', 'boards': [{'id': source_id, 'name': 'Settings'}]}
        pending = self.docs.apply(self.directory, [{'type': 'document.replace', 'document': document}], self.project['revision'], 'migration-pending')
        source = copy.deepcopy(document['pages'][0])
        source['migration'] = {'contextVariants': [{'context': {'settingsFrom': 'game'}, 'pageId': 'settings-game'}]}
        variant = {'id': 'settings-game', 'name': 'Settings from game', 'width': 720, 'height': 1560, 'nodes': [],
                   'migration': {'contextSource': {'pageId': source_id, 'context': {'settingsFrom': 'game'}}}}
        unrelated = {'id': 'unrelated', 'name': 'Unrelated', 'width': 720, 'height': 1560, 'nodes': []}
        before = (self.root / self.directory / 'Design/studio/project.json').read_bytes()
        with self.assertRaisesRegex(ValueError, 'Extra capture pages'):
            self.workspace.finish_migration(self.directory, [source, variant, unrelated], pending['revision'], 'capture-unrelated')
        with self.assertRaisesRegex(ValueError, 'every legacy artboard'):
            self.workspace.finish_migration(self.directory, [variant], pending['revision'], 'capture-missing-source')
        self.assertEqual((self.root / self.directory / 'Design/studio/project.json').read_bytes(), before)
        converted = self.workspace.finish_migration(self.directory, [source, variant], pending['revision'], 'capture-complete')
        self.assertEqual(converted['document']['migration']['boards'], document['migration']['boards'])
        report = converted['document']['migration']['report']
        self.assertEqual((report['pages'], report['source_pages'], report['context_variants']), (2, 1, 1))

    def test_shared_component_keeps_context_variant_page_dependencies_and_remaps_ownership(self):
        document = copy.deepcopy(self.project['document'])
        source_id = document['pages'][0]['id']
        document['pages'][0]['migration'] = {'contextVariants': [{'context': {'settingsFrom': 'game'}, 'pageId': 'settings-game'}]}
        document['pages'].append({'id': 'settings-game', 'name': 'Settings from game', 'width': 720, 'height': 1560, 'nodes': [],
                                  'migration': {'contextSource': {'pageId': source_id, 'context': {'settingsFrom': 'game'}}}})
        document['components']['settings'] = {'id': 'settings', 'name': 'Settings', 'version': 1,
                                               'node': {'id': 'settings-embed', 'type': 'page', 'props': {'pageId': source_id}, 'style': {}, 'children': []}}
        self.docs.apply(self.directory, [{'type': 'document.replace', 'document': document}], self.project['revision'], 'prepare-context-library')
        state = self.workspace.publish(self.directory, 'component', 'settings', self.workspace.state()['revision'], 'publish-context-library')
        item_id = state['items'][0]['id']
        self.assertEqual({page['id'] for page in self.workspace._load()['library'][item_id]['pages']}, {source_id, 'settings-game'})
        target = self.create('Projects/Target')
        imported = self.workspace.import_library('Projects/Target', item_id, target['revision'], 'import-context-library')['document']
        component = next(iter(imported['components'].values()))
        pages = {page['id']: page for page in imported['pages']}
        base = pages[component['node']['props']['pageId']]
        mapping = base['migration']['contextVariants'][0]
        variant = pages[mapping['pageId']]
        self.assertNotEqual(base['id'], source_id)
        self.assertNotEqual(variant['id'], 'settings-game')
        self.assertEqual(variant['migration']['contextSource'], {'pageId': base['id'], 'context': mapping['context']})

    def test_managed_copy_moves_and_creation_do_not_hash_binary_content(self):
        target = self.root / self.directory / 'Design/Assets/binary.bin'
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(b'media' * 100)
        with patch('vault_rag.design_workspace.hashlib.file_digest', side_effect=AssertionError('Managed move/copy hashed media')):
            self.workspace.copy_project(self.directory, 'Projects/Copy')
            self.manage('move', 'move-without-hash', destination='Projects/Moved')
            self.workspace.history('undo', self.workspace.state()['revision'])
            self.manage('delete', 'delete-without-hash')
            self.workspace.history('undo', self.workspace.state()['revision'])
        self.assertEqual(target.read_bytes(), b'media' * 100)

    def test_lightweight_copy_validation_still_rejects_links(self):
        outside = self.root.parent / 'outside.txt'
        outside.write_bytes(b'external')
        try:
            (self.root / self.directory / 'linked.txt').symlink_to(outside)
        except OSError as error:
            self.skipTest(f'Symlink creation unavailable: {error}')
        with self.assertRaises(ValueError):
            self.workspace.copy_project(self.directory, 'Projects/Copy')
        self.assertFalse((self.root / 'Projects/Copy').exists())

    def test_renamed_display_title_is_used_by_copy_and_export_without_source_document_changes(self):
        path = self.root / self.directory / 'Design/studio/project.json'
        original = path.read_bytes()
        before = self.docs.read(self.directory)
        self.manage('rename', 'rename-pets', value='Renamed & Ready')
        self.workspace.copy_project(self.directory, 'Projects/Copy')
        copied = self.docs.read('Projects/Copy')
        self.assertEqual(copied['document']['name'], 'Renamed & Ready Copy')
        self.assertEqual(self.summary(self.root / 'Projects/Copy', self.root)['name'], 'Renamed & Ready Copy')
        with patch.object(self.workspace, 'session', return_value={'origin': 'http://localhost:1000', 'id': 'session'}):
            exported = self.workspace.export(self.directory)
        with zipfile.ZipFile(self.root / exported['path']) as archive:
            document = json.loads(archive.read('document.js').decode().removeprefix('window.STUDIO_DOCUMENT=').rstrip(';\n'))
            self.assertEqual(document['name'], 'Renamed & Ready')
            self.assertIn('<title>Renamed &amp; Ready</title>', archive.read('index.html').decode())
        after = self.docs.read(self.directory)
        self.assertEqual(path.read_bytes(), original)
        self.assertEqual(after['revision'], before['revision'])
        self.assertEqual(after['document']['name'], 'Pet Home')
        self.assertEqual(self.docs.history(self.directory)['total'], 0)

    def test_responsive_url_tokens_keep_data_and_filename_commas(self):
        value = 'data:image/svg+xml,%3Csvg%3E,%3C/svg%3E 1x, images/high.png 2x, images/wide,version2.png 640w, images/last.png,'
        self.assertEqual(list(_srcset_urls(value)), ['data:image/svg+xml,%3Csvg%3E,%3C/svg%3E', 'images/high.png', 'images/wide,version2.png', 'images/last.png'])

    def test_export_keeps_responsive_markup_css_imports_and_project_root_urls(self):
        document = copy.deepcopy(self.project['document'])
        resources = {
            'media/small.png': b'small', 'media/high.png': b'high',
            'media/wide,version2.png': b'wide', 'media/fallback.png': b'fallback',
            'media/poster.png': b'poster', 'media/vector.svg': b'<svg/>',
            'styles/main.css': b'@import "nested/colors.css"; .hero { background:url(/media/poster.png) }',
            'styles/nested/colors.css': b'.icon { background:url(__STUDIO_ASSET__/media/vector.svg) }',
        }
        for name, content in resources.items():
            path = self.root / self.directory / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(content)
        (self.root / self.directory / 'media/unreferenced.png').write_bytes(b'private unrelated data')
        source = 'data:image/png;base64,AAAA 1x, __STUDIO_ASSET__/media/high.png 2x'
        document['pages'][0].update(css='@import "styles/main.css";', nodes=[{
            'id': 'responsive', 'type': 'element', 'props': {'authored': True, 'tag': 'picture'}, 'children': [
                {'id': 'responsive-source', 'type': 'element', 'props': {'authored': True, 'tag': 'source', 'attributes': {'srcset': '__STUDIO_ASSET__/media/small.png 320w, __STUDIO_ASSET__/media/wide,version2.png 640w'}}},
                {'id': 'responsive-image', 'type': 'image', 'props': {'authored': True, 'tag': 'img', 'src': '__STUDIO_ASSET__/media/fallback.png', 'attributes': {'srcset': source}}},
                {'id': 'responsive-html', 'type': 'html', 'props': {'html': '<video poster="/media/poster.png"></video><svg><use xlink:href="/media/vector.svg#icon"/></svg><img srcset="media/small.png 1x, media/high.png 2x">'}},
            ]}])
        document['pages'][0]['authoredContext'] = {'version': 1, 'html': {'attributes': {'class': 'dark'}}, 'body': {'attributes': {'style': 'background:url(__STUDIO_ASSET__/media/poster.png)'}}, 'ancestors': []}
        self.docs.apply(self.directory, [{'type': 'document.replace', 'document': document}], self.project['revision'], 'prepare-responsive-export')
        source_path = self.root / self.directory / 'Design/studio/project.json'
        source_bytes = source_path.read_bytes()
        with patch.object(self.workspace, 'session', return_value={'origin': 'http://localhost:1000', 'id': 'session'}):
            exported = self.workspace.export(self.directory)
        with zipfile.ZipFile(self.root / exported['path']) as archive:
            self.assertEqual({name for name in archive.namelist() if name.startswith(('media/', 'styles/'))}, set(resources))
            bundled = json.loads(archive.read('document.js').decode().removeprefix('window.STUDIO_DOCUMENT=').rstrip(';\n'))
            self.assertEqual(bundled['pages'][0]['nodes'][0]['children'][1]['props']['attributes']['srcset'], source)
            self.assertEqual(bundled['pages'][0]['authoredContext'], document['pages'][0]['authoredContext'])
        self.assertEqual(source_path.read_bytes(), source_bytes)

    def test_selected_export_closes_dependencies_and_reports_unselected_pages(self):
        self.prepare_library()
        saved = self.docs.read(self.directory)
        document = copy.deepcopy(saved['document'])
        first = document['pages'][0]
        first['nodes'].append({'id': 'card-instance', 'type': 'instance', 'name': 'Card',
                               'style': {}, 'props': {'componentId': 'card'}, 'children': []})
        first['nodes'].append({'id': 'link-unused', 'type': 'button', 'name': 'Next',
                               'style': {}, 'props': {'navigateTo': 'unused-page'}, 'children': []})
        first['nodes'].append({'id': 'old-link', 'type': 'element', 'name': 'Imported link',
                               'style': {}, 'props': {'authored': True, 'tag': 'a', 'attributes': {
                                   'href': 'other.html', 'data-course-page': 'unused-page'}}, 'children': []})
        document['metadata'] = {'unrelated': '__STUDIO_ASSET__/private/old.png'}
        # The imported helper exists only on disk and references an asset by ID.
        document['scripts']['animate']['source'] = "import { helper } from './disk-helper.js'; export function mount(ctx) { helper(ctx); }"
        module = self.root / self.directory / 'scripts/disk-helper.js'
        module.parent.mkdir(parents=True, exist_ok=True)
        module.write_text("export function helper(ctx) { ctx.assets.resolve('disk-only'); }")
        disk_asset = self.root / self.directory / 'Design/Assets/disk.png'
        disk_asset.write_bytes(b'disk-module-asset')
        document['assets']['disk-only'] = {'id': 'disk-only', 'name': 'disk', 'path': 'Design/Assets/disk.png'}
        saved = self.docs.apply(self.directory, [{'type': 'document.replace', 'document': document}], saved['revision'], 'selected-export-source')
        source_path = self.root / self.directory / 'Design/studio/project.json'
        before = source_path.read_bytes()
        page_id = first['id']
        report = self.workspace.export_preflight(self.directory, [page_id], saved['revision'])
        self.assertEqual({p['id'] for p in report['missing_pages']}, {'embedded', 'unused-page'})
        self.assertTrue(report['dynamic_warning'])
        with patch.object(self.workspace, 'session', return_value={'origin': 'http://localhost:1000', 'id': 'session'}):
            exported = self.workspace.export(self.directory, [page_id], saved['revision'])
        with zipfile.ZipFile(self.root / exported['path']) as archive:
            portable = json.loads(archive.read('document.js').decode().removeprefix('window.STUDIO_DOCUMENT=').rstrip(';\n'))
            self.assertEqual([page['id'] for page in portable['pages']], [page_id])
            self.assertEqual(set(portable['assets']), {'cat', 'disk-only'})
            self.assertEqual(set(portable['components']), {'card', 'child'})
            self.assertEqual(set(portable['scripts']), {'animate', 'scripts/disk-helper.js'})
            self.assertNotIn('metadata', portable)
            imported_link = next(n for n in _walk(portable['pages'][0]['nodes']) if n['id'] == 'old-link')
            self.assertEqual(imported_link['props']['attributes']['href'], '#')
            self.assertIn('Design/Assets/cat.png', archive.namelist())
            self.assertIn('Design/Assets/disk.png', archive.namelist())
            self.assertNotIn('Design/Assets/unused.png', archive.namelist())
            embedded = next(n for n in _walk([portable['components']['card']['node']]) if n['id'] == 'embed-instance')
            self.assertEqual(embedded['type'], 'container')
        self.assertEqual(source_path.read_bytes(), before)
        with self.assertRaisesRegex(ValueError, 'Select at least one'):
            self.workspace.export(self.directory, [])
        with self.assertRaisesRegex(ValueError, 'unknown page'):
            self.workspace.export(self.directory, ['not-a-page'])
        with self.assertRaises(ConflictError):
            self.workspace.export(self.directory, [page_id], 'stale')
        (self.root / self.directory / 'Design/Assets/cat.png').unlink()
        with self.assertRaisesRegex(ValueError, 'Missing export resource'):
            self.workspace.export(self.directory, [page_id])

    def test_selected_export_preserves_binding_variants_and_used_fonts(self):
        from vault_rag.design_export_selection import select_export
        document = copy.deepcopy(self.project['document'])
        page = document['pages'][0]
        page['nodes'] = [{'id': 'bound-image', 'type': 'image', 'style': {'fontFamily': 'Display Face'},
                          'props': {'bindingKey': 'photo', 'assetId': 'first'}, 'children': []}]
        document['pages'].append({'id': 'other', 'name': 'Other', 'width': 20, 'height': 20, 'nodes': []})
        document['assets'] = {name: {'id': name, 'name': name, 'path': name + '.png'} for name in ('first', 'second', 'unused')}
        document['assets']['font'] = {'id': 'font', 'name': 'font', 'fontFamily': 'Display Face', 'path': 'font.woff2'}
        document['bindings'] = {'photo': {'key': 'photo', 'kind': 'image', 'value': 'first', 'revision': 1},
                                'unused': {'key': 'unused', 'kind': 'image', 'value': 'unused', 'revision': 1}}
        document['variants'] = {'alternate': {'id': 'alternate', 'values': {
            'photo': {'value': 'second', 'sourceRevision': 1}, 'unused': {'value': 'unused', 'sourceRevision': 1}},
            'layout': {'bound-image': {'width': 10}, 'elsewhere': {'width': 20}}, 'pageLayout': {'other': {'width': 20}}}}
        result, _ = select_export(document, ['other', page['id']])
        self.assertEqual([item['id'] for item in result['pages']], [page['id'], 'other'])
        result, _ = select_export(document, [page['id']])
        self.assertEqual(set(result['assets']), {'first', 'second', 'font'})
        self.assertEqual(set(result['bindings']), {'photo'})
        self.assertEqual(set(result['variants']['alternate']['values']), {'photo'})
        self.assertEqual(set(result['variants']['alternate']['layout']), {'bound-image'})
        self.assertEqual(result['variants']['alternate']['pageLayout'], {})

    def test_library_collects_unregistered_responsive_assets_without_external_paths(self):
        document = copy.deepcopy(self.project['document'])
        for name in ('small.png', 'large.png', 'poster.png'):
            target = self.root / self.directory / 'media' / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(name.encode())
        document['components']['picture'] = {'id': 'picture', 'name': 'Picture', 'node': {
            'id': 'picture-node', 'type': 'element', 'props': {'authored': True, 'tag': 'img', 'attributes': {
                'srcset': 'data:image/png;base64,AAAA 1x, __STUDIO_ASSET__/media/small.png 2x, __STUDIO_ASSET__/media/large.png 3x',
                'src': 'https://remote.invalid/must-not-fetch.png', 'style': 'background:url(__STUDIO_ASSET__/media/poster.png)'}}, 'children': []}}
        self.docs.apply(self.directory, [{'type': 'document.replace', 'document': document}], self.project['revision'], 'prepare-responsive-library')
        state = self.workspace.publish(self.directory, 'component', 'picture', self.workspace.state()['revision'], 'publish-responsive-library')
        item = self.workspace._load()['library'][state['items'][0]['id']]
        self.assertEqual({asset['path'] for asset in item['assets'].values()}, {'media/small.png', 'media/large.png', 'media/poster.png'})

    def prepare_library(self):
        document = copy.deepcopy(self.project['document'])
        for name in ('cat', 'unused'):
            path = f'Design/Assets/{name}.png'
            (self.root / self.directory / path).parent.mkdir(parents=True, exist_ok=True)
            (self.root / self.directory / path).write_bytes((name + '-bytes').encode())
            document['assets'][name] = {'id': name, 'name': name, 'path': path}
        def node(key, kind='container', props=None, children=None, **extra):
            return {'id': key, 'type': kind, 'name': key, 'style': {}, 'props': props or {}, 'children': children or [], **extra}
        document['pages'].append({'id': 'embedded', 'name': 'Details', 'width': 400, 'height': 400,
                                  'nodes': [node('detail-text', 'text', {'text': 'Details'})]})
        document['pages'].append({'id': 'unused-page', 'name': 'Unused', 'width': 400, 'height': 400,
                                  'nodes': [node('unused-text', 'text', {'text': 'Unused'})]})
        document['components']['child'] = {'id': 'child', 'name': 'Child', 'version': 1,
                                            'node': node('child-root', script={'moduleId': 'animate'})}
        document['components']['card'] = {'id': 'card', 'name': 'Pet card', 'version': 1,
                                           'node': node('card-root', children=[node('picture', 'image', {'assetId': 'cat'}),
                                                                             node('child-instance', 'instance', {'componentId': 'child'}),
                                                                             node('embed-instance', 'page', {'pageId': 'embedded'})])}
        document['scripts'] = {'animate': {'id': 'animate', 'path': 'scripts/animate.js', 'source': "import { helper } from './helper.js'; export function mount(ctx) { helper(ctx); }"},
                               'helper': {'id': 'helper', 'path': 'scripts/helper.js', 'source': 'export function helper(ctx) {}'},
                               'unused-script': {'id': 'unused-script', 'path': 'scripts/unused.js', 'source': '// unrelated'}}
        self.project = self.docs.apply(self.directory, [{'type': 'document.replace', 'document': document}], self.project['revision'], 'prepare-library')
        return self.workspace.publish(self.directory, 'component', 'card', self.workspace.state()['revision'], 'publish-card')

    def test_library_closure_remaps_all_node_ids_and_retry_is_idempotent(self):
        state = self.prepare_library()
        item_id = state['items'][0]['id']
        item = self.workspace._load()['library'][item_id]
        self.assertEqual(set(item['assets']), {'cat'})
        self.assertEqual(set(item['components']), {'card', 'child'})
        self.assertEqual([page['id'] for page in item['pages']], ['embedded'])
        self.assertEqual(set(item['scripts']), {'animate', 'helper'})
        target = self.create('Projects/Target')
        imported = self.workspace.import_library('Projects/Target', item_id, target['revision'], 'import-card')
        ids = [page['id'] for page in imported['document']['pages']]
        ids += [node['id'] for page in imported['document']['pages'] for node in _walk(page['nodes'])]
        ids += [node['id'] for component in imported['document']['components'].values() for node in _walk([component['node']])]
        self.assertEqual(len(ids), len(set(ids)))
        self.assertTrue(all(node_id not in ('card-root', 'child-root', 'detail-text') for node_id in ids))
        self.assertEqual(len(imported['document']['pages']), 2)
        self.assertEqual(len(imported['document']['components']), 2)
        self.assertEqual(len(imported['document']['scripts']), 2)
        replay = self.workspace.import_library('Projects/Target', item_id, target['revision'], 'import-card')
        self.assertTrue(replay['replayed'])
        self.assertEqual(imported['revision'], replay['revision'])
        source_import = self.workspace.import_library(self.directory, item_id, self.project['revision'], 'import-into-source')
        self.assertEqual(len(source_import['document']['components']), 4)
        compact_target = self.create('Projects/Compact')
        args = ('Projects/Compact', item_id, compact_target['revision'], 'import-compact')
        compact = self.workspace.import_library(*args, include_document=False)
        self.assertNotIn('document', compact)
        replay = self.workspace.import_library(*args, include_document=False)
        self.assertNotIn('document', replay)
        self.assertTrue(replay['replayed'])
        self.assertEqual(compact['revision'], replay['revision'])
        self.assertEqual(len(self.docs.read('Projects/Compact')['document']['components']), 2)

    def test_library_update_keeps_stable_ids_original_media_and_can_undo(self):
        state = self.prepare_library()
        item_id = state['items'][0]['id']
        target = self.create('Projects/Target')
        imported = self.workspace.import_library('Projects/Target', item_id, target['revision'], 'import-card')
        original_asset = next(iter(imported['document']['assets'].values()))
        original_path = self.root / 'Projects/Target' / original_asset['path']
        component_ids = set(imported['document']['components'])
        (self.root / self.directory / 'Design/Assets/cat.png').write_bytes(b'new-cat-bytes')
        self.workspace.publish(self.directory, 'component', 'card', self.workspace.state()['revision'], 'publish-card-v2')
        updated = self.workspace.import_library('Projects/Target', item_id, imported['revision'], 'update-card')
        self.assertEqual(set(updated['document']['components']), component_ids)
        new_asset = updated['document']['assets'][original_asset['id']]
        self.assertNotEqual(new_asset['path'], original_asset['path'])
        self.assertEqual(original_path.read_bytes(), b'cat-bytes')
        self.assertEqual((self.root / 'Projects/Target' / new_asset['path']).read_bytes(), b'new-cat-bytes')
        restored = self.docs.history('Projects/Target', 'undo', updated['revision'], 'undo-library-update')
        self.assertEqual(restored['document']['assets'][original_asset['id']]['path'], original_asset['path'])
        version_one = self.workspace.import_library('Projects/Target', item_id, restored['revision'], 'pin-version-one', version=1)
        self.assertEqual(version_one['document']['assets'][original_asset['id']]['library']['version'], 1)

    def test_library_corrupt_blob_does_not_override_user_assets(self):
        state = self.prepare_library()
        item_id = state['items'][0]['id']
        target = self.create('Projects/Target')
        asset = next(iter(self.workspace._load()['library'][item_id]['assets'].values()))
        self.workspace._state('library-blobs', asset['sha256']).write_bytes(b'corrupted')
        with self.assertRaises(ConflictError):
            self.workspace.import_library('Projects/Target', item_id, target['revision'], 'import-corrupt')
        self.assertEqual(self.docs.read('Projects/Target')['document']['assets'], {})

    def test_library_script_only_helpers_include_media_pages_and_remap_literal_calls(self):
        document = copy.deepcopy(self.project['document'])
        for key in ('cat', 'unused', 'path-only'):
            path = f'Design/Assets/{key}.png'
            target = self.root / self.directory / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes((key + '-bytes').encode())
            if key != 'path-only':
                document['assets'][key] = {'id': key, 'name': key, 'path': path}
        for key in ('target', 'popup', 'unused-page'):
            document['pages'].append({'id': key, 'name': key, 'width': 400, 'height': 400, 'nodes': []})
        source = """import { helper } from 'scripts/helper.js';
export function mount(ctx) {
 const registered=ctx.assets.resolve('cat');
 const path=ctx.assets.resolve('Design/Assets/path-only.png');
 ctx.navigate('target'); ctx.open("popup");
 const label="ctx.assets.resolve('unused')";
 // ctx.assets.resolve('unused'); ctx.navigate('unused-page');
}"""
        document['components']['scripted'] = {'id': 'scripted', 'name': 'Scripted', 'version': 1,
                                               'node': {'id': 'scripted-root', 'name': 'Scripted', 'type': 'container', 'style': {}, 'props': {}, 'children': [], 'script': {'source': source}}}
        document['scripts']['helper'] = {'id': 'helper', 'path': 'scripts/helper.js', 'source': 'export function helper() {}'}
        self.project = self.docs.apply(self.directory, [{'type': 'document.replace', 'document': document}], self.project['revision'], 'prepare-script-library')
        state = self.workspace.publish(self.directory, 'component', 'scripted', self.workspace.state()['revision'], 'publish-scripted')
        item_id = state['items'][0]['id']
        published = self.workspace._load()['library'][item_id]
        self.assertEqual({asset['path'] for asset in published['assets'].values()}, {'Design/Assets/cat.png', 'Design/Assets/path-only.png'})
        self.assertEqual({page['id'] for page in published['pages']}, {'target', 'popup'})
        target = self.create('Projects/Target')
        imported = self.workspace.import_library('Projects/Target', item_id, target['revision'], 'import-scripted')['document']
        cat_id = next(key for key, asset in imported['assets'].items() if asset['name'] == 'cat')
        target_id = next(page['id'] for page in imported['pages'] if page['name'] == 'target')
        popup_id = next(page['id'] for page in imported['pages'] if page['name'] == 'popup')
        component = next(iter(imported['components'].values()))
        rewritten = component['node']['script']['source']
        module_path = next(script['path'] for script in imported['scripts'].values())
        self.assertIn("from './" + module_path + "'", rewritten)
        self.assertIn("ctx.assets.resolve('" + cat_id + "')", rewritten)
        self.assertIn("ctx.navigate('" + target_id + "')", rewritten)
        self.assertIn('ctx.open("' + popup_id + '")', rewritten)
        self.assertIn('// ctx.assets.resolve(\'unused\'); ctx.navigate(\'unused-page\');', rewritten)
        self.assertIn('const label="ctx.assets.resolve(\'unused\')"', rewritten)
        path_asset = next(asset for asset in imported['assets'].values() if asset['name'] == 'path-only.png')
        self.assertIn("ctx.assets.resolve('" + path_asset['path'] + "')", rewritten)
        self.assertEqual((self.root / 'Projects/Target' / path_asset['path']).read_bytes(), b'path-only-bytes')


    def test_locations_reject_unregistered_and_unwritable_external(self):
        locations = self.studio.locations
        outside = self.root.parent / 'not-registered'
        outside.mkdir()
        with self.assertRaises(ValueError):
            locations.path(outside.as_posix())
        external = self.create_external('Registered')
        key = locations.register(str(external))['path']
        self.assertFalse(locations.project(key)['writable'])
        with self.assertRaisesRegex(ValueError, '未启用编辑'):
            locations.path(key, writable=True)
        locations.set_writable(key, True)
        self.assertEqual(locations.path(key, writable=True).resolve(), external.resolve())

    def test_external_project_registers_read_only_and_requires_enable(self):
        external = self.create_external()
        registered = self.workspace.register_external(str(external))
        key = external.as_posix()
        self.assertEqual(registered['directory'], key)
        self.assertTrue(registered['project']['readOnly'])
        with self.assertRaisesRegex(ValueError, '未启用编辑'):
            self.workspace._project_file(key, 'Design/studio/project.json', writable=True)
        enabled = self.workspace.enable_external(key)
        self.assertFalse(enabled['project']['readOnly'])
        self.assertEqual(self.docs.read(key)['document']['id'], 'external-doc')
        self.assertTrue((external / 'Design/studio/runtime.html').is_file())

    def test_external_project_cannot_move_or_delete_and_forget_keeps_files(self):
        external = self.create_external()
        key = self.workspace.register_external(str(external))['directory']
        for action, operation in (('move', 'move-external'), ('delete', 'delete-external')):
            with self.assertRaisesRegex(ValueError, '外部工程'):
                self.workspace.manage(key, action, self.workspace.state()['revision'], operation,
                                      **({'destination': 'Projects/Moved'} if action == 'move' else {}))
        with self.assertRaisesRegex(ValueError, '外部工程'):
            self.workspace.manage(key, 'favorite', self.workspace.state()['revision'], 'favorite-external', value=True)
        self.workspace.manage(key, 'forget', self.workspace.state()['revision'], 'forget-external')
        self.assertTrue((external / 'Design/project-spec.json').is_file())
        self.assertEqual(self.workspace.locations.entries(), [])
        self.assertNotIn(key, self.workspace.state()['meta'])

    def test_external_copy_to_vault_reassigns_identity(self):
        external = self.create_external()
        key = self.workspace.register_external(str(external))['directory']
        self.workspace.enable_external(key)
        self.workspace.copy_project(key, 'Projects/Copied')
        value = self.docs.read('Projects/Copied')
        self.assertNotEqual(value['document']['id'], 'external-doc')
        self.assertNotEqual(self.summary(self.root / 'Projects/Copied', self.root)['id'], 'External')
        self.assertTrue((external / 'Design/studio/project.json').is_file())

    def test_external_enable_isolates_history_without_changing_the_copied_identity(self):
        external = self.create_external()
        shared = self.root / 'Projects/Shared'
        shutil.copytree(external, shared)
        vault = self.docs.read('Projects/Shared')
        key = self.workspace.register_external(str(external))['directory']
        self.workspace.enable_external(key)
        changed = json.loads((external / 'Design/studio/project.json').read_text(encoding='utf-8'))['id']
        self.assertEqual(changed, 'external-doc')
        standalone = self.docs.read(key)
        self.assertNotEqual(vault['revision'], standalone['revision'])
        updated = self.docs.apply(key, [{'type': 'project.update', 'patch': {'name': 'Separate'}}],
                                  standalone['revision'], 'edit-external-only')
        self.assertEqual(updated['document']['name'], 'Separate')
        self.assertEqual(self.docs.read('Projects/Shared')['revision'], vault['revision'])
        self.assertTrue(list((self.config.directory / 'external-design-history').glob('*/external-doc/history.sqlite3')))

    def test_project_export_round_trip_keeps_project_editable(self):
        legacy = self.root / self.directory / 'Design/exports/old'
        legacy.mkdir(parents=True)
        (legacy / 'index.html').write_text('<p>old</p>')
        exported = self.workspace.export_project(self.directory)
        self.assertTrue(Path(exported['path']).is_file())
        with zipfile.ZipFile(exported['path']) as archive:
            names = set(archive.namelist())
        self.assertIn('design-project.json', names)
        self.assertIn('Design/project-spec.json', names)
        self.assertIn('Design/studio/project.json', names)
        self.assertFalse(any(name.startswith('Design/exports/') for name in names))
        imported = self.workspace.import_project(Path(exported['path']).read_bytes())
        self.assertNotEqual(imported['directory'], self.directory)
        self.assertNotEqual(self.docs.read(imported['directory'])['document']['id'], self.project['document']['id'])

    def test_project_import_picks_free_directory_and_rejects_unsafe_archives(self):
        exported = self.workspace.export_project(self.directory)
        data = Path(exported['path']).read_bytes()
        first = self.workspace.import_project(data)
        second = self.workspace.import_project(data)
        self.assertEqual((first['directory'], second['directory']), ('Pet Home', 'Pet Home (2)'))
        with self.assertRaises(ValueError):
            self.workspace.import_project(b'')
        traversal = io.BytesIO()
        with zipfile.ZipFile(traversal, 'w') as archive:
            archive.writestr('../evil.txt', b'x')
        with self.assertRaises(ValueError):
            self.workspace.import_project(traversal.getvalue())
        absolute = io.BytesIO()
        with zipfile.ZipFile(absolute, 'w') as archive:
            archive.writestr('/etc/passwd', b'x')
        with self.assertRaises(ValueError):
            self.workspace.import_project(absolute.getvalue())
        missing = io.BytesIO()
        with zipfile.ZipFile(missing, 'w') as archive:
            archive.writestr('README.md', b'x')
        with self.assertRaisesRegex(ValueError, 'project-spec'):
            self.workspace.import_project(missing.getvalue())
        linked = io.BytesIO()
        with zipfile.ZipFile(linked, 'w') as archive:
            info = zipfile.ZipInfo('Design/project-spec.json')
            info.external_attr = 0o120777 << 16
            archive.writestr(info, json.dumps({'project': {'id': 'x', 'name': 'X'}}))
        with self.assertRaisesRegex(ValueError, '符号链接'):
            self.workspace.import_project(linked.getvalue())
        versioned = io.BytesIO()
        with zipfile.ZipFile(versioned, 'w') as archive:
            archive.writestr('Design/project-spec.json', json.dumps({'project': {'id': 'x', 'name': 'X'}}))
            archive.writestr('Design/studio/project.json', json.dumps({'schemaVersion': 2, 'id': 'x', 'pages': []}))
        with self.assertRaisesRegex(ValueError, 'Unsupported'):
            self.workspace.import_project(versioned.getvalue())
        self.assertFalse(any((self.root / '.vault-rag/design-studio/imports').glob('*')))


if __name__ == '__main__':
    unittest.main()
