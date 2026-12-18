import {test} from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {makePack,run,unpack,validate} from '../broker/git.js';
import {processEvent} from '../agent/hgc.mjs';

test('runner transfers Git objects only; retries submission without restarting the agent',async t=>{
  const root=mkdtempSync(join(tmpdir(),'hgc-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  await run(root,['init','--template=','.']);
  await run(root,['-c','user.name=Test','-c','user.email=test@example.org','commit','--allow-empty','-m','base']);
  const base=(await run(root,['rev-parse','HEAD'])).toString().trim();
  const task={task:randomUUID(),state:'working',base,issue:7,expires:Date.now()+30000};
  task.branch='agent/issue-7-'+task.task;
  const path=join(root,'profile.json');
  const agent=[process.execPath,'-e',`
    const {execFileSync}=require('node:child_process');
    const fs=require('node:fs');
    const input=fs.readFileSync(0,'utf8');
    if(!input.includes('example/demo')||input.includes('never-include'))process.exit(9);
    fs.writeFileSync('answer','42');
    fs.writeFileSync('agent-only','never include this in the test workspace');
    execFileSync('git',['add','answer']);
    execFileSync('git',['commit','-m','test']);
  `];
  const profile={agent,test:[process.execPath,'-e',"if(require('fs').existsSync('agent-only')||require('fs').readFileSync('answer','utf8')!=='42')process.exit(1)"]};
  const configure=()=>writeFileSync(path,JSON.stringify({repositories:{'example/demo':profile}}));
  configure();
  const config={launcher:process.execPath,args:[fileURLToPath(new URL('../agent/runner.mjs',import.meta.url)),path]};
  let reads=0,submitted=0,marked=0,blocked=0;
  const api=async(method,data)=>{
    if(method==='start')return {task,issue:{title:'test'},slug:'example/demo',secret:'never-include'};
    if(method==='checkout'){reads++;return makePack(root,base);}
    if(method==='block')blocked++;
    if(method==='submit'){
      if(!submitted++)throw Error('transient');
      await unpack(root,data.bundle);
      await validate(root,base,data.bundle.head);
      return {state:'submitted'};
    }
  };
  const processOne=()=>processEvent({api,root,config,event:{id:7},inbox:{mark(){marked++;}}});
  await assert.rejects(processOne(),/transient/);
  await processOne();
  assert.deepEqual([reads,submitted,marked],[1,2,1]);
  task.task=randomUUID();
  profile.test=[process.execPath,'-e','process.exit(1)'];
  configure();
  await assert.rejects(processOne(),/inactive/);
  assert.deepEqual([blocked,submitted,marked],[1,2,1]);
});

test('publishing without a saved pack cannot restart paid work; lost final receipt removes artifacts',async t=>{
  const root=mkdtempSync(join(tmpdir(),'hgc-retry-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const task={task:randomUUID(),state:'publishing',expires:Date.now()+60000};
  const calls=[];
  let marked=false;
  const attempt=()=>processEvent({root,event:{id:1},inbox:{mark(){marked=true;}},
    api:async method=>{calls.push(method);return {task};}});
  await assert.rejects(attempt(),/missing-tested-pack/);
  assert.deepEqual(calls,['start']);
  assert.equal(marked,false);
  task.state='submitted';
  writeFileSync(join(root,task.task+'.json'),'private-pack');
  writeFileSync(join(root,task.task+'.phase'),'tested');
  await attempt();
  assert.equal(marked,true);
  const {readdirSync}=await import('node:fs');
  assert.deepEqual(readdirSync(root),[]);
});

test('client binds the right proof to each request and never forwards the Worker token',async()=>{
  const {client,workerProof}=await import('../agent/hgc.mjs');
  const id={origin:'https://broker.example.org',wss:'wss://example.org:8443/v1/ws/workers/dev',
    receiver:'a'.repeat(64),token:'b'.repeat(64)};
  const code='c'.repeat(64);
  const api=client(id,async(url,opts)=>{
    const pair=url.endsWith('/pair');
    assert(!JSON.stringify(opts).includes(id.receiver));
    assert.equal(opts.headers['x-hookhub-proof'],workerProof(id.receiver,'dev',pair?code:id.token));
    assert.equal(opts.headers.authorization,pair?undefined:'Bearer '+id.token);
    assert.equal(opts.redirect,'error');
    return Response.json({});
  });
  await api('pair',code);
  await api('start',{signal:1});
});
