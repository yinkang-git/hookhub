#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { agentOnboarding } from './agent-prompt.js';
import { home, admin, terminal, summary, overview } from './terminal.js';
import { board,manage,brokerCommand } from './broker-ui.js';
import { stageUpgrade } from './upgrade-ui.js';

const ctl=fileURLToPath(new URL('./ctl.js',import.meta.url));
const menu=[
  '', 'HookHub 管理台', '1  添加仓库（可一起创建执行器）', '2  添加执行器',
  '3  查队列', '4  看状态 / 重新加载配置', '5  凭证与暂停', '6  按 SHA 升级部署', '7  复制 Agent 接入提示词','8  任务看板','9  GitBroker', '0  退出',
].join('\n');
const credentialMenu='1 暂停仓库 · 2 恢复仓库 · 3 轮换 Webhook Secret · 4 轮换执行器 token · 5 注销执行器 · 6 设置 GitHub App · 0 返回';
const setting=dirname(process.env.HOOKHUB_CONFIG||'/etc/hookhub/hub.json');
const preferences=join(setting,'hh-ui.json');

function command(bin,args,options={}) {
  const r=spawnSync(bin,args,{encoding:'utf8',timeout:45_000,maxBuffer:1024*1024,...options});
  if (r.error || ![0,2].includes(r.status)) {
    const detail=r.stderr?.toString().trim().split(/\r?\n/)[0];
    throw new Error(detail||'命令没有完成，请检查服务状态和权限。');
  }
  return r.stdout;
}

function runCtl(args,options={}) {
  const fromQueue=args[0]==='queue' && process.getuid?.()===0;
  const state=process.env.HOOKHUB_STATE||'/var/lib/hookhub/hub.sqlite';
  if (fromQueue) {
    const file=lstatSync(state);
    if (!file.isFile() || file.uid===0) throw new Error('队列数据库未就绪，或没有由专用服务用户持有。');
    const record=command('/usr/bin/getent',['passwd',String(file.uid)]).trim().split(':');
    if (!/^[a-zA-Z_][a-zA-Z0-9_.-]*$/.test(record[0]) || Number(record[2])!==file.uid)
      throw new Error('找不到队列数据库的服务用户。');
    return JSON.parse(command('/usr/sbin/runuser',['-u',record[0],'--',process.execPath,ctl,...args],options));
  }
  return JSON.parse(command(process.execPath,[ctl,...args],options));
}

function readPrefs() {
  try {
    const info=lstatSync(preferences);
    if (info.isFile() && info.uid===process.getuid?.() && !(info.mode&0o077) && info.size<4096) {
      const value=JSON.parse(readFileSync(preferences,'utf8'));
      return {wsOrigin:typeof value.wsOrigin==='string'?value.wsOrigin:'',login:typeof value.login==='string'?value.login:'',origin:typeof value.origin==='string'?value.origin:''};
    }
  } catch { /* A new operator has no preference file yet. */ }
  return {};
}

function savePrefs({login,origin,wsOrigin}) {
  const owner=lstatSync(setting);
  if (realpathSync(setting)!==setting || !owner.isDirectory() || owner.uid!==process.getuid?.() || (owner.mode&0o022))
    throw new Error('无法安全保存界面偏好。');
  const d=mkdtempSync(join(setting,'.hh-prefs-'));
  try {
    const path=join(d,'prefs');
    writeFileSync(path,JSON.stringify({login,origin,wsOrigin})+'\n',{mode:0o600,flag:'wx'});
    renameSync(path,preferences);
  } finally { rmSync(d,{recursive:true,force:true}); }
}

