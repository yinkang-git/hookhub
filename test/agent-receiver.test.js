import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { inboxAt, runSession, validateEndpoint } from '../agent/receive.mjs';
import { createWorkerSocket } from '../src/worker-socket.js';
import { loadRegistry } from '../src/hub.js';
import { openStore } from '../src/store.js';
import { agentOnboarding } from '../src/agent-prompt.js';

const ENDPOINT='wss://hooks.example.org/v1/ws/workers/dev';
test('onboarding pins source and hashes and never accepts credentials in a URL',()=>{
  const sha='a'.repeat(40);
  const prompt=agentOnboarding({worker:'dev',origin:'https://hooks.example.org',revision:sha});
  assert.ok(prompt.includes(ENDPOINT));
  assert.ok(prompt.includes('/'+sha+'/agent/SKILL.md'));
  for(const name of ['receive.mjs','SKILL.md']) {
    const checksum=createHash('sha256').update(readFileSync(new URL('../agent/'+name,import.meta.url))).digest('hex');
    assert.ok(prompt.includes('SHA-256: '+checksum));
  }
  for(const origin of ['http://hooks.example.org','https://u:p@host.test','https://host.test/extra','https://host.test?q=abc'])
    assert.throws(()=>agentOnboarding({worker:'dev',origin,revision:sha}));
  assert.throws(()=>agentOnboarding({worker:'dev',origin:'https://host.test',revision:null}));
  assert.equal(validateEndpoint(ENDPOINT),ENDPOINT);
  for(const endpoint of [ENDPOINT+'?token=x',ENDPOINT+'#token',ENDPOINT.replace('wss:','ws:')])
    assert.throws(()=>validateEndpoint(endpoint));
});

test('stock Node receiver uses actual WebSocket authentication, saves before ack and exposes only typed inbox fields',
  {timeout:6000},async t=>{
    const home=mkdtempSync(join(tmpdir(),'hookhub-agent-test-'));
    const db=openStore(':memory:');
    const token='b'.repeat(64);
    const registry=loadRegistry({
      repositories:[{key:'demo',id:1,secret:'a'.repeat(64),readyLabel:'可开发',maintainers:[42]}],
      workers:[{id:'dev',repo:'demo',tokenHash:createHash('sha256').update(token).digest('hex')}],
    });
    const lane=createWorkerSocket({registry:()=>registry,store:db});
    t.after(async()=>{
      lane.stop();await new Promise(resolve=>lane.server.close(resolve));
      db.close();rmSync(home,{recursive:true,force:true});
    });
    lane.server.listen(0,'127.0.0.1');await once(lane.server,'listening');
    const url='ws://127.0.0.1:'+lane.server.address().port+'/v1/ws/workers/dev';
    const before={kind:'issue-ready-signal',issue:17,repositoryId:1,body:'untrusted'};
    const review={kind:'review-signal',pull:9,review:33,commit:'e'.repeat(40),repositoryId:1,requiresHumanConfirmation:true};
    db.enqueue('demo','a','a',before);db.enqueue('demo','b','b',review);
    const inbox=inboxAt(ENDPOINT,home);
    const expected=[{id:1,repo:'demo',repositoryId:1,kind:'issue-ready-signal',issue:17},
      {id:2,repo:'demo',repositoryId:1,kind:'review-signal',pull:9,review:33,commit:'e'.repeat(40),requiresHumanConfirmation:true}];
    let socket;const events=[];
    await runSession({inbox,open(){return socket=new WebSocket(url,{headers:{Authorization:'Bearer '+token}});},emit(event){
      events.push(event);
      if(event.type==='receipt' && event.id===2)socket.close();
    }});
    assert.deepEqual(events.map(x=>x.type),['ready','saved','receipt','saved','receipt']);
    assert.deepEqual(inboxAt(ENDPOINT,home).list(),expected);
    assert.equal(inbox.keep(expected[0]),false);
    assert.equal(db.claim('demo','other'),null);
    inbox.mark('1');
    assert.deepEqual(inbox.list(),expected.slice(1));
    assert.equal(readFileSync(join(inbox.path,'1.json'),'utf8').includes(token),false);
    if(process.platform!=='win32')assert.equal(statSync(join(inbox.path,'1.json')).mode&0o777,0o600);
  });

test('diagnostics suppress arbitrary headers and refuse ambiguous responses',async()=>{
  const {diagnosis,probeFailure}=await import('../agent/receive.mjs');
  for(const status of [200,204,301,401,403,404,409,503]){
    const result=diagnosis(status,{'x-hookhub-worker':'private-value'});
    assert.equal(result.ok,false);
    assert.ok(!JSON.stringify(result).includes('private-value'));
  }
  const result=diagnosis(204,{'x-hookhub-worker':'connected','x-hookhub-subscriptions':'2'});
  assert.equal(result.connected,true);
  assert.equal(result.subscriptions,2);
  assert.match(probeFailure('ERR_TLS_CERT_ALTNAME_INVALID').message,/TLS/);
  assert.match(probeFailure('ENOTFOUND').message,/DNS/);
});

test('status reports only offline pending count and runtime',async t=>{
  const {execFileSync}=await import('node:child_process');
  const {fileURLToPath}=await import('node:url');
  const home=mkdtempSync(join(tmpdir(),'hookhub-status-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const inbox=inboxAt(ENDPOINT,home);
  inbox.keep({id:5,repo:'local'});
  const status=()=>JSON.parse(execFileSync(process.execPath,
    [fileURLToPath(new URL('../agent/receive.mjs',import.meta.url)),'status',ENDPOINT],
    {env:{...process.env,HOME:home,USERPROFILE:home}}));
  assert.deepEqual(status(),{node:process.versions.node,pending:1});
  inbox.mark('5');
  assert.equal(status().pending,0);
});

test('automated onboarding pins runner and client separately without including secrets',async()=>{
  const {automationPrompt}=await import('../src/agent-prompt.js');
  const config={worker:'demo',origin:'https://example.org:8443',broker:'https://broker.example.org',revision:'a'.repeat(40)};
  const prompt=automationPrompt(config);
  assert.match(prompt,/wss:\/\/example.org:8443\/v1\/ws\/workers\/demo/);
  assert.equal(prompt.match(/^[0-9a-f]{64}  https:/gm).length,7);
  assert.throws(()=>automationPrompt({...config,broker:'https://user:pass@example.org'}));
});
