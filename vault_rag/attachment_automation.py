"""Device-local, opt-in original transfers. Folder scans never activate this policy.

The automatic journal uses the existing verified migration protocol, but *never*
its local release policy. Retained originals are not ordinary evictable cache.
"""
from __future__ import annotations

import hashlib
import json
import os
import threading
import time
import uuid
from pathlib import PurePosixPath

from vault_rag.local_state import ConflictError, relative, under
from vault_rag.attachment_media_posters import FORMATS, PDF_LIMIT, MediaPosters, verify_ranges
from vault_rag.managed_attachment_scope import ReviewProblem, discover, folders, identity, safe_file
from vault_rag.platform_support import is_link, move_exclusive
from vault_rag.remote_webdav import RemoteStorageError


SCHEMA = """
CREATE TABLE IF NOT EXISTS managed_policy (
    id INTEGER PRIMARY KEY CHECK (id=1), data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS managed_originals (
    path TEXT PRIMARY KEY, identity TEXT NOT NULL, source TEXT NOT NULL, binding TEXT NOT NULL,
    state TEXT NOT NULL, accessed REAL NOT NULL, due REAL NOT NULL,
    asset_id TEXT, sha256 TEXT, reason TEXT, journal TEXT, claim TEXT
);
CREATE INDEX IF NOT EXISTS managed_state ON managed_originals(state, due);
CREATE INDEX IF NOT EXISTS managed_asset ON managed_originals(asset_id);
CREATE INDEX IF NOT EXISTS managed_open ON managed_originals(source) WHERE journal IS NOT NULL;
CREATE TABLE IF NOT EXISTS managed_posters (
    asset_id TEXT PRIMARY KEY, original TEXT NOT NULL, digest TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS managed_orphans (
    source TEXT NOT NULL, path TEXT NOT NULL, PRIMARY KEY(source, path)
);
"""
SETTLE = 45
INTERVAL = 60
DAY = 86_400


def _json(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':'))


def _policy(db):
    # Old disabled records may omit preferences. An enabled rule, by contrast,
    # has to carry its complete reviewed scope and exact device credential.
    defaults = {'enabled': False, 'revision': '', 'folders': [], 'cleanup': False, 'days': 30, 'batch': 8}
    row = db.execute('SELECT data FROM managed_policy WHERE id=1').fetchone()
    if row is None:
        return defaults
    try:
        data = json.loads(row[0])
        if not isinstance(data, dict) or type(data.get('enabled')) is not bool:
            raise ValueError()
        if data['enabled'] and (not defaults.keys() <= data.keys() or
                not all(isinstance(data.get(key), str) and data[key] for key in
                        ('source', 'binding', 'revision', 'credential'))):
            raise ValueError()
        policy = defaults | data
        if (not isinstance(policy['revision'], str) or type(policy['cleanup']) is not bool or
                type(policy.get('media', False)) is not bool or policy.get('media') and not policy['cleanup'] or
                policy['cleanup'] and not policy['enabled'] or
                type(policy['days']) is not int or not 1 <= policy['days'] <= 3650 or
                type(policy['batch']) is not int or not 1 <= policy['batch'] <= 32 or
                not isinstance(policy['folders'], list) or len(policy['folders']) > 16 or
                not all(isinstance(folder, str) for folder in policy['folders'])):
            raise ValueError()
        return policy
    except (ValueError, TypeError):
        # Preserve the invalid row for recovery. Never silently enable,
        # discard the previous scope or advise resetting a working server.
        raise ReviewProblem('policy', 409) from None


def _save(db, policy):
    db.execute('INSERT OR REPLACE INTO managed_policy VALUES (1, ?)', (_json(policy),))


def _require(root):
    if not isinstance(root, str) or not root:
        raise ValueError('Select a workspace')


class SourceChanged(ConflictError):
    pass


