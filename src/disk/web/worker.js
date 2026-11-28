import init, {Vault,verify,publication_piece_hash,publication_metadata,publication_catalog} from "../pkg/slop86_disk.js";
import {BootAnalysis} from "./boot-analysis.js";
import {encodeState, decodeState} from "./state-format.js";
import {WorkerProtocol} from "./worker-protocol.js";
import {TorrentPort} from "./torrent-port.js";
import {RemotePublication,transportFailure} from "./torrent-remote.js";
import {sha256} from "@noble/hashes/sha2.js";
import {sha1} from "@noble/hashes/legacy.js";
import {component} from "./publication-update.js";
import {hex,metadataInfoHash,PUBLICATION_SALT} from "./torrent-protocol.js";
import {torrentSources} from "./torrent-sources.js";
import {PublicationJob} from "./publication-publisher.js";
import {prepareUpdate} from "./publication-update.js";
import {cachedRecord} from "./torrent-records.js";
const sources = new Map();
let stateCandidate, stateSerial = 0;
let remoteCandidate,remoteSerial=0,readCapability;
async function dropRemoteCandidate() {
    const candidate=remoteCandidate;remoteCandidate=undefined;
    if(candidate?.machineValues){for(const value of candidate.machineValues.values())await disposeSlot(value);}
    else if(candidate){candidate.vault.free();await remove(candidate.source);}
}
const publicationEvent=status=>self.postMessage({type:'publication',...status});
function dropState() {
    if(stateCandidate?.prefetchId!==undefined)
        sources.get(stateCandidate.source)?.discardStartupPrefetch(stateCandidate.prefetchId);
    stateCandidate?.vault.free();stateCandidate=undefined;
}
let identity;
let networkBytes = 0, networkRequests = 0;
let vault, sourceId = 0, current, prepared, nextDownload = 0;
let bootAnalysis;
let restoredOrigin, freshRestore=false;
const originFor = kind => {
    if(kind==='boot')return {kind:'boot'};
    if(kind==='restored' && restoredOrigin)return {...restoredOrigin};
    throw fail('OPERATION_FAILED','Restore a state before selecting its load profile');
};
let protocol;
let torrentIO;
let publisher;
const stateHashes=new Map();
let readBytes = 0, readCalls = 0, progressAt = new Map(), initError;
const fail = (code, message) => Object.assign(new Error(message), {code});
const describe = () => ({...JSON.parse(vault.describe()), ...(sources.get(current)?.remote ? {remote:sources.get(current).remote} : {})});
const source = value => { const id = `source:${++sourceId}`; sources.set(id, {size:value.size, blob:value, read:async(offset,length)=>new Uint8Array(await value.slice(offset,offset+length).arrayBuffer())}); return id; };
const remove = async id => {const input=sources.get(id);sources.delete(id);await input?.close?.();};
globalThis.slopDiskCancelled = () => protocol?.cancelled() || false;
function check() { if(globalThis.slopDiskCancelled()) throw fail("CANCELLED", "Operation cancelled"); }
globalThis.slopDiskRead = async (id, offset, length) => {
    check(); const input = sources.get(id);
    if(!input || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0 || offset + length > input.size) throw fail("IO_ERROR", "Source range unavailable");
    const bytes = await input.read(offset, length, protocol.signal);
    check();
    if(bytes.length !== length) throw fail("IO_ERROR", "Short source read");
    readBytes += length; readCalls++; return bytes;
};
function torrentProgress(session,value) {
    if(publisher?.session===session&&value.replicas)publisher.replication(value.replicas);
    if(publisher?.session===session&&value.error)publisher.seedingError(value.error);
    for(const [id,input] of sources) {
        if(input.session!==session)continue;
        input.progress(value);
        const slot=[...slots].find(([,value])=>value?.current===id)?.[0];
        if(slot&&value.infoHash===input.publication.disk)self.postMessage({type:'progress',slot,phase:'download',completed:value.coveredBytes||0,total:input.size,readBytes,readCalls});
        if(id===current) {
            const stats=input.stats();networkBytes=stats.received;networkRequests=stats.rangeRequests;
            if(value.error)self.postMessage({type:"progress",phase:"download",error:value.error,
                completed:value.downloaded||0,total:input.size,readBytes,readCalls,networkBytes,networkRequests});
            if(value.infoHash===input.publication.disk)progress("download",value.coveredBytes||0,input.size);
            if(value.infoHash===input.publication.state)progress("download-state",value.coveredBytes||0,value.size);
        }
    }
}
function remoteArguments(args,owner) {
    if(Object.keys(args).some(key=>!["publicKey","infoHash","sources","readKey","prefetchScope","waitForFinal"].includes(key)))
        throw fail("INVALID_PUBLICATION","Unknown publication argument");
    if(args.prefetchScope!==undefined && !["none","disk"].includes(args.prefetchScope))
        throw fail("INVALID_PROFILE","Initial prefetch scope must be none or disk");
    if(args.waitForFinal!==undefined&&typeof args.waitForFinal!=="boolean")throw fail("INVALID_PUBLICATION","Invalid publication consistency option");
    if(!torrentIO)throw fail("IO_ERROR","Ciphertext bridge is unavailable");
    return {publicKey:args.publicKey,descriptorInfoHash:args.infoHash,owner,sources:args.sources,prefetchScope:args.prefetchScope,
        verifySignature:verify,signal:protocol.signal,waitForFinal:args.waitForFinal,onDiscovery:publicationEvent};
}
// One bounded retry is allowed only before exposing a disk, and only when
// discovery has authenticated a higher sequence than the failed snapshot.
async function prepareRemote(args,owner,readKey) {
    for(let attempt=0;attempt<2;attempt++) {
        let remote,id,candidate;
        try {
            remote=await RemotePublication.open(torrentIO,remoteArguments(args,owner));
            id="source:"+(++sourceId);sources.set(id,remote);
            if(readKey)candidate=await Vault.open_read_only(id,remote.size,readKey);
            else await vault.open(id,remote.size);
            check();remote.check();return {remote,id,candidate};
        }catch(error) {
            let newer=error.newerPublication;
            if(remote&&transportFailure(error)&&!protocol.signal.aborted) {
                await remote.lookupSettled.catch(()=>{});
                if(remote.discoveryError)error=remote.discoveryError;
                const selected=remote.remote?.sequence,latest=remote.discovery?.sequence;
                newer=!remote.discoveryError&&selected&&latest&&BigInt(latest)>BigInt(selected);
            }
            candidate?.free();if(id)await remove(id);else await remote?.close();
            if(attempt||!newer||protocol.signal.aborted)throw error;
        }
    }
}
function progress(phase, completed, total) {
    if(completed === 0 || performance.now() - (progressAt.get(phase)??-Infinity) > 100 || completed === total) {
        progressAt.set(phase,performance.now()); self.postMessage({type:"progress",slot:activeSlot, phase, completed, total, readBytes, readCalls, networkBytes, networkRequests});
    }
}
const yieldEvents = () => new Promise(resolve => setTimeout(resolve, 0));
const ready = init().then(() => self.postMessage({type:"ready"})).catch(error => {initError = error; self.postMessage({type:"fatal",error:"Disk WASM could not initialize"});});
async function build(total) {
    const parts = [vault.header()]; let count = 0, id;
    try {
        progress("encrypt",0,total);await yieldEvents();
        for(;;) {
            check(); const bytes = await vault.next(); if(!bytes) break;
            parts.push(new Blob([bytes]));
            if(++count % 16 === 0) { if(count*65536<total)progress("encrypt",count*65536,total); await yieldEvents(); }
        }
        check(); const blob = new Blob(parts, {type:"application/octet-stream"});
        // Accept only after Blob assembly succeeds and queued cancellation has been observed.
        await yieldEvents(); check();
        id = source(blob); vault.accept(id, blob.size);
        const previous = current; current = id;restoredOrigin=undefined;freshRestore=false;
        prepared = {id:++nextDownload, blob, size:blob.size};
        if(previous) await remove(previous);
        progress("encrypt",total,total);
        return {...describe(), outcome:"created", download:prepared};
    } catch(error) { if(id && id !== current) await remove(id); vault.cancel(); throw error; }
}
async function verifyCandidate(candidate) {
    candidate.verify_start();
    for(let count=0;;count++) {
        check();const hash=await candidate.verify_step();if(hash)return;
        if(count%16===0){progress("verify",count*65536,JSON.parse(candidate.describe()).size);await yieldEvents();}
    }
}
async function candidateBlob(candidate,total) {
    const parts=[candidate.header()];let count=0;
    progress("encrypt",0,total);await yieldEvents();
    for(;;) {
        check();const bytes=await candidate.next();if(!bytes)break;
        parts.push(new Blob([bytes]));
        if(++count%16===0){if(count*65536<total)progress("encrypt",count*65536,total);await yieldEvents();}
    }
    await yieldEvents();check();const blob=new Blob(parts,{type:"application/octet-stream"});
    progress("encrypt",total,total);return blob;
}
async function copyCiphertext(input) {
    const parts=[];
    for(let offset=0;offset<input.size;offset+=1048576){
        check();const length=Math.min(1048576,input.size-offset),bytes=await input.read(offset,length,protocol.signal);check();
        if(bytes.length!==length)throw fail("IO_ERROR","Short ciphertext snapshot read");
        parts.push(new Blob([bytes]));progress("download",offset+length,input.size);
    }
    check();return new Blob(parts,{type:"application/octet-stream"});
}
async function prepareSnapshot({kind="current",file,format="encrypted"}={}) {
    if(!["current","encrypted","raw"].includes(kind)||!["encrypted","raw"].includes(format))throw fail("OPERATION_FAILED","Invalid disk export");
    let candidate,id,detached;
    try {
        if(kind!=="current") {
            if(!identity)throw fail("READ_ONLY","Publishing requires the owner identity");
            if(!(file instanceof Blob)||!file.size)throw fail("IO_ERROR","Choose a nonempty disk file");
            id=source(file);candidate=vault.fresh();
            if(kind==="raw") {candidate.begin_create(id,file.size);return await candidateBlob(candidate,file.size);}
            detached=await copyCiphertext(sources.get(id));await remove(id);id=source(detached);
            await candidate.open(id,detached.size);
        } else candidate=vault.snapshot(!identity&&format==="encrypted");
        if(format==="raw") {
            const size=JSON.parse(candidate.describe()).size,parts=[];
            for(let offset=0;offset<size;offset+=65536){check();const bytes=await candidate.read(offset,Math.min(65536,size-offset));parts.push(new Blob([bytes]));bytes.fill(0);if(offset%1048576===0){progress("decrypt",offset,size);await yieldEvents();}}
            check();return new Blob(parts,{type:"application/octet-stream"});
        }
        if(identity&&JSON.parse(candidate.describe()).dirty_bytes&&await candidate.begin_save())return await candidateBlob(candidate,JSON.parse(candidate.describe()).size);
        await verifyCandidate(candidate);
        return detached||await copyCiphertext(sources.get(current));
    } finally {candidate?.free();if(id)await remove(id);}
}
async function publishDisk(args) {
    if(Object.keys(args).some(key=>!["kind","file","sources"].includes(key)))throw fail("INVALID_PUBLICATION","Unknown publication argument");
    if(!identity)throw fail("READ_ONLY","Publishing requires the owner identity");
    if(publisher?.active)throw fail("OPERATION_FAILED","Stop the current seed before publishing another disk");
    const config=torrentSources(args.sources);
    if(!config.gateways.length||!config.trackers.length)throw fail("INVALID_SOURCE","Configure a publishing gateway and WebRTC trackers");
    const disk=await prepareSnapshot({...args,format:"encrypted"}),pieces=[];
    progress("hash",0,disk.size);await yieldEvents();check();
    for(let offset=0;offset<disk.size;offset+=262144){check();pieces.push(publication_piece_hash(new Uint8Array(await disk.slice(offset,offset+262144).arrayBuffer())));check();progress("hash",Math.min(offset+262144,disk.size),disk.size);}
    const hashes=new Uint8Array(pieces.length*20);pieces.forEach((p,i)=>hashes.set(p,i*20));
    await yieldEvents();check();
    const publicKey=new Uint8Array(identity.publicKey);
    const metadata=JSON.parse(publication_metadata(disk.size,hashes,publicKey,JSON.stringify(config.trackers)));
    const job=new PublicationJob({io:torrentIO,sources:config,publicKey:hex(publicKey),verify,
        sign:(hash,sequence)=>JSON.parse(vault.sign_publication(hash,sequence)),
        onStatus:value=>{if(publisher===job)self.postMessage({type:"publishing",...value});}});
    job.target=hex(publication_piece_hash(new Uint8Array([...publicKey,...new TextEncoder().encode(PUBLICATION_SALT)])));
    publisher=job;
    return await job.start({infoHash:metadata.infoHash,disk,diskMetadata:new Uint8Array(metadata.diskMetadata),
        catalog:new Blob([new Uint8Array(metadata.catalogPayload)]),catalogMetadata:new Uint8Array(metadata.catalogMetadata)},protocol.signal);
}
async function editablePublication(args,{requireBase=true}={}) {
    if(!identity)throw fail('READ_ONLY','Publishing requires the owner identity');
    const base=sources.get(current);
    if(requireBase&&!base?.remote)throw fail('INVALID_PUBLICATION','Open the published base disk first');
    const publicKey=hex(new Uint8Array(identity.publicKey));
    const remote=await RemotePublication.open(torrentIO,{owner:publicKey,publicKey,sources:args.sources,verifySignature:verify,
        prefetchScope:'none',waitForFinal:true,signal:protocol.signal});
    if(requireBase&&(remote.publication.disk!==base.publication.disk||remote.publication.disk2!==(slots.get('hdb')?.current?sources.get(slots.get('hdb').current)?.publication?.disk:null))){await remote.close();throw fail('PUBLICATION_CONFLICT','The published disk has changed. Reopen the publication before updating it.');}
    return remote;
}
async function publicationDetails(args) {
    let remote;
    try {
        remote=await editablePublication(args,{requireBase:args.requireBase!==false});
        const profiles=args.requireBase===false?[]:await remote.profiles(Math.ceil(describe().size/65536),protocol.signal,false,true);
        return {hasState:!!remote.publication.state,hasProfiles:!!remote.publication.profile,profiles,
            diskInfoHash:remote.publication.disk,publicationInfoHash:remote.remote.publicationInfoHash};
    } catch(error) {if(args.requireBase===false&&error.code==='NO_PUBLICATION')return {hasState:false,hasProfiles:false,profiles:[]};throw error;}
    finally {await remote?.close();}
}
async function publishUpdate(args) {
    if(Object.keys(args).some(k=>!['action','file','profiles','remove','sources','compatibility'].includes(k)))throw fail('INVALID_PUBLICATION','Unknown publication update argument');
    if(bootAnalysis)throw fail('OPERATION_FAILED','Finish the load analysis first');
    if(publisher?.active&&publisher.state!=='seeding')throw fail('OPERATION_FAILED','Resolve the current announcement or stop seeding before another update');
    const remote=await editablePublication(args);
    try {
        const config=torrentSources(args.sources),publicKey=new Uint8Array(identity.publicKey);
        const snapshot=await prepareUpdate(remote,args,{vault,publicKey,trackers:config.trackers,check,progress,signal:protocol.signal,
            compatibility:args.compatibility,logicalSize:describe().size,stateHashes,machineDisks:activeDisks(),validateBases});
        const previous=publisher;
        const job=new PublicationJob({io:torrentIO,sources:config,publicKey:hex(publicKey),verify,
            sign:(hash,sequence)=>JSON.parse(vault.sign_publication(hash,sequence)),
            onStatus:value=>{if(publisher===job)self.postMessage({type:'publishing',...value});}});
        job.target=hex(publication_piece_hash(new Uint8Array([...publicKey,...new TextEncoder().encode(PUBLICATION_SALT)])));
        publisher=job;
        try {return await job.start(snapshot,protocol.signal,{previous,expected:remote.record});}
        catch(error){publisher=previous;if(previous?.active)previous.current();throw error;}
    } finally {await remote.close();}
}
function getRemoteCandidate(token) {
    if(!remoteCandidate||token!==remoteCandidate.token||remoteCandidate.parent!==current||remoteCandidate.parentVault!==vault)
        throw fail('INVALID_PUBLICATION','Expired publication candidate');
    return remoteCandidate;
}
function remoteDescription(candidate) {
    return {...JSON.parse(candidate.vault.describe()),remote:sources.get(candidate.source).remote};
}
async function prepareRemoteUpdate(args) {
    const previous=sources.get(current);
    if(!previous?.remote?.following)throw fail('INVALID_PUBLICATION','This disk is not following a publication identity');
    if(bootAnalysis&&args.automatic)throw fail('OPERATION_FAILED','Finish the load analysis before updating');
    const record=await cachedRecord(previous.remote.publicKey,verify);
    if(!record||BigInt(record.sequence)<BigInt(args.minimumSequence||previous.remote.sequence))throw fail('PUBLICATION_UNAVAILABLE','The requested signed version is not available');
    if(record.infoHash===previous.remote.publicationInfoHash) {
        await dropRemoteCandidate();check();previous.record=record;previous.remote.sequence=record.sequence;
        return {unchanged:true,description:describe()};
    }
    await dropRemoteCandidate();let candidate,id,remote;
    try {
        remote=await RemotePublication.open(torrentIO,{owner:previous.remote.publicKey,sources:previous.sources,selectedRecord:record,
            prefetchScope:'none',verifySignature:verify,signal:protocol.signal});
        id='source:'+(++sourceId);sources.set(id,remote);
        if(identity){candidate=vault.fresh();await candidate.open(id,remote.size);}
        else {if(!readCapability)throw fail('INVALID_READ_KEY','Reader identity is unavailable');candidate=await Vault.open_read_only(id,remote.size,readCapability);}
        await candidate.read(0,Math.min(512,JSON.parse(candidate.describe()).size));check();remote.check();
        const latest=await cachedRecord(previous.remote.publicKey,verify);
        if(!latest||BigInt(latest.sequence)<BigInt(record.sequence))throw fail('PUBLICATION_UNAVAILABLE','The signed publication could not be confirmed');
        if(latest.sequence===record.sequence&&latest.value!==record.value)throw fail('PUBLICATION_CONFLICT','Conflicting signed publications');
        if(latest.sequence!==record.sequence) {
            candidate.free();await remove(id);return {changed:true,sequence:latest?.sequence,infoHash:latest?.infoHash};
        }
        remoteCandidate={token:++remoteSerial,vault:candidate,source:id,parent:current,parentVault:vault,record};
        return {token:remoteCandidate.token,description:remoteDescription(remoteCandidate)};
    }catch(error){candidate?.free();if(id)await remove(id);else await remote?.close();throw error;}
}
async function prepareRemoteState(candidate) {
    const remote=sources.get(candidate.source);
    if(!remote.publication.state)throw fail('NO_PUBLISHED_STATE','The new publication has no state. Choose Boot latest version to start it in cold boot.');
    let decoded;
    try {
        const input=await remote.stateInput(protocol.signal);
        decoded=await decodeState(candidate.vault,input,{check,progress,signal:protocol.signal});
        if(decoded.metadata.version!==1)throw fail('INVALID_STATE','State disk topology does not match this machine');
        if(decoded.metadata.baseInfoHash!=null&&decoded.metadata.baseInfoHash!==remote.publication.disk)throw fail('INVALID_STATE','State belongs to a different published disk');
        check();remote.check();const next=candidate.vault.fork_state(decoded.overlay);candidate.vault.free();candidate.vault=next;
        void input.validated?.();candidate.origin={kind:'state',sha256:decoded.stateSha256};
        return {token:candidate.token,metadata:decoded.metadata,state:decoded.state,size:JSON.parse(candidate.vault.describe()).size};
    } finally {decoded?.overlay.fill(0);}
}
async function commitRemoteUpdate(args) {
    const candidate=getRemoteCandidate(args.token),remote=sources.get(candidate.source);
    const latest=await cachedRecord(remote.remote.publicKey,verify);
    if(!latest||BigInt(latest.sequence)<BigInt(candidate.record.sequence))throw fail('PUBLICATION_UNAVAILABLE','The signed publication could not be confirmed');
    if(latest.sequence===candidate.record.sequence&&latest.value!==candidate.record.value)throw fail('PUBLICATION_CONFLICT','Conflicting signed publications');
    if(latest.sequence!==candidate.record.sequence)throw fail('PUBLICATION_CHANGED','A newer publication was discovered during preparation');
    if(!args.discardChanges&&describe().dirty_bytes)throw fail('DIRTY_DISK','Pending writes require confirmation before updating');
    check();remote.check();dropState();
    const oldVault=vault,oldSource=current;vault=candidate.vault;current=candidate.source;remoteCandidate=undefined;
    prepared=bootAnalysis=undefined;restoredOrigin=candidate.origin;freshRestore=!!candidate.origin;
    remote.onDiscovery=publicationEvent;oldVault.free();await remove(oldSource).catch(()=>{});
    return describe();
}
async function executeSingle(op,a) {
    if(op === "close" && !vault) return null;
    if(vault && !identity && ["unlock", "create", "createEmpty", "open", "openRemote", "save", "exportReadOnlyKey", "saveState"].includes(op)) {
        throw fail("READ_ONLY", "Operation unavailable in read-only mode");
    }
    if(op === "openReadOnly") {
        if(vault) throw fail("OPERATION_FAILED", "Close the current disk or identity first");
        if(!(a.readKey instanceof Uint8Array) || a.readKey.length !== 64) throw fail("INVALID_READ_KEY", "Invalid read key");
        if(!(a.file instanceof Blob)) throw fail("IO_ERROR", "An encrypted local file is required");
        const id=source(a.file);let candidate;
        try {
            candidate=await Vault.open_read_only(id,a.file.size,a.readKey);check();
            vault=candidate;current=id;prepared=undefined;return describe();
        } catch(error) {candidate?.free();await remove(id);throw error;}
    }
    if(op==="openRemoteReadOnly") {
        if(vault)throw fail("OPERATION_FAILED","Close the current disk or identity first");
        if(!(a.readKey instanceof Uint8Array)||a.readKey.length!==64)throw fail("INVALID_READ_KEY","Invalid read key");
        const {remote,id,candidate}=await prepareRemote(a,hex(a.readKey.subarray(0,32)),a.readKey);
        try {
            vault=candidate;current=id;prepared=undefined;
            await remote.startPrefetch(protocol.signal);readCapability=a.readKey.slice();return describe();
        } catch(error){candidate?.free();vault=undefined;current=undefined;await remove(id);throw error;}
    }
    if(op === "unlock") {
        if(vault) throw fail("OPERATION_FAILED", "Close the previous identity first");
        vault = new Vault(a.username,a.password,a.machine); identity = JSON.parse(vault.identity()); return identity;
    }
    if(!vault) throw fail("OPERATION_FAILED", "Identity is closed");
    if(bootAnalysis && ["create", "createEmpty", "open", "openRemote", "save", "download", "retry", "discard", "verify", "saveState", "prepareState"].includes(op)) throw fail("OPERATION_FAILED", "Finish or cancel the boot analysis first");
    switch(op) {
    case "prepareRemoteUpdate": return prepareRemoteUpdate(a);
    case "remoteUpdateRead": return getRemoteCandidate(a.token).vault.read(a.offset,a.length);
    case "remoteUpdateDescribe": return remoteDescription(getRemoteCandidate(a.token));
    case "remoteUpdateState": return prepareRemoteState(getRemoteCandidate(a.token));
    case "remoteUpdatePrefetch": {
        const candidate=getRemoteCandidate(a.token),remote=sources.get(candidate.source);
        await remote.setLoadPrefetch(a.origin==='boot'?{kind:'boot'}:candidate.origin,a.scope,{size:JSON.parse(candidate.vault.describe()).size,signal:protocol.signal});return null;
    }
    case "commitRemoteUpdate": return commitRemoteUpdate(a);
    case "discardRemoteUpdate": if(remoteCandidate?.token===a.token)await dropRemoteCandidate();return null;
    case "exportDisk": return {blob:await prepareSnapshot(a),format:a.format};
    case "publishDisk": if(bootAnalysis)throw fail("OPERATION_FAILED","Finish the load analysis first");return publishDisk(a);
    case "publicationDetails": return publicationDetails(a);
    case "publishUpdate": return publishUpdate(a);
    case "publicationStatus": return publisher?.current()||{active:false,state:"stopped"};
    case "publicationRetry": if(!publisher?.active)throw fail("OPERATION_FAILED","No active publication");return publisher.announce(protocol.signal);
    case "stopSeeding": await publisher?.stop();publisher=undefined;return null;
    case "startLoadAnalysis": {
        const state=describe(), origin=originFor(a.origin);
        if(bootAnalysis || !state.remote?.infoHash || (a.origin==='boot' ? state.dirty_bytes : !freshRestore))throw fail('OPERATION_FAILED','Analysis requires a clean remote boot or a freshly restored remote state');
        bootAnalysis=new BootAnalysis(state.remote.infoHash,state.size,origin);
        freshRestore=false;return null;
    }
    case "setLoadPrefetch": {
        const origin=originFor(a.origin), remote=sources.get(current);
        if(!['none','profile','disk','auto'].includes(a.scope))throw fail('OPERATION_FAILED','Invalid load prefetch scope');
        await remote?.setLoadPrefetch?.(origin,a.scope,{size:describe().size,signal:protocol.signal});return null;
    }
    case "startBootAnalysis": {
        const state = describe();
        if(bootAnalysis || !state.remote?.infoHash || state.dirty_bytes) throw fail("OPERATION_FAILED", "Boot analysis requires a clean remote disk and no existing analysis");
        bootAnalysis = new BootAnalysis(state.remote.infoHash, state.size);
        return null;
    }
    case "finishBootAnalysis":
    case "finishLoadAnalysis": {
        if(!bootAnalysis) throw fail("OPERATION_FAILED", "No boot analysis is available");
        const profile = bootAnalysis.finish();
        bootAnalysis = undefined;
        return profile;
    }
    case "cancelBootAnalysis":
    case "cancelLoadAnalysis": bootAnalysis = undefined; return null;
    case "createEmpty": {
        const size = a.sizeBytes;
        if(!Number.isSafeInteger(size) || size <= 0 || size > 2 ** 40 || size % 512) {
            throw fail("INVALID_SIZE", "Size must be a positive whole number of 512-byte sectors, up to 1 TiB.");
        }
        // Supply only the requested block; never allocate a full plaintext image.
        const id = `source:${++sourceId}`;
        sources.set(id, {size, read:async(offset, length) => new Uint8Array(length)});
        try {vault.begin_create(id, size);return await build(size);}
        finally {await remove(id);}
    }
    case "create": {
        const id = source(a.file);
        try {vault.begin_create(id,a.file.size);return await build(a.file.size);}
        finally {await remove(id);}
    }
    case "open": {
        const id = source(a.file);
        try {await vault.open(id,a.file.size);const previous=current;current = id;prepared = undefined;restoredOrigin=undefined;freshRestore=false;if(previous)await remove(previous);return describe();}
        catch(error) {await remove(id);throw error;}
    }
    case "openRemote": {
        if(a.readKey!==undefined)throw fail("INVALID_READ_KEY","Use the read-only publication operation");
        const {remote,id}=await prepareRemote(a,hex(new Uint8Array(identity.publicKey)));
        try {
            const previous=current;current=id;prepared=undefined;restoredOrigin=undefined;freshRestore=false;
            if(previous)await remove(previous);
            await remote.startPrefetch(protocol.signal);return describe();
        } catch(error){await remove(id);throw error;}
    }
    case "saveState": {
        const blob=await encodeState(vault,{...a.metadata,baseInfoHash:describe().remote?.infoHash || null},a.state,{check,progress});
        check();return {blob,size:blob.size};
    }
    case "prepareState": {
        dropState();
        let input=a.input,decoded,prefetchId;
        const sourceId=current,remote=sources.get(sourceId);
        if(a.prefetch===undefined)remote?.discardStartupPrefetch?.();
        try {
            if(a.published) {
                if(!remote?.stateInput)throw fail("NO_PUBLISHED_STATE","Open a publication with a state first");
                if(a.prefetch!==undefined)prefetchId=remote.startStartupPrefetch(a.prefetch,{
                    size:describe().size,signal:protocol.signal,
                    onProgress:value=>{
                        if(current===sourceId)progress("download-startup",value.completed,value.total);
                    },
                });
                input=await remote.stateInput(protocol.signal);
            } else if(a.prefetch!==undefined)throw fail("INVALID_PROFILE","Startup prefetch requires a published state");
            decoded=await decodeState(vault,input,{check,progress,signal:protocol.signal});
            if(decoded.metadata.version!==1)throw fail('INVALID_STATE','State disk topology does not match this machine');
            const reference=decoded.metadata.baseInfoHash;
            if(reference!==null && reference!==undefined && remote?.remote && reference!==remote.remote.infoHash)
                throw fail("INVALID_STATE","State belongs to a different published disk");
            const origin={kind:'state',sha256:decoded.stateSha256};
            if(prefetchId!==undefined)remote.validateStartupPrefetch(prefetchId,origin);
            check();const candidate=vault.fork_state(decoded.overlay);
            void input?.validated?.();
            const token=++stateSerial;
            stateCandidate={vault:candidate,token,revision:describe().revision,source:current,origin,prefetchId};
            return {token,metadata:decoded.metadata,state:decoded.state,size:describe().size,
                ...(prefetchId!==undefined?{prefetchId}:{})};
        } catch(error) {
            if(prefetchId!==undefined)remote.discardStartupPrefetch(prefetchId);
            throw error;
        } finally {decoded?.overlay.fill(0);}
    }
    case "candidateRead": {
        if(!stateCandidate || a.token!==stateCandidate.token)throw fail("INVALID_STATE","Expired state candidate");
        return stateCandidate.vault.read(a.offset,a.length);
    }
    case "discardState": if(stateCandidate?.token===a.token)dropState();return null;
    case "commitState": {
        if(!stateCandidate || a.token!==stateCandidate.token || stateCandidate.revision!==describe().revision || stateCandidate.source!==current)throw fail("INVALID_STATE","Disk changed during restoration");
        check();const old=vault,prefetchId=stateCandidate.prefetchId;
        vault=stateCandidate.vault;restoredOrigin=stateCandidate.origin;freshRestore=true;stateCandidate=undefined;old.free();prepared=undefined;
        if(prefetchId!==undefined)sources.get(current).commitStartupPrefetch(prefetchId);
        else await sources.get(current)?.setLoadPrefetch?.(restoredOrigin,'none',{size:describe().size,signal:protocol.signal});
        return describe();
    }
    case "waitLoadPrefetch": {
        if(stateCandidate?.prefetchId===a.id)
            throw fail("INVALID_STATE","Commit the state before waiting for startup prefetch");
        const remote=sources.get(current);
        if(!remote?.waitStartupPrefetch)throw fail("INVALID_PROFILE","No startup prefetch is available");
        const result=await remote.waitStartupPrefetch(a.id);check();return result;
    }
    case "relayPublicKey": return vault.relay_public_key();
    case "signRelayChallenge": {
        if(!identity) throw fail("READ_ONLY", "Relay authentication requires an unlocked identity");
        const url = new URL(a.url);
        if(url.protocol !== 'wss:' || url.username || url.password || url.hash || url.search ||
           a.origin !== self.location.origin || !Number.isSafeInteger(a.expires) ||
           a.expires * 1000 < Date.now() - 1000 || a.expires * 1000 > Date.now() + 11000) {
            throw fail("OPERATION_FAILED", "Invalid relay challenge");
        }
        return vault.sign_relay_challenge(url.href,a.origin,new Uint8Array(a.nonce),BigInt(a.expires));
    }
    case "exportReadOnlyKey": return vault.export_read_key();
    case "describe": return describe();
    case "read": {
        freshRestore=false;
        if(!Number.isSafeInteger(a.length) || a.length < 0 || a.length > 0xffffffff) throw fail("IO_ERROR","Invalid read length");
        const start=performance.now(), input=sources.get(current), before=readCalls;
        if(bootAnalysis?.observe(a.offset, a.length)) self.postMessage({type:"analysis", error:"Analysis exceeded 200,000 distinct blocks. No partial profile was exported. Windows can continue running."});
        input?.noteDemand?.(a.offset,a.length);
        try {return await vault.read(a.offset,a.length);}
        finally {input?.traceEvent?.('guest-read',{offset:a.offset,length:a.length,ms:performance.now()-start,hit:before===readCalls});}
    }
    case "write": freshRestore=false;await vault.write(a.offset,a.bytes);return describe();
    case "save": {
        if(!await vault.begin_save()) {await yieldEvents();check();vault.accept_unchanged();return {...describe(),outcome:"unchanged"};}
        return build(describe().size);
    }
    case "download": {
        if(describe().dirty_bytes) throw fail("OPERATION_FAILED", "Save or discard pending writes before downloading");
        if(!prepared) {
            const input=sources.get(current); let blob=input.blob;
            if(!blob) {
                const parts=[];
                for(let offset=0;offset<input.size;offset+=1048576) {
                    check(); const bytes=await input.read(offset,Math.min(1048576,input.size-offset),protocol.signal);check();
                    parts.push(new Blob([bytes]));progress("download",Math.min(offset+1048576,input.size),input.size);
                }
                blob=new Blob(parts,{type:"application/octet-stream"});
                await yieldEvents();check();
            }
            prepared={id:++nextDownload,blob,size:blob.size};
        }
        return prepared;
    }
    case "retry": if(!prepared) throw fail("OPERATION_FAILED","No prepared download");return prepared;
    case "discard": vault.discard();restoredOrigin=undefined;freshRestore=false;await sources.get(current)?.setLoadPrefetch?.({kind:'boot'},'none',{size:describe().size,signal:protocol.signal});return describe();
    case "verify": {
        vault.verify_start();let count=0;
        try {for(;;) {check();const hash=await vault.verify_step();count++;if(hash) {await yieldEvents();check();progress("verify",describe().size,describe().size);return hash;}
            if(count%16===0) {progress("verify",count*65536,describe().size);await yieldEvents();}
        }} catch(error) {vault.cancel();throw error;}
    }
    case "readStats": return {readBytes,readCalls,networkBytes,networkRequests,blockCacheBytes:sources.get(current)?.cacheBytes||0,remote:sources.get(current)?.stats?.()};
    case "readTrace": return sources.get(current)?.trace || [];
    case "resumePrefetch": await sources.get(current)?.startPrefetch?.(protocol.signal);return null;
    case "clearCaches":
        vault.clear_cache();
        if(sources.get(current)?.clearCache)await sources.get(current).clearCache();
        else await torrentIO?.call("clearStorage",{session:"torrent:0"});
        return null;
    case "close": await dropRemoteCandidate();readCapability?.fill(0);readCapability=undefined;stateHashes.clear();await publisher?.stop();publisher=undefined;dropState();bootAnalysis=restoredOrigin=undefined;freshRestore=false;vault.free();vault=undefined;for(const id of [...sources.keys()])await remove(id);identity=current=prepared=undefined;return null;
    default: throw fail("OPERATION_FAILED","Unknown disk operation");
    }
}

