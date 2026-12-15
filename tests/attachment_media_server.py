"""Optional browser/DAV check: local previews, then a second isolated restore."""
from __future__ import annotations

from contextlib import ExitStack
import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import sys
import threading
import time
from unittest.mock import patch

import uvicorn
from fastapi import Request
from PIL import Image, ImageDraw

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from tests.webdav_restore_loopback import LoopbackRestore, SOURCE
from vault_rag import attachment_automation as automation
from vault_rag.asset_library import AssetLibrary
from vault_rag.knowledge import Runtime
from vault_rag.local_state import LocalConfig
from vault_rag.preferences import Preferences
from vault_rag.remote_attachments import RemoteAttachments
from vault_rag.web_server import create_app


def service(dav, port, static_dir, vault):
    assert port != 18080
    config = LocalConfig(dav.home / 'state')
    config.save({'root': str(vault), 'port': port, 'include_roots': ['']})
    Preferences(config.directory).save({'locale': 'en', 'guide': {'step': 'done', 'dismissed': True}}, root=vault)
    runtime = Runtime(config)
    runtime.catalog.scan()
    with patch.object(AssetLibrary, '_loop', return_value=None), patch.object(RemoteAttachments, '_loop', return_value=None):
        app = create_app(config, runtime, start_background=False, static_dir=static_dir)
    remote = app.state.remote_attachments
    dav.connect(remote, vault)
    app.state.websites.ui_host = '127.0.0.1'
    app.state.websites.ui_origin = f'http://127.0.0.1:{port}'
    return app, runtime, remote


