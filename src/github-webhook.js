const events=['issues','pull_request_review'];
const ownerRepoPattern=/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/;

export function assertGithubRepository(name) {
  if (typeof name!=='string' || !ownerRepoPattern.test(name) || ['.','..'].includes(name.split('/')[1]))
    throw new Error('Provide an explicit GitHub owner/repository.');
}

export function githubWebhookAdmin(name, token, fetcher=fetch) {
  assertGithubRepository(name);
  if (!/^[A-Za-z0-9_]{15,512}$/.test(token))
    throw new Error('Provide a valid one-time webhook-management token on stdin.');
  const repo='/repos/'+name;
  async function api(path, data, method=data?'POST':'GET') {
    const response=await fetcher(new URL(path,'https://api.github.com'),{
      method, redirect:'error', signal:AbortSignal.timeout(8000),
      headers:{accept:'application/vnd.github+json',authorization:'Bearer '+token,
        ...(data?{'content-type':'application/json'}:{})},
      ...(data?{body:JSON.stringify(data)}:{}),
    });
    // Do not forward the API response body on errors: it can echo a request.
    if (!response.ok) throw new Error('GitHub webhook operation failed (HTTP '+response.status+'). Check authorization and delivery settings.');
    return response.status===204 ? null : response.json();
  }
  async function verify(id) {
    const metadata=await api(repo);
    if (metadata.id!==id || metadata.full_name?.toLowerCase()!==name.toLowerCase())
      throw new Error('GitHub repository does not match the registered numeric ID.');
  }
  async function find({id,url}) {
    await verify(id);
    for (let page=1;page<=10;page++) {
      const hooks=await api(repo+'/hooks?per_page=100&page='+page);
      if (!Array.isArray(hooks)) throw new Error('GitHub returned an invalid webhook list.');
      const matching=hooks.filter(hook=>hook.config?.url===url);
      if (matching.length) {
        const hook=matching[0];
        if (matching.length!==1 || hook.active!==true || hook.config?.content_type!=='json' ||
            String(hook.config?.insecure_ssl??'0')!=='0' || !Array.isArray(hook.events) ||
            hook.events.length!==events.length || !events.every(event=>hook.events.includes(event)))
          throw new Error('A webhook already uses this URL with different settings. Review it in GitHub; it was not changed.');
        if (!Number.isSafeInteger(hook.id) || hook.id<1) throw new Error('GitHub did not return a valid webhook ID.');
        return hook.id;
      }
      if (hooks.length<100) return null;
    }
    throw new Error('Too many hooks to check safely. No webhook was changed.');
  }
  async function ensure({id,secret,url}) {
    const existing=await find({id,url});
    // The API does not disclose the existing secret. Do not assume it matches.
    if (existing) return {status:'existing: verify a signed delivery',id:existing};
    const hook=await api(repo+'/hooks',{
      name:'web',active:true,events,
      config:{url,content_type:'json',insecure_ssl:'0',secret},
    });
    if (!Number.isSafeInteger(hook.id) || hook.id<1) throw new Error('GitHub did not return a webhook ID; check the repository before retrying.');
    return {status:'created',id:hook.id};
  }
  async function rotate({id,url,hookId,secret}) {
    if (!Number.isSafeInteger(hookId) || hookId<1 || await find({id,url})!==hookId)
      throw new Error('The planned webhook changed; it was not rotated.');
    await api(repo+'/hooks/'+hookId+'/config',{secret},'PATCH');
    // Acceptance of the ping API isn't proof: the local receiver will only
    // confirm the rotation when it receives a ping signed by the new key.
    await api(repo+'/hooks/'+hookId+'/pings',undefined,'POST');
  }
  return {verify,ensure,find,rotate};
}
