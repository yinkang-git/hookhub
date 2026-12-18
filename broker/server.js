import http from 'node:http';
import {check,Denied,id,name,digest} from './state.js';
import {coordinator} from './tasks.js';

export function validatePolicies(list){
  check(Array.isArray(list)&&list.length>0&&new Set(list.map(p=>p.repo)).size===list.length);
  for(const p of list){
    check(name(p.key)&&id(p.repo)&&typeof p.slug==='string'&&p.slug.split('/').length===2&&p.slug.split('/').every(name));
    check(Array.isArray(p.maintainers)&&p.maintainers.length&&p.maintainers.every(id)&&
      typeof p.label==='string'&&p.label.length&&Array.isArray(p.workers)&&p.workers.every(name));
    check((p.reserveCents===undefined&&p.dailyCents===undefined)||
      (id(p.reserveCents)&&id(p.dailyCents)&&p.reserveCents<=p.dailyCents));
    check(['notify','start','revise'].includes(p.level)&&id(p.parallel)&&p.parallel<=8&&
      id(p.minutes)&&p.minutes<=480&&id(p.daily)&&p.daily<=100);
  }
  return list;
}

export function proofClient(socketPath){
  const request=(path,headers)=>new Promise((resolve,reject)=>{
    const req=http.get({...(typeof socketPath==='string'?{socketPath}:socketPath),path,headers,signal:AbortSignal.timeout(3000)},res=>{
      let body='';
      res.on('data',chunk=>{body+=chunk;});
      res.on('error',reject);
      res.on('end',()=>{
        try{check(res.statusCode===200,'no-confirmed-delivery');resolve(JSON.parse(body));}
        catch(e){reject(e);}
      });
    });
    req.on('error',reject);
  });
  const proof=(worker,signal)=>request('/proof/'+worker+'/'+signal,{});
  proof.authorize=async(worker,credential,tag)=>{
    check(name(worker)&&typeof credential==='string'&&/^[a-f0-9]{64}$/.test(credential)&&
      typeof tag==='string'&&/^[a-f0-9]{64}$/.test(tag));
    const ok=await request('/identity/'+worker,{'x-hookhub-proof':tag,'x-hookhub-challenge':digest(credential)})
      .catch(()=>false);
    check(ok===true,'worker-unverified');
  };
  return proof;
}

// Journal detail for unexpected failures. Only fixed, credential-free
// messages are printed; anything else is reduced to its error class.
export function safeDetail(error){
  const message=String(error?.message??'');
  return /^(GitHub HTTP [1-5][0-9]{2}|Git [a-z-]{2,20} (failed|timed out|output limit)|Git unavailable)$/.test(message)?
    message:error?.name==='TimeoutError'?'timeout':/^[A-Za-z]{1,40}$/.test(error?.name??'')?error.name:'error';
}

export function createBroker(db,options){
  validatePolicies(options.policies);
  const jobs=coordinator(db,options);
  const pending=new Set();
  const server=http.createServer({requestTimeout:30000,headersTimeout:8000,maxHeaderSize:4096},async(req,res)=>{
    const send=(status,data)=>{
      res.writeHead(status,{'content-type':'application/json','cache-control':'no-store',connection:'close'});
      res.end(JSON.stringify(data));
    };
    let worker,method;
    try{
      method=/^\/v1\/broker\/(pair|start|checkout|block|submit|report)$/.exec(req.url)?.[1];
      check(method&&req.method==='POST'&&!req.headers.origin&&req.headers['content-type']==='application/json');
      const token=/^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization)?.[1];
      if(method!=='pair'){
        const device=db.authenticate(token);
        check(!pending.has(device)&&pending.size<8,'busy');
        pending.add(device);
        worker=device;
        await options.proof.authorize(device,token,req.headers['x-hookhub-proof']);
      }
      const chunks=[];
      let size=0;
      for await(const chunk of req){
        size+=chunk.length;
        check(size<=(method==='submit'?23*1024*1024:2048),'size-limit');
        chunks.push(chunk);
      }
      let data;
      try{data=JSON.parse(Buffer.concat(chunks).toString());}
      catch{throw new Denied('invalid-json');}
      check(data&&typeof data==='object'&&!Array.isArray(data),'invalid-request');
      if(!['pair','start'].includes(method))
        check(typeof data.task==='string'&&/^[a-f0-9-]{36}$/.test(data.task),'invalid-task');
      if(method==='pair'){
        check(options.policies.some(p=>p.workers.includes(data.worker)));
        await options.proof.authorize(data.worker,data.code,req.headers['x-hookhub-proof']);
        return send(200,{token:db.pair(data.worker,data.code)});
      }
      const result=method==='start'?await jobs.start(token,data.signal):
        method==='report'?await jobs.report(token,data.task,data.stage):
        method==='checkout'?await jobs.checkout(token,data.task):
        method==='submit'?await jobs.submit(token,data.task,data.bundle):
        jobs.block(token,data.task);
      send(200,result);
    }catch(e){
      const reason=e instanceof Denied?e.message:'unavailable';
      if(!(e instanceof Denied))console.error('Broker %s failed: %s',method??'request',safeDetail(e));
      if(worker&&!['no-confirmed-delivery','notify-only','review-unconfirmed','budget'].includes(reason)){
        try{db.log(worker,null,'request:'+reason);}
        catch{console.error('Broker audit unavailable');}
      }
      send(e instanceof Denied?403:503,{error:reason});
    }finally{if(worker)pending.delete(worker);}
  });
  server.maxConnections=32;
  return {server,jobs};
}
