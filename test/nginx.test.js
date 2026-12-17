import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createHmac, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { renderWebhook } from '../deploy/nginx/render.mjs';
import { createHub } from '../src/hub.js';
import { openStore } from '../src/store.js';

const dir = new URL('../deploy/nginx/',import.meta.url);
const httpSnippet = readFileSync(new URL('http.conf',dir),'utf8');

test('renders one exact webhook route from a repo key and confirmed internal endpoint', ()=>{
  const s = renderWebhook('eboy','172.18.0.1','3192');
  assert.match(s,/^location = \/webhooks\/eboy \{/m);
  assert.match(s,/proxy_pass http:\/\/172\.18\.0\.1:3192\/webhooks\/eboy;/);
  assert.match(s,/\$request_method != POST/);
  assert.match(s,/client_max_body_size 1m;/);
  assert.match(s,/access_log off;/);
  assert.match(s,/proxy_set_header Authorization "";/);
  assert.match(s,/proxy_request_buffering on;/);
  assert.match(s,/proxy_set_header X-Hub-Signature-256 \$http_x_hub_signature_256;/);
  assert.match(httpSnippet,/zone=hookhub_webhook:1m/);
  assert.match(s,/limit_req zone=hookhub_webhook /);
  assert.equal((s.match(/^location\s/gm)||[]).length,1);
  assert.doesNotMatch(s,/@[A-Z_]+@|\/v1\/workers|\/release-hook|\/healthz/);
  assert.match(renderWebhook('other-repo','127.0.0.1'),/127\.0\.0\.1:3192\/webhooks\/other-repo/);
});

test('renderer refuses unsafe repo keys, unverified endpoint shapes and malformed ports', ()=>{
  for (const key of ['','a/b','-a','a b','a;','../x','x'.repeat(65)]) assert.throws(()=>renderWebhook(key,'127.0.0.1'));
  for (const ip of ['', '0.0.0.0','::','203.0.113.2','gateway.internal','127.0.0.1:443']) assert.throws(()=>renderWebhook('eboy',ip));
  for (const port of ['443','65536','3192/x','3192;','03192','1e4']) assert.throws(()=>renderWebhook('eboy','127.0.0.1',port));
});

const binary = process.env.NGINX_BIN || 'nginx';
const probe = spawnSync(binary,['-v'],{encoding:'utf8'});
test('real nginx preserves the signed body and rejects non-webhook routes', {timeout:10_000,skip:probe.status!==0&&!process.env.NGINX_BIN?'nginx executable not available':false}, async t=>{
  assert.equal(probe.status,0,'Set NGINX_BIN to an installed executable');
  const tmp=mkdtempSync(join(tmpdir(),'hookhub-nginx-test-'));
  const secret=randomBytes(32).toString('hex');
  const store=openStore(':memory:');
  const hub=createHub({webhookOnly:true,store,config:{
    repositories:[{id:123,key:'eboy',secret,readyLabel:'可开发',maintainers:[42]}],workers:[],
  }});
  hub.listen(0,'127.0.0.1'); await once(hub,'listening');
  const reserve=createServer().listen(0,'127.0.0.1'); await once(reserve,'listening');
  const port=reserve.address().port; await new Promise(resolve=>reserve.close(resolve));
  const conf=join(tmp,'nginx.conf');
  writeFileSync(conf,`
    pid fixture.pid;
    error_log stderr;
    daemon off;
    events { worker_connections 32; }
    http {
      client_body_temp_path body;
      proxy_temp_path upstream;
      ${httpSnippet}
      server {
        listen 127.0.0.1:${port};
        location / { return 404; }
        ${renderWebhook('eboy','127.0.0.1',String(hub.address().port))}
      }
    }
  `);
  let processNginx;
  t.after(async()=>{
    if (processNginx && processNginx.exitCode===null && processNginx.signalCode===null) {
      const exited=once(processNginx,'exit');processNginx.kill('SIGTERM');await exited;
    }
    await new Promise(resolve=>{hub.close(resolve);hub.closeAllConnections();});
    store.close(); rmSync(tmp,{recursive:true,force:true});
  });
  const args=['-p',tmp+'/', '-c',conf];
  const checked=spawnSync(binary,['-t',...args],{encoding:'utf8'});
  assert.equal(checked.status,0,checked.stderr);
  processNginx=spawn(binary,args,{stdio:['ignore','ignore','pipe']});
  let logs='';
  processNginx.stderr.on('data',chunk=>{logs=(logs+chunk).slice(-5000);});
  const base='http://127.0.0.1:'+port;
  let health;
  for(let i=0;i<20;i++){
    try { health=await fetch(base+'/healthz',{signal:AbortSignal.timeout(500)});break; }
    catch { await sleep(50); }
  }
  assert.equal(health?.status,404,logs);
  assert.equal((await fetch(base+'/v1/workers/local/claim',{method:'POST'})).status,404);
  assert.equal((await fetch(base+'/webhooks/other',{method:'POST'})).status,404);
  assert.equal((await fetch(base+'/webhooks/eboy')).status,405);
  assert.equal((await fetch(base+'/webhooks/eboy',{method:'POST',body:'{}'})).status,401);
  const body=JSON.stringify({repository:{id:123},action:'labeled',sender:{id:42},label:{name:'可开发'},
    issue:{number:15,state:'open'}},null,2)+'\n';
  const headers={'content-type':'application/json','x-github-event':'issues','x-github-delivery':'proxy-delivery',
    'x-hub-signature-256':'sha256='+createHmac('sha256',secret).update(body).digest('hex')};
  const post=()=>fetch(base+'/webhooks/eboy',{method:'POST',body,headers});
  const first=await post();
  assert.equal(first.status,202);
  assert.equal((await first.json()).status,'queued');
  assert.equal((await (await post()).json()).status,'duplicate');
  const job=store.claim('eboy','fixture');
  assert.equal(job.signal.issue,15);
  assert.ok(store.ack('eboy','fixture',job.id,job.lease,'done'));
  assert.equal(store.claim('eboy','fixture'),null);
  const large=await fetch(base+'/webhooks/eboy',{method:'POST',headers,body:'x'.repeat(1024*1024+1)});
  assert.equal(large.status,413);
});
