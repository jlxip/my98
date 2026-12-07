import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {build} from 'esbuild';
import {WebSocketServer} from 'ws';
import {chromium,firefox,webkit} from 'playwright';
import {browserOptions} from './browser-options.mjs';
import {torrentPlugins} from '../src/disk/scripts/torrent-plugins.mjs';

const root=resolve('.'),out=resolve('build/torrent-discovery-test');await mkdir(out,{recursive:true});
// Deterministic RTC events exercise repeated failure, budgets and cancellation
// through the production tracker and real WebSockets in all three engines.
const fakePeer=`import {EventEmitter} from 'events';
export default class Peer extends EventEmitter {
 static instances=[];
 constructor(opts={}){super();this.opts=opts;this.initiator=!!opts.initiator;this.destroyed=false;this.connected=false;Peer.instances.push(this);
  queueMicrotask(()=>{if(!this.destroyed&&!Peer.silent)this.emit('signal',{type:'offer',sdp:'fixture'});});}
 signal(data){this.signalled=data;setTimeout(()=>{if(this.destroyed)return;
  if(data.fail){this.emit('error',Error('ICE failed'));this.destroy();}
  else{this.connected=true;this.emit('connect');}},10);}
 destroy(){if(this.destroyed)return;this.destroyed=true;this.emit('close');}
}`;
const stub={name:'deterministic-rtc-failure',setup(b){
 b.onResolve({filter:/^@thaunknown\/simple-peer\/lite.js$/},()=>({path:'peer',namespace:'fixture'}));
 b.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:fakePeer,resolveDir:root}));
}};
await build({
 stdin:{contents:"export {default as Tracker} from 'bittorrent-tracker/websocket-tracker';export {default as Peer} from '@thaunknown/simple-peer/lite.js';export {EventEmitter} from 'events';",resolveDir:root},
 bundle:true,format:'esm',platform:'browser',target:'es2022',alias:{path:'path-browserify',events:'events/'},
 inject:[root+'/src/disk/scripts/browser-platform.js'],define:{global:'globalThis','process.env.NODE_ENV':'"production"'},
 plugins:[stub,...await torrentPlugins(root)],outfile:out+'/fake.js'});
