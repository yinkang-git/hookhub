import { createPrivateKey, sign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { closeSync, constants, fstatSync, mkdtempSync, openSync, readFileSync,
  renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { assertGithubRepository } from './github-webhook.js';

const credentialName='hookhub-github-app';
const validId=value=>Number.isSafeInteger(value) && value>0;

function rsaKey(pem) {
  try {
    const key=createPrivateKey(pem);
    if (key.asymmetricKeyType==='rsa' && key.asymmetricKeyDetails.modulusLength>=2048) return key;
  } catch { /* Do not include PEM material in errors. */ }
  throw new Error('Provide an unencrypted GitHub App RSA private key of at least 2048 bits.');
}

function crypt(mode, data) {
  const args=mode==='encrypt'?
    ['--with-key=host','--name='+credentialName,'encrypt','-','-']:
    ['--name='+credentialName,'decrypt','-','-'];
  const result=spawnSync('/usr/bin/systemd-creds',args,{
    input:data,timeout:15_000,maxBuffer:128*1024,env:{PATH:'/usr/bin:/bin',LANG:'C'},
  });
  if (result.error || result.status!==0) throw new Error('systemd-creds could not '+mode+' the host-bound GitHub App credential.');
  return result.stdout;
}

export function saveAppCredential(path,appId,pem,{crypto=crypt}={}) {
  if (!validId(appId)) throw new Error('Provide a numeric GitHub App ID.');
  rsaKey(pem);
  // Encrypt before writing anything. Never create a temporary plaintext file.
  const bytes=crypto('encrypt',Buffer.from(JSON.stringify({appId,pem})));
  const dir=mkdtempSync(join(dirname(path),'.hookhub-app-'));
  try {
    const temp=join(dir,'credential');
    writeFileSync(temp,bytes,{mode:0o600,flag:'wx'});
    renameSync(temp,path);
  } finally { rmSync(dir,{recursive:true,force:true}); }
}

export function loadAppCredential(path,{crypto=crypt,owner=0}={}) {
  let fd;
  try { fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK); }
  catch(error) { if(error.code==='ENOENT')return null; throw error; }
  try {
    const protectedFile=fstatSync(fd);
    if (!protectedFile.isFile() || protectedFile.uid!==owner || (protectedFile.mode&0o077) ||
        protectedFile.size<1 || protectedFile.size>128*1024)
      throw new Error('GitHub App credential must be a private administrator-owned file.');
    const data=crypto('decrypt',readFileSync(fd));
    let parsed;
    try { parsed=JSON.parse(data.toString('utf8')); }
    catch { throw new Error('Invalid encrypted GitHub App credential.'); }
    if (!validId(parsed?.appId)) throw new Error('Invalid encrypted GitHub App credential.');
    return {appId:parsed.appId,key:rsaKey(parsed.pem)};
  } finally { closeSync(fd); }
}

export function appJWT(app,now) {
  const encode=x=>Buffer.from(JSON.stringify(x)).toString('base64url');
  const data=encode({alg:'RS256',typ:'JWT'})+'.'+encode({iss:String(app.appId),iat:now-60,exp:now+480});
  return data+'.'+sign('RSA-SHA256',Buffer.from(data),app.key).toString('base64url');
}

const webhookOnly=permissions=>permissions?.webhooks==='write' &&
  Object.entries(permissions).every(([key,level])=>key==='webhooks' || (key==='metadata' && level==='read'));

export async function verifyAppIdentity(appId,pem,{fetcher=fetch,clock=Date.now}={}) {
  if (!validId(appId)) throw new Error('Provide a numeric GitHub App ID.');
  const jwt=appJWT({appId,key:rsaKey(pem)},Math.floor(clock()/1000));
  const response=await fetcher(new URL('/app','https://api.github.com'),{
    redirect:'error',signal:AbortSignal.timeout(8000),
    headers:{accept:'application/vnd.github+json',authorization:'Bearer '+jwt},
  });
  if (!response.ok) throw new Error('GitHub rejected the App key or ID (HTTP '+response.status+').');
  const app=await response.json();
  if (app.id!==appId || !webhookOnly(app.permissions))
    throw new Error('Use the designated GitHub App with Webhooks write and no other write permissions.');
}

export async function installationToken(app,repository,repositoryId,{fetcher=fetch,clock=Date.now}={}) {
  assertGithubRepository(repository);
  if (repositoryId!==null && !validId(repositoryId)) throw new Error('Invalid target GitHub repository ID.');
  const now=Math.floor(clock()/1000),jwt=appJWT(app,now);
  async function api(path,body) {
    const response=await fetcher(new URL(path,'https://api.github.com'),{
      method:body?'POST':'GET',redirect:'error',signal:AbortSignal.timeout(8000),
      headers:{accept:'application/vnd.github+json',authorization:'Bearer '+jwt,
        ...(body?{'content-type':'application/json'}:{})},
      ...(body?{body:JSON.stringify(body)}:{}),
    });
    if (!response.ok) throw new Error('GitHub App authentication failed (HTTP '+response.status+'). Check installation and webhook permissions.');
    return response.json();
  }
  const installation=await api('/repos/'+repository+'/installation');
  if (!validId(installation.id) || installation.app_id!==app.appId ||
      installation.suspended_at || !webhookOnly(installation.permissions))
    throw new Error('Install a GitHub App with Webhooks write access on the selected repository.');
  const access=await api('/app/installations/'+installation.id+'/access_tokens',{
    ...(repositoryId===null?{repositories:[repository.split('/')[1]]}:{repository_ids:[repositoryId]}),
    permissions:{webhooks:'write'},
  });
  const expiry=Date.parse(access.expires_at)/1000;
  if (!/^[A-Za-z0-9_]{15,512}$/.test(access.token) || !webhookOnly(access.permissions) ||
      !Number.isFinite(expiry) || expiry<=now || expiry>now+3660)
    throw new Error('GitHub did not return the expected short-lived webhook-only token.');
  if (access.repositories && (!Array.isArray(access.repositories) || access.repositories.length!==1 ||
      (repositoryId===null ? access.repositories[0]?.full_name?.toLowerCase()!==repository.toLowerCase() :
        access.repositories[0]?.id!==repositoryId)))
    throw new Error('GitHub did not scope the token to the requested repository.');
  return access.token;
}
