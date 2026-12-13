import {createSocket} from 'node:dgram';
import {networkInterfaces} from 'node:os';
export async function localIce() {
 const route=createSocket('udp4');let host;
 try {
  await new Promise((resolve,reject)=>{route.once('error',reject);route.connect(9,'192.0.2.1',resolve);});
  host=route.address().address;
 }finally{route.close();}
 if(!Object.values(networkInterfaces()).flat().some(i=>i.family==='IPv4'&&!i.internal&&i.address===host&&!host.startsWith('169.254.')))throw Error('Local ICE requires an active IPv4 route');
 const socket=createSocket('udp4');let requests=0;
 socket.on('message',(message,peer)=>{
  if(message.length<20||message.readUInt16BE(0)!==1||message.readUInt32BE(4)!==0x2112a442)return;
  requests++;const reply=Buffer.alloc(32);reply.writeUInt16BE(0x0101,0);reply.writeUInt16BE(12,2);message.copy(reply,4,4,20);
  reply.writeUInt16BE(0x0020,20);reply.writeUInt16BE(8,22);reply[25]=1;reply.writeUInt16BE(peer.port^0x2112,26);
  for(const [i,byte] of peer.address.split('.').map(Number).entries())reply[28+i]=byte^message[4+i];
  socket.send(reply,peer.port,peer.address);
 });
 await new Promise((resolve,reject)=>{socket.once('error',reject);socket.bind(0,host,resolve);});
 const address=host+':'+socket.address().port;
 return {address,iceServers:[{urls:'stun:'+address}],get requests(){return requests;},stop:()=>new Promise(resolve=>socket.close(resolve))};
}