// All Vaults share one serialized Worker and one unlocked identity. Slot switching
// scopes the existing single-disk engine; machine commits never await between slots.
let activeSlot='hda';
const slots=new Map();
let diskChange,machineCandidate;
const snapshotSlot=()=>({vault,current,prepared,bootAnalysis,restoredOrigin,freshRestore,stateCandidate});
function loadSlot(value={}) {
    ({vault,current,prepared,bootAnalysis,restoredOrigin,freshRestore,stateCandidate}=value);
}
function rememberSlot(){slots.set(activeSlot,snapshotSlot());}
async function inSlot(slot,work) {
    rememberSlot();const previous=activeSlot;activeSlot=slot;loadSlot(slots.get(slot));
    try{return await work();}finally{rememberSlot();activeSlot=previous;loadSlot(slots.get(previous));}
}
function diskDescription(value) {
    return {...JSON.parse(value.vault.describe()),...(sources.get(value.current)?.remote?{remote:sources.get(value.current).remote}:{})};
}
function machineDescription(values=slots) {
    rememberSlot();const main=values.get('hda');
    const result=diskDescription(main);
    if(values.get('hdb')?.current) {
        result.disks={hda:{...result},hdb:diskDescription(values.get('hdb'))};
        result.total_dirty_bytes=result.dirty_bytes+result.disks.hdb.dirty_bytes;
    }
    return result;
}
function activeDisks(){rememberSlot();return new Map([...slots].filter(([,value])=>value?.current));}
async function disposeSlot(value) {
    if(!value)return;value.stateCandidate?.vault.free();value.vault?.free();
    if(value.current)await remove(value.current).catch(()=>{});
}
function replaceSlots(next) {
    for(const slot of ['hda','hdb'])if(next.has(slot))slots.set(slot,next.get(slot));else slots.delete(slot);
    loadSlot(slots.get(activeSlot));
}
async function clearMachineCandidate() {
    if(machineCandidate)for(const value of machineCandidate.values.values())value.vault.free();
    machineCandidate=undefined;
}
async function baseReference(value,expected) {
    const input=sources.get(value.current);
    if(!input)throw fail('INVALID_STATE','Base disk is unavailable');
    let pieceLength=expected?.pieceLength||262144,hashes;
    if(input.remote) {
        const meta=await input.metadataFor(input.publication.disk,undefined,protocol.signal);
        if(meta.payloadOffset!==0||meta.size!==meta.totalLength)throw fail('INVALID_STATE','State bases require a single complete encrypted disk');
        pieceLength=meta.pieceLength;hashes=meta.pieceHashes;
    } else {
        if(!Number.isSafeInteger(pieceLength)||pieceLength<16384||pieceLength>128*1024*1024||(pieceLength&(pieceLength-1)))throw fail('INVALID_STATE','Invalid state base piece size');
        const hash=sha256.create();
        for(let offset=0;offset<input.size;offset+=pieceLength) {
            check();const bytes=await input.read(offset,Math.min(pieceLength,input.size-offset),protocol.signal);
            if(bytes.length!==Math.min(pieceLength,input.size-offset))throw fail('IO_ERROR','Short base disk read');
            hash.update(sha1(bytes));await yieldEvents();
        }
        return {size:input.size,pieceLength,sha256:hex(hash.digest())};
    }
    return {size:input.size,pieceLength,sha256:hex(sha256(hashes))};
}
async function validateBases(metadata,values) {
    const expected=metadata.disks;
    if(metadata.version!==2||!expected||Object.keys(expected).join(',')!==[...values.keys()].join(','))throw fail('INVALID_STATE','State disk topology does not match this machine');
    for(const [slot,value] of values) {
        const actual=await baseReference(value,expected[slot].base),wanted=expected[slot].base;
        if(!wanted||actual.size!==wanted.size||actual.pieceLength!==wanted.pieceLength||actual.sha256!==wanted.sha256)throw fail('INVALID_STATE','State belongs to a different '+slot+' base disk');
    }
}
async function secondRemote(primary,mainVault) {
    if(!primary.publication.disk2)return;
    const remote=await primary.diskView('disk2',protocol.signal),id='source:'+(++sourceId);sources.set(id,remote);
    let candidate;
    try {
        if(identity){candidate=mainVault.fresh();await candidate.open(id,remote.size);}
        else candidate=await Vault.open_read_only(id,remote.size,readCapability);
        check();return {vault:candidate,current:id};
    }catch(error){candidate?.free();await remove(id);throw error;}
}
async function openMachineRemote(op,a) {
    for(let attempt=0;attempt<2;attempt++) {
        try{return await openMachineRemoteOnce(op,a);}
        catch(error){if(attempt||!error.newerPublication||protocol.signal.aborted)throw error;}
    }
}
async function openMachineRemoteOnce(op,a) {
    // Authenticate all members before adopting any of them.
    const owner=op==='openRemoteReadOnly'?hex(a.readKey.subarray(0,32)):hex(new Uint8Array(identity.publicKey));
    let remote,main,second,id;
    try {
        remote=await RemotePublication.open(torrentIO,remoteArguments(a,owner));
        id='source:'+(++sourceId);sources.set(id,remote);
        let candidate;
        if(identity){candidate=vault.fresh();await candidate.open(id,remote.size);}
        else {candidate=await Vault.open_read_only(id,remote.size,a.readKey);readCapability=a.readKey.slice();}
        main={vault:candidate,current:id};
        second=await secondRemote(remote,candidate);
        await remote.startPrefetch(protocol.signal);check();remote.check();
        rememberSlot();const previous=new Map(slots),next=new Map([['hda',main],...(second?[['hdb',second]]:[])]);
        replaceSlots(next);for(const value of previous.values())await disposeSlot(value);
        return machineDescription();
    }catch(error){
        if(remote&&transportFailure(error)&&!protocol.signal.aborted){await remote.lookupSettled.catch(()=>{});if(remote.discoveryError)error=remote.discoveryError;else error.newerPublication=remote.discovery?.sequence&&remote.remote?.sequence&&BigInt(remote.discovery.sequence)>BigInt(remote.remote.sequence);}
        await disposeSlot(second);if(main)await disposeSlot(main);else if(id)await remove(id);else await remote?.close();throw error;
    }
}
async function prepareDiskChange(a) {
    if(!identity)throw fail('READ_ONLY','Changing disks requires the owner identity');
    if(!['hda','hdb'].includes(a.target)||!['open','create','createEmpty','remove'].includes(a.kind))throw fail('OPERATION_FAILED','Invalid disk change');
    if(a.target==='hdb'&&!slots.get('hda')?.current)throw fail('OPERATION_FAILED','Open Disk 1 first');
    if(a.kind==='remove'&&a.target!=='hdb')throw fail('OPERATION_FAILED','Disk 1 is required');
    await discardDiskChange();await clearMachineCandidate();
    const previous=activeDisks();let value;
    if(a.kind!=='remove') {
        const fresh=slots.get('hda').vault.fresh();
        const temporary='candidate';slots.set(temporary,{vault:fresh});
        try {await inSlot(temporary,()=>executeSingle(a.kind,a));value=slots.get(temporary);}
        catch(error){await disposeSlot(slots.get(temporary));throw error;}
        finally{slots.delete(temporary);}
    }
    diskChange={token:++stateSerial,target:a.target,value,parents:previous,revisions:new Map([...previous].map(([slot,value])=>[slot,JSON.parse(value.vault.describe()).revision]))};
    return {token:diskChange.token,description:value?diskDescription(value):null};
}
async function discardDiskChange() {
    const previous=diskChange;diskChange=undefined;await disposeSlot(previous?.value);
}
async function commitDiskChange(token) {
    if(!diskChange||diskChange.token!==token)throw fail('OPERATION_FAILED','Expired disk change');
    for(const [slot,value] of diskChange.parents)if(slots.get(slot)?.vault!==value.vault||JSON.parse(value.vault.describe()).revision!==diskChange.revisions.get(slot))throw fail('OPERATION_FAILED','Machine changed during disk preparation');
    check();const change=diskChange,old=slots.get(change.target);diskChange=undefined;
    if(change.value)slots.set(change.target,change.value);else slots.delete(change.target);
    // A topology edit cannot inherit an in-memory state candidate or load trace.
    for(const value of slots.values()){value.stateCandidate?.vault.free();value.stateCandidate=undefined;value.bootAnalysis=undefined;value.restoredOrigin=undefined;value.freshRestore=false;}
    loadSlot(slots.get(activeSlot));const root=sources.get(slots.get('hda').current);if(root?.remote)root.remote.following=false;await disposeSlot(old);return machineDescription();
}
async function saveMachine() {
    if(!identity)throw fail('READ_ONLY','Saving requires the owner identity');
    const originals=activeDisks(),next=new Map(),downloads={};
    try {
        for(const [slot,value] of originals) {
            const candidate=value.vault.snapshot(false);let id;
            try {
                const dirty=JSON.parse(candidate.describe()).dirty_bytes;
                let blob;
                if(dirty&&await candidate.begin_save())blob=await candidateBlob(candidate,JSON.parse(candidate.describe()).size);
                else {await verifyCandidate(candidate);blob=sources.get(value.current).blob||await copyCiphertext(sources.get(value.current));}
                id=source(blob);
                if(dirty)candidate.accept(id,blob.size);else {const reopened=value.vault.fresh();try{await reopened.open(id,blob.size);}catch(error){reopened.free();throw error;}candidate.free();next.set(slot,{vault:reopened,current:id});}
                if(!next.has(slot))next.set(slot,{vault:candidate,current:id});
                downloads[slot]={id:++nextDownload,blob,size:blob.size};next.get(slot).prepared=downloads[slot];
            }catch(error){if(!next.has(slot))candidate.free();if(id&&!next.has(slot))await remove(id);throw error;}
        }
        await yieldEvents();check();replaceSlots(next);
        for(const value of originals.values())await disposeSlot(value);
        return {description:machineDescription(),downloads};
    }catch(error){for(const value of next.values())await disposeSlot(value);throw error;}
}
async function saveMachineState(a) {
    const values=activeDisks(),bases={};
    if(!values.has('hdb'))return executeSingle('saveState',a);
    if(!identity)throw fail('READ_ONLY','Saving states requires the owner identity');
    for(const [slot,value] of values)bases[slot]=await baseReference(value);
    const disks=Object.fromEntries([...values].map(([slot,value])=>[slot,value.vault]));
    const blob=await encodeState(vault,a.metadata,a.state,{check,progress,disks,bases});check();return {blob,size:blob.size};
}
async function prepareMachineState(a,values=activeDisks(),remoteMode=false) {
    await clearMachineCandidate();
    let input=a.input,decoded;
    const remote=sources.get(values.get('hda').current);
    try {
        if(a.published)input=await remote.stateInput(protocol.signal);
        decoded=await decodeState(values.get('hda').vault,input,{check,progress,signal:protocol.signal});
        if(!values.has('hdb')&&decoded.metadata.version===1) {
            decoded.overlay.fill(0);new Uint8Array(decoded.state).fill(0);
            return executeSingle('prepareState',a);
        }
        await validateBases(decoded.metadata,values);
        const candidates=new Map();
        try {for(const [slot,value] of values)candidates.set(slot,{...value,vault:value.vault.fork_state(decoded.overlays[slot]),parent:value.vault,revision:JSON.parse(value.vault.describe()).revision});}
        catch(error){for(const value of candidates.values())value.vault.free();throw error;}
        const token=++stateSerial,origin={kind:'state',sha256:decoded.stateSha256};
        if(remoteMode) {
            for(const [slot,value] of candidates){values.get(slot).vault.free();values.set(slot,{...value,restoredOrigin:origin,freshRestore:true});}
        }else machineCandidate={token,values:candidates,origin};
        return {token,metadata:decoded.metadata,state:decoded.state,size:JSON.parse(values.get('hda').vault.describe()).size,
            disks:Object.fromEntries([...candidates].map(([slot,value])=>[slot,JSON.parse(value.vault.describe())]))};
    }catch(error){if(decoded?.state)new Uint8Array(decoded.state).fill(0);throw error;}finally{decoded?.overlay.fill(0);}
}
function commitMachineState(token) {
    if(!machineCandidate||machineCandidate.token!==token)throw fail('INVALID_STATE','Expired machine state');
    for(const [slot,value] of machineCandidate.values)if(slots.get(slot)?.vault!==value.parent||JSON.parse(value.parent.describe()).revision!==value.revision)throw fail('INVALID_STATE','Disk changed during restoration');
    check();const candidate=machineCandidate;machineCandidate=undefined;
    const previous=activeDisks();
    for(const [slot,value] of candidate.values)slots.set(slot,{...value,prepared:undefined,restoredOrigin:candidate.origin,freshRestore:true});
    loadSlot(slots.get(activeSlot));for(const value of previous.values())value.vault.free();return machineDescription();
}
async function publishMachine(a) {
    if(!identity)throw fail('READ_ONLY','Publishing requires the owner identity');
    if(publisher?.active)throw fail('OPERATION_FAILED','Stop the current seed before publishing another disk');
    const config=torrentSources(a.sources),values=activeDisks(),parts=[];
    if(!values.has('hda'))throw fail('OPERATION_FAILED','Open Disk 1 first');
    if(a.slot==='hdb'&&!values.has('hdb')&&a.kind==='current')throw fail('OPERATION_FAILED','Disk 2 is empty');
    for(const [slot,value] of values) {
        const kind=slot==='hda'?'disk':'disk2',selected=(a.slot||'hda')===slot;
        if(!JSON.parse(value.vault.describe()).dirty_bytes&&(!selected||!a.kind||a.kind==='current')&&sources.get(value.current)?.remote) {
            const input=sources.get(value.current),metadata=await input.metadataFor(input.publication.disk,kind,protocol.signal);
            parts.push({kind,infoHash:metadata.infoHash,metadata:metadata.metainfo||metadata.metadata});
        }else {
            const blob=await inSlot(slot,()=>prepareSnapshot({...a,kind:selected?a.kind||'current':'current',format:'encrypted'}));
            parts.push(await component(blob,kind,config.trackers,{check,progress}));
        }
    }
    if(a.slot==='hdb'&&!values.has('hdb')) {
        const blob=await prepareSnapshot({...a,format:'encrypted'});
        parts.push(await component(blob,'disk2',config.trackers,{check,progress}));
    }
    const publicKey=new Uint8Array(identity.publicKey),catalog=JSON.parse(publication_catalog(JSON.stringify(parts.map(({kind,metadata})=>({kind,metadata:Array.from(metadata)}))),publicKey,JSON.stringify(config.trackers)));
    const job=new PublicationJob({io:torrentIO,sources:config,publicKey:hex(publicKey),verify,sign:(hash,sequence)=>JSON.parse(vault.sign_publication(hash,sequence)),onStatus:value=>{if(publisher===job)self.postMessage({type:'publishing',...value});}});
    job.target=hex(publication_piece_hash(new Uint8Array([...publicKey,...new TextEncoder().encode(PUBLICATION_SALT)])));publisher=job;
    return job.start({infoHash:catalog.infoHash,parts:[...parts,{kind:'catalog',metadata:new Uint8Array(catalog.catalogMetadata),blob:new Blob([new Uint8Array(catalog.catalogPayload)])}]},protocol.signal);
}

