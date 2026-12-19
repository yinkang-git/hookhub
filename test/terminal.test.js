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

import {prompter,overview,width,terminal} from '../src/terminal.js';
import {freeWorkerName,workerNameProblem} from '../src/ui.js';
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function tty(){
  const input=new PassThrough(),output=new PassThrough();
  input.setRawMode=value=>{input.isRaw=value;};
  output.columns=90;output.rows=30;
  return {input,output,drain:()=>String(output.read()??'')};
}

test('cursor moves repaint only the changed rows, without clearing the screen (#23)',async()=>{
  const {input,output,drain}=tty();
  const select=picker({input,output})('管理台',home);
  await tick();
  assert.match(drain(),/\x1b\[2J/);
  input.write('\x1b[B');
  await tick();
  const step=drain();
  assert.doesNotMatch(step,/\x1b\[2J/);
  const rows=step.match(/\x1b\[\d+;1H/g);
  assert.ok(rows.length>=2 && rows.length<=4,'repainted '+rows.length+' rows');
  // A burst of keys (auto-repeat) is coalesced into one write.
  input.write('\x1b[B\x1b[B\x1b[B');
  await tick();
  assert.equal(drain().split('\x1b[?2026h').length-1,1);
  input.write('\r');
  assert.equal(await select,'5');
});

test('text field edits in place, supports CJK, Tab default and Esc cancel (#23)',async()=>{
  const {input,output}=tty();
  const read=prompter({input,output});
  let field=read({title:'添加执行器',label:'执行器名称',defaultValue:'demo-dev'});
  input.write('hello world');
  input.write('\x17');          // Ctrl+W deletes the last word
  input.write('仓库');
  input.write('\x1b[D\x1b[D');  // ← ←
  input.write('X');
  input.write('\x7f');          // Backspace removes X
  input.write('\x1b[F');        // End
  input.write('!\r');
  assert.equal(await field,'hello 仓库!');
  field=read({label:'名称',defaultValue:'demo-dev'});
  input.write('\t-2\r');
  assert.equal(await field,'demo-dev-2');
  field=read({label:'名称'});
  input.write('abc\x15xyz\r');  // Ctrl+U clears
  assert.equal(await field,'xyz');
  field=read({label:'名称'});
  input.write('typed');
  await new Promise(resolve=>setTimeout(resolve,10));
  input.write('\x1b');
  await assert.rejects(field,{name:'CancelError'});
  assert.equal(input.isRaw,false);
  assert.equal(input.listenerCount('keypress'),0);
  assert.equal(width('仓库ab'),6);
});

test('pasted multi-line text stays on one line and one-time tokens are not kept for later screens',async()=>{
  const {input,output}=tty();
  const read=prompter({input,output});
  const field=read({label:'GitHub 仓库'});
  input.write('\x1b[200~owner/repo\nsecond\r\x1b[201~\r');
  assert.equal(await field,'owner/reposecond');
  const ui=terminal({input,output});
  const log=console.log;console.log=()=>{};
  try {
    ui.write('执行器 dev 的 token（只显示这一次）\n'+'a'.repeat(64)+'\n只交给这台执行器');
    const answer=ui.confirm('确认');
    await tick();
    const screen=stripVTControlCharacters(String(output.read()));
    assert.doesNotMatch(screen,/a{64}/);
    assert.match(screen,/只交给这台执行器/);
    input.write('\x1b');
    await answer;
  } finally { console.log=log; }
});

test('confirmation defaults to cancel and shows the preview that preceded it (#23)',async()=>{
  const {input,output}=tty();
  const ui=terminal({input,output});
  const log=console.log;console.log=()=>{};
  try {
    ui.write('仓库：Owner/Demo；维护者：Owner');
    let answer=ui.confirm('确认按上述范围登记');
    await tick();
    assert.match(stripVTControlCharacters(String(output.read())),/维护者：Owner/);
    input.write('\r');
    assert.equal(await answer,false);
    answer=ui.confirm('确认');
    input.write('\x1b[A\r');
    assert.equal(await answer,true);
  } finally { console.log=log; }
});

test('home screen lists registered repositories and active workers (#23)',()=>{
  const panel=overview({repositories:[{key:'eboy'},{key:'yip',paused:true}],
    workers:[{id:'pi',repository:'eboy',wsRepositories:['eboy','yip']},{id:'gone',repository:'eboy',revoked:true}]});
  const text=panel.join('\n');
  assert.match(text,/eboy +启用 +执行器 1/);
  assert.match(text,/yip +已暂停/);
  assert.match(text,/pi +主仓库 eboy +订阅 eboy、yip/);
  assert.doesNotMatch(text,/gone/);
  const view=stripVTControlCharacters(frame({title:'管理台',items:home,selected:0,info:'',columns:100,rows:40,panel}));
  assert.match(view,/订阅 eboy、yip/);
  assert.match(view,/添加仓库/);
  const short=stripVTControlCharacters(frame({title:'管理台',items:home,selected:0,info:'',columns:100,rows:24,panel}));
  assert.match(short,/添加仓库/);
  assert.ok(short.split('\n').length<=24);
});

test('worker registration suggests a free ID and explains conflicts before calling ctl (#23)',async()=>{
  const status={repositories:[{key:'demo'}],workers:[{id:'demo-dev'},{id:'demo-dev-2',revoked:true}]};
  assert.equal(freeWorkerName(status,'demo'),'demo-dev-3');
  assert.match(workerNameProblem(status,'demo-dev'),/已存在/);
  assert.match(workerNameProblem(status,'demo-dev-2'),/已注销/);
  assert.match(workerNameProblem(status,'开发机'),/英文字母/);
  assert.equal(workerNameProblem(status,'fresh'),null);
  const calls=[],output=[],answers=['2','','demo-dev','0'];
  await runMenu({prefs:{},write:s=>output.push(s),ask:async()=>answers.shift(),
    ctl:async args=>{calls.push(args);return status;}});
  assert.deepEqual(calls,[['auth','status']]);
  assert.match(output.join('\n'),/未完成：执行器 demo-dev 已存在/);
});

test('Esc in a form returns to the menu and registry reads are shared within one action (#23)',async()=>{
  const status={repositories:[{key:'demo'}],workers:[]};
  const calls=[],picks=['2','1','0'];
  let asked=0;
  await runMenu({prefs:{},write:()=>{},pick:async()=>picks.shift(),
    ask:async()=>{asked++;throw Object.assign(new Error('cancel'),{name:'CancelError'});},
    ctl:async args=>{calls.push(args);return status;}});
  assert.equal(asked,1);
  // home + (chooseRepo and worker form share one snapshot) + home again
  assert.deepEqual(calls,[['auth','status'],['auth','status']]);
});
