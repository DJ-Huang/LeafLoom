// Reproducible download states. The listing and its job mutations are simulated;
// frontend, session, workspace preferences and download settings are real.
'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const {root, fixture} = require('./render_fixture.cjs');
const {chromium} = require('../desktop/node_modules/playwright-core');
const before = process.argv.includes('--before');
const out = path.join(root, '.cache/render-audit', before ? 'downloads-before' : 'downloads');
fs.mkdirSync(out, {recursive: true});

const MiB = 1024 * 1024;
const removed = 'Delivered file was removed or changed';
const device = {name: 'Studio Mac'};
const archive = {id: 'archive', state: 'running', total: 8, done: 3, created_at: 5};
const item = {size: 28 * MiB, name: '场景素材 · Coastal Studio — 岩石模型.fbx', device};
const listing = {
  asset_index: {state: 'ready', completed: 128, total: 128},
  deliveries: [
    {...item, job_id: 'one', state: 'unavailable', copied: item.size, error: removed},
    {...item, name: 'Project_Archive_' + 'A11F04_'.repeat(10) + '最终交付.exr', job_id: 'two', state: 'completed',
      copied: item.size, local_path: '/Studio/Library/Project_Archive_Export/Coastal_lighting_study_final.exr'},
    {...item, name: 'Autumn · 光影测试.mov', job_id: 'three', state: 'copying', size: 454 * MiB, copied: 103 * MiB},
  ],
  staged: [
    {name: 'Coastal textures.zip', state:'ready', job_id: 'four', downloaded: 34 * MiB,
      size: 34 * MiB, handle: 'opaque-fixture-handle', created_at: 7},
    {name:'大气光照参考 · 08.png', state:'failed', job_id:'five', downloaded: 2 * MiB, size: 12 * MiB,
      error: 'Temporary failure when fetching example file', created_at: 3},
  ],
  archives: [archive],
};
const report = [];

