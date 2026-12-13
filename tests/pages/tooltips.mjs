import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {chromium,firefox,webkit} from 'playwright';
import {serveSite,quietAudio} from './server.mjs';
import {diskFixture} from './fixture.mjs';
import {bootEncrypted} from './encrypted.mjs';
import {browserOptions} from '../browser-options.mjs';

const output='build/pages-tests/tooltips';await mkdir(output,{recursive:true});
const fixture=await diskFixture({bootCode:[0xba,0x10,0x20,0xb0,0xa5,0xee,0xfa,0xf4,0xeb,0xfd]});
const server=await serveSite({headers:true});
const blocks=new Set((process.env.MY98_TOOLTIP_BLOCKS||'desktop-actions,desktop-media,desktop-fullscreen,touch').split(','));
try {for(const [name,engine] of Object.entries({chromium,firefox,webkit}).filter(([name])=>!process.env.MY98_TOOLTIP_BROWSERS||process.env.MY98_TOOLTIP_BROWSERS.split(',').includes(name))) {
    const browser=await engine.launch(browserOptions(name));
    try {
        async function prepare(page) {
            const errors=[];page.on('pageerror',error=>errors.push(String(error)));
            await page.context().routeWebSocket('**/*',socket=>socket.close());
            await page.addInitScript(quietAudio);
            await page.addInitScript(()=>{
                window.tooltipTrace=[];
                const record=event=>{
                    const anchor=document.querySelector('#insert-fda-anchor'),tip=document.querySelector('#insert-fda-tooltip');
                    tooltipTrace.push({time:performance.now(),type:event.type,target:event.target?.id,
                        y:scrollY,width:innerWidth,top:anchor?.getBoundingClientRect().top,
                        tip:tip?.getAttribute('aria-hidden'),relay:document.querySelector('#relay-status')?.textContent});
                    if(tooltipTrace.length>40)tooltipTrace.shift();
                };
                for(const type of ['scroll','resize','blur','focusin','focusout'])window.addEventListener(type,record,true);
                for(const type of ['pointerenter','pointerleave'])document.addEventListener(type,event=>{
                    if(event.target.id==='insert-fda-anchor'||event.target.id==='insert-fda-tooltip')record(event);
                },true);
            });
            await page.addInitScript(()=>{Element.prototype.requestFullscreen=undefined;Element.prototype.webkitRequestFullscreen=undefined;});
            await page.goto(server.url);await page.waitForFunction(()=>!document.body.inert);
            await page.evaluate(async()=>{
                // Relay retries change the page height and can scroll the control
                // out from under a stationary pointer. This suite tests help;
                // keep its offline layout fixed instead of using a live relay.
                const {RelayNetworkAdapter}=await import('/src/browser/relay-network.js');
                RelayNetworkAdapter.prototype.connect=function(){this.state('offline');};
                const {V86}=await import('/build/libv86.mjs'),run=V86.prototype.run;
                V86.prototype.run=function(...args){
                    if(!window.vm){
                        window.vm=this;window.boots=0;window.mouseClicks=[];
                        // This suite tests help/actions, not the container's audio
                        // device. A headless AudioContext.resume can stay pending.
                        if(this.speaker_adapter)this.speaker_adapter.resume=async()=>{};
                        this.v86.cpu.io.register_write(0x2010,{},v=>{if(v===0xa5)window.boots++;});
                        const send=this.bus.send;
                        this.bus.send=function(type,value){if(type==='mouse-click')mouseClicks.push(value);return send.call(this,type,value);};
                    }
                    return run.apply(this,args);
                };
                const {Slop86Disk}=await import('/build/disk/web/client.js'),create=Slop86Disk.create;
                Slop86Disk.create=async function(events){window.publishing=events.onPublishing;window.client=await create.call(this,events);return client;};
                window.actionClicks=[];
                for(const b of document.querySelectorAll('button[data-help]'))b.addEventListener('click',()=>actionClicks.push(b.id),true);
            });
            await bootEncrypted(page,fixture.file);await page.waitForFunction(()=>window.boots===1);
            await page.keyboard.press('Escape');
            await page.waitForFunction(()=>!document.querySelector('#vm-view').classList.contains('expanded'));
            return errors;
        }
        if([...blocks].some(block=>block.startsWith('desktop-'))) {
        const page=await browser.newPage({viewport:{width:1280,height:900}}),errors=await prepare(page);
        const visible=id=>page.locator('#'+id+'-tooltip').waitFor({state:'visible'});
        async function hover(id){
            const anchor=page.locator('#'+id+'-anchor');
            // Scrolling dismisses help. Finish it before entering the control,
            // including scroll events queued by insertion/viewport changes.
            await anchor.evaluate(e=>e.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'}));
            await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
            await page.mouse.move(1,1);await anchor.hover();await visible(id);
        }
        if(blocks.has('desktop-actions')) {
        assert.deepEqual(await page.locator('.ui-info').evaluateAll(es=>es.map(e=>e.id).sort()),['disk-coverage-info','disk-replica-info']);
        assert.equal(await page.locator('#publication-info,#disk-name-info,#touch-controls-info,#controls .ui-info').count(),0);
        for(const id of await page.locator('button[data-help]').evaluateAll(es=>es.map(e=>e.id)))
            assert((await page.locator('#'+id).getAttribute('aria-describedby')).split(' ').includes(id+'-tooltip'),id);
        assert((await page.locator('#insert-cdrom').getAttribute('aria-describedby')).includes('cdrom-name'));
        await hover('reset');assert.equal(await page.locator('#reset').getAttribute('data-confirm'),null);
        assert.equal(await page.evaluate(()=>boots),1);assert.equal(await page.locator('#reset').getAttribute('aria-expanded'),null);
        await page.locator('#reset-tooltip').hover();await page.waitForTimeout(160);assert(await page.locator('#reset-tooltip').isVisible());
        await page.keyboard.press('Escape');await page.waitForTimeout(350);assert(await page.locator('#reset-tooltip').isHidden());
        await page.locator('#reset').focus();await page.keyboard.press(name==='webkit'?'Alt+Shift+Tab':'Shift+Tab');await visible('pause');
        assert.equal(await page.locator('#pause-tooltip').textContent(),'Pause');
        await page.locator('#pause').click();await page.waitForFunction(()=>!document.querySelector('#pause').disabled);
        await hover('pause');assert.equal(await page.locator('#pause-tooltip').textContent(),'Resume');
        await page.locator('#pause').click();await page.waitForFunction(()=>!document.querySelector('#pause').disabled);
        await page.locator('#mute').click();await page.waitForFunction(()=>!document.querySelector('#mute').disabled);
        await hover('mute');assert.equal(await page.locator('#mute-tooltip').textContent(),'Unmute');
        await page.locator('#mute').click();await page.waitForFunction(()=>!document.querySelector('#mute').disabled);
        // Disabled controls remain disabled and get exactly one focusable help anchor.
        assert(await page.locator('#download-fda').isDisabled());
        await page.locator('#insert-fda').focus();await page.keyboard.press(name==='webkit'?'Alt+Tab':'Tab');await visible('download-fda');
        assert.equal(await page.locator('#download-fda-anchor').getAttribute('tabindex'),'0');
        assert.equal(await page.locator('#pause-anchor').getAttribute('tabindex'),'-1');
        await page.keyboard.press('Enter');assert(await page.locator('#download-fda').isDisabled());
        await page.keyboard.press('Escape');
        await page.locator('#reset').click();await hover('reset');
        assert.match(await page.locator('#reset-tooltip').textContent(),/Click again to confirm/);
        await page.keyboard.press('Escape');assert.equal(await page.locator('#reset').getAttribute('data-confirm'),null);
        assert(await page.locator('#reset-tooltip').isHidden());assert.equal(await page.evaluate(()=>boots),1);
        console.log(name+': desktop-actions PASS (help, states, disabled focus, Escape cancels Reset)');
        }
        if(blocks.has('desktop-media')) {
        // Long medium names wrap inside the viewport, preserving existing descriptions.
        const longName='very-long-original-floppy-name-'.repeat(15)+'.img';
        const chooser=page.waitForEvent('filechooser');await page.locator('#insert-fda').click();
        await(await chooser).setFiles({name:longName,mimeType:'application/octet-stream',buffer:Buffer.alloc(1440*1024)});
        await page.waitForFunction(()=>!document.querySelector('#insert-fda').disabled);
        for(const width of [1280,390,320]){
            await page.setViewportSize({width,height:900});await hover('insert-fda');
            assert((await page.locator('#insert-fda-tooltip').textContent()).includes(longName));
            const box=await page.locator('#insert-fda-tooltip').boundingBox();
            assert(box.x>=0&&box.y>=0&&box.x+box.width<=width+1&&box.y+box.height<=901,JSON.stringify(box));
            assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
            await page.screenshot({path:output+'/'+name+'-'+width+'.png',fullPage:true});
            await page.keyboard.press('Escape');
        }
        await page.evaluate(value=>{document.querySelector('#disk-name').textContent=value;},longName);
        await page.locator('#disk-name').focus();await page.keyboard.press(name==='webkit'?'Alt+Tab':'Tab');await page.keyboard.press(name==='webkit'?'Alt+Shift+Tab':'Shift+Tab');await visible('disk-name');
        assert.equal(await page.locator('#disk-name-tooltip').textContent(),longName);
        await page.keyboard.press('Escape');
        console.log(name+': desktop-media PASS (full names, media, 1280/390/320)');
        }
        if(blocks.has('desktop-fullscreen')) {
        // The desktop fallback intentionally hides its toolbar; touch input reveals it.
        await page.evaluate(()=>document.querySelector('#vm-view').classList.add('touch-input'));
        await page.locator('#fullscreen').click();
        await page.evaluate(()=>document.exitPointerLock?.());await page.waitForFunction(()=>!document.pointerLockElement);
        await hover('fullscreen');
        assert.equal(await page.locator('#fullscreen-tooltip').evaluate(e=>e.closest('#vm-view')?.id),'vm-view');
        assert.equal(await page.locator('#fullscreen-tooltip').textContent(),'Exit fullscreen');
        await page.keyboard.press('Escape');assert(await page.locator('#vm-view').evaluate(e=>e.classList.contains('expanded')));
        await page.locator('#fullscreen').click();assert(await page.locator('#fullscreen').evaluate(e=>!!e.closest('.session-title')));
        console.log(name+': desktop-fullscreen PASS (portal, Escape precedence, return anchor)');
        }
        assert.deepEqual(errors,[]);await page.close();
        }
        if(!blocks.has('touch'))continue;

        const context=await browser.newContext({viewport:{width:390,height:844},hasTouch:true,...(name==='firefox'?{}:{isMobile:true})});
        try {
            const touch=await context.newPage(),touchErrors=await prepare(touch);
            await touch.evaluate(()=>{
                window.touchTrace=[];
                for(const type of ['scroll','pointerdown','pointerup','pointercancel'])document.addEventListener(type,event=>{touchTrace.push({type,target:event.target.id,time:performance.now()});if(touchTrace.length>40)touchTrace.shift();},true);
                window.copied=[];Object.defineProperty(navigator,'clipboard',{configurable:true,value:{async writeText(text){copied.push(text);}}});
                publishing({active:true,state:'seeding',magnet:'magnet:?xs=urn:btpk:'+'11'.repeat(32),replicas:{complete:0,label:'0'}});
            });
            const cdp=name==='chromium'?await context.newCDPSession(touch):null;
            async function down(id) {
                await touch.locator('#'+id+'-anchor').scrollIntoViewIfNeeded();
                // Finish the test's auto-scroll before the hold; scrolling during a hold cancels it.
                await touch.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
                const r=await touch.locator('#'+id+'-anchor').boundingBox(),p={x:r.x+r.width/2,y:r.y+r.height/2};
                if(cdp)await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{...p,id:1}]});
                else await touch.locator('#'+id+'-anchor').dispatchEvent('pointerdown',{pointerId:91,pointerType:'touch',isPrimary:true,clientX:p.x,clientY:p.y,bubbles:true,cancelable:true});
                return p;
            }
            async function up(id) {
                if(cdp)await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
                else {
                    await touch.locator('#'+id+'-anchor').dispatchEvent('pointerup',{pointerId:91,pointerType:'touch',isPrimary:true,bubbles:true,cancelable:true});
                    // Include the compatibility click that browsers can emit after pointerup.
                    await touch.locator('#'+id).dispatchEvent('click',{bubbles:true,cancelable:true});
                }
            }
            for(const id of ['pause','reset','insert-fda','disk-copy-magnet','disk-close','disk-stop-seeding']) {
                const before=await touch.evaluate(()=>({running:vm.is_running(),boots,clicks:actionClicks.length,copies:copied.length}));
                await down(id);await touch.locator('#'+id+'-tooltip').waitFor({state:'visible'});await up(id);
                assert(await touch.locator('#'+id+'-tooltip').isVisible(),id);
                assert.deepEqual(await touch.evaluate(()=>({running:vm.is_running(),boots,clicks:actionClicks.length,copies:copied.length})),before,id+' long press must not act');
                assert.equal(await touch.locator('#reset').getAttribute('data-confirm'),null);
                assert.equal(await touch.evaluate(()=>document.querySelector('#ui-confirm-dialog')?.open||false),false);
                await touch.locator('#disk-identity').tap();assert(await touch.locator('#'+id+'-tooltip').isHidden());
            }
            await touch.locator('#pause').tap();await touch.waitForFunction(()=>!vm.is_running()&&!document.querySelector('#pause').disabled);
            await touch.locator('#pause').tap();await touch.waitForFunction(()=>vm.is_running()&&!document.querySelector('#pause').disabled);
            assert.equal(await touch.evaluate(()=>actionClicks.filter(id=>id==='pause').length),2);
            // A cancelled, moving, scrolling or multi-finger hold must never open help later.
            for(const reason of ['move','scroll','cancel','second-finger']) {
                const p=await down('reset');
                if(cdp) {
                    if(reason==='move')await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:p.x+30,y:p.y,id:1}]});
                    else if(reason==='second-finger')await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{...p,id:1},{x:p.x+40,y:p.y,id:2}]});
                    else if(reason==='cancel')await cdp.send('Input.dispatchTouchEvent',{type:'touchCancel',touchPoints:[]});
                } else if(reason==='move')await touch.locator('#reset-anchor').dispatchEvent('pointermove',{pointerId:91,pointerType:'touch',isPrimary:true,clientX:p.x+30,clientY:p.y,bubbles:true});
                else if(reason==='cancel')await touch.locator('#reset-anchor').dispatchEvent('pointercancel',{pointerId:91,pointerType:'touch',bubbles:true});
                else if(reason==='second-finger')await touch.locator('#disk-identity').dispatchEvent('pointerdown',{pointerId:92,pointerType:'touch',isPrimary:false,bubbles:true});
                if(reason==='scroll')await touch.evaluate(()=>document.dispatchEvent(new Event('scroll')));
                await touch.waitForTimeout(550);assert(await touch.locator('#reset-tooltip').isHidden(),reason);
                if(cdp&&reason!=='cancel')await cdp.send('Input.dispatchTouchEvent',{type:'touchCancel',touchPoints:[]});
                else if(!cdp)await touch.locator('#reset-anchor').dispatchEvent('pointercancel',{pointerId:91,pointerType:'touch',bubbles:true});
            }
            await touch.locator('#fullscreen').tap();
            for(const id of ['touch-drag','touch-right','fullscreen']) {
                const before=await touch.evaluate(()=>({clicks:actionClicks.length,mouse:mouseClicks.length,drag:document.querySelector('#touch-drag').getAttribute('aria-pressed')}));
                await down(id);await touch.locator('#'+id+'-tooltip').waitFor({state:'visible'});await up(id);
                assert.deepEqual(await touch.evaluate(()=>({clicks:actionClicks.length,mouse:mouseClicks.length,drag:document.querySelector('#touch-drag').getAttribute('aria-pressed')})),before,id);
                assert(await touch.locator('#vm-view').evaluate(e=>e.classList.contains('expanded')));
            }
            await touch.locator('#fullscreen').tap();assert(await touch.locator('#vm-view').evaluate(e=>!e.classList.contains('expanded')));
            assert.deepEqual(touchErrors,[]);
            console.log(name+': long press no actions/normal taps/move-scroll-cancel-multitouch/touch controls PASS'+(cdp?' (native CDP touch)':' (Pointer Events plus compatibility click; real taps)'));
        } catch(error) {
            for(const page of context.pages()) {
                console.error(name+' touch diagnostic',await page.evaluate(()=>({trace:window.touchTrace,active:document.activeElement.id,clicks:window.actionClicks,tips:[...document.querySelectorAll('[role=tooltip][aria-hidden=false]')].map(e=>e.id),anchors:[...document.querySelectorAll('.ui-control')].map(e=>({id:e.id,width:e.getBoundingClientRect().width,top:e.getBoundingClientRect().top}))})).catch(String));
                await page.screenshot({path:output+'/'+name+'-touch-failure.png',fullPage:true}).catch(()=>{});
            }
            throw error;
        } finally {await context.close();}
    } catch(error) {
        for(const context of browser.contexts())for(const page of context.pages()) {
            console.error(name+' tooltip events',JSON.stringify(await page.evaluate(()=>window.tooltipTrace).catch(String)));
            console.error(name+' tooltip diagnostic',await page.evaluate(()=>({active:document.activeElement?.id,focusVisible:document.activeElement?.matches(':focus-visible'),tips:[...document.querySelectorAll('[role=tooltip][aria-hidden=false]')].map(e=>e.id),clicks:window.actionClicks,boots:window.boots,status:document.querySelector('#session-status')?.textContent})).catch(String));
            await page.screenshot({path:output+'/'+name+'-failure.png',fullPage:true}).catch(()=>{});
        }
        throw error;
    } finally {await browser.close();}
}} finally {await server.close();await fixture.close();}
