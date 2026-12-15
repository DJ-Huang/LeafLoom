// Render every generated page, not just the landing routes. Offline release fixture.
'use strict';
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {root, python} = require('./render_fixture.cjs');
const {chromium} = require('../desktop/node_modules/playwright-core');
const out = path.join(root, '.cache', 'render-audit', 'site');
fs.mkdirSync(out, {recursive: true});
const directory = fs.mkdtempSync(path.join(root, '.cache', 'site-audit-'));
const types = {'.html': 'text/html; charset=utf-8', '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml', '.mp4': 'video/mp4', '.js': 'application/javascript', '.json': 'application/json'};
const pages = [];
const failures = [];

function localFile(url) {
  const relative = decodeURIComponent(new URL(url, 'http://127.0.0.1').pathname);
  const file = path.resolve(directory, '.' + relative, relative.endsWith('/') ? 'index.html' : '');
  if (!file.startsWith(directory + path.sep) || !fs.statSync(file, {throwIfNoEntry: false})?.isFile()) return null;
  return file;
}

const server = http.createServer((request, response) => {
  const file = localFile(request.url);
  if (!file) { response.writeHead(404).end(); return; }
  const size = fs.statSync(file).size;
  const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range || '');
  const start = range ? Number(range[1]) : 0;
  const end = range?.[2] ? Math.min(size - 1, Number(range[2])) : size - 1;
  if (start >= size || start > end) { response.writeHead(416).end(); return; }
  response.writeHead(range ? 206 : 200, {
    'Content-Type': types[path.extname(file)] || 'application/octet-stream',
    'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes',
    ...range && {'Content-Range': 'bytes ' + start + '-' + end + '/' + size},
  });
  const stream = fs.createReadStream(file, {start, end});
  response.on('close', () => stream.destroy());
  stream.pipe(response);
});

async function run() {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  // Use the checked-out version for layout; links use fixture names, never downloaded.
  execFileSync(python, ['-c',
    'from tests.test_site import fixture,site; from pathlib import Path; import sys,json; ' +
    'version=json.loads(Path("desktop/package.json").read_text())["version"]; ' +
    'site.build(Path(sys.argv[1]),json.loads(json.dumps(fixture()).replace("1.2.3",version)),sys.argv[2])',
    path.join(directory, 'LeafLoom'), origin + '/LeafLoom/'], {cwd: root});
  const routes = fs.readdirSync(directory, {recursive: true}).filter(name => name.endsWith('.html'))
    .map(name => '/' + name.split(path.sep).join('/').replace(/index\.html$/, '')).sort();
  if (routes.length < 6) throw Error('Expected multilingual pages');
  const browser = await chromium.launch({executablePath: process.env.CHROMIUM_PATH, headless: true,
    args: ['--no-proxy-server']});
  try {
    for (const viewport of [{width: 1440, height: 960}, {width: 390, height: 844}]) {
      const page = await browser.newPage({viewport, deviceScaleFactor: 1});
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      page.on('console', message => { if (message.type() === 'error') errors.push(message.text().slice(0, 240)); });
      page.on('response', response => {
        if (response.status() >= 400) errors.push(response.status() + ' ' + new URL(response.url()).pathname);
      });
      await page.route('**/*', route => {
        const url = new URL(route.request().url());
        return url.origin === origin || ['data:', 'blob:'].includes(url.protocol) ? route.continue() : route.abort();
      });
      const anchors = new Map(), internal = [];
      for (const route of routes) {
        const file = viewport.width + route.replaceAll('/', '-').replace(/-$/, '') + '.png';
        const response = await page.goto(origin + route);
        if (route === '/LeafLoom/docs/') await page.waitForURL(origin + '/LeafLoom/docs/en/');
        const info = await page.evaluate(async () => {
          await document.fonts.ready;
          for (const video of document.querySelectorAll('video')) video.pause();
          // Help pages keep an empty lightbox image until the user zooms.
          // Test every actual source and exercise the first zoom on each page.
          const trigger = document.querySelector('[data-zoom]');
          if (trigger) trigger.click();
          await Promise.all([...document.images].filter(image => image.currentSrc || image.hasAttribute('src')).map(async image => {
            image.loading = 'eager';
            try { await image.decode(); } catch { /* recorded below */ }
          }));
          const dialog = document.querySelector('#image-dialog');
          if (trigger && (!dialog?.open || !dialog.querySelector('img')?.naturalWidth)) throw Error('Zoom image unavailable');
          dialog?.close();
          return {
            zoom: !!trigger,
            language: document.documentElement.lang,
            title: document.title,
            heading: document.querySelector('h1')?.innerText.trim(),
            text: document.body.innerText.trim().length,
            broken: [...document.images].filter(image => !image.naturalWidth && !image.matches('#image-dialog img:not([src])')).map(image => image.getAttribute('src')),
            overflow: document.documentElement.scrollWidth - innerWidth,
            links: [...document.links].map(link => link.href).filter(url => new URL(url).origin === location.origin),
            ids: [...document.querySelectorAll('[id]')].map(element => element.id),
          };
        });
        anchors.set(route, new Set(info.ids));
        for (const link of info.links) internal.push({route, link});
        delete info.links;
        delete info.ids;
        await page.screenshot({path: path.join(out, file), animations: 'disabled'});
        const row = {file, route, status: response.status(), ...info, errors: errors.splice(0)};
        pages.push(row);
        if (row.status !== 200 || !row.heading || !row.title || !row.language || row.text < 40 ||
            row.broken.length || row.overflow > 1 || row.errors.length) failures.push(row);
      }
      for (const {route, link} of internal) {
        const {pathname, hash} = new URL(link);
        const target = pathname.replace(/index\.html$/, '');
        if (!localFile(link) || (hash && anchors.has(target) && !anchors.get(target).has(decodeURIComponent(hash.slice(1))))) {
          failures.push({route, brokenLink: pathname + hash});
        }
      }
      await page.close();
    }
  } finally { await browser.close(); }
  fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify({chromium: browser.version(), pages, failures}, null, 2));
  console.log(routes.length, 'HTML routes;', pages.length, 'renders;', failures.length, 'failures');
  if (failures.length) {
    console.error(failures.slice(0, 6));
    process.exitCode = 1;
  }
}

run().catch(error => {console.error(error); process.exitCode = 1;}).finally(() => {
  server.close();
  fs.rmSync(directory, {recursive: true, force: true});
});