async function check(browser, ui, locale, width) {
  const page = await browser.newPage({baseURL: ui, locale, viewport:{width, height:width > 600 ? 960 : 844}});
  page.setDefaultTimeout(10000);
  const errors = [];
  let payload = listing;
  let fail = false;
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => {if (m.type() === 'error' && !(fail && m.text().includes('503'))) errors.push(m.text());});
  await page.route(/\/api\/attachment-downloads\?/, async route => {
    if (fail) return route.fulfill({status:503, json:{error:'Temporary server failure'}});
    await route.fulfill({json: await payload});
  });
  await page.goto('/');
  const session = await (await page.request.get('/api/session')).json();
  const pref = await page.request.put('/api/preferences', {headers:{'X-Vault-CSRF': session.csrf}, data:{locale}});
  assert.ok(pref.ok());
  await page.goto('/?view=downloads');
  await page.getByText(item.name, {exact:true}).waitFor();
  await page.waitForFunction(lang => document.documentElement.lang === lang, locale);
  const dl = page.locator('.attachment-downloads');
  const shot = async state => {
    await page.evaluate(() => document.fonts.ready);
    const file = width + '-' + locale + '-' + state + '.png';
    await page.screenshot({path:path.join(out,file), animations:'disabled'});
    const metrics = await dl.evaluate(el => {
      const children = [...el.querySelectorAll('article,h1,h2,h3,.dl-heading,.dl-index,.dl-section,.dl-actions')];
      const area=el.getBoundingClientRect();
      return {overflow:el.scrollWidth - el.clientWidth, clipped: children.filter(node =>
        node.clientWidth && node.scrollWidth>node.clientWidth+2).map(node=>node.className || node.tagName),
        start: [...el.querySelectorAll('.dl-heading,.dl-index,.dl-section')].map(node =>
          Math.round(node.getBoundingClientRect().left - area.left))};
    });
    report.push({file, ...metrics});
    if (!before) {
      assert.equal(metrics.overflow, 0, file);
      assert.deepEqual(metrics.clipped, [], file);
      assert.ok(new Set(metrics.start).size <= 1, 'Section left edges must align: '+file);
    }
  };
  try {
    await shot('transfers');
    if (before) return;
    assert.equal(await dl.locator('article').count(),6);
    assert.ok(!(await dl.innerText()).includes(removed));
    assert.ok(!(await dl.innerText()).includes(listing.staged[1].error));
    const notice=dl.locator('[data-state="unavailable"]');
    assert.equal(await notice.count(),1);
    assert.equal(await notice.locator('details').count(),0);
    assert.equal(await dl.locator('progress').count(),2);
    await dl.locator('#dl-deliveries').evaluate(node => node.scrollIntoView({block:'start'}));
    await shot('deliveries');
    const archiveRow = dl.locator('[data-state=running]');
    await archiveRow.scrollIntoViewIfNeeded();
    await shot('archive');
    const settings = dl.locator('button[aria-controls="dl-settings"]');
    await settings.focus();
    await page.keyboard.press('Enter');
    await dl.locator('#dl-settings input[type=number]').waitFor();
    await dl.locator('#dl-settings input[type=number]').focus();
    await shot('settings');
    await settings.focus();
    await page.keyboard.press('Space');
    assert.equal(await settings.getAttribute('aria-expanded'), 'false');
    if (locale !== 'zh-CN') {
      assert.deepEqual(errors,[]);
      return;
    }
    const mutations = [];
    await page.route(/\/api\/(asset-downloads\/five(?:\/retry)?|attachments\/downloads\/archive\/cancel)(?:\?|$)/, async route => {
      const req = route.request();
      const url = new URL(req.url());
      const actualRoot = req.method()==='POST' ? req.postDataJSON().root : url.searchParams.get('root');
      mutations.push([req.method(),url.pathname,actualRoot === session.config.root]);
      await route.fulfill({json:{ok:true}});
    });
    await dl.locator('[data-state=failed] button:not(.dl-clear)').click();
    await archiveRow.locator('button').click();
    await dl.locator('[data-state=failed] .dl-clear').click();
    await dl.locator('[data-state=failed] .dl-clear:enabled').waitFor();
    assert.deepEqual(mutations, [
      ['POST','/api/asset-downloads/five/retry',true],
      ['POST','/api/attachments/downloads/archive/cancel',true],
      ['DELETE','/api/asset-downloads/five',true],
    ]);
    assert.ok((await dl.locator('a[download]').getAttribute('href')).startsWith('/api/asset-downloads/file/opaque-fixture-handle?root='));
    // Never present a release/retry control for a completed local AI delivery.
    assert.equal(await dl.locator('[aria-labelledby=dl-deliveries] .dl-clear').count(),0);
    let release;
    payload = new Promise(resolve => {release=resolve;});
    await page.goto('/?view=downloads', {waitUntil:'domcontentloaded'});
    await dl.locator('.dl-loading').waitFor();
    await shot('loading');
    release({staged:[],archives:[],deliveries:[],asset_index:{state:'not_built',completed:0,total:0}});
    await dl.locator('.dl-empty').waitFor();
    await shot('empty');
    fail = true;
    await page.goto('/?view=downloads');
    await dl.locator('[role=alert]').waitFor();
    assert.equal(await dl.locator('.dl-empty').count(),0, 'Error must not masquerade as an empty queue');
    await shot('offline');
    fail = false;
    payload = listing;
    await dl.locator('[role=alert] button').click();
    await page.getByText(item.name, {exact:true}).waitFor();
    assert.deepEqual(errors,[]);
  } finally {await page.close();}
}

(async () => {
  const server=await fixture('attachment_workspace','LEAFLOOM_ATTACHMENT_TEST_PORT');
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH, headless:true,args:['--no-proxy-server']});
  try {
    for (const pair of [['zh-CN',1440],['zh-CN',1024],['zh-CN',390],['ja',320],['en',768]]) {
      await check(browser,server.ui,...pair);
    }
    console.log(report.length,'download screenshots; checks passed');
  } finally {
    fs.writeFileSync(path.join(out,'report.json'),JSON.stringify(report,null,2));
    await browser.close();
    await server.close();
  }
})().catch(e=>{console.error(e); process.exitCode=1;});
