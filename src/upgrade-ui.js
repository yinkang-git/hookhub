import { spawnSync } from 'node:child_process';
import { chownSync, chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync,
  mkdtempSync, openSync, readSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertSHA, currentRevision } from '../deploy/release-core.mjs';

const root='/opt/hookhub';
const github='https://github.com/yinkang-git/hookhub.git';
const mainRef='refs/remotes/origin/main';
const cleanEnv={PATH:'/usr/sbin:/usr/bin:/sbin:/bin',LANG:'C'};

function adminPath(path,directory) {
  const file=lstatSync(path);
  if (realpathSync(path)!==path || file.uid!==0 || (file.mode&0o022) ||
      (directory?!file.isDirectory():!file.isFile())) throw new Error('部署只接受管理员持有的可信工具和目录。');
}

export async function reviewedMain(fetcher=fetch) {
  const result=await fetcher('https://api.github.com/repos/yinkang-git/hookhub/git/ref/heads/main',{
    redirect:'error',signal:AbortSignal.timeout(6000),headers:{accept:'application/vnd.github+json'},
  });
  if (!result.ok) throw new Error('无法独立核对 GitHub main。请稍后重试，或使用已审核的离线部署包。');
  const body=await result.json();
  if (body.ref!=='refs/heads/main' || body.object?.type!=='commit') throw new Error('GitHub 返回的 main 引用无效。');
  return assertSHA(body.object.sha);
}

export function verifyPlan(target,expected,fetched,chain) {
  assertSHA(target);
  if (assertSHA(expected)!==assertSHA(fetched)) throw new Error('拉取时 main 已变化，请重新核对。');
  if (!chain.split('\n').includes(target)) throw new Error('目标不在当前 main 的第一父链上。');
}

function command(bin,args,opts={}) {
  const r=spawnSync(bin,args,{encoding:'utf8',env:cleanEnv,timeout:120_000,maxBuffer:4*1024*1024,...opts});
  if (r.error || r.status!==0) throw new Error(opts.stdio==='inherit' ?
    '部署工具报告失败，请看上方健康检查与回滚结果。' : '无法完成部署预检，请检查网络和 hookhub-check 用户。');
  return r.stdout?.trim();
}

function copyBundle(source,dest,owner) {
  const fd=openSync(source,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const info=fstatSync(fd);
    const limit=64*1024*1024;
    if (!info.isFile() || info.uid!==owner || info.size<1 || info.size>limit)
      throw new Error('取得的 Git bundle 不符合离线导入要求。');
    const bytes=Buffer.alloc(info.size);
    let size=0;
    while (size<bytes.length) {
      const n=readSync(fd,bytes,size,bytes.length-size,null);
      if (!n) throw new Error('Git bundle 在审核期间发生变化。');
      size+=n;
    }
    if (fstatSync(fd).size!==info.size) throw new Error('Git bundle 在审核期间发生变化。');
    writeFileSync(dest,bytes,{flag:'wx',mode:0o600});
  } finally { closeSync(fd); }
}

export async function stageUpgrade(target) {
  assertSHA(target);
  if (process.getuid?.()!==0) throw new Error('请从服务器已安装的 hh 入口发起部署。');
  for (const p of ['/opt',root]) adminPath(p,true);
  const tools=realpathSync(fileURLToPath(new URL('../deploy',import.meta.url)));
  if (!/^\/opt\/hookhub\/releases\/[a-f0-9]{40}\/deploy$/.test(tools))
    throw new Error('升级必须从正在运行的可信版本进入，不要从可写 checkout 以 root 启动。');
  for (const p of [join(root,'releases'),dirname(tools),tools]) adminPath(p,true);
  const release=join(tools,'hookhub-release');
  adminPath(release,false);
  const previous=currentRevision(root);
  if (previous!==tools.split('/').at(-2)) throw new Error('当前已切换版本。请退出并重新打开 hh。');
  if (target===previous) throw new Error('目标 SHA 已是当前版本，不会重复部署。');
  const verifier=Number(command('/usr/bin/id',['-u','hookhub-check']));
  const group=Number(command('/usr/bin/id',['-g','hookhub-check']));
  if (!Number.isSafeInteger(verifier) || verifier<=0 || !Number.isSafeInteger(group) || group<=0 ||
      command('/usr/bin/id',['-G','hookhub-check'])!==String(group))
    throw new Error('hookhub-check 必须是无附加组的非 root 用户。');
  const expected=await reviewedMain();
  const dir=mkdtempSync(join(root,'.hh-upgrade-'));
  const close=()=>rmSync(dir,{force:true,recursive:true});
  try {
    chmodSync(dir,0o711);
    const workspace=join(dir,'fetch');
    mkdirSync(workspace,{mode:0o700});
    chownSync(workspace,verifier,group);
    const git=(...args)=>command('/usr/sbin/runuser',['-u','hookhub-check','--','/usr/bin/env','-i',
      'PATH=/usr/bin:/bin','LANG=C','HOME='+workspace,'GIT_CONFIG_NOSYSTEM=1','GIT_CONFIG_GLOBAL=/dev/null',
      'GIT_TERMINAL_PROMPT=0','GIT_ALLOW_PROTOCOL=https','/usr/bin/git','-C',workspace,...args],{cwd:workspace});
    git('init','--bare','--quiet');
    git('fetch','--quiet','--no-tags',github,'+refs/heads/main:'+mainRef);
    verifyPlan(target,expected,git('rev-parse',mainRef),git('rev-list','--first-parent',mainRef));
    const external=join(workspace,'main.bundle'), bundle=join(dir,'reviewed.bundle');
    git('bundle','create',external,mainRef);
    copyBundle(external,bundle,verifier);
    return {previous,target,main:expected,close,deploy() {
      if (currentRevision(root)!==previous) throw new Error('当前版本已变化，请重新预检。');
      command('/bin/sh',[release,'deploy',target,'--bundle',bundle,'--main-sha',expected,'--expected-current',previous],{
        env:{...cleanEnv,HOOKHUB_DEPLOY_NODE:process.execPath},stdio:'inherit',timeout:undefined,
      });
    }};
  } catch (error) { close(); throw error; }
}
