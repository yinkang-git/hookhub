import { assertGithubRepository } from './github-webhook.js';
import { installationToken } from './github-app.js';

const username=/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const integer=n=>Number.isSafeInteger(n) && n>0;

export async function resolveGithubIdentity(name,login,app,{fetcher=fetch,mint=installationToken}={}) {
  assertGithubRepository(name);
  if (typeof login!=='string' || !username.test(login)) throw new Error('请输入维护者的 GitHub 用户名。');
  async function get(path,token) {
    return fetcher(new URL(path,'https://api.github.com'),{redirect:'error',signal:AbortSignal.timeout(8000),
      headers:{accept:'application/vnd.github+json',...(token?{authorization:'Bearer '+token}:{})}});
  }
  const repoPath='/repos/'+name;
  let repository=await get(repoPath);
  if (repository.status===404 && app) {
    const token=await mint(app,name,null,{fetcher});
    repository=await get(repoPath,token);
  }
  if (!repository.ok) throw new Error('读取不到此 GitHub 仓库。请检查仓库名；私有仓库需先授权 GitHub App。');
  const info=await repository.json();
  const maintainer=await get('/users/'+login);
  if (!maintainer.ok) throw new Error('读取不到维护者。请检查 GitHub 用户名。');
  const user=await maintainer.json();
  if (!integer(info.id) || info.full_name?.toLowerCase()!==name.toLowerCase() ||
      !integer(user.id) || user.login?.toLowerCase()!==login.toLowerCase() || user.type!=='User')
    throw new Error('GitHub 返回的仓库或维护者身份不匹配。');
  return {repository:info.full_name,repositoryId:info.id,maintainer:user.login,maintainerId:user.id};
}
