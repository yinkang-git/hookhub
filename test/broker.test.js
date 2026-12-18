import {test} from 'node:test';
import assert from 'node:assert/strict';
import {openBroker} from '../broker/state.js';
import {endpoints} from '../agent/vault.mjs';

test('one-use device pairing, explicit revocation, expiry and redacted board',t=>{
  let now=0;
  const db=openBroker(':memory:',()=>now);
  t.after(()=>db.close());
  const code=db.invite('dev');
  assert.throws(()=>db.pair('other',code));
  const token=db.pair('dev',code);
  assert.throws(()=>db.pair('dev',code));
  assert.throws(()=>db.invite('dev'));
  assert.equal(db.authenticate(token),'dev');
  for(const s of [code,token])assert(!JSON.stringify(db.board()).includes(s));
  db.revoke('dev');
  assert.throws(()=>db.authenticate(token));
  const next=db.invite('dev');
  now+=300001;
  assert.throws(()=>db.pair('dev',next));
  const ws='wss://example.test:8443/v1/ws/workers/dev';
  assert.equal(endpoints('https://broker.test',ws).wss,ws);
  assert.throws(()=>endpoints('http://broker.test',ws));
});

import {generateKeyPairSync} from 'node:crypto';
import {github} from '../broker/github.js';
test('single repository App permissions and latest label actor are verified',async()=>{
  const {privateKey:key}=generateKeyPairSync('rsa',{modulusLength:2048});
  const policy={repo:42,slug:'sample/demo',maintainers:[8],label:'ready'};
  let broad=false,actor=8;
  const session=github({appId:1,key},async(url,opts)=>{
    assert.equal(opts.redirect,'error');
    let value;
    if(url.endsWith('/installation'))value={id:2,app_id:1};
    else if(url.endsWith('/access_tokens')){
      const body=JSON.parse(opts.body);
      assert.deepEqual(body.repository_ids,[42]);
      assert.equal(body.permissions.contents,'read');
      value={permissions:{...body.permissions,...(broad?{actions:'write'}:{})},
        repositories:[{id:42}],expires_at:new Date(Date.now()+600000),token:'a'.repeat(32)};
    } else if(url.endsWith('/issues/7'))value={number:7,state:'open',labels:[{name:'ready'}]};
    else if(url.includes('/events?'))value=[{id:5,event:'labeled',label:{name:'ready'},actor:{id:actor}}];
    else value={id:42,full_name:policy.slug,default_branch:'main'};
    return Response.json(value);
  });
  const read=await session(policy);
  assert.equal((await read.issue(7)).epoch,'5');
  actor=9;
  await assert.rejects(read.issue(7),/not-authorized/);
  broad=true;
  await assert.rejects(session(policy));
});

test('B2: revision accepts only a maintainer CHANGES_REQUESTED review on the published head',async()=>{
  const {privateKey:key}=generateKeyPairSync('rsa',{modulusLength:2048});
  const policy={repo:42,slug:'sample/demo',maintainers:[8],label:'ready'};
  const head='c'.repeat(40);
  const task={pr:12,branch:'agent/issue-7-x',target:'main',head};
  const signal={kind:'review-signal',pull:12,review:11,commit:head};
  let review={id:11,commit_id:head,state:'CHANGES_REQUESTED',user:{id:8},body:'fix it'};
  const session=github({appId:1,key},async(url,opts)=>{
    let value;
    if(url.endsWith('/installation'))value={id:2,app_id:1};
    else if(url.endsWith('/access_tokens')){
      const body=JSON.parse(opts.body);
      value={permissions:body.permissions,repositories:[{id:42}],expires_at:new Date(Date.now()+600000),token:'a'.repeat(32)};
    } else if(url.endsWith('/pulls/12'))value={number:12,state:'open',head:{repo:{id:42},ref:task.branch,sha:head},base:{ref:'main'}};
    else if(url.endsWith('/pulls/12/reviews/11'))value=review;
    else value={id:42,full_name:policy.slug,default_branch:'main'};
    return Response.json(value);
  });
  const read=await session(policy);
  assert.equal(await read.review(task,signal),'fix it');
  // H2 still queues COMMENTED reviews as signals, but they never authorize a revision.
  for(const changed of [{state:'COMMENTED'},{state:'APPROVED'},{user:{id:9}},{commit_id:'d'.repeat(40)}]){
    review={id:11,commit_id:head,state:'CHANGES_REQUESTED',user:{id:8},...changed};
    await assert.rejects(read.review(task,signal),/review-unconfirmed/);
  }
});

