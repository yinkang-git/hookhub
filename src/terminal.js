import { emitKeypressEvents } from 'node:readline';
import { createInterface } from 'node:readline/promises';

export const home=[
  ['1','添加仓库','登记 GitHub 仓库、维护者与 Webhook'],
  ['2','添加执行器','创建独立身份并生成接入提示词'],
  ['3','投递队列','按仓库、Issue、PR 或投递编号查询'],
  ['4','运行配置','查看登记状态或重新加载配置'],
  ['5','凭证与订阅','管理派工、密钥、GitHub App 和订阅'],
  ['6','升级部署','核对完整 SHA，预览后确认'],
  ['7','接入提示词','为已登记的执行器重新生成'],
  ['8','任务看板','任务进度、关联 PR 和审计'],
  ['9','GitBroker','设备配对、撤销、修订审批与审计'],
  ['0','退出','返回终端'],
];
export const admin=[
  ['1','暂停仓库','继续收件，暂停新的领取'],
  ['2','恢复仓库','恢复新任务领取'],
  ['3','轮换 Webhook 密钥','验证新签名后退役旧密钥'],
  ['4','轮换执行器令牌','旧令牌将失效'],
  ['5','注销执行器','撤销身份，此 ID 不可复用'],
  ['6','设置 GitHub App','从本机私有 PEM 文件读取'],
  ['7','补建 Webhook','核对已有 Hook 后按需创建'],
  ['8','执行器订阅','替换完整 WebSocket 仓库列表'],
  ['0','返回','回到管理台'],
];

// Esc alone is reported after this delay; escape sequences from one key
// arrive together, so a short wait keeps Esc responsive over SSH.
export const ESCAPE_TIMEOUT_MS=80;
const MAX_INPUT=512;
const esc='\x1b[';
const paint=(style,s)=>esc+style+'m'+s+esc+'0m';
const mint=s=>paint('1;96',s);
const muted=s=>paint('90',s);
const bold=s=>paint('1',s);
const alert=s=>paint('1;91',s);
export const clean=s=>String(s).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,'');
// A single-line field value: no control characters at all, so a pasted
// multi-line block cannot smuggle a line break into a repository or worker name.
const lineText=s=>String(s).replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,'');
// One-time credentials are 64 hex characters; never keep them for later screens.
const secretLike=/[0-9a-f]{64}/i;

// Terminal cell width: East Asian wide and emoji ranges take two columns.
function cell(ch){
  const c=ch.codePointAt(0);
  if(c<32 || (c>=0x7f && c<0xa0) || (c>=0x300 && c<=0x36f) || c===0x200b || (c>=0xfe00 && c<=0xfe0f))return 0;
  return (c>=0x1100&&c<=0x115f)||(c>=0x2e80&&c<=0x303e)||(c>=0x3041&&c<=0x33ff)||(c>=0x3400&&c<=0x4dbf)||
    (c>=0x4e00&&c<=0x9fff)||(c>=0xa000&&c<=0xa4cf)||(c>=0xac00&&c<=0xd7a3)||(c>=0xf900&&c<=0xfaff)||
    (c>=0xfe30&&c<=0xfe4f)||(c>=0xff00&&c<=0xff60)||(c>=0xffe0&&c<=0xffe6)||(c>=0x1f300&&c<=0x1faff)||
    (c>=0x20000&&c<=0x3fffd)?2:1;
}
export function width(s){
  let n=0;
  for(const ch of s)n+=cell(ch);
  return n;
}
function fit(s,w){
  let result='',used=0;
  for(const ch of clean(s).replaceAll('\n',' ')){
    const size=cell(ch);
    if(used+size>w)break;
    used+=size;
    result+=ch;
  }
  return result+' '.repeat(Math.max(0,w-used));
}
export function summary(state){
  if(!state)return '配置暂不可读   /   可从菜单 4 查看详情';
  const repos=state.repositories, workers=state.workers.filter(w=>!w.revoked);
  return '仓库 '+repos.length+'    执行器 '+workers.length+'    暂停 '+repos.filter(r=>r.paused).length+
    '    App '+(state.githubAppId?'已登记':'未登记');
}

// Registered repositories and workers for the home screen. Plain text only;
// frame() fits and sanitizes every line.
export function overview(state){
  if(!state)return [];
  const workers=state.workers.filter(w=>!w.revoked);
  const scope=w=>w.wsRepositories??[w.repository];
  const pad=(s,n)=>s+' '.repeat(Math.max(0,n-width(s)));
  const name=Math.min(28,Math.max(0,...state.repositories.map(r=>width(r.key)),...workers.map(w=>width(w.id))));
  const lines=[];
  if(state.repositories.length){
    lines.push('仓库');
    for(const r of state.repositories){
      const count=workers.filter(w=>scope(w).includes(r.key)).length;
      lines.push('  '+(r.paused?'○ ':'● ')+pad(r.key,name)+'   '+pad(r.paused?'已暂停':'启用',8)+'执行器 '+count+
        (r.rotationPending?'   等待轮换确认':''));
    }
  }
  if(workers.length){
    lines.push('执行器');
    for(const w of workers){
      const list=scope(w);
      lines.push('  '+(list.length?'● ':'○ ')+pad(w.id,name)+'   主仓库 '+w.repository+'   '+(list.length?'订阅 '+list.join('、'):'未开启 WebSocket'));
    }
  }
  return lines;
}

