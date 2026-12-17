import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, fchownSync, fstatSync, openSync, readFileSync,
  renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { loadRegistry, rotationId } from './hub.js';

export const MAX_REGISTRY_BYTES = 256 * 1024;
const flags = constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function privateFile(path, uid, maxBytes) {
  const fd=openSync(path,flags);
  try {
    const info=fstatSync(fd);
    if (!info.isFile() || info.uid!==uid || (info.mode&0o077) || info.size>maxBytes)
      throw new Error('Invalid private registry or activation file.');
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

// The service reads only its private runtime copy. The root-owned source
// remains private to the administrator and is still handed off by systemd
// on each normal service start. Each request keeps the registry it started with.
export function watchRegistry(directory, useRegistry) {
  const uid=process.getuid();
  let previous;
  function reload() {
    const bytes=privateFile(join(directory,'hub.json'),uid,MAX_REGISTRY_BYTES);
    const digest=hash(bytes);
    if (digest===previous) return;
    const next=loadRegistry(JSON.parse(bytes.toString('utf8')));
    writeFileSync(join(directory,'registry.applied'),digest+'\n',{mode:0o600});
    useRegistry(next);
    previous=digest;
  }
  reload();
  let warned=false;
  const timer=setInterval(() => {
    try { reload(); warned=false; }
    catch {
      if (!warned) console.error('Registry update rejected; check the private runtime configuration.');
      warned=true;
    }
  },500);
  timer.unref();
  return () => clearInterval(timer);
}

export async function applyRegistry(directory, bytes) {
  if (!isAbsolute(directory)) throw new Error('Runtime directory must use an absolute path.');
  let dir;
  try { dir=openSync(directory, flags|constants.O_DIRECTORY); }
  catch (error) {
    if (error.code==='ENOENT') return 'pending: service runtime unavailable';
    throw error;
  }
  try {
    const owner=fstatSync(dir);
    if (owner.mode&0o077) throw new Error('Runtime directory must be private.');
    // Anchor privileged file operations to the already opened directory. Use
    // an exclusive private temp file and never follow a socket/file symlink.
    const base='/proc/self/fd/'+dir;
    const next=join(base,'.registry-'+randomBytes(12).toString('hex'));
    const fd=openSync(next,'wx',0o600);
    try {
      writeFileSync(fd,bytes);
      if (process.getuid()!==owner.uid) fchownSync(fd,owner.uid,owner.gid);
      renameSync(next,join(base,'hub.json'));
    } finally {
      closeSync(fd);
      try { unlinkSync(next); } catch (e) { if (e.code!=='ENOENT') throw e; }
    }
    const target=hash(bytes);
    for (let i=0;i<12;i++) {
      try {
        if (privateFile(join(base,'registry.applied'),owner.uid,65).toString('utf8').trim()===target)
          return 'active';
      } catch (error) { if (error.code!=='ENOENT') throw error; }
      await sleep(250);
    }
    return 'pending: reload not confirmed';
  } finally { closeSync(dir); }
}

export function recordRotationPing(directory,id) {
  if (!rotationId.test(id)) throw new Error('Invalid rotation ID.');
  try { writeFileSync(join(directory,'rotation-'+id),id+'\n',{mode:0o600,flag:'wx'}); }
  catch (error) { if(error.code!=='EEXIST') throw error; }
}

export async function awaitRotationPing(directory,id,waitMs=8000) {
  if (!rotationId.test(id) || !isAbsolute(directory)) throw new Error('Invalid rotation evidence path.');
  const dir=openSync(directory,flags|constants.O_DIRECTORY);
  try {
    const owner=fstatSync(dir);
    if (owner.mode&0o077) throw new Error('Runtime directory must be private.');
    const evidence=join('/proc/self/fd/'+dir,'rotation-'+id);
    const deadline=Date.now()+waitMs;
    do {
      try { return privateFile(evidence,owner.uid,33).toString('utf8')===id+'\n'; }
      catch (error) { if (error.code!=='ENOENT') throw error; }
      await sleep(250);
    } while (Date.now()<deadline);
    return false;
  } finally { closeSync(dir); }
}
