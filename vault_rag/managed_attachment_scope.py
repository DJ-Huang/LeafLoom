"""Conservative, read-only discovery for explicitly enabled original uploads.

No basename guessing and no ambient permission to send arbitrary vault files.
An extra folder is eligible only when a Markdown note actually names the file.
"""
from __future__ import annotations

from collections import Counter
import html
import os
from pathlib import Path, PurePosixPath
import re
import stat
from urllib.parse import unquote

from vault_rag.attachment_migrations import SOURCE_MARKERS, SOURCE_RESOURCE_TYPES
from vault_rag.attachment_policy import MIGRATION_EXTENSIONS, allows, extensions_for
from vault_rag.attachment_references import MAX_TEXT_BYTES, _spans, discover_project_dependencies
from vault_rag.local_state import ConflictError, relative, split_link, under
from vault_rag.design_locations import vault_projects
from vault_rag.platform_support import is_link, path_key

# A wildcard or the whole vault is never an upload scope. The normal attachment
# type setting may narrow the list, but cannot opt scripts or executables in.
HIDDEN = {'_remote', '_cache', '_history', '_trash', 'node_modules', '__pycache__',
          'thumbs', 'thumbnails', 'trash', 'cache', 'tmp', 'temp'}
LINKED_MEDIA = frozenset({
    '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.bmp', '.tif', '.tiff',
    '.mp3', '.m4a', '.wav', '.ogg', '.flac', '.aac', '.mp4', '.mov', '.webm', '.m4v', '.avi', '.pdf',
})
LIMIT = 100_000


class ReviewProblem(ValueError):
    """Only a typed cause and bounded, vault-relative diagnostics reach the UI."""

    def __init__(self, kind, status=400, *, line=None, project=''):
        super().__init__('Original review did not complete')
        self.kind, self.status, self.line, self.project = kind, status, line, project


def folders(config, values):
    if not isinstance(values, list) or len(values) > 16:
        raise ReviewProblem('folderLimit')
    result = []
    for line, value in enumerate(values, 1):
        try:
            if (not isinstance(value, str) or not value or value != relative(value)
                    or any(part.casefold() in HIDDEN or part.startswith('.') or '*' in part
                           for part in PurePosixPath(value).parts)):
                raise ValueError()
            folder = config.path_for(value)
            if folder == config.root or not folder.is_dir():
                raise ValueError()
        except (OSError, ValueError):
            raise ReviewProblem('folder', line=line) from None
        if value not in result:
            result.append(value)
    return sorted(result)


def identity(info):
    # Preserve the first four fields of remote_attachments._version. An
    # additional change stamp detects many equal-size, mtime-preserving edits;
    # it is never a substitute for a full hash before releasing any file.
    return [info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns]


def safe_file(config, key):
    """Reopen through the same containment checks used for live vault writes."""
    path = config.path_for(key, writable=True)
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or is_link(path) or info.st_nlink != 1:
        raise ConflictError('Not a private regular attachment')
    return path, info


def _notes(files, paths, release_path=''):
    """Resolve explicit note destinations only. Ignore examples and external URLs."""
    # The last pre-release pass has a stricter rule than upload discovery.
    # A guessed or unsupported reference cannot grant permission to upload,
    # but it can prevent the last local copy from being removed.
    basename = PurePosixPath(release_path).name.casefold()
    hits = Counter()
    complete = True
    canonical = {}
    for path in paths:
        key = path_key(path)
        canonical[key] = path if key not in canonical else None
    for name in paths:
        suffix = Path(name).suffix.lower()
        if suffix not in {'.md', '.markdown'} and not (basename and suffix in {'.txt', '.base'}):
            continue
        try:
            source, before = safe_file(files.config, name)
            if before.st_size > MAX_TEXT_BYTES:
                complete = False
                continue
            with os.fdopen(os.open(source, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) |
                                   getattr(os, 'O_BINARY', 0)), 'rb') as stream:
                if identity(os.fstat(stream.fileno())) != identity(before):
                    raise ConflictError('Note changed during attachment review')
                text = stream.read(MAX_TEXT_BYTES + 1).decode('utf-8-sig')
            if identity(source.stat()) != identity(before):
                raise ConflictError('Note changed during attachment review')
        except (UnicodeError, FileNotFoundError):
            complete = False
            continue
        if suffix in {'.txt', '.base'}:
            # Plain notes and database records can hold paths in formats that
            # Markdown resolution cannot prove safe. Never count these as hits.
            if basename in unquote(html.unescape(text)).casefold():
                complete = False
            continue
        for begin, end, syntax in _spans(text, '.md'):
            raw = text[begin:end].strip().strip('<>')
            if syntax == 'html':
                raw = html.unescape(raw)
            target = unquote(split_link(raw)[0])
            if not target or re.match(r'^(?:https?:|data:|mailto:|//)', target, re.I):
                continue
            # Passing an empty name index disables normal basename fallback.
            links = []
            if (syntax in {'wiki', 'markdown', 'html'} and not target.startswith('/')
                    and '\\' not in target and not re.match(r'^[a-zA-Z][a-zA-Z0-9+.-]*:', target)):
                links = files.resolve(raw, name, paths=paths, names={}, canonical=canonical)
            if len(links) == 1:
                hits[links[0]] += 1
            elif basename and basename in target.casefold():
                complete = False
    return hits, complete


