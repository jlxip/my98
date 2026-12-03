import {WindowTorrentPort} from "./torrent-port.js";
import {WindowTorrents} from "./torrent-window.js";
import {clearTorrentCache} from "./torrent-store.js";

function decodeReadKey(readKey) {
    const invalid = message => Object.assign(new Error(message), {code:'INVALID_READ_KEY'});
    if(typeof readKey === 'string' && readKey.startsWith('my98-ro-v1.'))
        throw invalid('This read key is outdated. Export a new read-only key.');
    if(typeof readKey !== 'string' || !/^my98-ro-v2\.[A-Za-z0-9_-]{85}[AQgw]$/.test(readKey))
        throw invalid('Invalid read key');
    return Uint8Array.from(atob(readKey.slice(11).replaceAll('-', '+').replaceAll('_', '/')+'=='), c=>c.charCodeAt(0));
}

/** Public identity bound to a v2 capability; never returns its decryption key. */
export function readOnlyPublicKey(readKey) {
    const bytes = decodeReadKey(readKey);
    try { return bytes.slice(0,32); }
    finally { bytes.fill(0); }
}

export class Slop86Disk {
    static async create({ seeding = false, workerUrl = new URL("./worker.js", import.meta.url), onProgress, onAnalysis, onPublication, onPublishing } = {}) {
        if(typeof seeding!=="boolean")throw new TypeError("seeding must be a boolean");
        const client = new Slop86Disk(workerUrl, onProgress, onAnalysis, onPublication, onPublishing, seeding);
        try { await client.ready; return client; }
        catch(error) { client.terminate(); throw error; }
    }
    constructor(url, onProgress, onAnalysis, onPublication, onPublishing, seeding = false) {
        this.worker = new Worker(url, { type: "module" });
        this.pending = new Map(); this.next = 0; this.closed = false; this.cancelEpoch = 0; this.publicationCancelEpoch=0;
        this.closeListeners = new Set();
        const channel=new MessageChannel();
        this.torrentHost=new WindowTorrentPort(channel.port1,
            (sources,onProgress)=>new WindowTorrents({sources,onProgress,seeding}),clearTorrentCache);
        this.worker.postMessage({op:"torrentPort",port:channel.port2},[channel.port2]);
        this.closeListeners.add(()=>{void this.torrentHost.close();});
        if(globalThis.crossOriginIsolated && typeof SharedArrayBuffer !== "undefined") {
            this.cancelView = new Int32Array(new SharedArrayBuffer(4));
            this.worker.postMessage({ op: "configure", buffer: this.cancelView.buffer });
        }
        this.ready = new Promise((resolve, reject) => { this.readyResolve = resolve; this.readyReject = reject; });
        this.timer = setTimeout(() => this.fail(new Error("Disk Worker timed out")), 30000);
        this.worker.onmessage = ({data}) => {
            if(data.type === "ready") { clearTimeout(this.timer); this.readyResolve(); return; }
            if(data.type === "publishing") { onPublishing?.(data); return; }
            if(data.type === "publication") { onPublication?.(data); return; }
            if(data.type === "progress") { onProgress?.(data); return; }
            if(data.type === "analysis") { onAnalysis?.(data); return; }
            if(data.type === "fatal") { this.fail(new Error(data.error)); return; }
            const item = this.pending.get(data.id);
            if(item) { this.pending.delete(data.id); data.ok ? item.resolve(data.result) : item.reject(Object.assign(new Error(data.error.message || data.error), data.error)); }
        };
        this.worker.onerror = event => {
            event.preventDefault();
            this.fail(Object.assign(new Error(event.message || "Disk Worker could not run"),{
                code:"DISK_WORKER_ERROR",cause:event.error,
                resource:event.filename ? event.filename+(event.lineno?":"+event.lineno+":"+(event.colno||0):"") : undefined,
            }));
        };
        this.worker.onmessageerror = () => this.fail(new Error("Invalid Worker response"));
    }
    fail(error) {
        clearTimeout(this.timer); this.readyReject(error);
        for(const pending of this.pending.values()) pending.reject(error);
        this.pending.clear(); this.closed = true; this.worker.terminate();
        for(const listener of this.closeListeners) {try {listener();}catch {}}
        this.closeListeners.clear();
    }
    onClosed(listener) {
        if(this.closed) {queueMicrotask(listener);return ()=>{};}
        this.closeListeners.add(listener);
        return ()=>this.closeListeners.delete(listener);
    }
    async call(op, args = {}, transfer = []) {
        const epoch = this.cancelEpoch,publicationEpoch=this.publicationCancelEpoch;
        await this.ready;
        if(this.closed) throw new Error("Disk is closed");
        const id = ++this.next;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            try { this.worker.postMessage({ id, op, args, epoch, publicationEpoch }, transfer); }
            catch(error) { this.pending.delete(id); reject(error); }
        });
    }
    unlock(username, password, machine) {
        if([username,password,machine].some(v=>typeof v !== "string")) return Promise.reject(new TypeError("Credentials must be strings"));
        const bytes = new TextEncoder().encode(password);
        return this.call("unlock", {username,password:bytes,machine}, [bytes.buffer]);
    }
    slot(slot) {
        if(!['hda','hdb'].includes(slot))throw new TypeError('Invalid disk slot');
        if(slot==='hda')return this;
        const parent=this,view=Object.create(this);
        view.call=(op,args={},transfer=[])=>parent.call(op,{...args,slot},transfer);
        return view;
    }
    prepareDisk(options) {return this.call('prepareDisk',options);}
    commitDisk(token) {return this.call('commitDisk',{token});}
    discardDisk(token) {return this.call('discardDisk',{token});}
    saveMachine() {return this.call('saveMachine');}
    createFromImage(file) {return this.call("create", {file});}
    relayPublicKey() {return this.call("relayPublicKey");}
    signRelayChallenge(challenge) {return this.call("signRelayChallenge", challenge);}
    createEmpty(sizeBytes) {return this.call("createEmpty", {sizeBytes});}
    open(file) {return this.call("open", {file});}
    openRemote(options={}) {return this.call("openRemote",options);}
    async openRemoteReadOnly({readKey,...options}={}) {
        const bytes=decodeReadKey(readKey);
        try{return await this.call("openRemoteReadOnly",{...options,readKey:bytes},[bytes.buffer]);}
        finally{if(bytes.byteLength)bytes.fill(0);}
    }
    preparePublishedState({prefetch}={}) {return this.call("prepareState",{published:true,...(prefetch!==undefined?{prefetch}:{})});}
    async exportReadOnlyKey() {
        const bytes = await this.call("exportReadOnlyKey");
        try { return "my98-ro-v2." + btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, ''); }
        finally { bytes.fill(0); }
    }
    async openReadOnly({file, readKey} = {}) {
        const bytes = decodeReadKey(readKey);
        try { return await this.call("openReadOnly", {file, readKey:bytes}, [bytes.buffer]); }
        finally { if(bytes.byteLength) bytes.fill(0); }
    }
    /** Candidate cancellation leaves queued guest I/O valid. */
    cancelRemoteUpdate() {this.worker.postMessage({op:'cancelRemoteUpdate',epoch:++this.publicationCancelEpoch});}
    prepareRemoteUpdate(options={}) {return this.call('prepareRemoteUpdate',options);}
    commitRemoteUpdate(token,{discardChanges=false}={}) {return this.call('commitRemoteUpdate',{token,discardChanges});}
    discardRemoteUpdate(token) {return this.call('discardRemoteUpdate',{token});}
    remoteUpdateDisk(token,slot="hda") {
        const parent=this,view={committed:false,
            read(offset,length){return view.committed?parent.slot(slot).read(offset,length):parent.call('remoteUpdateRead',{token,slot,offset,length});},
            write(offset,bytes){if(!view.committed)throw Error('Publication candidate is stopped');return parent.slot(slot).write(offset,bytes);},
            describe(){return view.committed?parent.describe():parent.call('remoteUpdateDescribe',{token,slot});},
            prepareState(input){if(input?.publication!==true)throw Error('Choose the published state');return parent.call('remoteUpdateState',{token,slot});},
            stateDisk(){return {read:(offset,length)=>view.read(offset,length),write:(offset,bytes)=>view.write(offset,bytes),slot:target=>view.slot(target).stateDisk()};},
            commitState(){return parent.call('remoteUpdateDescribe',{token,slot});},discardState(){return Promise.resolve();},
            setLoadPrefetch(options){return view.committed?parent.setLoadPrefetch(options):parent.call('remoteUpdatePrefetch',{token,slot,...options});},
            cancel(){parent.cancelRemoteUpdate();},
        };view.slot=target=>{const child=parent.remoteUpdateDisk(token,target);Object.defineProperty(child,'committed',{get:()=>view.committed});return child;};return view;
    }
    describe() {return this.call("describe");}
    read(offset,length) {return this.call("read", {offset,length});}
    write(offset,data) {const bytes=new Uint8Array(data).slice();return this.call("write", {offset,bytes}, [bytes.buffer]);}
    saveState(state, metadata) {return this.call("saveState",{state,metadata},[state]);}
    prepareState(input) {return input?.publication===true?this.preparePublishedState(input):this.call("prepareState",{input});}
    waitLoadPrefetch(id) {return this.call("waitLoadPrefetch",{id});}
    commitState(token) {return this.call("commitState",{token});}
    discardState(token) {return this.call("discardState",{token});}
    stateDisk(token,slot="hda") {
        const parent=this;
        const view={committed:false,
            read(offset,length) {return this.committed ? parent.slot(slot).read(offset,length) : parent.call("candidateRead",{token,slot,offset,length});},
            write(offset,data) {if(!this.committed)throw new Error("State candidate is stopped");return parent.slot(slot).write(offset,data);},
        };
        view.slot=target=>{const child=parent.stateDisk(token,target);Object.defineProperty(child,'committed',{get:()=>view.committed});return child;};
        return view;
    }
    exportDisk(format="encrypted") {return this.call("exportDisk",{format});}
    publishDisk(options={}) {return this.call("publishDisk",options);}
    publicationDetails(options={}) {return this.call("publicationDetails",options);}
    publishUpdate(options) {return this.call("publishUpdate",options);}
    publicationStatus() {return this.call("publicationStatus");}
    retryPublication() {return this.call("publicationRetry");}
    stopSeeding() {return this.call("stopSeeding");}
    save() {return this.call("save");}
    downloadCurrent() {return this.call("download");}
    retryDownload() {return this.call("retry");}
    verifyImage() {return this.call("verify");}
    discardWrites() {return this.call("discard");}
    readStats() {return this.call("readStats");}
    readTrace() {return this.call("readTrace");}
    startBootAnalysis() {return this.call("startBootAnalysis");}
    finishBootAnalysis() {return this.call("finishBootAnalysis");}
    cancelBootAnalysis() {return this.call("cancelBootAnalysis");}
    startLoadAnalysis({origin}={}) {return this.call("startLoadAnalysis",{origin});}
    finishLoadAnalysis() {return this.call("finishLoadAnalysis");}
    cancelLoadAnalysis() {return this.call("cancelLoadAnalysis");}
    setLoadPrefetch({origin,scope}) {return this.call("setLoadPrefetch",{origin,scope});}
    resumePrefetch() {return this.call("resumePrefetch");}
    clearCaches() {return this.call("clearCaches");}
    cancel() {
        this.cancelEpoch = (this.cancelEpoch + 1) | 0;
        if(this.cancelView) Atomics.store(this.cancelView, 0, this.cancelEpoch);
        this.worker.postMessage({ op: "cancel", epoch: this.cancelEpoch });
    }
    async close() {
        if(!this.closed) { this.cancel();try { await this.call("close"); } finally { this.terminate(); } }
    }
    terminate() { this.fail(new Error("Disk Worker closed")); }
}

