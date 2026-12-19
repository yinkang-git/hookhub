#!/usr/bin/env node
import {createHash,createHmac} from 'node:crypto';
import {isAbsolute,join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {mkdirSync,rmSync,readFileSync,writeFileSync,existsSync,renameSync} from 'node:fs';
import {spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {endpoints,privatePath,vault} from './vault.mjs';
import {runSession,inboxAt,tokenFromTty} from './receive.mjs';
import {run,unpack,makePack} from '../broker/git.js';

// Proof of possession without forwarding the Worker token to the Broker.
export function workerProof(receiver,worker,credential){
  const hash=s=>createHash('sha256').update(s).digest('hex');
  return createHmac('sha256',hash(receiver)).update('hgc-v1/'+worker+'/'+hash(credential)).digest('hex');
}

// Stable refusal codes the Broker returns. They carry no secrets, so pass them
// through for diagnosis; anything else is reported as broker-unavailable.
export const brokerCodes=new Set(['already-assigned','ambiguous-pr','budget','busy','denied','different-retry',
  'empty','event-limit','file-limit','forbidden-path','history-limit','inactive','invalid-json','invalid-request',
  'invalid-task','no-confirmed-delivery','nonlinear','not-authorized','not-ready','notify-only','out-of-order',
  'policy-changed','pr-mismatch','remote-changed','review-unconfirmed','size-limit','target-changed','unavailable',
  'unknown-pr','worker-unverified','wrong-base']);
// Local codes raised by this client.
const localCodes=new Set(['broker-unavailable','invalid-task','wrong-base','not-submitted','inactive',
  'missing-tested-pack','build-blocked','blocked','stale','cancelled']);
export function failureCode(error){
  const message=error?.message;
  return brokerCodes.has(message)||localCodes.has(message)?message:'check-task';
}
// Seconds-scale retry only while a fresh delivery is being confirmed; other
// refusals back off exponentially so stale inbox items stop polling GitHub.
// Broker or ingress outages usually clear on their own, so they cap at 5 minutes.
const transientCodes=new Set(['broker-unavailable','unavailable']);
export function retryDelay(code,failures){
  const n=Math.max(1,failures);
  if(code==='no-confirmed-delivery')return Math.min(60_000,5000*2**(n-1));
  // A review revision waits for the maintainer's single-use approval, which is
  // valid for 15 minutes (B2). The Broker answers this before it calls GitHub and
  // does not audit it, so polling is cheap; the 5-minute cap gives several attempts
  // inside one approval window instead of an hour-long gap. It is only a cap on the
  // backoff: events are processed serially, so a long task can still delay a retry.
  if(code==='review-unconfirmed')return Math.min(300_000,15_000*2**(n-1));
  return Math.min(transientCodes.has(code)?300_000:3_600_000,60_000*2**(n-1));
}
// The failure count restarts whenever an event fails with a different code.
export function nextCooldown(previous,code,now=Date.now()){
  const failures=previous?.code===code?previous.failures+1:1;
  return {until:now+retryDelay(code,failures),failures,code};
}

export function client(identity,fetcher=fetch){
  const {origin,worker}=endpoints(identity.origin,identity.wss);
  return async(method,data)=>{
    if(!['pair','start','checkout','submit','block','report'].includes(method))throw Error('Unknown operation');
    const request={
      method:'POST',redirect:'error',signal:AbortSignal.timeout(300000),
      headers:{'content-type':'application/json',
        'x-hookhub-proof':workerProof(identity.receiver,worker,method==='pair'?data:identity.token),
        ...(method==='pair'?{}:{authorization:'Bearer '+identity.token})},
      body:JSON.stringify(method==='pair'?{worker,code:data}:data),
    };
    // Connection refused, DNS failure and timeouts mean the Broker is unreachable.
    let res;
    try{res=await fetcher(origin+'/v1/broker/'+method,request);}catch{throw Error('broker-unavailable');}
    let result;
    try{result=await res.json();}catch{throw Error('broker-unavailable');}
    if(!res.ok)throw Error(brokerCodes.has(result?.error)?result.error:'broker-unavailable');
    return result;
  };
}

export async function checkout(api,task,dir){
  const bundle=await api('checkout',{task:task.task});
  if(bundle.head!==task.base)throw Error('Wrong checkout');
  mkdirSync(dir,{mode:0o700});
  await run(dir,['init','--template=','.']);
  await unpack(dir,bundle);
  await run(dir,['checkout','-b',task.branch,task.base]);
}
export async function submit(api,task,dir){
  const head=(await run(dir,['rev-parse','HEAD'])).toString().trim();
  if(head===task.base || (await run(dir,['status','--porcelain'])).length)throw Error('Commit required');
  return api('submit',{task:task.task,bundle:await makePack(dir,head,task.base)});
}

// A trusted launcher must isolate the model and build subprocesses from this account.
export function launch(config,job,bundle){
  if(!isAbsolute(config.launcher)||!Array.isArray(config.args)||!config.args.every(x=>typeof x==='string'))
    throw Error('Invalid launcher');
  const remaining=job.task.expires-Date.now();
  if(remaining<=0)throw Error('Expired');
  return new Promise((resolve,reject)=>{
    const child=spawn(config.launcher,config.args,{
      env:{PATH:process.env.PATH,SystemRoot:process.env.SystemRoot},windowsHide:true,
      timeout:Math.min(remaining,8*3600000),killSignal:'SIGKILL',stdio:['pipe','pipe','ignore']});
    child.on('error',reject);
    const parts=[];
    let total=0;
    child.stdout.on('data',chunk=>{
      total+=chunk.length;
      if(total>23*1024*1024)child.kill('SIGKILL');else parts.push(chunk);
    });
    child.on('close',code=>{
      if(code!==0||total>23*1024*1024)return reject(Error('Launcher failed'));
      try{
        const {head,pack}=JSON.parse(Buffer.concat(parts));
        if(!/^[a-f0-9]{40}$/.test(head)||typeof pack!=='string')throw Error('Invalid result');
        resolve({head,pack});
      }catch{reject(Error('Invalid result'));}
    });
    child.stdin.on('error',()=>{});
    child.stdin.end(JSON.stringify({bundle,repository:job.slug,issue:job.task.issue,branch:job.task.branch,
      title:job.issue.title,body:job.issue.body,feedback:job.feedback,budgetCents:job.task.cost,deadline:job.task.expires})+'\n');
  });
}

export async function processEvent({api,inbox,root,event,config,execute=launch}){
  const job=await api('start',{signal:event.id});
  const t=job.task;
  if(!/^[a-f0-9-]{36}$/.test(t.task))throw Error('invalid-task');
  const work=join(root,t.task), marker=work+'.phase';
  const finish=result=>{
    rmSync(work+'.json',{force:true});
    inbox.mark(String(event.id));
    rmSync(marker,{force:true});
    return result;
  };
  if(['submitted','merged','closed'].includes(t.state))return finish(t);
  if(['blocked','stale','cancelled'].includes(t.state))throw Error(t.state);
  if(!['working','publishing'].includes(t.state)||t.expires<=Date.now())throw Error('inactive');
  const phase=()=>existsSync(marker)?readFileSync(marker,'utf8'):'new';
  const save=value=>{writeFileSync(marker+'.tmp',value,{mode:0o600});renameSync(marker+'.tmp',marker);};
  // Never restart paid work once the server has recorded a candidate head.
  if(t.state==='publishing'&&phase()!=='tested')throw Error('missing-tested-pack');
  if(phase()==='new'){
    await api('report',{task:t.task,stage:'coding'});
    const source=await api('checkout',{task:t.task});
    if(source.head!==t.base)throw Error('wrong-base');
    writeFileSync(marker,'running',{flag:'wx',mode:0o600});
    try{
      const pack=await execute(config,job,source);
      writeFileSync(work+'.json',JSON.stringify(pack),{flag:'wx',mode:0o600});
      save('tested');
    }catch{save('failed');}
  }
  if(phase()!=='tested'){
    await api('block',{task:t.task});
    throw Error('build-blocked');
  }
  if(t.state==='working')await api('report',{task:t.task,stage:'tested'});
  const result=await api('submit',{task:t.task,bundle:JSON.parse(readFileSync(work+'.json','utf8'))});
  if(result.state!=='submitted')throw Error('not-submitted');
  return finish(result);
}

async function daemon(identity,storage,config){
  const api=client(identity),inbox=inboxAt(identity.wss);
  const cooldown=new Map();
  let stopping=false,online=false;
  async function drain(){
    while(!stopping){
      if(!online){await delay(250);continue;}
      for(const event of inbox.list()){
        if(stopping||!online)break;
        if((cooldown.get(event.id)?.until??0)>Date.now())continue;
        try{
          const result=await processEvent({api,inbox,root:storage.dir,event,config});
          console.log(JSON.stringify({id:event.id,state:result.state,pr:result.pr}));
          cooldown.delete(event.id);
        }catch(e){
          const now=Date.now(),next=nextCooldown(cooldown.get(event.id),failureCode(e),now);
          cooldown.set(event.id,next);
          console.error(JSON.stringify({id:event.id,code:next.code,failures:next.failures,
            retryInSeconds:Math.round((next.until-now)/1000)}));
        }
      }
      await delay(2000);
    }
  }
  const draining=drain();
  draining.catch(()=>{console.error('Inbox unavailable');process.exit(1);});
  try{
    for(let failures=0;;){
      const result=await runSession({inbox,emit:event=>{
        if(event.type==='ready')online=true;
        if(event.type==='receipt')cooldown.delete(event.id);
        console.log(JSON.stringify(event));
      },open:()=>new WebSocket(identity.wss,
        {headers:{Authorization:'Bearer '+identity.receiver}})}).finally(()=>{online=false;});
      if(result.code===1008)throw Error('Access changed');
      failures=result.ready?0:failures+1;
      if(failures>=5)throw Error('Check WSS endpoint and worker token');
      await delay(Math.min(20000,1000*2**failures));
    }
  }finally{stopping=true;await draining;}
}

// Manual path: `task checkout|submit|block SIGNAL`, with no extra arguments.
export function taskCommand([cmd,action,signal,...extra]){
  if(cmd!=='task'||!['checkout','submit','block'].includes(action)||extra.length!==0||
    !/^[1-9][0-9]{0,15}$/.test(signal??'')||!Number.isSafeInteger(Number(signal)))return null;
  return {action,signal:Number(signal)};
}

async function main([cmd,a,b,...extra]){
  process.umask(0o077);
  if(Number(process.versions.node.split('.')[0])<24)throw Error('Node 24 required');
  const storage=vault();
  if(cmd==='pair'&&a&&b&&!extra.length){
    if(existsSync(join(storage.dir,'identity')))throw Error('Already paired');
    const info=endpoints(a,b);
    console.log('Broker '+info.origin+'  |  Worker '+info.wss);
    const receiver=await tokenFromTty();
    const code=await tokenFromTty('Pairing code');
    const {token}=await client({...info,receiver})('pair',code);
    storage.save({...info,receiver,token});
    console.log('Paired');return;
  }
  const identity=storage.read();
  if(cmd==='serve'&&a&&!b){
    privatePath(a,true);
    const config=JSON.parse(readFileSync(a,'utf8'));
    return daemon(identity,storage,config);
  }
  const manual=taskCommand([cmd,a,b,...extra]);
  if(manual){
    const api=client(identity);
    const {task}=await api('start',{signal:manual.signal});
    if(!/^[a-f0-9-]{36}$/.test(task.task))throw Error('Invalid task');
    const dir=join(storage.dir,task.task);
    if(a==='checkout'){await checkout(api,task,dir);console.log(dir);}
    else if(a==='submit')console.log((await submit(api,task,dir)).pr);
    else await api('block',{task:task.task});
    return;
  }
  throw Error('pair HTTPS_ORIGIN WSS_URL | serve PRIVATE_CONFIG | task checkout|submit|block SIGNAL');
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url)
  main(process.argv.slice(2)).catch(e=>{
    const code=failureCode(e);
    console.error('hgc failed'+(code==='check-task'?'':' ('+code+')')+'. Check pairing, task, permissions and endpoints.');
    process.exitCode=1;
  });
