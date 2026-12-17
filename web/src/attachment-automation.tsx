import {useEffect, useRef, useState} from 'react';
import {ArrowRight, CheckCircle2, CloudUpload, FolderOpen, Pause, RefreshCw, Server as ServerIcon} from 'lucide-react';
import {api, invalidate} from './api';
import {t, useLocale} from './i18n';
import {SettingGroup, StatusNotice} from './settings-ui';
import './attachment-automation.css';

type Server = {storage_id: string; name: string; enabled: boolean; password_saved: boolean; connection?: {state?: string}};
type Review = {token: string; source: string; count: number; bytes: number; paths: string[]; folders: string[]; existing: number; managed_folder: string};
type Status = {
  enabled: boolean; revision: string; source: string; folders: string[]; cleanup: boolean; media?: boolean; days: number; batch: number;
  checked?: number; running: boolean; issue: string; counts: Record<string, number>;
  items: Array<{path: string; state: string; reason?: string}>;
};
const endpoint = 'attachments/storage/automation';
const phases = ['pending', 'uploading', 'retry', 'conflict', 'retained', 'releasing', 'released', 'excluded'];
const listFolders = (value: string) => [...new Set(value.split(/\r?\n/).map(line => line.trim()).filter(Boolean))];

type Diagnosis = {path: string; state: string; issue?: string; reason?: string};
const reviewKinds = new Set(['diagnosticPath','policy','folder','managed','types','excluded','project',
  'registry','scan','limit','access','vault','changed','timeout','busy','settings','review']);

