// Production UI against disposable local files and a synthetic WebDAV server.
'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),net=require('node:net'),{spawn}=require('node:child_process');
const root=path.resolve(__dirname,'..'),output=path.join(root,'.cache/attachment-mode-ui');fs.mkdirSync(output,{recursive:true});
const {chromium}=require(path.join(root,'desktop/node_modules/playwright-core'));
const executable=process.env.CHROMIUM_PATH||['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome','/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'].find(p=>fs.existsSync(p));
const syncTest=process.env.LEAFLOOM_ATTACHMENT_SYNC_TEST==='1';
let server,browser,page,logs='';
(async()=>{
 const port=await new Promise(resolve=>{const socket=net.createServer();socket.listen(0,'127.0.0.1',()=>{const port=socket.address().port;socket.close(()=>resolve(port));});});
 server=spawn(process.env.LEAFLOOM_TEST_PYTHON||path.join(root,'.cache/desktop-dev/.venv/bin/python'),['-u',path.join(root,'tests/attachment_workspace_server.py'),path.join(root,'vault_rag/static')],
  {cwd:root,env:{...process.env,LEAFLOOM_ATTACHMENT_TEST_PORT:String(port),LEAFLOOM_ATTACHMENT_MODE_TEST:'1'},stdio:['ignore','pipe','pipe']});
 server.stdout.on('data',data=>logs+=data);server.stderr.on('data',data=>logs+=data);
 let info;
 for(let i=0;i<150;i++){
  const line=logs.split('\n').find(line=>line.startsWith('{"fixture": true'));
  if(line){info=JSON.parse(line);try{await fetch(info.ui);break;}catch{}}
  if(server.exitCode!==null)throw new Error(logs.slice(-1500));
  await new Promise(resolve=>setTimeout(resolve,100));
 }
 assert.ok(info?.fixture,'fixture did not start');
 browser=await chromium.launch({executablePath:executable,headless:true,args:['--no-sandbox','--no-proxy-server']});
 page=await browser.newPage({baseURL:info.ui,viewport:{width:1440,height:960}});page.setDefaultTimeout(15000);
 const errors=[];page.on('pageerror',error=>errors.push(error.message));
 await page.goto(info.ui+'/?view=attachments');
 const session=await (await page.request.get('/api/session')).json(),headers={'X-Vault-CSRF':session.csrf};
 const fixture=await (await page.request.get('/api/attachment-fixture')).json();
 if(syncTest){
  assert.ok((await page.request.post('/api/attachment-fixture/server',{headers})).ok());
  await page.reload();
  await page.getByRole('button',{name:'Sync status',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Sync status'});
  const attachments=dialog.getByRole('region',{name:'Attachment list · Fictional NAS'});
  const metadata=dialog.getByRole('region',{name:'Product metadata'});
  const sync=dialog.getByRole('button',{name:'Sync now',exact:true});
  await metadata.getByText(/metadata history exceeded its former limit/).waitFor();
  await attachments.getByText('List updated',{exact:true}).waitFor();
  assert.equal(await sync.count(),1);
  assert.equal(await metadata.getByText('directory_count_limit',{exact:true}).isVisible(),false);
  assert.equal(await dialog.getByRole('button',{name:'Pause directory checks'}).isVisible(),false);

  const commands=[];
  page.on('request',request=>{
   const pathname=new URL(request.url()).pathname;
   if(request.method()==='POST' && ['/api/attachments/storage/scan','/api/asset-library/actions'].includes(pathname))commands.push(pathname);
  });
  const fault=mode=>page.request.post('/api/attachment-fixture/sync-fault?'+new URLSearchParams({mode}),{headers});
  assert.ok((await fault('invalid')).ok());
  await sync.click();
  await metadata.getByText(/Server metadata failed verification/).waitFor();
  await attachments.getByText('List updated',{exact:true}).waitFor();
  await dialog.getByText('Some items failed to sync',{exact:true}).waitFor();
  assert.deepEqual(commands.slice().sort(),['/api/asset-library/actions','/api/attachments/storage/scan']);

  await dialog.getByText('Advanced operations',{exact:true}).click();
  await dialog.getByRole('button',{name:'Pause directory checks',exact:true}).click();
  await attachments.getByText('Directory checks paused',{exact:true}).waitFor();
  assert.ok((await fault('disconnect')).ok());
  await sync.click();
  await metadata.getByText(/Next automatic retry/).waitFor();
  assert.equal(commands.filter(command=>command==='/api/attachments/storage/scan').length,1);
  assert.equal(commands.filter(command=>command==='/api/asset-library/actions').length,2);

  assert.equal((await (await fault('recover')).json()).state,'ready');
  await metadata.getByText('Synced',{exact:true}).waitFor();
  assert.equal(await metadata.getByText(/Next automatic retry/).count(),0);
  await attachments.getByText('Directory checks paused',{exact:true}).waitFor();
  assert.deepEqual(errors,[]);
  console.log('Sync status UI passed: one action, separate results, scheduled retry and metadata sync while directory checks are paused.');
  return;
 }
 const localSetup=()=>page.getByRole('button',{name:'Prepare local catalog',exact:true});
 const search=()=>page.getByRole('searchbox',{name:'File name or relative path'});
 const card=name=>page.locator('.aw-file-open').filter({hasText:name});
 async function searchFor(query,name){
  await search().fill(query);
  await page.waitForFunction(expected=>{const cards=document.querySelectorAll('.aw-card');return cards.length===1&&
   cards[0].querySelector('.aw-file-copy>strong')?.textContent===expected&&document.querySelector('.aw-file-scroll')?.getAttribute('aria-busy')==='false';},name);
 }
 async function showAll(){
  await page.getByRole('combobox',{name:'Attachment source',exact:true}).selectOption('all');await search().fill('');
  await page.waitForFunction(()=>document.querySelectorAll('.aw-card').length===100&&document.querySelector('.aw-file-scroll')?.getAttribute('aria-busy')==='false');
 }
 await localSetup().click();await page.locator('.aw-card').first().waitFor();
 assert.equal(await page.locator('.aw-tasks').count(),0);
 assert.deepEqual((await (await page.request.get('/api/attachments/migrations')).json()).jobs,[]);
 await page.getByRole('button',{name:'Attachment overview',exact:true}).click();await page.getByText('New attachments save to: local workspace',{exact:true}).waitFor();
 await page.locator('.aw-overview').getByRole('button',{name:'Close',exact:true}).click();await page.screenshot({path:path.join(output,'local-only.png'),fullPage:true});
 const enabled=await (await page.request.post('/api/attachment-fixture/server',{headers})).json();assert.ok(enabled.fixture);
 await page.reload();await page.getByRole('button',{name:'Attachment overview',exact:true}).click();await page.getByText('New attachments save to server: Fictional NAS',{exact:true}).waitFor();
 await page.locator('.aw-overview').getByRole('button',{name:'Close',exact:true}).click();await searchFor('Autumn collection','Autumn collection.png');
 await page.getByRole('combobox',{name:'Attachment source',exact:true}).selectOption('remote');
 await searchFor('Server specimen','Server specimen.bin');
 const opened=await page.request.get('/api/media?'+new URLSearchParams({root:fixture.root,path:enabled.remote_path}));
 assert.equal(await opened.text(),'fictional-server-original');
 await showAll();
 // The first local page must be visible while the saved merged catalog is held.
 const source=()=>page.getByRole('combobox',{name:'Attachment source',exact:true});
 const idle=()=>page.waitForFunction(()=>document.querySelector('.aw-file-scroll')?.getAttribute('aria-busy')==='false');
 let releaseMerged,enteredMerged;
 const mergedGate=new Promise(resolve=>releaseMerged=resolve),mergedEntered=new Promise(resolve=>enteredMerged=resolve);
 const holdMerged=async route=>{
  const url=new URL(route.request().url());
  if(url.searchParams.get('source')==='all'){enteredMerged();await mergedGate;}
  await route.continue().catch(()=>{});
 };
 await page.route('**/api/attachments?*',holdMerged);
 await source().selectOption('local');await idle();await source().selectOption('all');
 await mergedEntered;assert.equal(await page.locator('.aw-card').count(),100);
 assert.equal(await page.locator('.aw-file-scroll').getAttribute('aria-busy'),'true');
 releaseMerged();await idle();await page.unroute('**/api/attachments?*',holdMerged);
 // An unavailable merged read keeps local pagination separate, then retry merges again.
 const failMerged=async route=>{
  const url=new URL(route.request().url());
  if(url.searchParams.get('source')==='all'&&!url.searchParams.get('cursor'))await route.fulfill({status:503,json:{error:'synthetic catalog failure'}});
  else await route.continue();
 };
 await page.route('**/api/attachments?*',failMerged);
 await source().selectOption('local');await idle();await source().selectOption('all');await idle();
 await page.getByText('Some server attachments could not be loaded. Please retry.',{exact:true}).waitFor();
 const localFirst=await page.locator('.aw-file-open').allTextContents();
 await page.locator('.aw-pagination button').last().click();
 // A completed previous render can still be idle before the click effect runs.
 await page.waitForFunction(previous=>{const cards=[...document.querySelectorAll('.aw-file-open')];
  return cards.length>0&&cards.length<100&&cards.every(card=>!previous.includes(card.textContent))&&
   document.querySelector('.aw-file-scroll')?.getAttribute('aria-busy')==='false';},localFirst);
 const localSecond=await page.locator('.aw-file-open').allTextContents();
 assert.ok(localSecond.length>0&&localSecond.length<100);
 assert.ok(localSecond.every(name=>!localFirst.includes(name)));
 await page.unroute('**/api/attachments?*',failMerged);
 await page.locator('.aw-alert').getByRole('button',{name:'Retry',exact:true}).click();await idle();
 assert.equal(await page.locator('.aw-card').count(),100);
 assert.equal(await page.getByText('Some server attachments could not be loaded. Please retry.',{exact:true}).count(),0);
 // A late response from the server source cannot replace a newer local selection.
 let releaseRemote,enteredRemote;
 const remoteGate=new Promise(resolve=>releaseRemote=resolve),remoteEntered=new Promise(resolve=>enteredRemote=resolve);
 const holdRemote=async route=>{
  if(new URL(route.request().url()).searchParams.get('source')==='remote'){enteredRemote();await remoteGate;}
  await route.continue().catch(()=>{});
 };
 await page.route('**/api/attachments?*',holdRemote);
 await source().selectOption('remote');await remoteEntered;
 await source().selectOption('local');await idle();releaseRemote();
 await page.unroute('**/api/attachments?*',holdRemote);
 assert.equal(await source().inputValue(),'local');assert.equal(await card('Server specimen.bin').count(),0);
 // Preview bytes remain available while their server version check is blocked.
 await source().selectOption('remote');await searchFor('Server preview','Server preview.png');
 // Measure the warm preview, not queued thumbnail work from earlier pagination.
 await page.waitForLoadState('networkidle');
 assert.ok((await page.request.post('/api/attachment-fixture/preview-block',{headers})).ok());
 await card('Server preview.png').click();
 await page.getByRole('button',{name:'Attachment information',exact:true}).click();
 await page.waitForFunction(()=>{const image=document.querySelector('.aw-preview-content img');return image?.complete&&image.naturalWidth>0;},null,{timeout:3000});
 assert.ok((await page.request.post('/api/attachment-fixture/preview-release',{headers})).ok());
 await page.locator('.aw-preview').getByRole('button',{name:'Close',exact:true}).click();
 await showAll();
 await page.screenshot({path:path.join(output,'server-default-existing-local-retained.png'),fullPage:true});
 async function chooseLocal(){
  await page.getByRole('button',{name:'Settings',exact:true}).click();
  await page.getByRole('button',{name:'Attachment servers',exact:true}).click();await page.locator('.as-card-menu summary').first().click();
  const saved=page.waitForResponse(response=>response.url().endsWith('/api/attachments/storage')&&response.request().method()==='PUT'&&response.status()===200);
  await page.getByRole('button',{name:'Save new attachments locally',exact:true}).first().click();await saved;
  await page.locator('.settings-page-heading').getByRole('button',{name:'Close settings',exact:true}).click();
  await page.locator('.settings-modal').waitFor({state:'hidden'});
  await page.locator('.sidebar-shortcuts').getByRole('button',{name:'Attachments',exact:true}).click();
  await page.getByRole('button',{name:'Attachment overview',exact:true}).click();await page.getByText('New attachments save to: local workspace',{exact:true}).waitFor();await page.locator('.aw-overview').getByRole('button',{name:'Close',exact:true}).click();
 }
 await chooseLocal();await searchFor('Server specimen','Server specimen.bin');
 await page.getByRole('combobox',{name:'Attachment source',exact:true}).selectOption('local');
 await searchFor('Autumn collection','Autumn collection.png');await showAll();
 await page.screenshot({path:path.join(output,'local-default-existing-server-retained.png'),fullPage:true});
 // Fresh local folder with a server catalog: no automatic local scan or blocking onboarding.
 const switched=await page.request.post('/api/config',{headers,data:{root:fixture.other_root}});assert.ok(switched.ok());
 assert.ok((await page.request.post('/api/attachment-fixture/server',{headers})).ok());
 await page.goto(info.ui+'/?view=attachments');
 await page.getByText(/The local catalog is not ready/).waitFor();await card('Server specimen.bin').waitFor();
 assert.equal(await page.locator('.aw-onboarding').count(),0);
 await page.getByRole('button',{name:'Attachment overview',exact:true}).click();const localTotal=page.locator('.aw-stats>div').filter({hasText:'Local attachment originals'});
 assert.equal(await localTotal.locator('strong').innerText(),'—');await page.locator('.aw-overview').getByRole('button',{name:'Close',exact:true}).click();
 await chooseLocal();await card('Server specimen.bin').waitFor();await page.getByText(/The local catalog is not ready/).waitFor();
 await localSetup().click();await page.getByText(/The local catalog is not ready/).waitFor({state:'hidden'});
 await searchFor('Other local','Other local.bin');
 assert.equal((await (await page.request.get('/api/attachments/migrations')).json()).jobs.length,0);
 assert.deepEqual(errors,[]);
 console.log('Attachment mode UI passed: staged loading, fallback pagination/retry, stale response isolation, cached preview, destination switches and explicit local setup.');
})().catch(async error=>{await page?.screenshot({path:path.join(output,'failure.png'),fullPage:true}).catch(()=>{});console.error(error);console.error(logs.slice(-1800));process.exitCode=1;})
 .finally(async()=>{await browser?.close();server?.kill('SIGINT');});
