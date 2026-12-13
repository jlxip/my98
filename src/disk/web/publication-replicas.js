import {PublicationReplicas as Replicas} from "../../../vendor/feedtorrent/client/replicas.js";
export class PublicationReplicas extends Replicas {
    constructor(root,onChange,kinds=["disk","catalog"]) {super(root,onChange,kinds);}
}
