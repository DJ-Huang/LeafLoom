// Actual desktop renderer and preload, isolated profile; the IPC status is a blank fixture.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {app,BrowserWindow,ipcMain} = require('electron');
const {fixture,root} = require('../tests/render_fixture.cjs');

const profile=fs.mkdtempSync(path.join(os.tmpdir(),'leafloom-capture-'));
app.setPath('userData',profile);
app.disableHardwareAcceleration();
app.on('window-all-closed',()=>{});
const output=path.resolve(process.env.LEAFLOOM_SCREENSHOTS_DIR || path.join(root,'.cache/qa/release-captures'));
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function capture(locale) {
  const backend=await fixture('attachment_workspace','LEAFLOOM_ATTACHMENT_TEST_PORT',{LEAFLOOM_TEST_LOCALE:locale});
  const window=new BrowserWindow({width:1600,height:1100,show:false,useContentSize:true,webPreferences:{
    offscreen:true,backgroundThrottling:false,preload:path.join(root,'desktop/preload.cjs'),
    sandbox:true,nodeIntegration:false,contextIsolation:true,webSecurity:true,
  }});
  const errors=[];
  window.webContents.on('console-message',item=>{if(item.level==='error')errors.push(item.message);});
  window.webContents.on('render-process-gone',(_event,details)=>errors.push(details.reason));
  const run=script=>window.webContents.executeJavaScript(script);
  const wait=async expression=>{
    for(let n=0;n<150;n++){if(await run(expression))return;await pause(100);}
    throw Error('Renderer not ready: '+expression);
  };
  try{
    await window.loadURL(backend.ui+'/');
    const debug=window.webContents.debugger;
    debug.attach('1.3');
    await debug.sendCommand('Emulation.setDeviceMetricsOverride',{width:1600,height:1300,deviceScaleFactor:1,mobile:false});
    await wait('document.documentElement.lang===' + JSON.stringify(locale) + '&&!!document.querySelector(".sidebar-tools button")');
    await run('document.querySelector(".sidebar-tools button").click()');
    await wait('document.querySelectorAll(".settings-nav nav button").length===8');
    await run('document.querySelectorAll(".settings-nav nav button")[1].click()');
    await wait('!!document.querySelector("#setting-tunnel [role=status]")');
    const data=await run(`(async()=>{
      const panel=document.querySelector('#setting-tunnel');
      // Give the real settings card a taller capture canvas so Japanese as
      // well as English instructions can be shown without clipping.
      const sheet=panel.closest('.settings-modal');
      sheet.style.height='min(1250px, calc(100dvh - 32px))';
      await document.fonts.ready;
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      const area=panel.closest('.settings-scroll');
      area.scrollTo({top:area.scrollTop+panel.getBoundingClientRect().top-area.getBoundingClientRect().top-18,behavior:'instant'});
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      const box=panel.getBoundingClientRect();
      const scroller=area.getBoundingClientRect();
      const clip={x:Math.ceil(box.left),y:Math.ceil(box.top),width:Math.floor(box.width)-2,height:Math.floor(box.height)-2,scale:1};
      return {clip,values:[...panel.querySelectorAll('input:not([type=checkbox])')].map(n=>n.value),
        enabled:(await window.leafloomDesktop.tunnelStatus()).enabled,
        readable:box.top>=scroller.top-1 && box.bottom<=scroller.bottom+1 && box.width>600,
        geometry:[box.top,box.bottom,box.width,scroller.top,scroller.bottom],noNode:typeof window.require==='undefined'};
    })()`);
    assert.deepEqual([data.values,data.enabled,data.readable,data.noNode],[['',''],false,true,true],data.geometry.join(' '));
    assert.deepEqual(errors,[]);
    const result=await debug.sendCommand('Page.captureScreenshot',{format:'png',clip:data.clip});
    fs.mkdirSync(path.join(output,locale),{recursive:true});
    fs.writeFileSync(path.join(output,locale,'showcase-chatgpt-settings.png'),Buffer.from(result.data,'base64'));
    console.log(locale + ' desktop ChatGPT settings (blank fixture)');
  } finally {window.destroy(); await backend.close();}
}
async function main(){
  await app.whenReady();
  const current=require('../desktop/package.json').version;
  ipcMain.handle('leafloom:info',()=>({version:current,platform:process.platform,openAtLogin:false}));
  ipcMain.handle('leafloom:update-status',()=>({current,latest:'',phase:'development'}));
  ipcMain.handle('leafloom:tunnel-status',()=>({tunnelId:'',enabled:false,keySaved:false,state:'disabled',error:''}));
  for(const locale of ['en','zh-CN','ja']) await capture(locale);
}
main().then(()=>app.exit(0),e=>{console.error(e);app.exit(1);});
