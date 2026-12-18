import { chmodSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { openStore } from './store.js';
import { createHub, loadRegistry } from './hub.js';
import { LOOPBACK, listenerSettings, workerSocketSettings } from './settings.js';
import { readRevision } from './revision.js';
import { recordRotationPing, watchRegistry } from './runtime-registry.js';

process.umask(0o077);
const configPath = process.env.HOOKHUB_CONFIG ||
  (process.env.CREDENTIALS_DIRECTORY && join(process.env.CREDENTIALS_DIRECTORY, 'hub.json'));
const statePath = process.env.HOOKHUB_STATE || (process.env.STATE_DIRECTORY && join(process.env.STATE_DIRECTORY, 'hub.sqlite'));
const {port,webhookAddress:extraBind} = listenerSettings(process.env);
const wsSettings=workerSocketSettings(process.env,port);
if (!configPath || !statePath) throw new Error('Configure the hub and state path');
const info = statSync(configPath);
if (!info.isFile() || (info.mode & 0o077)) throw new Error('Configuration must not be accessible to group or others');
let registry = loadRegistry((() => { try { return JSON.parse(readFileSync(configPath, 'utf8')); } catch { throw new Error('Invalid configuration JSON'); } })());
const store = openStore(statePath);
const revision = readRevision();
const listeners = [];
let closing = false;
let stopWatching;
const workerSocket=wsSettings ?
  (await import('./worker-socket.js')).createWorkerSocket({registry:()=>registry,store}) : null;
async function listen(address, webhookOnly = false) {
  const server = createHub({ registry:() => registry, store, webhookOnly, revision, onQueued:workerSocket?.notify,
    onRotationPing:process.env.RUNTIME_DIRECTORY ?
      id=>recordRotationPing(process.env.RUNTIME_DIRECTORY,id) : undefined });
  await bind(server,port,address);
}
async function bind(server,port,address) {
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
  workerSocket?.stop();
  await Promise.all(listeners.map(server => new Promise(resolve => {
    server.close(resolve);
    server.closeIdleConnections();
  })));
  store.close();
}
try {
  if(process.env.HOOKHUB_PROOF_SOCKET){
    const path=process.env.HOOKHUB_PROOF_SOCKET;
    if(!path.startsWith('/run/'))throw Error('Invalid private socket');
    const {proofServer}=await import('./delivery-proof.js');
    const proof=proofServer(store,()=>registry);
    listeners.push(proof);
    await new Promise((resolve,reject)=>{
      proof.once('error',reject);
      proof.listen({path},resolve);
    });
    chmodSync(path,0o660);
  }
  await listen(LOOPBACK);
  if (extraBind) await listen(extraBind, true);
  if (workerSocket) await bind(workerSocket.server,wsSettings.port,wsSettings.address);
  if (process.env.RUNTIME_DIRECTORY) {
    stopWatching=watchRegistry(process.env.RUNTIME_DIRECTORY, next => { registry=next; workerSocket?.notify(); });
  }
} catch (error) {
  console.error('HookHub failed to listen (%s)', error.code ?? 'listen-error');
  await close();
  process.exitCode = 1;
}
if (!closing) {
  console.log('HookHub listening on loopback port %d', port);
  if (extraBind) console.log('HookHub webhook-only listener at %s:%d', extraBind, port);
  if (wsSettings) console.log('HookHub worker WebSocket listener at %s:%d',wsSettings.address,wsSettings.port);
  for (const signal of ['SIGTERM','SIGINT']) process.once(signal, () => { void close(); });
}
