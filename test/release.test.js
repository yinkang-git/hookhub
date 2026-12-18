import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { cpSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activate, currentRevision, validateRelease } from '../deploy/release-core.mjs';

const A='a'.repeat(40), B='b'.repeat(40), C='c'.repeat(40);
function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'hookhub-release-'));
  mkdirSync(join(root,'releases'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  return root;
}
function install(root,revision,stateFormat='1') {
  const dir=join(root,'releases',revision);
  mkdirSync(dir);
  writeFileSync(join(dir,'.hookhub-release.json'), JSON.stringify({ revision,stateFormat }));
  return dir;
}

test('release layout rejects abbreviated SHA, unmanaged pointer and incompatible state format', t=>{
  const root=fixture(t);
  assert.throws(()=>validateRelease(root,'main'),/exact 40/);
  install(root,A,'2');
  assert.throws(()=>validateRelease(root,A),/Invalid HookHub release manifest/);
  symlinkSync('/elsewhere',join(root,'current'));
  assert.throws(()=>currentRevision(root),/outside/);
});

test('a failed first activation stops HookHub and does not leave a current pointer', async t=>{
  const root=fixture(t); install(root,A);
  let stopped=false;
  await assert.rejects(activate({ root,target:A,restart(){},waitHealthy(){throw Error('startup failed');},
    stop(){stopped=true;} }),/Initial activation failed/);
  assert.equal(currentRevision(root),null);
  assert.equal(stopped,true);
});

test('wrong startup SHA fails activation and verifies the restored SHA, not merely HTTP 200', async t=>{
  const root=fixture(t); install(root,A); install(root,B);
  let running=A;
  const requests=[];
  const action={
    root,
    restart(){},
    waitHealthy(wanted){requests.push(wanted); if (wanted!==running) throw Error('wrong revision');},
    stop(){throw Error('unexpected stop');},
  };
  await activate({...action,target:A});
  await assert.rejects(activate({...action,target:B}),/previous revision was restored and verified/);
  assert.deepEqual(requests,[A,B,A]);
  assert.equal(currentRevision(root),A);
  running=B;
  await activate({...action,target:B});
  assert.equal(currentRevision(root),B);
});

test('real processes upgrade, recover from a bad start, and roll back without losing a queued Issue', {timeout:15000}, async t=>{
  const root=fixture(t);
  for (const sha of [A,B,C]) {
    const target=install(root,sha);
    for (const name of ['src','vendor']) cpSync(new URL('../'+name,import.meta.url),join(target,name),{recursive:true});
  }
  writeFileSync(join(root,'package.json'),'{"type":"module"}');
  const lock = createServer().listen(0,'127.0.0.1'); await once(lock,'listening');
  const port=lock.address().port; await new Promise(resolve=>lock.close(resolve));
  const origin='http://127.0.0.1:'+port;
  const state=join(root,'hookhub.sqlite'), config=join(root,'hookhub.json');
  const secret=randomBytes(32).toString('hex'), token=randomBytes(32).toString('hex');
  writeFileSync(config,JSON.stringify({repositories:[{id:321,key:'sandbox',secret,
    readyLabel:'可开发',maintainers:[42]}],workers:[{id:'local',repo:'sandbox',
      tokenHash:createHash('sha256').update(token).digest('hex')}] }),{mode:0o600});
  let child;
  async function stop() {
    if (child && child.exitCode===null && child.signalCode===null) {
      const exit=once(child,'exit'); child.kill('SIGTERM'); await exit;
    }
  }
  t.after(stop);
  const ops = {
    root,stop,
    async restart() {
      await stop();
      const target=currentRevision(root);
      child=spawn(process.execPath,['src/main.js'],{cwd:join(root,'current'),stdio:['ignore','pipe','pipe'],
        env:{PATH:process.env.PATH,HOOKHUB_CONFIG:config,HOOKHUB_STATE:state,HOOKHUB_PORT:String(port),
          ...(target===C?{HOOKHUB_WEBHOOK_BIND:'0.0.0.0'}:{})}});
      await Promise.race([once(child.stdout,'data'),once(child,'exit')]);
    },
    async waitHealthy(sha) {
      const r=await fetch(origin+'/healthz',{signal:AbortSignal.timeout(2000)});
      assert.deepEqual(await r.json(),{ok:true,revision:sha});
    },
  };
  await activate({...ops,target:A});
  const body=JSON.stringify({ action:'labeled',repository:{id:321},sender:{id:42},label:{name:'可开发'},issue:{number:15,state:'open'} });
  const post=()=>fetch(origin+'/webhooks/sandbox',{method:'POST',body,headers:{
    'x-github-event':'issues','x-github-delivery':'delivery-x',
    'x-hub-signature-256':'sha256='+createHmac('sha256',secret).update(body).digest('hex'),
  }});
  assert.equal((await (await post()).json()).status,'queued');
  const inode=lstatSync(state).ino;
  await activate({...ops,target:B});
  await assert.rejects(activate({...ops,target:C}),/previous revision was restored and verified/);
  assert.equal(currentRevision(root),B);
  await ops.waitHealthy(B);
  await activate({...ops,target:A}); // Manual rollback to an installed revision.
  assert.equal(lstatSync(state).ino,inode);
  assert.equal((await (await post()).json()).status,'duplicate');
  const headers={authorization:'Bearer '+token};
  const claim=await fetch(origin+'/v1/workers/local/claim',{method:'POST',headers});
  assert.equal(claim.status,200);
  const job=await claim.json();
  assert.equal(job.signal.issue,15);
  const receipt=await fetch(origin+'/v1/workers/local/ack',{method:'POST',headers,
    body:JSON.stringify({id:job.id,lease:job.lease,outcome:'done'})});
  assert.equal(receipt.status,200);
  assert.equal((await fetch(origin+'/v1/workers/local/claim',{method:'POST',headers})).status,204);
  await stop();
});
