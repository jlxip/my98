import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {chromium,webkit} from 'playwright';
import {serveSite,quietAudio} from './server.mjs';
import {diskFixture} from './fixture.mjs';
import {unlockIdentity,diskAction} from './encrypted.mjs';
import {autoConfirm} from './confirmations.mjs';
const fixture=await diskFixture(),results=[];
await mkdir('build/two-disks',{recursive:true});
try {for(const [name,type] of Object.entries({chromium,webkit})) {
    const server=await serveSite({headers:true}),browser=await type.launch();
    try {
        const context=await browser.newContext({acceptDownloads:true});await context.routeWebSocket('**/*',socket=>socket.close());await context.addInitScript(quietAudio);
        const page=await context.newPage(),errors=[];page.on('pageerror',error=>errors.push(error.message));
        await page.goto(server.url);await page.waitForFunction(()=>!document.body.inert);
        await page.evaluate(async()=>{
            const {V86}=await import('./build/libv86.mjs'),run=V86.prototype.run;
            V86.prototype.run=function(){window.vm=this;return run.call(this);};
            const {Slop86Disk}=await import('./build/disk/web/client.js'),create=Slop86Disk.create;
            Slop86Disk.create=async function(...args){const c=await create.apply(this,args);window.disk=c;return c;};
            Element.prototype.requestFullscreen=undefined;Element.prototype.webkitRequestFullscreen=undefined;
        });
        await unlockIdentity(page);let chooser=page.waitForEvent('filechooser');await diskAction(page,'disk-open');await(await chooser).setFiles(fixture.file);
        await page.waitForFunction(()=>!document.querySelector('#disk-boot').disabled);
        await page.locator('#disk-slot').selectOption('hdb');await diskAction(page,'disk-empty');await page.locator('#disk-empty-size').fill('2');await page.locator('#disk-empty-submit').click();
        await page.waitForFunction(()=>document.querySelector('#disk-status').textContent.includes('Disk ready')&&!document.querySelector('#disk-close').disabled);
        assert.match(await page.locator('#disk-slot-summary').textContent(),/2 MiB/);
        await page.screenshot({path:`build/two-disks/${name}-desktop.png`});
        await page.locator('#disk-boot').click();await page.waitForFunction(()=>window.vm?.v86.cpu.in_hlt[0]&&vm.v86.cpu.instruction_pointer[0]===0x7c02);
        await page.evaluate(()=>document.querySelector('#fullscreen').click());
        assert.equal(await page.evaluate(()=>vm.v86.cpu.devices.ide.primary.slave.buffer.byteLength),2*1048576);
        await page.evaluate(async()=>{vm.v86.cpu.mem8[0x70000]=41;await disk.write(10000,new Uint8Array([42]));await disk.slot('hdb').write(10000,new Uint8Array([43]));});
        let download=page.waitForEvent('download');void download.catch(()=>{});await page.locator('#save-state').click();await page.waitForFunction(()=>document.querySelector('#disk-status').classList.contains('error')||document.querySelector('#disk-status').textContent.includes('State download prepared'));assert.equal(await page.locator('#disk-status').evaluate(e=>e.classList.contains('error')),false,await page.locator('#disk-status').textContent());const state=`build/two-disks/${name}-vm.my98state`;await(await download).saveAs(state);
        await page.waitForFunction(()=>!document.querySelector('#load-state').disabled);
        await page.evaluate(async()=>{vm.v86.cpu.mem8[0x70000]=99;await disk.write(10000,new Uint8Array([98]));await disk.slot('hdb').write(10000,new Uint8Array([97]));});
        await autoConfirm(page);chooser=page.waitForEvent('filechooser');await page.locator('#load-state').click();await(await chooser).setFiles(state);
        await page.waitForFunction(()=>document.querySelector('#disk-status').textContent.includes('State restored')&&!document.querySelector('#load-state').disabled);
        assert.deepEqual(await page.evaluate(async()=>[vm.v86.cpu.mem8[0x70000],(await disk.read(10000,1))[0],(await disk.slot('hdb').read(10000,1))[0]]),[41,42,43]);
        await page.locator('#pause').click();await page.locator('#disk-menu-trigger').click();
        assert.equal(await page.locator('#disk-save-disks').isDisabled(),true);
        await page.locator('#pause').click();await page.waitForFunction(()=>document.querySelector('#ips').textContent==='0.0 MIPS');
        const downloads=[],bothDownloads=page.waitForEvent('download',{predicate:value=>{downloads.push(value);return downloads.length===2;}});
        void bothDownloads.catch(()=>{});await diskAction(page,'disk-save-disks');
        await page.waitForFunction(()=>document.querySelector('#disk-status').textContent.includes('Both downloads are prepared'));
        await bothDownloads;assert.equal(downloads.length,2);assert.deepEqual(downloads.map(item=>item.suggestedFilename()).sort(),['disk1.my98','disk2.my98']);for(const item of downloads)await item.saveAs(`build/two-disks/${name}-${item.suggestedFilename()}`);
        download=page.waitForEvent('download');await diskAction(page,'disk-retry');assert.match((await download).suggestedFilename(),/^disk2-.*\.my98$/);
        await page.setViewportSize({width:390,height:844});await page.screenshot({path:`build/two-disks/${name}-mobile.png`});
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
        await diskAction(page,'disk-remove-disk');await page.waitForFunction(()=>document.querySelector('#disk-status').textContent.includes('Disk 2 removed'));
        assert.equal(await page.locator('#session').isHidden(),true);
        assert.equal(await page.evaluate(async()=>!!(await disk.describe()).disks),false);
        assert.deepEqual(errors,[]);await diskAction(page,'disk-close');
        results.push({name,vm:'RAM and both overlays restored',downloads:2,mobile:'PASS'});console.log(name,'two-disk UI/VM PASS');
    }finally{await browser.close();await server.close();}
}}finally{await fixture.close();await writeFile('build/two-disks/ui.json',JSON.stringify(results,null,2));}
