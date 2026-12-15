// Direct settings checks in a disposable vault. No connection changes, installations or writes.
'use strict';
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const {fixture,root}=require('./render_fixture.cjs');
const {chromium}=require('../desktop/node_modules/playwright-core');
const out=path.join(root,'.cache/render-audit/settings-extras');
fs.mkdirSync(out,{recursive:true});
(async()=>{
 const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH,headless:true,args:['--no-proxy-server']});
 const report=[];
 try {
  for(const [locale,width] of [['en',1440],['en',320],['zh-CN',390],['ja',390]]){
   const backend=await fixture('attachment_workspace','LEAFLOOM_ATTACHMENT_TEST_PORT',
     {LEAFLOOM_TEST_LOCALE:locale,LEAFLOOM_ATTACHMENT_MODE_TEST:'1',LEAFLOOM_TOOLS_DESIGN:'1',LEAFLOOM_RENDER_AUDIT:'1'});
   const page=await browser.newPage({baseURL:backend.ui,viewport:{width,height:width===1440?960:844},locale});
   page.setDefaultTimeout(12000);
   try {
    const localeStrings=JSON.parse(fs.readFileSync(path.join(root,'vault_rag/locales',locale+'.json'),'utf8'));
    const t=k=>localeStrings[k]||k;
    const errors=[];
    const mutations=[];
    page.on('pageerror',e=>errors.push(String(e).split('\n')[0]));
    page.on('console',e=>{if(e.type()==='error')errors.push(e.text());});
    await page.goto('/');
    await page.locator('.home-shortcuts').first().waitFor();
    if(width<700) await page.locator('.sidebar-toggle').first().click();
    await page.locator('.sidebar-tools button').first().click();
    page.on('response',r=>{if(r.status()>=400)errors.push([new URL(r.url()).pathname,r.status()]);});
    const select=async index=>{
       const nav=page.locator('.settings-nav nav button').nth(index);
       if(width<700 && !await nav.isVisible())await page.locator('.settings-back').click();
       await nav.click();
    };
    const shot=async state=>{
       const file=locale+'-'+width+'-'+state+'.png';
       const {overflow,clips}=await page.evaluate(()=>{
         const area=document.querySelector('.settings-scroll');
         return {overflow:Math.max(0,area.scrollWidth-area.clientWidth,document.documentElement.scrollWidth-innerWidth),
              clips:[...document.querySelectorAll('.settings-fields button,.settings-fields summary,.settings-fields code')]
                .filter(e=>e.clientWidth&&e.scrollWidth>e.clientWidth+2).map(e=>e.tagName)};
       });
       assert.deepEqual([overflow,clips,errors],[0,[],[]],file);
       await page.screenshot({path:path.join(out,file),animations:'disabled'});
       report.push({file,overflow,clips,errors:[...errors]});
    };
    await select(0);
    page.on('request',r=>{if(r.method()==='POST'&&/\/api\/(config|restore|trash\/clear|skills\/leafloom\/install|mcp)/.test(r.url()))mutations.push(r.url().split('/api/')[1].split('?')[0]);});
    const pathInput=page.locator('#setting-root input').first();
    const current=await pathInput.inputValue();
    await pathInput.fill('/demo/Shared research');
    await shot('unsaved-folder');
    await page.locator('#setting-root .draft-path button').press('Enter');
    assert.equal(await pathInput.inputValue(),current);
    await select(1);
    await page.locator('#setting-mcp input').first().waitFor();
    await shot('permissions');
    await select(3);
    await page.locator('#setting-templates input').first().fill('My templates');
    await shot('templates');
    await page.locator('#setting-templates button').first().press('Enter');
    await select(5);
    const skill=page.locator('.skill-location summary');
    await skill.waitFor();
    assert.equal(await skill.innerText(),t('ui.installLocation'));
    await shot('skill');
    await select(6);
    await page.locator('.settings-record-tabs button').nth(1).click();
    const version=page.locator('.record-filter input');
    await version.fill('Notes/Unlisted original.md');
    await version.press('Enter');
    await page.getByText(t('ui.noVersions'),{exact:true}).waitFor();
    await shot('history-miss');
    await page.locator('.record-filter [type=button]').press('Enter');
    await page.locator('.record-filter [type=button]').waitFor({state:'detached'});
    assert.equal(await version.inputValue(),'');
    await select(7);
    await page.locator('#setting-trash .setting-empty').waitFor();
    await shot('trash-empty');
    assert.deepEqual(mutations,[]);
    assert.deepEqual(errors,[]);
    console.log(locale,width,'6 states checked');
   }finally{await page.close();await backend.close();}
  }
 }finally{await browser.close();}
 fs.writeFileSync(path.join(out,'report.json'),JSON.stringify({checks:report,failures:[]},null,2));
 console.log(report.length,'extra settings states checked.');
})().catch(e=>{console.error(e);process.exitCode=1});
