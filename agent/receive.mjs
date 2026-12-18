#!/usr/bin/env node
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const idFormat=/^[1-9][0-9]{0,15}$/;
const endpointPath=/^\/v1\/ws\/workers\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const validId=n=>Number.isSafeInteger(n) && n>0;
export function validateEndpoint(value) {
  const endpoint=new URL(value);
  if(endpoint.protocol!=='wss:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
     !endpointPath.test(endpoint.pathname) || endpoint.href!==value)
    throw new Error('Expected a canonical wss:// endpoint without credentials, a query or a fragment.');
  return endpoint.href;
}
function privateDir(path) {
  try { mkdirSync(path,{mode:0o700}); }
  catch(error) { if(error.code!=='EEXIST') throw error; }
  const info=lstatSync(path);
  if(!info.isDirectory() || (process.getuid && (info.uid!==process.getuid() || (info.mode&0o077))))
    throw new Error('Inbox must be a private directory owned by this user, not a link.');
}
function syncDir(path) {
  if(process.platform==='win32') return; // fsync on a directory is not supported by this Node API on Windows.
  const fd=openSync(path,'r');try { fsyncSync(fd); } finally { closeSync(fd); }
}
function publish(dir,name,value) {
  const path=join(dir,name), tmp=join(dir,'.tmp-'+randomUUID());
  try {
    const fd=openSync(tmp,'wx',0o600);
    try { writeFileSync(fd,JSON.stringify(value)+'\n'); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp,path);
    syncDir(dir);
  } finally { rmSync(tmp,{force:true}); }
}
function privateRead(file) {
  const st=lstatSync(file);
  if(!st.isFile() || st.size>4096 || (process.getuid && (st.uid!==process.getuid() || (st.mode&0o077))))
    throw new Error('Unsafe inbox file.');
  return JSON.parse(readFileSync(file,'utf8'));
}
export function inboxAt(endpoint,home=homedir()) {
  const root=join(home,'.hookhub-inbox');
  privateDir(root);
  const dir=join(root,createHash('sha256').update(endpoint).digest('hex'));
  privateDir(dir);
  return {
    path:dir,
    keep(event) {
      const name=event.id+'.json';
      try {
        const prior=privateRead(join(dir,name));
        if(JSON.stringify(prior)!==JSON.stringify(event)) throw new Error('Conflicting event ID in local inbox.');
        syncDir(dir);
        return false;
      } catch(error) { if(error.code!=='ENOENT')throw error; }
      publish(dir,name,event);
      return true;
    },
    list() {
      const files=readdirSync(dir);
      const handled=new Set(files.filter(x=>/^handled-[1-9][0-9]{0,15}\.json$/.test(x)));
      return files.filter(x=>/^[1-9][0-9]{0,15}\.json$/.test(x) && !handled.has('handled-'+x))
        .sort((a,b)=>parseInt(a,10)-parseInt(b,10)).map(x=>privateRead(join(dir,x)));
    },
    mark(id) {
      if(!idFormat.test(id)) throw new Error('Expected a positive inbox event ID.');
      privateRead(join(dir,id+'.json'));
      publish(dir,'handled-'+id+'.json',{id:Number(id)});
    },
  };
}

