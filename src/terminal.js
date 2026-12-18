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

const esc='\x1b[';
const paint=(style,s)=>esc+style+'m'+s+esc+'0m';
const mint=s=>paint('1;96',s);
const muted=s=>paint('90',s);
export const clean=s=>String(s).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,'');
function fit(s,w){
  let result='',used=0;
  for(const ch of clean(s).replaceAll('\n',' ')){
    const size=ch.codePointAt(0)>127?2:1;
    if(used+size>w)break;
    used+=size;
    result+=ch;
  }
  return result+' '.repeat(w-used);
}
export function summary(state){
  if(!state)return '配置暂不可读   /   可从菜单 4 查看详情';
  const repos=state.repositories, workers=state.workers.filter(w=>!w.revoked);
  return '仓库 '+repos.length+'    执行器 '+workers.length+'    暂停 '+repos.filter(r=>r.paused).length+
    '    App '+(state.githubAppId?'已登记':'未登记');
}

export function frame({title,items,selected,info,columns,rows,checked}){
  const width=Math.min(94,columns-3);
  if(width<31 || rows<10)return 'HookHub  /  请放大终端或按 Esc';
  const inset=' '.repeat(Math.floor((columns-width)/2));
  const limit=Math.min(items.length,rows-9);
  const first=Math.max(0,Math.min(selected-Math.floor(limit/2),items.length-limit));
  const lines=[
    mint('  HookHub')+'   '+paint('1',fit(title,width-14)),
    muted('─'.repeat(width)),
    '  '+fit(info,width-2),'',
  ];
  for(let i=first;i<first+limit;i++){
    const [key,label,detail='',state]=items[i];
    const prefix=(selected===i?'  > ':'    ')+(checked?(checked.has(key)?'[x]':'[ ]'):key.padStart(2))+'   ';
    const wide=width>=64 && detail && label.length<=24;
    const name=fit(label,wide?24:width-prefix.length);
    const description=wide?fit(detail,width-prefix.length-24):'';
    lines.push(i===selected?paint('1;30;106',prefix+name+description):
      muted(prefix)+(state?paint(({merged:92,blocked:91,stale:93,working:96})[state]||97,name):name)+muted(description));
  }
  lines.push('',mint('  '+fit(items[selected][1]+'  /  '+(items[selected][2]||''),width-2)),
    muted('─'.repeat(width)),
    fit('  '+(selected+1)+'/'+items.length+(checked?'  Space 勾选  Enter 提交':'  ↑↓ 选择  Enter 进入')+(width>44?'  Esc 返回':'')+(width>64?'  q 退出':''),width));
  const top=Math.max(0,Math.floor((rows-lines.length)/3));
  return '\n'.repeat(top)+lines.map(s=>inset+s).join('\n');
}

export function picker({input=process.stdin,output=process.stdout}={}){
  emitKeypressEvents(input);
  const positions=new Map();
  return (title,items,info='请选择操作',initial)=>new Promise((resolve,reject)=>{
    const prior=Boolean(input.isRaw);
    const checked=initial?new Set(initial):null;
    const fixed=items===home || items===admin;
    let selected=fixed?(positions.get(title)??0):0;
    const draw=()=>output.write(esc+'H'+esc+'2J'+frame({title,items,info,selected,checked,
      columns:output.columns||80,rows:output.rows||24}));
    function finish(value){
      input.off('keypress',key);
      input.off('end',abort);
      output.off('resize',draw);
      process.off('SIGTERM',abort);
      process.off('SIGHUP',abort);
      input.setRawMode(prior);
      input.pause();
      output.write(esc+'0m'+esc+'?25h'+esc+'?1049l');
      if(value===null)reject(new DOMException('退出','AbortError'));
      else resolve(value);
    }
    function abort(){finish(null);}
    function key(ch,k={}){
      if(k.ctrl && ['c','d'].includes(k.name))return abort();
      if(ch==='q')return abort();
      if(k.name==='escape' || ch==='0')return finish('0');
      if(checked && k.name==='space'){
        const id=items[selected][0];
        if(!checked.delete(id))checked.add(id);
      } else if(checked && (k.name==='return'||k.name==='enter'))return finish([...checked]);
      else if(k.name==='up'||ch==='k')selected=(selected+items.length-1)%items.length;
      else if(k.name==='down'||ch==='j')selected=(selected+1)%items.length;
      else if(k.name==='home')selected=0;
      else if(k.name==='end')selected=items.length-1;
      else if(k.name==='pageup'||k.name==='pagedown')
        selected=Math.min(items.length-1,Math.max(0,selected+(k.name==='pageup'?-1:1)*Math.max(1,output.rows-9)));
      else if(k.name==='return'||k.name==='enter'||(!checked && (fixed||items.length<=9) && items.some(x=>x[0]===ch))){
        if(ch>='1' && ch<='9')selected=items.findIndex(x=>x[0]===ch);
        if(fixed)positions.set(title,selected);
        return finish(items[selected][0]);
      } else return;
      draw();
    }
    input.setRawMode(true);
    input.on('keypress',key);
    input.once('end',abort);
    output.on('resize',draw);
    process.once('SIGTERM',abort);
    process.once('SIGHUP',abort);
    input.resume();
    output.write(esc+'?1049h'+esc+'?25l');
    draw();
  });
}

export async function question(label){
  const rl=createInterface({input:process.stdin,output:process.stdout});
  const ctrl=new AbortController();
  rl.once('SIGINT',()=>ctrl.abort());
  try { return await rl.question(mint('  › ')+clean(label),{signal:ctrl.signal}); }
  finally { rl.close(); }
}

export function terminal(){
  const select=picker();
  let printed=false;
  async function pick(title,items,info,initial){
    if(printed)await question('按 Enter 继续');
    printed=false;
    const id=await select(title,items,info,initial);
    if(!initial && id!=='0'){
      const item=items.find(x=>x[0]===id);
      console.log('\n'+mint('  HookHub  /  ')+paint('1',clean(item[1]))+'\n');
    }
    return id;
  }
  function write(text){
    printed=true;
    const value=clean(text);
    if(value.startsWith('未完成'))console.log(paint('1;91',value));
    else if(value==='已生效。')console.log(mint('  ✓ '+value));
    else console.log(value);
  }
  return {pick,write,ask:async label=>{printed=false;return question(label);}};
}
