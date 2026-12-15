"""Interactive child-process fixture for the real automatic-upload worker.

The supervisor owns the disposable vault and DAV server; restart replaces only
the service process. Commands arrive on stdin, never a product HTTP endpoint.
"""
from __future__ import annotations

import hashlib
import json
import multiprocessing
import os
from pathlib import Path
import sys
import threading
import time
from unittest.mock import patch
import zipfile

import uvicorn
from PIL import Image, ImageDraw

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from tests.test_remote_attachments import SECRET, SOURCE
from tests.webdav_restore_loopback import LoopbackRestore
from vault_rag import attachment_automation as automation
from vault_rag.asset_library import AssetLibrary
from vault_rag.knowledge import Runtime
from vault_rag.local_state import LocalConfig
from vault_rag.preferences import Preferences
from vault_rag.web_server import create_app


def launch(home, url, port, restart, locale):
    if port == 18080 or not url.startswith('http://127.0.0.1:'):
        raise ValueError('Use an isolated port and a loopback DAV server')
    vault = home / 'vault'
    config = LocalConfig(home / 'state')
    if not restart:
        config.save({'root':str(vault), 'port':port, 'include_roots':['']})
    assert config.root == vault
    Preferences(config.directory).save({'locale':locale, 'guide':{'step':'done','dismissed':True}}, root=vault)
    runtime = Runtime(config)
    runtime.catalog.scan()
    # No manual tick or fake status. Keep a retry delay long enough to stop
    # and relaunch the worker before it could automatically retry.
    automation.INTERVAL = 6
    automation.SETTLE = 0
    with patch.object(AssetLibrary, '_loop', return_value=None):
        app = create_app(config, runtime, start_background=False, static_dir=Path('vault_rag/static').resolve())
    remote = app.state.remote_attachments
    if not restart:
        remote.save(str(vault), {'sources':[{
            'id':SOURCE, 'name':'Harbour DAV', 'username':'leafloom', 'base_url':url,
            'allow_private_http':True, 'upload_directory':'Incoming', 'membership_mode':'app_only',
        }], 'default_source':SOURCE})
    remote.set_credentials(SOURCE, 'leafloom', SECRET, revision='stable-fixture')
    app.state.websites.ui_host = '127.0.0.1'
    app.state.websites.ui_origin = f'http://127.0.0.1:{port}'
    uvicorn.run(app, host='127.0.0.1', port=port, log_level='warning', timeout_graceful_shutdown=1)


def main(port, locale):
    fixture = LoopbackRestore()
    first, second, resume = threading.Event(), threading.Event(), threading.Event()
    failed = threading.Event()
    puts = []

    def hold(environ, start):
        method = environ['REQUEST_METHOD']
        key = environ['PATH_INFO']
        if not key.endswith('.zip'):
            return None
        if method == 'PUT':
            puts.append(key)
            if key.endswith('Frames.zip') and not second.wait(30):
                raise TimeoutError('Expected the upload gate to open')
        elif method == 'GET' and key.endswith('Atlas.zip'):
            if not first.wait(30):
                raise TimeoutError('Expected the verification gate to open')
        elif method == 'GET' and key.endswith('Frames.zip'):
            if not failed.is_set():
                failed.set()
                start('503 Service Unavailable',[('Content-Length','0')])
                return [b'']
            if not resume.wait(30):
                raise TimeoutError('Expected the retry gate to open')
        return None

    fixture.before_http = hold
    fixture.setUp()
    vault = fixture.home / 'vault'
    folder = vault / '_attachments'
    folder.mkdir(parents=True)
    # Grid-only pictures outside the approved folder must remain local.
    references = vault / 'References'
    references.mkdir()
    for index, (sky, sea, sun) in enumerate([
        ('#e3e6da', '#3c705c', '#efa773'), ('#d9e9ed', '#3a657d', '#edc587'),
        ('#f1e1c9', '#7c8566', '#cd7749'), ('#d9e3e3', '#47706d', '#e3b263'),
    ]):
        picture = Image.new('RGB', (520, 318), sky)
        draw = ImageDraw.Draw(picture)
        x = 160 + index * 68
        draw.ellipse((x-48, 52, x+48, 148), fill=sun)
        draw.polygon([(0,210),(129+index*24,93),(350,196),(445,147),(520,184),(520,318),(0,318)],fill=sea)
        draw.polygon([(0,260),(190,188),(382,246),(520,189),(520,318),(0,318)],fill='#254a43')
        picture.save(references / ('Harbour '+str(index+1)+'.png'))
    sizes = {}
    hashes = {}
    for name, length in [('Atlas.zip',2048), ('Frames.zip',3*1024**2)]:
        file = folder / name
        with zipfile.ZipFile(file,'w',compression=zipfile.ZIP_STORED) as bundle:
            bundle.writestr('frame.bin',bytes(i%251 for i in range(length)))
        sizes[name] = file.stat().st_size
        hashes[name] = hashlib.sha256(file.read_bytes()).hexdigest()
        os.utime(file,(time.time()-600,)*2)
    (vault/'note.md').write_text('[A](_attachments/Atlas.zip)\n\n[B](_attachments/Frames.zip)\n')
    process = None

    def start(restart):
        nonlocal process
        process = multiprocessing.get_context('spawn').Process(
            target=launch,args=(fixture.home, fixture.url, port, restart, locale))
        process.start()
        print(json.dumps({'event':'restarted' if restart else 'started','sizes':sizes,'pid':process.pid}), flush=True)

    def stop():
        if process and process.is_alive():
            process.terminate()
            process.join(5)
            if process.is_alive():
                process.kill()
                process.join(5)
    try:
        start(False)
        for command in sys.stdin:
            command = command.strip()
            if command == 'first':
                first.set()
            elif command == 'second':
                second.set()
            elif command == 'restart':
                assert failed.is_set()
                stop()
                start(True)
            elif command == 'resume':
                resume.set()
            elif command == 'facts':
                originals = list(fixture.share.rglob('*.zip'))
                same = all(hashlib.sha256((folder/key).read_bytes()).hexdigest()==value
                           and sum(f.name.endswith('-'+key) and hashlib.sha256(f.read_bytes()).hexdigest()==value
                                   for f in originals)==1 for key,value in hashes.items())
                print(json.dumps({'event':'facts','puts':len(puts),'remote':len(originals),'same':same and not any(fixture.share.rglob('*.png')),
                                  'failure_injected':failed.is_set()}), flush=True)
            elif command == 'stop':
                break
    finally:
        first.set()
        second.set()
        resume.set()
        stop()
        fixture.doCleanups()


if __name__ == '__main__':
    main(int(os.environ['LEAFLOOM_ATTACHMENT_TEST_PORT']),os.environ.get('LEAFLOOM_TEST_LOCALE','zh-CN'))