export function normalized(m) {
  const s=m?.signal;
  if(m?.type!=='delivery' || !validId(m.id) || !validId(s?.repositoryId) ||
     typeof m.repo!=='string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(m.repo) ||
     typeof m.lease!=='string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(m.lease))
    throw new Error('Invalid delivery.');
  const base={id:m.id,repo:m.repo,repositoryId:s.repositoryId,kind:s.kind};
  if(s.kind==='issue-ready-signal' && validId(s.issue)) return {...base,issue:s.issue};
  if(s.kind==='review-signal' && validId(s.pull) && validId(s.review) &&
     typeof s.commit==='string' && /^[a-f0-9]{40}$/.test(s.commit) && s.requiresHumanConfirmation===true)
    return {...base,pull:s.pull,review:s.review,commit:s.commit,requiresHumanConfirmation:true};
  throw new Error('Invalid signal.');
}

export function runSession({open,inbox,emit=console.log,timeoutMs=10_000}) {
  return new Promise((resolve,reject)=>{
    const socket=open();
    let ready=false, pending=null, bad=false;
    const timer=setTimeout(()=>socket.close(4000),timeoutMs);
    const stop=(reason)=>{
      bad=true;clearTimeout(timer);
      socket.close(4001);
      reject(new Error(reason));
    };
    socket.addEventListener('message',({data})=>{
      if(bad)return;
      try {
        if(typeof data!=='string' || data.length>4096) throw new Error();
        const m=JSON.parse(data);
        if(!ready){
          if(m?.type!=='ready' || m.protocol!==1) throw new Error();
          clearTimeout(timer);ready=true;
          emit({type:'ready'});
        } else if(m?.type==='receipt'){
          if(!pending || m.id!==pending.id || typeof m.ok!=='boolean') throw new Error();
          const event=pending;pending=null;
          if(m.ok)emit({type:'receipt',id:event.id});
          else socket.close(4002);
        } else {
          const event=normalized(m);
          // Lease can expire after a lost ack. The disk copy already exists;
          // a re-delivery is safe and gets a new receipt for the new lease.
          if(pending && pending.id!==event.id) throw new Error();
          const fresh=inbox.keep(event);
          pending=event;
          if(fresh)emit({type:'saved',id:event.id,kind:event.kind,repo:event.repo});
          socket.send(JSON.stringify({type:'ack',id:event.id,lease:m.lease,outcome:'done'}));
        }
      } catch { stop('Receiver could not validate or save the delivery. It was not acknowledged.'); }
    });
    socket.addEventListener('close',({code})=>{
      clearTimeout(timer);
      if(!bad)resolve({ready,code});
    },{once:true});
  });
}

export function diagnosis(status, headers={}) {
  const fail=message=>({ok:false,message});
  if(status===401) return fail('鉴权失败，请核对执行器 ID、令牌、撤销状态和代理鉴权头。');
  if(status===403) return fail('请求被拒绝，请检查网关策略。');
  if(status===409) return fail('当前身份已关闭 WSS 订阅，请用 hh 菜单 5 → 8 设置。');
  if(status===503) return fail('连接已满或服务不可用，请稍后重试。');
  const count=Number(headers['x-hookhub-subscriptions']);
  const state=headers['x-hookhub-worker'];
  if(status!==204 || !Number.isInteger(count) || count<1 || count>32 ||
     !['connected','available'].includes(state))
    return fail('未确认诊断接口，请检查 Hub 版本及网关是否转发同路径 HEAD。');
  return {ok:true,subscriptions:count,connected:state==='connected',
    message:state==='connected'?'该身份已有连接，请勿重复启动。':'鉴权通过，请用 listen 确认实际 WSS 握手。'};
}

export function probeFailure(code) {
  if(/CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO_VERIFY/.test(code))
    return {ok:false,message:'TLS 校验失败，请检查证书域名、有效期和证书链。'};
  return {ok:false,message:'无法访问诊断接口，请检查 DNS、网络和入口超时。'};
}

export function probe(endpoint,token) {
  const url=new URL(validateEndpoint(endpoint));
  url.protocol='https:';
  return new Promise(resolve=>{
    // One request only. Never redirect the bearer credential or claim a lease.
    const req=request(url,{method:'HEAD',agent:false, rejectUnauthorized:true,
      signal:AbortSignal.timeout(8000),headers:{Authorization:'Bearer '+token}},res=>{
      res.resume();
      resolve(diagnosis(res.statusCode,res.headers));
    });
    req.on('error',error=>resolve(probeFailure(error.code)));
    req.end();
  });
}

export function tokenFromTty(label="Worker token") {
  const input=process.stdin;
  if(!input.isTTY || !process.stderr.isTTY || !input.setRawMode)
    throw new Error('Run listen or doctor in a real local terminal. Enter the token there, never in agent chat or command arguments.');
  return new Promise((resolve,reject)=>{
    let token='';
    const prior=Boolean(input.isRaw);
    function finish(error) {
      input.removeListener('data',chunk);
      input.setRawMode(prior);input.pause();
      process.stderr.write('\n');
      if(error)reject(new Error(error));else resolve(token);
    }
    function chunk(bytes) {
      for(const ch of bytes.toString('utf8')) {
        if(ch==='\u0003' || ch==='\u0004')return finish('Token input cancelled.');
        if(ch==='\r' || ch==='\n')
          return finish(/^[0-9a-f]{64}$/.test(token)?null:'Expected a 64-character token.');
        if(ch==='\u007f' || ch==='\b')token=token.slice(0,-1);
        else if(/^[a-f0-9]$/.test(ch) && token.length<64)token+=ch;
        else return finish('Invalid token input.');
      }
    }
    input.setRawMode(true);input.on('data',chunk);input.resume();
    process.stderr.write(label+" (hidden): ");
  });
}

async function main(args) {
  const [command,url,id,...extra]=args;
  if(!['listen','inbox','mark','doctor','status'].includes(command) || !url || extra.length ||
     ((command==='mark') !== (id!==undefined)))
    throw new Error('Usage: node receive.mjs listen|inbox <wss-url>  or  node receive.mjs mark <wss-url> <event-id>');
  const endpoint=validateEndpoint(url),inbox=inboxAt(endpoint);
  if(command==='inbox') { console.log(JSON.stringify(inbox.list()));return; }
  if(command==='mark') { inbox.mark(id);return; }
  if(command==='status' || command==='doctor') {
    const local={node:process.versions.node,pending:inbox.list().length};
    if(command==='status') { console.log(JSON.stringify(local));return; }
    const result=await probe(endpoint,await tokenFromTty());
    console.log(JSON.stringify({...local,...result}));
    if(!result.ok)process.exitCode=1;
    return;
  }
  const token=await tokenFromTty();
  const emit=m=>console.log(JSON.stringify(m));
  for(let failures=0;;) {
    const result=await runSession({open:()=>new WebSocket(endpoint,{headers:{Authorization:'Bearer '+token}}),inbox,emit});
    if(result.code===1008)throw new Error('Worker access changed. Ask the administrator to check subscriptions or rotate the token.');
    failures=result.ready?0:failures+1;
    if(failures>=5)throw new Error('WSS 未连接，目标端口 '+(new URL(endpoint).port||'443')+
      '。非默认公网端口请在入口中写明。请用 doctor 检查证书、路由和执行器授权。');
    await delay(Math.min(20_000,1000*(2**failures)) + Math.random()*300);
  }
}
if(process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  main(process.argv.slice(2)).catch(error=>{ console.error(error.message);process.exitCode=1; });
}
