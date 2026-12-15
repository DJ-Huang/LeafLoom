"""One disposable cold restore per process. Real HTTP WebDAV, no user server."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import shutil
import sys
from unittest.mock import patch

import uvicorn
from PIL import Image, ImageDraw

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from tests.webdav_restore_loopback import LoopbackRestore, SOURCE
from vault_rag.asset_library import AssetLibrary
from vault_rag.knowledge import Runtime
from vault_rag.local_state import LocalConfig
from vault_rag.preferences import Preferences
from vault_rag.remote_attachments import RemoteAttachments
from vault_rag.web_server import create_app


def serve(case, port, static_dir):
    if case not in {'matched', 'missing', 'mismatch', 'automatic'} or port == 18080:
        raise ValueError('Invalid disposable recovery fixture')
    fixture = LoopbackRestore()
    fixture.setUp()
    try:
        source, previous = fixture.client('source')
        name = '_attachments/Coast.png'
        original = source / name
        original.parent.mkdir()
        image = Image.new('RGB', (620, 420), '#e1ebe5')
        draw = ImageDraw.Draw(image)
        draw.ellipse((320, 75, 480, 235), fill='#f6be87')
        draw.polygon([(0, 360), (160, 145), (440, 420), (0, 420)], fill='#729b91')
        draw.polygon([(100, 420), (490, 180), (620, 285), (620, 420)], fill='#326552')
        image.save(original, 'PNG')
        digest = hashlib.sha256(original.read_bytes()).hexdigest()
        note = '# Recovery notebook\n\n[Open original](' + name + ')\n'
        (source / 'note.md').write_text(note, encoding='utf-8')
        old_id = previous.stat(str(source), name)['asset_id']
        if case == 'automatic':
            from vault_rag import attachment_automation as auto
            with patch.object(auto, 'INTERVAL', 0), patch.object(auto, 'SETTLE', 0):
                policy = previous.managed
                review = policy.preview(str(source), [], SOURCE)
                assert review['paths'] == [name]
                policy.enable(str(source), review['token'], True, True, 30, 8)
                policy.tick()
                policy.tick()
                assert policy.status(str(source))['counts'] == {'retained': 1}
                assert hashlib.sha256(original.read_bytes()).hexdigest() == digest
                item = previous.stat(str(source), name)
                job = {'items': [item]}
                # Expire only this fixture's retention clock. All remote readback,
                # member/alias checks and thumbnail creation still run unmocked.
                with patch.object(auto, 'DAY', 0):
                    policy.tick()
                assert policy.status(str(source))['counts'] == {'released': 1}, policy.status(str(source))
                assert not original.exists()
                assert list(previous._files().state_path('remote-attachment-thumbnails').glob('*.webp'))
        else:
            plan = previous.migration_plan(str(source), SOURCE, [name])
            job = previous.migrate(str(source), plan['id'])
            assert job['state'] == 'completed' and not original.exists(), job.get('error')
        previous.stop()

        # Archive the vault and the DAV tree. Neither the original state nor the
        # device caches are present on the target. Move the source DAV tree away.
        backup = fixture.home / 'snapshot'
        shutil.copytree(source, backup / 'vault')
        shutil.copytree(fixture.share, backup / 'server')
        (fixture.share / 'Incoming').rename(fixture.home / 'old-server')
        shutil.copytree(backup / 'server/Incoming', fixture.share / 'Incoming')
        server_path = job['items'][0]['remote_path']
        restored = fixture.share / server_path
        if case == 'missing':
            restored.unlink()
        elif case == 'mismatch':
            data = restored.read_bytes()
            restored.write_bytes(data[:-1] + bytes([data[-1] ^ 1]))
        assert hashlib.sha256((backup / 'server' / server_path).read_bytes()).hexdigest() == digest

        root = fixture.home / 'target/vault'
        shutil.copytree(backup / 'vault', root)
        state = root.parent / 'state'
        assert not state.exists() and not (root / name).exists()
        assert not list(root.rglob('*.png'))
        assert (root / 'note.md').read_text(encoding='utf-8') == note
        config = LocalConfig(state)
        config.save({'root': str(root), 'port': port, 'include_roots': ['']})
        Preferences(config.directory).save({'locale': 'en', 'guide': {'step': 'done', 'dismissed': True}}, root=root)
        runtime = Runtime(config)
        runtime.catalog.scan()
        with patch.object(AssetLibrary, '_loop', return_value=None), patch.object(RemoteAttachments, '_loop', return_value=None):
            app = create_app(config, runtime, start_background=False, static_dir=static_dir)
        remote = app.state.remote_attachments
        fixture.connect(remote, root)
        assert not (root / name).exists()
        app.state.websites.ui_host = '127.0.0.1'
        app.state.websites.ui_origin = f'http://127.0.0.1:{port}'

        @app.get('/api/restore-fixture')
        def facts():
            with remote.lock, remote._db(str(root)) as db:
                try:
                    mapped_id = remote._resolve(db, asset_id=old_id)['id']
                except FileNotFoundError:
                    mapped_id = ''
                cache = db.execute('SELECT COUNT(*) FROM cache').fetchone()[0]
                ranges = db.execute('SELECT COUNT(*) FROM ranges').fetchone()[0]
            return {
                'storage_id': SOURCE, 'name': name, 'sha256': digest,
                'mapping_preserved': mapped_id == job['items'][0]['asset_id'],
                'note_unchanged': (root / 'note.md').read_text(encoding='utf-8') == note,
                'alias_exists': (root / name).exists(), 'cache': cache, 'ranges': ranges,
                'original_exists': restored.is_file(),
            }

        print(json.dumps({'fixture': True, 'ui': app.state.websites.ui_origin}), flush=True)
        uvicorn.run(app, host='127.0.0.1', port=port, log_level='warning')
    finally:
        fixture.doCleanups()


if __name__ == '__main__':
    serve(os.environ['LEAFLOOM_RESTORE_CASE'], int(os.environ['LEAFLOOM_ATTACHMENT_TEST_PORT']),
          Path(sys.argv[1]).resolve())
