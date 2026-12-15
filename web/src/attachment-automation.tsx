import {useEffect, useRef, useState} from 'react';
import {CloudUpload, Pause, RefreshCw} from 'lucide-react';
import {api, invalidate} from './api';
import {t, useLocale} from './i18n';
import {SettingGroup, StatusNotice} from './settings-ui';
import './attachment-automation.css';

type Server = {storage_id: string; name: string; enabled: boolean; password_saved: boolean};
type Review = {token: string; source: string; count: number; bytes: number; paths: string[]; existing: number; managed_folder: string};
type Status = {
  enabled: boolean; revision: string; source: string; folders: string[]; cleanup: boolean; media?: boolean; days: number; batch: number;
  checked?: number; running: boolean; issue: string; counts: Record<string, number>;
  items: Array<{path: string; state: string; reason?: string}>;
};
const endpoint = 'attachments/storage/automation';
const phases = ['pending', 'uploading', 'retry', 'conflict', 'retained', 'releasing', 'released', 'excluded'];
const listFolders = (value: string) => [...new Set(value.split(/\r?\n/).map(line => line.trim()).filter(Boolean))];

export function AttachmentAutomation({root, server, disabled}: {
  root: string; server?: Server; disabled: boolean;
}) {
  const locale = useLocale();
  const [status, setStatus] = useState<Status>();
  const [review, setReview] = useState<Review>();
  const [folders, setFolders] = useState('');
  const [existing, setExisting] = useState(false);
  const [cleanup, setCleanup] = useState(false);
  const [days, setDays] = useState('30');
  const [batch, setBatch] = useState('8');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [reload, setReload] = useState(0);
  const active = useRef<AbortController | null>(null);
  const version = useRef(0);
  const initial = useRef(true);
  useEffect(() => () => active.current?.abort(), []);
  useEffect(() => {
    const controller = new AbortController();
    const {signal} = controller;
    let pending = false;
    async function poll() {
      if (active.current || pending || document.hidden) return;
      const started = version.current;
      pending = true;
      try {
        const result = await api<Status>(endpoint + '?' + new URLSearchParams({root}),
          undefined, 'GET', {signal, force: true});
        if (signal.aborted || started !== version.current) return;
        if (initial.current) {
          setFolders(result.folders.join('\n'));
          setBatch(String(result.batch));
          setDays(String(result.days));
          initial.current = false;
        }
        setStatus(result);
        setError(current => current === 'ao.statusError' ? '' : current);
      } catch {
        if (!signal.aborted && started === version.current) setError('ao.statusError');
      } finally {
        pending = false;
      }
    }
    void poll();
    const timer = window.setInterval(poll, status?.enabled ? 5000 : 30000);
    document.addEventListener('visibilitychange', poll);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', poll);
    };
  }, [root, reload, status?.enabled]);

  const ready = !!server?.enabled && server.password_saved;
  const valid = Number.isInteger(+batch) && +batch >= 1 && +batch <= 32 &&
    (!cleanup || (Number.isInteger(+days) && +days >= 1 && +days <= 3650));
  const locked = !!busy || disabled;
  const count = (value: number) => value.toLocaleString(locale);
  async function run(action: 'preview' | 'enable' | 'stop' | 'check') {
    if (active.current || !status || disabled || (action === 'enable' && (!review || !valid))) return;
    const controller = new AbortController();
    active.current = controller;
    version.current += 1;
    setBusy(action);
    setError('');
    const {signal} = controller;
    try {
      if (action === 'preview') {
        setReview(undefined);
        setExisting(false);
        setCleanup(false);
        const result = await api<Review>(endpoint, {
          root, action, storage_id: server?.storage_id, folders: listFolders(folders),
        }, 'POST', {signal});
        if (!signal.aborted && result.source === server?.storage_id) setReview(result);
      } else {
        const options = action === 'enable' ? {
          token: review?.token, include_existing: existing, cleanup, media: cleanup, days: cleanup ? +days : 30,
          batch: +batch, confirmed: true,
        } : {revision: status.revision};
        const result = await api<Status>(endpoint, {root, action, ...options}, 'POST', {signal});
        if (!signal.aborted) {
          setStatus(result);
          setReview(undefined);
          setExisting(false);
          setCleanup(false);
          invalidate();
          setReload(v => v + 1);
        }
      }
    } catch (reason) {
      if (!signal.aborted) {
        if (action === 'enable') setReview(undefined);
        setError((reason as {status?: number}).status === 409 ? 'ao.reviewAgain' :
          action === 'preview' ? 'ao.previewError' : 'ao.actionError');
      }
    } finally {
      if (!signal.aborted) {
        active.current = null;
        setBusy('');
      }
    }
  }

  return <SettingGroup id="attachment-automation" title={t('ao.title')} description={t('ao.subtitle')}>
    <div className="ao-panel" aria-busy={!!busy}>
      {error && <StatusNotice kind="error">{t(error)} {error === 'ao.statusError' &&
        <button type="button" onClick={() => setReload(v => v + 1)}>{t('ao.reload')}</button>}</StatusNotice>}
      {!status && !error && <StatusNotice kind="busy">{t('attachments.checking')}</StatusNotice>}
      {status && <>
        <div className="ao-bar">
          <strong><CloudUpload size={17} aria-hidden="true"/>{t(status.enabled ? 'ao.on' : 'ao.off')}</strong>
          {status.enabled && <button type="button" disabled={!!busy || disabled} onClick={() => void run('stop')}>
            <Pause size={14} aria-hidden="true"/>{t('ao.stop')}</button>}
        </div>
        <p>{t('ao.to', {server: status.enabled && status.source !== server?.storage_id ?
          t('ao.previous') : server?.name || t('as.local')})}</p>
        {status.enabled ? <>
          <p>{t('ao.settings', {batch: count(status.batch)})} {status.cleanup ?
            t(status.media ? 'ao.daysMedia' : 'ao.days', {days: count(status.days)}) : t('ao.keep')}</p>
          {status.folders.length > 0 && <p>{t('ao.linked')}: {status.folders.join(' · ')}</p>}
          {status.issue && <StatusNotice kind="error">{t('ao.issue.' + status.issue)}</StatusNotice>}
          <div className="ao-bar">
            <span role="status">{status.running ? t('ao.running') : status.checked ?
              t('ao.checked', {time: new Date(status.checked * 1000).toLocaleString(locale)}) : t('ao.next')}</span>
            <button type="button" disabled={locked || status.running} onClick={() => void run('check')}>
              <RefreshCw size={14} aria-hidden="true"/>{t('ao.check')}</button>
          </div>
        </> : !ready ? <p className="setting-detail">{t('ao.chooseServer')}</p> : <>
          <label className="ao-stack">{t('ao.linked')}
            <textarea rows={2} disabled={locked} value={folders} placeholder={t('ao.example')}
              onChange={event => { setFolders(event.target.value); setReview(undefined); }}/>
          </label>
          <p className="setting-detail">{t('ao.scope')}</p>
          {listFolders(folders).length > 16 && <StatusNotice kind="error">{t('ao.folderLimit')}</StatusNotice>}
          <div><button type="button" disabled={locked || listFolders(folders).length > 16}
            onClick={() => void run('preview')}>{t('ao.preview')}</button></div>
          {review && <div className="ao-review">
            <strong>{t('ao.reviewTarget', {folder: review.managed_folder, server: server?.name || t('as.unnamed')})}</strong>
            <p role="status">{t('ao.summary', {
              count: count(review.count), bytes: count(review.bytes), mapped: count(review.existing),
            })}</p>
            {review.count > 0 && <>
              <details>
                <summary>{t('ao.show')}</summary>
                <textarea readOnly aria-label={t('ao.show')} rows={6} value={review.paths.join('\n')}/>
              </details>
              <label className="ao-check"><input type="checkbox" checked={existing} disabled={locked}
                onChange={event => setExisting(event.target.checked)}/>{t('ao.include', {count: count(review.count)})}</label>
            </>}
            <label className="ao-number">{t('ao.batch')}<input type="number" min={1} max={32} step={1}
              value={batch} disabled={locked} onChange={event => setBatch(event.target.value)}/></label>
            <label className="ao-check"><input type="checkbox" checked={cleanup} disabled={locked}
              onChange={event => setCleanup(event.target.checked)}/>{t('ao.cleanup')}</label>
            {cleanup && <label className="ao-number">{t('ao.ttl')}<input type="number" min={1} max={3650} step={1}
              value={days} disabled={locked} onChange={event => setDays(event.target.value)}/></label>}
            <p>{t(cleanup ? 'ao.releaseHelp' : 'ao.keep')}</p>
            <p className="setting-detail">{t('ao.resume')}</p>
            <div><button type="button" className="primary" disabled={locked || !valid || !ready}
              onClick={() => void run('enable')}>{t(cleanup ? 'ao.enableRelease' : 'ao.enable')}</button></div>
          </div>}
        </>}
        {busy && <StatusNotice kind="busy">{t(busy === 'preview' ? 'ao.reviewing' : 'ao.saving')}</StatusNotice>}
        {Object.keys(status.counts).length > 0 && <div className="ao-queue">
          <strong>{t('ao.queue')}</strong>
          <dl>{phases.filter(name => status.counts[name]).map(name => <div key={name}>
            <dt>{t('ao.state.' + name)}</dt><dd>{count(status.counts[name])}</dd>
          </div>)}</dl>
          {!!status.counts.conflict && <p>{t('ao.conflictHelp')}</p>}
          {status.items.length > 0 && <details>
            <summary>{t('ao.details')}</summary>
            <ul>{status.items.map(item => <li key={item.path}>
              <span dir="auto">{item.path}</span>
              <span>{t('ao.state.' + item.state)}{item.reason && ' · ' + t('ao.reason.' + item.reason)}</span>
            </li>)}</ul>
          </details>}
        </div>}
      </>}
    </div>
  </SettingGroup>;
}
