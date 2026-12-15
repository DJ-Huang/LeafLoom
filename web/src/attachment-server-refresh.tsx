import {useEffect, useRef, useState} from 'react';
import {AlertCircle, CheckCircle2, Clock3, CloudUpload, Loader2, RefreshCw} from 'lucide-react';
import {api} from './api';
import {t, useLocale} from './i18n';
import {Modal} from './ui';
import {OriginalMeter, OriginalPanel, originalCaption, useOriginalProgress} from './attachment-progress';

type Failure = {state?: string; code?: string; reason?: string; operation?: string; checked_at?: number};
type Connection = Failure & {
 phase?: string; scan_paused?: boolean; membership_mode?: string; scan_state?: string;
 scan_error?: Failure; scan_scanned?: number; scanned?: number; directories?: number;
 pending_directories?: number; last_success_at?: number; next_retry_at?: number; retry_paused?: boolean;
 scan_finished_at?: number; scan_mode?: string; cached_directories?: number; current_directory?: string; server_directories?: number;
};
type Metadata = Failure & {
 storage_id?: string; phase?: string; retrying?: boolean; done?: number; total?: number;
 shards_done?: number; shards_total?: number; last_synced_at?: number; next_retry_at?: number;
 pending?: number; outbox?: Record<string, number>;
};
type Storage = {storage_id: string; name: string; enabled: boolean; membership_mode?: string; connection?: Connection};
type SyncState = 'working' | 'waiting' | 'ready' | 'retry' | 'failed' | 'paused';
type RequestFailure = Failure & {lastSuccess?: number};

const discovery = (item: Storage) => (item.membership_mode || item.connection?.membership_mode || 'discover') === 'discover';
const paused = (item: Storage) => discovery(item) && !!item.connection?.scan_paused;
const needsCredentials = (connection?: Connection) => connection?.retry_paused || connection?.state === 'unconfigured' ||
 connection?.state === 'auth_required';
const catalogOperation = (connection?: Connection) => connection?.phase === 'import' || connection?.phase === 'catalog';

function attachmentState(item: Storage): SyncState {
 const c = item.connection;
 if ((c?.scan_state === 'scanning' || c?.state === 'scanning') && (!paused(item) || catalogOperation(c))) return 'working';
 if (paused(item) && !(c?.phase === 'import' && c.scan_state === 'failed')) return 'paused';
 if (needsCredentials(c)) return 'failed';
 if (c?.state === 'unreachable' && c.next_retry_at) return 'retry';
 if (c?.scan_state === 'failed' || c?.scan_state === 'cancelled' ||
     ['unreachable', 'invalid_service', 'cancelled'].includes(c?.state || '')) return 'failed';
 return c?.last_success_at ? 'ready' : 'waiting';
}

function metadataState(value: Metadata): SyncState {
 if (value.state === 'syncing') return 'working';
 if (value.next_retry_at && (value.state === 'unreachable' || value.code === 'asset_library_sync_limit')) return 'retry';
 if (value.outbox?.authorization_required || (value.state && !['ready', 'queued', 'uninitialized', 'local_only'].includes(value.state))) return 'failed';
 if (value.state === 'queued' || value.pending) return 'waiting';
 return value.last_synced_at ? 'ready' : 'waiting';
}

function metadataMessage(value: Metadata, state: SyncState) {
 if (state === 'ready') return 'sc.synced';
 if (state !== 'working') return value.pending || value.state === 'queued' ? 'aw.syncQueued' : 'sc.waitingMetadata';
 if (value.state !== 'syncing') return 'aw.syncing';
 if (value.phase === 'connecting' && value.retrying) return 'aw.reconnecting';
 if (['pulling', 'projecting', 'publishing'].includes(value.phase || '')) return 'sc.metadata.' + value.phase;
 return 'aw.syncing';
}

function failureMessage(issue: Failure, metadata: boolean) {
 if (issue.state === 'unreachable') return 'sc.error.connection';
 if (issue.state === 'auth_required' || issue.state === 'unconfigured') return 'sc.error.credentials';
 if (issue.state === 'authorization_required' || issue.state === 'conflict') return 'sc.error.authorization';
 switch (issue.code) {
  case 'directory_count_limit': return metadata ? 'sc.error.metadataLimit' : 'sc.error.directoryLimit';
  case 'asset_library_history_missing': return 'sc.error.metadataHistory';
  case 'asset_library_sync_limit': return 'sc.error.metadataBatch';
  case 'invalid_asset_library_event':
  case 'invalid_asset_library_event_path':
  case 'immutable_asset_library_event_changed':
  case 'asset_library_event_checksum_mismatch': return 'sc.error.metadataInvalid';
  default: return metadata ? 'sc.error.metadata' : 'sc.error.attachments';
 }
}

