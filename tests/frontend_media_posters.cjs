// Real browser decoding and HTTP DAV, including a second app and browser
// without the source device's files, posters, manifest, cookies or caches.
'use strict';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {root, fixture} = require('./render_fixture.cjs');
const {chromium} = require('../desktop/node_modules/playwright-core');
const mp4 = process.env.LEAFLOOM_H264_TEST === '1';
const out = path.join(root, mp4 ? '.cache/render-audit/media-mp4' : '.cache/render-audit/media');
const labels = JSON.parse(fs.readFileSync(path.join(root,'vault_rag/locales/en.json'),'utf8'));
fs.mkdirSync(out,{recursive:true});
const report = {captures:[], originals:[]};
const errors = [];
const shot = async (page,file) => {
  await page.screenshot({path:path.join(out,file),animations:'disabled'});
  report.captures.push({file});
};
const read = async request => {
  const response = await request;
  assert.equal(response.status(),200,(await response.text()).slice(0,240));
  return response.json();
};
async function record(mimeType) {
  const canvas = document.createElement('canvas');
  canvas.width=432;canvas.height=240;
  const paint = canvas.getContext('2d'), stream=canvas.captureStream(10);
  const recorder = new MediaRecorder(stream,{mimeType});
  const chunks = [];
  recorder.ondataavailable = e=>chunks.push(e.data);
  const done = new Promise(resolve=>recorder.onstop=resolve);
  recorder.start();
  for(let i=0;i<12;i++){
    paint.fillStyle='#cce7e3';paint.fillRect(0,0,432,240);
    paint.fillStyle='#f6b667';paint.beginPath();paint.arc(289+i,88,44,0,Math.PI*2);paint.fill();
    paint.fillStyle='#326552';paint.fillRect(0,157,432,83);
    paint.fillStyle='#7ea296';paint.fillRect(0,157+i,432,8);
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  recorder.stop(); await done; stream.getTracks().forEach(track=>track.stop());
  return btoa(String.fromCharCode(...new Uint8Array(await new Blob(chunks).arrayBuffer())));
}

async function main() {
  const server=await fixture('attachment_media','LEAFLOOM_ATTACHMENT_TEST_PORT');
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH,headless:true,args:['--no-proxy-server']});
  const ctx=await browser.newContext({baseURL:server.ui,viewport:{width:1380,height:950}});
  const page=await ctx.newPage();
  page.setDefaultTimeout(18000);
  page.on('pageerror',error=>errors.push(error.message));
  page.on('console',msg=>{if(msg.type()==='error')console.error(msg.text().slice(0,220));});
  try {
    await page.goto('/');
    const session=await read(page.request.get('/api/session'));
    const headers={'X-Vault-CSRF':session.csrf};
    const post=(path, data)=>read(page.request.post('/api/media-fixture/'+path,{headers,data,timeout:60000}));
    const facts=()=>read(page.request.get('/api/media-fixture'));
    const {names,sha256}=await post('seed', Buffer.from(await page.evaluate(record,mp4?'video/mp4;codecs=avc1.42E01E':'video/webm;codecs=vp8'),'base64'));
    await page.reload();
    await page.locator('.sidebar-tools button').first().click();
    await page.locator('.settings-nav nav button').nth(2).click();
    const panel=page.locator('#setting-attachment-automation');
    const action=key=>panel.getByRole('button',{name:labels[key],exact:true});
    await action('ao.preview').click();
    await panel.locator('.ao-review summary').click();
    assert.deepEqual((await panel.locator('.ao-review textarea').inputValue()).split('\n').sort(),[...names].sort());
    for(const check of await panel.getByRole('checkbox').all()){
      assert.equal(await check.isChecked(),false);
      await check.check();
    }
    await action('ao.enableRelease').click();
    await action('ao.stop').waitFor();
    const uploaded=await post('tick');
    assert.deepEqual(uploaded.counts,{retained:3},JSON.stringify(uploaded));
    assert.ok(uploaded.aliases.every(Boolean));
    assert.equal(uploaded.posters,0);
    const waiting=await post('tick?expire=true');
    assert.ok(waiting.aliases.every(Boolean));
    let done;
    for(let i=0;i<160;i++){
      done=await facts();
      if(done.posters===3||done.reasons.includes('unsupportedPreview')) break;
      await page.waitForTimeout(160);
    }
    assert.equal(done.posters,3,JSON.stringify(done));
    assert.ok(done.aliases.every(Boolean));
    const released=await post('tick');
    assert.deepEqual(released.counts,{released:3},JSON.stringify(released));
    assert.equal(released.server_ranges.length,6);
    assert.ok(released.note_unchanged && !released.aliases.some(Boolean));
    assert.equal(released.cache+released.ranges,0);
    report.released=released;
    const root=session.config.root;
    for (const name of names) {
      const poster=await page.request.get('/api/attachments/thumbnail?'+new URLSearchParams({root,path:name}));
      assert.equal(poster.status(),200);
      assert.equal(poster.headers()['content-type'],'image/webp');
      assert.ok((await poster.body()).length<128*1024);
    }
    await page.goto('/?view=attachments');
    const init=page.getByRole('button',{name:'Prepare local catalog',exact:true});
    await page.locator('.aw-card').first().or(init).first().waitFor();
    if(await init.isVisible()) await init.click();
    await page.waitForFunction(()=>[...document.querySelectorAll('.aw-card img')].filter(el=>el.complete&&el.naturalWidth>0&&el.naturalWidth<=256).length===3);
    await shot(page,'media-grid.png');
    assert.deepEqual((await facts()).aliases,[false,false,false]);
    const target=await post('restore');
    assert.match(target.ui,/^http:\/\/127\.0\.0\.1:\d+$/);
    assert.notEqual(server.ui,target.ui);
    report.before=target.before;
    assert.deepEqual(target.before.aliases,[false,false,false]);
    assert.ok(target.before.note_unchanged&&target.before.mapping_preserved);
    assert.equal(target.before.cache+target.before.ranges+target.before.posters,0);
    const clean=await browser.newContext({baseURL:target.ui,viewport:{width:1320,height:910}});
    const restored=await clean.newPage();
    restored.on('pageerror',error=>errors.push(error.message));
    await restored.goto('/?note=note.md');
    const current=await read(restored.request.get('/api/session'));
    const cold=()=>read(restored.request.get('/api/media-fixture'));
    assert.notEqual(current.config.root,root);
    for (const name of names) {
      await restored.goto('/?note=note.md');
      const title=path.parse(name).name;
      const link=restored.locator('.rich-prose a').filter({hasText:title});
      assert.equal(await link.getAttribute('href'),name);
      assert.equal((await cold()).aliases[names.indexOf(name)],false);
      const resolution=restored.waitForResponse(r=>new URL(r.url()).pathname==='/api/resolve');
      await link.click({modifiers:['Control']});
      assert.deepEqual((await (await resolution).json()).candidates,[name]);
      const media='/api/media?'+new URLSearchParams({root:current.config.root,path:name});
      if(!name.endsWith('.pdf')){
        await restored.waitForFunction(()=>document.querySelector('.media-view video')?.videoWidth===432);
        await restored.locator('.media-view video').evaluate(async el=>{await el.play();el.pause();});
        await shot(restored,title+'-original.png');
      } else {
        await restored.locator('.media-view iframe, .media-view .pdf-unavailable').first().waitFor();
      }
      const tail=await restored.request.get(media,{headers:{Range:'bytes=-4096'}});
      assert.equal(tail.status(),206);
      const whole=await restored.request.get(media,{timeout:60000});
      assert.equal(whole.status(),200);
      const bytes=await whole.body();
      assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'),sha256[name]);
      assert.deepEqual(await tail.body(),bytes.subarray(-4096));
      report.originals.push({name,size:bytes.length,sha256:sha256[name],full:whole.status(),tail:tail.status()});
      await whole.dispose();
    }
    report.after=await cold();
    assert.ok(report.after.media_ranges.length>=8);
    assert.ok(report.after.note_unchanged&&report.after.mapping_preserved);
    assert.deepEqual(report.after.aliases,[true,false,true]);
    assert.deepEqual(errors,[]);
    fs.writeFileSync(path.join(out,'report.json'),JSON.stringify(report,null,2));
    console.log('Three media originals verified; persistent grid posters and independent cold restore passed.');
    await clean.close();
  } catch(error) {
    await page.screenshot({path:path.join(out,'failed.png')}).catch(()=>{});
    console.error('Fixture state:',await read(page.request.get('/api/media-fixture')).catch(()=>null));
    throw error;
  } finally {
    await browser.close();await server.close();
  }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
