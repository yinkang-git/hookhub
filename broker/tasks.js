import {randomUUID} from 'node:crypto';
import {check,id} from './state.js';

export function coordinator(db,{proof,session,policies,git}){
  const {stmt,log,now,atomic}=db;
  const busy=new Set();
  function policy(worker,row){
    const p=policies.find(p=>p.repo===row.signal.repositoryId&&p.key===row.repo&&p.workers.includes(worker));
    check(p&&['start','revise'].includes(p.level),'notify-only');
    return p;
  }
  const find=t=>stmt('SELECT * FROM tasks WHERE task=?').get(t);
  function active(token,t){
    const worker=db.authenticate(token);
    const task=find(t);
    check(task&&task.worker===worker&&task.expires>now()&&['working','publishing'].includes(task.state),'inactive');
    return task;
  }
  function expire(){
    for(const t of stmt("SELECT * FROM tasks WHERE state IN ('working','publishing') AND expires<=?").all(now())){
      stmt("UPDATE tasks SET state='stale',updated=? WHERE task=?").run(now(),t.task);
      log(t.worker,t.task,'stale');
    }
  }
  function approved(worker,signal){
    return stmt('SELECT 1 FROM approvals WHERE worker=? AND signal=? AND expires>?').get(worker,signal,now());
  }
  async function inspect(token,signal,write=false,reuse){
    const worker=db.authenticate(token);
    check(id(signal));
    const row=await proof(worker,signal);
    const p=policy(worker,row);
    const s=row.signal;
    const prior=stmt('SELECT * FROM tasks WHERE signal=? AND worker=?').get(signal,worker);
    const review=s.kind==='review-signal';
    let previous;
    if(review){
      check(p.level==='revise'&&(prior||approved(worker,signal)),'review-unconfirmed');
      previous=stmt("SELECT * FROM tasks WHERE repo=? AND pr=? AND worker=? AND head=? AND state='submitted'").get(p.repo,s.pull,worker,s.commit);
      check(previous,'unknown-pr');
    }else check(s.kind==='issue-ready-signal');
    if(reuse)check(p===reuse.p,'policy-changed');
    const api=reuse?.api??await session(p,write);
    if(reuse)await api.verifyTarget();
    const issue=previous?.issue??s.issue;
    const data=await api.issue(issue);
    const feedback=review?await api.review(previous,s,prior?.head):null;
    const epoch=review?'review:'+s.review:data.epoch;
    return {p,worker,api,issue,epoch,data,previous,feedback};
  }
  async function start(token,signal){
    const actor=db.authenticate(token);
    check(id(signal));
    const existing=stmt('SELECT * FROM tasks WHERE worker=? AND signal=?').get(actor,signal);
    if(existing&&!['working','publishing'].includes(existing.state))return {task:existing};
    const {p,worker,api,issue,epoch,data,previous,feedback}=await inspect(token,signal);
    const base=previous?.head??await api.base();
    check(!previous||previous.target===api.target);
    // Recheck the grant after potentially slow GitHub calls.
    const confirmed=await proof(worker,signal);
    check(policy(worker,confirmed)===p);
    const task=atomic(()=>{
      db.authenticate(token);
      expire();
      const old=stmt('SELECT * FROM tasks WHERE signal=? OR (repo=? AND issue=? AND epoch=?)').get(signal,p.repo,issue,epoch);
      if(old){
        check(old.worker===worker&&old.signal===signal&&old.epoch===epoch,'already-assigned');
        return old;
      }
      if(previous)check(approved(worker,signal),'review-unconfirmed');
      check(!stmt("SELECT 1 FROM tasks WHERE repo=? AND issue=? AND state IN ('working','publishing')").get(p.repo,issue),'busy');
      const usage=stmt(`SELECT sum(state IN ('working','publishing')) AS running,
        sum(created>=?) AS recent FROM tasks WHERE worker=?`).get(now()-86400000,worker);
      check(usage.running<p.parallel&&usage.recent<p.daily,'budget');
      const reserved=stmt('SELECT coalesce(sum(cost),0) AS total FROM tasks WHERE repo=? AND created>=?').get(p.repo,now()-86400000).total;
      check(reserved+(p.reserveCents??0)<=(p.dailyCents??0),'budget');
      const task=randomUUID();
      const branch=previous?.branch??'agent/issue-'+issue+'-'+task;
      stmt(`INSERT INTO tasks(task,repo,issue,epoch,worker,signal,kind,branch,base,target,state,expires,created,updated,pr,cost)
        VALUES(?,?,?,?,?,?,?,?,?,?,'working',?,?,?,?,?)`).run(task,p.repo,issue,epoch,worker,signal,previous?'review':'issue',
          branch,base,api.target,now()+p.minutes*60000,now(),now(),previous?.pr??null,p.reserveCents??0);
      log(worker,task,'working');
      return find(task);
    });
    return {task,issue:data,feedback,slug:p.slug};
  }
  async function context(token,t,write,reuse){
    const task=active(token,t);
    const ctx=await inspect(token,task.signal,write,reuse);
    check(ctx.p.repo===task.repo&&ctx.issue===task.issue&&ctx.epoch===task.epoch&&ctx.api.target===task.target);
    check(policy(task.worker,await proof(task.worker,task.signal))===ctx.p);
    active(token,t);
    return {...ctx,task};
  }
  async function submit(token,t,bundle){
    check(!busy.has(t),'busy');
    busy.add(t);
    try{
      const old=find(t);
      if(old?.worker===db.authenticate(token)&&old.state==='submitted')return old;
      const {task,p,api}=await context(token,t,true);
      const guard=async head=>{
        await context(token,t,false,{p,api});
        const current=active(token,t);
        check(!current.head||current.head===head,'different-retry');
        if(!current.head){
          atomic(()=>{
            stmt("UPDATE tasks SET state='publishing',head=?,updated=? WHERE task=?").run(head,now(),t);
            log(task.worker,t,'publishing');
          });
        }
      };
      const head=await git.push(p,task,api.token,bundle,guard);
      await guard(head);
      const pr=await api.publish(task,head);
      return atomic(()=>{
        active(token,t);
        stmt("UPDATE tasks SET state='submitted',pr=?,updated=? WHERE task=?").run(pr,now(),t);
        log(task.worker,t,'submitted');
        return find(t);
      });
    } finally {busy.delete(t);}
  }
  return {start,submit,expire,
    async report(token,t,stage){
      check(['coding','testing','tested'].includes(stage));
      const task=active(token,t);
      check(task.state==='working'&&await proof(task.worker,task.signal));
      return atomic(()=>{
        active(token,t);
        const current=stmt("SELECT action FROM audit WHERE task=? AND action LIKE 'progress:%' ORDER BY seq DESC LIMIT 1").get(t);
        const stages=['progress:coding','progress:testing','progress:tested'];
        const action='progress:'+stage;
        check(stages.indexOf(action)>=stages.indexOf(current?.action),'out-of-order');
        if(current?.action!==action){
          log(task.worker,t,action);
          stmt('UPDATE tasks SET updated=? WHERE task=?').run(now(),t);
        }
        return {stage};
      });
    },
    async checkout(token,t){
      const {p,api,task}=await context(token,t,false);
      const bundle=await git.read(p,task,api.token);
      check(policy(task.worker,await proof(task.worker,task.signal))===p);
      active(token,t);
      return bundle;
    },
    block(token,t){
      check(!busy.has(t),'busy');
      return atomic(()=>{
        const task=active(token,t);
        check(task.state==='working');
        stmt("UPDATE tasks SET state='blocked',updated=? WHERE task=?").run(now(),t);
        log(task.worker,t,'blocked');
        return find(t);
      });
    },
    async reconcile(){
      expire();
      const sessions=new Map();
      const repos=policies.map(p=>p.repo);
      if(!repos.length)return;
      const slots=repos.map(()=>'?').join(',');
      const pending=stmt(`SELECT * FROM tasks WHERE state='submitted' AND repo IN (${slots})
        ORDER BY updated,task LIMIT 10`).all(...repos);
      for(const t of pending){
        const p=policies.find(x=>x.repo===t.repo);
        if(!p)continue;
        try{
          // Reuse a read grant for this sweep only. No cross-request token cache.
          if(!sessions.has(p.repo))sessions.set(p.repo,session(p));
          const pr=await (await sessions.get(p.repo)).pull(t);
          const state=pr.merged?'merged':pr.state==='closed'?'closed':'submitted';
          atomic(()=>{
            stmt('UPDATE tasks SET state=?,updated=? WHERE task=?').run(state,now(),t.task);
            if(state!==t.state)log(t.worker,t.task,state);
          });
        }catch{stmt('UPDATE tasks SET updated=? WHERE task=?').run(now(),t.task);}
      }
    },
  };
}
