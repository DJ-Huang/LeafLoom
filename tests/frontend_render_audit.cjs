// Exercise the production bundle via user-facing routes and controls at two widths.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {root, fixture} = require('./render_fixture.cjs');
const {chromium} = require('../desktop/node_modules/playwright-core');
const output = path.join(root, '.cache', 'render-audit', 'web');
fs.mkdirSync(output, {recursive: true});
const viewports = [{width: 1440, height: 960}, {width: 390, height: 844}];
const checks = [];
const failures = [];
const types = process.argv.slice(2);
const clean = text => String(text).split('\n')[0].replace(/https?:\/\/\S+/g, '[fixture]').slice(0, 220);

async function audit(browser, backend, viewport, run) {
  const mobile = viewport.width < 600;
  const page = await browser.newPage({baseURL: backend.ui, viewport, deviceScaleFactor: 1});
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', error => errors.push('exception: ' + clean(error.message)));
  page.on('console', message => {
    if (message.type() === 'error') errors.push('console: ' + clean(message.text()));
  });
  page.on('response', response => {
    if (response.status() >= 400) errors.push(response.status() + ' ' + new URL(response.url()).pathname);
  });
  const loc = query => page.locator(query).first();
  const goto = async (route, query) => {
    await page.goto('/' + route, {waitUntil: 'domcontentloaded'});
    await loc(query).waitFor();
  };
  const shot = async (name, query, {injectedError = false} = {}) => {
    const marker = loc(query);
    await marker.waitFor();
    await page.evaluate(async () => {
      await document.fonts.ready;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    await page.waitForTimeout(150);
    const data = await marker.evaluate(element => {
      const box = element.getBoundingClientRect();
      const controls = [...document.querySelectorAll('dialog[open],.settings-main,.attachment-verification')];
      return {
        overflow: Math.max(0, document.documentElement.scrollWidth - innerWidth),
        visible: box.width > 0 && box.height > 0 && box.right > 0 && box.left < innerWidth &&
          box.bottom > 0 && box.top < innerHeight && getComputedStyle(element).visibility !== 'hidden',
        clipped: controls.filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 2)
          .map(el => el.className || el.tagName),
        text: document.body.innerText.trim().length,
      };
    });
    const file = viewport.width + '-' + name + '.png';
    await page.screenshot({path: path.join(output, file), animations: 'disabled'});
    const events = errors.splice(0);
    const expected = injectedError ? events.filter(item =>
      /^503 \/api\/session$/.test(item) || /^console: Failed to load resource:.*503/.test(item)) : [];
    const unexpected = events.filter(item => !expected.includes(item));
    const record = {file, ...data, unexpected, expected};
    checks.push(record);
    if (!data.visible || data.overflow > 1 || data.clipped.length || !data.text || unexpected.length) {
      failures.push(record);
    }
  };
  try {
    await run({page, loc, mobile, shot, goto});
    await page.waitForTimeout(100);
    if (errors.length) failures.push({width: viewport.width, page: run.name, errors});
  } catch (error) {
    const file = viewport.width + '-failed-' + run.name + '.png';
    await page.screenshot({path: path.join(output, file)}).catch(() => {});
    failures.push({file, error: clean(error.message), line: error.stack.split('\n')
      .find(line => line.includes('frontend_render_audit.cjs'))?.split('frontend_render_audit.cjs:')[1], errors});
  } finally {
    await page.close();
  }
}

async function shells({page, goto, shot, loc}) {
  let release;
  const pending = new Promise(resolve => release = resolve);
  await page.route('**/api/session', async route => {
    await pending;
    await route.fulfill({status: 503, json: {error: 'Synthetic offline service'}});
  });
  await goto('', '.app[aria-busy=true] .dashboard .skeleton');
  await shot('loading-injected', '.dashboard [role=status]');
  release();
  await shot('offline-injected', '.dashboard button', {injectedError: true});
  await loc('.startup-state[aria-busy=false] [role=alert]').waitFor();
  assert.equal(await page.locator('.startup-state .skeleton').count(),0);
  await loc('.startup-state details summary').click();
  assert.equal(await loc('.startup-state details pre').innerText(),'Synthetic offline service');
  await page.unrouteAll({behavior: 'wait'});
  await loc('.dashboard button').focus();
  await page.keyboard.press('Enter');
  await shot('home-reconnected', '.home-shortcuts');
  await page.route('**/api/session', async route => {
    const response = await route.fetch();
    const data = await response.json();
    data.config.root = '';
    await route.fulfill({response, json: data});
  });
  await goto('', '.welcome');
  await shot('welcome-no-folder-injected', '.welcome');
  for(const selector of ['.welcome .primary','#welcome-folder','.welcome-card button.full:last-of-type']){
    const field=await loc(selector).boundingBox();
    assert.ok(field.y>=0&&field.y+field.height<=page.viewportSize().height,'first-run action below the fold: '+selector);
  }
}

async function workspace({page, loc, goto, shot, mobile}) {
  for (const [name, route, marker] of [
    ['home', '', '.home-shortcuts'], ['folder', '?folder=Notes', '.folder-heading'],
    ['document', '?note=Notes%2FCreative%20brief.md', '.rich-prose'],
    ['calendar', '?view=calendar', '.cal-month'], ['knowledge', '?view=knowledge', '.knowledge-intro'],
    ['graph', '?view=graph', '.graph[aria-busy=false]'], ['web', '?view=web', '.html-preview .empty-state'],
    ['design', '?view=design', '.design-home-heading'], ['downloads', '?view=downloads', '.attachment-downloads'],
  ]) {
    await goto(route, marker);
    await shot(name, marker);
    if (name === 'document') {
      await loc('.source-toggle').click();
      await shot('document-source', '.cm-content');
    }
  }
  await goto('', '.home-shortcuts');
  if (mobile) await loc('.sidebar-toggle').click();
  await loc('.sidebar-search').click();
  await loc('.quick-search-input input').fill('Creative');
  await shot('quick-search', '.quick-search-input input');
  await page.keyboard.press('Escape');
  await goto('', '.home-shortcuts');
  if (mobile) await loc('.sidebar-toggle').click();
  await loc('.file-tools-entry').click();
  await shot('file-tools', 'dialog[open]');
  await page.keyboard.press('Escape');
  await goto('', '.home-shortcuts');
  await page.getByRole('button', {name: 'AI chat', exact: true}).click();
  await shot('ai-chat', '.ai-panel:not([hidden]) .ai-composer textarea');
}

async function documents({page, goto, loc, shot, mobile}) {
  for (const [name, path, marker] of [
    ['text', 'Notes/Color palette.txt', '.document .plain-reading'],
    ['image', 'Campaign/Autumn collection.png', '.media-view img'],
    ['audio', 'Audio/Quiet signal.wav', '.media-view .media-heading'],
    ['pdf-shell', 'Documents/Field guide.pdf', '.media-view :is(.pdf-view,.pdf-unavailable)'],
    ['no-preview', 'Documents/Archive.zip', '.media-view .empty-state'],
    ['html', 'Site/index.html', '.document .html-preview-toolbar'],
  ]) {
    await goto('?note=' + encodeURIComponent(path), marker);
    if (name === 'text') assert.match(await loc(marker).innerText(), /Leaf green/);
    if (name === 'image') await loc(marker).evaluate(image => image.decode());
    if (name === 'audio') {
      assert.equal(await page.locator('.media-view audio').count(), 1);
      await page.waitForFunction(() => document.querySelector('.media-view audio')?.readyState >= 1);
    }
    await shot('document-' + name, marker);
    if (name === 'pdf-shell') {
      const fallback = await page.evaluate(()=>navigator.pdfViewerEnabled===false);
      assert.equal(await page.locator('.media-view .pdf-unavailable').count(),fallback ? 1 : 0);
      assert.equal(await page.locator('.media-view .pdf-view').count(),fallback ? 0 : 1);
    }
    if (name === 'html') {
      await page.getByRole('button', {name:'Save and open', exact:true}).click();
      await loc('.html-preview-frame').waitFor();
      await page.frameLocator('.html-preview-frame').frameLocator('iframe').getByRole('heading', {name:'Coastal studio'}).waitFor();
      await shot('document-html-preview','.html-preview-frame');
      await page.getByRole('button', {name:'Full-screen reading', exact:true}).click();
      await shot('document-html-fullscreen','.html-preview-frame');
      if(mobile){
        const toolbar=loc('.html-preview-full .html-preview-toolbar');
        assert.ok((await toolbar.boundingBox()).height<=60,'fullscreen preview should keep controls on one row');
        for(const name of ['Refresh','Project settings','Open website','Exit full screen']){
          await toolbar.getByRole('button',{name,exact:true}).waitFor();
        }
        await toolbar.getByRole('link',{name:'Open in new tab',exact:true}).waitFor();
      }
      await page.keyboard.press('Escape');
    }
  }
}

async function estimation({page, goto, shot}) {
  await goto('?view=knowledge', '.knowledge-intro');
  const estimate = page.locator('.knowledge-modes button').nth(1);
  await estimate.click();
  assert.equal(await estimate.getAttribute('aria-pressed'),'true');
  await shot('knowledge-estimation', '.knowledge-search-form input');
}

async function attachments({page, loc, goto, shot, mobile}) {
  await goto('?view=attachments', '.attachment-hub');
  const prepare = page.getByRole('button', {name: 'Prepare local catalog', exact: true});
  await prepare.or(loc('.aw-card')).first().waitFor();
  if (await prepare.isVisible()) {
    await shot('attachments-uninitialized', 'button:has-text("Prepare local catalog")');
    await prepare.click();
  }
  await shot('attachments-grid', '.aw-card');
  const inspector = page.getByRole('button', {name: 'Attachment information', exact: true});
  if (mobile) assert.ok(await inspector.isDisabled());
  else await inspector.click();
  await page.locator('.aw-file-open').filter({hasText: 'Autumn collection.png'}).click();
  await shot('attachments-preview', '.aw-preview');
  if (mobile) {
    await loc('.aw-preview .aw-back').click();
    await loc('.aw-file-open').waitFor();
  }
  await goto('?view=attachments', '.aw-card');
  await page.getByRole('button', {name: 'List view', exact: true}).click();
  await shot('attachments-list', '.aw-items.list');
}

async function settings({page, loc, goto, shot, mobile}) {
  await goto('', '.home-shortcuts');
  const session = await (await page.request.get('/api/session')).json();
  const headers = {'X-Vault-CSRF': session.csrf};
  const initialized = await page.request.post('/api/attachment-fixture/server', {headers, data: {}});
  assert.ok(initialized.ok());
  const sample = await initialized.json();
  const hash = require('node:crypto').createHash('sha256').update('fictional-server-original').digest('hex');
  if (mobile) await loc('.sidebar-toggle').click();
  await loc('.sidebar-tools button').click();
  const sections = ['general', 'connection', 'files', 'templates', 'index', 'ai', 'history', 'trash'];
  const nav = page.locator('.settings-nav nav button');
  await nav.first().waitFor();
  assert.equal(await nav.count(), sections.length);
  for (const [index, section] of sections.entries()) {
    await nav.nth(index).click();
    const marker = '.settings-main .settings-page-heading';
    await loc(marker).waitFor();
    if (section === 'files') await loc('.attachment-verification').waitFor();
    if (['connection','files','ai','history','trash'].includes(section)) {
      assert.equal(await page.locator('.settings-footer').count(), 0);
    }
    if (section === 'ai') await loc('.skill-location summary').waitFor();
    if (section === 'connection') await loc('#setting-mcp input[type=checkbox]').waitFor();
    if (section === 'trash') await loc('#setting-trash .setting-empty').waitFor();
    await shot('settings-' + section, marker);
    if (section === 'general' || section === 'templates') {
      const [first, second] = section === 'general'
        ? ['Connected folder','Start note'] : ['Template folder','Daily notes folder'];
      const a = page.getByRole('textbox',{name:first,exact:true});
      const b = page.getByRole('textbox',{name:second,exact:true});
      const original = await a.inputValue();
      await a.fill(original + '-draft');
      await b.fill('Only a draft');
      const undo = name => page.getByRole('button',{name:'Revert changes to '+name,exact:true});
      await undo(first).press('Enter');
      assert.equal(await a.inputValue(),original);
      assert.equal(await b.inputValue(),'Only a draft');
      assert.ok(await a.evaluate(field=>document.activeElement===field));
      await undo(second).press('Enter');
      assert.ok(await page.getByRole('button',{name:'Save settings',exact:true}).isDisabled());
    }
    if (section === 'connection') {
      const permissions=page.locator('#setting-mcp .setting-row-control > input[type=checkbox]');
      assert.ok(await permissions.count()>=2);
      assert.ok(await permissions.evaluateAll(boxes=>boxes.every(box=>{
        const caption=box.closest('.setting-row').querySelector('.setting-row-label');
        const a=caption.getBoundingClientRect(), b=box.getBoundingClientRect();
        return box.ariaLabel && a.right<=b.left && Math.abs(a.top-b.top)<6 && b.width>=24 && b.height>=24;
      })), 'Keep permission switches adjacent to their explanations');
      const checked = await permissions.first().isChecked();
      await permissions.first().focus();
      await page.keyboard.press('Tab');
      assert.equal(await permissions.first().isChecked(),checked);
    }
    if (section === 'ai') {
      const location=loc('.skill-location summary');
      assert.equal(await location.innerText(),'Install location');
      const target=loc('.skill-location code');
      assert.ok(!await target.isVisible());
      await location.press('Enter');
      assert.ok(await target.isVisible());
      await location.press('Enter');
    }
    if (section === 'history') {
      await page.getByRole('button',{name:'Note versions',exact:true}).press('Enter');
      const path=page.getByRole('textbox',{name:'History file path',exact:true});
      await path.fill('Notes/not-a-real-version.md');
      await path.press('Enter');
      await page.getByText('No saved versions at this path',{exact:true}).waitFor();
      const reset=page.getByRole('button',{name:'Clear filter',exact:true});
      const allVersions=page.waitForResponse(r=>r.url().endsWith('/api/records?kind=history'));
      await reset.press('Enter');
      assert.ok((await allVersions).ok());
      assert.equal(await path.inputValue(),'');
      assert.ok(await path.evaluate(field=>document.activeElement===field));
    }
    if (section === 'trash') assert.equal(await loc('#setting-trash .danger-zone').count(),0);
    if (section === 'files') {
      const scope = page.locator('.attachment-verification');
      await scope.getByRole('button', {name: 'Fill from index', exact: false}).click();
      const input = loc('#attachment-verification-input');
      await page.waitForFunction(() => document.querySelector('#attachment-verification-input')?.value.includes('Server specimen.bin'));
      const start = scope.getByRole('button', {name: 'Read and check originals', exact: true});
      await input.fill([hash + '  ' + sample.remote_path, '0'.repeat(64) + '  ' + sample.remote_path, 'unknown.png'].join('\n'));
      await start.click();
      for (const status of ['matched', 'mismatch', 'unmapped']) {
        await loc('.av-receipts [data-result=' + status + ']').waitFor();
      }
      assert.equal(await scope.locator('textarea[readonly]').inputValue(), hash + '  ' + sample.remote_path);
      await loc('.av-receipts').scrollIntoViewIfNeeded();
      await shot('verify-originals', '.av-receipts');
      await input.fill(new Array(101).fill('x.png').join('\n'));
      assert.ok(await start.isDisabled());
      await input.fill([sample.preview_path, sample.remote_path].join('\n'));
      await page.request.post('/api/attachment-fixture/preview-block', {headers, data: {}});
      try {
        const started = page.waitForRequest('**/api/attachments/storage/verify');
        await start.click();
        await started;
        await scope.getByRole('button', {name: 'Stop checking', exact: true}).click();
        await page.getByText('Stopped. Remaining files were not checked.', {exact: true}).waitFor();
        assert.equal(await scope.locator('.av-receipts li').count(), 0);
      } finally {
        await page.request.post('/api/attachment-fixture/preview-release', {headers, data: {}});
      }
    }
    if (mobile) await loc('.settings-back').click();
  }
  const writes=[];
  page.on('request',r=>{if(r.method()==='POST'&&/\/api\/(restore|trash\/clear)$/.test(r.url()))writes.push(r.url());});
  await page.route('**/api/records?kind=trash',route=>route.fulfill({json:[
    {id:'demo',path:'Notes/Example.md',time:1738713600},
  ]}));
  await nav.nth(sections.indexOf('history')).click();
  if (mobile) await loc('.settings-back').click();
  await nav.nth(sections.indexOf('trash')).click();
  for(const [control,title] of [['.record button','Restore record'],['.danger-zone button','Empty Trash']]){
    await loc('#setting-trash '+control).click();
    const dialog=page.getByRole('dialog',{name:title,exact:true});
    await dialog.waitFor();
    await page.keyboard.press('Escape');
    await dialog.waitFor({state:'hidden'});
    await loc('#setting-trash .record').waitFor();
  }
  assert.deepEqual(writes,[]);
  // A pending edit elsewhere must still expose the existing Save/Cancel bar.
  if (mobile) await loc('.settings-back').click();
  await nav.first().click();
  await page.getByRole('textbox',{name:'Start note',exact:true}).fill('Notes/Only a draft.md');
  if (mobile) await loc('.settings-back').click();
  await nav.nth(sections.indexOf('ai')).click();
  assert.ok(await page.getByRole('button',{name:'Save settings',exact:true}).isEnabled());
  await page.getByRole('button',{name:'Cancel changes',exact:true}).click();
  await page.locator('.settings-footer').waitFor({state:'detached'});
}

async function database({page, loc, goto, shot}) {
  await goto('?note=Studio%20notes.base', '.db-status:has-text("8 / 8")');
  await shot('database-table', '.db-status');
  const tabs=page.locator('.db-view-tab-main');
  await tabs.first().focus();
  await page.keyboard.press('End');
  assert.ok(await tabs.last().evaluate(button=>button===document.activeElement));
  assert.equal(await tabs.first().getAttribute('aria-pressed'),'true','focus does not switch views');
  await page.keyboard.press('Home');
  assert.ok(await tabs.first().evaluate(button=>button===document.activeElement));
  if(page.viewportSize().width<=760){
    const picker=loc('.db-switch-view select');
    await picker.selectOption({label:'Timeline'});
    await loc('.db-date-bar').waitFor();
    await picker.selectOption({label:'Table'});
    await loc('.db-status:has-text("8 / 8")').waitFor();
  }
  for (const [view, selector] of [['Gallery', '.db-card'], ['List', '.db-list-row'], ['Timeline', '.db-date-bar']]) {
    await page.locator('.db-view-tabs button').filter({hasText: view}).click();
    await loc(selector).waitFor();
    // Timelines deliberately scroll horizontally. Inspect a visible record,
    // not an offscreen bar below the date axis.
    if (view === 'Timeline') await loc(selector).scrollIntoViewIfNeeded();
    await shot('database-' + view.toLowerCase(), selector);
  }
  await goto('?note=Ideas.base', '.db-status:has-text("1 / 1")');
  await shot('database-sparse', '.db-status');
}

async function board({goto, shot}) {
  await goto('?note=Product%20roadmap.base', '.db-board-card');
  await shot('database-board', '.db-board-card');
}

(async () => {
  const browser = await chromium.launch({executablePath: process.env.CHROMIUM_PATH, headless: true,
    args: ['--no-proxy-server']});
  try {
    for (const [script, variable, extras, tests] of [
      ['attachment_workspace', 'LEAFLOOM_ATTACHMENT_TEST_PORT',
        {LEAFLOOM_ATTACHMENT_MODE_TEST:'1', LEAFLOOM_TOOLS_DESIGN:'1', LEAFLOOM_RENDER_AUDIT:'1'}, [shells, workspace, documents, estimation, attachments, settings]],
      ['database_ui', 'LEAFLOOM_DATABASE_TEST_PORT', {LEAFLOOM_DATABASE_DESIGN:'1'}, [database]],
      ['database_board', 'LEAFLOOM_BOARD_TEST_PORT', {}, [board]],
    ]) {
      const selected = tests.filter(test => !types.length || types.includes(test.name));
      if (!selected.length) continue;
      for (const viewport of viewports) {
        const backend = await fixture(script, variable, extras);
        try {
          for (const run of selected) await audit(browser, backend, viewport, run);
        } finally { await backend.close(); }
      }
    }
  } finally { await browser.close(); }
  const report = {chromium: browser.version(), checks, failures};
  fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
  console.log(checks.length, 'screens checked;', failures.length, 'failures');
  if (failures.length) {
    console.error(JSON.stringify(failures, null, 2));
    process.exitCode = 1;
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
