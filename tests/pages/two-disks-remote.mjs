import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {chromium,webkit} from 'playwright';
import {serveSite} from './server.mjs';
import {publicationFixture,installPublicationFixture} from './publication-fixture.mjs';
import {torrent,catalog,record,key,sha1,salt} from '../feedtorrent-fixture.mjs';
const fixture=await publicationFixture(),second=torrent(fixture.b.bytes,'disk2.my98'),dual=catalog([['disk.torrent',fixture.a],['disk2.torrent',second]]);
const extra=[second,dual],wire=fixture.wire.bind(fixture);fixture.wire=()=>({...wire(),...Object.fromEntries(extra.map(t=>[t.hash,{metadata:Array.from(t.metadata),bytes:Array.from(t.bytes)}]))});
const results=[];await mkdir('build/two-disks',{recursive:true});
try{for(const [name,type] of Object.entries({chromium,webkit})){
 const server=await serveSite({headers:true}),browser=await type.launch();
 try{
  const page=await browser.newPage(),errors=[];page.on('pageerror',error=>errors.push(error.message));
  await page.route('**/dht/mutable/**',route=>route.fulfill({status:route.request().method()==='PUT'?200:404,contentType:'application/json',body:route.request().method()==='PUT'?JSON.stringify({acknowledged_nodes:1,target:sha1(Buffer.concat([Buffer.from(key,'hex'),salt])).toString('hex')}):'{}'}));
  await page.goto(server.url);await page.waitForFunction(()=>!document.body.inert);await installPublicationFixture(page,fixture,dual);
  const result=await page.evaluate(async({dual,mono,key,sources})=>{
   const {Slop86Disk}=await import('/build/disk/web/client.js'),{metadataInfoHash,verifyMetadata}=await import('/src/disk/web/torrent-protocol.js');
   const {compatibility}=await import('/src/browser/machine-factory.js');
   const {observeRecord}=await import('/src/disk/web/torrent-records.js'),{default:init,verify}=await import('/build/disk/pkg/slop86_disk.js');await init();
   const checks=[],ok=(v,name)=>{if(!v)throw Error(name);checks.push(name);};
   const clients=[],make=async(readOnly=false)=>{
    const client=await Slop86Disk.create();clients.push(client);
    const original=client.torrentHost.createTransport;
    client.torrentHost.createTransport=(...args)=>{
     const transport=original(...args);transport.trackPublication=()=>{};transport.referencePublication=async()=>{};transport.releaseSeed=async()=>{};
     transport.seedPrepared=async({metadata,blob})=>{const hash=await metadataInfoHash(metadata);fixtureEntries[hash]={metadata,bytes:new Uint8Array(await blob.arrayBuffer())};return {infoHash:hash};};return transport;
    };
    if(!readOnly)await client.unlock('disk fixtures','public compatibility password','main');return client;
   };
   let owner,reader;
   try{
    owner=await make();let description=await owner.openRemote({sources,prefetchScope:'none'});
    ok(description.disks.hdb.remote.infoHash===dual.second,'authenticated remote disk2');
    ok((await owner.read(1024,1))[0]===0&&(await owner.slot('hdb').read(1024,1))[0]===42,'lazy remote reads for both slots');
    const readKey=await owner.exportReadOnlyKey();reader=await make(true);await reader.openRemoteReadOnly({readKey,sources,prefetchScope:'none'});
    ok((await reader.slot('hdb').read(1024,1))[0]===42,'identity read key opens both disks');
    let code;try{await reader.saveMachine();}catch(error){code=error.code;}ok(code==='READ_ONLY','reader cannot save pair');
    await owner.startLoadAnalysis({origin:'boot'});await owner.read(0,512);await owner.slot('hdb').read(0,512);
    const profiles=await owner.finishLoadAnalysis();ok(profiles.length===2&&profiles.every(p=>p.version===3)&&profiles[1].slot==='hdb','load profiles identify both slots');
    await owner.write(1024,new Uint8Array([13]));await owner.slot('hdb').write(1024,new Uint8Array([14]));
    const config={memory_size:32*1048576,vga_memory_size:1048576,boot_order:0x312,acpi:false,network:'ne2k'},compat=await compatibility();
    const state=await owner.saveState(new Uint8Array([1,2,3,4]).buffer,{version:1,config,compatibility:compat,running:false});
    let publication=await owner.publishUpdate({action:'state',file:state.blob,sources,compatibility:compat});ok(publication.state==='seeding','publish double state');
    await owner.publishUpdate({action:'profiles',profiles,remove:[],sources,compatibility:compat});
    const latest=await owner.publicationDetails({sources});ok(latest.hasState&&latest.profiles.length===2,'state/profile updates preserve second disk');
    let update=await reader.prepareRemoteUpdate();ok(update.description.disks.hdb.remote.infoHash===dual.second,'prepare new pair publication');
    const view=reader.remoteUpdateDisk(update.token),prepared=await view.prepareState({publication:true});ok(prepared.metadata.version===2,'published state topology');
    ok((await view.read(1024,1))[0]===13&&(await view.slot('hdb').read(1024,1))[0]===14,'published candidate has both overlays');
    await reader.commitRemoteUpdate(update.token,{discardChanges:true});view.committed=true;
    ok((await view.slot('hdb').read(1024,1))[0]===14,'remote adapter handoff commits both slots');
    await owner.stopSeeding();const current=await owner.publishDisk({sources});ok(current.state==='seeding','publish changed machine pair');
    // Parse the current signed catalog through a fresh reader.
    const fresh=await make(true);const opened=await fresh.openRemoteReadOnly({readKey,sources,prefetchScope:'none'});
    ok(!!opened.disks.hdb&&!opened.remote.stateInfoHash,'disk publication keeps both bases and removes incompatible state');
    ok((await fresh.read(1024,1))[0]===13&&(await fresh.slot('hdb').read(1024,1))[0]===14,'published pair contains both changed disks');
    // A higher signed mono snapshot removes hdb only after the joint commit.
    await announcePublication(mono);
    update=await fresh.prepareRemoteUpdate();ok(!update.description.disks,'candidate mono topology');
    ok((await fresh.slot('hdb').read(1024,1))[0]===14,'old second remains before update commit');
    await fresh.commitRemoteUpdate(update.token,{discardChanges:true});ok(!(await fresh.describe()).disks,'update can remove second disk');
    const mixed=await owner.prepareDisk({target:'hdb',kind:'createEmpty',sizeBytes:524288});await owner.commitDisk(mixed.token);
    // Pending writes in the remote base are unrelated to an analysis at cold boot.
    await owner.discardWrites();await owner.startLoadAnalysis({origin:'boot'});await owner.read(0,512);const mixedProfiles=await owner.finishLoadAnalysis();
    ok(mixedProfiles.length===1&&mixedProfiles[0].slot==='hda','mixed local/remote machine analyzes its remote disk');
    const remove=await owner.prepareDisk({target:'hdb',kind:'remove'});await owner.commitDisk(remove.token);await owner.stopSeeding();
    const external=await owner.publishDisk({slot:'hdb',kind:'encrypted',file:new Blob([fixtureEntries[dual.second].bytes]),sources});
    ok(external.state==='seeding'&&!(await owner.describe()).disks,'external Disk 2 publication preserves the opened topology');
    const externalReader=await make(true);await externalReader.openRemoteReadOnly({readKey,sources,prefetchScope:'none'});
    ok((await externalReader.slot('hdb').read(1024,1))[0]===42,'external Disk 2 is published with the original first disk');


    return {checks};
   }finally{for(const client of clients)await client.close();}
  },{dual:{second:second.hash},mono:record(fixture.ca.hash,'9007199254740994'),key,sources:{gateways:[server.url.slice(0,-1)],trackers:['wss://fixture.invalid']}});
  assert.deepEqual(errors,[]);results.push({name,...result});console.log(name,result.checks.length+' remote checks PASS');
 }finally{await browser.close();await server.close();}
}}finally{await fixture.close();await writeFile('build/two-disks/remote.json',JSON.stringify(results,null,2));}