class ManagedOriginals:
    """One source-bound policy per local workspace. No cloud-stored opt-in."""

    def __init__(self, remote):
        self.remote = remote
        self.websites = None
        self.posters = MediaPosters(self)
        self.mutex = threading.Lock()
        self.review = None
        self.review_generation = 0
        self.next_check = {}
        self.epochs = {}
        self.running = None
        self.activity = None

    def _binding(self, root):
        r = self.remote
        try:
            settings = r._settings(root)
        except ValueError:
            raise ReviewProblem('settings') from None
        source = settings['default_source']
        if not source or source == 'local':
            raise ReviewProblem('target')
        try:
            item = r._source(source, root)
        except ValueError:
            raise ReviewProblem('target') from None
        if not item.get('enabled', True):
            raise ReviewProblem('target')
        # The metadata namespace and attachment folder matter even when
        # ordinary upload journals would tolerate a settings change.
        value = [source, r._source_revision(item), item['metadata_directory'],
                 r.config.data.get('attachment_folder', '_attachments'),
                 settings['allowed_extensions'], r.config.data.get('exclude_roots', [])]
        return source, hashlib.sha256(_json(value).encode()).hexdigest()

    def _check(self, root, policy):
        if (self.remote.stopped.is_set() or self.epochs.get(root) != policy['revision']
                or getattr(getattr(self.remote.runtime, 'files', None), 'migration_active', False)):
            raise InterruptedError('Automatic transfers stopped')
        if self._binding(root) != (policy['source'], policy['binding']):
            raise ConflictError('Review the new storage location first')
        credential = self.remote.credentials.get(policy['source'])
        if not credential or credential[3] != 'local':
            raise RemoteStorageError('credentials_required', 'auth_required')
        if credential[2] != policy['credential']:
            raise ConflictError('Review the new credentials first')

    def progress(self, root, phase='', path=''):
        """Small, coalescible wake-up. Never put filenames or counts into SSE."""
        next_task = (root, phase, path) if phase else None
        if next_task == self.activity:
            return
        self.activity = next_task
        publish = getattr(self.remote.runtime, 'publish', None)
        if callable(publish):
            try:
                publish('original-progress')
            except Exception:
                pass  # A disconnected UI must never interrupt a transfer.

    def _snapshot(self, db, root, policy):
        # Only ever inspect the current bounded list (<=32 paths). A restarted
        # process has no active phase until its worker actually resumes.
        keys = policy.get('transfer_paths', [])
        snapshot = {'total': len(keys), 'verified': 0, 'phase': '', 'current': ''}
        active = self.activity
        if policy['enabled'] and active and active[0] == root:
            snapshot.update(phase=active[1], current=active[2])
        if keys:
            snapshot['verified'] = db.execute("""
                SELECT count(*) FROM managed_originals
                WHERE path IN (SELECT value FROM json_each(?)) AND source=? AND binding=?
                AND state IN ('retained','releasing','released') AND length(sha256)=64 AND asset_id IS NOT NULL
            """, (_json(keys), policy['source'], policy['binding'])).fetchone()[0]
        return snapshot

    def status(self, root, *, summary_only=False):
        _require(root)
        r = self.remote
        r._root(root)
        if not r._state('manifest.sqlite').is_file():
            return dict(enabled=False, revision='', folders=[], cleanup=False, days=30, batch=8,
                        counts={}, items=[], source='', running=False, checked=None, issue='')
        with r.lock, r._db(root) as db:
            policy = _policy(db)
            summary = dict(db.execute("SELECT state, count(*) FROM managed_originals GROUP BY state"))
            rows = [] if summary_only else db.execute("""
                SELECT path, state, reason, due FROM managed_originals
                WHERE state NOT IN ('excluded', 'released')
                ORDER BY CASE state WHEN 'conflict' THEN 0 WHEN 'retry' THEN 1
                  WHEN 'uploading' THEN 2 WHEN 'pending' THEN 3 ELSE 4 END, due, path LIMIT 30
            """).fetchall()
            result = {k: policy[k] for k in ('enabled', 'revision', 'folders', 'days', 'cleanup', 'batch')}
            result.update(media=policy.get('media', False), counts=summary, items=[dict(row) for row in rows], source=policy.get('source', ''),
                          running=self.running == root, checked=policy.get('checked'), issue=policy.get('issue', ''))
            result['progress'] = self._snapshot(db, root, policy)
            if summary.get('retry'):
                retry = db.execute("SELECT MIN(due) FROM managed_originals WHERE state='retry'").fetchone()[0]
                result['retry_at'] = max(retry, policy.get('last_batch', 0) + INTERVAL)
            if policy['enabled']:
                try:
                    credential = r.credentials.get(policy['source'])
                    if (self._binding(root) != (policy['source'], policy['binding']) or
                            (credential and credential[2:] != (policy['credential'], 'local'))):
                        result['issue'] = 'settings'
                    elif not credential:
                        result['issue'] = 'unavailable'
                except (ValueError, FileNotFoundError):
                    result['issue'] = 'settings'
            return result

    def diagnose(self, root, path):
        """Explain one vault-relative path without contacting the server or waking uploads."""
        _require(root)
        try:
            if (not isinstance(path, str) or not path or len(path) > 4096 or not path.isprintable()
                    or ':' in path or relative(path) != path):
                raise ValueError()
        except ValueError:
            raise ReviewProblem('diagnosticPath') from None
        r = self.remote
        r._root(root)
        result = {'changed': False, 'path': path}
        if not r._state('manifest.sqlite').is_file():
            return dict(result, state='disabled')
        with r.lock, r._db(root) as db:
            policy = _policy(db)
            if not policy['enabled']:
                return dict(result, state='disabled')
            source = policy['source']
            try:
                same_binding = self._binding(root) == (source, policy['binding'])
            except (ReviewProblem, ValueError, FileNotFoundError):
                same_binding = False
            credential = r.credentials.get(source)
            if not same_binding or (credential and credential[2:] != (policy['credential'], 'local')):
                return dict(result, state='settings')
            connection = r.connections.get(source, {}).get('state')
            issue = ('credentials' if not credential or connection == 'auth_required'
                     else 'offline' if connection in {'unreachable', 'offline'} else '')
            row = db.execute(
                'SELECT state,reason,source,binding FROM managed_originals WHERE path=?', (path,)).fetchone()
            if row:
                if row['source'] != source or row['binding'] != policy['binding']:
                    return dict(result, state='previous_target')
                return dict(result, state=row['state'], reason=row['reason'] or '', issue=issue)
            alias = db.execute("""
                SELECT 1 FROM aliases l JOIN assets a ON a.id=l.asset_id
                WHERE l.path=? AND (a.source_id!='local' OR a.state='redirected')
            """, (path,)).fetchone()
            if alias:
                return dict(result, state='mapped')
            revision = policy['revision']
        config = r._files().config
        if str(config.root) != root:
            raise ReviewProblem('vault', 409)
        try:
            safe_file(config, path)
        except FileNotFoundError:
            return dict(result, state='missing')
        except (ValueError, ConflictError):
            return dict(result, state='not_regular')
        if any(under(path, base) for base in config.data.get('exclude_roots', [])):
            return dict(result, state='outside_scope')
        details = {'path': path, 'state': 'skipped'}
        discover(r, root, policy['folders'], explain=details)
        with r.lock, r._db(root) as db:
            if _policy(db)['revision'] != revision or self._binding(root) != (source, policy['binding']):
                return dict(result, state='settings')
        return dict(result, state=details['state'], issue=issue)

    def _candidates(self, root, extra, cleanup):
        r = self.remote
        files = discover(r, root, extra, need_links=cleanup)
        with r.lock, r._db(root) as db:
            # Never upload a materialized alias, a pending app upload, a
            # redirected local ID, or a prior cache from another server.
            aliases = dict(db.execute("""
                SELECT l.path,a.id FROM aliases l JOIN assets a ON a.id=l.asset_id
                WHERE a.source_id!='local' OR a.state='redirected'
            """))
            managed = {v['path']: dict(v) for v in db.execute(
                'SELECT path,state,identity,asset_id,source,binding,journal FROM managed_originals')}
        return files, aliases, managed

    @staticmethod
    def _new_records(snapshot):
        candidates, aliases, known = snapshot
        return {key: entry['identity'] for key, entry in candidates.items()
                if key not in aliases and (key not in known or known[key]['state'] == 'excluded')}

    def preview(self, root, extra, expected_source=None):
        _require(root)
        r = self.remote
        # Starting a new review invalidates the former approval even if the
        # replacement fails. Never fall back to an older successful scope.
        with r.lock:
            self.review = None
            self.review_generation += 1
            generation = self.review_generation
            if str(r.config.root) != root:
                raise ReviewProblem('vault', 409)
            source, binding = self._binding(root)
            if expected_source is not None and source != expected_source:
                raise ReviewProblem('target', 409)
            current = r.credentials.get(source)
            if not current or current[3] != 'local':
                raise ReviewProblem('credentials')
        extra = folders(r.config, extra)
        snapshot = self._candidates(root, extra, False)
        candidates, aliases, _ = snapshot
        records = self._new_records(snapshot)
        with r.lock, r._db(root) as db:
            # A timed-out client can start another review while the old one
            # is finishing. A late result must never restore the old scope.
            if generation != self.review_generation:
                raise ReviewProblem('changed', 409)
            credential = r.credentials.get(source)
            if not credential or credential[3] != 'local' or credential[2] != current[2]:
                raise ReviewProblem('credentials', 409)
            if self._binding(root) != (source, binding):
                raise ConflictError('Attachment settings changed during review')
            token = uuid.uuid4().hex
            self.review = {'root': root, 'token': token, 'records': records, 'source': source, 'folders': extra,
                           'binding': binding, 'credential': credential[2], 'expires': time.monotonic() + 900,
                           'revision': _policy(db)['revision']}
        return {'changed': False, 'token': token, 'source': source, 'count': len(records), 'bytes': sum(v[2] for v in records.values()),
                'paths': list(records), 'folders': extra, 'existing': len(aliases.keys() & candidates.keys()),
                'managed_folder': r.config.data.get('attachment_folder', '_attachments')}

    def enable(self, root, token, include_existing, cleanup, days, batch, *, media=False):
        _require(root)
        if (type(media) is not bool or (media and not cleanup) or
                type(include_existing) is not bool or type(cleanup) is not bool or type(days) is not int or
                not 1 <= days <= 3650 or type(batch) is not int or not 1 <= batch <= 32):
            raise ValueError('Invalid original transfer limits')
        r = self.remote
        review = self.review
        if (not review or not token or token != review['token'] or review['root'] != root or
                time.monotonic() > review['expires']):
            raise ConflictError('Preview again before enabling automatic uploads')
        # A new file arriving while the confirmation is visible is not silently
        # reclassified as a future upload. Require a new, accurate preview.
        if self._new_records(self._candidates(root, review['folders'], False)) != review['records']:
            raise ReviewProblem('changed', 409)
        now = time.time()
        with r.lock, r._db(root) as db:
            if (self.review is not review or time.monotonic() > review['expires']
                    or _policy(db)['revision'] != review['revision']):
                raise ConflictError('Preview again before enabling automatic uploads')
            source, binding = self._binding(root)
            credential = r.credentials.get(source)
            if ((source, binding) != (review['source'], review['binding']) or not credential or
                    credential[2:] != (review['credential'], 'local')):
                raise ConflictError('Review the new server or credentials first')
            revision = uuid.uuid4().hex
            policy = dict(enabled=True, source=source, binding=binding, revision=revision, credential=credential[2],
                          folders=review['folders'], cleanup=cleanup, days=days, batch=batch, issue='', media=media)
            self.posters.pending.clear()
            # Save the reviewed versions. A later overwrite is not part of the
            # reviewed backlog, and a changed destination never inherits a job.
            db.executemany("""
                INSERT INTO managed_originals(path,identity,source,binding,state,accessed,due) VALUES(?,?,?,?,?,?,?)
                ON CONFLICT(path) DO UPDATE SET identity=excluded.identity,source=excluded.source,
                    binding=excluded.binding,state=excluded.state,accessed=excluded.accessed,due=excluded.due,reason=NULL
                WHERE managed_originals.state='excluded'
            """, ((name, _json(version), source, binding, 'pending' if include_existing else 'excluded', now, now + SETTLE)
                  for name, version in review['records'].items()))
            _save(db, policy)
            self.epochs[root] = revision
            self.review = None
            self.next_check[root] = 0
        r.wake.set()
        return self.status(root)

    def action(self, root, revision, action):
        _require(root)
        r = self.remote
        with r.lock, r._db(root) as db:
            policy = _policy(db)
            if revision != policy['revision'] or not policy['enabled']:
                raise ConflictError('Automatic transfer settings changed')
            if action == 'stop':
                policy.update(enabled=False, cleanup=False, media=False, revision=uuid.uuid4().hex, issue='')
                self.posters.pending.clear()
                self.epochs[root] = policy['revision']
                self.review = None
                db.execute("UPDATE managed_originals SET state='retry' WHERE state='uploading'")
                _save(db, policy)
            elif action in ('check', 'retry'):
                if action == 'retry':
                    self.epochs.setdefault(root, policy['revision'])
                    self._check(root, policy)
                    db.execute("UPDATE managed_originals SET due=? WHERE state='retry' AND binding=?",
                               (time.time(), policy['binding']))
                self.next_check[root] = 0
            else:
                raise ValueError('Unknown automatic transfer action')
        r.wake.set()
        return self.status(root)

    def _record(self, root, key, state, reason='', delay=INTERVAL):
        with self.remote.lock, self.remote._db(root) as db:
            db.execute("UPDATE managed_originals SET state=?,reason=?,due=? WHERE path=?",
                       (state, reason, time.time() + delay, key))

    @staticmethod
    def save_journal(db, value):
        item = value['items'][0]
        key = item['path']
        db.executemany('INSERT OR IGNORE INTO managed_orphans VALUES(?,?)',
                       ((value['source_id'], name) for name in item.get('remote_orphans', [])))
        result = db.execute("UPDATE managed_originals SET journal=? WHERE path=?", (_json(value), key))
        if result.rowcount != 1:
            raise ConflictError('Automatic upload journal missing')

    @staticmethod
    def keep(db, value, item):
        # Never call the normal migration's _drop_local_original. This is a
        # managed local copy with an independent release policy, not LRU cache.
        row = db.execute('SELECT asset_id FROM aliases WHERE path=?', (item['path'],)).fetchone()
        if not row or row[0] != item['asset_id']:
            raise ConflictError('Original link changed')
        now = time.time()
        db.execute("UPDATE assets SET state='ready',updated=? WHERE id=?", (now, item['asset_id']))
        db.execute("""
            UPDATE managed_originals SET state='retained',sha256=?,asset_id=?,journal=NULL,
                accessed=?,due=?,reason=NULL WHERE path=?
        """, (item['sha256'], item['asset_id'], now, now, item['path']))

    def retain_upload(self, db, root, value):
        policy = _policy(db)
        name = value['requested_path']
        if (not policy['enabled'] or not value.get('source_version') or not value.get('attachment_upload')
                or value['source_id'] != policy['source'] or not under(
                    name, self.remote.config.data.get('attachment_folder', '_attachments'))):
            return False
        self.epochs.setdefault(root, policy['revision'])
        self._check(root, policy)
        if db.execute('SELECT 1 FROM managed_originals WHERE path=?', (name,)).fetchone():
            raise ConflictError('A managed copy already uses this path')
        _, info = safe_file(self.remote.config, name)
        if identity(info)[:4] != value['source_version']:
            raise ConflictError('A newer local file replaced the upload')
        now = time.time()
        db.execute("""
            INSERT INTO managed_originals(path,identity,source,binding,state,accessed,due,asset_id,sha256)
            VALUES(?,?,?,?,'retained',?,?,?,?)
        """, (name, _json(identity(info)), value['source_id'], policy['binding'], now, now, value['asset_id'], value['sha256']))
        return True

    def reopened(self, db, root, row, name, path, sha256):
        # A fresh download to an alias that *this device* released restarts
        # the inactivity period. It never becomes a new upload or an LRU entry.
        now = time.time()
        updated = db.execute('''
            UPDATE managed_originals SET state='retained',identity=?,accessed=?,due=?,reason=NULL
            WHERE path=? AND asset_id=? AND source=? AND sha256=? AND state='released'
        ''', (_json(identity(path.stat())), now, now, name, row['id'], row['source_id'], sha256))
        return updated.rowcount == 1

    def local_copy(self, db, root, row):
        # Called on real reads, not status polls or thumbnail-grid scans.
        held = db.execute("""
            SELECT path,identity,sha256 FROM managed_originals
            WHERE asset_id=? AND state IN ('retained','releasing','conflict')
        """, (row['id'],)).fetchone()
        if not held:
            return None
        try:
            path, info = safe_file(self.remote.config, held['path'])
        except FileNotFoundError:
            return None
        if (_json(identity(info)) != held['identity'] or row['sha256'] != held['sha256']
                or row['size'] != info.st_size):
            raise ConflictError('Managed local original was changed')
        db.execute("UPDATE managed_originals SET accessed=? WHERE asset_id=?", (time.time(), row['id']))
        return path

    def _schedule(self, root, policy, snapshot, now):
        candidates, aliases, known = snapshot
        r = self.remote
        with r.lock, r._db(root) as db:
            self._check(root, policy)
            for key, entry in candidates.items():
                old = known.get(key)
                if not old:
                    if key not in aliases:
                        db.execute("""
                            INSERT OR IGNORE INTO managed_originals(path,identity,source,binding,state,accessed,due)
                            VALUES(?,?,?,?,'pending',?,?)
                        """, (key, _json(entry['identity']), policy['source'], policy['binding'], now, now + SETTLE))
                    continue
                if old['state'] == 'released':
                    # Our own restore atomically marks the alias retained. An
                    # unexpected replacement must not inherit the old receipt.
                    db.execute("UPDATE managed_originals SET state='conflict',reason='changed' WHERE path=? AND state='released'", (key,))
                    continue
                if old['state'] in {'excluded', 'conflict'}:
                    continue
                if old['identity'] != _json(entry['identity']):
                    db.execute("UPDATE managed_originals SET state='conflict',reason='changed' WHERE path=?", (key,))
            for key, old in known.items():
                if old['state'] not in {'pending', 'uploading', 'retry'}:
                    continue
                if key not in candidates or old['source'] != policy['source'] or old['binding'] != policy['binding']:
                    db.execute("UPDATE managed_originals SET state='conflict',reason='scope' WHERE path=?", (key,))
                elif key in aliases:
                    item = json.loads(old['journal'])['items'][0] if old['journal'] else {}
                    if item.get('asset_id') != aliases[key]:
                        db.execute("UPDATE managed_originals SET state='conflict',reason='collision' WHERE path=?", (key,))
            if now < policy.get('last_batch', 0) + INTERVAL:
                return []
            work = db.execute("""
                SELECT * FROM managed_originals WHERE state IN ('pending','retry','uploading')
                AND due<=? AND source=? AND binding=? ORDER BY due,path LIMIT ?
            """, (now, policy['source'], policy['binding'], policy['batch'])).fetchall()
            if work:
                # Keep a partially verified batch across network failures and
                # restarts. New arrivals start a new batch; excluded backlog,
                # maintenance and old server inventory never enter the count.
                selected = [row['path'] for row in work]
                previous = policy.get('transfer_paths', [])
                if not set(selected).issubset(previous):
                    policy['transfer_paths'] = selected
            if policy['cleanup'] and len(work) < policy['batch']:
                # Local release never precedes a successfully verified upload.
                # Scope, type, activity and preview checks happen in _retire.
                work += db.execute("""
                    SELECT * FROM managed_originals WHERE state='retained' AND due<=?
                    AND source=? AND binding=? AND accessed<=? ORDER BY due,path LIMIT ?
                """, (now, policy['source'], policy['binding'], now - policy['days'] * DAY, policy['batch'] - len(work))).fetchall()
            if work:
                policy['last_batch'] = now
                _save(db, policy)
        return work

    def _upload(self, root, policy, row):
        from vault_rag.remote_attachments import _hash_file
        r = self.remote
        key = row['path']
        path, info = safe_file(r.config, key)
        observed_identity = identity(info)
        version = observed_identity[:4]
        if row['identity'] != _json(observed_identity):
            raise ConflictError('Attachment changed during review')
        if time.time() - info.st_mtime < SETTLE:
            return
        if row['journal']:
            value = json.loads(row['journal'])
            if value['managed_binding'] != policy['binding']:
                raise ConflictError('Destination changed since transfer started')
            item = value['items'][0]
            if _hash_file(path) != (item['sha256'], version):
                raise ConflictError('Attachment changed before retry')
        else:
            sha, observed = _hash_file(path)
            if observed != version:
                raise ConflictError('Attachment changed before upload')
            value = r._new_job(root, policy['source'], 'local', 'managed')
            item = {'path': key, 'sha256': sha, 'source_version': version, 'size': info.st_size, 'state':'uploading'}
            value.update(items=[item], state='running', managed_binding=policy['binding'], total_bytes=info.st_size)
        def guard():
            self._check(root, policy)
            if identity(safe_file(r.config, key)[1]) != observed_identity:
                raise ConflictError('Source changed during transfer')
        guard()
        with r.lock, r._db(root) as db:
            r._job_save(db, value)
            db.execute("UPDATE managed_originals SET state='uploading',reason=NULL WHERE path=?", (key,))
        r.guards[value['id']] = guard
        try:
            r._check_job(value)
            r._migrate_one(value, item)
        finally:
            r.guards.pop(value['id'], None)

    def _verify_link(self, root, policy, row):
        """Read both the immutable alias record and the actual remote bytes."""
        from vault_rag.attachment_server_catalog import _members_directory, _record_payload, MAX_RECORD
        from vault_rag.attachment_verification import verify_original
        from vault_rag import attachment_server_references as references
        r = self.remote
        source, key, asset = policy['source'], row['path'], row['asset_id']
        with r.lock, r._db(root) as db:
            current = r._resolve(db, path=key)
            if (current['id'] != asset or current['source_id'] != source or current['state'] != 'ready'
                    or not row['sha256'] or row['sha256'] != current['sha256']):
                raise ConflictError('Original mapping changed')
            aliases = {x[0] for x in db.execute('SELECT path FROM aliases WHERE asset_id=?', (asset,))}
            if key not in aliases:
                raise ConflictError('Original alias missing')
            digest, expected, _ = _record_payload(r, root, source, asset, current, aliases)
        provider = r._provider(source, root, guard=lambda: self._check(root, policy))
        member = _members_directory(r, root, source) + '/' + digest + '.json'
        if provider.read_bytes(member, max_bytes=MAX_RECORD) != expected:
            raise ConflictError('Server mapping unavailable')
        reference_digest, reference_bytes = references._reference_payload(r, root, source, asset)
        reference = references._directory(r, root, source) + '/' + reference_digest + '.json'
        if provider.read_bytes(reference, max_bytes=references.MAX_RECORD) != reference_bytes:
            raise ConflictError('Server reference unavailable')
        receipt = verify_original(r, root, source, key, row['sha256'])
        if receipt.get('status') != 'matched' or receipt.get('asset_id') != asset:
            raise ConflictError('Remote original did not verify')
        return current

    def _recover(self, root):
        """A crash after the exclusive claim must not orphan a vault original."""
        r = self.remote
        with r.lock, r._db(root) as db:
            for row in db.execute("SELECT path, claim FROM managed_originals WHERE claim IS NOT NULL"):
                key = row['path']
                path = r.config.path_for(key, writable=True)
                claim = path.with_name('.leafloom-retire-' + uuid.UUID(row['claim']).hex)
                if is_link(claim) or (claim.exists() and path.exists()):
                    db.execute("UPDATE managed_originals SET state='conflict',reason='collision' WHERE path=?", (key,))
                    continue
                if claim.exists():
                    move_exclusive(claim, path)
                state = 'retained' if path.exists() else 'released'
                if state == 'retained':
                    from vault_rag.remote_attachments import _hash_file
                    saved = db.execute('SELECT sha256,identity FROM managed_originals WHERE path=?', (key,)).fetchone()
                    _, info = safe_file(r.config, key)
                    if _hash_file(path) != (saved['sha256'], json.loads(saved['identity'])[:4]):
                        db.execute("UPDATE managed_originals SET state='conflict',claim=NULL,reason='changed' WHERE path=?", (key,))
                        continue
                    db.execute('UPDATE managed_originals SET identity=? WHERE path=?', (_json(identity(info)), key))
                db.execute("UPDATE managed_originals SET claim=NULL,state=?,accessed=? WHERE path=?",
                           (state, time.time(), key))

    def _retire(self, root, policy, row, candidate):
        """Never delete a user replacement. Claim by exclusive rename, then hash again."""
        from vault_rag.attachment_workspace import AttachmentWorkspace, remote_thumbnail
        from vault_rag.local_state import atomic_write
        from vault_rag.remote_attachments import _hash_file
        r = self.remote
        key, asset = row['path'], row['asset_id']
        cutoff = time.time() - policy['days'] * DAY
        suffix = PurePosixPath(key).suffix.lower()
        media = policy.get('media', False) and suffix in FORMATS
        if (not candidate or not candidate['central'] or candidate['references'] != 1
                or not candidate['complete'] or (not media and suffix not in r._NOTE_IMAGE_SUFFIXES)):
            self._record(root, key, 'retained', 'protected', DAY)
            return
        path, info = safe_file(r.config, key)
        if (max(row['accessed'], info.st_mtime) > cutoff
                or (not media and info.st_size > min(r._settings(root)['cache_max_bytes'], 64 * 1024**2))
                or (suffix == '.pdf' and info.st_size > PDF_LIMIT)):
            self._record(root, key, 'retained', 'recent', DAY)
            return
        with r.cache_lock:
            reading = bool(r.cache_readers.get((root, asset)))
        if reading:
            self._record(root, key, 'retained', 'recent', DAY)
            return
        if media:
            poster = self.posters.request(root, policy, row)
            if not poster:
                self._record(root, key, 'retained', 'preview', INTERVAL)
                return
            target, preview = poster
        else:
            descriptor = os.open(path, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_BINARY', 0))
            with os.fdopen(descriptor, 'rb') as stream:
                if _json(identity(os.fstat(stream.fileno()))) != row['identity']:
                    raise SourceChanged('Original changed while preparing the preview')
                preview = AttachmentWorkspace._encode_thumbnail(stream)

        expected = row['sha256'], json.loads(row['identity'])[:4]
        if _hash_file(path) != expected:
            raise SourceChanged('Modified local file')
        current = self._verify_link(root, policy, row)
        self._check(root, policy)
        provider = r._provider(policy['source'], root, guard=lambda: self._check(root, policy))
        # Detect a second note, project dependency or edit during the remote
        # checksum, then recheck the remote version just before claiming.
        if discover(r, root, policy['folders'], need_links=True, release_path=key).get(key) != candidate:
            raise ConflictError('Reference changed during verification')
        if media:
            # Never accept cached bytes, a server ignoring Range, or a response
            # whose first/last bytes differ from the source just checked.
            verify_ranges(provider, current, path, json.loads(row['identity']))
        else:
            last = provider.stat(current['path'])
            if any(last[k] != current[k] for k in ('size', 'etag', 'mtime')):
                raise ConflictError('Remote version changed before release')
            target = remote_thumbnail(r._files(), root, asset, current['etag'], current['size'],
                                      current['mtime'], current['content_generation'])
            target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            atomic_write(target, preview)
        claim_id = uuid.uuid4().hex
        claim = path.with_name('.leafloom-retire-' + claim_id)
        with r.lock, r.cache_lock:
            self._check(root, policy)
            with r._db(root) as db:
                check = db.execute("SELECT * FROM managed_originals WHERE path=?", (key,)).fetchone()
                if (not check or check['state'] != 'retained' or check['accessed'] > cutoff
                        or r.cache_readers.get((root, asset)) or r.cache_deletions.get((root, asset))):
                    return
                actual = r._resolve(db, path=key)
                if any(actual[k] != current[k] for k in
                       ('id', 'source_id', 'path', 'etag', 'size', 'mtime', 'sha256', 'state', 'content_generation')):
                    raise ConflictError('Attachment mapping changed before release')
                db.execute("UPDATE managed_originals SET state='releasing',claim=? WHERE path=?", (claim_id, key))
            move_exclusive(path, claim)
            try:
                if (is_link(claim) or claim.stat().st_nlink != 1 or _hash_file(claim) != expected or path.exists()
                        or not target.is_file() or target.read_bytes() != preview):
                    raise ConflictError('A different local file was claimed')
                self._check(root, policy)
                claim.unlink()
            except Exception:
                if claim.exists() and not path.exists():
                    move_exclusive(claim, path)
                raise
            with r._db(root) as db:
                db.execute("UPDATE managed_originals SET state='released',reason=NULL,claim=NULL WHERE path=?", (key,))
        changed = getattr(getattr(r.runtime, 'files', None), 'changed', None)
        if callable(changed):
            changed(key)

    def tick(self):
        """Run at most one bounded batch per interval, after foreground uploads."""
        r = self.remote
        root = r._root()
        now = time.time()
        if now < self.next_check.get(root, 0) or not self.mutex.acquire(blocking=False):
            return
        try:
            self.next_check[root] = now + INTERVAL
            if not r._state('manifest.sqlite').is_file():
                return
            self._recover(root)
            with r.lock, r._db(root) as db:
                try:
                    policy = _policy(db)
                except ReviewProblem:
                    return  # Status and preview expose the recoverable device-policy error.
                if not policy['enabled']:
                    return
                self.epochs[root] = policy['revision']
                self.running = root
                review_links = policy['cleanup'] and db.execute(
                    "SELECT 1 FROM managed_originals WHERE state='retained' AND binding=? "
                    "AND due<=? AND accessed<=? LIMIT 1",
                    (policy['binding'], now, now - policy['days'] * DAY)).fetchone() is not None
            issue = ''
            touched = False
            try:
                self._check(root, policy)
                self.progress(root, 'discovering')
                snapshot = self._candidates(root, policy['folders'], review_links)
                for row in self._schedule(root, policy, snapshot, now):
                    self._check(root, policy)
                    if not r.worker_lock.acquire(blocking=False):
                        break
                    try:
                        self.progress(root, 'maintenance' if row['state']=='retained' else 'hashing', row['path'])
                        if row['state'] == 'retained':
                            self._retire(root, policy, row, snapshot[0].get(row['path']))
                        else:
                            self._upload(root, policy, row)
                        touched = True
                    except InterruptedError:
                        break
                    except (RemoteStorageError, TimeoutError, ConnectionError):
                        self._record(root, row['path'], 'retained' if row['state']=='retained' else 'retry',
                                     'unavailable', 5 * INTERVAL)
                        issue = 'unavailable'
                        break
                    except SourceChanged:
                        self._record(root, row['path'], 'conflict', 'changed')
                    except (ConflictError, OSError, ValueError):
                        if row['state'] == 'retained':
                            self._record(root, row['path'], 'retained', 'unverified', DAY)
                        else:
                            self._record(root, row['path'], 'conflict', 'changed')
                    finally:
                        r.worker_lock.release()
            except RemoteStorageError:
                issue = 'unavailable'
            except InterruptedError:
                return
            except (ConflictError, ValueError, OSError):
                issue = 'settings'
            except Exception:
                # Avoid disclosing credentials, local paths, or provider errors.
                issue = 'failed'
            with r.lock, r._db(root) as db:
                if _policy(db)['revision'] == policy['revision']:
                    _save(db, dict(policy, checked=now, issue=issue))
            if touched:
                r._publish_scan(root, policy['source'], force=True)
        finally:
            self.running = None
            self.progress(root)
            self.mutex.release()
