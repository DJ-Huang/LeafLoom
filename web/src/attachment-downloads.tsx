import {useCallback, useEffect, useRef, useState, type ReactNode} from 'react';
import {
  AlertCircle, Check, CheckCircle2, CircleDashed, CloudUpload, Copy, Download, FileArchive, FileDown,
  FolderCheck, Layers3, Package, RefreshCw, RotateCcw, Settings, Trash2,
} from 'lucide-react';
import {api} from './api';
import {WorkspaceHeading} from './workspace-heading';
import {AssetWorkflowSettings} from './asset-workflow-settings';
import {t, useLocale} from './i18n';
import './attachment-downloads.css';

type Staged = {
  job_id: string; name: string; state: string; downloaded: number; size: number;
  created_at: number; expires_at?: number; handle?: string; error?: string;
};
type Archive = {id: string; state: string; done: number; total: number; created_at: number; error?: string};
type Delivery = {
  job_id: string; name: string; state: string; size: number; copied: number;
  local_path?: string; error?: string; error_code?: string; device: {name: string};
};
type Listing = {
  staged: Staged[]; archives: Archive[]; deliveries?: Delivery[];
  asset_index?: {state: string; completed: number; total: number};
};
type DownloadSettings = {max_bytes: number; revision: string; usage?: {used_bytes: number; ready_jobs: number}};
type Mutation = (path: string, method: 'DELETE'|'POST') => void;

const GiB = 1024 ** 3;
function size(bytes: number) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let unit = 0;
  while (bytes >= 1024 && unit < 4) {bytes /= 1024; unit++;}
  return new Intl.NumberFormat(document.documentElement.lang, {maximumFractionDigits: 1}).format(bytes) + ' ' + units[unit];
}
const amounts = (done: number, total: number) => done === total ? size(total) : size(done) + ' / ' + size(total);
const activeStates = ['queued', 'running', 'downloading', 'verifying', 'copying', 'building'];
const retryStates = ['failed', 'paused', 'waiting_for_connection', 'waiting_for_auth', 'waiting_for_authorization', 'conflict'];
const states = new Set([...activeStates, ...retryStates, 'ready', 'cancelled', 'expired', 'released',
  'evicted', 'completed', 'interrupted', 'unavailable', 'not_built']);
const issues: Record<string,string> = {
  credentials_required: 'auth', authentication_required: 'auth', unexpected_login_page: 'auth',
  connection_unavailable: 'offline', service_temporarily_unavailable: 'offline',
  remote_not_found: 'missing', insufficient_disk_space: 'disk', checksum_mismatch: 'checksum',
  remote_version_changed: 'changed', asset_changed: 'changed', write_conflict: 'changed',
  invalid_content_length: 'incomplete', invalid_range_response: 'incomplete', redirect_refused: 'redirect',
  authorization_revoked: 'access', authorization_changed: 'access', delivery_failed: 'delivery',
  interrupted: 'interrupted', download_failed: 'download',
};

function Status({state, prefix}: {state: string; prefix: string}) {
  const tone = ['ready', 'completed'].includes(state) ? 'success' :
    state === 'failed' ? 'danger' : activeStates.includes(state) ? 'active' :
    retryStates.includes(state) || ['unavailable', 'interrupted', 'expired'].includes(state) ? 'warning' : 'quiet';
  const Icon = tone === 'success' ? CheckCircle2 : tone === 'danger' || tone === 'warning' ? AlertCircle : CircleDashed;
  const key = prefix === 'dl.state.' && state === 'ready' ? 'dl.verified' :
    prefix === 'dl.state.' && state === 'completed' ? 'dl.packed' : prefix + state;
  return <span className={'dl-status tone-' + tone}>
    <Icon size={14} aria-hidden/>{states.has(state) && t(key) !== key ? t(key) : t('al.unknown')}
  </span>;
}

function Problem({error, code, state}: {error?: string; code?: string; state?: string}) {
  // Older services send this English sentence as well as a localized state.
  if (state === 'unavailable' || !error && !code) return null;
  const key = code || error || '';
  if (Object.hasOwn(issues, key)) return <p className="dl-problem">{t('dl.issue.' + issues[key])}</p>;
  if (error && t(error) !== error) return <p className="dl-problem">{t(error)}</p>;
  return <details className="dl-details"><summary>{t('诊断详情')}</summary><pre>{error || code}</pre></details>;
}

