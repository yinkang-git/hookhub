import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { importApprovedSource, releaseArgs } from '../deploy/release-source.mjs';

test('a real offline bundle admits only the verified main first-parent history',t=>{
  const dir=mkdtempSync(join(tmpdir(),'hookhub-source-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const git=(...args)=>execFileSync('git',['-C',dir,...args],{encoding:'utf8',stdio:['ignore','pipe','pipe'],
    env:{PATH:process.env.PATH,HOME:dir,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_ALLOW_PROTOCOL:'file'}});
  git('init','-q','-b','main');
  git('config','user.name','Fixture');
  git('config','user.email','fixture@example.com');
  const sha=()=>git('rev-parse','HEAD').trim();
  writeFileSync(join(dir,'fixture'),'seed');
  git('add','fixture');git('commit','-qm','seed');const ancestral=sha();
  git('switch','-qc','feature');
  writeFileSync(join(dir,'fixture'),'feature');
  git('commit','-qam','feature');const feature=sha();
  git('switch','-q','main');
  git('merge','-q','--no-ff','-m','merge','feature');const main=sha();
  git('update-ref','refs/remotes/origin/main',main);
  const bundle=join(dir,'release.bundle');
  git('bundle','create',bundle,'refs/remotes/origin/main');
  git('init','-q','--bare','destination');
  const importGit=(args)=>git('--git-dir='+join(dir,'destination'),...args);
  assert.doesNotThrow(()=>importApprovedSource(importGit,{bundle,main},ancestral));
  assert.doesNotThrow(()=>importApprovedSource(importGit,{bundle,main},main));
  assert.throws(()=>importApprovedSource(importGit,{bundle,main},feature),/first-parent/);
  assert.throws(()=>importApprovedSource(importGit,{bundle,main:ancestral},ancestral),/reviewed/);
  assert.deepEqual(releaseArgs(['prepare',ancestral,'--bundle',bundle,'--main-sha',main]).source,{bundle,main});
  assert.throws(()=>releaseArgs(['rollback',ancestral,'--bundle',bundle,'--main-sha',main]));
  assert.throws(()=>releaseArgs(['prepare',ancestral,'--bundle','relative','--main-sha',main]));
});
