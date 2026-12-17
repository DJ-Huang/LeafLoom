// Navigate from real entry points. The optional baseline is an isolated,
// already built checkout, never an installed application or personal vault.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require('../desktop/node_modules/playwright-core');
const {root} = require('./render_fixture.cjs');
const old = process.env.LEAFLOOM_SETUP_BASE;
const build = old ? path.resolve(old) : root;
const {fixture} = require(path.join(build, 'tests/render_fixture.cjs'));
const out = path.join(root, '.cache/render-audit', old ? 'setup-before' : 'setup');
fs.mkdirSync(out,{recursive:true});
const captures = [], checks = [];
async function run(browser, locale, width, count) {
  const labels = JSON.parse(fs.readFileSync(path.join(build,'vault_rag/locales/'+locale+'.json'),'utf8'));
  const server = await fixture('attachment_workspace','LEAFLOOM_ATTACHMENT_TEST_PORT',{
    LEAFLOOM_SCOPE_REVIEW_TEST:'1', LEAFLOOM_ATTACHMENT_MODE_TEST:'1', LEAFLOOM_AUTO_UPLOAD_TEST:count?'1':'0', LEAFLOOM_TEST_LOCALE:locale,
  });
  const height = width<500 ? 844 : 960;
  const ctx = await browser.newContext({baseURL:server.ui,timezoneId:'Asia/Shanghai',viewport:{width,height}});
  const page = await ctx.newPage(), errors = [], actions = [];
  page.setDefaultTimeout(15000);
  page.on('pageerror',e=>errors.push(e.message));
  page.on('request',r=>{
    if (r.method()==='POST' && new URL(r.url()).pathname==='/api/attachments/storage/automation')
      actions.push(r.postDataJSON().action);
  });
  const panel=page.locator('#setting-attachment-automation');
  const action=key=>panel.getByRole('button',{name:labels[key],exact:true});
  const shot=async state=>{
    await page.evaluate(()=>document.fonts.ready);
    await page.waitForTimeout(160);
    const file=locale+'-'+width+'-'+count+'-'+state+'.png';
    const layout=await page.evaluate(()=>{
      const area=document.querySelector('.settings-main');
      const visible=Array.from(area.querySelectorAll('button,textarea,summary,.ao-panel,.ao-review,.ao-hero')).filter(e=>e.getClientRects().length);
      return {overflow:Math.max(0,document.documentElement.scrollWidth-innerWidth,area.scrollWidth-area.clientWidth),
        clipped:visible.filter(e=>e.scrollWidth>e.clientWidth+3&&e.tagName!=='TEXTAREA').map(e=>e.className)};
    });
    await page.screenshot({path:path.join(out,file),animations:'disabled'});
    if(!old){assert.equal(layout.overflow,0,file);assert.deepEqual(layout.clipped,[],file);}
    captures.push({file,...layout});
  };
  try {
    await page.goto('/');
    const session=await (await page.request.get('/api/session')).json();
    const result=await page.request.post('/api/attachment-fixture/server',{headers:{'X-Vault-CSRF':session.csrf}});
    assert.ok(result.ok());
    const endpoint='/api/attachments/storage/automation?'+new URLSearchParams({root:session.config.root});
    const status=async()=> (await page.request.get(endpoint)).json();
    await page.reload();
    if(width<500)await page.locator('.sidebar-toggle').first().click();
    await page.locator('.sidebar-tools button').first().click();
    await page.locator('.settings-nav nav button').nth(2).click();
    await action('ao.preview').waitFor();
    await shot('settings');
    if(old) {
      await panel.locator('.ao-stack textarea').fill('Missing');
      await action('ao.preview').click();
      await panel.getByRole('alert').waitFor();
      await panel.evaluate(el=>el.scrollIntoView({block:'center'}));
      await shot('invalid-folder');
      return;
    }
    const cta=await action('ao.preview').boundingBox();
    assert.ok(cta && cta.y>0 && cta.y+cta.height<height,'enable must be above the fold');
    assert.equal(await panel.locator('textarea').isVisible(),false);
    await action('as.test').click();
    await panel.getByText(labels['ao.tested'],{exact:true}).waitFor();
    await panel.locator('.ao-folders summary').click();
    await panel.locator('.ao-stack textarea').fill('Campaign\nMissing');
    await action('ao.preview').click();
    await panel.getByText(labels['ao.error.folder'].replace('{line}','2'),{exact:true}).waitFor();
    assert.equal((await status()).enabled,false);
    assert.equal(await panel.locator('.ao-review').count(),0);
    await panel.locator('.ao-error').evaluate(el=>el.scrollIntoView({block:'center'}));
    await shot('invalid-folder');
    await action('ao.clear').click();
    assert.equal(await panel.locator('textarea').inputValue(),'');
    const dependency=async mode=>assert.ok((await page.request.post(
      '/api/attachment-fixture/dependency/'+mode,{headers:{'X-Vault-CSRF':session.csrf}})).ok());
    await dependency('bad');
    await action('ao.preview').focus();
    await page.keyboard.press('Enter');
    await panel.getByText(labels['ao.error.project'],{exact:true}).waitFor();
    await panel.getByText('Demo/index.html',{exact:true}).waitFor();
    assert.equal((await status()).enabled,false);
    assert.equal(await panel.locator('.ao-review').count(),0);
    await shot('project');
    await dependency('good');
    await action('ao.retry').focus();
    await page.keyboard.press('Enter');
    await action('ao.enable').waitFor();
    assert.equal((await status()).enabled,false);
    assert.deepEqual(actions,['preview','preview','preview']);
    assert.equal(await panel.getByRole('checkbox').count(),count+1);
    for(const check of await panel.getByRole('checkbox').all()) assert.equal(await check.isChecked(),false);
    if(!count) await panel.getByText(labels['ao.empty'],{exact:true}).waitFor();
    await panel.locator('.ao-review').evaluate(el=>el.scrollIntoView({block:'center'}));
    await shot('confirm');
    await action('ao.enable').click();
    await action('ao.stop').waitFor();
    const enabled=await status();
    assert.equal(enabled.enabled,true);
    assert.equal(enabled.cleanup,false);
    assert.deepEqual(enabled.folders,[]);
    assert.deepEqual(enabled.counts,count?{excluded:1}:{});
    assert.deepEqual(actions,['preview','preview','preview','enable']);
    await panel.evaluate(el=>el.scrollIntoView({block:'start'}));
    await shot('enabled');
    const diagnosis=panel.locator('.ao-diagnosis');
    await diagnosis.locator('summary').click();
    await diagnosis.getByRole('textbox',{name:labels['ao.diagnosisPath'],exact:true}).fill('_attachments/nonexistent.png');
    await diagnosis.getByRole('button',{name:labels['ao.diagnosisCheck'],exact:true}).click();
    await diagnosis.getByText(labels['ao.diagnosis.missing'],{exact:true}).waitFor();
    assert.equal((await status()).enabled,true);
    assert.equal(actions.at(-1),'diagnose');
    await diagnosis.scrollIntoViewIfNeeded();
    await shot('diagnosis');
    await action('ao.stop').click();
    await action('ao.preview').waitFor();
    await page.goto('/?view=downloads');
    await page.locator('.dl-originals').focus();
    await page.keyboard.press('Enter');
    await action('ao.preview').waitFor();
    await page.waitForFunction(()=>document.activeElement?.matches('[data-original-entry]'));
    assert.equal((await status()).enabled,false);
    assert.deepEqual(errors,[]);
    checks.push({locale,width,count,actions,errors});
  } catch(error) {
    await page.screenshot({path:path.join(out,'failed.png')}).catch(()=>{});
    console.error('Unexpected setup state',await panel.innerText({timeout:500}).catch(()=>''));throw error;
  } finally {await ctx.close();await server.close();}
}
(async()=>{
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH,headless:true});
  try{
    const cases=[['zh-CN',1440,1],['zh-CN',390,0],['en',1280,0],['ja',390,1]];
    for(const [l,w,c] of old?cases.slice(0,2):cases)await run(browser,l,w,c);
    fs.writeFileSync(path.join(out,'report.json'),JSON.stringify({captures,checks},null,2));
    console.log(captures.length,'upload setup screenshots; checks passed');
  } finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
