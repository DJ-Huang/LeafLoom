import {useEffect, useRef, useState} from 'react';
import {api} from './api';
import {t, useLocale} from './i18n';
import {SettingGroup, StatusNotice} from './settings-ui';

type Server = {storage_id: string; name: string; enabled: boolean; upload_directory: string; metadata_directory?: string};
type Entry = {path: string; sha256?: string};
type InventoryEntry = Entry & {
  asset_id: string; state: 'ready' | 'missing';
  local: 'remote_needed' | 'local_present' | 'no_alias' | 'unknown';
};
type Inventory = {ready: number; missing: number; pending: number; items: InventoryEntry[]; next: string};
type Receipt = Entry & {asset_id?: string; status: string; reference?: 'manifest' | 'catalog' | 'none'};

const manifest = (entries: Entry[]) => entries.map(({path, sha256}) =>
  sha256 ? sha256 + '  ' + path : path).join('\n');

function parseEntries(input: string): Entry[] {
  return input.split(/\r?\n/).filter(line => line.trim()).map(line => {
    const match = /^([0-9a-f]{64})  (.+)$/i.exec(line);
    return match ? {path: match[2], sha256: match[1]} : {path: line};
  });
}

export function AttachmentVerification({root, servers, disabled}: {
  root: string; servers: Server[]; disabled: boolean;
}) {
  useLocale();
  const [selected, select] = useState('');
  const server = servers.find(item => item.enabled && item.storage_id === selected) || servers.find(item => item.enabled);
  return <SettingGroup id="attachment-verification" title={t('av.title')} description={t('av.backup')}>
    {!server && <StatusNotice kind="info">{t(servers.length ? 'av.noEnabledServer' : 'av.noServer')}</StatusNotice>}
    {servers.filter(item => !item.enabled).map(item => <p className="setting-detail" key={item.storage_id}>
      {item.name || t('as.unnamed')} · {t('as.disabled')} · {t('av.locations', {
        originals: item.upload_directory || '/', metadata: item.metadata_directory || 'Incoming/LeafLoomCatalog/v1',
      })}
    </p>)}
    {server && <VerificationForm key={root + ':' + server.storage_id} root={root} server={server} servers={servers}
      onSelect={select} disabled={disabled}/>}
  </SettingGroup>;
}

