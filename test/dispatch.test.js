import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash,randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { setImmediate as tick } from 'node:timers/promises';
import { createWorkerSocket } from '../src/worker-socket.js';

test('empty claims are shared for one sweep only, successes never are', {timeout:5000},async t=>{
  const token=randomBytes(32).toString('hex');
  const tokenHash=createHash('sha256').update(token).digest('hex');
  const workers=new Map(['a','b'].map(id=>[id,{id,repo:'shared',tokenHash}]));
  const repos=new Map([['shared',{}]]);
  let count=0, available=false;
  const store={claim(){
    count++;
    return available ? {id:count,expiresAt:Date.now()+60000} : null;
  }};
  const lane=createWorkerSocket({registry:()=>({workers,repos}),store,retryMs:60000});
  lane.server.listen(0,'127.0.0.1');
  await once(lane.server,'listening');
  t.after(()=>{lane.stop();lane.server.close();});
  const sockets=await Promise.all([...workers.keys()].map(async id=>{
    const ws=new WebSocket('ws://127.0.0.1:'+lane.server.address().port+'/v1/ws/workers/'+id,
      {headers:{Authorization:'Bearer '+token}});
    await once(ws,'message');
    return ws;
  }));
  await tick();
  count=0;
  lane.notify();await tick();
  assert.equal(count,1);
  available=true;
  const sent=sockets.map(ws=>once(ws,'message'));
  lane.notify();
  const ids=(await Promise.all(sent)).map(([m])=>JSON.parse(m.data).id);
  assert.deepEqual(ids.sort(),[2,3]);
});
