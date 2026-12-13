import {createRecords} from "../../../vendor/feedtorrent/client/records.js";
import {storage} from "./torrent-store.js";
import {publicationIdentity} from "./torrent-protocol.js";
export const recordService=(key,verify)=>createRecords({storage,identity:publicationIdentity(key),verify});
export const cachedRecord=(key,verify)=>recordService(key,verify).cachedRecord();
export const observeRecord=(value,key,verify)=>recordService(key,verify).observeRecord(value);
export const resolveRecord=(key,sources,verify,options)=>recordService(key,verify).resolveRecord(sources,options);
export const watchRecord=(key,verify,onChange,onError)=>recordService(key,verify).watchRecord(onChange,onError);
export const boundedBytes=(response,limit)=>recordService("00".repeat(32),()=>false).boundedBytes(response,limit);
