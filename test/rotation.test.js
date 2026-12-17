import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rotateWebhook } from '../src/rotate-webhook.js';

const url='https://hooks.example.test/webhooks/demo', old='a'.repeat(64);

test('secret rotation activates overlap first, keeps it on ambiguity, and reuses the same key until verified',async()=>{
  const entry={id:12,key:'demo',secret:old};
  const applied=[], patched=[];
  let active=false,confirmed=false;
  const admin={find:async()=>42,rotate:async ({secret,hookId})=>{
    assert.equal(hookId,42);
    assert.equal(applied.at(-1).secret,old);
    assert.equal(applied.at(-1).rotation.nextSecret,secret);
    patched.push(secret);
  }};
  const opts={admin,activate:async()=>{applied.push(structuredClone(entry));return active?'active':'pending';},
    verifyPing:async id=>{assert.equal(id,entry.rotation.id);return confirmed;}};
  const pending=await rotateWebhook(entry,url,opts);
  assert.match(pending.status,/local overlap/);
  assert.deepEqual(patched,[]);
  const next=entry.rotation.nextSecret;
  active=true;
  assert.match((await rotateWebhook(entry,url,opts)).status,/signed ping/);
  assert.deepEqual(patched,[next]);
  assert.equal(entry.secret,old);
  assert.equal(entry.rotation.nextSecret,next);
  confirmed=true;
  assert.equal((await rotateWebhook(entry,url,opts)).status,'rotated');
  assert.deepEqual(patched,[next,next]);
  assert.equal(entry.secret,next);
  assert.equal(entry.rotation,undefined);
  assert.equal(applied.at(-1).secret,next);
});

test('GitHub errors leave both keys for a retry and a different hook is never adopted',async()=>{
  const entry={id:12,key:'demo',secret:old};
  const opts={admin:{find:async()=>42,rotate:async()=>{throw Error('lost response');}},
    activate:async()=>'active',verifyPing:async()=>false};
  assert.match((await rotateWebhook(entry,url,opts)).status,/remote rotation not confirmed/);
  assert.equal(entry.secret,old);
  assert.ok(entry.rotation.nextSecret);
  await assert.rejects(rotateWebhook(entry,url,{...opts,admin:{find:async()=>99}}),/different webhook/);
  assert.equal(entry.rotation.hookId,42);
});