function readPrivatePEM(path) {
  if (!path.startsWith('/')) throw new Error('请输入 PEM 的绝对路径。');
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const info=fstatSync(fd);
    if (!info.isFile() || (info.mode&0o077) || info.size>64*1024 ||
        ![process.getuid?.(),Number(process.env.SUDO_UID)].includes(info.uid))
      throw new Error('PEM 须是你或管理员持有的私有文件（0600），不能是链接。');
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

function registrationKey(name) {
  const slug=name.split('/').at(-1).toLowerCase().replace(/[^a-z0-9._-]/g,'-');
  return (/^[a-z0-9]/.test(slug)?slug:'repo-'+slug).slice(0,55);
}

const pending=data=>data?.activation && data.activation!=='active';
const workerPattern=/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

// Suggest a worker ID that is neither active nor revoked (revoked IDs stay reserved).
export function freeWorkerName(status,key) {
  const taken=new Set((status?.workers??[]).map(w=>w.id));
  const base=(key+'-dev').slice(0,60);
  if (!taken.has(base)) return base;
  for (let n=2;;n++) if (!taken.has(base+'-'+n)) return base+'-'+n;
}

export function workerNameProblem(status,name) {
  if (!workerPattern.test(name)) return '执行器名称只能用英文字母、数字、点、下划线和连字符（最多 64 位，以字母或数字开头）。';
  const existing=(status?.workers??[]).find(w=>w.id===name);
  if (existing?.revoked) return '执行器 '+name+' 已注销，名称不可复用，请换一个名称。';
  if (existing) return '执行器 '+name+' 已存在。要给它换新 token，请用菜单 5 → 4 轮换。';
  return null;
}
const readOnly=args=>(args[0]==='auth' && args[1]==='status') || args[0]==='resolve' || args[0]==='queue';

export async function runMenu({ask,pick,confirm:choose,broker=brokerCommand,write=console.log,ctl,upgrade=stageUpgrade,prefs=readPrefs(),remember=savePrefs,onboarding=agentOnboarding}) {
  // Each ctl call starts a Node process. Reuse one registry snapshot per menu
  // action and drop it after anything that may change the registry.
  const runCommand=ctl??runCtl;
  let snapshot=null;
  const run=async (args,options)=>{
    if (args[0]==='auth' && args[1]==='status') return snapshot??=await runCommand(args,options);
    try { return await runCommand(args,options); }
    finally { if (!readOnly(args)) snapshot=null; }
  };
  const askValue=async (label,defaultValue='')=>{
    const raw=(await ask(defaultValue ? label+' ['+defaultValue+']：' : label+'：',{label,defaultValue})).trim();
    return raw||defaultValue;
  };
  const confirm=choose ?? (async question=>/^y(?:es)?$/i.test((await ask(question+' [y/N]：')).trim()));
  const requireValue=value=>{if(!value)throw new Error('未填写，已返回菜单。');return value;};
  const chooseRepo=async ()=>{
    const {repositories}=await run(['auth','status']);
    if (!repositories.length) throw new Error('还没有仓库。先选 1 添加。');
    if(pick){
      const value=await pick('选择仓库',repositories.map((r,i)=>[String(i+1),r.key,(r.paused?'已暂停':'启用')+(r.id?'  ·  ID '+r.id:'')]),
        '已登记仓库  /  '+repositories.length);
      if(value==='0')return null;
      return repositories[Number(value)-1].key;
    }
    repositories.forEach((repo,i)=>write((i+1)+'  '+repo.key+(repo.paused?'（已暂停）':'')));
    const choice=await askValue('选择仓库编号',repositories.length===1?'1':'');
    const selected=repositories[Number(choice)-1];
    if (!selected || !/^[1-9][0-9]*$/.test(choice)) throw new Error('没有选择有效仓库。');
    return selected.key;
  };
  const chooseWorker=async status=>{
    if(!pick)return requireValue(await askValue('执行器名称'));
    const workers=status.workers.filter(w=>!w.revoked);
    if(!workers.length)throw new Error('没有可用的执行器。');
    const selected=await pick('选择执行器',workers.map((w,i)=>{
      const scope=w.wsRepositories??[w.repository];
      return [String(i+1),w.id,'主仓库 '+w.repository+'  ·  '+(scope.length?'订阅 '+scope.join('、'):'未开启 WebSocket')];
    }),'已登记执行器  /  '+workers.length);
    return selected==='0'?null:workers[Number(selected)-1].id;
  };
  const changed=result=>write(pending(result)?'已保存，服务尚未确认生效。请用菜单 4 重试，不要重复登记。':'已生效。');
  const token=result=>{
    changed(result);
    if(result.token)write('执行器 '+result.worker+' 的 token（只显示这一次）\n'+result.token+'\n只交给这台执行器，不放进聊天或仓库。');
  };

  const printOnboarding=(id,origin)=>{
    try {
      const prompt=onboarding({worker:id,origin});
      if(prefs.wsOrigin!==origin){
        prefs={...prefs,wsOrigin:origin};
        try{remember(prefs);}catch{write('未保存独立 WSS 入口偏好。');}
      }
      write('=== 从下一行开始复制给 Agent（不含 token） ===\n'+prompt+'\n=== 复制结束 ===');
    }
    catch(error) { write('可从菜单 7 重新生成接入提示词。'+error.message); }
  };

  for (;;) {
    let choice;
    snapshot=null;
    if(pick){
      let status;
      try { status=await run(['auth','status']); } catch { /* first setup or inaccessible registry */ }
      choice=await pick('管理台',home,summary(status),undefined,{panel:overview(status)});
    } else {
      write(menu);
      choice=await askValue('选择');
    }
    if (choice==='0' || choice==='q' || choice==='退出') return;
    try {
      if(choice==='8')await board({pick,write,run:broker});
      else if(choice==='9')await manage({pick,write,run:broker,askValue,confirm,chooseRepo,queue:run});
      else if (choice==='1') {
        const repo=requireValue(await askValue('GitHub 仓库，格式 owner/repo'));
        const login=requireValue(await askValue('维护者 GitHub 用户名',prefs.login||repo.split('/')[0]));
        const origin=requireValue(await askValue('公网 HTTPS 入口',prefs.origin));
        const key=requireValue(await askValue('仓库简称',registrationKey(repo)));
        const state=await run(['auth','status']);
        const worker=await askValue('执行器名称（输入 - 跳过）',freeWorkerName(state,key));
        if (worker!=='-' && workerNameProblem(state,worker)) throw new Error(workerNameProblem(state,worker));
        const identity=await run(['resolve',repo,login]);
        const auto=Boolean(state.githubAppId);
        write('仓库：'+identity.repository+'；维护者：'+identity.maintainer+'；执行器：'+(worker==='-'?'跳过':worker));
        write('Webhook：'+(auto?'用已授权的 App 创建，不覆盖现有 Hook':'给你 URL 和 Secret，去 GitHub 填一次'));
        if (!(await confirm('确认按上述范围登记'))) continue;
        const args=['repo','add',key,String(identity.repositoryId),String(identity.maintainerId),origin];
        if (auto) args.push('--github',identity.repository);
        const added=await run(args);
        changed(added);
        write('Payload URL：'+added.url);
        if(added.secret)write('Webhook Secret（只显示这一次）：'+added.secret);
        if(added.webhook)write('GitHub Hook：'+(added.webhook.status==='created'?'已创建，去 Recent Deliveries 核对投递。':
          added.webhook.status.startsWith('existing')?'已有同 URL 的 Hook；请核对一次真实签名投递。':'暂未确认；用菜单 5 补建。')+
          (added.webhook.id?' ID '+added.webhook.id:''));
        else write('下一步：GitHub → Settings → Webhooks，选 JSON、Issues 和 Pull request reviews。');
        prefs={...prefs,login:identity.maintainer,origin};
        try { remember(prefs); } catch { write('本次登记不受影响，下次可能需要重填用户名和入口。'); }
        if (worker!=='-') {
          const addedWorker=await run(['worker','add',worker,key]);
          token(addedWorker);
          if(!pending(addedWorker))printOnboarding(worker,prefs.wsOrigin||origin);
        }
      } else if (choice==='2') {
        const key=await chooseRepo();
        if(!key)continue;
        const status=await run(['auth','status']);
        const name=requireValue(await askValue('执行器名称',freeWorkerName(status,key)));
        const problem=workerNameProblem(status,name);
        if (problem) throw new Error(problem);
        const origin=await askValue('WebSocket 公网 HTTPS 入口（非 443 请写端口）',prefs.wsOrigin||prefs.origin);
        if (await confirm('给 '+key+' 登记执行器 '+name)) {
          const addedWorker=await run(['worker','add',name,key]);
          token(addedWorker);
          if(!pending(addedWorker) && origin)printOnboarding(name,origin);
          else write('用菜单 7 生成 Agent 接入提示词。');
        }
      } else if (choice==='3') {
        const key=await chooseRepo();
        if(!key)continue;
        const filter=await askValue('筛选 issue:123 / pr:456 / delivery:ID（留空看最近记录）');
        const rows=await run(['queue',key,...(filter?[filter]:[])]);
        if (!rows.length) write('没有匹配的投递。');
        for (const row of rows) write('#'+row.id+' '+row.state+' · 尝试 '+row.attempts+' 次 · '+
          (row.issue?'Issue #'+row.issue:row.pr?'PR #'+row.pr:row.delivery));
      } else if (choice==='4') {
        const s=await run(['auth','status']);
        write('GitHub App：'+(s.githubAppId?'已登记':'未登记（可手工建 Hook）'));
        for (const r of s.repositories) write(r.key+'：'+(r.paused?'暂停派工':'启用')+(r.rotationPending?'，等待轮换确认':''));
        for (const w of s.workers) write(w.id+' → '+w.repository+'：'+(w.revoked?'已注销':'已登记'));
        if (await confirm('要重新加载已保存的配置吗')) changed(await run(['reload']));
      } else if (choice==='5') {
        if(!pick)write(credentialMenu+' · 7 补建 Webhook · 8 执行器订阅');
        const action=pick?await pick('凭证与订阅',admin,'变更前会再次确认'):await askValue('选择');
        if (['1','2','3','7'].includes(action)) {
          const key=await chooseRepo();
          if(!key)continue;
          const mode={'1':'pause','2':'resume','3':'rotate','7':'hook'}[action];
          const args=['repo',mode,key];
          if (['3','7'].includes(action)) args.push(requireValue(await askValue('GitHub 仓库，格式 owner/repo')),
            requireValue(await askValue('公网 HTTPS 入口',prefs.origin)));
          const labels={'1':'暂停派工','2':'恢复派工','3':'轮换 Webhook Secret','7':'补建 Webhook'};
          if (await confirm('确认对 '+key+' 执行「'+labels[action]+'」')) {
            const result=await run(args);
            if (action==='3') write(result.status==='rotated'?'新签名已验收，旧 Secret 已退役。':'轮换尚未确认；已暂停后续步骤。请按凭证手册重试。');
            else if (action==='7') write('GitHub Hook：'+(result.webhook.status==='created'?'已创建':result.webhook.status.startsWith('existing')?'已有同 URL 的 Hook，请验证签名':'暂未确认'));
            else changed(result);
          }
        } else if (['4','5'].includes(action)) {
          const id=await chooseWorker(pick?await run(['auth','status']):null);
          if(!id)continue;
          if (await confirm((action==='4'?'轮换':'注销')+'执行器 '+id+'，旧 token 会失效')) {
            const result=await run(['worker',action==='4'?'rotate':'revoke',id]);
            if (action==='4') token(result); else changed(result);
          }
        } else if (action==='8') {
          const status=await run(['auth','status']);
          if(!pick){
            for (const r of status.repositories) write('仓库：'+r.key);
            for (const w of status.workers.filter(w=>!w.revoked))
              write(w.id+' → '+(w.wsRepositories?.join('、')||'无'));
          }
          const id=await chooseWorker(status);
          if(!id)continue;
          let keys;
          if(pick){
            const worker=status.workers.find(w=>w.id===id);
            keys=await pick('编辑订阅',status.repositories.map(r=>[r.key,r.key,r.paused?'已暂停':'启用']),
              id+'  /  清空将关闭 WebSocket',worker.wsRepositories??[worker.repository]);
            if(keys==='0')continue;
            if(keys.length>32)throw new Error('最多订阅 32 个仓库。');
            if(!keys.length)keys=['-'];
          } else {
            keys=requireValue(await askValue('完整订阅列表（仓库简称，用空格分开；输入 - 关闭 WebSocket 订阅）')).split(/\s+/);
          }
          if (await confirm(keys[0]==='-'?'确认关闭 '+id+' 的 WebSocket 订阅':'确认替换 '+id+' 的订阅：'+keys.join('、')))
            changed(await run(['worker','subscriptions',id,...keys]));
        } else if (action==='6') {
          write('先在 GitHub 安装只允许管理 Webhooks 的 App。这里只读取其私有 PEM 文件，不把密钥粘进界面。');
          const id=requireValue(await askValue('GitHub App ID（只在首次配置时填写）'));
          const path=requireValue(await askValue('私有 PEM 文件的绝对路径'));
          if (await confirm('核对并保存 GitHub App '+id)) {
            await run(['auth','app-set',id],{input:readPrivatePEM(path)});
            write('GitHub App 已保存。以后不用为每个仓库输入 PAT。');
          }
        }
      } else if (choice==='7') {
        const state=await run(['auth','status']);
        const workers=state.workers.filter(w=>!w.revoked && (w.wsRepositories ?? [w.repository]).length);
        if(!workers.length)throw new Error('没有已启用 WebSocket 订阅的执行器。先选 2 添加，或用菜单 5 → 8 修改订阅。');
        if(!pick)workers.forEach((worker,index)=>write((index+1)+'  '+worker.id));
        const selected=pick?await pick('选择执行器',workers.map((w,i)=>[String(i+1),w.id,
          '订阅 '+(w.wsRepositories??[w.repository]).length+' 个仓库'])):await askValue('执行器编号',workers.length===1?'1':'');
        if(pick && selected==='0')continue;
        const worker=workers[Number(selected)-1];
        if(!/^[1-9][0-9]*$/.test(selected) || !worker)throw new Error('请选择有效的执行器。');
        const origin=requireValue(await askValue('WebSocket 的公网 HTTPS 入口（非 443 请写端口，不加路径）',prefs.wsOrigin||prefs.origin));
        printOnboarding(worker.id,origin);
      } else if (choice==='6') {
        const sha=requireValue(await askValue('待部署的完整 40 位 SHA'));
        write('正在核对 GitHub main 并准备导入包，还不会重启。');
        const plan=await upgrade(sha);
        try {
          write('当前版本：'+(plan.previous??'无')+'\n目标版本：'+plan.target+'\n已核对 main：'+plan.main);
          if (!(await confirm('确认升级 HookHub（会重启服务；失败按原策略回滚）'))) continue;
          await plan.deploy();
          write('已通过目标 SHA 健康检查。重新输入 hh 可打开新版本界面。');
          return;
        } finally { plan.close(); }
      } else write('请选择菜单编号，或输入 0 退出。');
    } catch (error) {
      if (error.name==='AbortError') return;
      if (error.name==='CancelError') continue;
      write('未完成：'+error.message);
    }
  }
}

async function main() {
  if (process.argv.includes('--help')) { console.log(menu); return; }
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('请在交互式终端输入 hh；脚本使用 hookhubctl。');
  if(process.env.TERM && process.env.TERM!=='dumb' && process.stdout.columns>=34 && process.stdout.rows>=10){
    try { await runMenu(terminal()); }
    catch(error){if(error.name!=='AbortError')throw error;}
    return;
  }
  const rl=createInterface({input:process.stdin,output:process.stdout});
  const ctrl=new AbortController();
  rl.once('SIGINT',()=>ctrl.abort());
  try { await runMenu({ask:question=>rl.question(question,{signal:ctrl.signal})}); }
  catch (error) { if(error.name!=='AbortError' && error.code!=='ERR_USE_AFTER_CLOSE')throw error; }
  finally { rl.close(); }
}

if (process.argv[1] && realpathSync(process.argv[1])===fileURLToPath(import.meta.url)) {
  try { await main(); } catch(error) { console.error(error.message);process.exitCode=1; }
}
