import http from 'node:http';
import {wsRepositories} from './hub.js';

// Private Unix socket only. Never expose registry secrets, leases or raw bodies.
export function proofServer(store,registry){
  return http.createServer({maxHeaderSize:1024},(req,res)=>{
    const m=/^\/proof\/([a-zA-Z0-9._-]{1,64})\/([1-9][0-9]{0,15})$/.exec(req.url);
    if(m&&req.method==='GET'){
      const {workers,repos}=registry();
      const w=workers.get(m[1]);
      const row=w&&!w.revoked&&store.delivered(w.id,Number(m[2]));
      const repo=row&&repos.get(row.repo);
      if(repo&&!repo.paused&&wsRepositories(w).includes(row.repo)&&repo.id===row.signal.repositoryId){
        res.writeHead(200,{'content-type':'application/json','cache-control':'no-store'});
        return res.end(JSON.stringify(row));
      }
    }
    res.writeHead(404);res.end();
  });
}
