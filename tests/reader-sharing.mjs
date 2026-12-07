import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile,mkdir,writeFile} from 'node:fs/promises';
import {resolve,extname} from 'node:path';
import {build} from 'esbuild';
import {WebSocketServer} from 'ws';
import {chromium,firefox,webkit} from 'playwright';
import {browserOptions} from './browser-options.mjs';
import {torrent} from './feedtorrent-fixture.mjs';
import {torrentPlugins} from '../src/disk/scripts/torrent-plugins.mjs';
const root=resolve(process.env.MY98_SHARING_ROOT||'.'),out=resolve('build/reader-sharing-test');await mkdir(out,{recursive:true});
await build({stdin:{contents:"export {default as Wire} from 'bittorrent-protocol';",resolveDir:root},bundle:true,format:'esm',platform:'browser',target:'es2022',alias:{path:'path-browserify',events:'events/'},inject:[root+'/src/disk/scripts/browser-platform.js'],define:{global:'globalThis','process.env.NODE_ENV':'"production"'},plugins:await torrentPlugins(root),outfile:out+'/api.js'});
const api=await readFile(out+'/api.js'),announces=[];
const server=createServer(async(q,r)=>{try{
 if(q.url==='/'){r.setHeader('Content-Type','text/html');r.end('<!doctype html><title>Reader upload policy</title>');return;}
 if(q.url==='/api.js'){r.setHeader('Content-Type','text/javascript');r.end(api);return;}
 let p=new URL(q.url,'http://localhost').pathname;if(p==='/src/torrent/webtorrent.min.js')p='/build/torrent/webtorrent.min.js';
 const file=resolve(root,'.'+p);assert(file.startsWith(root+'/'));r.setHeader('Content-Type',extname(file)==='.wasm'?'application/wasm':'text/javascript');r.end(await readFile(file));
}catch{r.writeHead(404).end();}});
const ws=new WebSocketServer({server});ws.on('connection',socket=>socket.on('message',data=>{const m=JSON.parse(data);if(m.action!=='announce')return;announces.push(m);socket.send(JSON.stringify({action:'announce',info_hash:m.info_hash,complete:0,incomplete:0,interval:120}));}));
await new Promise(r=>server.listen(0,'127.0.0.1',r));const port=server.address().port;
const bytes=Buffer.from(Array.from({length:65536},(_,i)=>(i*31+7)%256)),fixture=torrent(bytes,'disk.my98',16384),results=[];
try{for(const [name,type]of Object.entries({chromium,firefox,webkit})){
 const browser=await type.launch(browserOptions(name));try{
  const page=await browser.newPage();await page.exposeFunction('readerAnnounced',id=>announces.some(m=>m.event==='started'&&m.peer_id===Buffer.from(id,'hex').toString('binary')));page.on('pageerror',e=>console.error(name,e.message));await page.goto('http://127.0.0.1:'+port);
  const before=announces.length;
  const value=await page.evaluate(async({data,metadata,hash,tracker})=>{
   const {WindowTorrents}=await import('/src/disk/web/torrent-window.js');const {default:WebTorrent}=await import('/build/torrent/webtorrent.min.js');const {Wire}=await import('/api.js');
   const check=(v,m)=>{if(!v)throw Error(m);},sleep=ms=>new Promise(r=>setTimeout(r,ms));
   const until=async(fn,label)=>{const end=performance.now()+5000;while(!await fn()&&performance.now()<end)await sleep(10);check(await fn(),label);};
   const deadline=async(p,label)=>Promise.race([p,new Promise((_,reject)=>setTimeout(()=>reject(Error(label)),5000))]);
   const transports=[],clients=[],connections=[];
   const link=async(a,b)=>{
    // Exercise real BEP messages through browser streams; transport negotiation
    // is covered separately and does not determine the upload permission.
    const p=new Wire('webrtc'),q=new Wire('webrtc');connections.push(p,q);
    p.on('error',()=>{});q.on('error',()=>{});
    for(const [torrent,wire]of[[a,p],[b,q]]){
     torrent._onWire(wire);wire.once('close',()=>{const i=torrent.wires.indexOf(wire);if(i>=0)torrent.wires.splice(i,1);});
     wire.on('upload',n=>{torrent.uploaded+=n;torrent._uploadSpeed(n);});
    }
    p.pipe(q).pipe(p);p.handshake(a.infoHash,a.client.peerId,{fast:true});q.handshake(b.infoHash,b.client.peerId,{fast:true});
    await until(()=>p.peerId&&q.peerId,'wire handshake');
   };
   class EmptyStore{get(_i,o,cb){if(typeof o==='function')cb=o;queueMicrotask(()=>cb(Error('missing')));}put(_i,_b,cb){queueMicrotask(()=>cb());}close(cb){queueMicrotask(()=>cb?.());}destroy(cb){this.close(cb);}}
   const spy=async target=>{
    const c=new WebTorrent({dht:false,lsd:false,utp:false,tracker:false,webSeeds:false});clients.push(c);c.on('error',()=>{});
    const t=c.add(new Uint8Array(metadata),{announce:[],urlList:[],store:EmptyStore,storeCacheSlots:0,deselect:true,uploads:false});await deadline(new Promise(r=>t.ready?r():t.once('ready',r)),'spy ready');
    await link(t,target);const wire=t.wires[0],messages=[];wire.on('extended',(ext,buf)=>{if(ext==='ut_metadata'){const text=new TextDecoder().decode(buf);if(text.includes('8:msg_typei1e'))messages.push('data');if(text.includes('8:msg_typei2e'))messages.push('reject');}});
    wire.interested();wire.ut_metadata._request(0);target._rechoke();await sleep(150);
    return {wire,messages,t,targetWire:target.wires.at(-1)};
   };
   try{
    const source=new WindowTorrents();transports.push(source);const publishes=typeof source.seedPrepared==='function';
    if(publishes)await source.seedPrepared({metadata:new Uint8Array(metadata),blob:new Blob([new Uint8Array(data)]),kind:'disk'});
    else{await source.initialize();class SeedStore extends EmptyStore{constructor(size){super();this.size=size;}get(index,o,cb){if(typeof o==='function'){cb=o;o={};}const start=index*this.size+(o?.offset||0),length=o?.length||this.size;queueMicrotask(()=>cb(null,new Uint8Array(data.slice(start,start+length))));}}const seeded=source.client.add(new Uint8Array(metadata),{announce:[],urlList:[],store:SeedStore,storeCacheSlots:0,skipVerify:true,deselect:true});await deadline(new Promise(r=>seeded.ready?r():seeded.once('ready',r)),'seed fixture ready');}
    const seed=source.client.torrents[0];
    check(seed._rechokeNumSlots>0,'explicit publication must permit uploads');
    const reader=new WindowTorrents({sources:{gateways:[],trackers:[tracker]}});transports.push(reader);await reader.open({infoHash:hash,metadata:new Uint8Array(metadata),kind:'disk'});const t=reader.entry(hash).torrent;
    // The manual wire can finish before RTC offers announce to the tracker.
    await until(()=>window.readerAnnounced(reader.client.peerId),'reader announced before manual download');
    await link(t,seed);const first=await deadline(reader.read({infoHash:hash,offset:0,length:198}),'default reader download');check(first.every((v,i)=>v===data[i]),'download bytes');check(!t.done,'partial reader fixture');
    const partial=await spy(t);check(partial.wire.peerChoking,'partial reader stays choked');check(!partial.wire.peerPieces.get(0),'partial reader advertises no pieces');check(!partial.wire.peerExtendedHandshake.metadata_size,'reader advertises no metainfo');check(partial.messages.includes('reject')&&!partial.messages.includes('data'),'reader rejects metadata requests');check(t.uploaded===0,'partial reader uploads no payload');
    // Exercise the protocol's allowed-fast receive path even while choked.
    partial.targetWire.allowedFastSet.push(0);partial.targetWire._onRequest(0,0,16384);await sleep(20);
    check(t.uploaded===0&&partial.wire.downloaded===0,'uploads disabled also rejects allowed-fast requests');
    const all=await deadline(reader.read({infoHash:hash,offset:0,length:data.length}),'full reader download');check(all.every((v,i)=>v===data[i]),'complete bytes');await until(()=>t.done&&!t.discovery,'completed reader leaves discovery');
    const full=await spy(t);check(full.wire.peerChoking&&!full.wire.peerPieces.get(0),'completed reader cannot seed');check(full.messages.includes('reject')&&!full.messages.includes('data')&&t.uploaded===0,'completed reader uploads neither metadata nor payload');
    const readerId=reader.client.peerId;await reader.close();
    const cached=new WindowTorrents();transports.push(cached);await cached.open({infoHash:hash,metadata:new Uint8Array(metadata),kind:'disk'});await until(()=>cached.entry(hash).torrent.done&&!cached.entry(hash).torrent.discovery,'cached reader remains offline');check((await cached.read({infoHash:hash,offset:0,length:198})).every((v,i)=>v===data[i]),'cache reads without peers');
    const opt=new WindowTorrents({seeding:true});transports.push(opt);await opt.open({infoHash:hash,metadata:new Uint8Array(metadata),kind:'disk'});await until(()=>opt.entry(hash).torrent.done,'opt-in cache scan');const sharing=opt.entry(hash).torrent;
    const enabled=await spy(sharing);await until(()=>!enabled.wire.peerChoking,'explicit opt-in unchokes');check(enabled.wire.peerPieces.get(0),'explicit opt-in advertises cached pieces');check(enabled.messages.includes('data'),'explicit opt-in shares metadata');
    const shared=await deadline(new Promise((resolve,reject)=>enabled.wire.request(0,0,16384,(e,b)=>e?reject(e):resolve(b))),'explicit upload');check(shared.every((v,i)=>v===data[i])&&sharing.uploaded===16384,'explicit opt-in uploads exact bytes');
    const {Slop86Disk}=await import('/build/disk/web/client.js');
    for(const mode of [undefined,false,true]){const disk=await Slop86Disk.create(mode===undefined?{}:{seeding:mode});try{await disk.torrentHost.execute('create',{session:'torrent:1',sources:{gateways:[],trackers:[]}});check(disk.torrentHost.sessions.get('torrent:1').seeding===(mode===true),'public API propagates explicit seeding mode');}finally{await disk.close();}}
    let invalid=false;try{await Slop86Disk.create({seeding:'true'});}catch(e){invalid=e instanceof TypeError;}check(invalid,'invalid configuration rejected');
    return {readerId,partialNoUpload:true,fastRequestsRejected:true,publicApiModes:true,fullNoUpload:true,noMetadataUpload:true,completedUnregistered:true,cacheOffline:true,explicitReaderShares:true,explicitPublicationShares:publishes?true:"not available in pinned consumer"};
   }finally{for(const p of connections)p.destroy();await Promise.allSettled(transports.map(t=>t.close()));await Promise.all(clients.map(c=>new Promise(r=>c.destroy(r))));}
  },{data:[...bytes],metadata:[...fixture.metadata],hash:fixture.hash,tracker:'ws://127.0.0.1:'+port});
  const peer=Buffer.from(value.readerId,'hex').toString('binary'),messages=announces.slice(before).filter(m=>m.peer_id===peer);assert(messages.some(m=>m.event==='started'),'reader announced while downloading');assert(messages.some(m=>m.event==='stopped'),'completed reader stopped announcing');assert(!messages.some(m=>m.event==='completed'||m.left===0),'reader never advertised a seed');const started=messages.filter(m=>m.event==='started');assert(started.every(m=>m.numwant===1&&m.offers.length===1),'readers announce one initial offer without enabling uploads');value.initialOffers=started[0].offers.length;delete value.readerId;
  results.push({browser:name,...value});console.log(JSON.stringify(results.at(-1)));await writeFile(out+'/results.json',JSON.stringify(results,null,2)+'\n');
 }finally{await browser.close();}}
}finally{for(const s of ws.clients)s.terminate();await new Promise(r=>ws.close(r));server.closeAllConnections();await new Promise(r=>server.close(r));}