function AttachmentUploadDiagnosis({root, disabled}: {root: string; disabled: boolean}) {
  const [path, setPath] = useState('');
  const [result, setResult] = useState<Diagnosis>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => { active.current?.abort(); active.current = null; }, []);
  async function diagnose() {
    if (active.current || disabled || !path.trim()) return;
    const controller = new AbortController();
    active.current = controller;
    const timeout = window.setTimeout(() => controller.abort(), 60000);
    setBusy(true);
    setResult(undefined);
    setError('');
    try {
      const value = await api<Diagnosis>(endpoint, {root, action:'diagnose', path:path.trim()}, 'POST',
        {signal:controller.signal});
      if (!controller.signal.aborted) setResult(value);
    } catch (e) {
      if (active.current !== controller) return;
      const kind = (e as {review?: {kind?:string}}).review?.kind || '';
      setError(controller.signal.aborted ? 'ao.error.timeout' :
        reviewKinds.has(kind) ? 'ao.error.' + kind : 'ao.diagnosisFailed');
    } finally {
      window.clearTimeout(timeout);
      if (active.current === controller) {active.current = null; setBusy(false);}
    }
  }
  return <details className="ao-queue ao-diagnosis">
    <summary>{t('ao.diagnosisTitle')}</summary>
    <p className="setting-detail">{t('ao.diagnosisHelp')}</p>
    <form className="ao-stack" onSubmit={event => {event.preventDefault(); void diagnose();}}>
      <label className="ao-stack">{t('ao.diagnosisPath')}
        <input type="text" dir="auto" value={path} maxLength={4096} spellCheck={false} autoComplete="off"
          placeholder="_attachments/example.png" disabled={busy || disabled}
          onChange={event => {setPath(event.target.value); setResult(undefined); setError('');}}/>
      </label>
      <button type="submit" disabled={busy || disabled || !path.trim()}>{t('ao.diagnosisCheck')}</button>
    </form>
    {busy && <StatusNotice kind="busy">{t('ao.reviewing')}</StatusNotice>}
    {error && <StatusNotice kind="error">{t(error)}</StatusNotice>}
    {result && <div role="status" className="ao-diagnosis-result" data-upload-diagnosis={result.state}>
      <strong>{t((phases.includes(result.state) ? 'ao.state.' : 'ao.diagnosis.') + result.state)}</strong>
      {phases.includes(result.state) && <p className="setting-detail">{t('ao.diagnosisRecorded')}</p>}
      {result.reason && <p>{t('ao.reason.' + result.reason)}</p>}
      {result.issue && <p>{t('ao.diagnosis.' + result.issue)}</p>}
    </div>}
  </details>;
}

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
  const [line, setLine] = useState<number>();
  const [project, setProject] = useState('');
  const [expanded, setExpanded] = useState(false);
  const [tested, setTested] = useState('');
  const reviewTitle = useRef<HTMLHeadingElement>(null);
  const issue = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState('');
  const [reload, setReload] = useState(0);
  const active = useRef<AbortController | null>(null);
  const version = useRef(0);
  const initial = useRef(true);
  useEffect(() => () => {active.current?.abort(); active.current = null;}, []);
  useEffect(() => {
    const entry = error ? issue.current : review ? reviewTitle.current : null;
    if (!entry) return;
    entry.scrollIntoView({block:'nearest'});
    entry.focus({preventScroll:true});
  }, [error, review]);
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
          setExpanded(!!result.folders.length);
          setBatch(String(result.batch));
          setDays(String(result.days));
          initial.current = false;
        }
        setStatus(result);
        setError(current => current === 'ao.statusError' || current === 'ao.error.policy' ? '' : current);
      } catch (reason) {
        if (!signal.aborted && started === version.current) {
          const invalid = (reason as {review?:{kind?:string}})?.review?.kind === 'policy';
          if (invalid) { setStatus(undefined); setReview(undefined); }
          setError(invalid ? 'ao.error.policy' : 'ao.statusError');
        }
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
  const chosen = listFolders(folders);
  const destination = status?.enabled && status.source !== server?.storage_id ?
    t('ao.previous') : server?.name || t('as.local');
  const revise = () => {
    setReview(undefined);
    setExisting(false);
    setCleanup(false);
    setLine(undefined);
    setProject('');
    setError('');
  };
  const jump = (id:string) => {
    const entry = document.getElementById('setting-' + id);
    entry?.scrollIntoView({block:'start'});
    entry?.focus({preventScroll:true});
  };

  const manage = () => jump('attachment-storage');

  async function run(action: 'preview' | 'enable' | 'stop' | 'check' | 'test', selected = chosen) {
    if (active.current || !status || disabled || (action === 'enable' && (!review || !valid || !ready))) return;
    const controller = new AbortController();
    active.current = controller;
    version.current += 1;
    setBusy(action);
    if (action !== 'test') setError('');
    const {signal} = controller;
    // Only read-only operations can time out on the client. Never abandon a
    // confirmation then invite a repeat while the server may still commit it.
    const timer = ['preview','test'].includes(action) ?
      window.setTimeout(() => controller.abort(), 60000) : undefined;
    try {
      if (action === 'test') {
        setTested('');
        const result = await api<{state:string}>('attachments/storage/test',
          {root, storage_id:server?.storage_id}, 'POST', {signal});
        if (!signal.aborted) setTested(result.state === 'ready' ? 'ready' :
          result.state === 'auth_required' ? 'auth_required' : 'unreachable');
      } else if (action === 'preview') {
        revise();
        const result = await api<Review>(endpoint, {
          root, action, storage_id: server?.storage_id, folders: selected,
        }, 'POST', {signal});
        if (!signal.aborted) {
          if (result.source === server?.storage_id && result.token) setReview(result);
          else setError('ao.error.target');
        }
      } else {
        const options = action === 'enable' ? {
          token: review?.token, include_existing: existing, cleanup, media: cleanup, days: cleanup ? +days : 30,
          batch: +batch, confirmed: true,
        } : {revision: status.revision};
        const result = await api<Status>(endpoint, {root, action, ...options}, 'POST', {signal});
        if (!signal.aborted) {
          setStatus(result);
          revise();
          setTested('');
          invalidate();
          setReload(v => v + 1);
          window.dispatchEvent(new Event('leafloom-original-progress'));
        }
      }
    } catch (reason) {
      if (active.current !== controller) return;
      const {status:code, review:detail} = reason as {status?:number; review?:{kind?:string; line?:number; project?:string}};
      const kind = detail?.kind;
      if (action === 'enable') revise();
      if (action === 'test') setTested('unreachable');
      else if (signal.aborted) setError('ao.error.timeout');
      else if (kind && ['target','vault','folder','folderLimit','credentials','access','project',
        'managed','busy','limit','scan','changed','settings','types','excluded','timeout','review','registry','policy'].includes(kind)) {
        setError('ao.error.'+kind);
        if (kind === 'project' && typeof detail?.project === 'string') setProject(detail.project);
        if (kind === 'folder' || kind === 'folderLimit') {
          setLine(detail?.line);
          setExpanded(true);
        }
      } else if (code === 409) setError('ao.reviewAgain');
      else if (code === 403) setError('ao.error.session');
      else setError(action === 'preview' ? 'ao.error.unknown' : 'ao.actionError');
    } finally {
      window.clearTimeout(timer);
      if (active.current === controller) {
        active.current = null;
        setBusy('');
      }
    }
  }

  const blocked = !!tested && tested !== 'ready';
  const resetFolders = () => { revise(); setFolders(''); setExpanded(false); };
  const retryable = !status?.enabled && !!error && error !== 'ao.statusError' && error !== 'ao.error.policy' && ready;
  return <SettingGroup id="attachment-automation" title={t('ao.title')}>
    <div className="ao-panel" aria-busy={!!busy}>
      {!status && !error && <StatusNotice kind="busy">{t('attachments.checking')}</StatusNotice>}
      {status && <div className="ao-hero">
        <div className="ao-bar">
          <div className="ao-target">
            <span className="ao-symbol"><CloudUpload size={21} aria-hidden="true"/></span>
            <div>
              <strong className="ao-switch-state">{t(status.enabled ? 'ao.on' : 'ao.off')}</strong>
              <p>{t('ao.to',{server:destination})}</p>
            </div>
          </div>
          {status.enabled ?
            <button type="button" disabled={locked} onClick={() => void run('stop')}>
              <Pause size={14} aria-hidden="true"/>{t('ao.stop')}</button> :
            !ready ? <button type="button" data-original-entry className="primary" disabled={locked} onClick={manage}>
              <ServerIcon size={15}/>{t('ao.manage')}</button> :
            !review && <button type="button" data-original-entry className="primary" disabled={locked || chosen.length > 16 || blocked}
              onClick={() => void run('preview')}>{t('ao.preview')}<ArrowRight size={15} aria-hidden="true"/></button>}
        </div>
        {!status.enabled && !review && <p className="ao-intro">{t(ready ? 'ao.intro' : 'ao.chooseServer')}</p>}
        {ready && <div className="ao-connection">
          <span role="status" className={blocked?'ao-rejected':''}>{tested==='ready' ?
            t('ao.tested') : blocked ? t('as.connectionState.'+tested) :
            server?.connection?.state === 'ready' ? t('as.connectionState.ready') : t('ao.saved')}</span>
          <button type="button" className="ao-text-link" disabled={locked} onClick={() => void run('test')}>
            <RefreshCw size={13} aria-hidden="true"/>{t('as.test')}</button>
          {blocked && <button disabled={locked} type="button" onClick={manage}>{t('ao.manage')}</button>}
        </div>}
      </div>}
      {error && <div ref={issue} tabIndex={-1} className="ao-error">
        <StatusNotice kind="error">
          <strong>{t(error,{line:count(line||1)})}</strong>
          {error==='ao.error.folder' && line && chosen[line-1] && <p dir="auto">{chosen[line-1]}</p>}
          {error==='ao.error.project' && project && <p dir="auto">{project}</p>}
          <div className="ao-actions">
            {(error === 'ao.statusError' || error === 'ao.error.policy') && <button type="button" onClick={() => setReload(v => v + 1)}>{t('ao.reload')}</button>}
            {retryable && <button type="button" disabled={locked || chosen.length > 16 || blocked}
              onClick={() => void run('preview')}>{t('ao.retry')}</button>}
            {retryable && chosen.length>0 && <button type="button" disabled={locked} onClick={resetFolders}>{t('ao.clear')}</button>}
            {error==='ao.error.types' && <button type="button" onClick={()=>jump('attachment-types')}>{t('at.title')}</button>}
            {['ao.error.target','ao.error.credentials','ao.error.settings'].includes(error) &&
              <button type="button" disabled={locked} onClick={manage}>{t('ao.manage')}</button>}
          </div>
        </StatusNotice>
      </div>}
      {status && <>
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
        </> : ready && <>
          {!review && <details className="ao-folders" open={expanded} onToggle={event=>setExpanded(event.currentTarget.open)}>
            <summary><FolderOpen size={15} aria-hidden="true"/>{t('ao.linked')}{chosen.length>0 && <span>{count(chosen.length)}</span>}</summary>
            <label className="ao-stack"><span className="sr-only">{t('ao.linked')}</span>
              <textarea rows={2} disabled={locked} value={folders} placeholder={t('ao.example')}
                onChange={event => {setFolders(event.target.value);revise();}}/>
            </label>
            <p className="setting-detail">{t('ao.scope')}</p>
            {chosen.length > 16 && <StatusNotice kind="error">{t('ao.folderLimit')}</StatusNotice>}
            {chosen.length>0 && !error && <button type="button" disabled={locked} onClick={resetFolders}>{t('ao.clear')}</button>}
          </details>}
          {review && <div className="ao-review">
            <h4 ref={reviewTitle} tabIndex={-1}><CheckCircle2 size={17} aria-hidden="true"/>{t('ao.confirmScope')}</h4>
            <strong>{t('ao.reviewTarget', {folder: review.managed_folder, server: server?.name || t('as.unnamed')})}</strong>
            {review.folders?.length>0 && <p>{t('ao.linked')}: {review.folders.join(' · ')}</p>}
            <p role="status">{review.count ? t('ao.summary', {
              count: count(review.count), bytes: count(review.bytes),
            }) : t('ao.empty')}</p>
            {review.existing > 0 && <p className="setting-detail">{t('ao.mapped',{mapped:count(review.existing)})}</p>}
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
            <div className="ao-actions">
              <button type="button" className="primary" disabled={locked || !valid || !ready || blocked}
                onClick={() => void run('enable')}>{t(cleanup ? 'ao.enableRelease' : 'ao.enable')}</button>
              <button type="button" disabled={locked} onClick={revise}>{t('ao.back')}</button>
            </div>
          </div>}
        </>}
        {busy && <StatusNotice kind="busy">{t(busy === 'preview' ? 'ao.reviewing' : busy === 'test' ? 'as.connecting' : 'ao.saving')}</StatusNotice>}
        <AttachmentUploadDiagnosis key={root+':'+status.revision} root={root} disabled={locked}/>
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
