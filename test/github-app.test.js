import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCipheriv, createDecipheriv, generateKeyPairSync, randomBytes, verify } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installationToken, loadAppCredential, saveAppCredential, verifyAppIdentity } from '../src/github-app.js';

const {privateKey:key,publicKey}=generateKeyPairSync('rsa',{modulusLength:2048});
const pem=key.export({type:'pkcs8',format:'pem'});
const appId=54, clock=()=>1740000000000, repo='owner/sample';
const token='ghs_fake_test_only_token_payload';
const permissions={webhooks:'write',metadata:'read'};

function verifyRequest(url,opts) {
  assert.equal(url.origin,'https://api.github.com');
  assert.equal(opts.redirect,'error');
  const [h,p,s]=opts.headers.authorization.slice(7).split('.');
  assert.equal(verify('RSA-SHA256',Buffer.from(h+'.'+p),publicKey,Buffer.from(s,'base64url')),true);
  const claims=JSON.parse(Buffer.from(p,'base64url'));
  assert.deepEqual(claims,{iss:String(appId),iat:1740000000-60,exp:1740000000+480});
}

test('App authentication verifies signing identity and mints only one short-lived repository Webhooks token',async()=>{
  const trace=[];
  const fetcher=async(url,opts)=>{
    verifyRequest(url,opts);
    trace.push([url.pathname,opts.method,opts.body?JSON.parse(opts.body):null]);
    if (url.pathname==='/app') return Response.json({id:appId,permissions});
    if (url.pathname.endsWith('/installation')) return Response.json({id:93,app_id:appId,permissions});
    return Response.json({token,permissions,repositories:[{id:42}],expires_at:new Date(clock()+3600000).toISOString()});
  };
  await verifyAppIdentity(appId,pem,{clock,fetcher});
  assert.equal(await installationToken({appId,key},repo,42,{clock,fetcher}),token);
  assert.deepEqual(trace,[
    ['/app',undefined,null],['/repos/owner/sample/installation','GET',null],
    ['/app/installations/93/access_tokens','POST',{repository_ids:[42],permissions:{webhooks:'write'}}],
  ]);
  await assert.rejects(verifyAppIdentity(appId,pem,{clock,fetcher:async()=>{
    return Response.json({id:appId,permissions:{webhooks:'write',contents:'write'}});
  }}),/no other write/);
});

test('refuses overbroad, suspended, or wrong-repository grants',async()=>{
  for(const override of [
    {repositories:[{id:43}]}, {permissions:{webhooks:'write',contents:'write'}},
    {expires_at:new Date(clock()+7200000).toISOString()}, {expires_at:'invalid'},
  ]) await assert.rejects(installationToken({appId,key},repo,42,{clock,fetcher:async url=>
    url.pathname.endsWith('/installation') ? Response.json({id:93,app_id:appId,permissions}) :
      Response.json({token,permissions,expires_at:new Date(clock()+3600000).toISOString(),...override})}));
  await assert.rejects(installationToken({appId,key},repo,42,{clock,fetcher:async()=>
    Response.json({id:93,app_id:appId,suspended_at:'yesterday',permissions})}),/Install a GitHub App/);
});

test('the credential file stores ciphertext only, fails closed on invalid mode, and reconstructs the signer',t=>{
  const dir=mkdtempSync(join(tmpdir(),'hookhub-app-test-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'credential'),master=randomBytes(32),nonce=randomBytes(12);
  // Isolate the file boundary; production calls systemd-creds, not this test codec.
  const crypto=(mode,data)=>{
    if (mode==='encrypt') {
      const cipher=createCipheriv('aes-256-gcm',master,nonce);
      const encrypted=Buffer.concat([cipher.update(data),cipher.final()]);
      return Buffer.concat([cipher.getAuthTag(),encrypted]);
    }
    const decipher=createDecipheriv('aes-256-gcm',master,nonce);
    decipher.setAuthTag(data.subarray(0,16));
    return Buffer.concat([decipher.update(data.subarray(16)),decipher.final()]);
  };
  const owner=process.getuid();
  assert.equal(loadAppCredential(file,{owner,crypto}),null);
  saveAppCredential(file,appId,pem,{crypto});
  assert.equal(statSync(file).mode&0o777,0o600);
  assert.equal(readFileSync(file).includes(Buffer.from('PRIVATE KEY')),false);
  const opened=loadAppCredential(file,{owner,crypto});
  assert.equal(opened.appId,appId);
  assert.equal(opened.key.export({type:'pkcs8',format:'pem'}),pem);
  const publicFile=join(dir,'public');writeFileSync(publicFile,'data',{mode:0o644});
  assert.throws(()=>loadAppCredential(publicFile,{owner,crypto}),/private administrator-owned/);
});