/** v86's async buffer contract; failed reads never complete with fabricated data. */
export class DiskBuffer {
    constructor(client, size, onError) {
        this.client = client; this.byteLength = size;
        this.onError = onError; this.failed = false;
    }
    load() { this.onload?.({ buffer: this }); }
    get_from_cache(offset, length) {
        if(this.bootSector && offset >= 0 && offset + length <= this.bootSector.length) return this.bootSector.slice(offset, offset + length);
        return undefined;
    }
    get_and_cache(offset, length, callback) {
        this.get(offset, length, bytes => {
            // v86 derives its BIOS/CHS geometry from this preloaded MBR.
            if(offset === 0 && length === 512) this.bootSector = bytes.slice();
            callback(bytes);
        });
    }
    get(offset, length, callback) { this.enqueue({ offset, length, callback }); }
    set(offset, bytes, callback) {
        if(offset < 512) { this.bootSector?.fill(0); this.bootSector = undefined; }
        this.enqueue({ offset, bytes: new Uint8Array(bytes).slice(), callback });
    }
    enqueue(request) {
        if(this.disposed) return;
        this.queue ||= []; this.queue.push(request);
        void this.pump();
    }
    async pump() {
        if(this.pumping || this.failed || this.disposed) return;
        this.pumping = true;
        try {
            while(this.queue?.length && !this.failed && !this.disposed) {
                const request = this.queue[0];
                let result;
                try {
                    result = request.bytes ? await this.client.write(request.offset, request.bytes) : await this.client.read(request.offset, request.length);
                } catch(error) {
                    this.failed = true; this.error = error;
                    await this.onError?.(error);
                    break;
                }
                if(this.disposed) break;
                this.queue.shift(); request.bytes?.fill(0);
                request.callback(result);
            }
        } finally { this.pumping = false; }
    }
    async retry() {
        if(this.pumping) throw new Error("Disk is still stopping");
        if(this.disposed) throw new Error("Disk adapter is closed");
        this.failed = false; this.error = undefined;
        await this.client.resumePrefetch?.();
        await this.pump();
        if(this.failed) throw this.error;
    }
    fail(error) { if(!this.failed) { this.failed = true; this.error = error; void this.onError?.(error); } }
    dispose() { this.disposed = true; for(const r of this.queue || []) r.bytes?.fill(0); this.queue = []; this.bootSector?.fill(0); this.bootSector = undefined; }
    async drain() {
        while(this.pumping || this.queue?.length) {
            if(this.failed || this.disposed)throw this.error || new Error("Disk adapter unavailable");
            await new Promise(resolve=>setTimeout(resolve,0));
        }
        if(this.failed || this.disposed)throw this.error || new Error("Disk adapter unavailable");
    }
    get_state() {
        if(!this.snapshotReady || this.pumping || this.queue?.length || this.failed)throw new Error("Capture requires a stopped, drained disk");
        return [1,this.byteLength];
    }
    set_state(state) {
        if(!this.snapshotReady || !Array.isArray(state) || state.length!==2 || state[0]!==1 || state[1]!==this.byteLength)throw new Error("Incompatible state disk adapter");
        this.bootSector=undefined;
    }
}

/** One guest controller with two adapters; draining and failures cover both slots. */
export class MachineDiskBuffer extends DiskBuffer {
    constructor(client,size,onError,second) {
        super(client,size,onError);
        if(second)this.secondary=new DiskBuffer(client.slot('hdb'),second.size,onError);
    }
    get failed(){return this.primaryFailed||!!this.secondary?.failed;}
    set failed(value){this.primaryFailed=value;}
    get snapshotReady(){return this.primaryReady;}
    set snapshotReady(value){this.primaryReady=value;if(this.secondary)this.secondary.snapshotReady=value;}
    async drain(){await Promise.all([super.drain(),this.secondary?.drain()]);if(this.secondary?.failed)throw this.secondary.error;}
    dispose(){super.dispose();this.secondary?.dispose();}
    async retry(){await Promise.all([super.retry(),this.secondary?.retry()]);}
}