function layout({title,items,selected,info,columns,rows,checked,panel=[]}){
  const cols=Math.min(94,columns-3);
  if(cols<31 || rows<10)return {top:0,inset:'',lines:['HookHub  /  请放大终端或按 Esc']};
  const inset=' '.repeat(Math.floor((columns-cols)/2));
  const limit=Math.min(items.length,rows-9);
  const first=Math.max(0,Math.min(selected-Math.floor(limit/2),items.length-limit));
  const lines=[
    mint('  HookHub')+'   '+bold(fit(title,cols-14)),
    muted('─'.repeat(cols)),
    '  '+fit(info,cols-2),'',
  ];
  for(let i=first;i<first+limit;i++){
    const [key,label,detail='',state]=items[i];
    const prefix=(selected===i?'  > ':'    ')+(checked?(checked.has(key)?'[x]':'[ ]'):key.padStart(2))+'   ';
    const wide=cols>=64 && detail && width(label)<=24;
    const name=fit(label,wide?24:cols-prefix.length);
    const description=wide?fit(detail,cols-prefix.length-24):'';
    lines.push(i===selected?paint('1;30;106',prefix+name+description):
      muted(prefix)+(state?paint(({merged:92,blocked:91,stale:93,working:96})[state]||97,name):name)+muted(description));
  }
  const footer=['',mint('  '+fit(items[selected][1]+'  /  '+(items[selected][2]||''),cols-2)),
    muted('─'.repeat(cols)),
    fit('  '+(selected+1)+'/'+items.length+(checked?'  Space 勾选  Enter 提交':'  ↑↓ 选择  Enter 进入')+(cols>44?'  Esc 返回':'')+(cols>64?'  q 退出':''),cols)];
  // Show as much of the registry panel as fits; never push the menu off screen.
  const room=rows-lines.length-footer.length-2;
  if(panel.length && room>=2){
    const shown=panel.length<=room-1?panel:[...panel.slice(0,room-2),'… 另有 '+(panel.length-room+2)+' 行，菜单 4 查看全部'];
    lines.push('',...shown.map(s=>/^\S/.test(s)?muted('  '+fit(s,cols-2)):'  '+fit(s,cols-2)));
  }
  lines.push(...footer);
  const top=Math.max(0,Math.floor((rows-lines.length)/3));
  return {top,inset,lines};
}

export function frame(options){
  const {top,inset,lines}=layout(options);
  return '\n'.repeat(top)+lines.map(s=>inset+s).join('\n');
}

// Repaint only the rows that changed, inside a synchronized update, and
// coalesce key bursts (auto-repeat, pasted text) into one write per tick.
function screen(output,render){
  let shown=null,pending=false,closed=false;
  function flush(){
    pending=false;
    if(closed)return;
    const {rows:next,cursor}=render();
    let out=esc+'?2026h'+(cursor?'':esc+'?25l');
    if(!shown)out+=esc+'H'+esc+'2J';
    const count=Math.max(next.length,shown?.length??0);
    for(let i=0;i<count;i++){
      if(shown && shown[i]===next[i])continue;
      out+=esc+(i+1)+';1H'+(next[i]??'')+esc+'K';
    }
    if(cursor)out+=esc+cursor[0]+';'+cursor[1]+'H'+esc+'?25h';
    out+=esc+'?2026l';
    shown=next;
    output.write(out);
  }
  return {
    draw(){ if(!pending && !closed){ pending=true; setImmediate(flush); } },
    reset(){ shown=null; this.draw(); },
    close(){ closed=true; },
  };
}

