#!/usr/bin/env node
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { applyRegistry, awaitRotationPing, MAX_REGISTRY_BYTES } from './runtime-registry.js';
import { loadRegistry, wsRepositories } from './hub.js';
import { takeIssue } from './take-task.js';
import { githubWebhookAdmin } from './github-webhook.js';
import { installationToken, loadAppCredential, saveAppCredential, verifyAppIdentity } from './github-app.js';
import { rotateWebhook } from './rotate-webhook.js';
import { resolveGithubIdentity } from './github-discovery.js';

const usage = `hookhubctl repo add <key> <github-repo-id> <maintainer-id> <https-origin> [ready-label] [--github <owner/repo>]
hookhubctl repo hook <key> <owner/repo> <https-origin>
hookhubctl repo rotate <key> <owner/repo> <https-origin>
hookhubctl repo pause|resume <key>
hookhubctl worker add <id> <repo-key>
hookhubctl worker rotate|revoke <id>
hookhubctl worker subscriptions <id> <repo-key>...  (use - to turn off WebSocket access)
hookhubctl auth app-set <numeric-app-id>
hookhubctl auth status
hookhubctl resolve <owner/repo> <maintainer-login>
hookhubctl queue <repo-key> [issue:<number>|pr:<number>|delivery:<id>]
hookhubctl task take <owner/repo> <absolute-task-dir> [ready-label]
hookhubctl reload`;
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const uid = process.getuid?.();
const configPath = process.env.HOOKHUB_CONFIG || '/etc/hookhub/hub.json';
const appPath = join(dirname(configPath),'github-app.cred');
const statePath = process.env.HOOKHUB_STATE || '/var/lib/hookhub/hub.sqlite';
const runtime = process.env.HOOKHUB_CTL_RUNTIME || '/run/hookhub';

function decimal(raw) {
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(Number(raw)))
    throw new Error('Use a positive numeric GitHub ID or number.');
  return Number(raw);
}

function checkConfigPath() {
  if (uid===undefined) throw new Error('Run server configuration commands on the Linux host.');
  if (!isAbsolute(configPath) || normalize(configPath)!==configPath || realpathSync(dirname(configPath))!==dirname(configPath))
    throw new Error('Use an absolute configuration path without symlinks.');
  const parent=lstatSync(dirname(configPath));
  if (!parent.isDirectory() || parent.uid!==uid || (parent.mode&0o022))
    throw new Error('Configuration directory must be owned by the caller and not group/other writable.');
}

function readConfig(create) {
  let fd;
  try { fd=openSync(configPath, constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK); }
  catch (error) {
    if (create && error.code==='ENOENT') return {repositories:[],workers:[]};
    throw error;
  }
  try {
    const file=fstatSync(fd);
    if (!file.isFile() || file.uid!==uid || (file.mode&0o077) || file.size>MAX_REGISTRY_BYTES)
      throw new Error('Configuration must be an owned private file, at most 256 KiB.');
    const config=JSON.parse(readFileSync(fd,'utf8'));
    loadRegistry(config);
    return config;
  } finally { closeSync(fd); }
}

function serialize(config) {
  const bytes=Buffer.from(JSON.stringify(config,null,2)+'\n');
  if (bytes.length>MAX_REGISTRY_BYTES) throw new Error('Configuration exceeds the local registry size limit.');
  return bytes;
}

async function withConfigLock(create, run) {
  checkConfigPath();
  const lock=configPath+'.lock';
  // Hold this through hot reloads and remote rotation, preventing a stale
  // invocation from overwriting a newer locally approved secret.
  mkdirSync(lock,{mode:0o700});
  try {
    const config=readConfig(create);
    const activate=async (save=true)=>{
      loadRegistry(config);
      const bytes=serialize(config);
      if (save) {
        const next=join(lock,'hub.json');
        writeFileSync(next,bytes,{mode:0o600,flag:'wx'});
        renameSync(next,configPath);
      }
      try { return await applyRegistry(runtime,bytes); }
      catch { return 'pending: reload not confirmed'; }
    };
    return await run(config,activate);
  } finally { rmSync(lock,{recursive:true,force:true}); }
}

async function changeConfig(change,create=false) {
  return withConfigLock(create,async (config,activate)=>{
    const result=change?.(config) ?? {};
    const activation=await activate(Boolean(change));
    if (activation!=='active') process.exitCode=2;
    return {...result,activation};
  });
}

function webhookURL(origin,key) {
  const url=new URL(origin);
  if (url.protocol!=='https:' || url.username || url.password ||
      url.pathname!=='/' || url.search || url.hash)
    throw new Error('Use an HTTPS origin without a path, query or credentials.');
  return new URL('/webhooks/'+key,url).href;
}