function SyncIssue({issue, metadata = false, retryAt, stamp}: {
 issue: Failure; metadata?: boolean; retryAt?: number; stamp: (time?: number) => string;
}) {
 const reason = issue.reason && t(issue.reason);
 return <>
  <p className={retryAt ? 'subtle' : 'error'}>{t(failureMessage(issue, metadata))}</p>
  {!!retryAt && retryAt > Date.now() / 1000 && <small>{t('aw.nextRetry')} · {stamp(retryAt)}</small>}
  {(issue.code || issue.reason) && <details className="aw-sync-details">
   <summary>{t('诊断详情')}</summary>
   {reason && reason !== issue.reason && <p>{reason}</p>}
   <code>{[issue.code, issue.operation].filter(Boolean).join(' · ')}</code>
   {issue.checked_at && <small>{t('aw.lastFailure')} · {stamp(issue.checked_at)}</small>}
  </details>}
 </>;
}

export function AttachmentServerRefresh({root, active, onStorage}: {root:string; active:boolean; onStorage:()=>void}) {
 const locale = useLocale();
 const [open, setOpen] = useState(false);
 const [storages, setStorages] = useState<Storage[]>();
 const [metadata, setMetadata] = useState<Metadata>();
 const originals = useOriginalProgress(root, active, open);
 const label = originalCaption(originals, locale);
 const [pollFailed, setPollFailed] = useState(false);
 const [failures, setFailures] = useState<Record<string, RequestFailure>>({});
 const [starting, setStarting] = useState<string[]>([]);
 const [advancedBusy, setAdvancedBusy] = useState('');
 const [refresh, setRefresh] = useState(0);
 const scope = useRef<AbortController>(null);
 const enabled = storages?.filter(item => item.enabled) ?? [];
 const requestFailure = (key: string, lastSuccess?: number) => {
  const issue = failures[key];
  return issue && (lastSuccess ?? 0) <= (issue.lastSuccess ?? 0) ? issue : undefined;
 };
 const scans = enabled.map(item => {
  const issue = requestFailure(item.storage_id, item.connection?.last_success_at);
  const state = starting.includes(item.storage_id) || advancedBusy === item.storage_id ? 'working' : attachmentState(item);
  return {item, issue, state: state !== 'working' && issue ? 'failed' as const : state};
 });
 const metadataTask = metadata?.storage_id ? metadata : undefined;
 const metadataIssue = requestFailure('metadata', metadataTask?.last_synced_at);
 const metadataView = metadataTask && (starting.includes('metadata') || metadataTask.state === 'syncing' ? 'working' :
  metadataIssue ? 'failed' : metadataState(metadataTask));
 const states = [...scans.map(scan => scan.state), metadataView];
 const working = states.includes('working');
 const failed = pollFailed || states.includes('failed');
 const retrying = states.includes('retry');
 const fastPoll = open || working || retrying || metadataTask?.state === 'queued' || !!metadataTask?.pending;

 useEffect(() => {
  const controller = new AbortController();
  scope.current = controller;
  return () => controller.abort();
 }, [root]);

 useEffect(() => {
  if (!active) return;
  const controller = new AbortController();
  let polling = false;
  const poll = async () => {
   if (polling || document.hidden) return;
   polling = true;
   try {
    const query = '?' + new URLSearchParams({root});
    const options = {signal: controller.signal, force: true};
    const [servers, library] = await Promise.allSettled([
     api<{storages: Storage[]}>('attachments/storage' + query, undefined, 'GET', options),
     api<Metadata>('asset-library/status' + query, undefined, 'GET', options),
    ]);
    if (controller.signal.aborted) return;
    if (servers.status === 'fulfilled') setStorages(servers.value.storages);
    if (library.status === 'fulfilled') setMetadata(library.value);
    setPollFailed(servers.status === 'rejected' || library.status === 'rejected');
   } finally {polling = false;}
  };
  void poll();
  const timer = window.setInterval(() => void poll(), fastPoll ? 2000 : 15000);
  document.addEventListener('visibilitychange', poll);
  return () => {controller.abort(); window.clearInterval(timer); document.removeEventListener('visibilitychange', poll);};
 }, [root, active, fastPoll, refresh, open]);

 const targets = enabled.filter(item => !paused(item) && !needsCredentials(item.connection) && attachmentState(item) !== 'working');
 const metadataSource = enabled.find(item => item.storage_id === metadataTask?.storage_id);
 const canSyncMetadata = !!metadataTask && !needsCredentials(metadataSource?.connection) && metadataTask.state !== 'syncing';
 const stamp = (value?: number) => value ? new Date(value * 1000).toLocaleString(locale) : t('aw.notSynced');
 const number = (value: number) => value.toLocaleString(locale);

 async function send(key: string, path: string, body: object, signal: AbortSignal, lastSuccess?: number) {
  try {
   await api(path, {root, ...body}, 'POST', {signal});
  } catch (error) {
   if (!signal.aborted) {
    const status = (error as {status?: number})?.status;
    setFailures(current => ({...current, [key]: {lastSuccess, code: status ? 'HTTP ' + status : 'request_failed'}}));
   }
  }
 }

 function syncNow() {
  const signal = scope.current?.signal;
  if (!signal || starting.length || advancedBusy || (!targets.length && !canSyncMetadata)) return;
  setFailures({});
  setStarting([...targets.map(item => item.storage_id), ...(canSyncMetadata ? ['metadata'] : [])]);
  const finished = (key: string) => {
   if (signal.aborted) return;
   setStarting(current => current.filter(value => value !== key));
   setRefresh(value => value + 1);
  };
  for (const item of targets) {
   void send(item.storage_id, 'attachments/storage/scan', {storage_id: item.storage_id}, signal, item.connection?.last_success_at)
    .then(() => finished(item.storage_id));
  }
  if (canSyncMetadata) {
   void send('metadata', 'asset-library/actions', {action: 'sync', storage_id: metadataTask.storage_id}, signal, metadataTask.last_synced_at)
    .then(() => finished('metadata'));
  }
 }

 async function storageAction(item: Storage, path: string, fields: object = {}) {
  const signal = scope.current?.signal;
  if (!signal || advancedBusy) return;
  setFailures(current => {
   const next = {...current};
   delete next[item.storage_id];
   return next;
  });
  setAdvancedBusy(item.storage_id);
  try {
   await send(item.storage_id, path, {storage_id: item.storage_id, ...fields}, signal, item.connection?.last_success_at);
  } finally {
   if (!signal.aborted) {
    setAdvancedBusy('');
    setRefresh(value => value + 1);
   }
  }
 }

 const title = t(working ? 'aw.syncing' : failed ? (states.includes('ready') ? 'sc.partialFailure' : 'sc.failed') :
  retrying ? 'sc.retryScheduled' : !storages ? 'sc.loadingStatus' : !enabled.length && !metadataTask ? 'as.local' :
  states.includes('waiting') ? 'sc.waiting' : states.includes('paused') ? 'sc.paused' :
  !enabled.length ? 'sc.metadataReady' : metadataTask ? 'sc.catalogReady' : 'sc.attachmentListUpdated');

 const catalogLabel = enabled.length || metadataTask ?
  (working || failed || retrying || states.includes('waiting') ? t('op.catalog', {state:title}) : title) : title;
 const originalsBusy = !!originals?.enabled && !!originals.progress?.phase;
 return <>
  <button className="aw-sync-button" onClick={() => setOpen(true)} aria-label={t('aw.syncDetails')}
    aria-describedby="aw-original-label aw-catalog-label" aria-haspopup="dialog" aria-expanded={open} title={label+' · '+catalogLabel}>
   {originalsBusy ? <CloudUpload size={15}/> :
    originals?.enabled && (originals.issue || originals.counts.conflict || originals.counts.retry) ?
     <AlertCircle size={15}/> : working ? <Loader2 size={15} className="aw-spin"/> : failed ? <AlertCircle size={15}/> :
    states.includes('ready') && !retrying && !states.includes('waiting') ? <CheckCircle2 size={15}/> : <Clock3 size={15}/>}
   <span className="op-label" id="aw-original-label">{label}</span>
   <span className="op-catalog" id="aw-catalog-label">{catalogLabel}</span>
   <OriginalMeter queue={originals}/>
  </button>
  {open && <Modal title={t('aw.syncDetails')} onClose={() => setOpen(false)} className="aw-sync-dialog"><div className="pad">
   <OriginalPanel root={root} queue={originals} settings={()=>{setOpen(false);onStorage();}}/>
   <div className="aw-sync-overview">
    <div><strong>{t('op.library')}</strong><span>{title}</span></div>
    {(enabled.length > 0 || metadataTask) && <button className="primary" disabled={!!starting.length || !!advancedBusy || (!targets.length && !canSyncMetadata)}
     onClick={syncNow}><RefreshCw size={14}/>{t('aw.syncNow')}</button>}
   </div>
   {pollFailed && <p role="alert" className="error">{t('sc.error.status')}</p>}
   {scans.map(({item, issue, state}) => {
    const c = item.connection;
    const name = item.name || t('as.unnamed');
    const heading = t('sc.attachmentList');
    const sourceIssue = needsCredentials(c) || c?.state === 'unreachable' ? c :
     c?.scan_error ? {...c.scan_error, checked_at: c.scan_finished_at} : c;
    const phase = starting.includes(item.storage_id) || advancedBusy === item.storage_id ? undefined : c?.phase;
    const status = t(state === 'working' ? (phase ? 'sc.phase.' + phase : 'aw.syncing') :
     state === 'paused' ? 'sc.paused' : state === 'ready' ? 'sc.attachmentListUpdated' : 'sc.waitingAttachments');
    return <section key={item.storage_id} aria-label={heading + ' · ' + name}>
     <strong>{heading} · {name}</strong>
     {state === 'failed' || state === 'retry' ?
      <SyncIssue issue={issue || sourceIssue || {}} retryAt={state === 'retry' ? c?.next_retry_at : undefined} stamp={stamp}/> :
      <p role="status">{status}</p>}
     {state === 'working' && phase && <small>{t('as.scanProgress', {
      files: number(c?.scan_scanned ?? c?.scanned ?? 0), directories: number(c?.directories ?? 0),
      pending: number(c?.pending_directories ?? 0),
     })}</small>}
     <small>{t('aw.lastSynced')} · {stamp(c?.last_success_at)}</small>
    </section>;
   })}
   {metadataTask && metadataView && <section aria-label={t('sc.productMetadata')}>
    <strong>{t('sc.productMetadata')}</strong>
    {metadataView === 'failed' || metadataView === 'retry' ? <SyncIssue metadata stamp={stamp}
     issue={metadataIssue || (metadataTask.outbox?.authorization_required && ['ready', 'queued'].includes(metadataTask.state || '') ?
      {state: 'authorization_required', code: 'owner_or_credentials_changed'} : metadataTask)}
     retryAt={metadataView === 'retry' ? metadataTask.next_retry_at : undefined}/> :
     <p role="status">{t(metadataMessage(metadataTask, metadataView))}</p>}
    {metadataView === 'working' && metadataTask.state === 'syncing' && metadataTask.phase === 'pulling' && !!metadataTask.shards_total &&
     <small>{t('sc.metadataShards', {done: number(metadataTask.shards_done ?? 0), total: number(metadataTask.shards_total)})}</small>}
    {metadataView === 'working' && metadataTask.state === 'syncing' && metadataTask.phase === 'publishing' && !!metadataTask.total &&
     <small>{t('sc.metadataProgress', {done: number(metadataTask.done ?? 0), total: number(metadataTask.total)})}</small>}
    <small>{t('aw.lastSynced')} · {stamp(metadataTask.last_synced_at)}</small>
   </section>}
   {enabled.some(discovery) && <details className="aw-sync-advanced">
    <summary>{t('sc.advancedOperations')}</summary>
    {scans.filter(({item}) => discovery(item)).map(({item, state}) => {
     const c = item.connection;
     const submitting = !!advancedBusy || starting.includes(item.storage_id);
     return <div className="aw-sync-source-actions" key={item.storage_id}>
      <strong>{item.name || t('as.unnamed')}</strong>
      {c?.scan_mode && ['full', 'incremental', 'resume'].includes(c.scan_mode) &&
       <small>{t('aw.scanMode.' + c.scan_mode)} · {t('aw.scanReused', {count: number(c.cached_directories ?? 0)})}</small>}
      {c?.server_directories !== undefined && <small>{t('sc.networkDirectories', {count: number(c.server_directories)})}</small>}
      {state === 'working' && c?.current_directory !== undefined && <small>{t('sc.currentDirectory')} · {c.current_directory || '/'}</small>}
      <div className="aw-actions">
       <button disabled={submitting || state === 'working' || paused(item) || needsCredentials(c)}
        onClick={() => void storageAction(item, 'attachments/storage/scan', {force_full: true})} title={t('aw.fullCheckHelp')}>{t('aw.fullCheck')}</button>
       <button disabled={submitting || state === 'working' || needsCredentials(c)}
        onClick={() => void storageAction(item, 'attachments/storage/catalog-import')} title={t('sc.importCatalogHelp')}>{t('sc.importCatalog')}</button>
       <button disabled={submitting || (state === 'working' && catalogOperation(c))}
        onClick={() => void storageAction(item, 'attachments/storage/scan-pause', {paused: !paused(item)})}>{t(paused(item) ? 'sc.resume' : 'sc.pause')}</button>
      </div>
     </div>;
    })}
   </details>}
  </div></Modal>}
 </>;
}
