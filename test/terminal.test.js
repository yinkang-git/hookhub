import {test} from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {stripVTControlCharacters} from 'node:util';
import {picker,home,frame,summary} from '../src/terminal.js';
import {runMenu} from '../src/ui.js';

const state={
  repositories:[{key:'a'},{key:'b',paused:true}],
  workers:[{id:'device',repository:'a',wsRepositories:['a']},{id:'old',revoked:true}],
};

test('compact dashboard scrolls, sanitizes text and excludes revoked identities',()=>{
  const info=summary(state);
  assert.match(info,/仓库 2 +执行器 1 +暂停 1/);
  const view=stripVTControlCharacters(frame({title:'管理台',items:home,
    selected:6,info:'\x1b[2J'+info,columns:40,rows:12}));
  assert.ok(view.split('\n').length<12);
  assert.match(view,/接入提示词/);
  assert.doesNotMatch(view,/添加仓库/);
  assert.ok(!frame({title:'A\x1b]bad',items:home,selected:1,info,columns:90,rows:25}).includes('\x1b]bad'));
});

test('keyboard and resize preserve selection, restore terminal and cancel safely',async()=>{
  const input=new PassThrough(),output=new PassThrough();
  input.setRawMode=value=>{input.isRaw=value;};
  output.columns=90;output.rows=24;
  const pick=picker({input,output});
  const select=pick('管理台',home);
  input.write('\x1b[B');
  output.columns=46;
  output.emit('resize');
  input.write('\r');
  assert.equal(await select,'2');
  const initial=['a'];
  const edit=pick('订阅',[['a','a'],['b','b']],'',initial);
  input.write(' \x1b[B \r');
  assert.deepEqual(await edit,['b']);
  assert.deepEqual(initial,['a']);
  const cancel=pick('管理台',home);
  input.write('0');
  assert.equal(await cancel,'0');
  const quit=pick('管理台',home);
  input.write('\x03');
  await assert.rejects(quit,{name:'AbortError'});
  assert.equal(input.isRaw,false);
  assert.equal(input.listenerCount('keypress'),0);
  assert.equal(output.listenerCount('resize'),0);
  assert.ok(output.read().toString().endsWith('\x1b[?25h\x1b[?1049l'));
});

test('subscription edits require confirmation, empty selection disables only WS',async()=>{
  for(const answer of ['','y']){
    const actions=['5','8','1',[],'0'],writes=[];
    await runMenu({prefs:{},pick:async()=>actions.shift(),write:()=>{},
      ask:async label=>{assert.match(label,/确认关闭 device/);return answer;},
      ctl:async args=>{
        if(args[0]==='auth')return state;
        writes.push(args);
        return {};
      }});
    assert.deepEqual(writes,answer?[['worker','subscriptions','device','-']]:[]);
  }
});

test('task board never renders leases or token fields, credentials require confirmation',async()=>{
  const actions=['8','1','9','2','0'],output=[],calls=[];
  await runMenu({prefs:{},pick:async()=>actions.shift(),write:s=>output.push(s),
    ask:async s=>s.includes('ID')?'dev':'n',ctl:async()=>state,
    broker:args=>{calls.push(args);return {devices:[],audit:[],tasks:[
      {state:'working',worker:'dev',issue:7,repo:1,task:'one',expires:500,token:'masked',lease:'masked'}]};}});
  assert.deepEqual(calls,[['board']]);
  assert.match(output.join(' '),/开发中/);
  assert.doesNotMatch(output.join(' '),/masked/);
});