function SavedPath({path}: {path: string}) {
  const [status, setStatus] = useState('');
  const copy = async () => {
    try {await navigator.clipboard.writeText(path); setStatus('dl.copied');}
    catch {setStatus('dl.selectPath');}
  };
  return <div className="dl-path">
    <code dir="auto">{path}</code>
    <button type="button" className="dl-copy" onClick={() => void copy()} aria-label={t('dl.copyPath')} title={t('dl.copyPath')}>
      {status === 'dl.copied' ? <Check size={14}/> : <Copy size={14}/>}
    </button>
    {status && <span role="status">{t(status)}</span>}
  </div>;
}

type RowProps = {
  kind: 'delivery'|'archive'|'staged'; title: string; state: string; amount: string;
  device?: string; progress?: [number, number]; path?: string; error?: string; code?: string; actions?: ReactNode;
};
function TransferRow({kind, title, state, amount, device, progress, path, error, code, actions}: RowProps) {
  const Icon = kind === 'delivery' ? Package : kind === 'archive' ? FileArchive : FileDown;
  return <article className="dl-row" data-state={state} aria-label={title}>
    <span className={'dl-file-icon ' + kind} aria-hidden><Icon size={19}/></span>
    <div className="dl-file">
      <h3 dir="auto">{title}</h3>
      <div className="dl-meta"><span>{amount}</span>{device && <span>{device}</span>}</div>
      {progress && activeStates.includes(state) && <progress
        aria-label={title + ': ' + t('dl.progress')}
        value={progress[1] > 0 ? progress[0] : undefined} max={progress[1] || 1}/>}
      {path && <SavedPath path={path} key={path}/>}
      <Problem state={state} error={error} code={code}/>
    </div>
    <Status state={state} prefix={kind === 'delivery' ? 'asset.deliveryState.' : 'dl.state.'}/>
    {actions && <div className="dl-actions">{actions}</div>}
  </article>;
}

