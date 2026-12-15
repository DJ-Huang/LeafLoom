// Shared app styling acceptance with temporary fictional files and local APIs only.
'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),net=require('node:net'),{spawn}=require('node:child_process');
const root=path.resolve(__dirname,'..'),output=path.join(root,'.cache/workspace-design');fs.mkdirSync(output,{recursive:true});
const {chromium}=require(path.join(root,'desktop/node_modules/playwright-core'));
const executable=process.env.CHROMIUM_PATH||['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome','/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge','/usr/bin/chromium'].find(p=>fs.existsSync(p));
let browser,server,logs='';
(async()=>{
 const port=await new Promise(resolve=>{const s=net.createServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>resolve(p));});});
 server=spawn(process.env.LEAFLOOM_TEST_PYTHON||path.join(root,'.venv/bin/python'),['-u','tests/database_ui_server.py','vault_rag/static'],{cwd:root,env:{...process.env,LEAFLOOM_DATABASE_TEST_PORT:String(port),LEAFLOOM_DATABASE_DESIGN:'1',LEAFLOOM_WORKSPACE_DESIGN:'1'},stdio:['ignore','pipe','pipe']});server.stdout.on('data',d=>logs+=d);server.stderr.on('data',d=>logs+=d);
 let info;for(let i=0;i<150;i++){const line=logs.split('\n').find(l=>l.startsWith('{"fixture": true'));if(line){info=JSON.parse(line);try{await fetch(info.ui);break;}catch{}}if(server.exitCode!==null)throw new Error(logs);await new Promise(r=>setTimeout(r,100));}assert.ok(info,logs);
 browser=await chromium.launch({executablePath:executable,headless:true,args:['--no-sandbox','--no-proxy-server']});
 const page=await browser.newPage({baseURL:info.ui,viewport:{width:1480,height:1000},deviceScaleFactor:1});page.setDefaultTimeout(12000);const errors=[];page.on('pageerror',e=>errors.push(e.message));page.on('dialog',d=>d.accept());
 const shot=async name=>page.screenshot({path:path.join(output,name+'.png'),fullPage:true});
 await page.goto('/');await page.locator('.dashboard h1').waitFor();
 const primary=await page.evaluate(()=>{
   const swatch=document.createElement('span');swatch.style.backgroundColor='var(--primary)';
   document.body.append(swatch);const color=getComputedStyle(swatch).backgroundColor;swatch.remove();return color;
 });
 assert.notEqual(primary,'rgba(0, 0, 0, 0)','shared primary token must resolve before lazy styles load');
 const session=await(await page.request.get('/api/session')).json(),headers={'X-Vault-CSRF':session.csrf};
 const note='Notes/Project journal.md',recent=[note,'Projects/Product brief.md','Notes/Reading list.md','Studio notes.base','Projects/Design decisions.md','Projects/Release checklist.md'];
 const original=await(await page.request.get('/api/file?path='+encodeURIComponent(note))).json();
 await page.evaluate(({root,recent})=>localStorage.setItem('workspace:'+root,JSON.stringify({recent,sidebarWidth:244,sidebarCollapsed:false,wide:false})),{root:session.config.root,recent});await page.reload();await page.locator('.recent-list button').nth(5).waitFor();
 assert.equal(await page.locator('.home-shortcuts button').count(),4);assert.equal(await page.locator('.sidebar-shortcuts button[aria-current=page]').innerText(),'Home');await shot('home-en');
 await page.locator('.home-shortcuts').getByRole('button',{name:'New note',exact:false}).click();await page.locator('.form-modal input').fill('Uncreated.md');await shot('new-note-en');await page.locator('.form-modal').getByRole('button',{name:'Cancel',exact:true}).click();assert.notEqual((await page.request.get('/api/file?path=Uncreated.md')).status(),200);
 await page.locator('.sidebar-search').click();await page.locator('.quick-search-input input').fill('Product');await page.locator('.quick-search-result').first().waitFor();await shot('search-en');await page.keyboard.press('Escape');assert.equal(await page.locator('dialog[open]').count(),0);assert.ok(await page.locator('.sidebar-search').evaluate(e=>e===document.activeElement));
 await page.goto('/?note='+encodeURIComponent(note));await page.locator('.rich-prose').waitFor();assert.equal(await page.locator('.rich-prose li[data-checked]').first().evaluate(e=>getComputedStyle(e).display),'flex');await shot('editor-en');assert.equal((await(await page.request.get('/api/file?path='+encodeURIComponent(note))).json()).text,original.text,'styling must not rewrite the note');
 // Slash menu and undo continue to use the original shared editor history.
 await page.locator('.rich-prose').evaluate(dom=>{const editor=dom.editor;editor.commands.insertContentAt(editor.state.doc.content.size,{type:'paragraph'});editor.commands.setTextSelection(editor.state.doc.content.size-1);editor.view.focus();});await page.waitForFunction(()=>document.querySelector('.rich-prose').editor.view.hasFocus());await page.keyboard.type('/');await page.locator('.rich-command-popup').waitFor();await shot('editor-menu-en');await page.keyboard.press('Escape');await page.keyboard.press('ControlOrMeta+z');await page.keyboard.press('ControlOrMeta+z');
 const current=await(await page.request.get('/api/file?path='+encodeURIComponent(note))).json();await page.request.put('/api/file',{headers,data:{path:note,root:current.root,text:original.text,etag:current.etag}});await page.evaluate(({root,note})=>localStorage.removeItem('draft:'+root+'\n'+note),{root:session.config.root,note});await page.reload();await page.locator('.rich-prose').waitFor();
 await page.locator('.document-toolbar button').filter({has:page.locator('svg.lucide-panel-right')}).click();await page.locator('.related-panel').waitFor();await shot('editor-details-en');
 await page.locator('.sidebar-tools').getByRole('button',{name:'Settings',exact:true}).click();await page.locator('.settings-page-heading h2').waitFor();await shot('settings-en');assert.equal(await page.locator('.settings-footer button.primary').evaluate(e=>getComputedStyle(e).backgroundColor),primary,'late styles must not recolor primary actions');
 const input=page.locator('.settings-main .setting-row input').first();await input.fill('Changed only in settings');await page.locator('.settings-page-heading button').last().click();await page.locator('.settings-exit').waitFor();await shot('settings-unsaved-en');assert.equal((await(await page.request.get('/api/session')).json()).config.homepage,'Notes/Project journal.md');
 await page.goto('/');await page.locator('.dashboard').waitFor();await page.getByRole('button',{name:'AI chat',exact:true}).click();await page.locator('.ai-panel:not([hidden]) .ai-composer textarea').waitFor();await shot('ai-en');await page.locator('.ai-heading button').last().click();await page.locator('.ai-panel:not([hidden])').waitFor({state:'hidden'});await page.waitForFunction(()=>sessionStorage.getItem('ai-open')==='false');
 await page.request.put('/api/preferences',{headers,data:{locale:'zh-CN'}});await page.goto('/');await page.locator('.dashboard h1').filter({hasText:'你的知识库'}).waitFor();await shot('home-zh');
 await page.locator('.home-shortcuts').getByRole('button',{name:'新建笔记',exact:false}).click();await page.locator('.form-modal input').waitFor();await shot('new-note-zh');await page.locator('.form-modal').getByRole('button',{name:'取消',exact:true}).click();
 await page.goto('/?note='+encodeURIComponent(note));await page.locator('.rich-prose').waitFor();await shot('editor-zh');
 await page.locator('.sidebar-tools').getByRole('button',{name:'设置',exact:true}).click();await page.locator('.settings-page-heading h2').waitFor();await shot('settings-zh');await page.locator('.settings-page-heading button').last().click();
 await page.setViewportSize({width:390,height:844});await page.goto('/');await page.locator('.dashboard h1').waitFor();assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));await shot('home-mobile-zh');
 await page.getByRole('button',{name:'切换导航',exact:true}).click();await page.locator('.sidebar.mobile-open').waitFor();await shot('navigation-mobile-zh');await page.keyboard.press('Escape');assert.equal(await page.locator('.sidebar.mobile-open').count(),0);
 await page.goto('/?note='+encodeURIComponent(note));await page.locator('.rich-prose').waitFor();assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));await shot('editor-mobile-zh');
 await page.getByRole('button',{name:'切换导航',exact:true}).click();await page.locator('.sidebar-tools').getByRole('button',{name:'设置',exact:true}).click();await page.locator('.settings-modal').waitFor();await shot('settings-mobile-zh');
 assert.deepEqual(errors,[]);console.log('Workspace design acceptance passed: navigation, home, editor, forms, search, settings, AI and mobile. Screenshots: '+output);
})().catch(e=>{console.error(e.stack);console.error(logs.slice(-2200));process.exitCode=1;}).finally(async()=>{await browser?.close();server?.kill('SIGTERM');});
