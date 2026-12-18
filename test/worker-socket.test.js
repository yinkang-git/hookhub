import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import { test } from 'node:test';
import { createHub, loadRegistry } from '../src/hub.js';
import { workerSocketSettings } from '../src/settings.js';
import { openStore } from '../src/store.js';
import { createWorkerSocket } from '../src/worker-socket.js';

const hex=()=>randomBytes(32).toString('hex');
const hash=token=>createHash('sha256').update(token).digest('hex');
const bind=async server=>{ server.listen(0,'127.0.0.1'); await once(server,'listening'); return server.address().port; };
const close=server=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});
const options={timeout:6000};

async function fixture(t) {
  const token=hex(), other=hex(), secret=hex();
  const config={repositories:[
    {id:11,key:'first',secret,readyLabel:'可开发',maintainers:[1]},
    {id:12,key:'second',secret:hex(),readyLabel:'可开发',maintainers:[1]},
    {id:13,key:'private-lane',secret:hex(),readyLabel:'可开发',maintainers:[1]},
  ],workers:[
    {id:'agent',repo:'first',wsRepos:['first','second'],tokenHash:hash(token)},
    {id:'other',repo:'first',tokenHash:hash(other)},
  ]};
  let time=Date.now();
  const now=()=>time;
  const store=openStore(':memory:',{now});
  let registry=loadRegistry(config);
  const lane=createWorkerSocket({registry:()=>registry,store,retryMs:10,now});
  const ingress=createHub({registry:()=>registry,store,webhookOnly:true,onQueued:lane.notify});
  const port=await bind(lane.server), ingressPort=await bind(ingress);
  t.after(async()=>{lane.stop();await Promise.all([close(lane.server),close(ingress)]);store.close();});
  function connect(id='agent',credential=token) {
    const ws=new WebSocket(`ws://127.0.0.1:${port}/v1/ws/workers/${id}`,
      {headers:{Authorization:'Bearer '+credential}});
    const output=[], waiting=[];
    ws.addEventListener('message',event=>{
      const message=JSON.parse(event.data);
      if(waiting.length) waiting.shift()(message); else output.push(message);
    });
    return {ws,next:()=>output.length ? Promise.resolve(output.shift()) : new Promise(resolve=>waiting.push(resolve))};
  }
  function upgrade(port,path,headers={}) {
    return new Promise((resolve,reject)=>{
      const req=http.request({host:'127.0.0.1',port,path,headers:{
        Connection:'Upgrade',Upgrade:'websocket','Sec-WebSocket-Version':'13',
        'Sec-WebSocket-Key':randomBytes(16).toString('base64'),...headers,
      }},res=>{res.resume();resolve(res.statusCode);});
      req.on('error',reject);
      req.on('upgrade',(_res,socket)=>{socket.destroy();resolve(101);});
      req.end();
    });
  }
  async function hook(index,kind='issues',seq=1) {
    const r=config.repositories[index];
    const p={repository:{id:r.id},sender:{id:1}};
    const body=JSON.stringify(kind==='issues' ?
      {...p,action:'labeled',label:{name:'可开发'},issue:{state:'open',number:seq,body:'not forwarded'}} :
      {...p,action:'submitted',pull_request:{state:'open',number:seq},review:{state:'changes_requested',id:31,commit_id:'a'.repeat(40),body:'not forwarded'}});
    const result=await fetch(`http://127.0.0.1:${ingressPort}/webhooks/${r.key}`,{method:'POST',body,headers:{
      'X-GitHub-Event':kind,'X-GitHub-Delivery':'test-'+seq,
      'X-Hub-Signature-256':'sha256='+createHmac('sha256',r.secret).update(body).digest('hex'),
    }});
    assert.equal(result.status,202);
    return result.json();
  }
  return {store,port,ingressPort,config,connect,hook,upgrade,token,other,advance:ms=>{time+=ms;},
    reload(){registry=loadRegistry(config);lane.notify();}};
}

test('WebSocket lane is opt-in, private, and separate from HTTP and Webhook',options,async t=>{
  assert.equal(workerSocketSettings({},3192),null);
  assert.deepEqual(workerSocketSettings({HOOKHUB_WS_PORT:'3292'},3192),{address:'127.0.0.1',port:3292});
  assert.throws(()=>workerSocketSettings({HOOKHUB_WS_PORT:'3192'},3192));
  assert.throws(()=>workerSocketSettings({HOOKHUB_WS_PORT:'3292',HOOKHUB_WS_BIND:'0.0.0.0'},3192));
  const f=await fixture(t), p='/v1/ws/workers/agent', auth={Authorization:'Bearer '+f.token};
  assert.equal(await f.upgrade(f.port,p),401);
  assert.equal(await f.upgrade(f.port,p,{Authorization:'Bearer '+f.other}),401);
  assert.equal(await f.upgrade(f.port,p,{...auth,Origin:'https://example.test'}),403);
  assert.equal(await f.upgrade(f.port,p+'?secret=unused',auth),404);
  assert.equal(await f.upgrade(f.ingressPort,p,auth),404);
  for(const path of ['/healthz','/webhooks/first','/v1/workers/agent/claim'])
    assert.equal((await fetch('http://127.0.0.1:'+f.port+path,{method:path==='/healthz'?'GET':'POST'})).status,404);
});

