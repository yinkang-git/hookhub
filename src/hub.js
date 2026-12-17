import http from 'node:http';
import { createHmac, createHash, timingSafeEqual } from 'node:crypto';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const integer = x => Number.isSafeInteger(x) && x > 0;
const identifier = x => typeof x === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(x);
const tokenFormat = x => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x);
const equalHex = (a, b) => tokenFormat(a) && tokenFormat(b) && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
const fail = status => Object.assign(new Error('request rejected'), { status });

export function loadRegistry(config) {
  if (!Array.isArray(config?.repositories) || !config.repositories.length || !Array.isArray(config.workers)) throw new Error('Invalid registry');
  const repos = new Map(), secrets = new Set(), ids = new Set();
  for (const r of config.repositories) {
    if (!integer(r.id) || !identifier(r.key) || repos.has(r.key) || ids.has(r.id) || !tokenFormat(r.secret) || secrets.has(r.secret) ||
        typeof r.readyLabel !== 'string' || !r.readyLabel || !Array.isArray(r.maintainers) || !r.maintainers.length ||
        !r.maintainers.every(integer)) throw new Error('Invalid repository registration');
    repos.set(r.key, { ...r, maintainers: new Set(r.maintainers) });
    secrets.add(r.secret); ids.add(r.id);
  }
  const workers = new Map(), hashes = new Set();
  for (const w of config.workers) {
    if (!identifier(w.id) || workers.has(w.id) || !repos.has(w.repo) || !tokenFormat(w.tokenHash) || hashes.has(w.tokenHash)) throw new Error('Invalid worker registration');
    workers.set(w.id, w); hashes.add(w.tokenHash);
  }
  return { repos, workers };
}

function readBody(req, max) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('error', reject);
    req.on('data', part => {
      size += part.length;
      if (size > max) { req.pause(); reject(fail(413)); return; }
      chunks.push(part);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}
function decode(raw) {
  try {
    const value = JSON.parse(raw.toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch { throw fail(400); }
}
function send(res, status, value, close = false) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store',
    'x-content-type-options': 'nosniff', ...(close ? { connection: 'close' } : {}) });
  res.end(value === undefined ? undefined : JSON.stringify(value));
}
function normalize(event, p, r) {
  if (event === 'issues' && p.action === 'labeled' && p.label?.name === r.readyLabel &&
      p.issue?.state === 'open' && !p.issue.pull_request && integer(p.issue.number) && r.maintainers.has(p.sender?.id))
    return { kind: 'issue-ready-signal', repositoryId: r.id, issue: p.issue.number };
  if (event === 'pull_request_review' && p.action === 'submitted' && p.pull_request?.state === 'open' &&
      integer(p.pull_request.number) && integer(p.review?.id) && /^[a-f0-9]{40}$/.test(p.review.commit_id ?? '') &&
      ['commented','changes_requested'].includes(p.review?.state))
    return { kind: 'review-signal', repositoryId: r.id, pull: p.pull_request.number,
      review: p.review.id, commit: p.review.commit_id, requiresHumanConfirmation: true };
  return null;
}

export function createHub({ config, store, webhookOnly = false, revision = null }) {
  const { repos, workers } = loadRegistry(config);
  const errorBody = { error: 'request rejected' };
  const server = http.createServer({ requestTimeout: 10_000, headersTimeout: 8_000, maxHeaderSize: 8192 }, async (req, res) => {
    try {
      if (!webhookOnly && req.method === 'GET' && req.url === '/healthz') return send(res, 200, { ok: true, ...(revision === null ? {} : { revision }) });
      if (req.method !== 'POST') throw fail(404);
      const hook = /^\/webhooks\/([A-Za-z0-9._-]{1,64})$/.exec(req.url);
      const work = /^\/v1\/workers\/([A-Za-z0-9._-]{1,64})\/(claim|ack)$/.exec(req.url);
      if (hook) {
        const r = repos.get(hook[1]);
        if (!r) throw fail(404);
        const signature = /^sha256=([a-f0-9]{64})$/.exec(req.headers['x-hub-signature-256'] ?? '')?.[1];
        if (!signature) throw fail(401);
        if (Number(req.headers['content-length']) > 1024 * 1024) throw fail(413);
        const raw = await readBody(req, 1024 * 1024);
        if (!equalHex(signature, createHmac('sha256', r.secret).update(raw).digest('hex'))) throw fail(401);
        const p = decode(raw);
        if (p.repository?.id !== r.id) throw fail(403);
        const delivery = req.headers['x-github-delivery'];
        if (!identifier(delivery)) throw fail(400);
        const signal = normalize(req.headers['x-github-event'], p, r);
        if (!signal) return send(res, 202, { status: 'ignored' });
        return send(res, 202, { status: store.enqueue(r.key, delivery, digest(raw), signal) ? 'queued' : 'duplicate' });
      }
      if (work && !webhookOnly) {
        const w = workers.get(work[1]);
        const bearer = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization ?? '')?.[1];
        if (!w || !bearer || !equalHex(digest(bearer), w.tokenHash)) throw fail(401);
        if (Number(req.headers['content-length']) > 4096) throw fail(413);
        const raw = await readBody(req, 4096);
        if (work[2] === 'claim') {
          if (raw.length) throw fail(400);
          const task = store.claim(w.repo, w.id);
          return task ? send(res, 200, task) : send(res, 204);
        }
        const ack = decode(raw);
        if (!integer(ack.id) || typeof ack.lease !== 'string' || !/^[a-f0-9-]{36}$/.test(ack.lease) || !['done','retry'].includes(ack.outcome)) throw fail(400);
        return store.ack(w.repo, w.id, ack.id, ack.lease, ack.outcome) ? send(res, 200, { ok: true }) : send(res, 409, errorBody);
      }
      throw fail(404);
    } catch (error) {
      if (!res.destroyed && !res.headersSent) {
        if (revision && error.status===401 && req.method==='POST' && req.url.startsWith('/webhooks/'))
          res.setHeader('X-HookHub-Revision',revision);
        send(res, error.status ?? 503, errorBody, true);
      }
    }
  });
  return server;
}
