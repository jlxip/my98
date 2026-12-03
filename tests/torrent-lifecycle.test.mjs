import test from 'node:test';
import assert from 'node:assert/strict';
import {TorrentLifecycle} from '../src/disk/web/torrent-lifecycle.js';

function fixture(t) {
    t.mock.timers.enable({apis:['setTimeout']});
    const window=new EventTarget(),document=new EventTarget(),calls=[];
    document.visibilityState='visible';
    const tracker=(id,reconnecting=false)=>({reconnecting,resume(){calls.push(id);}});
    const torrent=(id,options={})=>({numPeers:0,discovery:{tracker:{_trackers:[tracker(id)]}},...options});
    const client={torrents:[torrent('disk'),torrent('catalog')]};
    const lifecycle=new TorrentLifecycle(client,{window,document});
    t.after(()=>lifecycle.close());
    return {window,document,calls,client,lifecycle,tracker,torrent,tick:()=>t.mock.timers.tick(250)};
}
test('a wake coalesces browser events and resumes every retained component after close events drain',t=>{
    const f=fixture(t);
    f.document.visibilityState='hidden';f.document.dispatchEvent(new Event('visibilitychange'));f.tick();assert.deepEqual(f.calls,[]);
    f.document.visibilityState='visible';
    f.document.dispatchEvent(new Event('visibilitychange'));
    for(const event of ['focus','pageshow','online'])f.window.dispatchEvent(new Event(event));
    t.mock.timers.tick(249);assert.deepEqual(f.calls,[]);
    t.mock.timers.tick(1);assert.deepEqual(f.calls,['disk','catalog']);
    f.window.dispatchEvent(new Event('online'));f.tick();assert.deepEqual(f.calls,['disk','catalog','disk','catalog']);
});
test('healthy wires, paused/closed torrents and unsupported trackers are preserved',t=>{
    const f=fixture(t);
    f.client.torrents=[f.torrent('healthy',{numPeers:1}),f.torrent('paused',{paused:true}),f.torrent('destroyed',{destroyed:true}),
        f.torrent('connected',{numPeers:1,discovery:{tracker:{_trackers:[f.tracker('retry',true),{}]}}}),{numPeers:0}];
    f.window.dispatchEvent(new Event('focus'));f.tick();assert.deepEqual(f.calls,['retry']);
});
test('hiding or closing before the queued wake cannot restart discovery',t=>{
    const f=fixture(t);f.window.dispatchEvent(new Event('online'));f.document.visibilityState='hidden';f.tick();assert.deepEqual(f.calls,[]);
    f.document.visibilityState='visible';f.window.dispatchEvent(new Event('focus'));f.lifecycle.close();f.tick();
    for(const event of ['online','focus','pageshow'])f.window.dispatchEvent(new Event(event));
    f.document.dispatchEvent(new Event('visibilitychange'));f.tick();assert.deepEqual(f.calls,[]);
});
test('client shutdown makes an already queued wake inert',t=>{
    const f=fixture(t);f.window.dispatchEvent(new Event('online'));f.client.destroyed=true;f.tick();assert.deepEqual(f.calls,[]);
});
