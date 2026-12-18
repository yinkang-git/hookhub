// Local only: one synthetic Hub, identical subscriptions, in-memory SQLite.
import { once } from 'node:events';
import { setImmediate as tick } from 'node:timers/promises';
import { createHash, randomBytes } from 'node:crypto';
import { loadRegistry } from '../src/hub.js';
import { openStore } from '../src/store.js';
import { createWorkerSocket } from '../src/worker-socket.js';
import assert from 'node:assert/strict';

const [clients=32,width=32]=process.argv.slice(2).map(Number);
for(const n of [clients,width]) assert(Number.isInteger(n) && n>=1 && n<=32);
const hex=()=>randomBytes(32).toString('hex');
const tokens=Array.from({length:clients},hex);
const repositories=Array.from({length:width},(_,i)=>({
  key:'repo'+i,id:i+1,secret:hex(),maintainers:[1],readyLabel:'ready'
}));
const workers=tokens.map((token,i)=>({id:'worker'+i,repo:'repo0',
  tokenHash:createHash('sha256').update(token).digest('hex'),wsRepos:repositories.map(r=>r.key)}));
const registry=loadRegistry({repositories,workers});
const db=openStore(':memory:');
let claims=0;
const store={...db,claim(...args){claims++;return db.claim(...args);}};
const lane=createWorkerSocket({registry:()=>registry,store,retryMs:60000});
const deadline=setTimeout(()=>{throw Error('delivery timeout');},30000);
const received=new Set(), receipts=new Set(), latency=[];
const burst=256, rounds=100;
let start;
try {
  lane.server.listen(0,'127.0.0.1');
  await once(lane.server,'listening');
  await Promise.all(workers.map((w,i)=>new Promise((resolve,reject)=>{
    const ws=new WebSocket('ws://127.0.0.1:'+lane.server.address().port+'/v1/ws/workers/'+w.id,
      {headers:{Authorization:'Bearer '+tokens[i]}});
    ws.onerror=reject;
    ws.onmessage=({data})=>{
      const m=JSON.parse(data);
      if(m.type==='ready')return resolve();
      if(m.type==='receipt'){
        assert(m.ok && received.has(m.id) && !receipts.has(m.id));
        receipts.add(m.id);
        return;
      }
      assert.equal(m.type,'delivery');
      assert(!received.has(m.id));
      received.add(m.id);
      latency.push(performance.now()-start);
      ws.send(JSON.stringify({type:'ack',id:m.id,lease:m.lease,outcome:'done'}));
    };
  })));
  await tick();await tick();
  claims=0;
  const cpu=process.cpuUsage();
  for(let i=0;i<rounds;i++){lane.notify();await tick();}
  const {user,system}=process.cpuUsage(cpu);
  const emptyClaims=claims/rounds;
  for(let i=0;i<burst;i++)
    db.enqueue(repositories[i%width].key,String(i),String(i),{kind:'issue-ready-signal',issue:i+1,repositoryId:i%width+1});
  start=performance.now();
  lane.notify();
  while(receipts.size<burst)await tick();
  latency.sort((a,b)=>a-b);
  console.log(JSON.stringify({clients,width,rounds,emptyClaims,cpuMs:(user+system)/1000,
    receipts:receipts.size,burstP95Ms:latency[Math.ceil(.95*burst)-1]}));
} finally {
  clearTimeout(deadline);
  lane.stop();lane.server.close();db.close();
}
