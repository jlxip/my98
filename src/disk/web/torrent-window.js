import {WindowTorrents as Transport} from "../../../vendor/feedtorrent/client/transport.js";
import {storage} from "./torrent-store.js";
import {verifyMetadata} from "./torrent-protocol.js";
export {torrentSources} from "./torrent-sources.js";
let factory;
const clientFactory=()=>factory||=(import(new URL("../../torrent/webtorrent.min.js",import.meta.url).href).then(module=>module.default).catch(error=>{factory=undefined;throw error;}));
const iceServers=[{urls:["stun:stun.l.google.com:19302","stun:global.stun.twilio.com:3478"]}];
export class WindowTorrents extends Transport {
    constructor(options={}) {super({storage,clientFactory,iceServers,...options});this.cacheReady=new Map();}
    async add(hash,metadata,kind,signal) {
        const meta=await verifyMetadata(metadata,hash,kind);
        let ready;
        if(meta.kind==="state")ready=new Promise((resolve,reject)=>this.cacheReady.set(hash,{resolve,reject}));
        void ready?.catch(()=>{});
        const abort=()=>this.cacheReady.get(hash)?.reject(signal.reason);
        signal?.addEventListener("abort",abort,{once:true});
        try {
            await super.add(hash,metadata,kind,signal);
            if(ready&&!this.entry(hash).rescanned)await ready;
        }finally{signal?.removeEventListener("abort",abort);this.cacheReady.delete(hash);}
        const entry=this.entry(hash);
        Object.assign(entry,{kind:meta.kind,filename:meta.filename,size:meta.size,payloadOffset:meta.payloadOffset});
        this.componentMetadata.set(hash,{metadata:meta.metadata,kind:meta.kind});
        return this.describe(entry);
    }
    backgroundSelection(entry) {
        super.backgroundSelection(entry);
        if(entry.rescanned)this.cacheReady.get(entry.infoHash)?.resolve();
    }
    failed(entry,error) {
        this.cacheReady.get(entry.infoHash)?.reject(error);
        super.failed(entry,error);
    }
}
