import {chromium,firefox,webkit} from 'playwright';
import {browserOptions} from './browser-options.mjs';
import {createServer} from 'node:http';
import {build} from 'esbuild';
import {torrentPlugins} from '../src/disk/scripts/torrent-plugins.mjs';
import {resolve} from 'node:path';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
const root=resolve('.'),out=new URL('../build/torrent-ice-test/',import.meta.url);await mkdir(out,{recursive:true});
await build({stdin:{contents:"export {default as Peer} from '@thaunknown/simple-peer/lite.js';export {default as Tracker} from 'bittorrent-tracker/websocket-tracker';",resolveDir:root},bundle:true,format:'esm',platform:'browser',target:'es2022',alias:{path:'path-browserify',events:'events/'},inject:[root+'/src/disk/scripts/browser-platform.js'],define:{global:'globalThis','process.env.NODE_ENV':JSON.stringify('production')},plugins:await torrentPlugins(root),outfile:new URL('api.js',out).pathname});
const source=await readFile(new URL('api.js',out));
const server=createServer((q,r)=>{r.setHeader('Content-Type',q.url==='/test-api.js'?'text/javascript':'text/html');r.end(q.url==='/test-api.js'?source:'<!doctype html><title>ICE unit tests</title>')});await new Promise(r=>server.listen(0,'127.0.0.1',r));const results=[];
try{for(const [name,type,opts]of[['chromium',chromium,browserOptions('chromium')],['firefox',firefox,browserOptions('firefox')],['webkit',webkit,{}]]){const b=await type.launch(opts);try{const page=await b.newPage();await page.goto('http://127.0.0.1:'+server.address().port);const result=await page.evaluate(async()=>{
 const {Peer,Tracker}=await import('/test-api.js');const assert=(v,m)=>{if(!v)throw Error(m);};const sleep=ms=>new Promise(r=>setTimeout(r,ms));
 class E{constructor(){this.events=new Map();}on(n,fn){const x=this.events.get(n)||[];x.push(fn);this.events.set(n,x);return this;}once(n,fn){const wrap=(...args)=>{this.off(n,wrap);fn(...args);};wrap.original=fn;return this.on(n,wrap);}off(n,fn){this.events.set(n,(this.events.get(n)||[]).filter(x=>x!==fn&&x.original!==fn));return this;}emit(n,...a){for(const fn of[...(this.events.get(n)||[])])fn(...a);return this;}}
 function specimen(early=true){const e=new E(),p=Object.create(Peer.prototype),pc=new EventTarget();pc.localDescription={type:'offer',sdp:''};Object.defineProperty(p,'destroyed',{value:false,writable:true});Object.assign(p,{earlySignal:early,trickle:false,_iceComplete:false,_pc:pc,_id:'test'});for(const n of['on','once','off','emit'])p[n]=e[n].bind(e);return p;}
 const candidate='a=candidate:1 1 udp 123 1.2.3.4 50000 typ srflx raddr 10.0.0.2 rport 60000\r\n';let sends=0;
 const p=specimen();p._signalWhenReady(()=>sends++);p._pc.localDescription.sdp=candidate;p._pc.dispatchEvent(new Event('icecandidate'));await sleep(140);assert(sends===1&&!p._iceComplete&&p._earlyDescriptionSent,'early SDP must not fake gathering');p._iceComplete=true;p.emit('_iceComplete');assert(sends===1,'no second SDP after real completion');
 const host=specimen();let hs=0;host._signalWhenReady(()=>hs++);host._pc.localDescription.sdp='a=candidate:1 1 udp 123 host.local 50 typ host\r\n';host._pc.dispatchEvent(new Event('icecandidate'));await sleep(140);assert(!hs,'host-only retains ordinary gathering');host._iceComplete=true;host.emit('_iceComplete');assert(hs===1&&!host._earlyDescriptionSent,'host-only completion works');
 const tcp=specimen();let ts=0;tcp._signalWhenReady(()=>ts++);tcp._pc.localDescription.sdp=candidate.replace(' udp ',' tcp ');tcp._pc.dispatchEvent(new Event('icecandidate'));await sleep(140);assert(!ts,'TCP-only is not the fast UDP route');tcp.emit('close');
 const done=specimen();let ds=0;done._signalWhenReady(()=>ds++);done._pc.localDescription.sdp=candidate;done._pc.dispatchEvent(new Event('icecandidate'));done._iceComplete=true;done.emit('_iceComplete');await sleep(140);assert(ds===1&&!done._earlyDescriptionSent,'real completion wins the settle race');
 const cancel=specimen();let cs=0;cancel._signalWhenReady(()=>cs++);cancel._pc.localDescription.sdp=candidate;cancel._pc.dispatchEvent(new Event('icecandidate'));cancel.destroyed=true;cancel.emit('close');await sleep(140);assert(!cs,'cancelled signal is never sent');
 const slow=specimen();let ss=0;slow._signalWhenReady(()=>ss++);await sleep(140);slow._pc.localDescription.sdp=candidate;slow._pc.dispatchEvent(new Event('icecandidate'));await sleep(140);assert(ss===1&&!slow._iceComplete,'late STUN works independently of gathering');
 let backups=0;const tracker=Object.create(Tracker.prototype);Object.assign(tracker,{destroyed:false,reconnecting:false,socket:{connected:true},_ordinaryBackup(){backups++;}});const fast=new E();fast.connected=false;tracker._armEarlyFallback(fast);fast.emit('close');await sleep(1600);assert(backups===1&&tracker._earlyFallbackUsed&&!tracker._earlyFallbackJob,'failed early peer starts independent backup');tracker._armEarlyFallback(new E());assert(backups===1,'backup budget is bounded');
 const tracker2=Object.create(Tracker.prototype);Object.assign(tracker2,{destroyed:false,reconnecting:false,socket:{connected:true},_ordinaryBackup(){throw Error('connected peer must not start backup');}});const winner=new E();tracker2._armEarlyFallback(winner);winner.connected=true;winner.emit('connect');assert(!tracker2._earlyFallbackJob,'winning fast connection cancels backup timer');
 const tracker3=Object.create(Tracker.prototype);Object.assign(tracker3,{destroyed:false,reconnecting:false,socket:{connected:true},_ordinaryBackup(){throw Error('destroyed tracker must not start backup');}});tracker3._armEarlyFallback(new E());tracker3.destroyed=true;tracker3._cancelEarlyFallback();await sleep(1600);assert(!tracker3._earlyFallbackJob,'tracker destruction cancels all pending backup work');
 const delivery=Object.create(Tracker.prototype);let delivered=0;Object.assign(delivery,{destroyed:false,client:{emit(){delivered++;}}});const waiting=new E();waiting.connected=false;waiting.destroy=()=>{waiting.destroyed=true;waiting.emit('close');};delivery._deliverPeerWhenConnected(waiting);assert(delivered===0&&delivery._pendingPeerDeliveries.size===1,'unconnected peer is owned but not delivered');waiting.connected=true;waiting.emit('connect');assert(delivered===1&&delivery._pendingPeerDeliveries.size===0,'connected peer delivery releases pending ownership');const doomed=new E();doomed.destroy=()=>{doomed.destroyed=true;doomed.emit('close');};delivery._deliverPeerWhenConnected(doomed);delivery.destroyed=true;delivery._cancelPeerDeliveries();assert(doomed.destroyed&&delivery._pendingPeerDeliveries.size===0,'tracker shutdown owns and closes unconnected delivery');
 // An internal RTC failure must finish the real stream lifecycle, not just
 // close the native peer. Discovery releases ownership on the stream's close.
 const pool={pending:new Set(),connected:new Set(),failed:new Map(),trackers:new Set()};
 const client=new E();Object.assign(client,{_rtcConfig:{iceServers:[]},_defaultAnnounceOpts:()=>({numwant:3})});
 let recovery=0;const lifecycle=Object.create(Tracker.prototype);
 Object.assign(lifecycle,{destroyed:false,reconnecting:false,_stopped:false,_recoveryAttempts:0,socket:{connected:true},client,_discovery:pool,announce(){recovery++;}});pool.trackers.add(lifecycle);
 const failed=lifecycle._createPeer({initiator:false});failed.id='ab'.repeat(20);let closed=0,errors=[];
 failed.on('close',()=>closed++);failed.on('error',error=>errors.push(error));failed.emit('connect');
 const survivor=lifecycle._createPeer();survivor.emit('connect');
 const stale=[lifecycle._createPeer(),lifecycle._createPeer()];
 const iceError=Object.assign(Error('Injected ICE failure'),{code:'ERR_ICE_CONNECTION_FAILURE'});
 failed.__destroy(iceError);failed.__destroy(Error('Repeated failure'));
 await sleep(50);
 assert(pool.connected.has(survivor)&&stale.every(peer=>!peer.destroyed)&&recovery===0,'A surviving connection must preserve pending discovery');
 survivor.destroy();await sleep(300);
 assert(failed.destroyed&&closed===1&&errors.length===1&&errors[0]===iceError,'RTC failure must emit one original error and one stream close');
 assert(stale.every(peer=>peer.destroyed),'Losing the last wire must cancel stale pending offers');
 assert(pool.connected.size===0&&pool.pending.size===0&&recovery===1,'Failed connection must release discovery and permit recovery');
 lifecycle.destroyed=true;clearTimeout(lifecycle._recoveryTimer);
 const blocked=new Peer({initiator:false,trickle:false,config:{iceServers:[]}});let blockedClose=0,blockedErrors=[];
 blocked.on('error',error=>blockedErrors.push(error));blocked.on('close',()=>blockedClose++);
 blocked.write(new Uint8Array([1,2,3]));await sleep(10);assert(typeof blocked._cb==='function','Fixture must hold a write before connect');
 const blockedError=Error('Failed with pending write');blocked.__destroy(blockedError);await sleep(50);
 assert(blocked.destroyed&&blockedClose===1&&blockedErrors.length===1&&blockedErrors[0]===blockedError&&!blocked._cb,'Destroy must release the pending write and close once');
 const throwing=new Peer({initiator:false,trickle:false,config:{iceServers:[]}});let throwingClose=0,throwingErrors=[];
 throwing.on('error',error=>throwingErrors.push(error));throwing.on('close',()=>throwingClose++);
 throwing._connected=true;throwing._channel={readyState:'open',send(){throw Error('Closed during send');},close(){this.readyState='closed';}};
 throwing.write(new Uint8Array([4]));await sleep(50);
 assert(throwing.destroyed&&throwingClose===1&&throwingErrors.length===1&&throwingErrors[0].code==='ERR_DATA_CHANNEL','A synchronous send failure must finish the active write and close');
 return{earlyDoesNotFakeComplete:true,singleSignal:true,hostFallback:true,tcpFallback:true,completeRace:true,signalCancellation:true,lateStun:true,independentBackup:true,boundedBackup:true,winnerCancellation:true,trackerCancellation:true,deferredPeerDelivery:true,pendingDeliveryOwnership:true,pendingDeliveryCancellation:true,rtcClose:true,discoveryReleased:true,pendingWriteClose:true,sendErrorClose:true};
 });results.push({browser:name,...result});console.log(JSON.stringify(results.at(-1)));await writeFile(new URL('unit-results.json',out),JSON.stringify(results,null,2));}finally{await b.close();}}}finally{server.closeAllConnections();await new Promise(r=>server.close(r));}