import {coordinator} from '../broker/tasks.js';
test('cross-device assignment race, rolling repository budget and expiry',async t=>{
  let time=0;
  const db=openBroker(':memory:',()=>time);
  t.after(()=>db.close());
  const [a,b]=['a','b'].map(w=>db.pair(w,db.invite(w)));
  const jobs=coordinator(db,{
    policies:[{repo:42,key:'demo',workers:['a','b'],level:'start',parallel:1,daily:2,
      reserveCents:50,dailyCents:50,minutes:1}],
    proof:async(_,n)=>({repo:'demo',signal:{repositoryId:42,kind:'issue-ready-signal',issue:n===3?8:7}}),
    session:async()=>({base:async()=>'a'.repeat(40),target:'main',issue:async n=>({epoch:String(n)})}),
  });
  const results=await Promise.allSettled([jobs.start(a,1),jobs.start(b,2)]);
  assert.equal(results.filter(x=>x.status==='fulfilled').length,1);
  assert.equal(db.board().tasks.length,1);
  time+=60001;jobs.expire();
  assert.equal(db.board().tasks[0].state,'stale');
  await assert.rejects(jobs.start(b,3),/budget/);
  time+=86400000;
  assert.equal((await jobs.start(b,3)).task.cost,50);
});

test('withdrawn scope during checkout prevents the pack leaving the broker',async t=>{
  const db=openBroker(':memory:');
  t.after(()=>db.close());
  const token=db.pair('dev',db.invite('dev'));
  let paused=false;
  const jobs=coordinator(db,{
    policies:[{repo:42,key:'demo',workers:['dev'],level:'start',parallel:1,daily:2,minutes:1}],
    proof:async()=>{
      if(paused)throw Error('paused');
      return {repo:'demo',signal:{repositoryId:42,kind:'issue-ready-signal',issue:7}};
    },
    session:async()=>({base:async()=>'a'.repeat(40),target:'main',issue:async()=>({epoch:'1'})}),
    git:{read:async()=>{paused=true;return {pack:'private'};}},
  });
  const {task}=await jobs.start(token,1);
  await assert.rejects(jobs.checkout(token,task.task),/paused/);
});

test('deleted policies cannot starve newer PRs; one read token per repository per sweep',async t=>{
  const db=openBroker(':memory:');
  t.after(()=>db.close());
  for(let i=1;i<=12;i++)
    db.stmt(`INSERT INTO tasks(task,repo,issue,epoch,worker,signal,kind,branch,base,target,state,expires,created,updated,pr)
      VALUES(?,?,?,'epoch','worker',?,'issue','feature','base','main','submitted',1,1,?,?)`)
      .run('t'+i,i<=10?10:42,i,i,i,i);
  let mints=0;
  const jobs=coordinator(db,{policies:[{repo:42}],session:async()=>{
    mints++;
    return {pull:async()=>({merged:true})};
  }});
  await jobs.reconcile();
  assert.equal(mints,1);
  assert.equal(db.board().tasks.filter(x=>x.state==='merged').length,2);
});

test('Broker journal detail keeps fixed messages and drops anything else',async()=>{
  const {safeDetail}=await import('../broker/server.js');
  assert.equal(safeDetail(Error('GitHub HTTP 422')),'GitHub HTTP 422');
  assert.equal(safeDetail(Error('Git push failed')),'Git push failed');
  assert.equal(safeDetail(Error('Git fetch timed out')),'Git fetch timed out');
  assert.equal(safeDetail(Error('Authorization: Bearer ghs_secret')),'Error');
  assert.equal(safeDetail(new TypeError('fetch failed https://x-access-token:abc@github.com')),'TypeError');
  assert.equal(safeDetail(Object.assign(Error('aborted'),{name:'TimeoutError'})),'timeout');
});

test('Git failures name only the subcommand',async t=>{
  const {run}=await import('../broker/git.js');
  const {mkdtempSync,rmSync}=await import('node:fs');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const dir=mkdtempSync(join(tmpdir(),'gitbroker-err-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  await assert.rejects(run(dir,['cat-file','-t','f'.repeat(40)]),/^Error: Git cat-file failed$/);
});
