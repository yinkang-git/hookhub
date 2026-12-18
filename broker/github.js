import {appJWT} from '../src/github-app.js';
import {id,check} from './state.js';

const sha=s=>typeof s==='string'&&/^[a-f0-9]{40}$/.test(s);
export function github(app,fetcher=fetch){
  async function api(auth,path,body){
    const res=await fetcher('https://api.github.com'+path,{
      method:body?'POST':'GET',signal:AbortSignal.timeout(15000),redirect:'error',
      headers:{authorization:'Bearer '+auth,'user-agent':'hookhub-gitbroker',
        accept:'application/vnd.github+json','content-type':'application/json'},
      body:body?JSON.stringify(body):undefined,
    });
    if(!res.ok)throw Error('GitHub HTTP '+res.status);
    return res.json();
  }
  return async function session(policy,write=false){
    const {repo,slug}=policy;
    check(id(repo)&&/^[\w.-]+\/[\w.-]+$/.test(slug)&&!slug.split('/').some(s=>s==='.'||s==='..'));
    const prefix='/repos/'+slug;
    const jwt=appJWT(app,Math.floor(Date.now()/1000));
    const installation=await api(jwt,prefix+'/installation');
    check(id(installation.id)&&installation.app_id===app.appId&&!installation.suspended_at);
    const permissions={contents:write?'write':'read',issues:'read',pull_requests:write?'write':'read'};
    const access=await api(jwt,'/app/installations/'+installation.id+'/access_tokens',
      {repository_ids:[repo],permissions});
    const ttl=Date.parse(access.expires_at)-Date.now();
    check(ttl>30000&&ttl<=3660000&&typeof access.token==='string'&&/^[\w.-]{15,1024}$/.test(access.token));
    check(access.repositories?.length===1&&access.repositories[0].id===repo);
    const wanted={...permissions,metadata:'read'};
    check(Object.entries(access.permissions).every(([k,v])=>wanted[k]===v) &&
      Object.entries(permissions).every(([k,v])=>access.permissions[k]===v));
    const get=(path,body)=>api(access.token,prefix+path,body);
    const metadata=await get('');
    check(metadata.id===repo&&metadata.full_name.toLowerCase()===slug.toLowerCase()&&!metadata.archived);
    const target=metadata.default_branch;
    check(typeof target==='string'&&/^[a-zA-Z0-9][\w./-]*$/.test(target)&&!target.includes('..')&&!target.startsWith('agent/'));
    return {
      token:access.token,target,
      async verifyTarget(){
        const current=await get('');
        check(current.id===repo&&!current.archived&&current.default_branch===target&&
          current.full_name.toLowerCase()===slug.toLowerCase(),'target-changed');
      },
      async base(){
        const head=(await get('/commits/'+encodeURIComponent(target))).sha;
        check(sha(head));return head;
      },
      async issue(number){
        check(id(number));
        const path='/issues/'+number;
        const item=await get(path);
        check(item.number===number&&!item.pull_request&&item.state==='open'&&
          item.labels.some(x=>x.name===policy.label),'not-ready');
        let last;
        for(let page=1;page<=10;page++){
          const events=await get(path+'/events?per_page=100&page='+page);
          for(const e of events)if(['labeled','unlabeled'].includes(e.event)&&e.label?.name===policy.label)last=e;
          if(events.length<100)break;
          check(page<10,'event-limit');
        }
        check(last?.event==='labeled'&&id(last.id)&&policy.maintainers.includes(last.actor?.id),'not-authorized');
        return {epoch:String(last.id),title:item.title,body:item.body??''};
      },
      async pull(task){
        check(id(task.pr));
        const p=await get('/pulls/'+task.pr);
        check(p.number===task.pr&&p.head.repo?.id===repo&&p.head.ref===task.branch&&p.base.ref===task.target);
        return p;
      },
      async review(task,signal,published){
        const p=await this.pull(task);
        check(p.state==='open'&&(p.head.sha===signal.commit||p.head.sha===published)&&task.head===signal.commit&&id(signal.review));
        const review=await get('/pulls/'+task.pr+'/reviews/'+signal.review);
        check(review.id===signal.review&&review.commit_id===task.head&&
          review.state==='CHANGES_REQUESTED'&&policy.maintainers.includes(review.user?.id),'review-unconfirmed');
        return review.body??'';
      },
      async publish(task,head){
        check(write&&sha(head));
        const owner=slug.split('/')[0];
        const found=await get('/pulls?state=all&head='+encodeURIComponent(owner+':'+task.branch));
        check(found.length<=1&&(!task.pr||found.length===1),'ambiguous-pr');
        const p=found[0]??await get('/pulls',{head:task.branch,base:target,
          title:'Resolve issue #'+task.issue,body:'Closes #'+task.issue+'\n\nHookHub task '+task.task});
        check(p.state==='open'&&p.head.repo?.id===repo&&p.head.ref===task.branch&&p.head.sha===head&&
          p.base.ref===target&&id(p.number)&&(!task.pr||task.pr===p.number),'pr-mismatch');
        return p.number;
      },
    };
  };
}
