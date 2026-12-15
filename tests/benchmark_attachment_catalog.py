"""Offline catalog benchmark; run from the checkout being measured.

Uses real core services + SQLite + synthetic WebDAV HTTP messages. No AI model,
installer, stored credentials, network server, or user's workspace is required.
"""
from __future__ import annotations

import argparse
import collections
import hashlib
import json
import platform
import sqlite3
import statistics
import sys
import tempfile
import time
from pathlib import Path
from unittest.mock import patch

import httpx

sys.path.insert(0, str(Path.cwd()))
from tests.test_remote_attachments import FakeDAV, SECRET, SOURCE
from vault_rag.attachment_catalog import AttachmentCatalog
from vault_rag.attachment_presentation import AttachmentPresentation
from vault_rag.attachment_server_catalog import _record_payload, sync_catalog
from vault_rag.catalog import Catalog
from vault_rag.local_state import Files, LocalConfig
from vault_rag.remote_attachments import RemoteAttachments


def measure(operation, repeat=1):
    samples = []
    for _ in range(repeat):
        start = time.perf_counter()
        result = operation()
        samples.append(round((time.perf_counter() - start) * 1000, 2))
    return result, {'median_ms': statistics.median(samples), 'samples_ms': samples}


def benchmark(count, repeat, notes_only=False, with_references=False):
    with tempfile.TemporaryDirectory(prefix='leafloom-catalog-') as temp:
        root = Path(temp).resolve() / 'vault'
        root.mkdir()
        config = LocalConfig(root.parent / 'config')
        config.save({'root': str(root), 'attachment_folder': '_attachments'})
        files = Files(config)
        notes = Catalog(files)
        for n in range(count):
            folder = root / f'Project {n % 20:02d}'
            folder.mkdir(exist_ok=True)
            (folder / f'Brief {n:05d}.md').write_text(
                f'---\ntitle: Brief {n:05d}\ntags: [studio, work]\n---\n'
                f'# Brief {n:05d}\n\n[[Brief {(n + 1) % count:05d}]]\n'
                + '车漆、倒影与雨滴。 Color and material reference. ' * 12, encoding='utf-8')
        scanned, note_scan = measure(notes.scan)
        assert scanned == count
        matches, note_search = measure(lambda: notes.search('Brief 00001'), repeat)
        assert len(matches) == min(count, 40)
        if notes_only:
            stats = {'rows': count, 'notes_scan': note_scan, 'notes_search': note_search}
            for key, query in (('body_en', 'COLOR material'), ('body_zh', '雨滴'), ('no_match', 'synthetic-no-match')):
                result, stats[key] = measure(lambda: notes.search(query), repeat)
                assert len(result) == (0 if key == 'no_match' else min(count, 40))
            return stats
        with patch.object(RemoteAttachments, '_loop', return_value=None):
            remote = RemoteAttachments(config)
        try:
            return {'rows': count, 'notes_scan': note_scan, 'notes_search': note_search,
                    **benchmark_members(count, repeat, remote, files, str(root), with_references)}
        finally:
            remote.stop()


def benchmark_members(count, repeat, remote, files, root, with_references):
    dav = FakeDAV()
    remote.transports[SOURCE] = httpx.MockTransport(dav)
    remote.save(root, {'sources': [{'id': SOURCE, 'username': 'leafloom', 'membership_mode': 'app_only',
                                    'base_url': 'https://fixture.invalid/', 'upload_directory': 'Incoming'}]})
    remote.set_credentials(SOURCE, 'leafloom', SECRET)
    members = 'Incoming/LeafLoomCatalog/v1/attachments/v1/members'
    dav.directories.add(members)
    references = members.rsplit('/', 1)[0]
    if with_references:
        dav.directories.add(references)
    for n in range(count):
        suffix, mime = [('png', 'image/png'), ('mp4', 'video/mp4'), ('pdf', 'application/pdf')][n % 3]
        logical = f'_attachments/{n % 40:02d}/Study {n:05d}.{suffix}'
        row = {'path': f'Incoming/{n:032x}-{n:05d}.{suffix}', 'size': 512 + 31 * n, 'mime': mime,
               'mtime': 'Wed, 21 Oct 2026 00:00:00 GMT', 'etag': '"fixture"', 'sha256': ''}
        digest, data, _ = _record_payload(remote, root, SOURCE, f'{n + 1:032x}', row, [logical])
        dav.files[f'{members}/{digest}.json'] = data
        if with_references:
            payload = {'schema': 'leafloom.attachment-reference.v1', 'path': row['path'],
                       'aliases': [logical], 'asset_ids': [f'{n + 1:032x}', f'{n + count + 1:032x}']}
            data = json.dumps(payload, separators=(',', ':'), sort_keys=True).encode()
            dav.files[f'{references}/{hashlib.sha256(data).hexdigest()}.json'] = data
    catalog = AttachmentCatalog(files.attachments, remote)
    catalog.presentation = AttachmentPresentation(None, None)  # Ungrouped production path.
    stats = {'reference_records': count if with_references else 0}
    for name in ('cold_pull', 'warm_pull'):
        dav.calls.clear()
        with patch.object(remote, '_db', wraps=remote._db) as opened:
            result, stats[name] = measure(lambda: sync_catalog(remote, root, SOURCE, publish_local=False))
            stats[name]['manifest_opens'] = opened.call_count
        assert result['members'] == count
        gets = sum(method == 'GET' for method, _ in dav.calls)
        assert gets == (count + stats['reference_records'] if name == 'cold_pull' else 0)
        stats[name]['metadata_gets'] = gets
        stats[name]['requests'] = dict(collections.Counter(method for method, _ in dav.calls))
    dav.calls.clear()
    page, stats['grid'] = measure(lambda: catalog.listing(source='remote', limit=100, sort='modified'), repeat)
    assert page['total'] == page['summary']['files'] == count and len(page['items']) == min(count, 100)
    filtered, stats['filter'] = measure(lambda: catalog.listing(source='remote', query='00000.png'), repeat)
    assert filtered['total'] == filtered['result_summary']['files'] == 1
    _, stats['resolve_20'] = measure(
        lambda: [remote.stat(root, asset_id=f'{1 + n * count // 20:032x}') for n in range(20)], repeat)
    if with_references:
        for n in (1, max(1, count // 2), count):
            assert remote.stat(root, asset_id=f'{count + n:032x}')['asset_id'] == f'{n:032x}'
    assert not dav.calls, 'listing or resolving metadata fetched a remote object'
    return stats


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--sizes', type=int, nargs='+', default=[100, 2000])
    parser.add_argument('--repeat', type=int, default=3)
    parser.add_argument('--notes-only', action='store_true', help='Run only note scan and four search shapes')
    parser.add_argument('--with-references', action='store_true', help='Include immutable legacy ID maps')
    args = parser.parse_args()
    if not 1 <= args.repeat <= 50 or not all(1 <= n <= 30000 for n in args.sizes):
        parser.error('Use 1–30,000 rows and 1–50 samples.')
    for size in args.sizes:
        print(json.dumps({'python': platform.python_version(), 'sqlite': sqlite3.sqlite_version,
                          **benchmark(size, args.repeat, args.notes_only, args.with_references)}), flush=True)
