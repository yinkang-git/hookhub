import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readRevision, SHA } from './revision.js';

const sourceRoot='https://raw.githubusercontent.com/yinkang-git/hookhub';
const safeId=/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export function agentOnboarding({worker,origin,revision=readRevision()}) {
  if (!SHA.test(revision??''))
    throw new Error('当前不是已部署的固定版本，无法生成可验证的接入提示词。');
  if (!safeId.test(worker)) throw new Error('执行器名称不合法。');
  let base;
  try { base=new URL(origin); } catch { throw new Error('填 HTTPS 公网入口，不带路径。'); }
  if(base.protocol!=='https:' || base.username || base.password || base.pathname!=='/' || base.search || base.hash)
    throw new Error('填 HTTPS 公网入口，不带路径、凭据或参数。');
  const endpoint='wss://'+base.host+'/v1/ws/workers/'+worker;
  const hash=file=>createHash('sha256').update(readFileSync(new URL('../agent/'+file,import.meta.url))).digest('hex');
  return [
    '**仅接收通知，不会自动唤醒模型。新建 Issue 不触发派工；维护者添加就绪标签后请检查 inbox。**',
    '目标 '+endpoint+'，公网端口 '+(base.port||'443')+'。非默认端口必须在 HTTPS 入口中明确指定。',
    '请作为我的开发 Agent 接入 HookHub，使用本机受信任的 shell。你不需要 clone HookHub，不需要设置 SSH 隧道，也不绑定 Pi 或其他特定框架。',
    '1. 把下列两个文件下载到用户自己的工具目录，不进业务仓库。下载后先验证 SHA-256；不匹配就停止。读取 SKILL.md，按其步骤使用工具；不支持 Skill 的 Agent 直接把它当操作说明。',
    'receive.mjs: '+sourceRoot+'/'+revision+'/agent/receive.mjs',
    'SHA-256: '+hash('receive.mjs'),
    'SKILL.md: '+sourceRoot+'/'+revision+'/agent/SKILL.md',
    'SHA-256: '+hash('SKILL.md'),
    '2. 检查本机 Node.js 24+；没有时，从 Node.js 官方渠道安装到用户环境，若需授权再问。无需 npm 安装或后台服务。',
    '3. 在我可操作的本机终端运行：node receive.mjs listen '+endpoint,
    '让我只在该终端的隐藏提示输入执行器 token 一次。不要在聊天、命令参数、文件、日志或模型上下文中收集或保存 token。没有可交互终端时，给我这条命令，不假装已经接入。',
    '可用 node receive.mjs status '+endpoint+' 离线查看待处理数量。连接异常时可在同一可信终端运行 node receive.mjs doctor '+endpoint+'，由用户隐藏输入令牌。诊断不领取消息，需网关支持 HEAD。',
    '4. 确认出现 ready，再用 node receive.mjs inbox '+endpoint+' 查看队列。接下来按 Skill 处理：只接已复核且授权的 Issue；Review 只通知，得到我确认后才继续修改。GitHub 写权限使用本机已授权的身份，不从 HookHub 获取；不要合并或部署。',
  ].join('\n');
}
