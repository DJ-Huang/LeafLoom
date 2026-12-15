// Focused first-run and keyboard flows, complementing the full route matrix.
// This script uses an isolated loopback vault and never opens an external page.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require('../desktop/node_modules/playwright-core');
const {fixture,root} = require('./render_fixture.cjs');
const out = path.join(root,'.cache/render-audit/tasks');
fs.mkdirSync(out,{recursive:true});
const checks = [];
async function visit(browser,locale,width) {
  const server = await fixture('attachment_workspace','LEAFLOOM_ATTACHMENT_TEST_PORT',{
    LEAFLOOM_TEST_LOCALE:locale, LEAFLOOM_TOOLS_DESIGN:'1', LEAFLOOM_RENDER_AUDIT:'1',
    LEAFLOOM_ATTACHMENT_MODE_TEST:'1',
  });
  const height = width<600 ? 844 : 960;
  const page = await browser.newPage({baseURL:server.ui,viewport:{width,height},timezoneId:'Asia/Shanghai',
    reducedMotion:'reduce',locale});
  const labels=JSON.parse(fs.readFileSync(path.join(root,'vault_rag/locales',locale+'.json'),'utf8'));
  const events=[];
  let requests=0;
  page.setDefaultTimeout(14000);
  page.on('pageerror',e=>events.push(e.message));
  page.on('console',m=>{if(m.type()==='error')events.push(m.text());});
  page.on('response',r=>{if(r.status()>=400)events.push([new URL(r.url()).pathname,r.status()]);});
  page.on('request',r=>{if(new URL(r.url()).pathname==='/api/tree')requests++;});
  const loc=s=>page.locator(s).first();
  const go=async (url,selector)=>{
    await page.goto('/'+url);
    await loc(selector).waitFor();
  };
  const press=async(selector,key='Enter')=>{
    await loc(selector).focus();
    await page.keyboard.press(key);
  };
  const shot=async (name,selector)=>{
    await loc(selector).waitFor();
    await page.evaluate(()=>document.fonts.ready);
    await page.waitForTimeout(130);
    const file=locale+'-'+width+'-'+name+'.png';
    const record=await loc(selector).evaluate(marker=>{
      const nodes=[...document.querySelectorAll(
        '.home-lookup,.folder-filters,.folder-actions,.cal-actions,.cal-navigation,.cal-mode,.design-home-filter,.design-home-filter [role=tablist],.web-open-choices,.task-empty,.aw-toolbar,.aw-header-actions,.settings-main,.ai-composer-actions,.ai-connection-help,.file-task-links,.upload-area')];
      const visible=nodes.filter(n=>n.clientWidth && n.getClientRects().length);
      const box=marker.getBoundingClientRect();
      return {overflow:Math.max(0,document.documentElement.scrollWidth-innerWidth),
        offscreen:box.x>innerWidth || box.right<=0 || box.y>=innerHeight || box.bottom<=0,
        clipped:visible.filter(n=>n.scrollWidth>n.clientWidth+2).map(n=>n.className||n.getAttribute('role'))};
    });
    await page.screenshot({path:path.join(out,file),animations:'disabled'});
    assert.equal(record.overflow,0,file);
    assert.equal(record.offscreen,false,file);
    assert.deepEqual(record.clipped,[],file);
    assert.deepEqual(events,[],file);
    checks.push({file,...record});
  };
  try {
    await go('','.home-file-lookup');
    await shot('home','.home-file-lookup');
    await press('.home-file-lookup');
    await loc('.quick-search-input input').waitFor();
    await page.keyboard.press('Escape');
    await press('.recent-empty button');
    await loc('.folder-entries').waitFor();
    await go('','.home-file-lookup');
    if(width<600)await press('.sidebar-toggle');
    await page.waitForFunction(label=>document.querySelector('#index-status-text')?.textContent===label,labels['ui.indexPending']);
    await press('.file-tools-entry');
    const destination=loc('.file-tools-dialog .setting-group input');
    await destination.fill('Notes');
    await press('.file-task-links button:nth-child(2)');
    assert.ok(await loc('#setting-upload button').evaluate(button=>document.activeElement===button));
    await shot('import','.file-tools-dialog #setting-upload button');
    assert.equal(await loc('.file-target bdi').textContent(),'Notes');
    const header=await loc('.file-tools-dialog > header').boundingBox();
    const picker=await loc('#setting-upload button').boundingBox();
    assert.ok(header.y>=0&&header.y+header.height<=picker.y&&picker.y+picker.height<=height,
      'file tools can still be closed while inspecting the destination');
    await press('.file-task-links button:first-child');
    assert.equal(await destination.inputValue(),'Notes');
    assert.ok(await loc('#setting-create select').evaluate(select=>document.activeElement===select));
    await page.keyboard.press('Escape');

    // Simulate discovery only. Any attempt to send a real question fails this test.
    let cli=false, providerReads=0;
    await page.route('**/api/ai/**',route=>{
      const request=route.request();
      if(request.method()!=='GET'){
        events.push('Unexpected AI write');
        return route.abort();
      }
      if(new URL(request.url()).pathname!=='/api/ai/providers')return route.continue();
      providerReads++;
      return route.fulfill({json:[{id:'codely',name:'Codely CLI',available:cli,connected:cli}]});
    });
    await go('','.home-file-lookup');
    await press('.ai-open-button');
    await loc('.ai-connection-help button').waitFor();
    const context=loc('.ai-composer-actions input');
    assert.ok(await context.isDisabled());
    assert.ok(!await context.isChecked());
    await shot('reconnect','.ai-connection-help button');
    const reads=providerReads;
    cli=true;
    await press('.ai-connection-help button');
    await loc('.ai-connection-help').waitFor({state:'hidden'});
    assert.ok(providerReads>reads);
    await press('.ai-heading button:last-child');
    await go('?folder=Notes','.folder-entry-link');
    const field=loc('.folder-filters input');
    const prior=requests;
    await field.fill('missing-demo-item');
    await shot('folder-empty','.folder-entries .task-empty');
    await press('.folder-entries .task-empty button');
    assert.ok(await field.evaluate(input=>document.activeElement===input));
    await field.fill('CREATIVE');
    assert.equal(await page.locator('.folder-entry-link').count(),1);
    assert.equal(requests,prior,'filtering scans the current list only');
    await shot('folder-match','.folder-entry-link');
    await field.press('Enter');
    await loc('.rich-prose').waitFor();
    await press('.ai-open-button');
    await loc('.ai-draft-actions button').waitFor();
    assert.ok(await context.isEnabled()&&await context.isChecked());
    await shot('note-prompts','.ai-draft-actions button');
    await press('.ai-draft-actions button');
    const composer=loc('.ai-composer textarea');
    assert.equal(await composer.inputValue(),labels['ui.noteSummary']);
    assert.ok(await composer.evaluate(input=>document.activeElement===input));
    await composer.fill('');
    await context.uncheck();
    assert.equal(await page.locator('.ai-draft-actions').count(),0);
    await press('.ai-heading button:last-child');
    await go('?view=knowledge','.knowledge-intro');
    await press('.knowledge-modes button:last-child');
    await loc('.knowledge-intro').getByText(labels['ui.estimateTitle'],{exact:true}).waitFor();
    await shot('estimate','.knowledge-intro');
    await press('.knowledge-intro button');
    await loc('#setting-scope').waitFor();
    await go('?view=web','.web-open-choices');
    await shot('web','.web-open-choices');
    await press('.web-open-choices button');
    await loc('dialog input').waitFor();
    await page.keyboard.press('Escape');
    await press('.web-open-choices button:last-child');
    await loc('.quick-search-input input').waitFor();
    await page.keyboard.press('Escape');
    await go('?view=design','.design-empty');
    await press('.design-home-filter [role=tab]','ArrowRight');
    assert.equal(await loc('.design-home-filter [role=tab]:nth-child(2)').getAttribute('aria-selected'),'true');
    await shot('favorites','.design-empty');
    await press('.design-empty button');
    const filter=loc('.design-home-filter input');
    await filter.fill('absent-project');
    await press('.design-empty button');
    assert.equal(await filter.inputValue(),'');
    assert.ok(await filter.evaluate(input=>document.activeElement===input));
    await press('.design-empty button');
    await loc('.design-create-modal').waitFor();
    await page.keyboard.press('Escape');
    await go('?view=calendar&date=2026-11-17','.cal-month');
    await press('.cal-navigation button:nth-of-type(2)');
    await loc('.cal-day[aria-pressed=true][aria-label="2026-12-01"]').waitFor();
    await shot('calendar-navigation','.cal-navigation');
    await press('.cal-day[aria-pressed=true]','ArrowRight');
    assert.equal(await page.evaluate(()=>document.activeElement.getAttribute('aria-label')),'2026-12-02');
    await page.keyboard.press('Enter');
    await loc('.cal-detail').waitFor();
    if(width<600){
      await page.waitForFunction(()=>document.activeElement?.matches('.cal-back'));
      await page.keyboard.press('Enter');
      await page.waitForFunction(()=>document.activeElement?.matches('.cal-day[aria-pressed=true]'));
    }
    await go('?view=attachments','.attachment-hub');
    const init=page.getByRole('button',{name:labels['aw.initialize'],exact:true});
    await init.or(loc('.aw-card')).first().waitFor();
    if(await init.isVisible())await init.click();
    await loc('.aw-card').waitFor();
    await page.locator('.aw-toolbar-right select').selectOption('size:desc');
    await shot('attachments','.aw-card');
    await press('.aw-header-actions .aw-overview-toggle');
    await loc('.aw-overview').waitFor();
    await page.keyboard.press('Escape');
    assert.deepEqual(events,[]);
  } catch(error) {
    console.error('Workspace task failed:',locale,width,events);
    await page.screenshot({path:path.join(out,'failed.png')}).catch(()=>{});
    throw error;
  } finally {
    await page.close();
    await server.close();
  }
}
(async()=>{
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH,headless:true});
  try{
    for(const [locale,width] of [['en',1440],['zh-CN',390],['ja',390],['en',320]])await visit(browser,locale,width);
    assert.equal(checks.length,44);
    fs.writeFileSync(path.join(out,'report.json'),JSON.stringify({checks},null,2));
    console.log(checks.length,'workspace interaction captures passed.');
  } finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