function listQueue(repo, selector) {
  if (uid===undefined) throw new Error('Run queue on the Linux host.');
  if (!idPattern.test(repo)) throw new Error('Invalid repository key.');
  const info=lstatSync(statePath);
  if (!info.isFile() || info.uid!==uid || (info.mode&0o077))
    throw new Error('Run queue as the owner of the private HookHub state file.');
  let filter='', params=[repo];
  if (selector!==undefined) {
    const match=/^(issue|pr|delivery):(.+)$/.exec(selector);
    if (!match) throw new Error('Use issue:<number>, pr:<number> or delivery:<id>.');
    if (match[1]==='delivery') {
      if (!idPattern.test(match[2])) throw new Error('Invalid delivery ID.');
      filter=' AND delivery=?';
      params.push(match[2]);
    } else {
      filter=match[1]==='issue' ? " AND json_extract(signal,'$.issue')=?" : " AND json_extract(signal,'$.pull')=?";
      params.push(decimal(match[2]));
    }
  }
  const db=new DatabaseSync(statePath,{readOnly:true});
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1500;');
    return db.prepare(`SELECT id, delivery, state, attempts, outcome, worker, available_at, expires_at,
        json_extract(signal,'$.kind') AS kind,
        json_extract(signal,'$.issue') AS issue, json_extract(signal,'$.pull') AS pr,
        json_extract(signal,'$.review') AS review
      FROM signals WHERE repo=?${filter} ORDER BY id DESC LIMIT 50`).all(...params);
  } finally { db.close(); }
}

async function readCredential(max, label) {
  if (process.stdin.isTTY) throw new Error('Pipe '+label+' through stdin.');
  const parts=[];
  let size=0;
  for await (const chunk of process.stdin) {
    size+=chunk.length;
    if (size>max) throw new Error('Credential input is too large.');
    parts.push(chunk);
  }
  return Buffer.concat(parts).toString('utf8').trim();
}

async function remoteAdmin(name, id) {
  checkConfigPath();
  const app=uid===0 ? loadAppCredential(appPath) : null;
  const token=app ? await installationToken(app,name,id) :
    await readCredential(1024,'a one-time webhook-management token');
  return githubWebhookAdmin(name,token);
}

function registered(config,key) {
  const entry=config.repositories.find(r=>r.key===key);
  if (!entry) throw new Error('Register this repository first.');
  return entry;
}

async function provisionWebhook(admin, entry, url, result) {
  let webhook;
  if (result.activation!=='active') {
    webhook={status:'pending: activate the local registry before creating the hook'};
  } else {
    try { webhook=await admin.ensure({id:entry.id,secret:entry.secret,url}); }
    catch (error) {
      // The local registration is already saved. Give the operator a clear
      // result and an idempotent retry instead of silently rolling it back.
      process.exitCode=2;
      webhook={status:'not confirmed',reason:error instanceof SyntaxError ?
        'GitHub response could not be verified; check the repository before retrying.' : error.message};
    }
  }
  return {...result,webhook};
}

