import { readFileSync } from 'node:fs';

export const SHA = /^[a-f0-9]{40}$/;
export const STATE_FORMAT = '1';

export function readRevision(file = new URL('../.hookhub-release.json', import.meta.url)) {
  let raw;
  try { raw = readFileSync(file, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return null; // Dev and legacy flat installs.
    throw error;
  }
  let data;
  try { data = JSON.parse(raw); }
  catch { throw new Error('Invalid HookHub release manifest'); }
  if (typeof data?.revision !== 'string' || !SHA.test(data.revision) || data.stateFormat !== STATE_FORMAT)
    throw new Error('Invalid HookHub release manifest');
  return data.revision;
}
