import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,mkdirSync,readFileSync,existsSync,rmSync,writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { createHub } from '../src/hub.js';
import { openStore } from '../src/store.js';
import { activate,currentRevision } from '../deploy/release-core.mjs';
import { renderSite,swapManaged,publicProbeMatches,containerProbeMatches } from '../deploy/ingress.mjs';

const config={domain:'hooks.example.com',container:'edge',configDir:'/opt/example/conf.d',
  cert:'/etc/nginx/certs/example.pem',key:'/etc/nginx/certs/example.key',
  upstreamIp:'172.18.0.1',upstreamPort:3192,repoKeys:['demo','second']};
const old='a'.repeat(40),next='b'.repeat(40);

test('production site is TLS-only, lists only configured webhook routes and preserves host ownership',()=>{
  const s=renderSite(config,3192);
  assert.match(s,/listen 443 ssl/);
  assert.match(s,/server_name hooks\.example\.com;/);
  assert.match(s,/ssl_verify_client off;/);
  assert.match(s,/location = \/webhooks\/demo/);
  assert.match(s,/location = \/webhooks\/second/);
  assert.match(s,/location \/ \{ return 404; \}/);
  assert.match(s,/proxy_pass http:\/\/172\.18\.0\.1:3192\/webhooks\/demo;/);
  assert.doesNotMatch(s,/\/healthz|\/v1\/workers|\/release-hook|listen 80/);
  for(const bad of [
    {domain:'localhost'}, {domain:'host.example.com;'}, {cert:'/etc/../shadow'}, {key:'relative.pem'},
    {repoKeys:['demo','demo']}, {repoKeys:[]}, {upstreamPort:9999}, {upstreamIp:'0.0.0.0'},
  ]) assert.throws(()=>renderSite({...config,...bad},3192));
});

test('HTTPS 401 only counts when its HookHub revision matches',()=>{
  assert.ok(publicProbeMatches(new Response(null,{status:401,headers:{'X-HookHub-Revision':next}}),next));
  assert.equal(publicProbeMatches(new Response(null,{status:401}),next),false);
  assert.equal(publicProbeMatches(new Response(null,{status:401,headers:{'X-HookHub-Revision':old}}),next),false);
  assert.equal(publicProbeMatches(new Response(null,{status:200,headers:{'X-HookHub-Revision':next}}),next),false);
});

test('real unsigned webhook response identifies its version and leaves queue empty',async t=>{
  const store=openStore(':memory:');
  const hub=createHub({store,revision:next,webhookOnly:true,config:{repositories:[
    {id:1,key:'demo',secret:'a'.repeat(64),readyLabel:'ready',maintainers:[42]},
  ],workers:[]}});
  hub.listen(0,'127.0.0.1');await once(hub,'listening');
  t.after(async()=>{await new Promise(resolve=>{hub.close(resolve);hub.closeAllConnections();});store.close();});
  const r=await fetch('http://127.0.0.1:'+hub.address().port+'/webhooks/demo',{method:'POST'});
  assert.equal(r.status,401);
  assert.ok(publicProbeMatches(r,next));
  assert.equal(store.claim('demo','fixture'),null);
});

test('failed public verification restores previous code and only the managed Nginx fragment',async t=>{
  const root=mkdtempSync(join(tmpdir(),'hookhub-ingress-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  for(const revision of [old,next]){
    mkdirSync(join(root,'releases',revision),{recursive:true});
    writeFileSync(join(root,'releases',revision,'.hookhub-release.json'),JSON.stringify({revision,stateFormat:'1'}));
  }
  const nginx=join(root,'conf.d');mkdirSync(nginx);
  writeFileSync(join(nginx,'unrelated.conf'),'leave me alone');
  const file=join(nginx,'hookhub-managed.conf');
  const baseline=renderSite(config,3192);
  swapManaged(nginx,baseline);
  const seen=[];
  const opts={root,restart(){seen.push(currentRevision(root));},waitHealthy(sha){assert.equal(currentRevision(root),sha);},stop(){}};
  await activate({...opts,target:old});
  await assert.rejects(activate({...opts,target:next,ingress:{
    apply(){swapManaged(nginx,renderSite({...config,domain:'new.example.com'},3192));throw new Error('HTTPS unreachable');},
    restore(sha){assert.equal(sha,old);swapManaged(nginx,baseline);},
  }}),/previous revision was restored and verified/);
  assert.deepEqual(seen,[old,next,old]);
  assert.equal(readFileSync(file,'utf8'),baseline);
  assert.equal(readFileSync(join(nginx,'unrelated.conf'),'utf8'),'leave me alone');
  swapManaged(nginx,null);
  assert.equal(existsSync(file),false);
});

test('Nginx preflight failure restores its draft without switching or restarting HookHub', async t=>{
  const root=mkdtempSync(join(tmpdir(),'hookhub-preflight-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(join(root,'releases',next),{recursive:true});
  writeFileSync(join(root,'releases',next,'.hookhub-release.json'), JSON.stringify({revision:next,stateFormat:'1'}));
  const actions=[];
  await assert.rejects(activate({root,target:next,restart(){actions.push('restart');},waitHealthy(){},stop(){},ingress:{
    prepare(){actions.push('candidate');throw Error('invalid candidate');}, restore(){actions.push('restore');},
  }}),/HookHub was not restarted or switched/);
  assert.deepEqual(actions,['candidate','restore']);
  assert.equal(currentRevision(root),null);
});

test('Alpine BusyBox status-only 401 permits container reachability, not release verification',()=>{
  const stderr = 'Connecting to test-upstream\n  HTTP/1.1 401 Unauthorized\nwget: server returned error: HTTP/1.1 401 Unauthorized\n';
  assert.ok(containerProbeMatches({status:1,stderr}));
  assert.ok(containerProbeMatches({status:1,stderr:'wget: server returned error: HTTP/1.1 401 Unauthorized\n'}));
  assert.equal(containerProbeMatches({status:1,stderr:'  HTTP/1.1 302 Found\n'+stderr}),false);
  assert.equal(containerProbeMatches({status:1,stderr:'  HTTP/1.1 404 Not Found\n'}),false);
  assert.equal(containerProbeMatches({status:1,stderr:'wget: connection timed out\n'}),false);
  assert.equal(containerProbeMatches({status:1,signal:'SIGTERM',stderr}),false);
  assert.equal(publicProbeMatches(new Response(null,{status:401}),next),false);
});
