// Optional: install WsgiDAV in a disposable test environment. This test opens
// the actual note link, not an inventory row, a thumbnail or a mocked API.
'use strict';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {root,fixture} = require('./render_fixture.cjs');
const {chromium} = require('../desktop/node_modules/playwright-core');
const out=path.join(root,'.cache/render-audit/restore');
fs.mkdirSync(out,{recursive:true});

async function run(browser, scenario) {
  const expected=scenario==='automatic'?'matched':scenario;
  const server=await fixture('attachment_restore','LEAFLOOM_ATTACHMENT_TEST_PORT',{LEAFLOOM_RESTORE_CASE:scenario});
  const context=await browser.newContext({baseURL:server.ui,viewport:{width:1360,height:930}});
  const page=await context.newPage();
  page.setDefaultTimeout(10000);
  const facts=async()=>(await page.request.get('/api/restore-fixture')).json();
  const errors=[];
  page.on('pageerror', error => errors.push(error.message));
  const screenshot=async state=>page.screenshot({path:path.join(out,scenario+'-'+state+'.png'),animations:'disabled'});
  try {
    await page.goto('/');
    const session=await (await page.request.get('/api/session')).json();
    const headers={'X-Vault-CSRF':session.csrf};
    const start=await facts();
    const root=session.config.root;
    assert.deepEqual([start.cache,start.ranges,start.alias_exists,start.note_unchanged],[0,0,false,true]);
    assert.equal(start.original_exists,scenario!=='missing');
    const result=await page.request.post('/api/attachments/storage/scan',{headers,data:{root,storage_id:start.storage_id}});
    assert.equal(result.status(),200,await result.text());
    let connection;
    for(let i=0;i<150;i++) {
      const status=await page.request.get('/api/attachments/storage?'+new URLSearchParams({root}));
      connection=(await status.json()).storages[0].connection;
      if(['completed','failed','cancelled'].includes(connection.scan_state)) break;
      await page.waitForTimeout(80);
    }
    assert.equal(connection.scan_state,'completed',JSON.stringify(connection));
    await page.goto('/?note=note.md');
    const link=page.locator('.rich-prose a').filter({hasText:'Open original'});
    await link.waitFor();
    assert.equal(await link.getAttribute('href'),start.name);
    const cold=await facts();
    assert.deepEqual([cold.mapping_preserved,cold.cache,cold.ranges,cold.alias_exists,cold.note_unchanged],
      [true,0,0,false,true],JSON.stringify(cold));
    let delivered='', mediaStatus;
    // Do not render deliberately corrupted bytes. Use the independent pre-
    // migration manifest to detect same-length corruption before any preview.
    if(scenario!=='mismatch') {
      const resolve=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/resolve');
      const media=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/media',{timeout:7000}).catch(()=>null);
      await link.click({modifiers:['Control']});
      const resolved=await (await resolve).json();
      assert.deepEqual(resolved.candidates,[start.name]);
      const response=await media;
      assert.ok(response,'The original note link must load the actual media endpoint');
      mediaStatus=response.status();
      if(expected==='matched'){
        assert.equal(mediaStatus,200);
        delivered=crypto.createHash('sha256').update(await response.body()).digest('hex');
        assert.equal(delivered,start.sha256);
        await page.waitForFunction(()=>document.querySelector('.media-view img')?.naturalWidth===620);
      } else {
        assert.equal(mediaStatus,404);
        assert.equal((await response.json()).error_code,'remote_asset_missing');
        await page.locator('.media-view [role=alert]').waitFor();
      }
      await screenshot('note-link');
    }
    await page.locator('.sidebar-tools button').first().click();
    await page.locator('.settings-nav nav button').nth(2).click();
    const scope=page.locator('.attachment-verification');
    const inventory = page.waitForResponse(r => new URL(r.url()).pathname === '/api/attachments/storage/inventory');
    await scope.getByRole('button',{name:'Fill from index (first 100)',exact:true}).click();
    const entry = (await (await inventory).json()).items.find(item => item.path === start.name);
    assert.equal(entry?.local, 'remote_needed');
    const inventoryReport = scope.getByRole('region', {name: 'Backup scope and index gaps'});
    await inventoryReport.getByText('links that depend on server originals: 1', {exact: false}).waitFor();
    assert.equal(await scope.locator('#attachment-verification-input').inputValue(), start.name);
    const previousManifest = start.sha256+'  '+start.name;
    const entryBox = scope.locator('#attachment-verification-input');
    await entryBox.fill(previousManifest);
    if (scenario === 'automatic') {
      const endpoint = /\/api\/attachments\/storage\/inventory\?/;
      // Force a second page without creating 101 unrelated WebDAV files.
      // The verification and its separate original bytes still use the real fixture.
      await page.route(endpoint, async route => {
        const response = await route.fetch();
        const body = await response.json();
        if (!new URL(route.request().url()).searchParams.get('after')) body.next = 'f'.repeat(32);
        await route.fulfill({response, json: body});
      });
      const refresh = page.waitForResponse(r=>new URL(r.url()).pathname==='/api/attachments/storage/inventory');
      await scope.getByRole('button',{name:/^(Browse|Fill from) index \(first 100\)$/}).click();
      await refresh;
      const next = scope.getByRole('button',{name:/^(Browse|Fill) next page$/});
      await next.waitFor();
      assert.equal(await entryBox.inputValue(), previousManifest, 'Browsing the index must preserve the SHA-256 manifest');
      const pageTwo = page.waitForResponse(r=>new URL(r.url()).searchParams.get('after')==='f'.repeat(32));
      await next.click();
      await pageTwo;
      await scope.getByText('This page: 0 items', {exact:false}).waitFor();
      assert.equal(await entryBox.inputValue(), previousManifest, 'Pagination must preserve the SHA-256 manifest');
      await page.unroute(endpoint);
    }
    const checked=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/attachments/storage/verify');
    await scope.getByRole('button',{name:'Read and check originals',exact:true}).click();
    const receipt=await (await checked).json();
    assert.equal(receipt.status,expected,JSON.stringify(receipt));
    if(expected==='matched')assert.equal(receipt.sha256,delivered);
    await scope.locator('[data-result='+expected+']').waitFor();
    const report = scope.getByRole('region',{name:'Recovery check for this batch'});
    await report.waitFor();
    const count = label => report.locator('dl > div').filter({hasText: label}).locator('dd').textContent();
    assert.equal(await count('Matches the saved manifest'), expected === 'matched' ? '1' : '0');
    assert.equal(await count('Matches the index only'), '0');
    assert.equal(await count('Needs attention'), expected === 'matched' ? '0' : '1');
    assert.equal(await count('Not checked'), '0');
    await report.scrollIntoViewIfNeeded();
    await screenshot('verification');
    const final=await facts();
    assert.ok(final.note_unchanged);
    if(expected!=='matched') assert.deepEqual([final.cache,final.ranges,final.alias_exists],[0,0,false]);
    assert.deepEqual(errors,[]);
    return {scenario,cold,mediaStatus,delivered,verified:receipt.status,final};
  } catch(error) {
    await screenshot('failed').catch(()=>{});
    throw error;
  } finally {await context.close();await server.close();}
}
(async()=>{
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH,headless:true,args:['--no-proxy-server']});
  const report=[];
  try {
    for(const scenario of ['automatic','matched','missing','mismatch']){
      report.push(await run(browser,scenario));
      console.log('Independent HTTP cold restore:',scenario);
    }
  } finally {
    fs.writeFileSync(path.join(out,'report.json'),JSON.stringify(report,null,2));await browser.close();
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
