#!/usr/bin/env node
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { applyRegistry, MAX_REGISTRY_BYTES } from './runtime-registry.js';
import { loadRegistry } from './hub.js';
import { takeIssue } from './take-task.js';

const usage = `hookhubctl repo add <key> <github-repo-id> <maintainer-id> <https-origin> [ready-label]
hookhubctl worker add <id> <repo-key>
hookhubctl queue <repo-key> [issue:<number>|pr:<number>|delivery:<id>]
hookhubctl task take <owner/repo> <absolute-task-dir> [ready-label]
hookhubctl reload`;
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const uid = process.getuid?.();
const configPath = process.env.HOOKHUB_CONFIG || '/etc/hookhub/hub.json';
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

async function changeConfig(change, create=false) {
  checkConfigPath();
  const lock=configPath+'.lock';
  // Fail if another editor is active. Keep the lock through the reload so
  // two invocations cannot apply fresh registries in reverse order.
  mkdirSync(lock,{mode:0o700});
  try {
    const config=readConfig(create);
    const result=change?.(config) ?? {};
    loadRegistry(config);
    const bytes=serialize(config);
    if (change) {
      const next=join(lock,'hub.json');
      writeFileSync(next,bytes,{mode:0o600,flag:'wx'});
      renameSync(next,configPath);
    }
    let activation;
    try { activation=await applyRegistry(runtime,bytes); }
    catch { activation='pending: reload not confirmed'; }
    if (activation!=='active') process.exitCode=2;
    return {...result,activation};
  } finally { rmSync(lock,{recursive:true,force:true}); }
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

async function run(args) {
  const [command,action,...values]=args;
  if (!command || (command==='--help' && !action)) { console.log(usage); return; }
  let result;
  if (command==='repo' && action==='add' && values.length>=4 && values.length<=5) {
    const [key,rawId,rawMaintainer,origin,readyLabel='可开发']=values;
    if (!idPattern.test(key) || !readyLabel.trim()) throw new Error('Invalid repository key or ready label.');
    const id=decimal(rawId), maintainer=decimal(rawMaintainer), url=webhookURL(origin,key);
    result=await changeConfig(config => {
      const secret=randomBytes(32).toString('hex');
      config.repositories.push({id,key,secret,readyLabel,maintainers:[maintainer]});
      return {repository:key,url,secret,events:['issues','pull_request_review']};
    },true);
  } else if (command==='worker' && action==='add' && values.length===2) {
    const [id,repo]=values;
    result=await changeConfig(config => {
      const token=randomBytes(32).toString('hex');
      const tokenHash=createHash('sha256').update(token).digest('hex');
      config.workers.push({id,repo,tokenHash});
      return {worker:id,repository:repo,token};
    });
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