function VerificationForm({root, server, servers, onSelect, disabled}: {
  root: string; server: Server; servers: Server[]; onSelect: (id: string) => void; disabled: boolean;
}) {
  const [input, setInput] = useState('');
  const [edited, setEdited] = useState(false);
  const [inventory, setInventory] = useState<Inventory>();
  const [receipts, setReceipts] = useState<Receipt[]>([]);
  const [action, setAction] = useState<'load' | 'verify' | ''>('');
  const [notice, setNotice] = useState('');
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const storage_id = server.storage_id;
  const entries = parseEntries(input);
  const invalid = entries.length > 100 || entries.some(item => item.path.length > 4096);
  const busy = action !== '';
  const preserveInput = edited && !!input.trim();
  const readable = receipts.filter(item => item.sha256);
  const manifestMatches = receipts.filter(item => item.status === 'matched' && item.reference === 'manifest').length;
  const indexMatches = receipts.filter(item => item.status === 'matched' && item.reference === 'catalog').length;
  const noReference = receipts.filter(item => item.status === 'unverified').length;
  const needsAttention = receipts.length - manifestMatches - indexMatches - noReference;
  const remoteNeeded = inventory?.items.filter(item => item.local === 'remote_needed') || [];
  const indexWarnings = inventory?.items.filter(item => item.state === 'missing' || item.local === 'unknown') || [];

  async function run(task: 'load' | 'verify', after = '') {
    if (active.current || disabled) return;
    const controller = new AbortController();
    const {signal} = controller;
    active.current = controller;
    setAction(task);
    setNotice('');
    if (task === 'verify') setReceipts([]);
    try {
      if (task === 'load') {
        const page = await api<Inventory>('attachments/storage/inventory?' +
          new URLSearchParams({root, storage_id, after}), undefined, 'GET', {signal, force: true});
        if (!signal.aborted) {
          setInventory(page);
          // A manually supplied manifest is independent evidence. Browsing and
          // pagination must not silently replace it with weaker index paths.
          if (!preserveInput) {
            setInput(page.items.map(item => item.path).join('\n'));
            setEdited(false);
            setReceipts([]);
          }
        }
        return;
      }
      for (const item of entries) {
        if (signal.aborted) break;
        let receipt: Receipt;
        try {
          receipt = await api<Receipt>('attachments/storage/verify', {root, storage_id, ...item}, 'POST', {signal});
        } catch (error) {
          if (signal.aborted) break;
          const status = (error as {status?: number}).status === 400 ? 'invalid' : 'unavailable';
          receipt = {path: item.path, status};
        }
        if (!signal.aborted) setReceipts(current => [...current, receipt]);
        // Do not issue a whole queue of retries against an unreachable server.
        if (['auth_required', 'unavailable', 'cancelled'].includes(receipt.status)) break;
      }
    } catch {
      if (!signal.aborted) setNotice('av.loadFailed');
    } finally {
      if (active.current === controller) {
        active.current = null;
        setAction('');
      }
    }
  }

  return <div className="attachment-verification">
    <div className="attachment-storage-actions">
      <select aria-label={t('av.server')} value={storage_id} disabled={disabled || busy}
        onChange={event => onSelect(event.target.value)}>
        {servers.filter(item => item.enabled).map(item => <option key={item.storage_id} value={item.storage_id}>
          {item.name || t('as.unnamed')}
        </option>)}
      </select>
      <button type="button" disabled={disabled || busy} onClick={() => void run('load')}>{t(preserveInput ? 'av.browse' : 'av.load')}</button>
      {inventory?.next && <button type="button" disabled={disabled || busy}
        onClick={() => void run('load', inventory.next)}>{t(preserveInput ? 'av.browseNext' : 'av.next')}</button>}
    </div>
    <p className="setting-detail">{t('av.locations', {
      originals: server.upload_directory || '/', metadata: server.metadata_directory || 'Incoming/LeafLoomCatalog/v1',
    })}</p>
    {inventory && <section className="av-health" aria-label={t('av.recoveryInventory')}>
      <strong>{t('av.recoveryInventory')}</strong>
      <p>{t('av.counts', {ready: inventory.ready, missing: inventory.missing, pending: inventory.pending})}</p>
      <p>{t('av.recoveryScope', {count: inventory.items.length, remote: remoteNeeded.length})}</p>
      {!!remoteNeeded.length && <details><summary>{t('av.remotePaths')}</summary>
        <ul className="av-receipts">{remoteNeeded.map(item => <li key={item.asset_id}>{item.path}</li>)}</ul>
      </details>}
      {!!indexWarnings.length && <details><summary>{t('av.indexWarnings')}</summary>
        <ul className="av-receipts">{indexWarnings.map(item => <li key={item.asset_id}>
          {item.path} · {t(item.state === 'missing' ? 'av.indexMissing' : 'av.localUnknown')}
        </li>)}</ul>
      </details>}
    </section>}
    <label htmlFor="attachment-verification-input">{t('av.input')}</label>
    <textarea id="attachment-verification-input" rows={4} value={input} spellCheck={false} disabled={disabled || busy}
      placeholder="_attachments/example.png"
      onChange={event => {setInput(event.target.value); setEdited(true); setReceipts([]); setNotice('');}}/>
    {preserveInput && <p className="setting-detail">{t('av.inputPreserved')}</p>}
    <p className="setting-detail">{t('av.read')}</p>
    {invalid && <StatusNotice kind="error">{t('av.limit')}</StatusNotice>}
    <div className="attachment-storage-actions">
      <button type="button" className="primary" disabled={disabled || busy || invalid || !entries.length}
        onClick={() => void run('verify')}>{t('av.start')}</button>
      {busy && <button type="button" onClick={() => {
        active.current?.abort();
        setNotice('av.status.cancelled');
      }}>{t('av.stop')}</button>}
      {(action === 'verify' || !!receipts.length) &&
        <span role="status">{t('av.progress', {count: receipts.length, total: entries.length})}</span>}
    </div>
    {notice && <StatusNotice kind={notice === 'av.loadFailed' ? 'error' : 'info'}>{t(notice)}</StatusNotice>}
    {!!receipts.length && <section className="av-health" aria-label={t('av.runSummary')}>
      <strong>{t('av.runSummary')}</strong>
      <dl>
        {[['av.manifestMatches', manifestMatches], ['av.indexMatches', indexMatches],
          ['av.noReference', noReference], ['av.needsAttention', needsAttention],
          ['av.notChecked', Math.max(0, entries.length - receipts.length)]].map(([label, count]) =>
          <div key={label}><dt>{t(String(label))}</dt><dd>{count}</dd></div>)}
      </dl>
      <p className="setting-detail">{t('av.runLimit')}</p>
    </section>}
    {!!receipts.length && <ul className="av-receipts">
      {receipts.map((item, index) => <li key={index} data-result={item.status}>
        <strong>{t('av.status.' + item.status)}</strong>
        {item.status === 'matched' && ' · ' + t(item.reference === 'manifest' ? 'av.manifest' : 'av.catalog')}
        <div>{item.path}</div>{item.asset_id && <code>ID: {item.asset_id}</code>}
      </li>)}
    </ul>}
    {!!readable.length && <label>{t('av.output')}
      <textarea rows={Math.min(5, readable.length + 1)} readOnly spellCheck={false} value={manifest(readable)}
        onFocus={event => event.target.select()}/>
    </label>}
  </div>;
}
