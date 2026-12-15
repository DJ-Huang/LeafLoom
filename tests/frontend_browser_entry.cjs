// Exercise the actual two-process development launch and first-run flow.
// No production port, installed profile, user vault or downloaded model.
'use strict';
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {chromium} = require('../desktop/node_modules/playwright-core');
const {root, python, port} = require('./render_fixture.cjs');
const output = path.join(root, '.cache/render-audit/browser-entry');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'leafloom-entry-'));
const results = [];
const errors = [];
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function ready(url, child) {
  for (let i = 0; i < 400; i++) {
    if (child.exitCode !== null) throw Error('Launcher stopped before serving the UI');
    try {if ((await fetch(url)).ok) return;} catch {}
    await wait(100);
  }
  throw Error('No loopback response');
}

async function stop(child) {
  if (!child || child.exitCode !== null) return;
  const finished = once(child, 'exit');
  child.kill('SIGINT');
  const timer = setTimeout(() => child.kill('SIGTERM'), 6000);
  try {await finished;} finally {clearTimeout(timer);}
}

async function run() {
  fs.mkdirSync(output, {recursive:true});
  let backend, frontend, browser;
  const webPort = await port();
  const backendPort = await port();
  assert.ok(![webPort, backendPort].includes(18080) && webPort !== backendPort);
  const web = 'http://127.0.0.1:' + webPort;
  const ui = 'http://localhost:' + backendPort;
  const home = path.join(temp, 'fresh');
  const env = {...process.env, VAULT_RAG_HOME:home, HF_HUB_OFFLINE:'1', TRANSFORMERS_OFFLINE:'1'};
  try {
    frontend = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1',
      '--port', String(webPort), '--strictPort'], {cwd:path.join(root,'web'), env, stdio:'inherit'});
    await ready(web, frontend);
    backend = spawn(python, ['-u','scripts/dev-browser.py','--home',home,'--port',String(backendPort),
      '--dev-server',web,'--loopback-ui'], {cwd:root,env,stdio:'inherit'});
    await ready(ui, backend);
    browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH,headless:true,args:['--no-proxy-server']});
    const page = await browser.newPage({baseURL:ui, locale:'zh-CN'});
    page.setDefaultTimeout(25000);
    const socketOrigins = [];
    page.on('websocket', ws => socketOrigins.push(new URL(ws.url()).origin));
    page.on('pageerror', e => errors.push(e.message));
    page.on('response', response => {if (response.status() >= 400) errors.push(response.status()+' '+new URL(response.url()).pathname);});
    page.on('console', message => {if (message.type()==='error') errors.push(message.text().replace(/\?token=[^'\s]+/g,'').slice(0,145));});
    async function shot(name, selector) {
      await page.locator(selector).first().waitFor();
      for (const [width,height] of [[1440,960],[390,844]]) {
        await page.setViewportSize({width,height});
        await page.evaluate(() => document.fonts.ready);
        await page.waitForTimeout(230);
        const file = width+'-'+name+'.png';
        await page.screenshot({path:path.join(output,file),animations:'disabled'});
        const overflow = await page.evaluate(()=>document.documentElement.scrollWidth - innerWidth);
        results.push({file,overflow});
        assert.equal(overflow,0,file);
      }
      await page.setViewportSize({width:1440,height:960});
    }
    await page.goto('/');
    await shot('start','.welcome-card .primary');
    await page.locator('.welcome-card .primary').click();
    await shot('scope','.setup-actions');
    await page.locator('.setup-actions button:not(.primary)').click();
    await shot('ready','.setup-card .primary.full');
    await page.locator('.setup-card .primary.full').click();
    await page.locator('.setup-card').waitFor({state:'hidden'});
    await shot('connected','.workspace-topbar');
    await page.goto('/?view=downloads');
    await shot('downloads','.dl-empty');
    assert.deepEqual(errors,[]);
    assert.ok(socketOrigins.includes('ws://127.0.0.1:'+webPort),'Vite client must talk directly to its own server');
    console.log('Browser launcher and demo setup:',results.length,'clean renders');
  } finally {
    fs.writeFileSync(path.join(output,'report.json'),JSON.stringify({results,errors},null,2));
    await browser?.close();
    await stop(backend); await stop(frontend);
    fs.rmSync(temp,{recursive:true,force:true});
  }
}
run().catch(e=>{console.error(e);process.exitCode=1;});
