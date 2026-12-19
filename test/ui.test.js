import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runMenu } from '../src/ui.js';
import { reviewedMain, verifyPlan } from '../src/upgrade-ui.js';
import { releaseArgs } from '../deploy/release-source.mjs';
import { resolveGithubIdentity } from '../src/github-discovery.js';

const current='a'.repeat(40), target='b'.repeat(40);
function ui(responses,controls={}) {
  const output=[],commands=[],prompts=[];
  const ask=async text=>{
    prompts.push(text);
    assert.ok(responses.length,'missing answer to '+text);
    return responses.shift();
  };
  const ctl=async args=>{
    commands.push(args);
    if (args[0]==='auth') return {githubAppId:null,repositories:[],workers:[]};
    if (args[0]==='resolve') return {repository:'Owner/Demo',repositoryId:42,maintainer:'Owner',maintainerId:19};
    if (args[0]==='repo') return {url:'https://hooks.example.test/webhooks/demo',secret:'sample-webhook-secret',activation:'active'};
    if (args[0]==='worker') return {worker:'demo-dev',token:'sample-worker-token',activation:'active'};
    throw new Error('unexpected command');
  };
  return {output,commands,prompts,run:()=>runMenu({ask,write:x=>output.push(x),ctl,prefs:{},remember() {},...controls})};
}

test('hh registration resolves IDs, shows a preview and waits before making changes',async()=>{
  const u=ui(['1','Owner/Demo','','https://hooks.example.test','','','y','0']);
  await u.run();
  assert.deepEqual(u.commands,[
    ['auth','status'],['resolve','Owner/Demo','Owner'],
    ['repo','add','demo','42','19','https://hooks.example.test'],['worker','add','demo-dev','demo'],
  ]);
  assert.ok(!u.prompts.some(x=>x.includes('数字 ID')));
  assert.ok(u.output.some(x=>x.includes('sample-worker-token')));
  const refused=ui(['1','Owner/Demo','','https://hooks.example.test','','','','0']);
  await refused.run();
  assert.deepEqual(refused.commands.map(x=>x[0]),['auth','resolve']);
});

test('SHA upgrade stages for preview, cleans up on cancel, and only deploys on explicit confirmation',async()=>{
  for(const answer of ['','y']){
    const effects=[];
    const u=ui(['6',target,answer,'0'],{upgrade:async sha=>{
      assert.equal(sha,target);effects.push('stage');
      return {previous:current,target,main:target,deploy(){effects.push('deploy');},close(){effects.push('clean');}};
    }});
    await u.run();
    assert.deepEqual(effects,answer?['stage','deploy','clean']:['stage','clean']);
    assert.ok(u.output.some(x=>x.includes(current)&&x.includes(target)));
  }
});

test('upgrade requires a full, first-parent SHA and an independently matching main; release checks the confirmed prior version',async()=>{
  const tip=await reviewedMain(async(url,opts)=>{
    assert.equal(new URL(url).host,'api.github.com');
    assert.equal(opts.redirect,'error');
    return Response.json({ref:'refs/heads/main',object:{type:'commit',sha:target}});
  });
  assert.equal(tip,target);
  assert.doesNotThrow(()=>verifyPlan(current,target,target,target+'\n'+current));
  assert.throws(()=>verifyPlan(current,target,target,target),/第一父链/);
  assert.throws(()=>verifyPlan(current,target,current,target+'\n'+current),/main 已变化/);
  assert.throws(()=>verifyPlan('aaaa',target,target,target));
  assert.equal(releaseArgs(['deploy',target,'--bundle','/safe/bundle','--main-sha',target,
    '--expected-current',current]).expectedCurrent,current);
  assert.throws(()=>releaseArgs(['rollback',target,'--expected-current',current]));
});

