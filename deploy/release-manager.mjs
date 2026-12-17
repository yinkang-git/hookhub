import { spawnSync } from 'node:child_process';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { activate, assertSHA, currentRevision, validateRelease } from './release-core.mjs';
import { STATE_FORMAT } from '../src/revision.js';
import { containerProbeMatches, productionIngress } from './ingress.mjs';
import { installApprovedIngress, proposalArgs, readProposal } from './ingress-proposal.mjs';

const ROOT = '/opt/hookhub';
const RELEASES = join(ROOT, 'releases');
const REMOTE = 'https://github.com/yinkang-git/hookhub.git';
const SERVICE = 'hookhub.service';
const VERIFY_USER = 'hookhub-check';
const BASE_ENV = { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', LANG:'C', GIT_TERMINAL_PROMPT:'0', GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:'/dev/null', GIT_ALLOW_PROTOCOL:'https' };

function run(bin, args, { cwd, input, timeout = 60_000, binary = false, env = BASE_ENV } = {}) {
  const r = spawnSync(bin,args,{cwd,input,env,timeout,maxBuffer:32*1024*1024,encoding:binary?undefined:'utf8' });
  if (r.error || r.status !== 0) {
    if (r.stderr?.length) process.stderr.write(r.stderr);
    throw new Error(bin + ' ' + args[0] + ' failed (' + (r.error?.code || r.status || 'unknown') + ')');
  }
  return r.stdout;
}

function trusted(path, directory) {
  const info=lstatSync(path);
  if ((directory ? !info.isDirectory() : !info.isFile()) || info.uid !== 0 || (info.mode & 0o022) || realpathSync(path)!==path)
    throw new Error('Expected a root-owned location, without symlinks or group/other write access: ' + path);
}

function rootTree(path) {
  trusted(path,true);
  for (const entry of readdirSync(path,{withFileTypes:true})) {
    const child=join(path,entry.name);
    if (entry.isDirectory()) rootTree(child);
    else trusted(child,false);
  }
}

function ensureInstalled(sha) {
  const path=validateRelease(ROOT,sha);
  rootTree(path);
  return path;
}

function stage(sha) {
  const gitDir = mkdtempSync('/var/tmp/hookhub-git-');
  let staging, verifier;
  try {
    const workEnv={...BASE_ENV,HOME:gitDir};
    run('/usr/bin/git',['init','--bare','--quiet',gitDir],{env:workEnv});
    const git=(args,options={})=>run('/usr/bin/git',['--git-dir='+gitDir,...args],{env:workEnv,...options});
    git(['fetch','--quiet','--no-tags',REMOTE,'+refs/heads/main:refs/remotes/origin/main'],{timeout:120_000});
    if (git(['rev-parse','--verify',sha+'^{commit}']).trim()!==sha) throw new Error('Not the exact requested commit.');
    if (!git(['rev-list','--first-parent','refs/remotes/origin/main']).split('\n').includes(sha))
      throw new Error('The SHA is not a deployment revision in the first-parent history of origin/main.');
    const existing = join(RELEASES,sha);
    try { lstatSync(existing); return ensureInstalled(sha); }
    catch (error) { if (error.code!=='ENOENT') throw error; }
    const entries=git(['ls-tree','-rz','--full-tree',sha]).split('\0').filter(Boolean);
    if (!entries.length || entries.some(line=> !/^100(?:644|755) blob [a-f0-9]{40}\t/.test(line) ||
        line.endsWith('\t.hookhub-release.json')))
      throw new Error('Release source must contain regular tracked files and no generated release manifest.');
    staging=mkdtempSync(join(RELEASES,'.stage-'));
    chmodSync(staging,0o755);
    const tar=git(['archive','--format=tar',sha],{binary:true});
    run('/usr/bin/tar',['--extract','--no-same-owner','--no-same-permissions','-C',staging],{input:tar});
    if (readFileSync(join(staging,'deploy','state-format'),'utf8').trim()!==STATE_FORMAT)
      throw new Error('Unsupported SQLite state format; requires an explicit migration and rollback plan.');
    if (run('/usr/bin/id',['-u',VERIFY_USER]).trim()==='0' || run('/usr/bin/id',['-gn',VERIFY_USER]).trim()!==VERIFY_USER ||
        run('/usr/bin/id',['-Gn',VERIFY_USER]).trim()!==VERIFY_USER)
      throw new Error('hookhub-check must be a dedicated nonroot verifier with only its own group.');
    verifier=mkdtempSync('/var/tmp/hookhub-check-');
    run('/usr/bin/chown',[VERIFY_USER+':'+VERIFY_USER,verifier]);
    const testEnv={...BASE_ENV,HOME:verifier,TMPDIR:verifier};
    const output=run('/usr/sbin/runuser',['-u',VERIFY_USER,'--','/usr/bin/env','-i',
      ...Object.entries(testEnv).map(([k,v])=>k+'='+v),process.execPath,'--test'],
      {cwd:staging,timeout:120_000});
    process.stdout.write(output);
    rootTree(staging);
    writeFileSync(join(staging,'.hookhub-release.json'), JSON.stringify({revision:sha,stateFormat:STATE_FORMAT})+'\n',{flag:'wx',mode:0o444});
    renameSync(staging,existing);
    staging=null;
    return ensureInstalled(sha);
  } finally {
    if (staging) rmSync(staging,{recursive:true,force:true});
    if (verifier) rmSync(verifier,{recursive:true,force:true});
    rmSync(gitDir,{recursive:true,force:true});
  }
}

function readIngress() {
  const path='/etc/hookhub/ingress.json';
  trusted('/etc/hookhub',true);
  trusted(path,false);
  if((lstatSync(path).mode&0o077)!==0) throw new Error('ingress.json must be root-only (0600).');
  try { return JSON.parse(readFileSync(path,'utf8')); }
  catch { throw new Error('Invalid ingress.json'); }
}

function runNginx(bin,args) {
  const r=spawnSync(bin,args,{env:BASE_ENV,timeout:15_000,encoding:'utf8',maxBuffer:8*1024*1024});
  if (r.error||r.status!==0||(/nginx/.test(args.join(' ')) && /conflicting server name/i.test(r.stderr??'')))
    throw new Error('Nginx or Docker command failed. Verify the target container and its configuration on the host.');
  return r.stdout;
}

function probeUpstream(container,ip,port,key) {
  const r=spawnSync('/usr/bin/docker',['exec',container,'wget','-Y','off','-S','-O','/dev/null','-T','4',
    '--post-data={}','http://'+ip+':'+port+'/webhooks/'+key],
    {env:BASE_ENV,timeout:6000,encoding:'utf8',maxBuffer:65536});
  if (!containerProbeMatches(r))
    throw new Error('The Nginx container must receive a direct 401 from the HookHub webhook upstream.');
}

async function waitHealthy(sha,port) {
  const deadline=Date.now()+20_000;
  do {
    try {
      const res=await fetch('http://127.0.0.1:'+port+'/healthz',{redirect:'error',signal:AbortSignal.timeout(1000)});
      if (res.ok) {
        const body=await res.json();
        if (body.ok===true && body.revision===sha) {
          run('/usr/bin/systemctl',['is-active','--quiet',SERVICE]);
          return;
        }
      }
    } catch { /* Require the target's response, not any 200. */ }
    await sleep(250);
  } while (Date.now()<deadline);
  throw new Error('HookHub did not report healthy for the exact requested revision.');
}

try {
  if (process.getuid?.()!==0) throw new Error('Run the deployment manager as root from the trusted wrapper.');
  const [action,input,portArg='3192',...other]=process.argv.slice(2);
  if (!['prepare','deploy','rollback'].includes(action))
    throw new Error('Usage: hookhub-release prepare|deploy|rollback <full-sha> [health-port]');
  const sha=assertSHA(input), port=Number(portArg);
  if (!/^\d{4,5}$/.test(portArg) || !Number.isInteger(port) || port<1024 || port>65535)
    throw new Error('Invalid loopback health port');
  const approval=proposalArgs(action,other);
  const proposal=approval && readProposal(approval.path,port,approval.digest);
  trusted('/opt',true);
  trusted(ROOT,true);
  mkdirSync(RELEASES,{recursive:true,mode:0o755});
  trusted(RELEASES,true);
  if (action==='prepare') {
    stage(sha);
    console.log('Prepared %s; current and all services unchanged.',sha);
  } else {
    if (run('/usr/bin/systemctl',['show','--property=WorkingDirectory','--value',SERVICE]).trim()!==join(ROOT,'current'))
      throw new Error('Install and daemon-reload the versioned HookHub unit first; no activation attempted.');
    const previous=currentRevision(ROOT);
    if (previous) ensureInstalled(previous);
    if (action==='rollback' && !previous) throw new Error('No versioned current; use the documented one-time migration recovery.');
    const candidate=action==='deploy'?stage(sha):ensureInstalled(sha);
    if (readFileSync(join(candidate,'deploy','ingress-format'),'utf8').trim()!=='1')
      throw new Error('This version does not support the production HTTPS deployment protocol.');
    if(proposal)trusted('/etc/hookhub',true);
    const nginx=await productionIngress({docker:'/usr/bin/docker',run:runNginx,probeUpstream,config:proposal?proposal.config:readIngress(),port,verifyExisting:Boolean(previous)});
    const ingress=proposal?{
      prepare:nginx.prepare,
      async apply(revision) {
        await nginx.apply(revision);
        installApprovedIngress('/etc/hookhub',proposal);
      },
      restore:nginx.restore,
    }:nginx;
    const result=await activate({root:ROOT,target:sha,ingress,
      restart:()=>run('/usr/bin/systemctl',['restart',SERVICE]),
      stop:()=>run('/usr/bin/systemctl',['stop',SERVICE]),
      waitHealthy:revision=>waitHealthy(revision,port),
    });
    console.log('%s verified on loopback and public HTTPS at %s (previous: %s)',SERVICE,result.current,result.previous??'none');
  }
} catch (error) {
  console.error(error.message);
  if (error.cause) console.error('Detail: %s',error.cause.message);
  process.exitCode=1;
}
