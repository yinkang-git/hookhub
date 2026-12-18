import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { createServer } from 'node:net';
import { createHmac, createHash, randomBytes } from 'node:crypto';
const exec = promisify(execFile);

test('separate main and worker processes can deliver and drain a synthetic event', { timeout: 10000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hookhub-smoke-'));
  const tmp = createServer().listen(0, '127.0.0.1');
  await once(tmp, 'listening');
  const port = tmp.address().port;
  await new Promise(resolve => tmp.close(resolve));
  const config = join(dir, 'test.json'), state = join(dir, 'state.sqlite');
  const secret = randomBytes(32).toString('hex'), token = randomBytes(32).toString('hex');
  writeFileSync(config, JSON.stringify({
    repositories: [{ id: 321, key:'test', secret, readyLabel:'可开发', maintainers:[42]}],
    workers: [{ id:'test', repo:'test', tokenHash:createHash('sha256').update(token).digest('hex')}]
  }), { mode:0o600 });
  const main = spawn(process.execPath, ['src/main.js'], {
    env: { PATH: process.env.PATH, HOOKHUB_CONFIG:config, HOOKHUB_STATE:state, HOOKHUB_PORT:String(port) },
    stdio: ['ignore','pipe','pipe'],
  });
  t.after(async () => {
    if (main.exitCode === null && main.signalCode === null) {
      const exited = once(main, 'exit'); main.kill('SIGTERM'); await exited;
    }
    rmSync(dir,{recursive:true,force:true});
  });
  const outcome = await Promise.race([
    once(main.stdout,'data').then(([data])=>String(data)),
    once(main,'exit').then(()=> 'server exited'),
  ]);
  assert.match(outcome,/listening on loopback/);
  const origin = 'http://127.0.0.1:' + port;
  const body = JSON.stringify({ repository:{id:321},sender:{id:42},action:'labeled',label:{name:'可开发'},issue:{state:'open',number:3} });
  const post = await fetch(origin+'/webhooks/test',{ method:'POST',body,headers:{
    'x-github-delivery':'local-smoke','x-github-event':'issues',
    'x-hub-signature-256':'sha256='+createHmac('sha256',secret).update(body).digest('hex'),
  }});
  assert.equal((await post.json()).status,'queued');
  const { stdout } = await exec(process.execPath,['src/worker.js','--once'],{timeout:3000,env:{
    PATH:process.env.PATH,HOOKHUB_URL:origin,HOOKHUB_WORKER:'test',HOOKHUB_WORKER_TOKEN:token,
  }});
  assert.match(stdout,/Received signal issue-ready-signal/);
  const empty = await fetch(origin+'/v1/workers/test/claim',{method:'POST',headers:{authorization:'Bearer '+token}});
  assert.equal(empty.status,204);
});

test('systemd launcher stages a 0440 credential into private runtime config and starts the hub', { timeout: 10000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hookhub-systemd-'));
  const creds = join(dir,'credentials'), runtime = join(dir,'runtime');
  mkdirSync(creds,{mode:0o700}); mkdirSync(runtime,{mode:0o700});
  const original = join(creds,'hub.json');
  writeFileSync(original, JSON.stringify({
    repositories:[{id:321,key:'demo',secret:randomBytes(32).toString('hex'),readyLabel:'可开发',maintainers:[42]}],
    workers:[],
  }), {mode:0o440});
  const tmp = createServer().listen(0,'127.0.0.1');
  await once(tmp,'listening'); const port=tmp.address().port; await new Promise(resolve=>tmp.close(resolve));
  const state=join(dir,'state.sqlite');
  let main;
  t.after(async () => {
    if (main && main.exitCode === null && main.signalCode === null) {
      const exited=once(main,'exit'); main.kill('SIGTERM'); await exited;
    }
    rmSync(dir,{recursive:true,force:true});
  });
  const env={ PATH:process.env.PATH, HOOKHUB_STATE:state, HOOKHUB_PORT:String(port),
    HOOKHUB_NODE:process.execPath, CREDENTIALS_DIRECTORY:creds, RUNTIME_DIRECTORY:runtime };
  await assert.rejects(exec(process.execPath,['src/main.js'],{env:{...env,HOOKHUB_CONFIG:original}}),
    /Configuration must not be accessible to group or others/);
  main=spawn('/bin/sh',['deploy/start-hookhub.sh'],{env,stdio:['ignore','pipe','pipe']});
  const startup=await Promise.race([once(main.stdout,'data').then(([x])=>String(x)),once(main,'exit').then(()=> 'server exited')]);
  assert.match(startup,/listening on loopback/);
  assert.equal(statSync(original).mode & 0o777,0o440);
  assert.equal(statSync(join(runtime,'hub.json')).mode & 0o777,0o600);
  assert.equal(statSync(state).mode & 0o777,0o600);
  assert.equal((await fetch('http://127.0.0.1:'+port+'/healthz')).status,200);
});

test('main enables an independent WebSocket port when configured and shuts down with a connected worker',
  {timeout:10000},async t=>{
    const dir=mkdtempSync(join(tmpdir(),'hookhub-ws-main-'));
    const reserved=[createServer(),createServer()];
    await Promise.all(reserved.map(s=>{s.listen(0,'127.0.0.1');return once(s,'listening');}));
    const [port,wsPort]=reserved.map(s=>s.address().port);
    await Promise.all(reserved.map(s=>new Promise(resolve=>s.close(resolve))));
    const config=join(dir,'hub.json'),state=join(dir,'state.sqlite');
    const token=randomBytes(32).toString('hex');
    writeFileSync(config,JSON.stringify({
      repositories:[{id:321,key:'demo',secret:randomBytes(32).toString('hex'),readyLabel:'可开发',maintainers:[42]}],
      workers:[{id:'dev',repo:'demo',tokenHash:createHash('sha256').update(token).digest('hex')}],
    }),{mode:0o600});
    const main=spawn(process.execPath,['src/main.js'],{env:{
      PATH:process.env.PATH,HOOKHUB_PORT:String(port),HOOKHUB_WS_PORT:String(wsPort),
      HOOKHUB_CONFIG:config,HOOKHUB_STATE:state,
    },stdio:['ignore','pipe','pipe']});
    t.after(async()=>{
      if(main.exitCode===null && main.signalCode===null){
        const exited=once(main,'exit');main.kill('SIGKILL');await exited;
      }
      rmSync(dir,{recursive:true,force:true});
    });
    await Promise.race([once(main.stdout,'data'),once(main,'exit').then(()=>assert.fail('Hub quit early'))]);
    const socket=new WebSocket(`ws://127.0.0.1:${wsPort}/v1/ws/workers/dev`,{headers:{Authorization:'Bearer '+token}});
    const [msg]=await once(socket,'message');
    assert.deepEqual(JSON.parse(msg.data),{type:'ready',protocol:1});
    assert.equal((await fetch('http://127.0.0.1:'+port+'/healthz')).status,200);
    assert.equal((await fetch('http://127.0.0.1:'+wsPort+'/healthz')).status,404);
    const stopped=once(main,'exit');
    main.kill('SIGTERM');
    assert.deepEqual(await stopped,[0,null]);
  });
