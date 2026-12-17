import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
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
