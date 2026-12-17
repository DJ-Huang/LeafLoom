"""Isolated editor browser fixture; never opens the configured user vault."""
import base64
import json
import os
from pathlib import Path
import sys
import tempfile
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from vault_rag.local_state import LocalConfig
from vault_rag.knowledge import Runtime
from vault_rag.preferences import Preferences
from vault_rag.web_server import create_app
import uvicorn

temporary = tempfile.TemporaryDirectory(prefix='leafloom-editor-')
home = Path(temporary.name).resolve()
root = home / 'vault'
(root / 'Notes').mkdir(parents=True)
(root / 'Other').mkdir()
(root / 'Notes/Target.md').write_text('# Target\n\nFirst target.', encoding='utf-8')
(root / 'Other/Target.md').write_text('# Target\n\nSecond target.', encoding='utf-8')
(root / 'Notes/Editor.md').write_text('Editor fixture\n\n', encoding='utf-8')
other = home / 'other'
other.mkdir()
if os.environ.get('LEAFLOOM_BODY_FOLDS_TEST') == '1':
    for rel in ('Notes/Other.md', 'Notes/Jump.md'):
        (root / rel).write_text('Fictional note.', encoding='utf-8')
    (other / 'Notes').mkdir()
    (other / 'Notes/Editor.md').write_text('A separate vault.', encoding='utf-8')
    (root / '_attachments').mkdir()
    (root / '_attachments/Fold.png').write_bytes(base64.b64decode(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6HgAAAAAASUVORK5CYII='))
port = int(os.environ.get('LEAFLOOM_EDITOR_TEST_PORT', '18087'))
if port == 18080:
    raise ValueError('Do not use the production service port')
config = LocalConfig(home / 'state')
config.save({'root': str(root), 'include_roots': [''], 'port': port})
Preferences(config.directory).save({'locale': 'zh-CN'})
runtime = Runtime(config)
runtime.catalog.scan()

def changed(*paths):
    runtime.catalog.apply(list(paths))
    runtime.publish('files', list(paths))

runtime.files.changed = changed
runtime.files_changed = changed
app = create_app(config, runtime, start_background=False, static_dir=Path(sys.argv[1]).resolve())

@app.get('/api/editor-fixture')
async def fixture():
    return {'fixture': True, 'root': str(root), 'other': str(other)}

print(json.dumps({'fixture': True, 'ui': f'http://127.0.0.1:{port}'}), flush=True)
uvicorn.run(app, host='127.0.0.1', port=port, log_level='warning')
