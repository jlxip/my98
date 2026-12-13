import {createStorage} from "../../../vendor/feedtorrent/client/storage.js";
export const PIECE_LENGTH=256*1024;
export const TORRENT_DATABASE="my98-feedtorrent-v1";
const legacySalt="6d7939382f7075626c69636174696f6e2f7631";
export const storage=createStorage({name:TORRENT_DATABASE,legacySalt});
storage.channel="my98-publication-observations-v1";
export const TorrentPieceStore=storage.PieceStore;
export const clearTorrentCache=storage.clearCache;
export function openTorrentDatabase(indexedDB=globalThis.indexedDB) {
    return createStorage({name:TORRENT_DATABASE,legacySalt,indexedDB}).openDatabase();
}
