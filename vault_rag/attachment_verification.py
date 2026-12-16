"""Read an explicitly selected server original, never a preview or a local cache."""
from __future__ import annotations

import re
import stat

from vault_rag.local_state import ConflictError
from vault_rag.remote_webdav import RemoteStorageError, remote_path


def verify_original(remote, root, source_id, path, sha256='', *, cancelled=None):
    """Return a scoped, read-only receipt. Never turn a new hash into a trusted one."""
    if not isinstance(root, str) or not root or source_id == 'local':
        raise ValueError('Select a remote attachment source')
    if remote_path(path, allow_empty=False) != path or re.match(r'^[a-zA-Z][\w.+-]*:', path):
        raise ValueError('Select a relative attachment path')
    if not isinstance(sha256, str) or (sha256 and not re.fullmatch('[0-9a-fA-F]{64}', sha256)):
        raise ValueError('Invalid attachment checksum')
    source = remote._source(source_id, root)
    namespace = source['metadata_directory']

    def guard():
        if cancelled is not None and cancelled.is_set():
            raise InterruptedError('Verification cancelled')

    def resolve():
        # Do not fall back to a same-named file on another server, a basename
        # search, or a local alias. A missing mapping is not a missing original.
        with remote.lock, remote._db(root) as db:
            if remote._source(source_id, root)['metadata_directory'] != namespace:
                raise ConflictError('Attachment catalog changed during verification')
            row = remote._resolve(db, path=path, source_id=source_id)
            if row['path'] == namespace or row['path'].startswith(namespace + '/'):
                raise ValueError('Select an attachment, not metadata')
            return row

    receipt = {'changed': False, 'path': path, 'storage_id': source_id}
    try:
        guard()
        row = resolve()
        receipt['asset_id'] = row['id']
        if row['state'] not in {'ready', 'missing'}:
            return dict(receipt, status='not_ready')
        provider = remote._provider(source_id, root, guard=guard)
        provider.guard()
        result = provider.checksum(row['path'], expected_size=row['size'])
        provider.guard()
        current = resolve()
        fields = ('id', 'path', 'size', 'sha256', 'etag', 'mtime', 'content_generation', 'state')
        if any(current[key] != row[key] for key in fields) or row['state'] == 'missing':
            return dict(receipt, status='changed')
        # Check BOTH references when provided. A stale catalog or a conflicting
        # user manifest must not be silently replaced by the bytes just read.
        actual = result['sha256']
        expected = {value for value in (sha256.lower(), row['sha256']) if value}
        if expected and expected != {actual}:
            return dict(receipt, status='mismatch')
        return dict(receipt, status='matched' if expected else 'unverified',
                    reference='manifest' if sha256 else 'catalog' if expected else 'none',
                    size=result['size'], sha256=actual)
    except FileNotFoundError:
        return dict(receipt, status='unmapped')
    except ConflictError:
        return dict(receipt, status='changed')
    except InterruptedError:
        return dict(receipt, status='cancelled')
    except RemoteStorageError as error:
        if error.code == 'remote_not_found':
            return dict(receipt, status='missing')
        if error.code == 'remote_version_changed':
            return dict(receipt, status='changed')
        if error.state == 'auth_required':
            return dict(receipt, status='auth_required')
        return dict(receipt, status='unavailable')


def inventory(remote, root, source_id, after=''):
    """One bounded page of server-backed mappings, not a backup completeness claim."""
    if (not isinstance(root, str) or not root or not re.fullmatch('[0-9a-f]{32}', source_id) or
            not isinstance(after, str) or (after and not re.fullmatch('[0-9a-f]{32}', after))):
        raise ValueError('Invalid attachment inventory request')
    with remote.lock, remote._db(root) as db:
        remote._source(source_id, root)
        counts = dict(db.execute(
            'SELECT state,COUNT(*) FROM assets WHERE source_id=? GROUP BY state', (source_id,)))
        config = remote._files().config
        if str(config.root) != root:
            raise ConflictError('Connected attachment folder changed')
        generated_prefix = f"{config.data.get('attachment_folder', '_attachments')}/_remote/{source_id}/"
        rows = db.execute(
            "SELECT a.id, a.path, a.size, a.state, "
            "(SELECT COALESCE(MIN(CASE WHEN path<>?||a.path THEN path END), MIN(path)) "
            " FROM aliases WHERE asset_id=a.id) AS alias, "
            "(SELECT file FROM cache WHERE asset_id=a.id) AS cache_file "
            "FROM assets a WHERE a.source_id=? AND a.state IN ('ready','missing') AND a.id>? "
            "ORDER BY a.id LIMIT 101", (generated_prefix, source_id, after)).fetchall()
    items = []
    for row in rows[:100]:
        alias = row['alias']
        # This is a disk observation, not proof that the backup contains an
        # original. A materialized cache at the note path is not a local copy.
        local = 'no_alias'
        if alias:
            try:
                info = config.path_for(alias).lstat()
                local = ('remote_needed' if row['cache_file'] == 'vault:' + alias
                         else 'local_present') if stat.S_ISREG(info.st_mode) else 'unknown'
            except FileNotFoundError:
                local = 'remote_needed'
            except (OSError, ValueError):
                local = 'unknown'
        items.append({'asset_id': row['id'], 'path': alias or row['path'],
                      'size': row['size'], 'state': row['state'], 'local': local})
    remote._root(root)
    return {
        'changed': False, 'storage_id': source_id,
        'ready': counts.get('ready', 0), 'missing': counts.get('missing', 0),
        'pending': counts.get('pending', 0) + counts.get('migration_pending', 0),
        'next': rows[99]['id'] if len(rows) > 100 else '',
        'items': items,
    }
