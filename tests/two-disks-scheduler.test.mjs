import test from 'node:test';
import assert from 'node:assert/strict';
import {RemotePublication} from '../src/disk/web/torrent-remote.js';
const a='ab'.repeat(20),b='cd'.repeat(20);
const tick=()=>new Promise(resolve=>setTimeout(resolve,0));
test('two disks share background budget, prioritize demand and retain a shared transport',async()=>{
 const enabled=new Map(),calls=[];let release,started;
 const reading=new Promise(resolve=>{started=resolve;});
 const io={notify(){},async call(op,args){calls.push([op,args]);if(op==='background')enabled.set(args.infoHash,args.enabled);if(op==='read'){started();return new Promise(resolve=>{release=()=>resolve(new Uint8Array(args.length));});}}};
 const root=new RemotePublication(io,{gateways:[],trackers:[]});root.publication={disk:a,disk2:b};root.size=4194304;
 for(const hash of [a,b])root.metadata.set(hash,{infoHash:hash,size:4194304,metadata:new Uint8Array([1])});
 const second=await root.diskView('disk2');await root.refreshBackground();
 assert.equal(enabled.get(a),true);assert.equal(enabled.get(b),false);
 root.progress({infoHash:a,complete:true});await root.refreshBackground();assert.equal(enabled.get(a),false);assert.equal(enabled.get(b),true);
 const pending=second.read(0,512);await reading;assert.equal(enabled.get(a),false);assert.equal(enabled.get(b),false);release();assert.equal((await pending).length,512);
 await root.refreshBackground();assert.equal(enabled.get(b),true);
 await root.close();assert.equal(root.closed,false,'the secondary still owns the transport');
 await second.close();assert.equal(root.closed,true);assert.equal(calls.filter(([op])=>op==='close').length,1);
});
test('storage failures in either source propagate without converting them into misses',async()=>{
 const fault=Object.assign(Error('IndexedDB read failed'),{code:'STORAGE_ERROR'});
 const io={notify(){},async call(op){if(op==='read')throw fault;}};
 const root=new RemotePublication(io,{gateways:[],trackers:[]});root.publication={disk:a,disk2:b};root.size=4194304;
 for(const hash of [a,b])root.metadata.set(hash,{infoHash:hash,size:4194304,metadata:new Uint8Array([1])});
 const second=await root.diskView('disk2');
 await assert.rejects(root.read(0,512),error=>error===fault);await assert.rejects(second.read(0,512),error=>error===fault);
 assert.equal(root.demands,0);await root.close();await second.close();
});
