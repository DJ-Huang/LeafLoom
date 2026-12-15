// Real HTTP transfers with two independent gates and an actual service restart.
// No status interception, injected DOM, installed profiles or live credentials.
'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {spawn}=require('node:child_process');
const {chromium}=require('../desktop/node_modules/playwright-core');
const {root,python,port}=require('./render_fixture.cjs');
const out=path.join(root,'.cache/render-audit/progress');
fs.mkdirSync(out,{recursive:true});
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const report={captures:[],checks:[]};

async function run(browser, locale, width) {
  const labels=JSON.parse(fs.readFileSync(path.join(root,'vault_rag/locales',locale+'.json'),'utf8'));
  const number=await port();
  assert.notEqual(number,18080);
  const baseURL='http://127.0.0.1:'+number;
  const fixture=spawn(python,['-u','tests/attachment_progress_server.py'],{cwd:root,env:{
    ...process.env,LEAFLOOM_ATTACHMENT_TEST_PORT:String(number),LEAFLOOM_TEST_LOCALE:locale},
    stdio:['pipe','pipe','inherit']});
  let logs='',page,context;
  fixture.stdout.on('data',buf=>logs+=buf);
  const errors=[];
  let polls=0;
  const event=async type=>{
    for(let i=0;i<160;i++){
      const row=logs.split('\n').find(s=>s.startsWith('{"event": "'+type+'"')&&s.endsWith('}'));
      if(row)return JSON.parse(row);
      if(fixture.exitCode!==null)break;
      await delay(90);
    }
    throw Error('Supervisor missing '+type);
  };
  const command=cmd=>fixture.stdin.write(cmd+'\n');
  const ui=async()=>{
    for(let i=0;i<260;i++){
      if(await fetch(baseURL,{signal:AbortSignal.timeout(900)}).then(r=>r.ok,()=>false))break;
      if(i===259)throw Error('Service unavailable');
      await delay(90);
    }
    context=await browser.newContext({baseURL, viewport:{width,height:width<500?844:960},timezoneId:'Asia/Shanghai'});
    page=await context.newPage();
    page.setDefaultTimeout(20000);
    page.on('pageerror',error=>errors.push(error.message));
    page.on('request',request=>{
      if(request.method()==='GET'&&new URL(request.url()).pathname==='/api/attachments/storage/automation')polls++;
    });
    await page.goto('/?view=attachments');
    await page.locator('.aw-sync-button').waitFor();
  };
  const click=async()=>{await page.locator('.aw-sync-button').focus();await page.keyboard.press('Enter');};
  const section=()=>page.locator('.aw-original-queue');
  const status=async()=>{
    const session=await (await page.request.get('/api/session')).json();
    return (await page.request.get('/api/attachments/storage/automation?'+new URLSearchParams({root:session.config.root}))).json();
  };
  const snap=async state=>{
    await page.evaluate(()=>document.fonts.ready);
    await delay(130);
    const file=locale+'-'+width+'-'+state+'.png';
    const layout=await page.evaluate(()=>{
      const box=document.querySelector('.aw-sync-button').getBoundingClientRect();
      const cells=[...document.querySelectorAll('.aw-sync-button,.aw-sync-button span,.aw-original-queue,.aw-original-queue dl,.aw-original-queue li')];
      return {overflow:Math.max(0,document.documentElement.scrollWidth-innerWidth,box.right-innerWidth),
        clipped:cells.filter(e=>e.scrollWidth>e.clientWidth+2).map(e=>e.className)};
    });
    await page.screenshot({path:path.join(out,file),animations:'disabled'});
    assert.equal(layout.overflow,0,file);
    assert.deepEqual(layout.clipped,[],file);
    report.captures.push({file,...layout});
  };
  try {
    const native=await event('started');
    await ui();
    const label=()=>page.locator('.aw-sync-button .op-label');
    await label().filter({hasText:labels['op.off']}).waitFor();
    assert.equal((await status()).enabled,false);
    const before=polls;
    await delay(1200);
    assert.equal(polls,before,'No rapid idle polling');
    const prepare=page.getByRole('button',{name:labels['aw.initialize'],exact:true});
    await prepare.click();
    await page.locator('.aw-card').nth(1).waitFor();
    await snap('disabled');
    await click();
    await section().getByRole('button',{name:labels['op.settings']}).click();
    const panel=page.locator('#setting-attachment-automation');
    const action=key=>panel.getByRole('button',{name:labels[key],exact:true});
    await action('ao.preview').click();
    const boxes=panel.getByRole('checkbox');
    await boxes.first().check();
    assert.equal(await boxes.last().isChecked(),false);
    await action('ao.enable').click();
    await action('ao.stop').waitFor();
    await page.goto('/?view=attachments');
    const meter=()=>page.locator('.aw-sync-button progress');
    await meter().locator('xpath=self::*[@max="2" and @value="0"]').waitFor();
    await click();
    await section().locator('.op-current').filter({hasText:labels['op.verifying']}).waitFor();
    assert.match(await section().innerText(),/Atlas\.zip/);
    const first=await status();
    assert.deepEqual([first.progress.verified,first.progress.total],[0,2]);
    await snap('verifying-first');
    await page.keyboard.press('Escape');
    command('first');
    await meter().locator('xpath=self::*[@max="2" and @value="1"]').waitFor();
    await page.locator('.aw-card').nth(1).waitFor();
    await snap('one-of-two');
    await click();
    await section().locator('.op-current').filter({hasText:labels['op.uploading']}).waitFor();
    assert.match(await section().innerText(),/Frames\.zip/);
    await snap('uploading-second');
    command('second');
    await section().getByRole('button',{name:labels['op.retryNow']}).waitFor();
    const interrupted=await status();
    assert.equal(interrupted.counts.retry,1);
    assert.equal(interrupted.progress.verified,1);
    assert.equal(interrupted.progress.total,2);
    await snap('retry');
    await context.close();
    command('restart');
    const restarted=await event('restarted');
    assert.notEqual(native.pid,restarted.pid);
    await ui();
    await click();
    const retry=section().getByRole('button',{name:labels['op.retryNow']});
    await retry.waitFor();
    const after=await status();
    assert.equal(after.progress.verified,1);
    assert.equal(after.progress.total,2);
    await retry.click();
    await section().locator('.op-current').filter({hasText:labels['op.verifying']}).waitFor();
    await snap('resuming');
    command('resume');
    await label().filter({hasText:labels['op.complete'].replace('{count}','2')}).waitFor();
    const final=await status();
    assert.deepEqual(final.counts,{retained:2});
    assert.equal(final.progress.verified,2);
    assert.equal(final.progress.total,2);
    command('facts');
    const server=await event('facts');
    assert.deepEqual(server,{event:'facts',puts:2,remote:2,same:true,failure_injected:true});
    await page.keyboard.press('Escape');
    await snap('complete');
    assert.deepEqual(errors,[]);
    report.checks.push({locale,width,sizes:native.sizes,processReplaced:true,verified:[0,1,1,1,2],
      total:2,server,errors});
    console.log('Verified actual transfer progress and restart:',locale,width);
  } catch(error) {
    if(page&&!page.isClosed()){
      console.error('Toolbar:',await page.locator('.aw-sync-button').innerText({timeout:1000}).catch(()=>'absent'));
      console.error('Queue:',JSON.stringify(await status().catch(()=>null)).slice(0,750));
      await page.screenshot({path:path.join(out,'failed.png')}).catch(()=>{});
    }
    throw error;
  } finally {
    await context?.close();
    if(fixture.exitCode===null){
      command('stop');
      await new Promise(resolve=>fixture.once('exit',resolve));
    }
  }
}

(async()=>{
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH,headless:true,args:['--no-proxy-server']});
  try {
    for(const [locale,width] of [['zh-CN',1440],['zh-CN',390],['en',1280],['ja',390]]) {
      await run(browser,locale,width);
    }
    fs.writeFileSync(path.join(out,'report.json'),JSON.stringify(report,null,2));
  } finally {await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