function Transfers({data, root, busy, mutate}: {data: Listing; root: string; busy: boolean; mutate: Mutation}) {
  const query = '?' + new URLSearchParams({root});
  const rows = [
    ...data.staged.map(job => ({kind:'staged' as const, job})),
    ...data.archives.map(job => ({kind:'archive' as const, job})),
  ].sort((a,b) => b.job.created_at - a.job.created_at);
  const index = data.asset_index;
  const clear = (resource: string) => <button disabled={busy} className="dl-clear"
    onClick={() => mutate(resource + query, 'DELETE')}><Trash2 size={14}/>{t('dl.clear')}</button>;
  const save = (href: string) => <a className="button primary" href={href + query} download>
    <Download size={15}/>{t('dl.save')}</a>;
  return <>
    {index && <aside className="dl-index" aria-label={t('asset.index')}>
      <Layers3 size={18} aria-hidden/><strong>{t('asset.index')}</strong>
      {index.total > 0 && <span className="dl-count">{index.completed} / {index.total}</span>}
      <Status state={index.state} prefix="asset.index."/>
      {index.state === 'building' && <progress aria-label={t('asset.index')}
        value={index.total ? index.completed : undefined} max={index.total || 1}/>}
    </aside>}
    <section className="dl-section" aria-labelledby="dl-transfers">
      <div className="dl-section-title"><h2 id="dl-transfers">{t('dl.transfers')}</h2><span>{rows.length}</span></div>
      {!rows.length ? <div className="dl-empty">
        <FileDown size={30} aria-hidden/><h3>{t('dl.empty')}</h3><p>{t('dl.emptyHelp')}</p>
        <a href="?view=attachments">{t('dl.browse')}</a>
      </div> : <div className="dl-list">
        {rows.map(row => {
          if (row.kind === 'staged') {
            const job = row.job;
            const state = job.state === 'ready' && job.expires_at && job.expires_at <= Date.now()/1000 ? 'expired' : job.state;
            const resource = 'asset-downloads/' + encodeURIComponent(job.job_id);
            return <TransferRow key={'staged:' + job.job_id} kind="staged" title={job.name}
              state={state} amount={amounts(job.downloaded, job.size)} progress={[job.downloaded, job.size]}
              error={job.error} actions={!['released','evicted'].includes(state) && <>
                {state === 'ready' && job.handle && save('/api/asset-downloads/file/' + encodeURIComponent(job.handle))}
                {retryStates.includes(state) && <button disabled={busy} onClick={() => mutate(resource + '/retry', 'POST')}>
                  <RotateCcw size={14}/>{t('重试')}</button>}
                {clear(resource)}
              </>}/>;
          }
          const job = row.job;
          const resource = 'attachments/downloads/' + encodeURIComponent(job.id);
          return <TransferRow key={'archive:' + job.id} kind="archive" title={t('dl.archive')} state={job.state}
            amount={t('dl.files', {done:job.done, total:job.total})} progress={[job.done, job.total]} error={job.error}
            actions={job.state !== 'released' && <>
              {job.state === 'completed' && save('/api/' + resource + '/file')}
              {job.state === 'running' ? <button disabled={busy}
                onClick={() => mutate(resource + '/cancel','POST')}>{t('取消')}</button> : clear(resource)}
            </>}/>;
        })}
      </div>}
      {data.staged.some(job => job.state === 'ready' && (!job.expires_at || job.expires_at > Date.now()/1000)) &&
        <p className="dl-help">{t('dl.readyHelp')}</p>}
    </section>
    {!!data.deliveries?.length && <section className="dl-section" aria-labelledby="dl-deliveries">
      <div className="dl-section-title"><h2 id="dl-deliveries">{t('asset.deliveries')}</h2>
        <span>{data.deliveries.length}</span></div>
      <div className="dl-list">
        {data.deliveries.map(job => <TransferRow key={job.job_id} kind="delivery"
          title={job.name} state={job.state} amount={amounts(job.copied, job.size)}
          progress={[job.copied,job.size]} device={job.device.name} path={job.local_path}
          code={job.error_code} error={job.error}/>)}
      </div>
    </section>}
  </>;
}

function StagingSettings({root}: {root: string}) {
  const [settings, setSettings] = useState<DownloadSettings>();
  const [limit, setLimit] = useState('');
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const scope = useRef(new AbortController());
  useEffect(() => {
    const controller = new AbortController();
    scope.current = controller;
    setError('');
    void api<DownloadSettings>('attachment-downloads/settings?' + new URLSearchParams({root}),
      undefined, 'GET', {signal: controller.signal, force:true}).then(result => {
      if (!controller.signal.aborted) {setSettings(result); setLimit(String(result.max_bytes/GiB));}
    }).catch(reason => {if (!controller.signal.aborted) setError(reason.message);});
    return () => controller.abort();
  }, [root, revision]);
  const save = async () => {
    if (!settings) return;
    const signal = scope.current.signal;
    setBusy(true); setSaved(false); setError('');
    try {
      const result = await api<DownloadSettings>('attachment-downloads/settings',
        {root, max_bytes:Number(limit)*GiB, revision:settings.revision}, 'PUT', {signal});
      if (!signal.aborted) {setSettings(result); setSaved(true);}
    } catch (reason) {
      if (!signal.aborted) setError((reason as Error).message);
    } finally {if (!signal.aborted) setBusy(false);}
  };
  return <section id="dl-settings" className="dl-settings" aria-labelledby="dl-settings-title">
    <h2 id="dl-settings-title">{t('dl.settings')}</h2>
    {error && <div role="alert" className="dl-alert">
      <strong>{t('dl.settingsError')}</strong><Problem error={error}/>
      <button onClick={() => setRevision(v => v+1)}>{t('重试')}</button>
    </div>}
    <div className="dl-limit">
      <label>{t('dl.limit')}<input type="number" min="1" max="1048576" step="1" value={limit}
        disabled={!settings || busy} onChange={event => {setLimit(event.target.value); setSaved(false);}}/> GiB</label>
      <button disabled={busy || !settings || !Number.isInteger(Number(limit)) || Number(limit)<1 || Number(limit)>1048576}
        onClick={() => void save()}>{t('保存设置')}</button>
      {saved && <span role="status"><FolderCheck size={15}/>{t('as.saved')}</span>}
    </div>
    {settings?.usage && <p>{t('dl.usage', {size:size(settings.usage.used_bytes),count:settings.usage.ready_jobs})}</p>}
    <p>{t('dl.limitHelp')}</p>
    <AssetWorkflowSettings root={root}/>
  </section>;
}

