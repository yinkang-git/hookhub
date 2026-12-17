import { randomBytes } from 'node:crypto';

// Caller holds the registry write lock until the operation has completed or
// stopped pending. Persist and activate both keys *before* changing GitHub.
export async function rotateWebhook(entry,url,{admin,activate,verifyPing}) {
  const hookId=await admin.find({id:entry.id,url});
  if (!hookId) throw new Error('No compatible webhook with this URL. Create or fix it before rotating.');
  if (entry.rotation?.hookId!==undefined && entry.rotation.hookId!==hookId)
    throw new Error('A rotation is already pending for a different webhook.');
  entry.rotation ??= {id:randomBytes(16).toString('hex'),hookId,nextSecret:randomBytes(32).toString('hex')};
  const staged=await activate();
  const result={repository:entry.key,hookId};
  if (staged!=='active') return {...result,status:'pending: local overlap not confirmed'};
  try {
    await admin.rotate({id:entry.id,url,hookId,secret:entry.rotation.nextSecret});
    if (!(await verifyPing(entry.rotation.id)))
      return {...result,status:'pending: signed ping not yet confirmed'};
  } catch {
    // The remote update may have succeeded despite the failure. Keep both
    // secrets and retry the same staged value, never switch back blindly.
    return {...result,status:'pending: remote rotation not confirmed; retry the same command'};
  }
  entry.secret=entry.rotation.nextSecret;
  delete entry.rotation;
  if (await activate()!=='active') return {...result,status:'pending: final local activation not confirmed'};
  return {...result,status:'rotated'};
}
