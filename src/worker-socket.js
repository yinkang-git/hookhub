import http from 'node:http';
import { WebSocketServer, WebSocket } from '../vendor/ws/wrapper.mjs';
import { tokenMatches, wsRepositories } from './hub.js';

const path = /^\/v1\/ws\/workers\/([A-Za-z0-9][A-Za-z0-9._-]{0,63})$/;
const reject = (socket, status, label) =>
  socket.end(`HTTP/1.1 ${status} ${label}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);

export function createWorkerSocket({ registry, store, heartbeatMs=20_000, retryMs=2_000, maxClients=32, now=Date.now }) {
  const server = http.createServer({
    headersTimeout: 8_000, requestTimeout: 10_000, connectionsCheckingInterval: 2_000, maxHeaderSize: 4096,
  }, (req,res) => {
    const reply=(status,extra={})=>{
      res.writeHead(status,{connection:'close','cache-control':'no-store',...extra});
      res.end();
    };
    // Read-only diagnostics on the existing worker path. No upgrade or lease.
    const id=path.exec(req.url)?.[1];
    if(req.method!=='HEAD' || !id) return reply(404);
    if(req.headers.origin!==undefined) return reply(403);
    const w=registry().workers.get(id);
    if(!w || w.revoked || !tokenMatches(req.headers.authorization,w.tokenHash))
      return reply(401);
    const count=wsRepositories(w).length;
    if(!count) return reply(409);
    const connected=sessions.has(id);
    if(!connected && sessions.size>=maxClients) return reply(503);
    reply(204,{'X-HookHub-Subscriptions':String(count),
      'X-HookHub-Worker':connected?'connected':'available'});
  });
  server.maxConnections = maxClients * 2;
  const wss = new WebSocketServer({ noServer:true, perMessageDeflate:false, maxPayload:2048 });
  const sessions = new Map();
  let queued = false, stopped = false;

  function authority(s) {
    const { workers, repos } = registry();
    const w = workers.get(s.id);
    if (!w || w.revoked || w.tokenHash !== s.verifier) return null;
    const scope = wsRepositories(w);
    if (!scope.length || (s.job && !scope.includes(s.job.repo))) return null;
    return {scope,repos};
  }
  function deliver(s,empty) {
    if (s.ws.readyState !== WebSocket.OPEN) return;
    const policy = authority(s);
    if (!policy) return s.ws.close(1008, 'worker access changed');
    if (s.job && s.job.expiresAt > now()) return;
    s.job = null;
    const {scope,repos} = policy;
    for (let i=0; i<scope.length; i++) {
      const index=(s.next+i)%scope.length;
      const repo=scope[index];
      if (empty.has(repo) || !repos.has(repo) || repos.get(repo).paused) continue;
      const job=store.claim(repo,s.id);
      if (!job) { empty.add(repo); continue; }
      s.job={...job,repo};
      s.next=(index+1)%scope.length;
      send(s, { type:'delivery', ...s.job });
      return;
    }
  }
  function send(s,message) {
    s.ws.send(JSON.stringify(message), error => { if (error) s.ws.terminate(); });
  }
  function notify() {
    if (queued || stopped || !sessions.size) return;
    queued=true;
    setImmediate(() => {
      queued=false;
      if (stopped) return;
      // A miss is shared only within this synchronous sweep. Successful
      // claims must not hide other jobs in the same repository.
      const empty=new Set();
      for (const s of sessions.values()) {
        try { deliver(s,empty); } catch { s.ws.close(1011,'delivery unavailable'); }
      }
    });
  }
  server.on('upgrade',(req,socket,head) => {
    const id=path.exec(req.url)?.[1];
    if (!id || req.method!=='GET') return reject(socket,404,'Not Found');
    if (req.headers.origin !== undefined) return reject(socket,403,'Forbidden');
    const w=registry().workers.get(id);
    if (!w || w.revoked || !wsRepositories(w).length || !tokenMatches(req.headers.authorization,w.tokenHash))
      return reject(socket,401,'Unauthorized');
    if (sessions.size>=maxClients || sessions.has(id)) return reject(socket,503,'Unavailable');

    wss.handleUpgrade(req,socket,head,ws => {
      const s={id,ws,verifier:w.tokenHash,job:null,next:0,alive:true};
      sessions.set(id,s);
      ws.on('error',()=>ws.terminate());
      ws.on('close',()=>{ if(sessions.get(id)===s) sessions.delete(id); });
      ws.on('pong',()=>{ s.alive=true; });
      ws.on('message',(raw,binary) => {
        try {
          if (!authority(s)) return ws.close(1008,'worker access changed');
          let ack;
          try { if (!binary) ack=JSON.parse(raw.toString('utf8')); } catch { /* invalid frame */ }
          if (ack?.type!=='ack' || !Number.isSafeInteger(ack.id) || typeof ack.lease!=='string' ||
              !['done','retry'].includes(ack.outcome)) return ws.close(1008,'invalid receipt');
          const job=s.job;
          if (!job || ack.id!==job.id || ack.lease!==job.lease ||
              !store.ack(job.repo,id,ack.id,ack.lease,ack.outcome))
            return send(s,{type:'receipt',id:ack.id,ok:false});
          s.job=null;
          send(s,{type:'receipt',id:ack.id,ok:true});
          notify();
        } catch { ws.close(1011,'receipt unavailable'); }
      });
      send(s,{type:'ready',protocol:1});
      notify();
    });
  });
  const retry=setInterval(notify,retryMs).unref();
  const heartbeat=setInterval(()=>{
    for (const s of sessions.values()) {
      if (!s.alive) s.ws.terminate();
      else if(s.ws.readyState===WebSocket.OPEN) { s.alive=false; s.ws.ping(); }
    }
  },heartbeatMs).unref();
  return {
    server,notify,
    stop() {
      stopped=true;
      clearInterval(retry); clearInterval(heartbeat);
      for (const ws of wss.clients) ws.terminate();
      wss.close();
    },
  };
}
