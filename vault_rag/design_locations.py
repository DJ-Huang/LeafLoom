"""Vault-relative projects and device-session access to explicitly opened directories."""
from __future__ import annotations
import re
import secrets
from pathlib import Path, PurePosixPath, PureWindowsPath

from vault_rag.local_state import relative
from vault_rag.platform_support import is_link, is_windows, path_key

DRIVE = re.compile(r'^[A-Za-z]:/')


def external_key(value) -> str:
    """Canonical POSIX form of an absolute local directory key."""
    text = str(value or '').strip()
    if not text:
        raise ValueError('请选择外部工程目录')
    drive = bool(DRIVE.match(text.replace('\\', '/')))
    if drive and not is_windows():
        raise ValueError('当前系统不支持盘符路径')
    path = Path(text).expanduser()
    if is_windows() and path.drive.startswith('\\\\'):
        raise ValueError('不支持网络共享目录中的外部工程')
    if not path.is_absolute():
        raise ValueError('外部工程目录必须是绝对路径')
    # Resolving first would hide a link or junction in the user selection.
    if '..' in path.parts or any(is_link(p) for p in (*reversed(path.parents), path)):
        raise ValueError('External projects cannot use links or junctions')
    return path.resolve().as_posix().rstrip('/') or '/'


def is_external_key(value) -> bool:
    text = str(value or '').replace('\\', '/')
    return bool(DRIVE.match(text)) or text.startswith('/')


def _registry_key(value, root):
    """Project registry migration without opening, resolving or statting an outside path."""
    if not isinstance(value, str) or '\x00' in value:
        raise ValueError('Invalid project registration')
    text = value.replace('\\', '/')
    parts = text.split('/')
    # Unsupported network shares cannot belong to a local vault. Do not
    # probe an offline volume. Reject device paths and malformed UNC keys.
    if (text.startswith('//') and len(parts) >= 5 and parts[2] not in ('', '.', '?')
            and parts[3] and '..' not in parts):
        return None
    if '..' in parts or text.startswith('//'):
        raise ValueError('Unsafe project registration')
    if not is_external_key(text):
        return relative(text)
    # Check components, not string prefixes. Persisted Windows keys use either
    # slash and are case insensitive, even when inspecting a copied registry.
    path = PureWindowsPath(text) if DRIVE.match(text) else PurePosixPath(text)
    if type(path) is not type(root):
        return None
    if path.is_relative_to(root):
        return relative(path.relative_to(root).as_posix())
    if root.is_relative_to(path):
        raise ValueError('Project registration overlaps the workspace')
    return None


def vault_projects(projects, root, config=None):
    """The active vault view. Old external entries remain intact but inert."""
    windows = bool(DRIVE.match(str(root).replace('\\', '/')))
    base = (PureWindowsPath if windows else PurePosixPath)(root)
    if not isinstance(projects, (list, tuple)):
        raise ValueError('Invalid project registry')
    active = []
    for item in projects:
        if not isinstance(item, dict) or not isinstance(item.get('vault'), str):
            raise ValueError('Invalid project registration')
        saved = item['vault']
        if saved != str(root) and not (windows and PureWindowsPath(saved) == base):
            continue
        directory = _registry_key(item.get('directory'), base)
        if directory is None:
            continue
        current = dict(item, vault=str(root), directory=directory)
        if config is not None:
            config.path_for(directory)  # Reject any symlink or junction under the vault.
        if 'entry' in item:
            entry = _registry_key(item['entry'], base)
            if entry is None:
                raise ValueError('Project entry is outside its scope')
            if config is not None:
                config.path_for(entry)
            current['entry'] = entry
        active.append(current)
    return active


class DesignLocations:
    """Translate a project key to a path without widening LocalConfig.path_for()."""

    def __init__(self, config):
        self.config = config
        # Never adopt old writable flags or scan saved external directories.
        self._opened: dict[str, dict] = {}
        self._scope = None

    def _session(self):
        current = (self.config.data.get('root'), getattr(self.config, 'workspace_generation', 0))
        if current != self._scope:
            self._opened.clear()
            self._scope = current
        return self._opened

    def key(self, directory) -> str:
        text = str(directory or '')
        if not is_external_key(text):
            return relative(text)
        # Normalize an absolute vault path, but validate its original components first.
        key = external_key(text)
        resolved = Path(key)
        root = self.config.root
        if resolved.is_relative_to(root):
            return relative(resolved.relative_to(root).as_posix())
        return key

    def is_external(self, directory) -> bool:
        return is_external_key(directory) and is_external_key(self.key(directory))

    def entries(self) -> list[dict]:
        return [dict(item) for item in self._session().values()]

    def project(self, directory) -> dict | None:
        """The session grant owning this key, preferring the most specific root."""
        key = path_key(self.key(directory))
        matches = [item for item in self.entries()
                   if key == path_key(item['path']) or key.startswith(path_key(item['path']) + '/')]
        return max(matches, key=lambda item: len(path_key(item['path'])), default=None)

    def path(self, directory, *, writable=False) -> Path:
        key = self.key(directory)
        if not self.is_external(key):
            return self.config.path_for(key, writable=writable)
        item = self.project(key)
        if item is None:
            raise ValueError('请先打开外部工程')
        if writable and not item.get('writable'):
            raise ValueError('外部工程未启用编辑，请先在工作台启用')
        root = Path(item['path'])
        if is_link(root) or (is_windows() and any(is_link(parent) for parent in root.parents)):
            raise ValueError('外部工程不能位于符号链接或 junction 中')
        if not root.is_dir():
            raise FileNotFoundError('外部工程目录不存在或已移动')
        parts = PurePosixPath(key).parts[len(PurePosixPath(item['path']).parts):]
        current = root
        for part in parts:
            current = current / part
            if is_link(current):
                raise ValueError('不通过符号链接或 junction 访问外部工程')
        if not current.resolve().is_relative_to(root.resolve()):
            raise ValueError('路径越出外部工程目录')
        return current

    def open_external(self, directory) -> dict:
        key = self.key(directory)
        if not is_external_key(key):
            raise ValueError('请选择 vault 之外的本地目录')
        path = Path(key)
        if not path.is_dir():
            raise ValueError('外部工程目录不存在')
        if path.is_relative_to(self.config.root) or self.config.root.is_relative_to(path):
            raise ValueError('外部工程不能与已关联目录重叠')
        session = self._session()
        if path_key(key) not in session:
            session[path_key(key)] = {'path': key, 'writable': False, 'grant': secrets.token_hex(16)}
        return dict(session[path_key(key)])

    # Compatibility for existing callers: registration now only grants
    # read access to the selected directory for this application session.
    register = open_external

    def has_grant(self, directory, grant):
        return self._session().get(path_key(directory), {}).get('grant') == grant

    def set_writable(self, directory, writable) -> dict:
        key = path_key(self.key(directory))
        item = self._session().get(key)
        if not item:
            raise ValueError('请先打开外部工程')
        item['writable'] = bool(writable)
        return dict(item)

    def remove(self, directory) -> dict:
        item = self._session().pop(path_key(self.key(directory)), None)
        if item is None:
            raise ValueError('请先打开外部工程')
        return item