def serve(port, static_dir):
    with ExitStack() as stack:
        stack.enter_context(patch.object(automation, 'SETTLE', 0))
        stack.enter_context(patch.object(automation, 'INTERVAL', 0))
        dav = LoopbackRestore()
        dav.setUp()
        stack.callback(dav.doCleanups)
        vault = dav.home / 'vault'
        folder = vault / '_attachments'
        folder.mkdir(parents=True)
        mp4 = os.environ.get('LEAFLOOM_H264_TEST') == '1'
        ext = '.mp4' if mp4 else '.webm'
        names = ['_attachments/Sunrise'+ext, '_attachments/Lagoon'+ext, '_attachments/Plan.pdf']
        note = '# Harbour\n\n' + '\n\n'.join(f'[{Path(name).stem}]({name})' for name in names) + '\n'
        (vault / 'note.md').write_text(note, encoding='utf-8')
        app, runtime, remote = service(dav, port, static_dir, vault)
        root = str(vault)
        digests, ids = {}, {}
        targets = []

        @app.post('/api/media-fixture/seed')
        async def seed(request: Request):
            data = await request.body()
            matches = data[4:8] == b'ftyp' if mp4 else data.startswith(b'\x1aE\xdf\xa3')
            if not matches or len(data) > 1024**2 or digests:
                raise ValueError('Expected a small synthetic recording')
            (vault / names[0]).write_bytes(data)
            with (vault / names[1]).open('wb') as output:
                output.write(data)
                # MP4 free or EBML Void with a 64 MiB body; exercise streaming without a
                # minute of recording or a large binary checked into Git.
                output.write(b'\x04\x00\x00\x08free' if mp4 else b'\xec\x14\x00\x00\x00')
                output.seek(64 * 1024**2 - 1, 1)
                output.write(b'\0')
            image = Image.new('RGB', (480, 720), '#edf1ec')
            draw = ImageDraw.Draw(image)
            draw.rectangle((36, 40, 439, 214), fill='#346551')
            for y in range(264, 654, 49):
                draw.rectangle((36, y, 344, y+12), fill='#66877b')
            image.save(vault / names[2], 'PDF', resolution=72)
            for name in names:
                path = vault / name
                os.utime(path, (time.time()-60*86400,)*2)
                with path.open('rb') as stream:
                    digests[name] = hashlib.file_digest(stream, 'sha256').hexdigest()
                ids[name] = remote.stat(root, name)['asset_id']
            runtime.catalog.scan()
            return {'sha256': digests, 'names': names, 'storage_id': SOURCE}

        @app.post('/api/media-fixture/tick')
        def tick(expire: bool = False):
            if expire:
                with remote._db(root) as db:
                    db.execute("UPDATE managed_originals SET accessed=1,due=1 WHERE state='retained'")
            remote.managed.tick()
            return facts()

        @app.get('/api/media-fixture')
        def facts():
            with remote.lock, remote._db(root) as db:
                previews = db.execute("SELECT COUNT(*) FROM managed_posters").fetchone()[0]
                cache = db.execute("SELECT COUNT(*) FROM cache").fetchone()[0]
                ranges = db.execute("SELECT COUNT(*) FROM ranges").fetchone()[0]
            status = remote.managed.status(root)
            return {'posters': previews, 'cache': cache, 'ranges': ranges, 'counts': status['counts'],
                    'reasons': [i['reason'] for i in status['items']], 'issue': status['issue'],
                    'aliases': [(vault / name).is_file() for name in names],
                    'server_ranges': [r for path, r in dav.gets if r and path.endswith((ext, '.pdf'))],
                    'note_unchanged': (vault / 'note.md').read_text(encoding='utf-8') == note}

        @app.post('/api/media-fixture/restore')
        def restore():
            assert not targets and facts()['counts'] == {'released': len(names)}
            target = LoopbackRestore()
            target.setUp()
            stack.callback(target.doCleanups)
            target_root = target.home / 'vault'
            shutil.copytree(vault, target_root)
            shutil.copytree(dav.share, target.share, dirs_exist_ok=True)
            assert not (target.home / 'state').exists()
            assert not any((target_root / key).exists() for key in names)
            with socket.socket() as sock:
                sock.bind(('127.0.0.1', 0))
                second_port = sock.getsockname()[1]
            app2, _, other = service(target, second_port, static_dir, target_root)
            assert other.scan(str(target_root), SOURCE)['ok']

            @app2.get('/api/media-fixture')
            def cold():
                with other.lock, other._db(str(target_root)) as db:
                    same = all(other._resolve(db, asset_id=ids[key])['id'] ==
                               other._resolve(db, path=key)['id'] for key in names)
                    return {'aliases': [(target_root / key).exists() for key in names],
                            'note_unchanged': (target_root / 'note.md').read_text(encoding='utf-8') == note,
                            'cache': db.execute("SELECT COUNT(*) FROM cache").fetchone()[0],
                            'ranges': db.execute("SELECT COUNT(*) FROM ranges").fetchone()[0],
                            'posters': db.execute("SELECT COUNT(*) FROM managed_posters").fetchone()[0],
                            'mapping_preserved': same,
                            'media_ranges': [r for path, r in target.gets if r and path.endswith(ext)]}

            before = cold()
            assert before['mapping_preserved'] and not any(before['aliases'])
            server = uvicorn.Server(uvicorn.Config(app2, host='127.0.0.1', port=second_port, log_level='warning'))
            targets.append(server)
            thread = threading.Thread(target=server.run, daemon=True)
            thread.start()
            stack.callback(thread.join, 5)
            stack.callback(setattr, server, 'should_exit', True)
            for _ in range(150):
                if server.started:
                    return {'ui': app2.state.websites.ui_origin, 'before': before}
                time.sleep(.04)
            raise RuntimeError('Isolated recovery app failed to start')

        print(json.dumps({'fixture': True, 'ui': app.state.websites.ui_origin}), flush=True)
        uvicorn.run(app, host='127.0.0.1', port=port, log_level='warning')


if __name__ == '__main__':
    serve(int(os.environ['LEAFLOOM_ATTACHMENT_TEST_PORT']), Path(sys.argv[1]).resolve())