const server=createServer(async(req,res)=>{
 res.setHeader('Content-Type',req.url.endsWith('.js')?'text/javascript':'text/html');
 res.end(req.url.endsWith('.js')?await readFile(out+req.url):'<!doctype html><title>Cold peer discovery regression</title>');
});
const ws=new WebSocketServer({server});let announces=[];
ws.on('connection',(socket,request)=>{
 if(request.url==='/unavailable'){socket.close(1013,'Tracker unavailable');return;}
 socket.on('message',async bytes=>{
 const m=JSON.parse(bytes);if(m.action!=='announce'||!m.offers?.length)return;
 announces.push(m);
 {
  const round=announces.filter(x=>x.info_hash===m.info_hash).length;
  for(const [i,o]of m.offers.entries())socket.send(JSON.stringify({action:'announce',info_hash:m.info_hash,offer_id:o.offer_id,
   peer_id:(m.info_hash==='a'.repeat(20)&&round>2&&i===1?'g':'b').repeat(20),answer:{type:'answer',fail:!(m.info_hash==='a'.repeat(20)&&round>2&&i===1)}}));
 }
});});
await new Promise(r=>server.listen(0,'127.0.0.1',r));const url='http://127.0.0.1:'+server.address().port,results=[];
try{for(const [name,type]of Object.entries({chromium,firefox,webkit})){
 const browser=await type.launch(browserOptions(name));try{
  announces=[];const page=await browser.newPage();await page.goto(url);
  const policy=await page.evaluate(async trackerURL=>{
   const {Tracker,Peer,EventEmitter}=await import('/fake.js');
   const check=(v,m)=>{if(!v)throw Error(m);},sleep=ms=>new Promise(r=>setTimeout(r,ms));
   const until=async(fn,label)=>{const end=performance.now()+4000;while(!fn()&&performance.now()<end)await sleep(10);check(fn(),label);};
   const clients=[],trackers=[],delivered=[];
   const client=hash=>{const c=new EventEmitter();Object.assign(c,{_infoHashBinary:hash.repeat(20),_peerIdBinary:'p'.repeat(20),_defaultAnnounceOpts:()=>({numwant:1})});c.on('warning',()=>{});c.on('peer',p=>delivered.push(p));clients.push(c);return c;};
   const add=c=>{const t=new Tracker(c,trackerURL);trackers.push(t);return t;};
   try{
    const c=client('a'),a=add(c),b=add(c);
    const unavailable=new Tracker(c,trackerURL.replace('/tracker','/unavailable'));trackers.push(unavailable);
    unavailable.announce({event:'started',numwant:1});
    a.announce({event:'started',numwant:1});b.announce({event:'started',numwant:1});
    await until(()=>delivered.some(p=>p.id==='67'.repeat(20)),'fresh peer must recover repeated ICE failure');
    check(a._discovery===b._discovery,'trackers share one torrent budget');
    check(a._discovery.failed.has('62'.repeat(20)),'failed ID is quarantined');
    const bad=Peer.instances.filter(p=>p.signalled?.fail).length;
    await sleep(350);check(Peer.instances.filter(p=>p.signalled?.fail).length===bad,'repeated failed IDs must not negotiate again');
    const live=delivered.find(p=>p.id==='67'.repeat(20));check(live.connected&&!live.destroyed,'healthy connection retained');
    check(trackers.every(t=>!t._recoveryTimer),'success cancels queued recovery on all trackers');
    const independent=add(client('x'));await until(()=>independent.socket.connected,'independent socket ready');
    const p=independent._createPeer();check(independent._acceptPeer(p,'62'.repeat(20)),'failure cache is per torrent');p.destroy();independent.destroy();
    const oldNow=Date.now;Date.now=()=>oldNow()+16000;
    try{const p=a._createPeer();check(a._acceptPeer(p,'62'.repeat(20)),'failed peer can return after cooldown');p.destroy();}finally{Date.now=oldNow;}
    // Silent candidates across three trackers cannot exceed a shared handshake
    // budget; cancelling them cannot resurrect discovery or hang offer generation.
    Peer.silent=true;const c2=client('z'),group=[add(c2),add(c2),add(c2)];await until(()=>group.every(t=>t.socket.connected),'budget sockets ready');
    const other=add(client('y'));await until(()=>other.socket.connected,'other torrent socket ready');
    const existing=Peer.instances.filter(p=>!p.destroyed).length;
    let completed=0;for(const t of group)t._generateOffers(8,()=>completed++);
    check(group[0]._discovery.pending.size===10-existing,'established peers count towards the global outgoing budget');
    let wakeups=0;other.announce=()=>{wakeups++;};
    check(!other._createPeer({initiator:true}),'another torrent/client cannot multiply the outgoing budget');
    const incoming=other._createPeer();check(incoming,'incoming slot remains available to another torrent');other._deliverPeerWhenConnected(incoming);
    const incoming2=group[0]._createPeer();check(incoming2,'second global incoming slot is reserved');group[0]._deliverPeerWhenConnected(incoming2);
    check(Peer.instances.filter(p=>!p.destroyed).length===12&&!group[1]._createPeer(),'pending and connected peers across all clients share twelve slots');
    check(live.connected&&!live.destroyed,'saturating another torrent must retain the working peer');
    const deferred=add(client('d'));await until(()=>deferred.socket.connected,'deferred tracker ready');deferred._recoveryAttempts=1;
    deferred.announce({numwant:3},true);check(deferred._recoveryAttempts===0,'waiting for capacity must not spend a failed-network retry');
    deferred.announce({numwant:3},true);check(deferred._recoveryAttempts===0,'capacity deferral cannot underflow a reset retry budget');deferred.destroy();
    for(const t of group)t.destroy();await sleep(300);
    check(completed===3&&group[0]._discovery.pending.size===0,'close before SDP settles every offer batch');
    check(wakeups>0,'released slots must wake a blocked torrent without waiting for the tracker interval');
    check(group.every(t=>!t._recoveryTimer),'explicit stop leaves no recovery timers');
    other.destroy();Peer.silent=false;
    // Persistent failure spends only two immediate recovery announcements.
    const dead=add(client('q'));await until(()=>dead.socket.connected,'dead socket ready');let sends=0;const send=dead._send.bind(dead);dead._send=v=>{if(v.offers?.length)sends++;send(v);};
    dead.announce({numwant:1});await until(()=>dead._recoveryAttempts===2,'bounded recovery rounds');await sleep(350);
    check(sends===3,'initial request plus two recovery rounds');dead.destroy();
    const prune=add(client('r'));await until(()=>prune.socket.connected,'pruning tracker ready');
    const winner=prune._createPeer(),unanswered=prune._createPeer({initiator:true}),identified=prune._createPeer({initiator:true}),incomingPending=prune._createPeer();
    identified.id='61'.repeat(20);winner.connected=true;winner.emit('connect');
    check(unanswered.destroyed,'a working route releases unanswered outgoing offers for other components');
    check(!identified.destroyed&&!incomingPending.destroyed,'identified negotiations and incoming offers survive');
    for(const peer of [winner,unanswered,identified,incomingPending])peer.destroy();prune.destroy();
    const alone=add(client('s'));await until(()=>alone.socket.connected,'idle publisher tracker ready');alone.announce({numwant:0,left:0});
    const established=alone._createPeer();established.connected=true;established.emit('connect');Peer.silent=true;
    let idleBatch=0;alone._generateOffers(3,()=>idleBatch++);const idleOffers=Object.values(alone.peers);idleOffers[0].id='69'.repeat(20);
    alone._onAnnounceResponse({info_hash:'s'.repeat(20),complete:1,incomplete:0});
    check(idleOffers.slice(1).every(p=>p.destroyed)&&idleBatch===0,'a solitary seed must release unmatched outgoing offers');
    check(!established.destroyed&&!idleOffers[0].destroyed,'empty-swarm ACK must retain established and identified connections');
    idleOffers[0].destroy();check(idleBatch===1,'releasing idle offers must finish the offer batch');established.destroy();alone.destroy();Peer.silent=false;
    return {initialSingleOffer:true,unavailableTrackerIgnored:true,recoveryFanout:3,idleSeedOffersReleased:true,unansweredOfferPruned:true,identifiedOfferPreserved:true,globalBudget:12,connectedBudget:true,crossClientBudget:true,budgetWakeup:true,sharedBudget:12,incomingReserved:2,quarantine:true,expiry:true,perTorrentIsolation:true,failureRecovery:true,healthyPreserved:true,partialOfferCancellation:true,boundedRecovery:true};
   }finally{for(const t of trackers)t.destroy();for(const p of Peer.instances)p.destroy();}
  },url.replace('http:','ws:')+'/tracker');
  const rounds=announces.filter(m=>m.info_hash==='a'.repeat(20));
  assert.equal(rounds.filter(m=>m.event==='started').length,2,'both available trackers start despite another tracker being unavailable');
  assert(rounds.filter(m=>m.event==='started').every(m=>m.offers.length===1),'initial requests contain one offer');
  assert(rounds.some(m=>m.event!=='started'&&m.offers.length===3),'failed initial peers expand recovery to three offers');
  results.push({browser:name,...policy});console.log(JSON.stringify(results.at(-1)));
  await writeFile(out+'/results.json',JSON.stringify(results,null,2)+'\n');
 }finally{await browser.close();for(const s of ws.clients)s.terminate();}}
}finally{for(const s of ws.clients)s.terminate();await new Promise(r=>ws.close(r));server.closeAllConnections();await new Promise(r=>server.close(r));}
