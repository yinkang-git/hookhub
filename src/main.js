import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { openStore } from './store.js';
import { createHub } from './hub.js';
import { webhookBind } from './settings.js';
import { readRevision } from './revision.js';

process.umask(0o077);
const configPath = process.env.HOOKHUB_CONFIG ||
  (process.env.CREDENTIALS_DIRECTORY && join(process.env.CREDENTIALS_DIRECTORY, 'hub.json'));
const statePath = process.env.HOOKHUB_STATE || (process.env.STATE_DIRECTORY && join(process.env.STATE_DIRECTORY, 'hub.sqlite'));
const port = Number(process.env.HOOKHUB_PORT || '3192');
if (!configPath || !statePath || !Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Configure the hub, state path and port');
const extraBind = webhookBind(process.env.HOOKHUB_WEBHOOK_BIND);
const info = statSync(configPath);
if (!info.isFile() || (info.mode & 0o077)) throw new Error('Configuration must not be accessible to group or others');
const config = (() => { try { return JSON.parse(readFileSync(configPath, 'utf8')); } catch { throw new Error('Invalid configuration JSON'); } })();
const store = openStore(statePath);
const revision = readRevision();
const listeners = [];
let closing = false;
async function listen(address, webhookOnly = false) {
  const server = createHub({ config, store, webhookOnly, revision });
  listeners.push(server);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, address, resolve);
  });
}
async function close() {
  if (closing) return;
  closing = true;
  await Promise.all(listeners.map(server => new Promise(resolve => {
    server.close(resolve);
    server.closeIdleConnections();
  })));
  store.close();
}
try {
  await listen('127.0.0.1');
  if (extraBind) await listen(extraBind, true);
} catch (error) {
  console.error('HookHub failed to listen (%s)', error.code ?? 'listen-error');
  await close();
  process.exitCode = 1;
}
if (!closing) {
  console.log('HookHub listening on loopback port %d', port);
  if (extraBind) console.log('HookHub webhook-only listener at %s:%d', extraBind, port);
  for (const signal of ['SIGTERM','SIGINT']) process.once(signal, () => { void close(); });
}