test('subscribed repositories push Issue and Review over a real WebSocket; unrelated events stay queued',options,async t=>{
  const f=await fixture(t), a=f.connect();
  assert.deepEqual(await a.next(),{type:'ready',protocol:1});
  assert.equal(await f.upgrade(f.port,'/v1/ws/workers/agent',{Authorization:'Bearer '+f.token}),503);
  assert.deepEqual(await f.hook(2,'issues',2),{status:'queued'});
  assert.deepEqual(await f.hook(0,'issues',3),{status:'queued'});
  assert.deepEqual(await f.hook(0,'issues',3),{status:'duplicate'});
  const first=await a.next();
  assert.equal(first.repo,'first');
  assert.deepEqual(first.signal,{kind:'issue-ready-signal',repositoryId:11,issue:3});
  const watcher=f.connect('other',f.other);
  assert.equal((await watcher.next()).type,'ready');
  assert.equal(f.store.claim('first','another'),null);
  a.ws.send(JSON.stringify({type:'ack',id:first.id,lease:'not-the-lease',outcome:'done'}));
  assert.equal((await a.next()).ok,false);
  a.ws.send(JSON.stringify({type:'ack',id:first.id,lease:first.lease,outcome:'done'}));
  assert.deepEqual(await a.next(),{type:'receipt',id:first.id,ok:true});
  await f.hook(1,'pull_request_review',4);
  const review=await a.next();
  assert.equal(review.repo,'second');
  assert.deepEqual(review.signal,{kind:'review-signal',repositoryId:12,pull:4,review:31,commit:'a'.repeat(40),requiresHumanConfirmation:true});
  assert.equal(f.store.claim('private-lane','test').signal.issue,2);
});

test('reconnect resumes unacknowledged events and changing scope or token ends active access',options,async t=>{
  const f=await fixture(t), a=f.connect();
  assert.equal((await a.next()).type,'ready');
  await f.hook(1,'issues',5);
  const job=await a.next();
  const disconnected=once(a.ws,'close');
  a.ws.close(); await disconnected;
  f.advance(60_001);
  const b=f.connect();
  assert.equal((await b.next()).type,'ready');
  const retried=await b.next();
  assert.equal(retried.id,job.id);
  assert.notEqual(retried.lease,job.lease);
  assert.equal(retried.attempt,2);
  const removed=once(b.ws,'close');
  f.config.workers[0].wsRepos=['first'];
  f.reload();
  assert.equal((await removed)[0].code,1008);
  const c=f.connect();
  assert.equal((await c.next()).type,'ready');
  const revoked=once(c.ws,'close');
  f.config.workers[0].tokenHash=hash(hex());
  f.reload();
  assert.equal((await revoked)[0].code,1008);
  assert.equal(await f.upgrade(f.port,'/v1/ws/workers/agent',{Authorization:'Bearer '+f.token}),401);
});

test('HEAD diagnostics are scoped and never claim or replace a session',options,async t=>{
  const f=await fixture(t);
  const url='http://127.0.0.1:'+f.port+'/v1/ws/workers/agent';
  const check=(token=f.token,more={})=>fetch(url,{method:'HEAD',
    headers:{Authorization:'Bearer '+token,...more}});
  await f.hook(0,'issues',42);
  assert.equal((await check(f.other)).status,401);
  assert.equal((await check(f.token,{Origin:'https://example.test'})).status,403);
  const response=await check();
  assert.equal(response.status,204);
  assert.equal(response.headers.get('x-hookhub-worker'),'available');
  assert.equal(response.headers.get('x-hookhub-subscriptions'),'2');
  assert.equal(response.headers.get('cache-control'),'no-store');
  const a=f.connect();
  assert.equal((await a.next()).type,'ready');
  const delivery=await a.next();
  assert.equal(delivery.attempt,1);
  assert.equal((await check()).headers.get('x-hookhub-worker'),'connected');
  a.ws.send(JSON.stringify({type:'ack',id:delivery.id,lease:delivery.lease,outcome:'done'}));
  assert.equal((await a.next()).ok,true);
  f.config.workers[0].wsRepos=[];
  f.reload();
  assert.equal((await check()).status,409);
  f.config.workers[0].revoked=true;
  f.reload();
  assert.equal((await check()).status,401);
});
