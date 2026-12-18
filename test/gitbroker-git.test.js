import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {run,makePack,unpack,validate} from '../broker/git.js';

test('real Git round trip, unrelated base and protected path rejected even if reverted',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'broker-roundtrip-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const bare=join(dir,'copy.git');
  await run(dir,['init','--template=','.']);
  await run(dir,['init','--bare',bare]);
  async function commit(file){
    writeFileSync(join(dir,file),'hello');
    await run(dir,['add',file]);
    await run(dir,['-c','user.name=Test','-c','user.email=test@example.org','commit','-m','test']);
    return (await run(dir,['rev-parse','HEAD'])).toString().trim();
  }
  const base=await commit('one');
  await unpack(bare,await makePack(dir,base));
  const head=await commit('two');
  await unpack(bare,await makePack(dir,head,base));
  await validate(bare,base,head);
  await assert.rejects(validate(bare,head,base));
  mkdirSync(join(dir,'.github'));
  await commit('.github/blocked');
  await run(dir,['rm','.github/blocked']);
  const last=await commit('three');
  await assert.rejects(validate(dir,base,last),/forbidden-path/);
});
