import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash, createHmac } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec=promisify(execFile);
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'hookhub-ctl-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const config=join(dir,'hub.json'), state=join(dir,'hub.sqlite'), runtime=join(dir,'run');
  const env={...process.env,HOOKHUB_CONFIG:config,HOOKHUB_STATE:state,HOOKHUB_CTL_RUNTIME:runtime};
  const call=(...args)=>exec(process.execPath,['src/ctl.js',...args],{env,timeout:6000});
  async function run(...args) {
    try { return {exit:0,data:JSON.parse((await call(...args)).stdout)}; }
    catch (error) { if (error.code!==2) throw error; return {exit:2,data:JSON.parse(error.stdout)}; }
  }
  return {dir,config,state,runtime,env,call,run};
}

test('CLI creates private config, emits credentials once, and rejects duplicate and unsafe input',async t=>{
  const f=fixture(t);
  const {exit,data:repo}=await f.run('repo','add','demo','42','123','https://hooks.example.test');
  assert.equal(exit,2); // saved, service not running yet
  assert.equal(repo.url,'https://hooks.example.test/webhooks/demo');
  assert.deepEqual(repo.events,['issues','pull_request_review']);
  assert.equal(statSync(f.config).mode&0o777,0o600);
  assert.match(repo.secret,/^[a-f0-9]{64}$/);
  const {data:worker}=await f.run('worker','add','pi','demo');
  const initial=readFileSync(f.config,'utf8');
  const saved=JSON.parse(initial);
  assert.equal(saved.repositories[0].secret,repo.secret);
  assert.equal(saved.workers[0].tokenHash,createHash('sha256').update(worker.token).digest('hex'));
  assert.ok(!initial.includes(worker.token));
  await assert.rejects(f.call('repo','add','demo','42','123','https://hooks.example.test'), /Invalid repository registration/);
  await assert.rejects(f.call('worker','add','pi','demo'), /Worker ID pi already exists; use worker rotate/);
  await assert.rejects(f.call('worker','add','stranger','missing'), /Register this repository first/);
  await assert.rejects(f.call('worker','add','开发机','demo'), /Worker ID must be 1-64 ASCII/);
  await assert.rejects(f.call('repo','add','other','43','123','http://example.test'), /HTTPS origin/);
  const lock=f.config+'.lock';mkdirSync(lock);
  await assert.rejects(f.call('worker','add','next','demo'), /Registry is locked/);
  rmSync(lock,{recursive:true});
  assert.equal(readFileSync(f.config,'utf8'),initial);
  await f.run('worker','add','old','demo');
  await f.run('worker','revoke','old');
  await assert.rejects(f.call('worker','add','old','demo'), /Worker ID old was revoked and cannot be reused/);
  const dangling=join(f.dir,'dangling-config');symlinkSync(join(f.dir,'missing-private-file'),dangling);
  await assert.rejects(exec(process.execPath,['src/ctl.js','repo','add','z','43','123','https://hooks.example.test'],
    {env:{...f.env,HOOKHUB_CONFIG:dangling}}), /ELOOP/);
  await assert.rejects(f.call('queue','demo'), /ENOENT/);
});

