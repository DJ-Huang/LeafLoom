import {useEffect, useState} from 'react';
import {AlertCircle, ArrowUpRight, CloudUpload, RefreshCw} from 'lucide-react';
import {api} from './api';
import {t, useLocale} from './i18n';
import './attachment-progress.css';

type Progress = {total:number; verified:number; phase:string; current:string};
type Queue = {
  enabled:boolean; revision:string; running:boolean; counts:Record<string, number>;
  issue:string; retry_at?:number; progress?:Progress;
  items:Array<{path:string; reason?:string; state:string}>;
};
const endpoint = 'attachments/storage/automation';
const transferring = (phase?:string) => !!phase && ['hashing','probing','uploading','verifying','publishing'].includes(phase);

export function useOriginalProgress(root:string, active:boolean, open:boolean) {
  const [data, setData] = useState<Queue | null>();
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    let timer = 0, busy = false, refresh = false;
    const schedule = (delay:number) => {
      window.clearTimeout(timer);
      if (!controller.signal.aborted && !document.hidden) timer = window.setTimeout(poll, delay);
    };
    async function poll() {
      if (busy || document.hidden || controller.signal.aborted) return;
      busy = true;
      refresh = false;
      let next = 30000;
      try {
        const result = await api<Queue>(endpoint+'?'+new URLSearchParams({root, summary:open?'false':'true'}),
          undefined, 'GET', {force:true, signal:controller.signal});
        if (controller.signal.aborted) return;
        setData(result);
        next = result.running ? 1800 : open ? 6000 : result.enabled && result.counts.pending ? 12000 : 30000;
      } catch {
        if (!controller.signal.aborted) setData(null);
      } finally {
        busy = false;
        schedule(refresh ? 240 : next);
      }
    }
    // The service sends only a change hint at phase boundaries. Coalesce the
    // bursts from tiny files; no request or vault scan on each byte callback.
    const wake = () => {
      if (busy) refresh = true;
      else schedule(240);
    };
    window.addEventListener('leafloom-original-progress', wake);
    document.addEventListener('visibilitychange', wake);
    void poll();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      window.removeEventListener('leafloom-original-progress', wake);
      document.removeEventListener('visibilitychange', wake);
    };
  }, [root, active, open]);
  return data;
}

export function originalCaption(queue:Queue|null|undefined, locale:string) {
  const count = (n:number) => n.toLocaleString(locale);
  if (!queue) return t(queue === null ? 'op.unknown' : 'op.loading');
  const {counts, progress:p, issue} = queue;
  if (!queue.enabled) return t(queue.revision ? 'op.paused' : 'op.off');
  if (issue === 'settings') return t('op.paused');
  if (p?.phase === 'discovering') return t('op.checking');
  if (p?.total && transferring(p.phase)) return t('op.batch', {verified:count(p.verified), total:count(p.total)});
  if (issue === 'unavailable') return t('op.offline');
  if (issue) return t('op.unknown');
  if (counts.retry) return t('op.retry', {count:count(counts.retry)});
  if (counts.conflict) return t('op.conflict', {count:count(counts.conflict)});
  const queued = (counts.pending||0) + (counts.uploading||0);
  if (queued) return t('op.queued', {count:count(queued)});
  if (p?.total && p.verified === p.total) return t('op.complete', {count:count(p.verified)});
  return t('op.idle');
}

export function OriginalMeter({queue}: {queue?:Queue|null}) {
  const p = queue?.progress;
  if (!queue?.enabled || !p) return null;
  if (p.phase === 'discovering') return <progress className="op-meter" aria-label={t('op.checking')}/>;
  if (!p.total || !transferring(p.phase)) return null;
  return <progress className="op-meter" aria-label={t('op.files')} value={p.verified} max={p.total}/>;
}

export function OriginalPanel({queue, root, settings}: {
  queue?:Queue|null; root:string; settings:()=>void;
}) {
  const locale = useLocale();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const counts = queue?.counts || {};
  const p = queue?.progress;
  const retry = async () => {
    if (!queue?.enabled || busy) return;
    setFailed(false);
    setBusy(true);
    try {
      await api(endpoint,{root,action:'retry',revision:queue.revision});
      window.dispatchEvent(new Event('leafloom-original-progress'));
    } catch {setFailed(true);}
    finally {setBusy(false);}
  };
  const outstanding = queue?.items.filter(row=>['retry','conflict'].includes(row.state)) ?? [];
  const active = queue?.enabled && transferring(p?.phase);
  const number = (value:number) => (value||0).toLocaleString(locale);
  return <aside className="aw-original-queue" aria-label={t('op.heading')}>
    <div className="op-heading"><strong><CloudUpload size={16}/>{t('op.heading')}</strong>
      <button type="button" onClick={settings}>{t('op.settings')}<ArrowUpRight size={13}/></button>
    </div>
    <div className="op-summary" aria-live="polite">
      <strong>{originalCaption(queue,locale)}</strong>
      {queue && <span>{t(queue.enabled ? 'ao.on' : 'ao.off')}</span>}
    </div>
    <OriginalMeter queue={queue}/>
    {active && p && <p className="op-current"><b>{t('op.'+p.phase)}</b> <span dir="auto">{p.current}</span></p>}
    {queue?.enabled && !active && p?.phase !== 'discovering' && p?.total && p.verified !== p.total ?
      <p>{t('op.batch',{verified:number(p.verified),total:number(p.total)})}</p>:null}
    {queue && <>
      <dl>{['pending','uploading','retry','conflict'].map(key =>
        <div key={key}><dt>{t(key==='uploading'?'op.working':'ao.state.'+key)}</dt>
        <dd>{number(key==='uploading' ? (active?1:0) : key==='pending' ?
          Math.max(0,(counts.pending||0)+(counts.uploading||0)-(active?1:0)) : counts[key])}</dd></div>)}</dl>
      <p className="op-history">{t('op.history', {held:number(counts.retained), released:number(counts.released),
        excluded:number(counts.excluded)})}</p>
    </>}
    {queue?.issue && <p className="op-problem"><AlertCircle size={15}/>{t('ao.issue.'+queue.issue)}</p>}
    {outstanding.length>0 && <ul>{outstanding.slice(0,4).map(entry=>
      <li key={entry.path}><span dir="auto">{entry.path}</span><span>{t(entry.reason?'ao.reason.'+entry.reason:'ao.state.'+entry.state)}</span></li>)}</ul>}
    {queue?.enabled && !!counts.retry && <div className="op-retry">
      <span>{queue.retry_at && t('op.retryAt',{time:new Date(queue.retry_at*1000).toLocaleTimeString(locale)})}</span>
      <button disabled={busy || active || queue.issue==='settings'} type="button" onClick={()=>void retry()}>
        <RefreshCw size={13}/>{t('op.retryNow')}</button>
    </div>}
    {failed && <p role="alert">{t('op.retryFailed')}</p>}
    <p className="setting-detail">{t(queue?.enabled?'op.scope':'sc.scopeHelp')}</p>
  </aside>;
}