export function AttachmentDownloads({root, active = true, onStorage}: {root: string; active?: boolean; onStorage:()=>void}) {
  // Remount on workspace switches. A response from the previous vault must
  // never populate another vault's listing, handles, saved paths or settings.
  return <DownloadCenter key={root} root={root} active={active} onStorage={onStorage}/>;
}

function DownloadCenter({root, active, onStorage}: {root: string; active: boolean; onStorage:()=>void}) {
  useLocale();
  const [data, setData] = useState<Listing>();
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const scope = useRef(new AbortController());
  const pending = useRef<AbortController|undefined>(undefined);
  const refresh = useCallback(async (replace = false) => {
    if (pending.current && !replace) return;
    pending.current?.abort();
    const request = new AbortController();
    pending.current = request;
    try {
      const result = await api<Listing>('attachment-downloads?' + new URLSearchParams({root}),
        undefined, 'GET', {signal:request.signal, force:true});
      if (!request.signal.aborted) {setData(result); setLoadError('');}
    } catch (reason) {
      if (!request.signal.aborted) setLoadError((reason as Error).message);
    } finally {
      if (pending.current === request) pending.current = undefined;
    }
  }, [root]);
  useEffect(() => {
    const controller = new AbortController();
    scope.current = controller;
    return () => {controller.abort(); pending.current?.abort();};
  }, [root]);
  useEffect(() => {
    if (!active) return;
    const poll = () => {if (!document.hidden) void refresh();};
    poll();
    const timer = window.setInterval(poll, 2000);
    document.addEventListener('visibilitychange', poll);
    return () => {
      window.clearInterval(timer); document.removeEventListener('visibilitychange', poll);
      pending.current?.abort(); pending.current = undefined;
    };
  }, [active, refresh]);
  const mutate: Mutation = async (resource, method) => {
    const signal = scope.current.signal;
    setBusy(true); setActionError('');
    try {
      await api(resource, method === 'POST' ? {root} : undefined, method, {signal});
      if (!signal.aborted) await refresh(true);
    } catch (reason) {
      if (!signal.aborted) setActionError((reason as Error).message);
    } finally {if (!signal.aborted) setBusy(false);}
  };
  const retry = () => {setActionError(''); void refresh(true);};
  return <section className="attachment-downloads" hidden={!active} aria-labelledby="dl-title">
    <div className="dl-canvas">
      <WorkspaceHeading className="dl-heading" titleId="dl-title" title={t('dl.title')} description={t('dl.overview')}>
        <div className="dl-actions">
          <button type="button" className="dl-originals" onClick={onStorage}><CloudUpload size={15}/>{t('dl.originals')}</button>
          <button onClick={retry}><RefreshCw size={15}/>{t('刷新')}</button>
          <button aria-controls="dl-settings" aria-expanded={settingsOpen} onClick={() => setSettingsOpen(v => !v)}>
            <Settings size={15}/>{t('dl.settings')}</button>
        </div>
      </WorkspaceHeading>
      {(loadError || actionError) && <div className="dl-alert" role="alert">
        <AlertCircle size={17}/><strong>{t(actionError ? 'dl.actionError' : data ? 'dl.stale' : 'dl.offline')}</strong>
        <button onClick={retry}>{t(actionError ? '刷新' : '重试')}</button>
        <Problem error={actionError || loadError}/>
      </div>}
      {settingsOpen && <StagingSettings root={root}/>}
      {data ? <Transfers data={data} root={root} busy={busy} mutate={mutate}/> : !loadError &&
        <div className="dl-loading" role="status"><span>{t('dl.loading')}</span>
          {[1,2,3].map(i => <div className="skeleton" aria-hidden key={i}/>)}</div>}
    </div>
  </section>;
}
