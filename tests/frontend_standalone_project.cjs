// Full web entry, only the native folder picker is substituted. The API, design
// runtime, registries, upload review and WebDAV request accounting are real app code.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require('../desktop/node_modules/playwright-core');
const {fixture,root} = require('./render_fixture.cjs');
const out = path.join(root,'.cache/render-audit/standalone');
fs.mkdirSync(out,{recursive:true});
const captures=[], checks=[];

async function run(browser,locale,width) {
  const labels=JSON.parse(fs.readFileSync(path.join(root,'vault_rag/locales/'+locale+'.json'),'utf8'));
  const server=await fixture('attachment_workspace','LEAFLOOM_ATTACHMENT_TEST_PORT',{
    LEAFLOOM_STANDALONE_TEST:'1', LEAFLOOM_ATTACHMENT_MODE_TEST:'1',
    LEAFLOOM_AUTO_UPLOAD_TEST:'1', LEAFLOOM_TEST_LOCALE:locale,
  });
  const ctx=await browser.newContext({baseURL:server.ui,viewport:{width,height:width<500?844:960}});
  const page=await ctx.newPage(), errors=[], changes=[];
  const shot=async state=>{
    await page.evaluate(()=>document.fonts.ready);
    await page.waitForTimeout(200);
    const file=locale+'-'+width+'-'+state+'.png';
    const overflow=await page.evaluate(()=>Math.max(0,document.documentElement.scrollWidth-innerWidth));
    await page.screenshot({path:path.join(out,file),animations:'disabled'});
    assert.equal(overflow,0,file);
    captures.push({file,overflow});
  };
  page.setDefaultTimeout(15000);
  page.on('pageerror',e=>errors.push(e.message));
  page.on('request',req=>{
    if (req.method()==='POST' && /^\/api\/(design\/workspace|html-projects|design\/external\/enable)/.test(new URL(req.url()).pathname))
      changes.push(new URL(req.url()).pathname);
  });
  const get=async url=>{const r=await page.request.get(url);assert.ok(r.ok());return r.json();};
  let catalogPuts=0;
  const state=async()=>{
    // Catalog bootstrap can legitimately PUT library.json in the background.
    // Report it separately and reject all file writes or leaked project names.
    const {catalog,...result}=await get('/api/attachment-fixture/standalone');
    catalogPuts=catalog;
    assert.equal(result.leaked,false);
    return result;
  };
  try {
    await page.goto('/?view=design');
    const session=await get('/api/session');
    const setup=await page.request.post('/api/attachment-fixture/server',{headers:{'X-Vault-CSRF':session.csrf}});
    assert.ok(setup.ok());
    const initial=await state(), query='?'+new URLSearchParams({root:session.config.root});
    assert.equal(initial.registered,0);
    let chosen=initial.directory;
    await page.route('**/api/choose-directory',route=>route.fulfill({json:{path:chosen}}));
    const open=page.locator('.design-home-actions button').first();
    await open.focus();
    await Promise.all([
      page.waitForResponse(r=>r.url().endsWith('/api/design/external')&&r.ok()),
      open.press('Enter'),
    ]);
    await page.locator('.dw-readonly-banner').waitFor();
    await page.locator('.dw-canvas iframe').waitFor();
    await page.frameLocator('.dw-canvas iframe').getByText('Field Studio',{exact:true}).first().waitFor();
    assert.equal(await page.locator('.dw-project-identity strong').innerText(),'Field Studio');
    assert.equal(await page.locator('.design-project-select').count(),0);
    assert.ok(await page.getByText(labels['design.standalone'],{exact:true}).isVisible());
    await shot('open');
    await page.locator('.dw-project-identity button').first().click();
    await open.waitFor();
    assert.equal(await page.locator('.design-project-home').getByText('Field Studio',{exact:true}).count(),0);
    assert.deepEqual((await get('/api/design/projects')).projects,[]);
    assert.deepEqual((await get('/api/html-projects'+query)).projects,[]);
    assert.deepEqual((await get('/api/design/workspace')).meta,{});
    assert.deepEqual(changes,[]);
    assert.deepEqual(await state(),initial);
    await shot('home');
    if(locale==='zh-CN'&&width===1440) {
      const authorize=async()=>{
        await page.locator('.dw-readonly-banner button').click();
        await page.getByRole('dialog').getByRole('button',{name:'取消',exact:true}).click();
        assert.ok(await page.locator('.dw-readonly-banner').isVisible());
        await page.locator('.dw-readonly-banner button').click();
        const confirmed=page.waitForResponse(r=>r.url().endsWith('/api/design/external/enable'));
        await page.getByRole('dialog').getByRole('button',{name:'确认',exact:true}).click();
        assert.ok((await confirmed).ok());
        await page.locator('.dw-readonly-banner').waitFor({state:'hidden'});
      };
      await open.click();
      await authorize();
      const field=page.locator('.dw-inspector').getByLabel('页面名称',{exact:true});
      await field.fill('Revised cover');
      const saved=page.waitForResponse(r=>r.url().endsWith('/api/design/operations'));
      await field.blur();
      assert.ok((await saved).ok());
      await page.locator('.dw-save-status').filter({hasText:'已保存'}).waitFor();
      const doc=await get('/api/design/document?'+new URLSearchParams({root:session.config.root,directory:chosen}));
      assert.equal(doc.document.pages[0].name,'Revised cover');
      assert.equal(doc.document.id,'outside-doc');
      assert.equal(await page.evaluate(()=>Object.keys(localStorage).filter(key=>key.startsWith('leafloom-design-queue:')&&
        JSON.parse(key.split(':').slice(1).join(':'))[0]!==null).length),0);
      const image=await page.screenshot({clip:{x:0,y:0,width:64,height:48}});
      const thumbnail=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/design/external/image');
      thumbnail.catch(()=>{});
      const imported=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/design/assets');
      await page.locator('.design-workbench input[type="file"]').setInputFiles({
        name:'Poster.png',mimeType:'image/png',buffer:image,
      });
      assert.ok((await imported).ok());
      const response=await thumbnail;
      assert.equal(response.status(),200);
      assert.deepEqual(await response.body(),image);
      await page.locator('.dw-asset-main img').first().waitFor();
      await page.waitForFunction(()=>document.querySelector('.dw-asset-main img')?.naturalWidth>0);
      await page.locator('.dw-project-identity button').first().click();
      chosen=initial.legacy;
      await open.click();
      await page.locator('.design-studio-frame').waitFor();
      await authorize();
      await page.locator('.design-studio-frame').waitFor();
      assert.deepEqual(changes,['/api/design/external/enable','/api/design/external/enable']);
      assert.deepEqual(await state(),initial);
      await page.locator('.design-studio-left button').first().click();
      await open.waitFor();
    }
    await page.goto('/');
    if(width<500)await page.locator('.sidebar-toggle').first().click();
    await page.locator('.sidebar-tools button').first().click();
    await page.locator('.settings-nav nav button').nth(2).click();
    const panel=page.locator('#setting-attachment-automation');
    const action=key=>panel.getByRole('button',{name:labels[key],exact:true});
    await action('as.test').click();
    await panel.getByText(labels['ao.tested'],{exact:true}).waitFor();
    const reviewed=page.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/api/attachments/storage/automation'));
    await action('ao.preview').press('Enter');
    const response=await reviewed;
    assert.equal(response.status(),200);
    const review=await response.json();
    assert.deepEqual(review.paths,['_attachments/Coast.png']);
    assert.deepEqual(review.folders,[]);
    await action('ao.enable').waitFor();
    await panel.locator('.ao-review summary').first().click();
    await panel.getByText('_attachments/Coast.png',{exact:true}).waitFor();
    await shot('preview');
    const final=await state();
    assert.equal((await get('/api/attachments/storage/automation'+query)).enabled,false);
    assert.deepEqual(final,initial);
    assert.equal(final.puts,0);assert.equal(final.saved,false);assert.equal(final.registry,false);
    assert.deepEqual(errors,[]);
    checks.push({locale,width,paths:review.paths,registered:final.registered,puts:final.puts,catalogPuts,errors});
  } catch(error) {
    await page.screenshot({path:path.join(out,'failed.png')}).catch(()=>{});
    console.error(errors,await page.locator('body').innerText().then(t=>t.slice(-320)).catch(()=>''));
    throw error;
  } finally {await ctx.close();await server.close();}
}

(async()=>{
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH,headless:true});
  try {
    for(const args of [['zh-CN',1440],['zh-CN',390],['en',1280],['ja',390]])await run(browser,...args);
    fs.writeFileSync(path.join(out,'report.json'),JSON.stringify({captures,checks},null,2));
    console.log(captures.length,'standalone screenshots;',checks.length,'isolated sessions, zero registrations or original PUTs');
  } finally {await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
