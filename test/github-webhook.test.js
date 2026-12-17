import assert from 'node:assert/strict';
import { test } from 'node:test';
import { githubWebhookAdmin } from '../src/github-webhook.js';

const token='github_pat_test_only_not_a_real_credential';
const repo='owner/example', route='https://hooks.example.test/webhooks/example';
const secret='a'.repeat(64);
const entry={id:42,url:route,secret};
const correct={id:25,active:true,events:['pull_request_review','issues'],
  config:{url:route,content_type:'json',insecure_ssl:'0'}};

function mock({metadata={id:42,full_name:repo},hooks=[],create=()=>Response.json({id:91},{status:201})}={}) {
  const calls=[];
  const admin=githubWebhookAdmin(repo,token,async(url,options)=>{
    assert.equal(url.origin,'https://api.github.com');
    assert.equal(options.redirect,'error');
    assert.equal(options.headers.authorization,'Bearer '+token);
    calls.push({path:url.pathname,query:url.search,method:options.method,body:options.body?JSON.parse(options.body):undefined});
    if (url.pathname==='/repos/'+repo) return Response.json(metadata);
    assert.equal(url.pathname,'/repos/'+repo+'/hooks');
    if (options.method==='POST') return create();
    if (typeof hooks==='function') return Response.json(hooks(Number(url.searchParams.get('page'))));
    return Response.json(hooks);
  });
  return {admin,calls};
}

test('webhook management verifies the registered numeric ID and creates only the requested hook',async()=>{
  const {admin,calls}=mock({hooks:[{...correct,config:{url:'https://hooks.example.test/release-hook'}}]});
  assert.deepEqual(await admin.ensure(entry),{status:'created',id:91});
  assert.deepEqual(calls.map(call=>call.method),['GET','GET','POST']);
  const {body}=calls[2];
  assert.deepEqual(body,{
    name:'web',active:true,events:['issues','pull_request_review'],
    config:{url:route,content_type:'json',insecure_ssl:'0',secret},
  });
  assert.doesNotMatch(JSON.stringify(body),new RegExp(token));
  const other=mock({metadata:{id:78,full_name:repo}});
  await assert.rejects(other.admin.ensure(entry),/does not match/);
  assert.equal(other.calls.length,1);
});

test('a matching hook is not recreated and its secret is not assumed; existing drift is not overwritten',async()=>{
  const existing=mock({hooks:page=>page===1?Array.from({length:100},()=>({})): [correct]});
  assert.deepEqual(await existing.admin.ensure(entry),{status:'existing: verify a signed delivery',id:25});
  assert.ok(existing.calls.every(call=>call.method==='GET'));
  const stale=mock({hooks:[{...correct,events:['push']}]});
  await assert.rejects(stale.admin.ensure(entry),/already uses this URL/);
  assert.equal(stale.calls.length,2);
  assert.ok(stale.calls.every(call=>call.method==='GET'));
});

test('GitHub errors and input checks do not expose credentials or allow alternate API destinations',async()=>{
  const attempted=mock({create:()=>Response.json({secret,token},{status:403})});
  await assert.rejects(attempted.admin.ensure(entry),error=>/HTTP 403/.test(error.message) &&
    !error.message.includes(token) && !error.message.includes(secret));
  assert.throws(()=>githubWebhookAdmin('https://example.test/path',token),/explicit GitHub/);
  assert.throws(()=>githubWebhookAdmin(repo,'not a token'),/one-time/);
});

test('rotation only patches the exact Hook ID and requests a ping on that same Hook',async()=>{
  const calls=[];
  const admin=githubWebhookAdmin(repo,token,async(url,options)=>{
    calls.push([url.pathname,options.method,options.body?JSON.parse(options.body):null]);
    if (url.pathname==='/repos/'+repo) return Response.json({id:42,full_name:repo});
    if (url.pathname==='/repos/'+repo+'/hooks') return Response.json([correct]);
    if (options.method==='PATCH') return Response.json({id:25});
    return new Response(null,{status:204});
  });
  await assert.rejects(admin.rotate({...entry,hookId:26}),/changed/);
  assert.ok(calls.every(([,method])=>method==='GET'));
  calls.length=0;
  await admin.rotate({...entry,hookId:25});
  assert.deepEqual(calls.slice(-2),[
    ['/repos/owner/example/hooks/25/config','PATCH',{secret}],
    ['/repos/owner/example/hooks/25/pings','POST',null],
  ]);
});
