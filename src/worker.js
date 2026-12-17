import { setTimeout as sleep } from 'node:timers/promises';

const base = new URL(process.env.HOOKHUB_URL ?? 'http://127.0.0.1:3192');
const id = process.env.HOOKHUB_WORKER ?? '';
const token = process.env.HOOKHUB_WORKER_TOKEN ?? '';
if ((base.protocol !== 'https:' && !(base.protocol === 'http:' && base.hostname === '127.0.0.1')) ||
    base.username || base.password || base.pathname !== '/' || base.search || base.hash ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id) || !/^[a-f0-9]{64}$/.test(token))
  throw new Error('Set a valid hub origin, executor ID and executor token');
const send = (action, body) => fetch(new URL('/v1/workers/' + id + '/' + action, base), {
  method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
  headers: { authorization: 'Bearer ' + token, ...(body ? {'content-type':'application/json'} : {}) },
  body: body ? JSON.stringify(body) : undefined,
});
do {
  try {
    const response = await send('claim');
    if (response.status === 200) {
      const job = await response.json();
      console.log('Received signal %s for repository %s; no code or command was executed', job.signal.kind, job.signal.repositoryId);
      const receipt = await send('ack', { id: job.id, lease: job.lease, outcome: 'done' });
      if (!receipt.ok) throw new Error('receipt rejected');
    } else if (response.status !== 204) throw new Error('claim rejected');
  } catch {
    console.error('Worker request failed; check endpoint, registration and service status.');
    if (process.argv.includes('--once')) process.exitCode = 1;
  }
  if (process.argv.includes('--once')) break;
  await sleep(2_000);
} while (true);
