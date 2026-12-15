// Real isolated BrowserWindows and production preloads. IPC and workspace are fixtures.
// This is not an installer, tray, system keychain or multi-monitor integration test.
'use strict';
const {app, BrowserWindow, ipcMain} = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {strings} = require('../desktop/strings.cjs');
const {root, fixture} = require('./render_fixture.cjs');

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'leafloom-render-'));
const output = path.join(root, '.cache', 'render-audit', 'electron');
fs.mkdirSync(output, {recursive: true});
app.setPath('userData', profile);
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
const checks = [], failures = [], errors = [];
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const run = (win, script) => win.webContents.executeJavaScript(script);

function create(preload = 'preload.cjs') {
  const win = new BrowserWindow({
    width: 1360, height: 900, show: false, useContentSize: true,
    webPreferences: {offscreen: true, preload: path.join(root, 'desktop', preload), backgroundThrottling: false,
      contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true},
  });
  win.webContents.on('console-message', item => {
    if (item.level === 'error') errors.push(item.message.replace(/https?:\/\/\S+/g, '[fixture]').slice(0, 200));
  });
  win.webContents.on('render-process-gone', (_event, details) => errors.push('renderer: ' + details.reason));
  return win;
}

async function waitFor(win, predicate) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (await run(win, predicate)) return;
    await pause(80);
  }
  throw Error('Not ready: ' + predicate.slice(0, 120));
}

async function shot(win, name, selector) {
  if (app.commandLine.getSwitchValue('ozone-platform') === 'headless') {
    // The headless Ozone backend has no native display and often starts at 1×1.
    // Ask Chromium to lay out the real document at the target size before capture.
    const debug = win.webContents.debugger;
    if (!debug.isAttached()) debug.attach('1.3');
    await debug.sendCommand('Emulation.setDeviceMetricsOverride',
      {width: 1360, height: 900, deviceScaleFactor: 1, mobile: false});
  }
  const target = 'document.querySelector(' + JSON.stringify(selector) + ')';
  await waitFor(win, '!!' + target + '?.getClientRects().length');
  await run(win, 'document.fonts.ready.then(() => true)');
  await pause(220);
  const info = await run(win, '(() => { const box=' + target + '.getBoundingClientRect(); return {' +
    'overflow:document.documentElement.scrollWidth-innerWidth,visible:box.width>0&&box.height>0&&' +
    'box.top<innerHeight&&box.left<innerWidth&&box.right>0&&box.bottom>0,' +
    'preload:!!(window.leafloomDesktop || window.leafloomAudience),isolated:typeof window.require==="undefined"}; })()');
  const screenshot = win.webContents.debugger.isAttached()
    ? require('electron').nativeImage.createFromBuffer(Buffer.from(
      (await win.webContents.debugger.sendCommand('Page.captureScreenshot', {format: 'png'})).data, 'base64'))
    : await win.webContents.capturePage({x: 0, y: 0, width: 1360, height: 900});
  assert.ok(screenshot.getSize().width >= 1360 && screenshot.getSize().height >= 900, 'Invalid capture dimensions');
  assert.ok(!screenshot.isEmpty());
  const file = name + '.png';
  fs.writeFileSync(path.join(output, file), screenshot.toPNG());
  const record = {file, ...info, errors: errors.splice(0)};
  checks.push(record);
  if (info.overflow > 1 || !info.visible || !info.preload || !info.isolated || record.errors.length) failures.push(record);
}

async function status(win) {
  let info, retries = 0;
  ipcMain.handle('leafloom:info', () => info);
  ipcMain.handle('leafloom:retry', () => retries++);
  for (const locale of ['en', 'zh-CN', 'ja']) {
    info = {text: strings[locale], error: ''};
    await win.loadFile(path.join(root, 'desktop', 'status.html'));
    await waitFor(win, 'document.querySelector("#message").textContent===' + JSON.stringify(info.text.starting));
    await shot(win, 'status-start-' + locale, '#message');
    info.error = 'Synthetic offline service';
    await win.reload();
    await waitFor(win, '!!document.querySelector("#error")?.textContent');
    await shot(win, 'status-error-' + locale, '#retry');
    await run(win, 'document.querySelector("#retry").click()');
    await waitFor(win, 'document.querySelector("#message").textContent===' + JSON.stringify(info.text.retrying));
    await shot(win, 'status-retry-' + locale, '#message');
  }
  assert.equal(retries, 3);
  const current = require('../desktop/package.json').version;
  info = {text: strings.en, error: '', version: current, platform: process.platform, openAtLogin: false};
  ipcMain.handle('leafloom:update-status', () => ({current, latest: '', phase: 'development'}));
  ipcMain.handle('leafloom:tunnel-status', () => ({
    tunnelId: '', enabled: false, keySaved: false, state: 'disabled', error: '',
  }));
}

