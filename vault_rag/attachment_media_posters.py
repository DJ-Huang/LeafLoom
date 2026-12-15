"""Trusted UI poster handoff. A renderer can supply a preview, never approve release.

The original is served locally by a short-lived lease, not by the normal media
URL (which would refresh its user-access timestamp). No decoder or network
account must be installed on the device. A missing renderer keeps the original.
"""
from __future__ import annotations

import base64
import hashlib
import io
import json
import os
from pathlib import PurePosixPath
import time
import uuid

from vault_rag.local_state import ConflictError, atomic_write
from vault_rag.managed_attachment_scope import safe_file, identity

VIDEOS = {'.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm',
          '.mov': 'video/quicktime', '.avi': 'video/x-msvideo'}
FORMATS = {**VIDEOS, '.pdf': 'application/pdf'}
PDF_LIMIT = 32 * 1024**2
MAX_POSTER = 128 * 1024
LEASE_SECONDS = 90


def _validated(raw):
    """Decode a bounded single WebP and strip any metadata before storage."""
    from PIL import Image, UnidentifiedImageError
    if not raw or len(raw) > MAX_POSTER:
        raise ValueError('Invalid preview size')
    try:
        with Image.open(io.BytesIO(raw), formats=('WEBP',)) as picture:
            if (not 1 <= picture.width <= 256 or not 1 <= picture.height <= 256
                    or getattr(picture, 'is_animated', False)):
                raise ValueError('Invalid preview dimensions')
            frame = picture.convert('RGB')
            if not any(high - low >= 12 for low, high in frame.getextrema()):
                raise ValueError('No visible preview')
            result = io.BytesIO()
            frame.save(result, 'WEBP', quality=85)
            data = result.getvalue()
            if len(data) > MAX_POSTER:
                raise ValueError('Invalid preview size')
            return data
    except (OSError, UnidentifiedImageError, Image.DecompressionBombError) as exc:
        raise ValueError('Cannot decode preview') from exc


class MediaPosters:
    def __init__(self, owner):
        self.owner = owner
        self.remote = owner.remote
        self.pending = {}

    def _file(self, digest):
        name = 'poster-' + digest + '.webp'
        return self.remote._files().state_path('remote-attachment-thumbnails', name)

    def cached(self, root, asset):
        """A stale, absent or damaged poster never substitutes for an original."""
        with self.remote.lock, self.remote._db(root) as db:
            row = db.execute("""
                SELECT p.digest FROM managed_posters p JOIN assets a ON a.id=p.asset_id
                WHERE p.asset_id=? AND p.original=a.sha256 AND a.state='ready'
            """, (asset,)).fetchone()
        if not row:
            return None
        target = self._file(row[0])
        if not target.is_file() or target.stat().st_size > MAX_POSTER:
            return None
        data = target.read_bytes()
        if hashlib.sha256(data).hexdigest() != row[0]:
            return None
        return target, data

    def request(self, root, policy, row):
        stored = self.cached(root, row['asset_id'])
        if stored:
            return stored
        with self.remote.lock:
            self.owner._check(root, policy)
            now = time.monotonic()
            for token, task in list(self.pending.items()):
                if (task['root'] != root or task['revision'] != policy['revision']
                        or task['expires'] <= now):
                    self.pending.pop(token, None)
                elif task['asset'] == row['asset_id']:
                    return None
            if len(self.pending) >= 32:
                return None
            self.pending[uuid.uuid4().hex] = {
                'root': root, 'path': row['path'], 'asset': row['asset_id'],
                'identity': row['identity'], 'sha256': row['sha256'], 'revision': policy['revision'],
                'mime': FORMATS[PurePosixPath(row['path']).suffix.lower()],
                'expires': now + LEASE_SECONDS, 'claimed': False,
            }
        # The event carries no name, capability, server URL or credential.
        publish = getattr(self.remote.runtime, 'publish', None)
        if callable(publish):
            try:
                publish('attachment-preview')
            except Exception:
                pass  # A disconnected view can claim its work on reconnect.
        return None

    def claim(self, root):
        self.remote._root(root)
        with self.remote.lock:
            for token, task in self.pending.items():
                if task['root'] == root and not task['claimed'] and task['expires'] > time.monotonic():
                    self._check(task)
                    task.update(claimed=True, expires=time.monotonic()+LEASE_SECONDS)
                    return {'changed': False, 'token': token, 'mime': task['mime']}
        return {'changed': False}

    def _check(self, task):
        from vault_rag.attachment_automation import _policy
        r, root = self.remote, task['root']
        r._root(root)
        with r._db(root) as db:
            policy = _policy(db)
            row = db.execute("""
                SELECT identity,asset_id,sha256 FROM managed_originals
                WHERE path=? AND state='retained' AND accessed<=?
            """, (task['path'], time.time()-policy['days']*86400)).fetchone()
        if (not policy['enabled'] or not policy.get('media') or not policy['cleanup']
                or policy['revision'] != task['revision'] or not row
                or tuple(row) != (task['identity'], task['asset'], task['sha256'])):
            raise ConflictError('Preview is no longer eligible')
        self.owner._check(root, policy)
        path, info = safe_file(r.config, task['path'])
        if identity(info) != json.loads(task['identity']):
            raise ConflictError('Local version changed')
        return path

    def _lease(self, root, token):
        task = self.pending.get(token) if isinstance(token, str) else None
        if not task or not task['claimed'] or task['root'] != root or task['expires'] <= time.monotonic():
            raise ConflictError('Preview lease expired')
        return task, self._check(task)

    def source(self, root, token):
        with self.remote.lock:
            task, path = self._lease(root, token)
            return path, task['mime'], self.remote.acquire_cache_read(root, task['asset'])

    def finish(self, root, token, encoded):
        from vault_rag.attachment_automation import DAY
        if not isinstance(encoded, str) or len(encoded) > 180000:
            raise ValueError('Invalid preview payload')
        with self.remote.lock:
            self._lease(root, token)
        data = _validated(base64.b64decode(encoded, validate=True)) if encoded else None
        with self.remote.lock:
            task, _ = self._lease(root, token)
            self.pending.pop(token)
            if not data:
                self.owner._record(root, task['path'], 'retained', 'unsupportedPreview', DAY)
            else:
                digest = hashlib.sha256(data).hexdigest()
                target = self._file(digest)
                target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
                atomic_write(target, data)
                if target.read_bytes() != data:
                    raise ConflictError('Preview was not saved')
                with self.remote._db(root) as db:
                    db.execute('INSERT OR REPLACE INTO managed_posters VALUES(?,?,?)',
                               (task['asset'], task['sha256'], digest))
                    db.execute("UPDATE managed_originals SET due=?,reason=NULL WHERE path=?",
                               (time.time(), task['path']))
        return {'changed': False}


def verify_ranges(provider, current, path, expected):
    """Require the same range contract as playback, with independent local bytes."""
    size = current['size']
    length = min(64 * 1024, max(1, size // 3))
    descriptor = os.open(path, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_BINARY', 0))
    with os.fdopen(descriptor, 'rb') as stream:
        if identity(os.fstat(stream.fileno())) != expected:
            raise ConflictError('Local version changed')
        for start in (0, size-length):
            data, meta = provider.read_range(current['path'], start, start+length-1,
                                             expected_etag=current['etag'], expected_size=size)
            stream.seek(start)
            if (len(data) != length or data != stream.read(length)
                    or any(meta[key] != current[key] for key in ('size', 'etag', 'mtime'))):
                raise ConflictError('Server range did not match the original')
