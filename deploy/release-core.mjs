import { chmodSync, lstatSync, mkdtempSync, readlinkSync, renameSync, rmSync, symlinkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { readRevision, SHA } from '../src/revision.js';

export function assertSHA(value) {
  if (typeof value !== 'string' || !SHA.test(value)) throw new Error('Specify an exact 40-character lowercase commit SHA.');
  return value;
}

export function validateRelease(root, sha) {
  assertSHA(sha);
  const path = join(root, 'releases', sha);
  const manifest = join(path, '.hookhub-release.json');
  if (!lstatSync(path).isDirectory() || !lstatSync(manifest).isFile() || readRevision(manifest) !== sha)
    throw new Error('Release manifest does not match its immutable directory.');
  return path;
}

export function currentRevision(root) {
  const pointer = join(root, 'current');
  let target;
  try { target = readlinkSync(pointer); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error('current must be a HookHub release symlink, not a directory or file.');
  }
  const match = /^releases\/([a-f0-9]{40})$/.exec(target);
  if (!match) throw new Error('current points outside the HookHub release layout.');
  validateRelease(root, match[1]);
  return match[1];
}

function point(root, sha) {
  if (sha === null) { unlinkSync(join(root,'current')); return; }
  validateRelease(root, sha);
  const scratch = mkdtempSync(join(root,'.switch-'));
  try {
    chmodSync(scratch, 0o700);
    const pending = join(scratch, 'current');
    symlinkSync('releases/' + sha, pending);
    renameSync(pending, join(root, 'current'));
  } finally { rmSync(scratch,{recursive:true,force:true}); }
}

export async function activate({ root, target, restart, waitHealthy, stop, ingress }) {
  validateRelease(root, target);
  const previous = currentRevision(root);
  let switched=false;
  try {
    if (ingress?.prepare) await ingress.prepare();
    point(root,target);
    switched=true;
    await restart();
    await waitHealthy(target);
    if (ingress) await ingress.apply(target);
    return { current:target, previous };
  } catch (error) {
    const failures=[];
    try {
      if (switched) {
        point(root, previous);
        if (previous === null) await stop();
        else {
          await restart();
          await waitHealthy(previous);
        }
      }
    } catch (e) { failures.push(e); }
    try { if (ingress) await ingress.restore(previous); } catch (e) { failures.push(e); }
    if(failures.length)
      throw new Error('Activation failed and recovery was not verified; inspect HookHub, current and Nginx.',{cause:failures[0]});
    if (!switched) throw new Error('Preflight failed; HookHub was not restarted or switched.',{cause:error});
    throw new Error(previous ? 'Activation failed; previous revision was restored and verified: ' + previous :
      'Initial activation failed; removed current and stopped HookHub. Restore the legacy unit manually if migrating.', {cause:error});
  }
}