def discover(remote, root, additional, *, need_links=False, release_path='', explain=None):
    """A bounded snapshot, not a perpetual grant. Recheck it before each batch."""
    remote._root(root)
    files = remote._files()
    config = files.config
    try:
        managed = relative(config.data.get('attachment_folder', '_attachments'))
        if not managed or any(p.casefold() in HIDDEN for p in PurePosixPath(managed).parts):
            raise ValueError()
        # A new library may not have its attachment folder yet. A file at this
        # location (including an ancestor), however, makes monitoring impossible.
        path = config.path_for(managed)
        while path != config.root:
            if path.exists() and not path.is_dir():
                raise ValueError()
            path = path.parent
    except (ValueError, OSError):
        raise ReviewProblem('managed') from None
    roots = folders(config, additional)
    try:
        allowed = extensions_for(files)
    except ValueError:
        raise ReviewProblem('settings') from None
    if not any(PurePosixPath('item' + suffix).suffix in MIGRATION_EXTENSIONS for suffix in allowed):
        raise ReviewProblem('types')
    excluded = tuple(config.data.get('exclude_roots', []))
    if any(under(managed, base) for base in excluded):
        raise ReviewProblem('excluded')
    stats, paths, projects, denied, checked_dirs = {}, set(), set(), set(), set()
    websites = getattr(remote.managed, 'websites', None)
    try:
        projects.update(project['directory'] for project in
                        vault_projects(getattr(websites, 'projects', []), root, config))
    except ValueError:
        # Do not disclose a registry path or grant access by ignoring a
        # malformed in-vault project. A well-formed external key is not one.
        raise ReviewProblem('registry', 409) from None
    # Root-level project files must not implicitly authorize all of their
    # siblings. Protect their dependency graph, not every unrelated note.
    dependencies = set()
    # Don't let a large, previously materialized server cache consume the
    # local review budget. Excluded roots are never reviewed as upload sources.
    skip = (*excluded, managed + '/_remote')
    for path in files.walk(stats=stats, strict=True, exclude_roots=skip):
        if remote.stopped.is_set():
            raise InterruptedError('Stopped')
        name = path.relative_to(config.root).as_posix()
        parts = PurePosixPath(name).parts
        if (any(x.casefold() in HIDDEN or x.startswith('.') for x in parts)
                or any(under(name, base) for base in excluded)):
            stats.pop(path, None)
            continue
        if len(stats) > LIMIT:
            raise ReviewProblem('limit')
        for index in range(1, len(parts)):
            parent = '/'.join(parts[:index])
            if parent not in checked_dirs:
                checked_dirs.add(parent)
                if (config.root / parent / '.git').exists():
                    denied.add(parent)
        paths.add(name)
        folder, _, filename = name.rpartition('/')
        if name.casefold().endswith('/design/studio/project.json') or name.casefold() == 'design/studio/project.json':
            projects.add('/'.join(parts[:-3]))
        if filename in SOURCE_MARKERS or path.suffix.lower() in {'.html', '.htm', '.css'} | SOURCE_RESOURCE_TYPES:
            if folder:
                projects.add(folder)
            if filename in SOURCE_MARKERS or path.suffix.lower() in {'.html', '.htm', '.js', '.mjs', '.css'}:
                dependencies.add(name)
    paths = {name for name in paths if not any(under(name, base) for base in denied)}
    boundary = discover_project_dependencies(files, paths, projects, reference_sources=dependencies & paths)
    if boundary['blockers']:
        # The source is a previously enumerated file, never the external
        # target, provider response, or the exception text in a blocker.
        first = boundary['blockers'][0].get('path')
        project = first if first in paths and len(first) <= 512 and first.isprintable() else ''
        raise ReviewProblem('project', 409, project=project)
    protected = boundary['protected']
    links, complete = _notes(files, paths - protected, release_path) if roots or need_links else (Counter(), False)
    candidates = {}
    # An interactive diagnosis uses the same snapshot, not a second version
    # of the upload rules. The inspection result is not a scheduling input.
    focus = explain['path'] if explain is not None else ''
    if focus:
        if focus in protected:
            explain['state'] = 'protected'
        elif focus not in paths:
            explain['state'] = 'skipped'

    def mark(name, state):
        if name == focus:
            explain['state'] = state

    for name in sorted(paths - protected):
        ext = PurePosixPath(name).suffix.lower()
        if ext not in MIGRATION_EXTENSIONS or not allows(name, allowed):
            mark(name, 'file_type')
            continue
        central = under(name, managed)
        if not central and not any(under(name, folder) for folder in roots):
            mark(name, 'outside_scope')
            continue
        if not central and ext not in LINKED_MEDIA:
            mark(name, 'file_type')
            continue
        if not central and not links[name]:
            mark(name, 'not_linked')
            continue
        info = stats[config.root / name]
        if not info.st_size or info.st_nlink != 1 or not stat.S_ISREG(info.st_mode):
            mark(name, 'not_regular')
            continue
        mark(name, 'eligible')
        candidates[name] = {'identity': identity(info), 'central': central, 'references': links[name], 'complete': complete}
    remote._root(root)
    return candidates