async function run(args) {
  const [command,action,...values]=args;
  if (!command || (command==='--help' && !action)) { console.log(usage); return; }
  let result;
  if (command==='repo' && action==='add') {
    const position=values.indexOf('--github');
    let remote;
    if (position!==-1) {
      if (position!==values.length-2 || !values[position+1]) throw new Error(usage);
      [,remote]=values.splice(position);
    }
    if (values.length<4 || values.length>5) throw new Error(usage);
    const [key,rawId,rawMaintainer,origin,readyLabel='可开发']=values;
    if (!idPattern.test(key) || !readyLabel.trim()) throw new Error('Invalid repository key or ready label.');
    const id=decimal(rawId), maintainer=decimal(rawMaintainer), url=webhookURL(origin,key);
    const admin=remote ? await remoteAdmin(remote,id) : null;
    if (admin) await admin.verify(id);
    result=await changeConfig(config => {
      const secret=randomBytes(32).toString('hex');
      config.repositories.push({id,key,secret,readyLabel,maintainers:[maintainer]});
      return {repository:key,url,secret,events:['issues','pull_request_review']};
    },true);
    if (admin) {
      const {secret,...withoutSecret}=result;
      result=await provisionWebhook(admin,{id,secret},url,withoutSecret);
    }
  } else if (command==='repo' && action==='hook' && values.length===3) {
    const [key,remote,origin]=values;
    if (!idPattern.test(key)) throw new Error('Invalid repository key.');
    const url=webhookURL(origin,key);
    checkConfigPath();
    const entry=registered(readConfig(false),key);
    const admin=await remoteAdmin(remote,entry.id);
    await admin.verify(entry.id);
    result=await provisionWebhook(admin,entry,url,{repository:key,url,...await changeConfig()});
  } else if (command==='repo' && action==='rotate' && values.length===3) {
    const [key,remote,origin]=values;
    if (!idPattern.test(key)) throw new Error('Invalid repository key.');
    const url=webhookURL(origin,key);
    result=await withConfigLock(false,async (config,activate)=>{
      const entry=registered(config,key);
      const admin=await remoteAdmin(remote,entry.id);
      return rotateWebhook(entry,url,{admin,activate,verifyPing:id=>awaitRotationPing(runtime,id)});
    });
    if (result.status!=='rotated') process.exitCode=2;
  } else if (command==='repo' && ['pause','resume'].includes(action) && values.length===1) {
    const [key]=values;
    result=await changeConfig(config=>{
      const entry=registered(config,key);
      entry.paused=action==='pause';
      return {repository:key,paused:entry.paused};
    });
  } else if (command==='auth' && action==='app-set' && values.length===1) {
    if (uid!==0) throw new Error('Only the server administrator can install the GitHub App credential.');
    checkConfigPath();
    const appId=decimal(values[0]);
    const pem=await readCredential(64*1024,'the GitHub App PEM');
    await verifyAppIdentity(appId,pem);
    saveAppCredential(appPath,appId,pem);
    result={githubAppId:appId,encrypted:true};
  } else if (command==='auth' && action==='status' && !values.length) {
    checkConfigPath();
    const config=readConfig(true);
    const app=uid===0 ? loadAppCredential(appPath) : null;
    result={githubAppId:app?.appId??null,
      repositories:config.repositories.map(r=>({key:r.key,id:r.id,paused:Boolean(r.paused),rotationPending:Boolean(r.rotation)})),
      workers:config.workers.map(w=>({id:w.id,repository:w.repo,wsRepositories:wsRepositories(w),revoked:Boolean(w.revoked)}))};
  } else if (command==='worker' && action==='subscriptions' && values.length>=2) {
    const [id,...keys]=values;
    result=await changeConfig(config=>{
      const worker=config.workers.find(w=>w.id===id && !w.revoked);
      if (!worker) throw new Error('No active worker with this ID.');
      const scope=keys.length===1 && keys[0]==='-' ? [] : keys;
      for (const key of scope) registered(config,key);
      worker.wsRepos=scope;
      return {worker:id,wsRepositories:scope};
    });
  } else if (command==='worker' && ['rotate','revoke'].includes(action) && values.length===1) {
    const [id]=values;
    result=await changeConfig(config=>{
      const worker=config.workers.find(w=>w.id===id);
      if (!worker) throw new Error('No such worker.');
      if (action==='revoke') {
        // Destroy the old verifier too, so rollback to a version that
        // predates revoked=true cannot revive the original token.
        worker.tokenHash=createHash('sha256').update(randomBytes(32)).digest('hex');
        worker.revoked=true;
        return {worker:id,repository:worker.repo,revoked:true};
      }
      if (worker.revoked) throw new Error('Use a new worker ID to enroll a revoked device again.');
      const token=randomBytes(32).toString('hex');
      worker.tokenHash=createHash('sha256').update(token).digest('hex');
      return {worker:id,repository:worker.repo,token};
    });
  } else if (command==='worker' && action==='add' && values.length===2) {
    const [id,repo]=values;
    if (!idPattern.test(id))
      throw new Error('Worker ID must be 1-64 ASCII letters, digits, dots, underscores or hyphens, starting with a letter or digit.');
    result=await changeConfig(config => {
      registered(config,repo);
      const existing=config.workers.find(w=>w.id===id);
      if (existing?.revoked) throw new Error('Worker ID '+id+' was revoked and cannot be reused; choose a new ID.');
      if (existing) throw new Error('Worker ID '+id+' already exists; use worker rotate to issue it a new token.');
      const token=randomBytes(32).toString('hex');
      const tokenHash=createHash('sha256').update(token).digest('hex');
      config.workers.push({id,repo,tokenHash});
      return {worker:id,repository:repo,token};
    });
  } else if (command==='resolve' && action && values.length===1) {
    checkConfigPath();
    result=await resolveGithubIdentity(action,values[0],uid===0?loadAppCredential(appPath):null);
  } else if (command==='queue' && action && values.length<=1) {
    result=listQueue(action,values[0]);
  } else if (command==='task' && action==='take' && values.length>=2 && values.length<=3) {
    result=await takeIssue(...values);
  } else if (command==='reload' && !action) {
    result=await changeConfig();
  } else {
    throw new Error(usage);
  }
  console.log(JSON.stringify(result,null,2));
}

try { await run(process.argv.slice(2)); }
catch (error) {
  // A JSON parse error can contain excerpts of the on-disk credentials.
  console.error(error instanceof SyntaxError ? 'Invalid configuration JSON.' :
    error.code==='EEXIST' ? 'Registry is locked; check that no editor is running.' :
    error.code==='ERR_INVALID_URL' ? 'Provide a valid HTTPS origin.' : error.message);
  process.exitCode=1;
}
