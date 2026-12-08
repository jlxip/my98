/** Replace the automatically opened remote Disk 1 through the production UI. */
import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {chromium,webkit} from 'playwright';
import {serveSite,quietAudio} from './server.mjs';
import {diskFixture} from './fixture.mjs';
import {diskAction} from './encrypted.mjs';
import {publicationFixture,installPublicationFixture} from './publication-fixture.mjs';
import {diskControls} from '../../src/browser/disk-controls.js';

// A reader never gets owner file operations; analysis and live guests stay locked.
for(const selectedSlot of ['hda','hdb']) {
    const base={client:{},state:{readOnly:true},selectedSlot};
    for(const action of ['open','create']) {
        assert(diskControls(base).hidden[action]);
        assert(diskControls({...base,state:{},analyzing:true}).disabled[action]);
        assert(diskControls({...base,state:{},quiescent:false}).disabled[action]);
    }
}
const fixture=await publicationFixture(),raw=await diskFixture({sizeBytes:1048576,bootCode:[0xfa,0xeb,0xfe]});
const output='build/pages-tests/local-disk';await mkdir(output,{recursive:true});
try {for(const [name,type] of Object.entries({chromium,webkit})) {
    const server=await serveSite({headers:true}),browser=await type.launch();
    try {
        const page=await browser.newPage({viewport:{width:1280,height:900}}),errors=[];
        page.on('pageerror',error=>errors.push(String(error)));await page.addInitScript(quietAudio);
        await page.goto(server.url);await page.waitForFunction(()=>!document.body.inert);
        await installPublicationFixture(page,fixture);
        await page.evaluate(async()=>{
            const {V86}=await import('/build/libv86.mjs'),run=V86.prototype.run;
            V86.prototype.run=function(...args){window.fixtureVm=this;return run.apply(this,args);};
            Element.prototype.requestFullscreen=undefined;Element.prototype.webkitRequestFullscreen=undefined;
        });
        await page.locator('#disk-user').fill('disk fixtures');
        await page.locator('#disk-password').fill('public compatibility password');
        await page.locator('#disk-login button').click();
        const idle=()=>page.waitForFunction(()=>!document.querySelector('#disk-close').disabled);
        await page.waitForFunction(()=>!document.querySelector('#disk-boot').disabled);await idle();
        assert.equal(await page.evaluate(()=>fixtureSession.description.remote.publicationInfoHash),fixture.ca.hash);
        await page.evaluate(async()=>{
            const candidate=await fixtureClient.prepareDisk({target:'hdb',kind:'createEmpty',sizeBytes:524288});
            fixtureSession.description=await fixtureClient.commitDisk(candidate.token);
            await fixtureClient.write(1024,new Uint8Array([91]));
            await fixtureClient.slot('hdb').write(1024,new Uint8Array([77]));
            window.originalDescription=fixtureSession.description;
            window.originalPublication=fixtureSession.publication;
            window.originalProfiles=fixtureSession.loadProfiles;
        });
        // Both pointer and keyboard menus expose file operations with Disk 1 loaded.
        for(const width of [1280,390]) {
            await page.setViewportSize({width,height:900});
            await page.locator('#disk-menu-trigger').focus();await page.keyboard.press('Enter');
            await page.locator('#disk-menu-items').waitFor({state:'visible'});
            for(const id of ['disk-open','disk-create'])assert(await page.locator('#'+id).isVisible());
            assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
            await page.waitForFunction(()=>getComputedStyle(document.querySelector('#disk-menu-disk [data-popover]')).opacity==='1');
            await page.screenshot({path:`${output}/${name}-${width}.png`,animations:'disabled',fullPage:true});
            await page.keyboard.press('Escape');
            assert(await page.locator('#disk-menu-trigger').evaluate(e=>e===document.activeElement));
        }
        const select=async(id,file)=>{
            const chooser=page.waitForEvent('filechooser');await diskAction(page,id);await(await chooser).setFiles(file);
            await page.locator('#ui-confirm-dialog > div').waitFor({state:'visible'});
            assert.match(await page.locator('#ui-confirm-dialog').textContent(),/Replace Disk 1/);
        };
        const encrypted={name:'local.my98',mimeType:'application/octet-stream',buffer:fixture.b.bytes};
        const unchanged=async()=>{
            await idle();
            assert.deepEqual(await page.evaluate(async()=>[
                fixtureSession.description===originalDescription,
                fixtureSession.publication===originalPublication,
                fixtureSession.loadProfiles===originalProfiles,
                (await fixtureClient.read(1024,1))[0],
                (await fixtureClient.slot('hdb').read(1024,1))[0],
            ]),[true,true,true,91,77]);
        };
        for(const cancel of ['escape','cross','outside']) {
            await select('disk-open',encrypted);
            if(cancel==='escape')await page.keyboard.press('Escape');
            else if(cancel==='cross')await page.locator('#ui-confirm-dialog .ui-close').click();
            else await page.mouse.click(1,1);
            await unchanged();
        }
        await select('disk-open',{name:'invalid.my98',mimeType:'application/octet-stream',buffer:Buffer.alloc(300)});
        await page.locator('#ui-confirm-accept').click();await unchanged();
        assert(await page.locator('#disk-status').evaluate(e=>e.classList.contains('error')));
        await select('disk-open',encrypted);await page.locator('#ui-confirm-accept').click();await idle();
        assert.deepEqual(await page.evaluate(async()=>[
            !!fixtureSession.description.remote,
            (await fixtureClient.read(1024,1))[0],
            (await fixtureClient.describe()).dirty_bytes,
            (await fixtureClient.slot('hdb').read(1024,1))[0],
            fixtureSession.publication,
        ]),[false,42,0,77,undefined]);
        assert.doesNotMatch(await page.locator('#disk-slot-summary').textContent(),/downloaded/);
        assert(await page.locator('#disk-resume-state').isHidden());
        await page.locator('#disk-boot').click();
        await page.waitForFunction(()=>window.fixtureVm?.v86.cpu.in_hlt[0]&&fixtureVm.v86.cpu.instruction_pointer[0]===0x7c02);
        await page.evaluate(()=>document.querySelector('#fullscreen').click());
        await page.locator('#pause').click();await page.locator('#disk-menu-trigger').click();
        for(const id of ['disk-open','disk-create'])assert(await page.locator('#'+id).isDisabled());
        await page.keyboard.press('Escape');await page.locator('#pause').click();
        await page.waitForFunction(()=>!document.querySelector('#disk-open').disabled);
        await select('disk-create',raw.source);await page.locator('#ui-confirm-accept').click();await idle();
        assert(await page.locator('#session').isHidden());
        assert.equal(await page.evaluate(()=>fixtureSession.description.size),1048576);
        assert.equal(await page.evaluate(async()=>(await fixtureClient.slot('hdb').read(1024,1))[0]),77);
        await page.locator('#disk-boot').click();
        await page.waitForFunction(()=>window.fixtureVm?.is_running()&&!document.querySelector('#pause').disabled);
        await page.evaluate(()=>document.querySelector('#fullscreen').click());
        await page.waitForFunction(()=>!/^0\.0 MIPS$/.test(document.querySelector('#ips').textContent));
        await page.locator('#disk-menu-trigger').click();
        for(const id of ['disk-open','disk-create'])assert(await page.locator('#'+id).isDisabled());
        await page.keyboard.press('Escape');await page.locator('#pause').click();
        await page.locator('#disk-menu-trigger').click();
        for(const id of ['disk-open','disk-create'])assert(await page.locator('#'+id).isDisabled());
        await page.keyboard.press('Escape');await page.locator('#disk-close').click();
        await page.locator('#ui-confirm-accept').click();await page.locator('#disk-login').waitFor({state:'visible'});
        assert.deepEqual(errors,[]);
        console.log(`${name}: remote Disk 1 → local encrypted/raw, cancellations, invalid file, Disk 2 preservation, desktop/mobile/keyboard and live/paused guards PASS`);
    }finally{await browser.close();await server.close();}
}}finally{await fixture.close();await raw.close();}