async function prepareMachineRemoteUpdate(a) {
    const result=await executeSingle('prepareRemoteUpdate',a);
    if(!result.token)return result;
    const candidate=getRemoteCandidate(result.token),remote=sources.get(candidate.source);
    if(!remote.publication.disk2&&!slots.get('hdb')?.current)return result;
    try {
        const second=await secondRemote(remote,candidate.vault);
        candidate.machineValues=new Map([['hda',{vault:candidate.vault,current:candidate.source}],...(second?[['hdb',second]]:[])]);
        candidate.machineParents=activeDisks();
        return {...result,description:machineDescription(candidate.machineValues)};
    }catch(error){await dropRemoteCandidate();throw error;}
}
async function commitMachineRemoteUpdate(a) {
    const candidate=getRemoteCandidate(a.token),remote=sources.get(candidate.source),latest=await cachedRecord(remote.remote.publicKey,verify);
    if(!latest||BigInt(latest.sequence)<BigInt(candidate.record.sequence))throw fail('PUBLICATION_UNAVAILABLE','The signed publication could not be confirmed');
    if(latest.sequence===candidate.record.sequence&&latest.value!==candidate.record.value)throw fail('PUBLICATION_CONFLICT','Conflicting signed publications');
    if(latest.sequence!==candidate.record.sequence)throw fail('PUBLICATION_CHANGED','A newer publication was discovered during preparation');
    const originals=activeDisks();
    for(const [slot,value] of originals) {
        if(candidate.machineParents.get(slot)?.vault!==value.vault)throw fail('PUBLICATION_CHANGED','Machine changed during publication preparation');
        if(!a.discardChanges&&JSON.parse(value.vault.describe()).dirty_bytes)throw fail('DIRTY_DISK','Pending writes require confirmation before updating');
    }
    check();remote.check();await clearMachineCandidate();
    replaceSlots(candidate.machineValues);remoteCandidate=undefined;remote.onDiscovery=publicationEvent;
    for(const value of originals.values())await disposeSlot(value);
    return machineDescription();
}
async function execute(op,args) {
    const {slot='hda',...a}=args;
    if(!['hda','hdb'].includes(slot))throw fail('OPERATION_FAILED','Invalid disk slot');
    rememberSlot();
    if(vault&&!identity&&['unlock','create','createEmpty','open','openRemote','save','exportReadOnlyKey','saveState'].includes(op))throw fail('READ_ONLY','Operation unavailable in read-only mode');
    if(op==='prepareRemoteUpdate')return prepareMachineRemoteUpdate(a);
    if(op.startsWith('remoteUpdate')&&remoteCandidate?.machineValues) {
        const candidate=getRemoteCandidate(a.token),value=candidate.machineValues.get(slot);
        if(!value)throw fail('INVALID_PUBLICATION','Disk is absent in the new publication');
        if(op==='remoteUpdateRead')return value.vault.read(a.offset,a.length);
        if(op==='remoteUpdateDescribe')return slot==='hda'?machineDescription(candidate.machineValues):diskDescription(value);
        if(op==='remoteUpdateState') {
            if(candidate.machineValues.has('hdb')) {
                const result=await prepareMachineState({published:true},candidate.machineValues,true);
                candidate.vault=candidate.machineValues.get('hda').vault;
                return result;
            }
            const result=await prepareRemoteState(candidate);candidate.machineValues.get('hda').vault=candidate.vault;return result;
        }
        if(op==='remoteUpdatePrefetch') {
            for(const value of candidate.machineValues.values())await sources.get(value.current)?.setLoadPrefetch(a.origin==='boot'?{kind:'boot'}:value.restoredOrigin||candidate.origin,a.scope,{size:JSON.parse(value.vault.describe()).size,signal:protocol.signal});
            return null;
        }
    }
    if(op==='commitRemoteUpdate'&&remoteCandidate?.machineValues)return commitMachineRemoteUpdate(a);
    if(op==='prepareDisk')return prepareDiskChange(a);
    if(op==='commitDisk')return commitDiskChange(a.token);
    if(op==='discardDisk'){if(diskChange?.token===a.token)await discardDiskChange();return null;}
    if(op==='saveMachine')return saveMachine();
    if(op==='saveState')return saveMachineState(a);
    if(op==='prepareState'&&slots.get('hdb')?.current)return prepareMachineState(a);
    if(op==='candidateRead'&&machineCandidate?.token===a.token)return machineCandidate.values.get(slot).vault.read(a.offset,a.length);
    if(op==='commitState'&&machineCandidate?.token===a.token)return commitMachineState(a.token);
    if(op==='discardState'&&machineCandidate?.token===a.token){await clearMachineCandidate();return null;}
    if(op==='publishDisk'&&(slots.get('hdb')?.current||slot==='hdb'))return publishMachine({...a,slot});
    if(op==='describe'&&slot==='hda'&&slots.get('hdb')?.current)return machineDescription();
    if(['openRemote','openRemoteReadOnly'].includes(op)) {
        if(op==='openRemoteReadOnly'&&vault)throw fail('OPERATION_FAILED','Close the current identity first');
        if(op==='openRemoteReadOnly'&&(!(a.readKey instanceof Uint8Array)||a.readKey.length!==64))throw fail('INVALID_READ_KEY','Invalid read key');
        return openMachineRemote(op,a);
    }
    if(op==='close') {
        await clearMachineCandidate();await discardDiskChange();
        const second=slots.get('hdb');slots.delete('hdb');await disposeSlot(second);
        const result=await executeSingle(op,a);rememberSlot();return result;
    }
    if(['startLoadAnalysis','finishLoadAnalysis','cancelLoadAnalysis','setLoadPrefetch','resumePrefetch'].includes(op)&&slot==='hda'&&slots.get('hdb')?.current) {
        const results=[];
        for(const target of ['hda','hdb']) {
            const value=slots.get(target),remote=!!sources.get(value.current)?.remote;
            if(op==='startLoadAnalysis'&&!remote||op==='finishLoadAnalysis'&&!value.bootAnalysis){results.push([]);continue;}
            results.push(await inSlot(target,()=>executeSingle(op,a)));
        }
        if(op==='finishLoadAnalysis')return results.flatMap((profiles,i)=>profiles.map(p=>({...p,version:3,slot:i?'hdb':'hda'})));
        return results[0];
    }
    if(slot==='hdb'&&!slots.get('hdb')?.current)throw fail('OPERATION_FAILED','Disk 2 is empty');
    const result=await inSlot(slot,()=>executeSingle(op,a));
    return result;
}

protocol=new WorkerProtocol({ready,getInitError:()=>initError,execute,
    onCancel:()=>{for(const input of sources.values())input.cancel?.();},onCancelled:()=>{vault?.cancel();for(const value of slots.values())if(value?.vault!==vault)value?.vault?.cancel();},
    onRequest:()=>progressAt.clear()});
self.onmessage=({data})=>{
    if(data.op==="torrentPort") {
        torrentIO?.close();torrentIO=new TorrentPort(data.port,torrentProgress);return;
    }
    protocol.handle(data);
};
