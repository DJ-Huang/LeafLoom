// Production renderer and API, using only the isolated editor fixture.
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),{createHash}=require('node:crypto');
const {chromium}=require('../desktop/node_modules/playwright-core');
const {fixture,root}=require('./render_fixture.cjs');

const file='Notes/Editor.md',other='Notes/Other.md',link='Notes/Jump.md';
const output=path.join(root,'.cache/section-fold-qa');
const note=[
 '---','title: Folding example','---','',
 '# Project plan','','Overview paragraph.','',
 '## Repeated','','First section content.','',
 '#### Deep detail','','Find the distinctive blue lantern.','',
 '![Demo image](../_attachments/Fold.png)','',
 '~~~markdown','## False heading inside a fence','~~~','',
 '## Repeated','','Second section content.','',
 'Next chapter','============','','After the higher heading.','',
 '## Empty','## Final section','','End of the fixture.',
].join('\r\n');
const single='## Repeated\r\n\r\nA separate note is always readable.\r\n';
const tests=[];
fs.mkdirSync(output,{recursive:true});

async function suite(){
 const backend=await fixture('editor_ui','LEAFLOOM_EDITOR_TEST_PORT',{LEAFLOOM_BODY_FOLDS_TEST:'1'});
 let browser;
 try{
  browser=await chromium.launch({headless:true,...(process.env.CHROMIUM_PATH?{executablePath:process.env.CHROMIUM_PATH}:{channel:process.env.LEAFLOOM_BROWSER_CHANNEL||'msedge'})});
  const page=await browser.newPage({baseURL:backend.ui,viewport:{width:1440,height:960}});
  const errors=[],writes=[];
  page.on('pageerror',error=>errors.push(error.message));
  page.on('console',entry=>{if(entry.type()==='error')errors.push(entry.text());});
  page.on('request',request=>{if(request.method()==='PUT'&&new URL(request.url()).pathname==='/api/file')writes.push(1);});
  const api=(endpoint,body,method)=>page.evaluate(async({endpoint,body,method})=>{
   const session=await (await fetch('/api/session')).json();
   const r=await fetch('/api/'+endpoint,{method:method??(body?'POST':'GET'),
    headers:{'X-Vault-CSRF':session.csrf,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});
   if(!r.ok)throw Error(endpoint+' '+r.status+' '+await r.text());
   return r.json();
  },{endpoint,body,method});
  const pane=page.locator('.document:visible'),prose=pane.locator('.rich-prose');
  const disk=(name=file)=>api('file?path='+encodeURIComponent(name));
  const put=async(name,text)=>{const before=await disk(name);return api('file',{path:name,root:before.root,text,etag:before.etag},'PUT');};
  const go=async (name=file)=>{await page.goto('/?note='+encodeURIComponent(name));await prose.waitFor();};
  const words=phrase=>prose.getByText(phrase,{exact:true});
  const heading=(level,label,ordinal=0)=>prose.locator('h'+level).filter({hasText:label}).nth(ordinal);
  const first=heading(2,'Repeated'),second=heading(2,'Repeated',1),deep=heading(4,'Deep detail');
  const toggle=target=>target.locator('button.rich-section-toggle');
  const opacity=target=>toggle(target).evaluate(button=>getComputedStyle(button).opacity);
  const clickToggle=async target=>{await target.hover();await toggle(target).click();};
  const expanded=async(target,expected)=>{
   await target.waitFor();
   assert.equal(await toggle(target).getAttribute('aria-expanded'),String(expected));
  };
  const hidden=async phrase=>{await words(phrase).waitFor({state:'hidden'});assert.equal(await words(phrase).count(),1);};
  const show=phrase=>words(phrase).waitFor();
  const unchanged=async before=>{
   const after=await disk();
   assert.equal(after.text,before.text);
   assert.equal(after.etag,before.etag);
   assert.equal(after.etag,createHash('sha256').update(before.text).digest('hex'));
  };
  const select=async(phrase,toEnd=false)=>prose.evaluate((dom,{phrase,toEnd})=>{
    let at;dom.editor.state.doc.descendants((node,pos)=>{if(at==null&&node.isText&&node.text.includes(phrase))at=pos+node.text.indexOf(phrase)+(toEnd?phrase.length:0);});
    assertPosition(at);
    function assertPosition(value){if(value==null)throw Error('Fixture text not found: '+phrase);}
    dom.editor.commands.setTextSelection(at);dom.editor.view.focus();
   },{phrase,toEnd});

  await go();
  const isolated=await api('editor-fixture');
  assert.ok(isolated.fixture);
  const config=(await api('session')).config;
  await api('preferences',{locale:'en'},'PUT');
  await put(file,note);
  await put(other,single);
  await put(link,'# Jump note\n\n[[Notes/Editor.md#Deep detail|Open the detail]]\n');
  await go();
  const before=await disk();assert.equal(before.text,note);
  const initialWrites=writes.length;
  assert.equal(await page.evaluate(()=>matchMedia('(hover: hover) and (pointer: fine)').matches),true);
  await words('Overview paragraph.').hover();
  assert.equal(await opacity(first),'0');
  const initialBox=await first.boundingBox();
  await first.hover();
  assert.equal(await opacity(first),'1');
  assert.equal(await opacity(second),'0');
  assert.deepEqual(await first.boundingBox(),initialBox,'Revealing the button must not shift the heading');
  await toggle(first).hover();
  assert.equal(await opacity(first),'1','The pointer can move from the title onto its toggle');
  await words('Overview paragraph.').hover();
  assert.equal(await opacity(first),'0');
  tests.push('Desktop toggle is hidden at rest and follows the hovered heading without moving the title');


  // Lower headings, lists and code are contained until the next same/higher
  // heading. The view widget is not text, keeps focus, and doesn't add history.
  await clickToggle(first);await expanded(first,false);
  await words('Overview paragraph.').hover();
  assert.equal(await opacity(first),'0','Collapsed headings also hide their button when the mouse leaves');
  await clickToggle(first);await expanded(first,true);
  await select('First section content.');
  await page.keyboard.press('Tab');
  await toggle(first).focus();
  await words('Overview paragraph.').hover();
  assert.equal(await opacity(first),'1','Keyboard focus reveals the toggle without hover');
  await page.keyboard.press('Space');
  await expanded(first,false);await expanded(second,true);
  assert.equal(await toggle(first).getAttribute('aria-label'),'Expand section: Repeated');
  assert.ok(await toggle(first).evaluate(button=>button===document.activeElement));
  await hidden('First section content.');await hidden('Find the distinctive blue lantern.');
  assert.ok(await deep.isHidden());await show('Second section content.');await show('After the higher heading.');
  assert.equal(await prose.locator('h2').count(),4,'Do not turn a fenced line into a heading');
  assert.equal(await toggle(heading(2,'Empty')).count(),0);
  assert.ok(await pane.getByRole('button',{name:'Undo',exact:true}).isDisabled());
  assert.equal(await prose.evaluate(dom=>dom.editor.state.selection.$from.parent.textContent),'Repeated');
  await page.screenshot({path:path.join(output,'body-folded-desktop.png'),animations:'disabled'});
  await page.keyboard.press('Enter');await expanded(first,true);await show('First section content.');
  await clickToggle(deep);
  await clickToggle(first);
  await clickToggle(first);
  await expanded(first,true);await expanded(deep,false);
  await hidden('Find the distinctive blue lantern.');
  await clickToggle(first);
  await go();await expanded(first,false);await expanded(second,true);
  await pane.locator('.source-toggle').click();
  const source=pane.locator('.cm-content');await source.waitFor();
  assert.equal(await pane.locator('.rich-section-toggle').count(),0);
  assert.equal(await source.evaluate(dom=>dom.cmTile.root.view.state.doc.toString()),note.replace(/\r\n/g,'\n'));
  await pane.locator('.source-toggle').click();await expanded(first,false);
  await unchanged(before);assert.equal(writes.length,initialWrites);
  tests.push('Nested body folding, boundaries, keyboard focus, selection, exact bytes, source and reload');

  // Same heading titles and paths must not share state across notes or vaults.
  await go(other);await expanded(heading(2,'Repeated'),true);
  await go();await expanded(first,false);
  await api('config',{...config,root:isolated.other});
  await put(file,note);
  await go();await expanded(first,true);await expanded(second,true);
  await clickToggle(second);
  await api('config',config);
  await go();await expanded(first,false);await expanded(second,true);
  tests.push('Note and vault preference boundaries; duplicate occurrence is not guessed');

  // Outline, find, note link and comment destination must be visible, without
  // disturbing a separate section.
  await clickToggle(second);
  const outline=pane.locator('.document-outline');
  if(!await outline.locator('.document-outline-list').isVisible())await outline.locator('.document-outline-toggle').click();
  await outline.locator('.document-outline-entry').filter({hasText:'Deep detail'}).click();
  await expanded(first,true);await deep.waitFor();await expanded(second,false);
  await expanded(deep,false);
  await page.keyboard.press('Control+f');
  const find=pane.getByRole('textbox',{name:'Find in note',exact:true});
  await find.fill('distinctive blue lantern');
  await find.press('Enter');
  await show('Find the distinctive blue lantern.');await expanded(deep,true);await expanded(second,false);
  await find.press('Escape');
  await clickToggle(first);
  await go(link);
  await prose.getByText('Open the detail',{exact:true}).click({modifiers:['Control']});
  await deep.waitFor();await expanded(first,true);await expanded(second,false);

  // Use the real comment UI to establish a source-based destination.
  const original=await disk(),start=original.text.indexOf('distinctive blue lantern');
  const snippet='distinctive blue lantern',from=start,to=start+snippet.length;
  const thread=await api('annotations',{root:original.root,path:file,type:'comment',etag:original.etag,content:'Fictional review',
   anchor:{from,to,exact:snippet,prefix:original.text.slice(Math.max(0,from-64),from),suffix:original.text.slice(to,to+64),etag:original.etag}});
  assert.ok(thread);
  await go();await expanded(first,true);
  await clickToggle(deep);await clickToggle(first);
  await pane.locator('.document-toolbar button[title="Comments"]').click();
  await pane.locator('.leafloom-comment-card button.leafloom-quoted').filter({hasText:snippet}).click();
  await show('Find the distinctive blue lantern.');await expanded(second,false);
  await pane.locator('.leafloom-comments-panel .info-heading button').click();
  const image=prose.locator('img[alt="Demo image"]');
  await image.scrollIntoViewIfNeeded();await image.evaluate(async value=>value.decode());
  await unchanged(before);
  tests.push('Outline, in-note search, note link and comment reveal targets; attachment still decodes');

  // Boundary keys reveal the body before editing through it. Real edits and
  // their shared undo still change only Markdown, never the fold preference.
  await clickToggle(first);
  await select('Repeated',true);await page.keyboard.press('Delete');await expanded(first,true);
  await unchanged(before);
  await expanded(second,false);
  await select('Next chapter');await page.keyboard.press('Backspace');await expanded(second,true);
  await unchanged(before);
  await clickToggle(first);
  // An extending selection must expose intersecting sections before it can
  // be cut, copied, pasted over, or otherwise consumed by an editor command.
  await prose.evaluate(dom=>{
   let from,to;
   dom.editor.state.doc.descendants((node,pos)=>{
    if(!node.isText)return;
    if(node.text==='Overview paragraph.')from=pos;
    if(node.text==='Second section content.')to=pos+node.text.length;
   });
   if(from==null||to==null)throw Error('Missing selection fixture');
   dom.editor.commands.setTextSelection({from,to});
  });
  await expanded(first,true);await unchanged(before);
  await select('After the higher heading.',true);
  await page.keyboard.insertText(' Edited.');
  await page.keyboard.press('Control+s');
  await page.waitForFunction(async name=>((await(await fetch('/api/file?path='+encodeURIComponent(name))).json()).text||'').includes('After the higher heading. Edited.'),file);
  await clickToggle(first);
  await pane.getByRole('button',{name:'Undo',exact:true}).click();
  await page.keyboard.press('Control+s');
  await page.waitForFunction(async name=>!((await(await fetch('/api/file?path='+encodeURIComponent(name))).json()).text||'').includes('Edited.'),file);
  await unchanged(before);
  tests.push('Boundary deletion and selections expose hidden text first; fold is not a Markdown undo step');

  // Even the same heading text and offsets cannot reapply a stale fold to an
  // external edit. Import or source reload must prefer visible content.
  await go();await expanded(first,true);
  await clickToggle(first);
  const changed=note.replace('First section content.','External edit content.')
   .replace('# Project plan','# Project plan spanning multiple lines in a narrow note workspace');
  await put(file,changed);
  await show('External edit content.');await expanded(first,true);
  await go();await expanded(first,true);await expanded(second,true);
  assert.equal((await disk()).text,changed);
  await page.setViewportSize({width:390,height:844});
  await page.evaluate(()=>window.scrollTo(0,0));
  await clickToggle(first);await expanded(first,false);
  const geometry=await prose.evaluate(dom=>{
   const metrics=level=>{
    const target=dom.querySelector(level+' > .rich-section-toggle'),title=target.parentNode;
    const text=Array.from(title.childNodes).find(node=>node.nodeType===Node.TEXT_NODE);
    const range=document.createRange();range.selectNodeContents(text);
    const [first,...rest]=range.getClientRects(),box=target.getBoundingClientRect();
    return {width:box.width,height:box.height,lines:rest.length+1,centerError:box.top+box.height/2-first.top-first.height/2,
     shape:getComputedStyle(target,'::after').clipPath};
   };
   return {h1:metrics('h1'),h2:metrics('h2'),overflow:document.documentElement.scrollWidth-innerWidth};
  });
  assert.ok(geometry.h1.lines>1&&geometry.overflow<=1);
  for(const {width,height,centerError,shape} of [geometry.h1,geometry.h2]){
   assert.ok(width>=28&&height>=28&&Math.abs(centerError)<=5,JSON.stringify(geometry));
   assert.match(shape,/^polygon\(/);
  }
  await page.screenshot({path:path.join(output,'body-folded-narrow.png'),animations:'disabled'});
  await expanded(heading(1,'Project plan'),true);
  const touchContext=await browser.newContext({baseURL:backend.ui,viewport:{width:390,height:844},hasTouch:true,isMobile:true});
  try {
   const touch=await touchContext.newPage();
   await touch.goto('/?note='+encodeURIComponent(file));
   assert.equal(await touch.evaluate(()=>matchMedia('(hover: hover) and (pointer: fine)').matches),false);
   const button=touch.locator('.rich-prose h2 .rich-section-toggle').first();
   await button.waitFor();
   assert.equal(await button.evaluate(value=>getComputedStyle(value).opacity),'1');
   await button.tap();
   assert.equal(await button.getAttribute('aria-expanded'),'false');
  } finally {await touchContext.close();}
  tests.push('Touch-only editors keep the toggle visible and tappable');
  assert.deepEqual(errors,[]);
  tests.push('External edits expand stale sections; narrow multi-line alignment, tap target and zero browser errors');
 } finally{await browser?.close();await backend.close();}
}
suite().then(()=>{
 fs.writeFileSync(path.join(output,'report.json'),JSON.stringify(tests,null,2)+'\n');
 for(const result of tests)console.log('PASS '+result);
}).catch(error=>{console.error(error);process.exitCode=1;});
