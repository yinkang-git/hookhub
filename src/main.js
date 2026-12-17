import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { openStore } from './store.js';
import { createHub, loadRegistry } from './hub.js';
import { LOOPBACK, listenerSettings } from './settings.js';
import { readRevision } from './revision.js';
import { recordRotationPing, watchRegistry } from './runtime-registry.js';

process.umask(0o077);
const configPath = process.env.HOOKHUB_CONFIG ||
  (process.env.CREDENTIALS_DIRECTORY && join(process.env.CREDENTIALS_DIRECTORY, 'hub.json'));
const statePath = process.env.HOOKHUB_STATE || (process.env.STATE_DIRECTORY && join(process.env.STATE_DIRECTORY, 'hub.sqlite'));
const {port,webhookAddress:extraBind} = listenerSettings(process.env);
if (!configPath || !statePath) throw new Error('Configure the hub and state path');
const info = statSync(configPath);
if (!info.isFile() || (info.mode & 0o077)) throw new Error('Configuration must not be accessible to group or others');
let registry = loadRegistry((() => { try { return JSON.parse(readFileSync(configPath, 'utf8')); } catch { throw new Error('Invalid configuration JSON'); } })());
const store = openStore(statePath);
const revision = readRevision();
const listeners = [];
let closing = false;
let stopWatching;
async function listen(address, webhookOnly = false) {
  const server = createHub({ registry:() => registry, store, webhookOnly, revision,
    onRotationPing:process.env.RUNTIME_DIRECTORY ?
      id=>recordRotationPing(process.env.RUNTIME_DIRECTORY,id) : undefined });
  listeners.push(server);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, address, resolve);
  });
}
async function close() {
  if (closing) return;
  closing = true;
  stopWatching?.();
  await Promise.all(listeners.map(server => new Promise(resolve => {
    server.close(resolve);
    server.closeIdleConnections();
  })));
  store.close();
}
try {
  await listen(LOOPBACK);
  if (extraBind) await listen(extraBind, true);
  if (process.env.RUNTIME_DIRECTORY) {
    stopWatching=watchRegistry(process.env.RUNTIME_DIRECTORY, next => { registry=next; });
  }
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
