/// <reference types="vite/client" />
/** A local, on-demand decoder. No remote URL, original filename or NAS
 * credential enters the renderer. Only the backend can decide to release. */
import {api} from './api';

const endpoint = 'attachments/storage/automation';
type Job = {token?:string; mime:string};
const active = new Set<string>();

function encoded(canvas: HTMLCanvasElement) {
  const context = canvas.getContext('2d')!;
  const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
  // Don't present a solid-colour placeholder as a working preview.
  if (!pixels.some((sample, i) => Math.abs(sample - pixels[i % 4]) >= 12)) return '';
  const [format, data] = canvas.toDataURL('image/webp', 0.88).split(',');
  return format === 'data:image/webp;base64' && data?.length <= 174764 ? data : '';
}

function surface(width: number, height: number) {
  const scale = Math.min(1, 256 / Math.max(width, height));
  if (!Number.isFinite(scale) || width <= 0 || height <= 0) throw Error('Invalid dimensions');
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  return {canvas, scale};
}

async function firstPage(url: string, signal: AbortSignal) {
  const response = await fetch(url, {signal, cache:'no-store'});
  if (!response.ok || Number(response.headers.get('content-length')) > 32 * 1024 ** 2) return '';
  const data = new Uint8Array(await response.arrayBuffer());
  if (!data.length || data.length > 32 * 1024 ** 2) return '';
  // Build the parser and its worker into separate local chunks, not the shell.
  const [pdf, worker] = await Promise.all([
    import('pdfjs-dist'), import('pdfjs-dist/build/pdf.worker.min.mjs?url'),
  ]);
  signal.throwIfAborted();
  pdf.GlobalWorkerOptions.workerSrc = worker.default;
  const job = pdf.getDocument({data, stopAtErrors:true, useWorkerFetch:false, enableXfa:false,
    useWasm:false, disableFontFace:true, maxImageSize:16_000_000, isOffscreenCanvasSupported:false});
  const stop = () => { void job.destroy().catch(() => {}); };
  signal.addEventListener('abort', stop, {once:true});
  try {
    const page = await (await job.promise).getPage(1);
    const {width, height} = page.getViewport({scale:1});
    const {canvas, scale} = surface(width, height);
    await page.render({canvas, viewport:page.getViewport({scale})}).promise;
    return encoded(canvas);
  } finally {
    signal.removeEventListener('abort', stop);
    stop();
  }
}

async function videoFrame(url:string, mime:string, signal:AbortSignal) {
  const video = document.createElement('video');
  if (!video.canPlayType(mime)) return '';
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  const wait = (event:string) => new Promise<void>((resolve, reject) => {
    const done = () => { clean(); resolve(); };
    const fail = () => { clean(); reject(Error('Decoder unavailable')); };
    const clean = () => {
      video.removeEventListener(event, done);
      video.removeEventListener('error', fail);
      signal.removeEventListener('abort', fail);
    };
    signal.throwIfAborted();
    video.addEventListener(event, done);
    video.addEventListener('error', fail);
    signal.addEventListener('abort', fail);
  });
  try {
    const loaded = wait('loadeddata');
    video.src = url;
    await loaded;
    const {canvas} = surface(video.videoWidth, video.videoHeight);
    const context = canvas.getContext('2d', {willReadFrequently:true})!;
    for (const fraction of [0, 0.25, 0.6]) {
      if (fraction) {
        if (!Number.isFinite(video.duration) || !video.duration) break;
        const ready = wait('seeked');
        video.currentTime = video.duration * fraction;
        await ready;
      }
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      const frame = encoded(canvas);
      if (frame) return frame;
    }
    return '';
  } finally {
    video.removeAttribute('src');
    video.load();
  }
}

export async function preparePosters(root:string) {
  if (active.has(root)) return;
  active.add(root);
  try {
    for (let i = 0; i < 32; i++) {
      const {token, mime} = await api<Job>(endpoint, {root, action:'claim-preview'});
      if (!token) break;
      const url = '/api/' + endpoint + '/preview?' + new URLSearchParams({root, token});
      const deadline = new AbortController();
      const timer = window.setTimeout(() => deadline.abort(), 25000);
      let image = '';
      try {
        image = mime === 'application/pdf' ? await firstPage(url, deadline.signal) :
          await videoFrame(url, mime, deadline.signal);
      } catch {
        // A missing codec, encrypted PDF or cancelled decode keeps the local original.
      } finally {
        window.clearTimeout(timer);
      }
      await api(endpoint, {root, action:'finish-preview', token, image});
    }
  } finally {
    active.delete(root);
  }
}
