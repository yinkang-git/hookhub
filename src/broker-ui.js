import {automationPrompt} from './agent-prompt.js';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

export function brokerCommand(args){
  const script=fileURLToPath(new URL('../broker/main.js',import.meta.url));
  const cmd=[process.execPath,script,...args];
  if(process.getuid?.()===0)cmd.unshift('/usr/sbin/runuser','-u','gitbroker','--','/usr/bin/env','-i','PATH=/usr/bin:/bin');
  const read=args[0]==='board';
  const r=spawnSync(cmd[0],cmd.slice(1),{encoding:'utf8',timeout:8000,stdio:read?'pipe':'inherit'});
  if(r.status!==0)throw Error('请检查独立 GitBroker 用户、数据库和操作权限。已配对设备需先撤销。');
  return read?JSON.parse(r.stdout):null;
}
const labels={working:'开发中',publishing:'提交中',submitted:'等待评审',blocked:'阻塞',cancelled:'已撤销',merged:'已合并',closed:'已关闭',stale:'已过期'};
export async function board({pick,write,run}){
  const {tasks,devices,audit}=run(['board']);
  const headline='任务 '+tasks.length+'   已配对 '+devices.filter(x=>x.paired).length+'   审计 '+audit.length;
  const items=tasks.map((t,i)=>[String(i+1),labels[t.state]+'  #'+t.issue,t.worker+'  /  '+(t.pr?'PR #'+t.pr:'信号 '+t.signal),t.state]);
  if(!items.length)write('尚无开发任务。');
  else if(pick){
    const n=await pick('任务看板',items,headline);
    if(n==='0')return;
    const task=tasks[Number(n)-1];
    write('仓库 ID '+task.repo+'  Issue #'+task.issue+'  '+labels[task.state]+'  '+task.worker);
    write(task.branch+'  /  '+(task.pr?'PR #'+task.pr:'未提交'));
    write('预算预留 '+task.cost+' 美分');
    write('任务 '+task.task+'  到期 '+new Date(task.expires).toISOString());
    for(const event of audit.filter(x=>x.task===task.task))write(new Date(event.at).toISOString()+'  '+event.action);
  }else for(const [,name,detail] of items)write(name+'  '+detail);
}
const workerPattern=/^[\w][\w.-]{0,63}$/;
const signalPattern=/^[1-9][0-9]{0,15}$/;
// One fact per short line, long values wrapped, so the confirmation stays
// readable on the narrowest supported terminal (about 29 visible columns).
const factLines=(label,value,size=20)=>{
  const text=String(value),lines=[];
  for(let i=0;i<text.length||!i;i+=size)lines.push((i?'  ':label+' ')+text.slice(i,i+size));
  return lines;
};
// Lists the Review signals Hub recorded for a repository, so the operator
// picks one instead of copying a numeric ID from logs. Only the fields below
// are rendered; leases and tokens never reach the screen (K2). The label is the
// Review ID alone: it is what tells two rows apart when the line is truncated.
async function chooseReviewSignal({pick,chooseRepo,queue}){
  const repo=await chooseRepo();
  if(!repo)return null;
  const rows=(await queue(['queue',repo])).filter(r=>r.kind==='review-signal'&&Number.isSafeInteger(r.id)&&r.id>0);
  const items=rows.map((r,i)=>[String(i+1),'Review '+r.review,
    'PR #'+r.pr+'  ·  信号 #'+r.id+'  ·  '+r.state+'  ·  尝试 '+r.attempts+' 次'+(r.worker?'  ·  '+r.worker:'')]);
  // Reviews older than the latest 50 deliveries can still be typed in.
  items.push([String(rows.length+1),'手动输入信号 ID','不在最近 50 条里的 Review']);
  const n=await pick('选择 Review 信号',items,repo+'  /  '+(rows.length?'开工前 Broker 仍会向 GitHub 复核 CHANGES_REQUESTED':'最近 50 条里没有 Review 信号'));
  return n==='0'?null:{repo,row:rows[Number(n)-1]??null};
}
export async function manage({pick,write,run,askValue,confirm,chooseRepo,queue}){
  const options=[['1','生成配对码','一次有效，五分钟内使用'],['2','撤销设备','终止该身份的活动授权'],
    ['3','批准单次修订','只限已核实的 Review 信号'],['4','设备与审计','最近 100 条操作'],['5','自动开发接入提示词','固定版本校验，独立配对'],['0','返回']];
  if(!pick)write(options.map(([k,v])=>k+' '+v).join(' · '));
  const action=pick?await pick('GitBroker',options,'仅管理员操作'):await askValue('选择');
  if(action==='5'){
    const worker=await askValue('执行器 ID');
    const origin=await askValue('WSS 对应 HTTPS 入口（非 443 请写端口）');
    const broker=await askValue('GitBroker HTTPS 入口（非 443 请写端口）');
    write(automationPrompt({worker,origin,broker}));
    return;
  }
  if(action==='4'){
    const data=run(['board']);
    for(const d of data.devices)write(d.worker+'  '+(d.paired?'已配对':'待配对')+'  '+(d.seen?new Date(d.seen).toISOString():''));
    for(const a of data.audit)write(new Date(a.at).toISOString()+'  '+a.worker+'  '+a.action);
    return;
  }
  if(!['1','2','3'].includes(action))return;
  let chosen=null,repo=null;
  if(action==='3'&&pick&&chooseRepo&&queue){
    const selected=await chooseReviewSignal({pick,chooseRepo,queue});
    if(!selected)return;
    ({repo,row:chosen}=selected);
  }
  // The signal's recorded worker is the device that received it (B1); offer it as the default.
  const worker=await askValue('执行器 ID',chosen?.worker&&workerPattern.test(chosen.worker)?chosen.worker:'');
  if(!workerPattern.test(worker))throw Error('执行器 ID 无效');
  const args=[['','invite','revoke','approve-review'][Number(action)],worker];
  let question=options[Number(action)-1][1]+'  '+args.slice(1).join(' ');
  if(action==='3'){
    const signal=chosen?String(chosen.id):(await askValue('已人工核实的 Review 信号 ID')).trim();
    if(!signalPattern.test(signal))throw Error('信号 ID 无效');
    args.push(signal);
    // Signal first: it is the object that is actually approved, and the line is cut at the right edge.
    question='批准 信号 #'+signal+(chosen?'  Review '+chosen.review+'  PR #'+chosen.pr:'')+'  执行器 '+worker;
    for(const line of [...(repo?factLines('仓库',repo):[]),...(chosen?['PR #'+chosen.pr,'Review '+chosen.review]:[]),
      '信号 #'+signal,...factLines('执行器',worker),'15 分钟内单次有效'])write(line);
  }
  if(await confirm(question)){
    run(args);
    write(action==='1'?'请只在开发机配对终端使用上方一次性配对码。':'操作已登记。');
  }
}
