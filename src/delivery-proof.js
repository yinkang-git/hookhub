import {createHmac,timingSafeEqual} from 'node:crypto';
import http from 'node:http';
import {wsRepositories} from './hub.js';

// Private Unix socket only. Never expose registry secrets, leases or raw bodies.
export function proofServer(store,registry){
  return http.createServer({maxHeaderSize:1024},(req,res)=>{
    const auth=/^\/identity\/([a-zA-Z0-9._-]{1,64})$/.exec(req.url);
    if(auth&&req.method==='GET'){
      const w=registry().workers.get(auth[1]);
      const challenge=req.headers['x-hookhub-challenge'];
      const tag=req.headers['x-hookhub-proof'];
      if(w&&!w.revoked&&wsRepositories(w).length&&/^[a-f0-9]{64}$/.test(challenge)&&/^[a-f0-9]{64}$/.test(tag)){
        const expected=createHmac('sha256',w.tokenHash).update('hgc-v1/'+w.id+'/'+challenge).digest();
        if(timingSafeEqual(expected,Buffer.from(tag,'hex'))){
          res.writeHead(200,{'cache-control':'no-store'});
          return res.end('true');
        }
      }
    }
    const m=/^\/proof\/([a-zA-Z0-9._-]{1,64})\/([1-9][0-9]{0,15})$/.exec(req.url);
    if(m&&req.method==='GET'){
      const {workers,repos}=registry();
      const w=workers.get(m[1]);
      let row;
      try{row=w&&!w.revoked&&store.delivered(w.id,Number(m[2]));}
      catch{res.writeHead(503);return res.end();}
      const repo=row&&repos.get(row.repo);
      if(repo&&!repo.paused&&wsRepositories(w).includes(row.repo)&&repo.id===row.signal.repositoryId){
        res.writeHead(200,{'content-type':'application/json','cache-control':'no-store'});
        return res.end(JSON.stringify(row));
      }
    }
    res.writeHead(404);res.end();
  });
}
