import { randomUUID } from 'node:crypto';
import { constants, lstatSync, openSync, closeSync, readFileSync, realpathSync, writeFileSync,
  fsyncSync, linkSync, unlinkSync, fstatSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

const identifier = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const number = value => Number.isSafeInteger(value) && value > 0;

function workerConnection(env, fetcher) {
  const base=new URL(env.HOOKHUB_URL || 'http://127.0.0.1:3192');
  const {HOOKHUB_WORKER:id,HOOKHUB_WORKER_TOKEN:token}=env;
  if ((base.protocol!=='https:' && !(base.protocol==='http:' && base.hostname==='127.0.0.1')) ||
      base.username || base.password || base.pathname!=='/' || base.search || base.hash ||
      typeof id!=='string' || !identifier.test(id) || !/^[a-f0-9]{64}$/.test(token))
    throw new Error('Set a valid Hub origin, worker ID and worker token.');
  return (action, data)=>fetcher(new URL('/v1/workers/'+id+'/'+action,base),{
    method:'POST', redirect:'error', signal:AbortSignal.timeout(8000),
    headers:{authorization:'Bearer '+token,'content-type':'application/json'},
    body:JSON.stringify(data),
  });
}

async function publicJSON(path, fetcher, allowMissing=false) {
  const response=await fetcher(new URL(path,'https://api.github.com'),{
    headers:{accept:'application/vnd.github+json'},redirect:'error',signal:AbortSignal.timeout(8000),
  });
  if (response.status===404 && allowMissing) return null;
  if (!response.ok) throw new Error('GitHub public read failed; check repository visibility and rate limits.');
  return response.json();
}

function checkTaskDirectory(path) {
  if (!isAbsolute(path) || realpathSync(path)!==resolve(path)) throw new Error('Use an absolute task directory without symlinks.');
  const info=lstatSync(path), uid=process.getuid?.();
  if (!info.isDirectory() || (uid!==undefined && (info.uid!==uid || (info.mode&0o077))))
    throw new Error('Use a private task directory you own.');
}

function saveTask(path, task) {
  const temp=path+'.'+randomUUID()+'.tmp';
  const fd=openSync(temp,'wx',0o600);
  try {
    writeFileSync(fd,JSON.stringify(task,null,2)+'\n');
    fsyncSync(fd);
    try { linkSync(temp,path); }
    catch (error) {
      if (error.code!=='EEXIST') throw error;
      // Reuse only the same handoff. If the text changed, require a human
      // to resolve the older file instead of silently starting from it.
      const previous=openSync(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
      try {
        const info=fstatSync(previous),uid=process.getuid?.();
        if (!info.isFile() || info.size>512*1024 || (uid!==undefined && (info.uid!==uid || (info.mode&0o077))))
          throw new Error('Existing handoff is not a private file.');
        const old=JSON.parse(readFileSync(previous,'utf8'));
        if (old.signalId!==task.signalId || old.repositoryId!==task.repositoryId ||
            old.repository!==task.repository || old.issue!==task.issue || old.githubUpdatedAt!==task.githubUpdatedAt)
          throw new Error('Existing handoff differs from the current Issue; review it before starting development.');
      } finally { closeSync(previous); }
    }
    if (process.platform!=='win32') {
      const dir=openSync(dirname(path),'r');
      try { fsyncSync(dir); } finally { closeSync(dir); }
    }
  } finally {
    closeSync(fd);
    unlinkSync(temp);
  }
}

// Local, manual pull. No review dispatch, clone/push, shell invocation, or
// transfer of the worker token to GitHub or a coding model.
export async function takeIssue(repo, directory, readyLabel='可开发',
    {env=process.env,fetcher=fetch,githubFetch=fetch}={}) {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/.test(repo) ||
      ['.','..'].includes(repo.split('/')[1]) || !readyLabel.trim())
    throw new Error('Use an explicit GitHub owner/repository and non-empty ready label.');
  checkTaskDirectory(directory);
  const call=workerConnection(env,fetcher);
  const github=await publicJSON('/repos/'+repo,githubFetch);
  if (!number(github.id) || github.private!==false || github.full_name?.toLowerCase()!==repo.toLowerCase())
    throw new Error('Only the selected public GitHub repository can be checked without a GitHub credential.');
  const response=await call('claim',{kind:'issue-ready-signal'});
  if (response.status===204) return {status:'empty'};
  if (response.status!==200) throw new Error('HookHub did not grant a lease.');
  const job=await response.json();
  if (!number(job.id) || typeof job.lease!=='string' || !/^[a-f0-9-]{36}$/.test(job.lease))
    throw new Error('HookHub returned an invalid lease.');
  const acknowledge=async outcome=>{
    const result=await call('ack',{id:job.id,lease:job.lease,outcome});
    if (!result.ok) throw new Error('HookHub did not confirm the receipt; do not start development.');
  };
  let result;
  try {
    const event=job.signal;
    if (event?.kind!=='issue-ready-signal' || event.repositoryId!==github.id || !number(event.issue))
      throw new Error('Worker lease is not an Issue for the selected repository.');
    const n=event.issue;
    const issue=await publicJSON('/repos/'+repo+'/issues/'+n,githubFetch,true);
    if (!issue || issue.number!==n || issue.state!=='open' || issue.pull_request ||
        !Array.isArray(issue.labels) || !issue.labels.some(label=>label?.name===readyLabel)) {
      result={status:'skipped',repository:github.full_name,issue:n,reason:'Issue unavailable or no longer ready'};
    } else {
      const file=join(directory,'hookhub-'+github.id+'-'+job.id+'.json');
      saveTask(file,{signalId:job.id,repository:github.full_name,repositoryId:github.id,issue:n,
        url:'https://github.com/'+github.full_name+'/issues/'+n,githubUpdatedAt:issue.updated_at??null,
        verifiedAt:new Date().toISOString(),title:issue.title??'',body:issue.body??''});
      result={status:'ready',repository:github.full_name,issue:n,file};
    }
  } catch (error) {
    try { await acknowledge('retry'); } catch { /* Leave the lease to expire. */ }
    throw error;
  }
  await acknowledge('done');
  return result;
}
