import * as protocol from "../../../vendor/feedtorrent/client/protocol.js";
export {hex,unhex,infoHash,bdecode,sequence,compareRecords,metadataInfoHash} from "../../../vendor/feedtorrent/client/protocol.js";
export const PUBLICATION_SALT="my98/publication/v1";
export const COMPONENT_NAMES=Object.freeze({disk:"disk.my98",disk2:"disk2.my98",state:"state.my98state",profile:"profile.json"});
const limits={disk:2**40+2**30+198,disk2:2**40+2**30+198,state:2**30+65536,profile:65536};
const invalid=message=>Object.assign(new Error(message),{code:"INVALID_PUBLICATION"});
export const publicationIdentity=key=>({key,salt:protocol.hex(new TextEncoder().encode(PUBLICATION_SALT))});
export const verifyRecord=(value,key,verify)=>protocol.verifyRecord(value,publicationIdentity(key),verify);
export const parseRecord=(input,key,verify)=>protocol.parseRecord(input,publicationIdentity(key),verify);
function profile(meta,kind) {
    if(kind==="catalog") {
        if(meta.kind!=="catalog")throw invalid("Expected a BEP49 catalog");
        const wanted=new Set(["disk.torrent","disk2.torrent","state.torrent","profile.torrent"]);
        for(const file of meta.files) {
            if(file.padding)continue;
            if(file.path.length!==1||!wanted.delete(file.filename)||file.length<1)throw invalid("Unexpected or invalid my98 catalog item");
        }
        if(wanted.has("disk.torrent"))throw invalid("Catalog has no disk");
    }else {
        const useful=meta.files.filter(f=>!f.padding);
        if(useful.length!==1)throw invalid("Expected one component file");
        const file=useful[0],role=Object.keys(COMPONENT_NAMES).find(k=>COMPONENT_NAMES[k]===file.path.at(-1));
        if(!role||kind!==undefined&&kind!==role||file.length<1||file.length>limits[role]||meta.kind==="catalog")throw invalid("Invalid torrent component");
        Object.assign(meta,{kind:role,filename:file.path.at(-1),size:file.length,payloadOffset:file.offset});
    }
    return meta;
}
export async function verifyMetadata(input,hash,kind) {return profile(await protocol.verifyMetadata(input,hash,kind),kind);}
export async function verifyCatalogItem(bytes,item) {return profile(await protocol.verifyCatalogItem(bytes,item),item.filename.slice(0,-8));}
export function verifyCatalogSource(source,key) {return protocol.verifyCatalogSource(source,publicationIdentity(key));}
