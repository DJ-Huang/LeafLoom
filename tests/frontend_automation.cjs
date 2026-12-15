// Exercise the same authenticated settings screen that desktop and web users see.
// All files, server objects, credentials and browser profiles are disposable.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require('../desktop/node_modules/playwright-core');
const {root, fixture} = require('./render_fixture.cjs');
const out = path.join(root, '.cache/render-audit/automation');
fs.mkdirSync(out, {recursive:true});

async function run(browser, locale, width, rows) {
  const labels = JSON.parse(fs.readFileSync(path.join(root,'vault_rag/locales',locale+'.json'), 'utf8'));
  const server = await fixture('attachment_workspace', 'LEAFLOOM_ATTACHMENT_TEST_PORT', {
    LEAFLOOM_ATTACHMENT_MODE_TEST:'1', LEAFLOOM_AUTO_UPLOAD_TEST:'1', LEAFLOOM_TEST_LOCALE:locale,
  });
  const context = await browser.newContext({baseURL:server.ui, timezoneId:'Asia/Shanghai',viewport:{width,height:width<500?844:1000}});
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  page.on('console', msg => {if(msg.type()==='error') errors.push(msg.text());});
  const panel = page.locator('#setting-attachment-automation');
  const action = key => panel.getByRole('button', {name:labels[key],exact:true});
  const shot = async (name, marker) => {
    await marker.waitFor();
    await marker.evaluate(el => el.scrollIntoView({block:'center', behavior:'instant'}));
    await page.evaluate(()=>document.fonts.ready);
    await page.waitForTimeout(150);
    const data = await panel.evaluate(el => {
      const area = el.closest('.settings-main');
      const clips = [...el.querySelectorAll('button, .ao-bar, .ao-queue, .ao-review')].filter(node =>
        node.scrollWidth > node.clientWidth+2).map(node=>node.tagName);
      return {
        overflow: Math.max(0, document.documentElement.scrollWidth - innerWidth,
          area.scrollWidth - area.clientWidth, el.scrollWidth - el.clientWidth),
        clips,
      };
    });
    const file = locale+'-'+width+'-'+name+'.png';
    await page.screenshot({path:path.join(out,file),animations:'disabled'});
    assert.equal(data.overflow,0,file);
    assert.deepEqual(data.clips,[],file);
    assert.deepEqual(errors,[],file);
    rows.push({file,...data});
  };
  try {
    page.setDefaultTimeout(13000);
    await page.goto('/');
    const session = await (await page.request.get('/api/session')).json();
    const headers = {'X-Vault-CSRF': session.csrf};
    const setup = await page.request.post('/api/attachment-fixture/server', {headers});
    assert.equal(setup.status(),200);
    const endpoint = '/api/attachments/storage/automation?' + new URLSearchParams({root:session.config.root});
    const status = async () => (await page.request.get(endpoint)).json();
    assert.equal((await status()).enabled,false);
    await page.reload();
    if (width<500) await page.locator('.sidebar-toggle').first().click();
    await page.locator('.sidebar-tools button').first().click();
    await page.locator('.settings-nav nav button').nth(2).click();
    await action('ao.preview').waitFor();
    assert.equal(await panel.locator('.ao-stack textarea').isVisible(),false);
    await panel.locator('.ao-folders summary').click();
    await panel.locator('.ao-stack textarea').fill('Campaign');
    await action('ao.preview').focus();
    await page.keyboard.press('Enter');
    await panel.locator('.ao-review summary').click();
    assert.match(await panel.locator('.ao-review strong').innerText(), /Fictional NAS/);
    const candidates = await panel.locator('.ao-review textarea').inputValue();
    assert.deepEqual(candidates.split('\n').sort(), ['Campaign/Autumn collection.png','_attachments/Coast.png']);
    assert.equal((await status()).enabled,false);
    const checks = panel.getByRole('checkbox');
    assert.equal(await checks.count(),2);
    for(const item of await checks.all()) assert.equal(await item.isChecked(),false);
    await checks.first().check();
    await checks.last().check();
    assert.equal(await panel.getByRole('spinbutton').last().inputValue(),'30');
    await panel.getByRole('spinbutton').last().fill('0');
    assert.equal(await action('ao.enableRelease').isDisabled(),true);
    await panel.getByRole('spinbutton').last().fill('30');
    await shot('review', panel.locator('.ao-review'));
    // This opt-in run keeps both full copies; no actual user data is in scope.
    await checks.last().uncheck();
    await action('ao.enable').click();
    await action('ao.stop').waitFor();
    let state;
    for(let i=0; i<100; i++) {
      state = await status();
      if(state.counts.retained===2)break;
      await page.waitForTimeout(160);
    }
    assert.equal(state.cleanup,false);
    assert.deepEqual(state.counts,{retained:2});
    await panel.locator('dt').filter({hasText:labels['ao.state.retained']}).waitFor();
    await panel.locator('.ao-queue summary').click();
    await shot('queue', panel.locator('.ao-queue'));
    await action('ao.stop').click();
    await action('ao.preview').waitFor();
    assert.equal((await status()).enabled,false);
    await action('ao.preview').click();
    await action('ao.enable').waitFor();
    assert.equal(await panel.locator('.ao-review summary').count(),0);
    await page.goto('/?view=attachments');
    await page.locator('.aw-sync-button').click();
    const summary = page.locator('.aw-original-queue');
    await summary.getByText(labels['ao.off'], {exact:true}).waitFor();
    await summary.getByText(labels['sc.scopeHelp'], {exact:true}).waitFor();
    assert.match(await summary.innerText(), /2/);
    assert.deepEqual(errors,[]);
  } catch (error) {
    await page.screenshot({path:path.join(out,locale+'-'+width+'-failed.png')}).catch(()=>{});
    throw error;
  } finally {
    await context.close();
    await server.close();
  }
}

(async()=>{
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH,headless:true,args:['--no-proxy-server']});
  const report = [];
  try {
    for(const [locale, width] of [['zh-CN',1440],['zh-CN',390],['en',1440],['ja',390]]) {
      await run(browser,locale,width,report);
      console.log('Original automation settings:',locale,width);
    }
  } finally {
    fs.writeFileSync(path.join(out,'report.json'),JSON.stringify(report,null,2));
    await browser.close();
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
