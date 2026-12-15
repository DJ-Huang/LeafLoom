// Current product UI, backed by disposable loopback fixtures only. No live NAS or AI.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require('../desktop/node_modules/playwright-core');
const {fixture, root} = require('../tests/render_fixture.cjs');
const output = path.resolve(process.env.LEAFLOOM_SCREENSHOTS_DIR || path.join(root,'.cache/qa/release-captures'));

const stories = {
  en: ['Coastal textures.zip', 'Studio lighting study.exr', 'Field reference.png'],
  'zh-CN': ['海岸纹理.zip', '工作室灯光研究.exr', '野外参考.png'],
  ja: ['海岸のテクスチャ.zip', 'スタジオの照明研究.exr', 'フィールド参考画像.png'],
};

async function capture(browser, locale) {
  const backend = await fixture('attachment_workspace', 'LEAFLOOM_ATTACHMENT_TEST_PORT', {
    LEAFLOOM_TEST_LOCALE: locale, LEAFLOOM_RENDER_AUDIT: '1',
    LEAFLOOM_TOOLS_DESIGN: '1', LEAFLOOM_ATTACHMENT_MODE_TEST: '1', LEAFLOOM_AUTO_UPLOAD_TEST: '1',
  });
  const context = await browser.newContext({baseURL:backend.ui, viewport:{width:1800,height:1125}, locale, reducedMotion:'reduce'});
  const page = await context.newPage(), errors = [], blocked = [], shots = [];
  const catalog = require('../vault_rag/locales/' + locale + '.json');
  const t = key => catalog[key] || key;
  const loc = selector => page.locator(selector).first();
  let session;
  page.setDefaultTimeout(15000);
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => {if(m.type() === 'error') errors.push(m.text());});
  await page.route('**/*', async route => {
    if (new URL(route.request().url()).origin === backend.ui) return route.continue();
    blocked.push(new URL(route.request().url()).protocol);
    return route.abort();
  });
  const go = async (query, marker) => {
    await page.goto('/' + query);
    await loc(marker).waitFor();
    await page.waitForFunction(l=>document.documentElement.lang===l, locale);
  };
  const settings = async index => {
    await go('', '.home-shortcuts');
    await loc('.sidebar-tools button').click();
    await page.locator('.settings-nav nav button').nth(index).click();
  };
  async function shot(name, target) {
    await (target || loc('main')).waitFor();
    await page.mouse.move(0,0);
    await page.evaluate(async () => {await document.fonts.ready; await new Promise(resolve => requestAnimationFrame(()=>requestAnimationFrame(resolve)));});
    const visible = await (target || page.locator('body')).innerText();
    assert(!/(?:[a-z]:[\\/]Users[\\/]|\/(?:Users|home|private|workspace|tmp)\/)|auth-token|Bearer\s+[a-f0-9]{20}/i.test(visible), 'Environment path in capture');
    assert.equal(await page.evaluate(()=>Math.max(0,document.documentElement.scrollWidth-innerWidth)),0);
    const filename = path.join(output,locale,name+'.png');
    fs.mkdirSync(path.dirname(filename),{recursive:true});
    if(target) await target.screenshot({path:filename,animations:'disabled'});
    else await page.screenshot({path:filename,animations:'disabled'});
    shots.push(name);
  }
  try {
    // Root-less first run, with the real renderer and only the fixture session mutated.
    const noVault = async route => {
      const source = await route.fetch();
      const data = await source.json();
      data.config.root = '';
      await route.fulfill({response:source,json:data});
    };
    await page.route('**/api/session', noVault);
    await go('', '.welcome');
    await page.getByRole('button',{name:t('体验演示知识库'),exact:true}).waitFor();
    await shot('01-welcome');
    await page.unroute('**/api/session', noVault);
    await go('?view=design','.design-empty button');
    await loc('.design-empty button').click();
    const creation=loc('.design-create-modal');
    await creation.waitFor();
    await shot('showcase-studio',creation);
    await page.keyboard.press('Escape');

    await settings(5);
    const hub=loc('#setting-work-hub-settings');
    await hub.getByRole('radio').first().waitFor();
    await shot('showcase-workhub',hub);

    await go('?view=attachments','.attachment-hub');
    const prepare=page.getByRole('button',{name:t('aw.initialize'),exact:true});
    const card=loc('.aw-card');
    await prepare.or(card).first().waitFor();
    if(await prepare.isVisible()) await prepare.click();
    await card.waitFor();
    await page.waitForFunction(()=>document.querySelector('.aw-card img')?.naturalWidth>0);
    await shot('showcase-attachments');

    const [zip, exr, png]=stories[locale], mi=1024*1024;
    await page.route(/\/api\/attachment-downloads\?/, r=>r.fulfill({json:{
      asset_index:{state:'ready',completed:32,total:32},
      deliveries:[{name:exr,state:'completed',copied:35*mi,size:35*mi,job_id:'study',device:{name:'Demo Studio'}}],
      staged:[{name:zip,state:'ready',job_id:'coast',downloaded:18*mi,size:18*mi,handle:'synthetic-ready'},
              {name:png,state:'paused',job_id:'field',downloaded:3*mi,size:8*mi,handle:'synthetic-paused'}],
      archives:[],
    }}));
    await go('?view=downloads','.attachment-downloads');
    await page.getByText(exr,{exact:true}).waitFor();
    await shot('showcase-downloads');

    await go('', '.home-shortcuts');
    session=await (await page.request.get('/api/session')).json();
    assert.ok((await page.request.post('/api/attachment-fixture/server',{headers:{'X-Vault-CSRF':session.csrf}})).ok());
    await settings(2);
    const setup=loc('#setting-attachment-automation');
    await setup.getByRole('button',{name:t('ao.preview'),exact:true}).waitFor();
    await shot('showcase-originals');
    assert.equal((await (await page.request.get('/api/attachments/storage/automation?'+
      new URLSearchParams({root:session.config.root}))).json()).enabled,false);
    assert.deepEqual(errors, []);
    assert.deepEqual(blocked, []);
    console.log(locale, shots.join(','));
  } finally {await context.close();await backend.close();}
}
(async()=>{
  const browser=await chromium.launch({headless:true,...(process.env.CHROMIUM_PATH
    ? {executablePath:process.env.CHROMIUM_PATH} : {channel:process.env.LEAFLOOM_BROWSER_CHANNEL||'chrome'})});
  try {for (const locale of ['en','zh-CN','ja']) await capture(browser,locale);}
  finally {await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