test('a running release reloads repositories and workers in place and queue queries do not change receipts', {timeout:24000},async t=>{
  const f=fixture(t);
  const {data:original}=await f.run('repo','add','demo','42','123','https://hooks.example.test');
  mkdirSync(f.runtime,{mode:0o700});
  const creds=join(f.dir,'creds');mkdirSync(creds,{mode:0o700});
  writeFileSync(join(creds,'hub.json'),readFileSync(f.config),{mode:0o440});
  const reserved=createServer().listen(0,'127.0.0.1');await once(reserved,'listening');
  const port=reserved.address().port;await new Promise(resolve=>reserved.close(resolve));
  const base='http://127.0.0.1:'+port;
  const main=spawn('/bin/sh',['deploy/start-hookhub.sh'],{env:{...f.env,HOOKHUB_NODE:process.execPath,HOOKHUB_PORT:String(port),
    CREDENTIALS_DIRECTORY:creds,RUNTIME_DIRECTORY:f.runtime},stdio:['ignore','pipe','pipe']});
  t.after(async()=>{ if (main.exitCode===null && main.signalCode===null) {
    const ended=once(main,'exit');main.kill('SIGTERM');await ended;
  }});
  let log='';
  main.stderr.on('data',part=>{log+=part;});
  const start=await Promise.race([once(main.stdout,'data').then(([x])=>String(x)),once(main,'exit').then(()=>log)]);
  assert.match(start,/listening on loopback/);
  const send=async (repo,repoId,secret,delivery,type='issues')=>{
    const payload=type==='issues' ?
      {repository:{id:repoId},action:'labeled',sender:{id:123},label:{name:'可开发'},issue:{number:8,state:'open',body:delivery}} :
      {repository:{id:repoId},action:'submitted',pull_request:{number:9,state:'open'},
        review:{id:24,state:'commented',commit_id:'a'.repeat(40)}};
    const body=JSON.stringify(payload);
    return await fetch(base+'/webhooks/'+repo,{method:'POST',body,headers:{'x-github-event':type,
      'x-github-delivery':delivery,'x-hub-signature-256':'sha256='+createHmac('sha256',secret).update(body).digest('hex')}});
  };
  assert.equal((await (await send('demo',42,original.secret,'before')).json()).status,'queued');
  const pid=main.pid;
  const added=await f.run('repo','add','other','43','123','https://hooks.example.test');
  assert.equal(added.data.activation,'active');
  const {data:worker}=await f.run('worker','add','pi','demo');
  assert.equal(worker.activation,'active');
  assert.equal((await (await send('other',43,added.data.secret,'review','pull_request_review')).json()).status,'queued');
  assert.equal((await f.run('queue','other','pr:9')).data[0].review,24);
  const headers={authorization:'Bearer '+worker.token};
  const lease=await (await fetch(base+'/v1/workers/pi/claim',{method:'POST',headers})).json();
  const active=(await f.run('queue','demo','issue:8')).data;
  assert.equal(active[0].state,'leased');
  assert.equal(active[0].attempts,1);
  assert.doesNotMatch(JSON.stringify(active),new RegExp(lease.lease+'|'+worker.token+'|'+original.secret));
  const ack=await fetch(base+'/v1/workers/pi/ack',{method:'POST',headers,
    body:JSON.stringify({id:lease.id,lease:lease.lease,outcome:'done'})});
  assert.equal(ack.status,200);
  assert.equal((await f.run('queue','demo','delivery:before')).data[0].state,'done');
  assert.deepEqual((await f.run('queue','other','delivery:before')).data,[]);
  writeFileSync(join(f.runtime,'hub.json'),'{"repositories":[],"workers":[]}');
  await sleep(650);
  assert.equal((await (await send('other',43,added.data.secret,'after')).json()).status,'queued');
  assert.equal((await f.run('reload')).data.activation,'active');
  assert.equal(main.pid,pid);
  assert.equal(main.exitCode,null);
  assert.equal((await f.run('repo','pause','demo')).data.activation,'active');
  assert.equal((await (await send('demo',42,original.secret,'paused')).json()).status,'queued');
  assert.equal((await fetch(base+'/v1/workers/pi/claim',{method:'POST',headers})).status,204);
  const {data:changed}=await f.run('worker','rotate','pi');
  assert.equal(changed.activation,'active');
  assert.equal((await fetch(base+'/v1/workers/pi/claim',{method:'POST',headers})).status,401);
  const newAuth={authorization:'Bearer '+changed.token};
  assert.equal((await f.run('repo','resume','demo')).data.activation,'active');
  assert.equal((await fetch(base+'/v1/workers/pi/claim',{method:'POST',headers:newAuth})).status,200);
  const formerHash=JSON.parse(readFileSync(f.config,'utf8')).workers[0].tokenHash;
  assert.equal((await f.run('worker','revoke','pi')).data.activation,'active');
  assert.equal((await fetch(base+'/v1/workers/pi/claim',{method:'POST',headers:newAuth})).status,401);
  assert.notEqual(JSON.parse(readFileSync(f.config,'utf8')).workers[0].tokenHash,formerHash);
  assert.equal((await f.run('auth','status')).data.workers[0].revoked,true);
  const rotating=JSON.parse(readFileSync(f.config,'utf8'));
  const other=rotating.repositories.find(r=>r.key==='other');
  const next='f'.repeat(64), rotation='e'.repeat(32);
  other.rotation={nextSecret:next,hookId:53,id:rotation};
  writeFileSync(f.config,JSON.stringify(rotating));
  assert.equal((await f.run('reload')).data.activation,'active');
  async function ping(key,hookId) {
    const body=JSON.stringify({hook_id:hookId,repository:{id:43}});
    return fetch(base+'/webhooks/other',{method:'POST',body,headers:{
      'x-github-event':'ping','x-github-delivery':'rotation-check',
      'x-hub-signature-256':'sha256='+createHmac('sha256',key).update(body).digest('hex'),
    }});
  }
  assert.equal((await ping(added.data.secret,53)).status,202);
  assert.equal((await ping(next,99)).status,202);
  assert.throws(()=>statSync(join(f.runtime,'rotation-'+rotation)),{code:'ENOENT'});
  assert.equal((await ping(next,53)).status,202);
  assert.equal(readFileSync(join(f.runtime,'rotation-'+rotation),'utf8').trim(),rotation);
  other.secret=next;delete other.rotation;
  writeFileSync(f.config,JSON.stringify(rotating));
  assert.equal((await f.run('reload')).data.activation,'active');
  assert.equal((await ping(added.data.secret,53)).status,401);
  assert.equal((await ping(next,53)).status,202);
  assert.equal((await (await fetch(base+'/healthz')).json()).ok,true);
});
