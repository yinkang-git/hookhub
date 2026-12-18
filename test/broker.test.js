import {test} from 'node:test';
import assert from 'node:assert/strict';
import {openBroker} from '../broker/state.js';
import {endpoints} from '../agent/vault.mjs';

test('one-use device pairing, explicit revocation, expiry and redacted board',t=>{
  let now=0;
  const db=openBroker(':memory:',()=>now);
  t.after(()=>db.close());
  const code=db.invite('dev');
  assert.throws(()=>db.pair('other',code));
  const token=db.pair('dev',code);
  assert.throws(()=>db.pair('dev',code));
  assert.throws(()=>db.invite('dev'));
  assert.equal(db.authenticate(token),'dev');
  for(const s of [code,token])assert(!JSON.stringify(db.board()).includes(s));
  db.revoke('dev');
  assert.throws(()=>db.authenticate(token));
  const next=db.invite('dev');
  now+=300001;
  assert.throws(()=>db.pair('dev',next));
  const ws='wss://example.test:8443/v1/ws/workers/dev';
  assert.equal(endpoints('https://broker.test',ws).wss,ws);
  assert.throws(()=>endpoints('http://broker.test',ws));
});
