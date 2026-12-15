"""Disposable, valid standalone design folder outside a synthetic vault."""
from __future__ import annotations

import json
import shutil

from PIL import Image
from vault_rag.design_workspace import RUNTIME


def make_project(parent):
    project = parent / 'Field Studio'
    studio = project / 'Design' / 'studio'
    studio.mkdir(parents=True)
    (studio.parent / 'project-spec.json').write_text(json.dumps({
        'project': {'id': 'outside-example', 'name': 'Field Studio'},
    }), encoding='utf-8')
    (studio / 'project.json').write_text(json.dumps({
        'schemaVersion': 1, 'id': 'outside-doc', 'name': 'Field Studio',
        'pages': [{'id': 'cover', 'name': 'Cover', 'width': 640, 'height': 400, 'nodes': [{
            'id': 'title', 'name': 'Studio', 'type': 'text',
            'props': {'text': 'Field Studio'}, 'style': {
                'x': 68, 'y': 145, 'width': 510, 'height': 104, 'fontSize': 58,
                'fontWeight': 650, 'color': '#285e51',
            }, 'children': [],
        }]}], 'assets': {}, 'components': {}, 'styles': {}, 'scripts': {},
    }), encoding='utf-8')
    for source in RUNTIME.iterdir():
        if source.suffix in ('.html', '.js', '.css'):
            shutil.copyfile(source, studio / source.name)
    (project / '_attachments').mkdir()
    Image.new('RGB', (59, 83), '#fdb45c').save(project / '_attachments' / 'Outside.png')
    # An unreadable project dependency must not be inspected outside the vault.
    (project / 'unrelated.html').write_bytes(b'\xff\xfe')
    return project


def make_legacy(parent):
    project = parent / 'Legacy Studio'
    design = project / 'Design'
    design.mkdir(parents=True)
    (design / 'project-spec.json').write_text(json.dumps({'project': {
        'id': 'legacy-fixture', 'name': 'Legacy Studio', 'sources': {'screens': 'Design/screens.json'},
    }}), encoding='utf-8')
    (design / 'screens.json').write_text(json.dumps({
        'screens': [{'id': 'main', 'name': 'Before', 'width': 480, 'height': 600}],
    }), encoding='utf-8')
    (design / 'layer-transforms.json').write_text(json.dumps({
        'schemaVersion': 1, 'boards': {'other': {'title': {'tx': 7}}},
    }), encoding='utf-8')
    (project / 'index.html').write_text('<!doctype html><p>Legacy Studio</p>', encoding='utf-8')
    return project
