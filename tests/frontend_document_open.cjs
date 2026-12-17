// Run against editor_ui_server.py with a production build and a disposable vault.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {chromium}=require('../desktop/node_modules/playwright-core');
const base=process.env.LEAFLOOM_EDITOR_TEST_URL||'http://127.0.0.1:18087';
if(new URL(base).hostname!=='127.0.0.1'||new URL(base).port==='18080')throw Error('Use the isolated editor fixture');
const note='Notes/Editor.md',imageCount=180;
const text='# Visible heading\n\nFirst visible text.\n\n![First](asset-0.png)\n\n'+
 Array.from({length:imageCount-1},(_,i)=>'## Section '+(i+1)+'\n\n'+('A longer paragraph with a code sample and a wiki link. `code` [[Other|Target]]. ').repeat(12)+'\n\n![Asset '+(i+1)+'](asset-'+(i+1)+'.png)\n\n').join('');
(async()=>{
 const browser=await chromium.launch({headless:true,...(process.env.LEAFLOOM_BROWSER_CHANNEL?{channel:process.env.LEAFLOOM_BROWSER_CHANNEL}:{executablePath:process.env.CHROMIUM_PATH||'/usr/bin/chromium'}),args:['--no-sandbox','--no-proxy-server']});
 try{
  const setup=await browser.newPage();
  await setup.goto(base+'/?note='+encodeURIComponent(note));
  await setup.locator('.rich-prose').waitFor({timeout:20000});
  const fixtureRoot=await setup.evaluate(async({note,text})=>{
   const read=async path=>{const response=await fetch('/api/'+path);if(!response.ok)throw Error(path+': '+response.status);return response.json();};
   const fixture=await read('editor-fixture');if(!fixture.fixture)throw Error('Use the disposable editor vault');
   const {csrf}=await read('session'),{etag,root}=await read('file?path='+encodeURIComponent(note));
   const response=await fetch('/api/file',{method:'PUT',headers:{'Content-Type':'application/json','X-Vault-CSRF':csrf},body:JSON.stringify({path:note,root,etag,text})});
   if(!response.ok)throw Error(await response.text());
   return fixture.root;
  },{note,text});
  assert.match(path.basename(path.dirname(fixtureRoot)),/^leafloom-editor-/);
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6HgAAAAAASUVORK5CYII=','base64');
  for(const name of ['asset-0.png','asset-179.png'])fs.writeFileSync(path.join(fixtureRoot,'Notes',name),png,{flag:'wx'});
  await setup.close();
  for(let i=0;i<3;i++){
   const page=await browser.newPage({viewport:{width:1440,height:900}});
   page.setDefaultTimeout(15000);
   const queried=new Set(),errors=[];
   page.on('pageerror',e=>errors.push(e.message));
   page.on('request',req=>{const url=new URL(req.url());if(url.pathname==='/api/resolve')queried.add(url.searchParams.get('target'));});
   await page.addInitScript(()=>{
    const state={ready:0};
    window.openBenchmark=state;
    document.addEventListener('vault-document-rendered',()=>{state.ready||=performance.now();},true);
   });
   await page.goto(base+'/?note='+encodeURIComponent(note));
   await page.locator('.rich-prose h1').filter({hasText:'Visible heading'}).waitFor();
   await page.locator('.rich-prose').evaluate(el=>el.editor.state.doc.check());
   await page.waitForFunction(()=>window.openBenchmark.ready>0);
   await page.waitForFunction(()=>[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Section 1'));
   await page.waitForTimeout(350);
   const initial=queried.size,ready=await page.evaluate(()=>Math.round(window.openBenchmark.ready));
   console.log(JSON.stringify({initial,ready,textBytes:Buffer.byteLength(text)}));
   if(process.env.LEAFLOOM_RECORD_BASELINE!=='1'){
    await page.waitForFunction(()=>document.querySelector('.rich-prose img[data-vault-src="asset-0.png"]')?.naturalWidth>0);
    assert(queried.has('asset-0.png'),'first inline image resolved');
    assert(initial<imageCount/5,'must not resolve the entire attachment list on open');
    assert(!queried.has('asset-179.png'),'far attachment not resolved until scrolled into range');
    await page.locator('.writing-area:visible').evaluate(el=>{el.scrollTop=el.scrollHeight;});
    await page.waitForFunction(()=>document.querySelector('.rich-prose img[data-vault-src="asset-179.png"]')?.naturalWidth>0);
    const saved=await page.evaluate(async note=>(await(await fetch('/api/file?path='+encodeURIComponent(note))).json()).text,note);
    assert.equal(saved,text,'opening and scrolling must not rewrite Markdown');
    assert.deepEqual(errors,[]);
   }
   await page.close();
  }
 }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
