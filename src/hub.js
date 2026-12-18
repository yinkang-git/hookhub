import http from 'node:http';
import { createHmac, createHash, timingSafeEqual } from 'node:crypto';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const integer = x => Number.isSafeInteger(x) && x > 0;
const identifier = x => typeof x === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(x);
export const rotationId = /^[a-f0-9]{32}$/;
const tokenFormat = x => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x);
const equalHex = (a, b) => tokenFormat(a) && tokenFormat(b) && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
export const wsRepositories = w => w.wsRepos ?? [w.repo];
export function tokenMatches(header, hash) {
  const bearer = /^Bearer ([a-f0-9]{64})$/.exec(header ?? '')?.[1];
  return Boolean(bearer && equalHex(digest(bearer), hash));
}
const fail = status => Object.assign(new Error('request rejected'), { status });

export function loadRegistry(config) {
  if (!Array.isArray(config?.repositories) || !config.repositories.length || !Array.isArray(config.workers)) throw new Error('Invalid registry');
  const repos = new Map(), secrets = new Set(), ids = new Set();
  for (const r of config.repositories) {
    if (!integer(r.id) || !identifier(r.key) || repos.has(r.key) || ids.has(r.id) || !tokenFormat(r.secret) || secrets.has(r.secret) ||
        typeof r.readyLabel !== 'string' || !r.readyLabel || !Array.isArray(r.maintainers) || !r.maintainers.length ||
        !r.maintainers.every(integer) || (r.paused!==undefined && typeof r.paused!=='boolean'))
      throw new Error('Invalid repository registration');
    repos.set(r.key, { ...r, maintainers: new Set(r.maintainers) });
    secrets.add(r.secret); ids.add(r.id);
    if (r.rotation!==undefined) {
      if (!r.rotation || !rotationId.test(r.rotation.id) || !integer(r.rotation.hookId) ||
          !tokenFormat(r.rotation.nextSecret) || secrets.has(r.rotation.nextSecret))
        throw new Error('Invalid staged webhook rotation.');
      secrets.add(r.rotation.nextSecret);
    }
  }
  const workers = new Map(), hashes = new Set();
  for (const w of config.workers) {
    if (!identifier(w.id) || workers.has(w.id) || !repos.has(w.repo) || !tokenFormat(w.tokenHash) || hashes.has(w.tokenHash) ||
        (w.revoked!==undefined && typeof w.revoked!=='boolean') ||
        (w.wsRepos!==undefined && (!Array.isArray(w.wsRepos) || w.wsRepos.length>32 ||
          new Set(w.wsRepos).size!==w.wsRepos.length || !w.wsRepos.every(key=>repos.has(key))))) throw new Error('Invalid worker registration');
    workers.set(w.id, w); hashes.add(w.tokenHash);
  }
  return { repos, workers };
}

// Protocol ceilings only (contract H4). Site-specific limits stay at the ingress.
export const WEBHOOK_BODY_LIMIT = 25 * 1024 * 1024; // GitHub's maximum delivery size
export const WORKER_BODY_LIMIT = 4096;
async function readBody(req, limit) {
  if (Number(req.headers['content-length']) > limit) throw fail(413);
  const parts = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > limit) throw fail(413);
    parts.push(part);
  }
  return Buffer.concat(parts);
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

export function createHub({ config, registry, store, webhookOnly = false, revision = null, onRotationPing, onQueued }) {
  const initial = registry ? null : loadRegistry(config);
  const errorBody = { error: 'request rejected' };
  const server = http.createServer({ requestTimeout: 10_000, headersTimeout: 8_000, maxHeaderSize: 8192 }, async (req, res) => {
    try {
      if (!webhookOnly && req.method === 'GET' && req.url === '/healthz') return send(res, 200, { ok: true, ...(revision === null ? {} : { revision }) });
      if (req.method !== 'POST') throw fail(404);
      const { repos, workers } = registry ? registry() : initial;
      const hook = /^\/webhooks\/([A-Za-z0-9._-]{1,64})$/.exec(req.url);
      const work = /^\/v1\/workers\/([A-Za-z0-9._-]{1,64})\/(claim|ack)$/.exec(req.url);
      if (hook) {
        const r = repos.get(hook[1]);
        if (!r) throw fail(404);
        const signature = /^sha256=([a-f0-9]{64})$/.exec(req.headers['x-hub-signature-256'] ?? '')?.[1];
        if (!signature) throw fail(401);
        const raw = await readBody(req, WEBHOOK_BODY_LIMIT);
        const validWith=secret=>equalHex(signature,createHmac('sha256',secret).update(raw).digest('hex'));
        const acceptedCurrent=validWith(r.secret);
        const acceptedNext=!acceptedCurrent && r.rotation && validWith(r.rotation.nextSecret);
        if (!acceptedCurrent && !acceptedNext) throw fail(401);
        const p = decode(raw);
        if (p.repository?.id !== r.id) throw fail(403);
        const delivery = req.headers['x-github-delivery'];
        if (!identifier(delivery)) throw fail(400);
        if (acceptedNext && req.headers['x-github-event']==='ping' && p.hook_id===r.rotation.hookId)
          onRotationPing?.(r.rotation.id);
        const signal = normalize(req.headers['x-github-event'], p, r);
        if (!signal) return send(res, 202, { status: 'ignored' });
        const inserted=store.enqueue(r.key, delivery, digest(raw), signal);
        if (inserted) onQueued?.();
        return send(res, 202, { status: inserted ? 'queued' : 'duplicate' });
      }
      if (work && !webhookOnly) {
        const w = workers.get(work[1]);
        if (!w || w.revoked || !tokenMatches(req.headers.authorization,w.tokenHash)) throw fail(401);
        const raw = await readBody(req, WORKER_BODY_LIMIT);
        if (work[2] === 'claim') {
          const filter = raw.length ? decode(raw) : null;
          if (filter && (Object.keys(filter).length!==1 || filter.kind!=='issue-ready-signal')) throw fail(400);
          if (repos.get(w.repo).paused) return send(res,204);
          const task = store.claim(w.repo, w.id, filter?.kind);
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