function session({input,output},onKey,render){
  const prior=Boolean(input.isRaw);
  const view=screen(output,render);
  const resize=()=>view.reset();
  let done=false;
  return new Promise((resolve,reject)=>{
    function finish(error,value){
      if(done)return;
      done=true;
      view.close();
      input.off('keypress',key);
      input.off('end',abort);
      output.off('resize',resize);
      process.off('SIGTERM',abort);
      process.off('SIGHUP',abort);
      input.setRawMode(prior);
      input.pause();
      output.write(esc+'?2004l'+esc+'0m'+esc+'?25h'+esc+'?1049l');
      if(error)reject(error);else resolve(value);
    }
    function abort(){ finish(new DOMException('退出','AbortError')); }
    function key(ch,k={}){
      if(k.ctrl && k.name==='c')return abort();
      const result=onKey(ch,k,abort);
      if(result===undefined)return view.draw();
      if(result instanceof Error)return finish(result);
      return finish(null,result.value);
    }
    input.setRawMode(true);
    input.on('keypress',key);
    input.once('end',abort);
    output.on('resize',resize);
    process.once('SIGTERM',abort);
    process.once('SIGHUP',abort);
    input.resume();
    output.write(esc+'?1049h'+esc+'?25l'+esc+'?2004h');
    view.draw();
  });
}

export function picker({input=process.stdin,output=process.stdout}={}){
  emitKeypressEvents(input,{escapeCodeTimeout:ESCAPE_TIMEOUT_MS});
  const positions=new Map();
  return (title,items,info='请选择操作',initial,{start=0,panel}={})=>{
    const checked=initial?new Set(initial):null;
    const fixed=items===home || items===admin;
    let selected=fixed?(positions.get(title)??0):Math.min(start,items.length-1);
    const render=()=>{
      const {top,inset,lines}=layout({title,items,info,selected,checked,panel,
        columns:output.columns||80,rows:output.rows||24});
      return {rows:[...Array(top).fill(''),...lines.map(s=>inset+s)]};
    };
    const done=value=>({value});
    return session({input,output},(ch,k,abort)=>{
      if(k.ctrl && k.name==='d')return abort();
      if(ch==='q')return abort();
      if(k.name==='escape' || ch==='0')return done('0');
      if(checked && k.name==='space'){
        const id=items[selected][0];
        if(!checked.delete(id))checked.add(id);
      } else if(checked && (k.name==='return'||k.name==='enter'))return done([...checked]);
      else if(k.name==='up'||ch==='k')selected=(selected+items.length-1)%items.length;
      else if(k.name==='down'||ch==='j')selected=(selected+1)%items.length;
      else if(k.name==='home')selected=0;
      else if(k.name==='end')selected=items.length-1;
      else if(k.name==='pageup'||k.name==='pagedown')
        selected=Math.min(items.length-1,Math.max(0,selected+(k.name==='pageup'?-1:1)*Math.max(1,(output.rows||24)-9)));
      else if(k.name==='return'||k.name==='enter'||(!checked && (fixed||items.length<=9) && items.some(x=>x[0]===ch))){
        if(ch>='1' && ch<='9')selected=items.findIndex(x=>x[0]===ch);
        if(fixed)positions.set(title,selected);
        return done(items[selected][0]);
      }
      return undefined;
    },render);
  };
}

export class CancelError extends Error {
  constructor(){ super('已取消，未做更改。'); this.name='CancelError'; }
}

const wordBefore=(chars,at)=>{
  let i=at;
  while(i>0 && /\s/.test(chars[i-1]))i--;
  while(i>0 && !/\s/.test(chars[i-1]))i--;
  return i;
};

