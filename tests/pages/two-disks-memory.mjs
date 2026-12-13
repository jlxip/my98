import assert from 'node:assert/strict';
import {writeFile,mkdir} from 'node:fs/promises';
import {build} from 'esbuild';
import {chromium,webkit} from 'playwright';
import {serveSite} from './server.mjs';
// Bundle the store together with its FeedTorrent imports for the fixture URL.
const {outputFiles:[{text:source}]}=await build({entryPoints:['src/disk/web/torrent-store.js'],bundle:true,format:'esm',write:false});
const results=[];await mkdir('build/two-disks',{recursive:true});
for(const [name,type] of Object.entries({chromium,webkit})){
 const server=await serveSite({headers:true}),browser=await type.launch();
 try{
  const page=await browser.newPage();await page.route('**/memory-store.js',route=>route.fulfill({body:source,contentType:'text/javascript'}));
  await page.goto(server.url);await page.waitForFunction(()=>!document.body.inert);
  const result=await page.evaluate(async()=>{
   const {TorrentPieceStore,PIECE_LENGTH,openTorrentDatabase,clearTorrentCache}=await import('/memory-store.js');
   const call=(store,op,...args)=>new Promise((resolve,reject)=>store[op](...args,(error,value)=>error?reject(error):resolve(value)));
   const hashes=['a1'.repeat(20),'b2'.repeat(20)],stores=hashes.map(infoHash=>new TorrentPieceStore(PIECE_LENGTH,{infoHash,length:128*1048576+PIECE_LENGTH}));
   const snapshots=[];let count=0;
   try{
    for(const mib of [16,64,128]){
     const target=mib*1048576/PIECE_LENGTH;
     for(;count<target;count++)for(let disk=0;disk<2;disk++)await call(stores[disk],'put',count,new Uint8Array(PIECE_LENGTH).fill((count+disk)%251));
     const db=await openTorrentDatabase(),counts=await new Promise((resolve,reject)=>{const tx=db.transaction('pieces'),index=tx.objectStore('pieces').index('hash'),values=[];for(const [i,hash]of hashes.entries())index.count(IDBKeyRange.only(hash)).onsuccess=event=>{values[i]=event.target.result;};tx.oncomplete=()=>resolve(values);tx.onabort=()=>reject(tx.error);});db.close();
     if(counts.some(n=>n!==target)||stores.some(s=>s.memoryBytes>2*1048576))throw Error('Persistent size or RAM limit violated');
     snapshots.push({perDiskMiB:mib,persistentBytes:counts.map(n=>n*PIECE_LENGTH),cacheBytes:stores.map(s=>s.memoryBytes)});
    }
    for(let disk=0;disk<2;disk++)for(const index of [0,127,511])if((await call(stores[disk],'get',index))[0]!==((index+disk)%251))throw Error('Independent cached ciphertext mismatch');
    const put=IDBObjectStore.prototype.put;
    try{IDBObjectStore.prototype.put=function(){throw new DOMException('Injected second-disk quota','QuotaExceededError');};let code;try{await call(stores[1],'put',512,new Uint8Array(PIECE_LENGTH));}catch(error){code=error.code;}if(code!=='STORAGE_FULL')throw Error('Quota failure was not propagated');}
    finally{IDBObjectStore.prototype.put=put;}
    let absent;try{await call(stores[1],'get',512);}catch(error){absent=error.code;}if(absent!=='ENOENT')throw Error('Failed second-disk write was retained');
    return {snapshots,quota:'STORAGE_FULL',failedWriteAbsent:true};
   }finally{for(const store of stores)await call(store,'close');await clearTorrentCache();}
  });
  assert.equal(result.snapshots.length,3);results.push({name,...result});console.log(name,JSON.stringify(result));
 }finally{await browser.close();await server.close();}
}
await writeFile('build/two-disks/memory.json',JSON.stringify(results,null,2));
