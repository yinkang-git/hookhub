import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {proofServer} from '../src/delivery-proof.js';
import {openStore} from '../src/store.js';
import {workerProof} from '../agent/hgc.mjs';
import {openBroker,digest} from '../broker/state.js';
import {createBroker,proofClient} from '../broker/server.js';

test('real socket proof and broker HTTP: ownership, budgets, revocation, retries and review',async t=>{
  const root=mkdtempSync(join(tmpdir(),'hh-proof-'));
  let socket=join(root,'s');
  const db=openBroker(':memory:'),store=openStore(':memory:');
  const receiver='a'.repeat(64);
  const w={id:'dev',tokenHash:digest(receiver),repo:'demo'},r={id:42};
  const proof=proofServer(store,()=>({workers:new Map([['dev',w]]),repos:new Map([['demo',r]])}));
  try{proof.listen(socket);await once(proof,'listening');}
  catch(e){
    if(e.code!=='EPERM')throw e;
    t.diagnostic('Unix socket restricted; exercising proof transport over loopback');
    proof.listen(0,'127.0.0.1');await once(proof,'listening');
    socket={host:'127.0.0.1',port:proof.address().port};
  }
  const policy={repo:42,key:'demo',slug:'example/demo',workers:['dev','other'],label:'ready',
    maintainers:[7],level:'start',minutes:10,daily:4,parallel:1};
  let pushes=0,merged=false,mints=0;
  const head='a'.repeat(40);
  const {server,jobs}=createBroker(db,{policies:[policy],proof:proofClient(socket),
    session:async()=>({count:++mints,verifyTarget:async()=>{},target:'main',issue:async n=>({epoch:String(n)}),base:async()=>'b'.repeat(40),
      publish:async()=>12,review:async()=>'revise',pull:async()=>({merged})}),
    git:{read:async()=>({head}),push:async(p,task,token,bundle,guard)=>{await guard(head);pushes++;return head;}}});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>{server.close();proof.close();store.close();db.close();rmSync(root,{recursive:true,force:true});});
  let token;
  async function call(method,data,key=receiver){
    const res=await fetch('http://127.0.0.1:'+server.address().port+'/v1/broker/'+method,{
      method:'POST',headers:{'content-type':'application/json',
        'x-hookhub-proof':workerProof(key,'dev',method==='pair'?data.code:token),authorization:'Bearer '+token},body:JSON.stringify(data)});
    return res.json();
  }
  const invitation={worker:'dev',code:db.invite('dev')};
  assert.equal((await call('pair',invitation,'incorrect')).error,'worker-unverified');
  token=(await call('pair',invitation)).token;
  assert.ok(token);
  w.tokenHash=digest('b'.repeat(64));
  assert.equal((await call('start',{signal:1})).error,'worker-unverified');
  w.tokenHash=digest(receiver);
  const issue=n=>({repositoryId:42,issue:n,kind:'issue-ready-signal'});
  const claim=(n,s)=>{store.enqueue('demo','d'+n,'h'+n,s);return store.claim('demo','dev');};
  const ack=j=>store.ack('demo','dev',j.id,j.lease,'done');
  const j=claim(1,issue(7));
  assert.equal((await call('start',{signal:1})).error,'no-confirmed-delivery');
  ack(j);
  const reply=await call('start',{signal:1});const {task}=reply;
  assert.equal(task.state,'working');
  assert.equal((await call('start',{signal:1})).task.task,task.task);
  ack(claim(2,issue(8)));
  assert.equal((await call('start',{signal:2})).error,'budget');
  const data={task:task.task};
  for(const stage of ['coding','coding','testing'])
    assert.equal((await call('report',{...data,stage})).stage,stage);
  assert.equal((await call('report',{...data,stage:'coding'})).error,'out-of-order');
  assert.equal(db.board().audit.filter(a=>a.action==='progress:coding').length,1);
  assert.equal((await call('checkout',data)).head,head);
  r.paused=true;
  assert.equal((await call('submit',data)).error,'no-confirmed-delivery');
  r.paused=false;
  const before=mints;
  assert.equal((await call('submit',data)).pr,12);
  assert.equal((await call('submit',data)).pr,12);
  assert.equal(pushes,1);
  assert.equal(mints-before,1);
  ack(claim(3,{kind:'review-signal',repositoryId:42,pull:12,review:11,commit:head}));
  policy.level='revise';
  assert.equal((await call('start',{signal:3})).error,'review-unconfirmed');
  db.approve('dev',3);
  const revision=await call('start',{signal:3});
  assert.equal(revision.task.branch,task.branch);
  assert.equal(revision.feedback,'revise');
  db.revoke('dev');
  assert.equal((await call('checkout',{task:revision.task.task})).error,'denied');
  merged=true;
  await jobs.reconcile();
  assert.equal(db.board().tasks.find(x=>x.task===task.task).state,'merged');
});

test('manual task command accepts exactly the documented arguments',async()=>{
  const {taskCommand}=await import('../agent/hgc.mjs');
  for(const action of ['checkout','submit','block'])
    assert.deepEqual(taskCommand(['task',action,'123']),{action,signal:123});
  for(const args of [
    ['task','checkout','123','extra'],['task','checkout'],['task','checkout','0'],['task','checkout','-1'],
    ['task','checkout','1.5'],['task','checkout','99999999999999999'],['task','merge','123'],['serve','checkout','123'],
  ])assert.equal(taskCommand(args),null);
});
