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

// Menu 9 -> 3 (contract B2, K2): pick a Review signal instead of typing its Hub ID.
const reviewQueue=[
  {id:31,state:'queued',attempts:0,kind:'issue-ready-signal',issue:5,pr:null,review:null,worker:null,lease:'masked-lease'},
  {id:30,state:'done',attempts:1,kind:'review-signal',issue:null,pr:9,review:24,worker:'pi-dev',lease:'masked-lease'},
  {id:27,state:'dead',attempts:5,kind:'review-signal',issue:null,pr:7,review:19,worker:null,lease:'masked-lease'},
];
function reviewMenu({picks,answers=[],queue=reviewQueue}){
  const calls=[],approvals=[],output=[],pickCalls=[],asked=[],confirms=[];
  const run=runMenu({prefs:{},write:s=>output.push(s),
    pick:async(title,items,info)=>{pickCalls.push({title,items,info});return picks.shift()??'0';},
    ask:async(label,meta)=>{
      if(/\[y\/N\]/.test(label)){confirms.push(label);return answers.shift()??'';}
      asked.push({label,meta});return answers.shift()??'';},
    ctl:async args=>{calls.push(args);return args[0]==='queue'?queue:state;},
    broker:args=>{approvals.push(args);return null;}});
  return {run,calls,approvals,output,pickCalls,asked,confirms};
}
const askedWorker=m=>m.asked.find(a=>a.meta?.label==='执行器 ID');

