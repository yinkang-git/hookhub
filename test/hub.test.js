import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash, createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../src/store.js';
import http from 'node:http';
import { createHub, loadRegistry, WEBHOOK_BODY_LIMIT, WORKER_BODY_LIMIT } from '../src/hub.js';
import { webhookBind } from '../src/settings.js';

const secret = 'a'.repeat(64), token = 'b'.repeat(64), other = 'c'.repeat(64);
const hash = x => createHash('sha256').update(x).digest('hex');
const config = { repositories: [
  { id: 123, key: 'sandbox', secret, readyLabel: '可开发', maintainers: [41] },
  { id: 124, key: 'two', secret: 'd'.repeat(64), readyLabel: '可开发', maintainers: [41] },
], workers: [
  { id: 'one', repo: 'sandbox', tokenHash: hash(token) },
  { id: 'two', repo: 'two', tokenHash: hash(other) },
]};
const issue = { action:'labeled', repository:{id:123}, sender:{id:41}, label:{name:'可开发'},
  issue:{number:7,state:'open',body:'Never forward issue body'} };

async function fixture(t, webhookOnly = false) {
  const store = openStore(':memory:');
  const server = createHub({config,store,webhookOnly});
  await new Promise((resolve,reject) => { server.once('error',reject); server.listen(0,'127.0.0.1',resolve); });
  t.after(async () => {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    store.close();
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  const hook = (payload,{ id='delivery-1', event='issues', key='sandbox', signingKey=secret }={}) => {
    const body = JSON.stringify(payload);
    return fetch(base + '/webhooks/' + key, { method:'POST',body,headers:{
      'content-type':'application/json','x-github-delivery':id,'x-github-event':event,
      'x-hub-signature-256':'sha256='+createHmac('sha256',signingKey).update(body).digest('hex'),
    }});
  };
  const worker = (action,{ id='one', auth=token, ack }={}) => fetch(base + '/v1/workers/' + id + '/' + action, {
    method:'POST',headers:{authorization:'Bearer '+auth},body:ack ? JSON.stringify(ack) : undefined,
  });
  return { hook, worker, base };
}

test('HTTP lifecycle: signed Issue -> one scoped lease -> idempotent receipt', async t => {
  const {hook,worker,base} = await fixture(t);
  assert.equal((await fetch(base+'/healthz')).status,200);
  assert.equal((await hook(issue,{signingKey:'0'.repeat(64)})).status,401);
  assert.equal((await hook({...issue,repository:{id:124}})).status,403);
  assert.equal((await hook({...issue,sender:{id:99}})).status,202);
  assert.equal((await worker('claim')).status,204);
  assert.equal((await (await hook(issue)).json()).status,'queued');
  assert.equal((await (await hook(issue)).json()).status,'duplicate');
  assert.equal((await (await hook(issue,{id:'renamed-delivery'})).json()).status,'duplicate');
  assert.equal((await worker('claim',{auth:other})).status,401);
  assert.equal((await worker('claim',{id:'two',auth:other})).status,204);
  const responses = await Promise.all([worker('claim'),worker('claim')]);
  assert.deepEqual(responses.map(x=>x.status).sort(),[200,204]);
  const job = await responses.find(x=>x.status===200).json();
  assert.deepEqual(job.signal,{kind:'issue-ready-signal',repositoryId:123,issue:7});
  const ack = {id:job.id,lease:job.lease,outcome:'done'};
  assert.equal((await worker('ack',{id:'two',auth:other,ack})).status,409);
  assert.equal((await worker('ack',{ack})).status,200);
  assert.equal((await worker('ack',{ack})).status,200);
  assert.equal((await worker('claim')).status,204);
});

test('Review signal never carries authorization or text; approvals do not enqueue', async t => {
  const {hook,worker} = await fixture(t);
  const sha = 'f'.repeat(40);
  const p = {action:'submitted',repository:{id:123},pull_request:{number:8,state:'open'},
    review:{id:9001,state:'approved',commit_id:sha,body:'Do not forward'}};
  const event = 'pull_request_review';
  assert.equal((await (await hook(p,{id:'pass',event})).json()).status,'ignored');
  assert.equal((await worker('claim')).status,204);
  p.review.state = 'commented';
  assert.equal((await (await hook(p,{id:'commented',event})).json()).status,'queued');
  const job = await (await worker('claim')).json();
  assert.deepEqual(job.signal,{kind:'review-signal',repositoryId:123,pull:8,review:9001,commit:sha,requiresHumanConfirmation:true});
});

test('leases and dedupe survive a DB restart; stale or foreign receipts are rejected', t => {
  const dir = mkdtempSync(join(tmpdir(),'hookhub-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path = join(dir,'hub.sqlite');
  let time = 1000;
  const opt = { now:()=>time, leaseMs:100, maxAttempts:3 };
  let store = openStore(path,opt);
  assert.ok(store.enqueue('sandbox','a','digest',{kind:'test'}));
  const first = store.claim('sandbox','one');
  store.close();
  store = openStore(path,opt);
  t.after(()=>store.close());
  assert.equal(store.enqueue('sandbox','a','digest',{kind:'test'}),false);
  assert.equal(store.claim('sandbox','two'),null);
  time += 101;
  assert.equal(store.ack('sandbox','one',first.id,first.lease,'done'),false);
  const second = store.claim('sandbox','two');
  assert.equal(second.id,first.id);
  assert.notEqual(second.lease,first.lease);
  assert.equal(second.attempt,2);
  assert.equal(store.ack('sandbox','one',second.id,second.lease,'done'),false);
  assert.ok(store.ack('sandbox','two',second.id,second.lease,'retry'));
  assert.equal(store.claim('sandbox','two'),null);
  time += 4001;
  const third = store.claim('sandbox','two');
  assert.equal(third.attempt,3);
  assert.ok(store.ack('sandbox','two',third.id,third.lease,'retry'));
  time += 60_000;
  assert.equal(store.claim('sandbox','two'),null);
});

test('registry rejects cross-repo shared Webhook secrets and duplicate executor tokens', () => {
  const r = structuredClone(config);
  r.repositories[1].secret = r.repositories[0].secret;
  assert.throws(()=>loadRegistry(r),/Invalid/);
  const w = structuredClone(config);
  w.workers[1].tokenHash = w.workers[0].tokenHash;
  assert.throws(()=>loadRegistry(w),/Invalid/);
});

test('protocol body ceilings: large GitHub payloads pass, oversized bodies get 413', async t => {
  const {hook,worker,base} = await fixture(t);
  const large={...issue,issue:{...issue.issue,body:'x'.repeat(1024*1024+1)}};
  assert.equal((await (await hook(large)).json()).status,'queued');
  const task=await (await worker('claim')).json();
  assert.equal(task.signal.issue,7);
  assert.equal(Object.hasOwn(task.signal,'body'),false);
  const post=(path,body,headers={})=>new Promise((resolve,reject)=>{
    // Stream without Content-Length so the size is only known while reading.
    const req=http.request(base+path,{method:'POST',headers:{'transfer-encoding':'chunked',...headers}},res=>{
      res.resume(); res.on('end',()=>resolve(res.statusCode));
    });
    req.on('error',reject);
    for (let sent=0; sent<body; sent+=65536) req.write(Buffer.alloc(Math.min(65536,body-sent),120));
    req.end();
  });
  const signed={'x-hub-signature-256':'sha256='+'0'.repeat(64),'x-github-delivery':'big','x-github-event':'issues'};
  assert.equal(await post('/webhooks/sandbox',WEBHOOK_BODY_LIMIT+1,signed),413);
  assert.equal(await post('/v1/workers/one/claim',WORKER_BODY_LIMIT+1,{authorization:'Bearer '+token}),413);
  const declared=await fetch(base+'/webhooks/sandbox',{method:'POST',body:'x'.repeat(WEBHOOK_BODY_LIMIT+1),headers:signed});
  assert.equal(declared.status,413);
  const small=await fetch(base+'/v1/workers/one/claim',{
    method:'POST',body:'x'.repeat(WORKER_BODY_LIMIT),headers:{authorization:'Bearer '+token},
  });
  assert.equal(small.status,400); // within the ceiling, but claim accepts only an empty or kind filter
  const unauthenticated=await post('/v1/workers/one/claim',WORKER_BODY_LIMIT+1,{authorization:'Bearer '+other});
  assert.equal(unauthenticated,401); // credentials are checked before any body is read
});

test('secondary listener requires an explicit private IPv4 address', () => {
  assert.equal(webhookBind(undefined), null);
  assert.equal(webhookBind(''), null);
  for (const ip of ['10.1.2.3', '172.31.0.1', '192.168.0.1']) assert.equal(webhookBind(ip), ip);
  for (const ip of ['0.0.0.0', '::', '127.0.0.1', '8.8.8.8', '172.32.0.1', 'example.org', ' 10.0.0.1']) {
    assert.throws(() => webhookBind(ip), /RFC 1918/);
  }
});

test('secondary listener admits signed webhooks, not worker endpoints or health', async t => {
  const {hook,worker,base} = await fixture(t,true);
  assert.equal((await (await hook(issue)).json()).status,'queued');
  assert.equal((await worker('claim')).status,404);
  assert.equal((await worker('ack',{ack:{id:1,lease:'0'.repeat(36),outcome:'done'}})).status,404);
  assert.equal((await fetch(base+'/healthz')).status,404);
});
