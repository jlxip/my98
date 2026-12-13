/** Private DHT + real WebRTC receiver; no production gateway or user identity. */
import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {chromium,webkit} from 'playwright';
import {serveSite,quietAudio} from './pages/server.mjs';
import {coldReader} from './publishing-reader.mjs';
import {localIce} from './local-ice.mjs';
const root=resolve('.'),ft=resolve(process.env.MY98_FEEDTORRENT_TEST_ROOT||'build/feedtorrent');
const output=join(root,'build/two-disks/native-'+Date.now());await mkdir(output,{recursive:true});process.chdir(ft);
const {dhtNetwork,startApp,wait}=await import(pathToFileURL(join(ft,'dev/tests/helpers.mjs')));
const {signaling}=await import(pathToFileURL(join(ft,'dev/tests/webtorrent-fixture.mjs')));
const {default:parseTorrent}=await import(pathToFileURL(join(ft,'dev/node_modules/parse-torrent/index.js')));
const {freePort,proxy,checkSignature}=await import(pathToFileURL(join(ft,'dev/tests/dht-gateway-fixture.mjs')));
let net,tr,app,gateway,site,browser,ice;const report=[];
try{
 net=await dhtNetwork({verify:checkSignature});await wait(()=>net.nodes.every(n=>n.nodes.toArray().length===2),'DHT routing');ice=await localIce();tr=await signaling(join(output,'tls'));
 app=await startApp(join(output,'replica'),['--dht-bootstrap',net.bootstrap.map(n=>n.host+':'+n.port).join(',')],{env:tr.env});
 const port=await freePort();await app.command({type:'configure',settings:{...(await app.api()).settings,webtorrent_trackers:[tr.url],webtorrent_stun_server:'',dht_gateway:{enabled:true,allow_publish:true,listen:'127.0.0.1:'+port}}});
 gateway=await proxy(join(output,'proxy'),'http://127.0.0.1:'+port);const sources={gateways:[gateway.url],trackers:[tr.url]};site=await serveSite({root:join(root,'build/site'),headers:true,sources});
 for(const [name,engine] of Object.entries({chromium,webkit})){
  const iceServers=name==='webkit'?ice.iceServers:[];if(name==='webkit')await app.command({type:'configure',settings:{...(await app.api()).settings,webtorrent_stun_server:ice.address}});
  browser=await engine.launch();const context=await browser.newContext({ignoreHTTPSErrors:true});await context.addInitScript(quietAudio);
  await context.addInitScript(iceServers=>{const Original=RTCPeerConnection;globalThis.RTCPeerConnection=new Proxy(Original,{construct(T,args,N){args[0]={...args[0],iceServers};return Reflect.construct(T,args,N);}});},iceServers);
  const page=await context.newPage(),errors=[];page.on('pageerror',error=>errors.push(error.message));page.setDefaultTimeout(120000);
  await page.goto(tr.page);await page.goto(gateway.page);await page.goto(site.url);await page.waitForFunction(()=>!document.body.inert);
  let publication=await page.evaluate(async({sources,name})=>{
   const {Slop86Disk}=await import('/build/disk/web/client.js');window.client=await Slop86Disk.create({onPublishing:value=>window.publishing=value});
   await client.unlock('two-disks '+name,'public test password','main');await client.createEmpty(524288);
   const second=await client.prepareDisk({target:'hdb',kind:'createEmpty',sizeBytes:524288});await client.commitDisk(second.token);
   await client.write(10000,new Uint8Array([41]));await client.slot('hdb').write(10000,new Uint8Array([42]));
   window.readKey=await client.exportReadOnlyKey();return client.publishDisk({sources});
  },{sources,name});assert.equal(publication.state,'seeding',JSON.stringify(publication));
  await app.command({type:'follow_post',uri:publication.magnet,config:{name:'two-disks '+name,mode:'mirror_all',automatic_limit:null}});
  const copied=async(publication)=>{
   const post=(await app.api()).posts.find(p=>p.magnet===publication.magnet);await app.command({type:'refresh_post',id:post.id});
   const hash=new URL(publication.catalogMagnet).searchParams.get('xt').slice(9);
   const parent=await wait(async()=>{const t=(await app.api()).transfers.find(t=>t.id===hash);if(t?.error)throw Error(t.error);return t?.total>0&&t.verified===t.total&&t;},'complete catalog',90000);
   const result={};
   for(const item of parent.files.filter(f=>/\/(disk2?|state|profile)\.torrent$/.test('/'+f.name))){
    const kind=item.name.split('/').at(-1).slice(0,-8),meta=await parseTorrent(await readFile(join(parent.save_path,item.name)));
    const child=await wait(async()=>{const t=(await app.api()).transfers.find(t=>t.id===meta.infoHash);if(t?.error)throw Error(t.error);return t?.total>0&&t.verified===t.total&&t;},'complete '+kind,90000);
    result[kind]={hash:meta.infoHash,file:join(child.save_path,child.files.find(f=>!f.name.includes('.pad/')).name)};
   }
   await wait(()=>page.evaluate(()=>publishing?.replicas?.complete>=1),'one receiver has entire machine',90000);return result;
  };
  const base=await copied(publication);assert(base.disk&&base.disk2);console.log(name,'two disks replicated');
  publication=await page.evaluate(async({sources,name})=>{
   await client.close();const {Slop86Disk}=await import('/build/disk/web/client.js');window.client=await Slop86Disk.create({onPublishing:value=>window.publishing=value});
   await client.unlock('two-disks '+name,'public test password','main');await client.openRemote({sources,prefetchScope:'none',waitForFinal:true});
   await client.startLoadAnalysis({origin:'boot'});await client.read(0,512);await client.slot('hdb').read(0,512);window.profiles=await client.finishLoadAnalysis();
   await client.write(10000,new Uint8Array([51]));await client.slot('hdb').write(10000,new Uint8Array([52]));
   const {compatibility}=await import('/src/browser/machine-factory.js');window.compat=await compatibility();const config={memory_size:32*1048576,vga_memory_size:1048576,boot_order:0x312,acpi:false,network:'ne2k'};
   window.state=(await client.saveState(new Uint8Array([7,8,9]).buffer,{version:1,config,compatibility:compat,running:false})).blob;
   return client.publishUpdate({action:'state',file:state,sources,compatibility:compat});
  },{sources,name});assert.equal(publication.state,'seeding',JSON.stringify(publication));
  const state=await copied(publication);assert.equal(state.disk.hash,base.disk.hash);assert.equal(state.disk2.hash,base.disk2.hash);
  publication=await page.evaluate(sources=>client.publishUpdate({action:'profiles',profiles,remove:[],sources,compatibility:compat}),sources);assert.equal(publication.state,'seeding',JSON.stringify(publication));
  const full=await copied(publication);assert.equal(full.state.hash,state.state.hash);assert.equal(JSON.parse(await readFile(full.profile.file,'utf8')).length,2);
  const readKey=await page.evaluate(()=>window.readKey);await page.evaluate(()=>client.close());await context.close();
  const cold=await coldReader(browser,{site,gateway,tracker:tr,iceServers});
  const restored=await cold.page.evaluate(async({readKey,sources})=>{
   const {Slop86Disk}=await import('/build/disk/web/client.js');const reader=await Slop86Disk.create();
   try{await reader.openRemoteReadOnly({readKey,sources,prefetchScope:'none',waitForFinal:true});const prepared=await reader.prepareState({publication:true});await reader.commitState(prepared.token);return {metadata:prepared.metadata.version,bytes:[(await reader.read(10000,1))[0],(await reader.slot('hdb').read(10000,1))[0]],state:Array.from(new Uint8Array(prepared.state))};}
   finally{await reader.close();}
  },{readKey,sources});assert.deepEqual(restored,{metadata:2,bytes:[51,52],state:[7,8,9]});
  const transport=await cold.verify();await cold.context.close();assert.deepEqual(errors,[]);if(name==='webkit')assert(ice.requests>0);report.push({localStunRequests:ice.requests,name,base,full,restored,transport});await browser.close();browser=undefined;
  await writeFile(join(output,'report.json'),JSON.stringify({status:'PASS',report},null,2));console.log(name,'native double state/profile publication and offline publisher restore PASS');
 }
}catch(error){await writeFile(join(output,'failure.json'),JSON.stringify({error:String(error),stack:error.stack,report,app:app?await app.api().catch(()=>null):null,logs:app?.logs},null,2));throw error;}
finally{await browser?.close();await site?.close();await gateway?.stop();await app?.stop();await tr?.stop();await net?.stop();await ice?.stop();}