// A single-line field drawn in the alternate screen: real terminal cursor,
// in-place editing, placeholder for the default value and recent context.
export function prompter({input=process.stdin,output=process.stdout}={}){
  emitKeypressEvents(input,{escapeCodeTimeout:ESCAPE_TIMEOUT_MS});
  return ({title='',label,defaultValue='',trail=[],notes=[],hint=''})=>{
    let chars=[],at=0,pasting=false;
    const render=()=>{
      const columns=output.columns||80,rows=output.rows||24;
      const w=Math.min(94,columns-3);
      if(w<31 || rows<12)return {rows:['HookHub  /  请放大终端或按 Esc'],cursor:null};
      const inset=' '.repeat(Math.floor((columns-w)/2));
      const box=w-6;
      const head=[mint('  HookHub')+'   '+bold(fit(title||'填写',w-14)),muted('─'.repeat(w))];
      const answered=trail.map(([name,value])=>muted('  ✓ ')+fit(name,22)+'  '+fit(value||'（空）',w-28));
      // Horizontal scroll that keeps the cursor inside the box.
      let start=0;
      while(width(chars.slice(start,at).join(''))>box-1)start++;
      let visible='',used=0;
      for(const ch of chars.slice(start)){
        if(used+cell(ch)>box)break;
        visible+=ch;used+=cell(ch);
      }
      const shownText=chars.length?visible+' '.repeat(box-used):muted(fit(defaultValue,box));
      const field=[
        '  '+bold(fit(label,w-2)),
        muted('  ╭'+'─'.repeat(box+2)+'╮'),
        muted('  │ ')+shownText+muted(' │'),
        muted('  ╰'+'─'.repeat(box+2)+'╯'),
        '  '+(hint?alert(fit(hint,w-2)):muted(fit(defaultValue&&!chars.length?'直接回车使用默认值，Tab 填入后修改':'',w-2))),
      ];
      const footer=['',muted('─'.repeat(w)),
        fit('  Enter 确认  Esc 返回'+(w>60?'  ←→ 移动  Ctrl+U 清空':'')+(w>80?'  Ctrl+W 删词':''),w)];
      const room=rows-head.length-answered.length-field.length-footer.length-2;
      const context=notes.length && room>=2?['',...notes.slice(-room+1).map(s=>'  '+fit(s,w-2))]:[];
      const lines=[...head,...answered,...context,'',...field,...footer];
      const top=Math.max(0,Math.floor((rows-lines.length)/3));
      const fieldRow=top+head.length+answered.length+context.length+1+2;
      const col=inset.length+6+width(chars.slice(start,at).join(''));
      return {rows:[...Array(top).fill(''),...lines.map(s=>inset+s)],cursor:[fieldRow+1,col]};
    };
    return session({input,output},(ch,k,abort)=>{
      hint='';
      if(k.name==='paste-start'){pasting=true;return undefined;}
      if(k.name==='paste-end'){pasting=false;return undefined;}
      if(!pasting && (k.name==='return'||k.name==='enter'))return {value:chars.join('')};
      if(k.name==='escape')return new CancelError();
      if(k.ctrl && k.name==='d' && !chars.length)return abort();
      if(k.name==='backspace' || (k.ctrl && k.name==='h')){ if(at>0){chars.splice(at-1,1);at--;} }
      else if(k.name==='delete' || (k.ctrl && k.name==='d')){ chars.splice(at,1); }
      else if(k.name==='left' || (k.ctrl && k.name==='b'))at=Math.max(0,at-1);
      else if(k.name==='right' || (k.ctrl && k.name==='f'))at=Math.min(chars.length,at+1);
      else if(k.name==='home' || (k.ctrl && k.name==='a'))at=0;
      else if(k.name==='end' || (k.ctrl && k.name==='e'))at=chars.length;
      else if(k.ctrl && k.name==='u'){ chars.splice(0,at);at=0; }
      else if(k.ctrl && k.name==='k')chars.splice(at);
      else if(k.ctrl && k.name==='w'){ const from=wordBefore(chars,at);chars.splice(from,at-from);at=from; }
      else if(k.name==='tab'){ if(!chars.length && defaultValue){chars=Array.from(defaultValue);at=chars.length;} }
      else if(ch && !k.ctrl && !k.meta){
        const add=Array.from(lineText(ch));
        if(chars.length+add.length>MAX_INPUT)hint='最多 '+MAX_INPUT+' 个字符';
        else { chars.splice(at,0,...add);at+=add.length; }
      }
      return undefined;
    },render);
  };
}

export async function question(label){
  const rl=createInterface({input:process.stdin,output:process.stdout});
  const ctrl=new AbortController();
  rl.once('SIGINT',()=>ctrl.abort());
  try { return await rl.question(mint('  › ')+clean(label),{signal:ctrl.signal}); }
  finally { rl.close(); }
}

export function terminal({input=process.stdin,output=process.stdout}={}){
  const select=picker({input,output});
  const read=prompter({input,output});
  let printed=false,section='',trail=[],notes=[];
  async function pick(title,items,info,initial,options){
    if(printed)await question('按 Enter 继续');
    printed=false;trail=[];notes=[];
    const id=await select(title,items,info,initial,options);
    if(!initial && id!=='0'){
      const item=items.find(x=>x[0]===id);
      // Forms are titled by the menu action, not by a repository or worker choice.
      if(items===home || items===admin || !section)section=clean(item[1]);
      console.log('\n'+mint('  HookHub  /  ')+bold(section)+'\n');
    }
    return id;
  }
  function write(text){
    printed=true;
    const value=clean(text);
    notes.push(...value.split('\n').filter(line=>!secretLike.test(line)));
    if(notes.length>200)notes=notes.slice(-200);
    if(value.startsWith('未完成'))console.log(alert(value));
    else if(value==='已生效。')console.log(mint('  ✓ '+value));
    else console.log(value);
  }
  async function ask(text,field={}){
    const label=field.label??String(text).replace(/\s*\[[^\]]*\]\s*[：:]\s*$|[：:]\s*$/,'');
    const value=await read({title:section,label,defaultValue:field.defaultValue??'',trail,notes});
    trail.push([label,value.trim()||field.defaultValue||'']);
    notes=[];
    printed=false;
    return value;
  }
  async function confirm(prompt){
    const id=await select(section?section+'  /  确认':'确认',[['1','确认',clean(prompt)],['2','取消','不做任何更改']],
      clean(prompt),undefined,{start:1,panel:notes.slice(-40)});
    notes=[];
    return id==='1';
  }
  return {pick,write,ask,confirm};
}
