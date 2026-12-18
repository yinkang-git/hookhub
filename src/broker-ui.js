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
export async function manage({pick,write,run,askValue,confirm}){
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
  const worker=await askValue('执行器 ID');
  if(!/^[\w][\w.-]{0,63}$/.test(worker))throw Error('执行器 ID 无效');
  const args=[['','invite','revoke','approve-review'][Number(action)],worker];
  if(action==='3')args.push(await askValue('已人工核实的 Review 信号 ID'));
  if(await confirm(options[Number(action)-1][1]+'  '+args.slice(1).join(' '))){
    run(args);
    write(action==='1'?'请只在开发机配对终端使用上方一次性配对码。':'操作已登记。');
  }
}