test('public and authorized private lookup resolve names; no App token goes to the user endpoint',async()=>{
  const calls=[];
  const fetcher=async(url,o)=>{
    const authorization=o.headers.authorization;
    calls.push([url.pathname,authorization]);
    if(url.pathname==='/users/Kang')return Response.json({id:19,login:'Kang',type:'User'});
    if(url.pathname==='/repos/Owner/Demo' && authorization)return Response.json({id:42,full_name:'Owner/Demo'});
    return new Response(null,{status:404});
  };
  const mint=async(app,repo,id)=>{assert.deepEqual([repo,id],['Owner/Demo',null]);return 'test-token';};
  assert.deepEqual(await resolveGithubIdentity('Owner/Demo','Kang',{}, {fetcher,mint}),{
    repository:'Owner/Demo',repositoryId:42,maintainer:'Kang',maintainerId:19,
  });
  assert.deepEqual(calls,[['/repos/Owner/Demo',undefined],['/repos/Owner/Demo','Bearer test-token'],['/users/Kang',undefined]]);
});

test('queue menu selects from registered repositories so the user need not recall the key',async()=>{
  const calls=[];
  const u=ui(['3','2','issue:12','0'],{ctl:async args=>{
    calls.push(args);
    return args[0]==='auth' ?
      {repositories:[{key:'first'},{key:'second'}],workers:[]} :
      [{id:1,state:'queued',attempts:0,issue:12}];
  }});
  await u.run();
  assert.deepEqual(calls,[['auth','status'],['queue','second','issue:12']]);
  assert.ok(u.output.includes('2  second'));
  assert.ok(u.output.some(x=>x.includes('Issue #12')));
});

test('hh produces a token-free handoff for a new or existing device',async()=>{
  const make=({worker,origin})=>worker+' gets '+origin;
  const added=ui(['1','Owner/Demo','','https://hooks.example.test','','','y','0'],{onboarding:make});
  await added.run();
  const handoff=added.output.find(s=>s.includes('复制结束'));
  assert.match(handoff,/demo-dev gets https:\/\/hooks.example.test/);
  assert.doesNotMatch(handoff,/sample-worker-token|sample-webhook-secret/);
  const separatelyAdded=ui(['2','','','https://hooks.example.test','y','0'],{
    onboarding:make,ctl:async args=>args[0]==='auth'?{repositories:[{key:'demo'}]}:{token:'not-in-handoff',worker:'demo-dev',activation:'active'},
  });
  await separatelyAdded.run();
  assert.ok(separatelyAdded.output.some(s=>s.includes('demo-dev gets')));
  const reopened=ui(['7','','https://hooks.example.test','0'],{onboarding:make,
    ctl:async()=>({workers:[{id:'revoked',revoked:true},{id:'good',wsRepositories:['demo']}]})});
  await reopened.run();
  assert.ok(reopened.output.some(s=>s.includes('good gets')));
  assert.ok(!reopened.output.some(s=>s.includes('revoked')));
});

test('non-default worker port survives regenerating an onboarding prompt',async()=>{
  const origins=[];
  const menu=ui(['2','','','','y','7','','','0'],{
    prefs:{origin:'https://example.org',wsOrigin:'https://example.org:8443'},
    ctl:async args=>args[0]==='auth'?{repositories:[{key:'demo'}],workers:[{id:'dev'}]}:{worker:'dev'},
    onboarding:({origin})=>{origins.push(origin);return 'ready';},
  });
  await menu.run();
  assert.deepEqual(origins,['https://example.org:8443','https://example.org:8443']);
});

test('without a TUI picker, review approval keeps the typed signal ID and reads no queue (B2)',async()=>{
  const approvals=[],calls=[];
  const u=ui(['9','3','dev','30','y','0'],{broker:args=>{approvals.push(args);return null;},
    ctl:async args=>{calls.push(args);return {repositories:[],workers:[]};}});
  await u.run();
  assert.deepEqual(approvals,[['approve-review','dev','30']]);
  assert.ok(u.prompts.some(x=>x.includes('Review 信号 ID')));
  assert.ok(!calls.some(c=>c[0]==='queue'));
});
