import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {build} from 'esbuild';
import {WebSocketServer} from 'ws';
import {chromium,firefox,webkit} from 'playwright';
import {browserOptions} from './browser-options.mjs';
import {torrentPlugins} from '../src/disk/scripts/torrent-plugins.mjs';

const root=resolve('.'),out=resolve('build/torrent-reconnect-test');await mkdir(out,{recursive:true});
await build({stdin:{contents:"export {default as Tracker} from 'bittorrent-tracker/websocket-tracker';export {EventEmitter} from 'events';export {TorrentLifecycle} from './src/disk/web/torrent-lifecycle.js';",resolveDir:root},bundle:true,format:'esm',platform:'browser',target:'es2022',alias:{path:'path-browserify',events:'events/'},inject:[root+'/src/disk/scripts/browser-platform.js'],define:{global:'globalThis','process.env.NODE_ENV':'"production"'},plugins:await torrentPlugins(root),outfile:out+'/api.js'});
const source=await readFile(out+'/api.js');
const server=createServer((req,res)=>{res.setHeader('Content-Type',req.url==='/api.js'?'text/javascript':'text/html');res.end(req.url==='/api.js'?source:'<!doctype html><title>Shared tracker reconnect regression</title>');});
const ws=new WebSocketServer({noServer:true});let connections=0,announces=[],held=[],hold=false;
const upgrade=(req,socket,head)=>ws.handleUpgrade(req,socket,head,client=>ws.emit('connection',client,req));
server.on('upgrade',(req,socket,head)=>{if(hold)held.push(()=>upgrade(req,socket,head));else upgrade(req,socket,head);});
ws.on('connection',socket=>{connections++;socket.on('message',data=>{
    const message=JSON.parse(data);if(message.action!=='announce')return;
    announces.push({hash:message.info_hash,event:message.event});
    socket.send(JSON.stringify({action:'announce',info_hash:message.info_hash,complete:0,incomplete:0}));
});});
await new Promise(r=>server.listen(0,'127.0.0.1',r));const port=server.address().port,results=[];
async function until(fn,message) {const end=Date.now()+3000;while(!fn()&&Date.now()<end)await new Promise(r=>setTimeout(r,10));assert(fn(),message);}
try {
    for(const [name,type] of Object.entries({chromium,firefox,webkit})) {
        const browser=await type.launch(browserOptions(name));
        try {
            announces=[];const start=connections,page=await browser.newPage();await page.goto('http://127.0.0.1:'+port);
            await page.evaluate(async url=>{
                const {Tracker,EventEmitter,TorrentLifecycle}=await import('/api.js');
                window.trackers=['a','b'].map(hash=>{
                    const client=new EventEmitter();Object.assign(client,{_infoHashBinary:hash.repeat(20),_peerIdBinary:'p'.repeat(20),_defaultAnnounceOpts:()=>({numwant:0})});client.on('warning',()=>{});
                    const tracker=new Tracker(client,url);tracker.announce({event:'started',numwant:0});return tracker;
                });
                window.lifecycle=new TorrentLifecycle({torrents:trackers.map(tracker=>({numPeers:0,discovery:{tracker:{_trackers:[tracker]}}}))});
            },'ws://127.0.0.1:'+port+'/tracker');
            await until(()=>announces.length===2,'both initial consumers must announce');assert.equal(connections-start,1,'initial socket is shared');
            for(let cycle=0;cycle<3;cycle++) {
                for(const socket of ws.clients)socket.terminate();
                await page.waitForFunction(()=>trackers.every(t=>t.destroyed&&t.reconnecting));
                // Force the real retry callbacks into the same turn: both join
                // the new socket before it connects, the race that lost b.
                await page.evaluate(()=>{for(const t of trackers){clearTimeout(t.reconnectTimer);t._openSocket();}});
                await page.waitForFunction(()=>trackers.every(t=>!t.destroyed&&!t.reconnecting&&t.socket.connected),null,{timeout:3000});
                await until(()=>announces.length===(cycle+2)*2,'one reannounce per component and retry');
                assert.deepEqual(announces.slice(-2).map(x=>x.hash).sort(),['a'.repeat(20),'b'.repeat(20)]);
            }
            assert.equal(connections-start,4,'all three retries share one socket');
            for(const socket of ws.clients)socket.terminate();await page.waitForFunction(()=>trackers.every(t=>t.destroyed&&t.reconnecting));
            await page.evaluate(()=>{for(const event of ['focus','online','pageshow'])dispatchEvent(new Event(event));});
            await until(()=>announces.length===10,'page/network resume must bypass pending retry backoff for both consumers');
            await page.waitForFunction(()=>trackers.every(t=>!t.reconnecting&&t.socket.connected));assert.equal(connections-start,5);

            // Stop a consumer while its replacement socket is still connecting.
            hold=true;for(const socket of ws.clients)socket.terminate();await page.waitForFunction(()=>trackers.every(t=>t.destroyed&&t.reconnecting));
            await page.evaluate(()=>{for(const t of trackers)t.resume();});await until(()=>held.length===1,'one held upgrade');
            await page.evaluate(()=>trackers[1].destroy());hold=false;for(const release of held.splice(0))release();
            await until(()=>announces.length===11,'only the surviving consumer may reannounce');
            assert.equal(announces.at(-1).hash,'a'.repeat(20));
            assert(await page.evaluate(()=>trackers[1].destroyed&&!trackers[1].reconnecting&&!trackers[1].reconnectTimer));

            // Explicit stop during backoff must cancel even an already destroyed
            // tracker. Neither lifecycle events nor a stale callback may revive it.
            for(const socket of ws.clients)socket.terminate();await page.waitForFunction(()=>trackers[0].destroyed&&trackers[0].reconnecting);
            const before=connections;
            await page.evaluate(()=>{for(const t of trackers){t.destroy();t.resume();t._openSocket();}dispatchEvent(new Event('online'));});
            await new Promise(r=>setTimeout(r,350));assert.equal(connections,before);
            assert(await page.evaluate(()=>trackers.every(t=>t.destroyed&&!t.reconnecting&&!t.reconnectTimer)));
            await page.evaluate(()=>lifecycle.close());
            results.push({browser:name,reconnectCycles:3,sharedConsumers:true,resume:true,stopWhileConnecting:true,stopDuringBackoff:true,announcements:announces.length});console.log(JSON.stringify(results.at(-1)));
            await writeFile(out+'/results.json',JSON.stringify(results,null,2)+'\n');
        } finally {hold=false;for(const release of held.splice(0))release();await browser.close();for(const socket of ws.clients)socket.terminate();}
    }
} finally {await new Promise(r=>ws.close(r));server.closeAllConnections();await new Promise(r=>server.close(r));}
