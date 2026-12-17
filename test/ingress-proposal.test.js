import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,rmSync,symlinkSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installApprovedIngress,proposalArgs,readProposal } from '../deploy/ingress-proposal.mjs';

const config={domain:'hooks.example.com',container:'proxy',configDir:'/srv/example/conf.d',
  cert:'/certs/fullchain.pem',key:'/certs/privkey.pem',upstreamIp:'172.18.0.1',upstreamPort:3192,repoKeys:['demo']};
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'hookhub-proposal-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,'candidate.json');writeFileSync(path,JSON.stringify(config),{mode:0o600});
  return {dir,path};
}
test('unprivileged preview, approved bytes and private root install shape', t=>{
  const {dir,path}=fixture(t);
  const p=readProposal(path,3192);
  assert.deepEqual(p.config,config);
  assert.equal(p.digest,createHash('sha256').update(readFileSync(path)).digest('hex'));
  assert.deepEqual(proposalArgs('deploy',['--ingress',path,'--config-sha256',p.digest]),{path,digest:p.digest});
  assert.throws(()=>proposalArgs('rollback',['--ingress',path,'--config-sha256',p.digest]));
  const target=join(dir,'runtime');mkdirSync(target);
  const dest=join(target,'ingress.json');
  writeFileSync(dest,'previous configuration',{mode:0o600});
  const validated=readProposal(path,3192,p.digest);
  // Deployment hands the validated copy to installation without re-reading the operator's file.
  writeFileSync(path, JSON.stringify({...config,domain:'changed.example.com'}));
  assert.equal(readFileSync(dest,'utf8'),'previous configuration');
  installApprovedIngress(target,validated,process.getuid());
  assert.deepEqual(JSON.parse(readFileSync(dest,'utf8')),config);
  assert.equal(lstatSync(dest).mode&0o777,0o600);
});
test('refuses changed, world-readable, linked, oversized or credential-bearing proposals',t=>{
  const {dir,path}=fixture(t);
  const p=readProposal(path,3192);
  writeFileSync(path,JSON.stringify({...config,domain:'other.example.com'}));
  assert.throws(()=>readProposal(path,3192,p.digest),/changed after review/);
  chmodSync(path,0o644);
  assert.throws(()=>readProposal(path,3192),/0600/);
  chmodSync(path,0o600);
  const link=join(dir,'link');symlinkSync(path,link);
  assert.throws(()=>readProposal(link,3192));
  writeFileSync(path,'x'.repeat(8193));
  assert.throws(()=>readProposal(path,3192),/8 KiB/);
  writeFileSync(path,JSON.stringify({...config,secret:'not a valid field'}));
  assert.throws(()=>readProposal(path,3192),/never put credentials/);
});