async function audience(win, ui) {
  // Create the project and request its isolated runtime just as the workbench does.
  const configuration = await run(win, '(async () => {' +
    'const session=await (await fetch("/api/session")).json(),root=session.config.root,directory="Studio";' +
    'const request=async (endpoint,data)=>{const r=await fetch("/api/"+endpoint,data?{method:"POST",' +
    'headers:{"Content-Type":"application/json","X-Vault-CSRF":session.csrf},body:JSON.stringify(data)}:{});' +
    'if(!r.ok)throw Error(endpoint.split("?")[0]+":"+r.status); return r.json()};' +
    'await request("design/projects",{root,directory,managed:true,name:"Rendering fixture",template_id:"atelier"});' +
    'const snapshot=await request("design/document?"+new URLSearchParams({root,directory}));' +
    'const sessionInfo=await request("design/session",{root,directory});' +
    'return {document:snapshot.document,session:sessionInfo};})()');
  const screen = create('presenter-output-preload.cjs');
  const messages = [];
  ipcMain.on('leafloom:presentation-output-report', (_event, data) => messages.push(data.type));
  ipcMain.handle('leafloom:presentation-output-ready', event => {
    const pageIds = configuration.document.pages.map(page => page.id);
    event.sender.send('leafloom:presentation-output', {type: 'configure', id: 'fixture', ...configuration,
      pageId: pageIds[0], pageIds});
  });
  try {
    await screen.loadURL(ui + '/?view=presenter-output');
    await waitFor(screen, '!!document.querySelector("iframe") && !document.querySelector("#root [aria-hidden=true]")');
    await shot(screen, 'presentation-audience', 'iframe');
    assert.ok(!messages.includes('error'));
    screen.webContents.send('leafloom:presentation-output', {
      type: 'command', id: 'fixture', command: {action: 'black', enabled: true},
    });
    await shot(screen, 'presentation-blank-command', '#root [aria-hidden=true]');
  } finally { screen.destroy(); }
}

async function main() {
  await app.whenReady();
  const win = create();
  const backend = await fixture('attachment_workspace', 'LEAFLOOM_ATTACHMENT_TEST_PORT', {LEAFLOOM_TOOLS_DESIGN: '1', LEAFLOOM_RENDER_AUDIT:'1'});
  try {
    await status(win);
    for (const [name, route, selector] of [
      ['home', '', '.home-shortcuts'], ['folder', '?folder=Notes', '.folder-heading'],
      ['document', '?note=Notes%2FCreative%20brief.md', '.rich-prose'],
      ['calendar', '?view=calendar', '.cal-month'], ['knowledge', '?view=knowledge', '.knowledge-intro'],
      ['graph', '?view=graph', '.graph[aria-busy=false]'], ['web', '?view=web', '.html-preview .empty-state'],
      ['design', '?view=design', '.design-home-heading'], ['downloads', '?view=downloads', '.attachment-downloads'],
      ['attachments', '?view=attachments', '.aw-onboarding'],
    ]) {
      await win.loadURL(backend.ui + '/' + route);
      await shot(win, name, selector);
    }
    await run(win, 'document.querySelector(".aw-onboarding button").click()');
    await shot(win, 'attachment-grid', '.aw-card');
    await win.loadURL(backend.ui + '/');
    await waitFor(win, '!!document.querySelector(".sidebar-tools button")');
    await run(win, 'document.querySelector(".sidebar-tools button").click()');
    await waitFor(win, 'document.querySelectorAll(".settings-nav nav button").length===8');
    for (const [i, section] of ['general', 'connection', 'files', 'templates', 'index', 'ai', 'history', 'trash'].entries()) {
      await run(win, 'document.querySelectorAll(".settings-nav nav button")[' + i + '].click()');
      await shot(win, 'settings-' + section, '.settings-main h2');
    }
    await win.loadURL(backend.ui + '/');
    await waitFor(win, '!!document.querySelector(".home-shortcuts")');
    await audience(win, backend.ui);
  } finally {
    win.destroy();
    await backend.close();
  }
}

main().catch(error => {
  failures.push({message: error.message.slice(0, 240), errors});
  console.error(error);
}).finally(() => {
  fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify({electron: process.versions.electron, checks, failures}, null, 2));
  console.log(checks.length, 'renders;', failures.length, 'failures');
  if (failures.length) console.error(failures);
  app.exit(failures.length ? 1 : 0);
});
