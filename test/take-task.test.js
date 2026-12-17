import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createHub } from '../src/hub.js';
import { openStore } from '../src/store.js';
import { takeIssue } from '../src/take-task.js';

const token='12'.repeat(32);
async function fixture(t) {
  const store=openStore(':memory:');
  const hub=createHub({store,config:{repositories:[
    {id:42,key:'repo',secret:'34'.repeat(32),readyLabel:'可开发',maintainers:[12]},
  ],workers:[{id:'executor',repo:'repo',tokenHash:createHash('sha256').update(token).digest('hex')}]}});
  hub.listen(0,'127.0.0.1'); await once(hub,'listening');
  const directory=mkdtempSync(join(tmpdir(),'hookhub-task-'));
  const env={HOOKHUB_URL:'http://127.0.0.1:'+hub.address().port,HOOKHUB_WORKER:'executor',HOOKHUB_WORKER_TOKEN:token};
  t.after(async()=>{
    await new Promise(resolve=>{hub.close(resolve);hub.closeAllConnections();});
    store.close();
    rmSync(directory,{recursive:true,force:true});
  });
  const put=(n,kind='issue-ready-signal')=>store.enqueue('repo','delivery-'+n,'digest-'+n,{kind,repositoryId:42,issue:n});
  const current=(url,options)=>{
    assert.equal(url.hostname,'api.github.com');
    assert.equal(options.headers.authorization,undefined);
    return Promise.resolve(Response.json(url.pathname.endsWith('/issues/7') ?
      {number:7,state:'open',labels:[{name:'可开发'}],title:'a task',body:'Issue text is data'} :
      url.pathname.endsWith('/issues/8') ? {number:8,state:'closed',labels:[{name:'可开发'}]} :
      {id:42,full_name:'owner/example',private:false}));
  };
  return {store,env,directory,put,current};
}

test('manual intake gets only a live ready Issue, saves a handoff before ack and never sends its token to GitHub',async t=>{
  const {store,env,directory,put,current}=await fixture(t);
  put(6,'review-signal');
  put(8);
  put(7);
  const options={env,githubFetch:current};
  assert.equal((await takeIssue('owner/example',directory,undefined,options)).status,'skipped');
  const task=await takeIssue('owner/example',directory,undefined,options);
  assert.equal(task.status,'ready');
  const body=readFileSync(task.file,'utf8');
  assert.equal(JSON.parse(body).issue,7);
  assert.ok(!body.includes(token));
  assert.equal((await takeIssue('owner/example',directory,undefined,options)).status,'empty');
  assert.equal(store.claim('repo','executor').signal.kind,'review-signal');
});

test('GitHub read failure does not create a handoff or mark the task done',async t=>{
  const {store,env,directory,put,current}=await fixture(t);
  put(7);
  const fail=(url,options)=>url.pathname.endsWith('/issues/7') ?
    Promise.resolve(new Response(null,{status:503})) : current(url,options);
  await assert.rejects(takeIssue('owner/example',directory,undefined,{env,githubFetch:fail}),/GitHub public read failed/);
  assert.deepEqual(readdirSync(directory),[]);
  assert.equal(store.claim('repo','executor'),null); // retry is backed off
});
