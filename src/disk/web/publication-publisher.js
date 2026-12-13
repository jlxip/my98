import {createPublisher} from "../../../vendor/feedtorrent/client/publisher.js";
import {storage} from "./torrent-store.js";
import {recordService} from "./torrent-records.js";
import {publicationIdentity} from "./torrent-protocol.js";
const engine=(key,verify)=>createPublisher({storage,identity:publicationIdentity(key),verify,records:recordService(key,verify)});
export const reservePublication=options=>engine(options.publicKey,options.verify).reservePublication(options);
export class PublicationJob {
    constructor(options) {
        const Job=engine(options.publicKey,options.verify).PublicationJob;
        return new class extends Job {
            start(snapshot,signal,options) {
                const parts=snapshot.parts||[{metadata:snapshot.diskMetadata,blob:snapshot.disk,kind:"disk"},{metadata:snapshot.catalogMetadata,blob:snapshot.catalog,kind:"catalog"}];
                return super.start({...snapshot,parts},signal,options);
            }
        }(options);
    }
}
