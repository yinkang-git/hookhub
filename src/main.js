import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { openStore } from './store.js';
import { createHub } from './hub.js';

process.umask(0o077);
const configPath = process.env.HOOKHUB_CONFIG ||
  (process.env.CREDENTIALS_DIRECTORY && join(process.env.CREDENTIALS_DIRECTORY, 'hub.json'));
const statePath = process.env.HOOKHUB_STATE || (process.env.STATE_DIRECTORY && join(process.env.STATE_DIRECTORY, 'hub.sqlite'));
const port = Number(process.env.HOOKHUB_PORT || '3192');
if (!configPath || !statePath || !Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Configure the hub, state path and port');
const info = statSync(configPath);
if (!info.isFile() || (info.mode & 0o077)) throw new Error('Configuration must not be accessible to group or others');
const config = (() => { try { return JSON.parse(readFileSync(configPath, 'utf8')); } catch { throw new Error('Invalid configuration JSON'); } })();
const store = openStore(statePath);
const server = createHub({ config, store });
server.listen(port, '127.0.0.1', () => console.log('HookHub listening on loopback port %d', port));
for (const signal of ['SIGTERM','SIGINT']) process.once(signal, () => {
  server.close(() => { store.close(); });
  server.closeIdleConnections();
});