test('approving a review revision picks the signal from the queue and passes its Hub ID (B2)',async()=>{
  const m=reviewMenu({picks:['9','3','1','1','0'],answers:['','y']});
  await m.run;
  // Repo 'a' is chosen, then only the 50-row queue of that repo is read.
  assert.deepEqual(m.calls.filter(c=>c[0]==='queue'),[['queue','a']]);
  const list=m.pickCalls.find(c=>c.title==='选择 Review 信号');
  assert.equal(list.items.length,3,'two review signals plus the manual-ID entry; issue-ready rows are not offered');
  const text=list.items.flat().join(' ');
  assert.match(text,/Review 24 +PR #9 +· +信号 #30 +· +done +· +尝试 1 次/);
  assert.match(text,/Review 19 +PR #7 +· +信号 #27/);
  assert.doesNotMatch(text+list.info+m.output.join(' '),/masked-lease|Issue #5/);
  // The worker recorded on the signal is the default; an empty answer accepts it.
  assert.equal(askedWorker(m).meta.defaultValue,'pi-dev');
  assert.doesNotMatch(m.asked.map(a=>a.label).join(' '),/Review 信号 ID/);
  assert.deepEqual(m.approvals,[['approve-review','pi-dev','30']]);
  assert.match(m.output.join(' '),/操作已登记/);
  // The confirmation names every object on its own short line, signal ID first in the prompt.
  assert.deepEqual(m.output.slice(0,6),['仓库 a','PR #9','Review 24','信号 #30','执行器 pi-dev','15 分钟内单次有效']);
  assert.match(m.confirms[0],/^批准 信号 #30 +Review 24 +PR #9 +执行器 pi-dev/);
});

test('review approval still needs confirmation; cancel changes nothing (B2)',async()=>{
  const declined=reviewMenu({picks:['9','3','1','2','0'],answers:['dev','']});
  await declined.run;
  assert.deepEqual(declined.approvals,[]);
  const cancelled=reviewMenu({picks:['9','3','1','0','0']});
  await cancelled.run;
  assert.deepEqual(cancelled.approvals,[]);
  assert.equal(cancelled.asked.length,0);
});

test('a signal without a recorded worker still asks for the executor ID (B2)',async()=>{
  const m=reviewMenu({picks:['9','3','1','2','0'],answers:['other-dev','y']});
  await m.run;
  assert.equal(askedWorker(m).meta.defaultValue,'');
  assert.deepEqual(m.approvals,[['approve-review','other-dev','27']]);
});

test('the TUI list ends with a manual signal-ID entry for reviews outside the latest 50 (B2)',async()=>{
  const m=reviewMenu({picks:['9','3','1','3','0'],answers:['dev','12345','y']});
  await m.run;
  const list=m.pickCalls.find(c=>c.title==='选择 Review 信号');
  assert.deepEqual(list.items.at(-1).slice(0,2),['3','手动输入信号 ID']);
  assert.deepEqual(m.approvals,[['approve-review','dev','12345']]);
  assert.deepEqual(m.output.slice(0,4),['仓库 a','信号 #12345','执行器 dev','15 分钟内单次有效']);
  // With no review rows in the latest 50, the manual entry is still offered and explained.
  const none=reviewMenu({picks:['9','3','1','1','0'],queue:[reviewQueue[0]],answers:['dev','77','y']});
  await none.run;
  const only=none.pickCalls.find(c=>c.title==='选择 Review 信号');
  assert.equal(only.items.length,1);
  assert.match(only.info,/没有 Review 信号/);
  assert.deepEqual(none.approvals,[['approve-review','dev','77']]);
  // A malformed ID never reaches the broker.
  const bad=reviewMenu({picks:['9','3','1','3','0'],answers:['dev','30; rm','y']});
  await bad.run;
  assert.deepEqual(bad.approvals,[]);
  assert.match(bad.output.join(' '),/信号 ID 无效/);
});

const settle=async()=>{await tick();await tick();};
// Drive the real terminal layer at the narrowest supported width and read what is on screen.
function screenReader(output){
  const rows=[];
  return ()=>{
    const data=String(output.read()??'');
    if(data.includes('\x1b[2J'))rows.length=0;
    for(const [,n,text] of data.matchAll(/\x1b\[(\d+);1H([^\x1b]*(?:\x1b\[[0-9;]*m[^\x1b]*)*)\x1b\[K/g))rows[Number(n)-1]=stripVTControlCharacters(text);
    return rows.map(r=>(r??'').trimEnd());
  };
}
test('on a 34-column terminal the list tells long Review IDs apart and the confirmation names the object (B2)',async()=>{
  const input=new PassThrough(),output=new PassThrough();
  input.setRawMode=value=>{input.isRaw=value;};
  output.columns=34;output.rows=24;
  const worker='windows-pi-thinkpad-lab-bench-device-0001';
  const queue=[
    {id:901,state:'done',attempts:1,kind:'review-signal',pr:128,review:2400000001,worker},
    {id:902,state:'done',attempts:1,kind:'review-signal',pr:128,review:2400000002,worker},
  ];
  const read=screenReader(output),log=console.log;console.log=()=>{};
  const approvals=[];
  try{
    const ui=terminal({input,output});
    const menu=runMenu({prefs:{},...ui,ctl:async args=>args[0]==='queue'?queue:state,
      broker:args=>{approvals.push(args);return null;}});
    await settle();input.write('9');
    await settle();input.write('3');
    await settle();input.write('1');                 // repository "a"
    await settle();
    let screen=read().join('\n');
    // The label is the whole Review ID, so truncation cannot make two rows identical.
    assert.match(screen,/Review 2400000001/);
    assert.match(screen,/Review 2400000002/);
    input.write('2');                              // second review
    await settle();                                  // executor ID field
    input.write('\r');                             // accept the recorded worker
    await settle();
    screen=read().join('\n');                      // confirmation screen; the default answer is 取消
    assert.match(screen,/信号 #902/,'signal ID visible');
    assert.match(screen,/PR #128/,'PR visible');
    assert.match(screen,/Review 2400000002/,'Review visible');
    const lines=screen.split('\n').map(x=>x.trim());
    const from=lines.findIndex(x=>x.startsWith('执行器 '));
    const to=lines.findIndex(x=>x.startsWith('15 分钟'));
    assert.equal(lines.slice(from,to).join('').replace('执行器 ',''),worker,'wrapped worker ID is complete');
    for(const line of screen.split('\n'))assert.ok(width(line)<=34,'line fits 34 columns: '+line);
    input.write('q');                              // abort without approving
    await menu;
    assert.deepEqual(approvals,[]);
  } finally { console.log=log; }
});
