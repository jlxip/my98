import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {chromium,webkit} from 'playwright';
import {serveSite} from './server.mjs';
const results=[];
await mkdir('build/two-disks',{recursive:true});
for(const [name,type] of Object.entries({chromium,webkit})) {
    const server=await serveSite({headers:true}),browser=await type.launch();
    try {
        const page=await browser.newPage(),errors=[];page.on('pageerror',error=>errors.push(error.message));
        await page.goto(server.url);await page.waitForFunction(()=>!document.body.inert);
        const result=await page.evaluate(async()=>{
            const {Slop86Disk,MachineDiskBuffer}=await import('./build/disk/web/client.js');
            const checks=[],ok=(value,name)=>{if(!value)throw Error(name);checks.push(name);};
            const rejects=async(work,code)=>{try{await work();}catch(error){ok(error.code===code,'rejected '+code);return;}throw Error('Expected '+code);};
            let armed=false,starts=0,owner;
            const clients=[];
            const make=async events=>{const value=await Slop86Disk.create(events);clients.push(value);await value.unlock('two disks fixture','public fixture password','main');return value;};
            const add=async(client,file)=>{const candidate=await client.prepareDisk({target:'hdb',kind:file?'open':'createEmpty',...(file?{file}:{sizeBytes:1048576})});return client.commitDisk(candidate.token);};
            try {
                owner=await make({onProgress:p=>{if(armed&&p.phase==='encrypt'&&p.completed===0&&++starts===2){armed=false;owner.cancel();}}});
                const primary=await owner.createEmpty(1048576),base1=primary.download.blob;
                const legacy=await owner.saveState(new Uint8Array([1,2,3]).buffer,{version:1,config:{},running:false,compatibility:'fixture'});
                await add(owner);const base2=(await owner.slot('hdb').downloadCurrent()).blob;
                ok((await owner.describe()).disks.hdb.size===1048576,'two independent disks');
                ok((await owner.describe()).disk_id.join()!==(await owner.slot('hdb').describe()).disk_id.join(),'independent disk keys');
                await owner.write(0,new Uint8Array([11]));await owner.slot('hdb').write(0,new Uint8Array([22]));
                ok((await owner.read(0,1))[0]===11&&(await owner.slot('hdb').read(0,1))[0]===22,'separate guest writes');
                await rejects(()=>owner.prepareState(legacy.blob),'INVALID_STATE');
                const state=await owner.saveState(crypto.getRandomValues(new Uint8Array(65536)).buffer,{version:1,config:{},running:false,compatibility:'fixture'});
                await owner.write(0,new Uint8Array([99]));await owner.slot('hdb').write(0,new Uint8Array([88]));
                let candidate=await owner.prepareState(state.blob),view=owner.stateDisk(candidate.token);
                ok(candidate.metadata.version===2&&candidate.disks.hdb.size===1048576,'authenticated topology');
                ok((await view.read(0,1))[0]===11&&(await view.slot('hdb').read(0,1))[0]===22,'both candidate overlays');
                ok((await owner.read(0,1))[0]===99&&(await owner.slot('hdb').read(0,1))[0]===88,'preparation preserves machine');
                await owner.slot('hdb').write(0,new Uint8Array([87]));await rejects(()=>owner.commitState(candidate.token),'INVALID_STATE');await owner.discardState(candidate.token);
                candidate=await owner.prepareState(state.blob);view=owner.stateDisk(candidate.token);await owner.commitState(candidate.token);view.committed=true;
                ok((await view.slot('hdb').read(0,1))[0]===22,'secondary adapter commits with primary');
                const before=await owner.describe();armed=true;starts=0;await rejects(()=>owner.saveMachine(),'CANCELLED');
                const cancelled=await owner.describe();ok(cancelled.disk_id.join()===before.disk_id.join()&&cancelled.disks.hdb.disk_id.join()===before.disks.hdb.disk_id.join()&&cancelled.total_dirty_bytes===1024,'second save cancellation is atomic');
                const saved=await owner.saveMachine();ok(saved.downloads.hda.blob.size===base1.size&&saved.downloads.hdb.blob.size===base2.size,'two complete exports');
                ok((await owner.describe()).total_dirty_bytes===0,'joint save accepts both');
                const reopened=await make();await reopened.open(saved.downloads.hda.blob);await add(reopened,saved.downloads.hdb.blob);
                ok((await reopened.read(0,1))[0]===11&&(await reopened.slot('hdb').read(0,1))[0]===22,'exported pair reopens independently');
                const altered=new Uint8Array(await base2.arrayBuffer());altered[300]^=1;
                const invalid=await make();await invalid.open(base1);await add(invalid,new Blob([altered]));await invalid.write(0,new Uint8Array([77]));
                await rejects(()=>invalid.prepareState(state.blob),'INVALID_STATE');ok((await invalid.read(0,1))[0]===77,'altered base rejection preserves pending writes');
                const original=(await invalid.describe()).disk_id.join();await rejects(()=>invalid.saveMachine(),'CORRUPTION');
                ok((await invalid.describe()).disk_id.join()===original&&(await invalid.read(0,1))[0]===77,'second disk failure preserves first save');
                const pending=await reopened.prepareDisk({target:'hdb',kind:'createEmpty',sizeBytes:1048576});await reopened.discardDisk(pending.token);
                ok((await reopened.slot('hdb').read(0,1))[0]===22,'cancel disk replacement preserves original');
                await rejects(()=>reopened.prepareDisk({target:'hdb',kind:'open',file:new Blob([new Uint8Array(300)])}),'UNSUPPORTED_FORMAT');
                ok((await reopened.slot('hdb').read(0,1))[0]===22,'failed disk replacement preserves original');
                const stale=await reopened.prepareDisk({target:'hdb',kind:'createEmpty',sizeBytes:1048576});await reopened.slot('hdb').write(0,new Uint8Array([23]));await rejects(()=>reopened.commitDisk(stale.token),'OPERATION_FAILED');await reopened.discardDisk(stale.token);ok((await reopened.slot('hdb').read(0,1))[0]===23,'stale replacement preserves later writes');
                const removal=await reopened.prepareDisk({target:'hdb',kind:'remove'});await reopened.commitDisk(removal.token);
                ok(!(await reopened.describe()).disks,'remove second disk returns to monodisk');
                const single=await make();await single.open(base1);await rejects(()=>single.prepareState(state.blob),'INVALID_STATE');
                const old=await single.prepareState(legacy.blob);await single.commitState(old.token);ok((await single.read(0,1))[0]===0,'legacy monodisk state preserved');
                const buffer=new MachineDiskBuffer(owner,1048576,()=>{},(await owner.describe()).disks.hdb);
                buffer.snapshotReady=true;await buffer.drain();ok(buffer.secondary.snapshotReady,'both snapshot barriers');buffer.dispose();
                return {checks};
            }finally{for(const client of clients)await client.close();}
        });
        assert.deepEqual(errors,[]);results.push({name,...result});console.log(name,result.checks.length+' checks PASS');
    }finally{await browser.close();await server.close();}
}
await writeFile('build/two-disks/api.json',JSON.stringify(results,null,2));
