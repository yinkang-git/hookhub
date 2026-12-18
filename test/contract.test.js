import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash, createHmac } from 'node:crypto';
import http from 'node:http';
import { openStore } from '../src/store.js';
import { createHub, loadRegistry } from '../src/hub.js';

// Regression checks for contract clauses H1, H2, H4, H5, Q2 and Q4 that the
// lifecycle tests do not pin down individually. Synthetic values only.
const secret = 'a'.repeat(64), nextSecret = 'e'.repeat(64), token = 'b'.repeat(64);
const hash = x => createHash('sha256').update(x).digest('hex');
const rotation = { id: '1'.repeat(32), hookId: 77, nextSecret };
const registry = (paused = false) => loadRegistry({
  repositories: [{ id: 123, key: 'sandbox', secret, readyLabel: 'ready', maintainers: [41], paused, rotation }],
  workers: [{ id: 'one', repo: 'sandbox', tokenHash: hash(token) }],
});
const issue = { action: 'labeled', repository: { id: 123 }, sender: { id: 41 }, label: { name: 'ready' },
  issue: { number: 7, state: 'open' } };

async function fixture(t) {
  const store = openStore(':memory:');
  const pings = [];
  const state = { registry: registry() };
  const server = createHub({ registry: () => state.registry, store, onRotationPing: id => pings.push(id) });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  t.after(async () => {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    store.close();
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  const hook = (payload, { id = 'delivery-1', event = 'issues', key = secret, raw } = {}) => {
    const body = raw ?? JSON.stringify(payload);
    return fetch(base + '/webhooks/sandbox', { method: 'POST', body, headers: {
      'x-github-delivery': id, 'x-github-event': event,
      'x-hub-signature-256': 'sha256=' + createHmac('sha256', key).update(body).digest('hex'),
    }});
  };
  const worker = (action, ack) => fetch(base + '/v1/workers/one/' + action, {
    method: 'POST', headers: { authorization: 'Bearer ' + token }, body: ack && JSON.stringify(ack),
  });
  const status = async response => (await response.json()).status;
  return { base, hook, worker, pings, state, status };
}

test('H1: signature is checked on the raw body before JSON, repository ID and delivery format', async t => {
  const { base, hook } = await fixture(t);
  assert.equal((await fetch(base + '/webhooks/unknown', { method: 'POST', body: '{}' })).status, 404);
  assert.equal((await fetch(base + '/webhooks/sandbox', { method: 'POST', body: '{}' })).status, 401);
  assert.equal((await hook(null, { raw: '{not json', key: '0'.repeat(64) })).status, 401);
  assert.equal((await hook(null, { raw: '{not json' })).status, 400);
  assert.equal((await hook({ ...issue, repository: { id: 999 } })).status, 403);
  assert.equal((await hook(issue, { id: '../delivery' })).status, 400);
});

test('H2: only open, non-PR Issues labeled ready by a maintainer become signals', async t => {
  const { hook, worker, status } = await fixture(t);
  const variants = [
    { ...issue, issue: { ...issue.issue, pull_request: {} } },
    { ...issue, issue: { ...issue.issue, state: 'closed' } },
    { ...issue, label: { name: 'other' } },
    { ...issue, action: 'unlabeled' },
  ];
  for (const [i, payload] of variants.entries())
    assert.equal(await status(await hook(payload, { id: 'ignored-' + i })), 'ignored');
  const review = { action: 'submitted', repository: { id: 123 }, pull_request: { number: 8, state: 'closed' },
    review: { id: 5, state: 'changes_requested', commit_id: 'f'.repeat(40) } };
  assert.equal(await status(await hook(review, { id: 'closed-pr', event: 'pull_request_review' })), 'ignored');
  assert.equal((await worker('claim')).status, 204);
});

test('H4: oversized request headers are refused by the protocol ceiling', async t => {
  const { base } = await fixture(t);
  const code = await new Promise((resolve, reject) => {
    const req = http.request(base + '/webhooks/sandbox', { method: 'POST', headers: { 'x-filler': 'x'.repeat(9000) } },
      res => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end();
  });
  assert.equal(code, 431);
});

test('H5: only a ping signed with the next secret for the staged hook confirms rotation', async t => {
  const { hook, pings, status } = await fixture(t);
  const ping = { hook_id: 77, repository: { id: 123 } };
  assert.equal(await status(await hook(ping, { id: 'p1', event: 'ping' })), 'ignored');
  assert.equal(await status(await hook({ ...ping, hook_id: 78 }, { id: 'p2', event: 'ping', key: nextSecret })), 'ignored');
  assert.deepEqual(pings, []);
  assert.equal(await status(await hook(ping, { id: 'p3', event: 'ping', key: nextSecret })), 'ignored');
  assert.deepEqual(pings, [rotation.id]);
  // During the overlap both keys are accepted for ordinary events.
  assert.equal(await status(await hook(issue, { id: 'next', key: nextSecret })), 'queued');
});

test('Q2: default lease is 60 s, retries back off 2^n s, the fifth failure is dead', () => {
  let time = 0;
  const store = openStore(':memory:', { now: () => time });
  store.enqueue('sandbox', 'd', 'g', { kind: 'test' });
  for (let attempt = 1; attempt <= 5; attempt++) {
    const job = store.claim('sandbox', 'w');
    assert.equal(job.attempt, attempt);
    assert.equal(job.expiresAt, time + 60_000);
    assert.ok(store.ack('sandbox', 'w', job.id, job.lease, 'retry'));
    const wait = Math.min(60_000, 1000 * 2 ** attempt);
    time += wait - 1;
    assert.equal(store.claim('sandbox', 'w'), null);
    time += 1;
  }
  assert.equal(store.claim('sandbox', 'w'), null);
  store.close();

  time = 0;
  const expiring = openStore(':memory:', { now: () => time });
  expiring.enqueue('sandbox', 'd', 'g', { kind: 'test' });
  const attempts = [];
  for (let i = 0; i < 6; i++) { attempts.push(expiring.claim('sandbox', 'w')?.attempt ?? null); time += 60_000; }
  assert.deepEqual(attempts, [1, 2, 3, 4, 5, null]);
  expiring.close();
});

test('Q4: pausing stops new claims but keeps receiving and honours existing leases', async t => {
  const { hook, worker, state, status } = await fixture(t);
  assert.equal(await status(await hook(issue)), 'queued');
  const job = await (await worker('claim')).json();
  state.registry = registry(true);
  assert.equal(await status(await hook({ ...issue, issue: { ...issue.issue, number: 8 } }, { id: 'paused' })), 'queued');
  assert.equal((await worker('claim')).status, 204);
  assert.equal((await worker('ack', { id: job.id, lease: job.lease, outcome: 'done' })).status, 200);
  state.registry = registry(false);
  const resumed = await (await worker('claim')).json();
  assert.equal(resumed.signal.issue, 8);
});
