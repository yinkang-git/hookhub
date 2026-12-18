import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseServiceConfig } from '../deploy/service-config.mjs';
import { listenerSettings } from '../src/settings.js';

test('deployment and runtime agree on default and configured listener settings',()=>{
  assert.deepEqual(parseServiceConfig(),listenerSettings({}));
  assert.deepEqual(parseServiceConfig(
    '# host-local\r\nHOOKHUB_NODE=/usr/bin/node\r\nHOOKHUB_PORT=43192\r\nHOOKHUB_WEBHOOK_BIND="10.42.2.3"\r\n'
  ),{port:43192,webhookAddress:'10.42.2.3'});
  assert.deepEqual(parseServiceConfig("HOOKHUB_PORT=''\nHOOKHUB_WEBHOOK_BIND=\n"),{port:3192,webhookAddress:null});
});

test('deployment rejects ambiguous settings and invalid listener targets before switching',()=>{
  for (const config of [
    'HOOKHUB_PORT=3192\nHOOKHUB_PORT=3193','HOOKHUB_PORT=3192 # unquoted comment',
    'HOOKHUB_PORT=1e4','HOOKHUB_PORT=06553','HOOKHUB_PORT=65536','HOOKHUB_PORT=443',
    'HOOKHUB_PORT="$(command)"','HOOKHUB_NODE="line\ncontinued"',
    'HOOKHUB_WEBHOOK_BIND=0.0.0.0','HOOKHUB_WEBHOOK_BIND=8.8.8.8','NONSUPPORTED=1',
  ]) assert.throws(()=>parseServiceConfig(config));
});

test('misplaced WebSocket settings point to a drop-in without copying the value',()=>{
  for(const key of ['HOOKHUB_WS_PORT','HOOKHUB_WS_BIND'])
    assert.throws(()=>parseServiceConfig('# header\n'+key+'=private-value'),e=>
      /line 2.*systemd drop-in/.test(e.message)&&!e.message.includes('private-value'));
});
