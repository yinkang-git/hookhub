import {DatabaseSync} from 'node:sqlite';
import {createHash,randomBytes} from 'node:crypto';

export const digest=value=>createHash('sha256').update(value).digest('hex');
const secret=()=>randomBytes(32).toString('hex');
export const id=n=>Number.isSafeInteger(n)&&n>0;
export const name=s=>typeof s==='string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(s);
export class Denied extends Error {}
export function check(ok,reason='denied'){
  if(!ok)throw new Denied(reason);
}

export function openBroker(path,now=Date.now){
  const db=new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
  check([0,1].includes(db.prepare('PRAGMA user_version').get().user_version),'unknown-format');
  db.exec(`
    BEGIN IMMEDIATE;
    CREATE TABLE IF NOT EXISTS devices(worker TEXT PRIMARY KEY, code TEXT UNIQUE, expires INTEGER,
      verifier TEXT UNIQUE, seen INTEGER);
    CREATE TABLE IF NOT EXISTS audit(seq INTEGER PRIMARY KEY, at INTEGER, worker TEXT, task TEXT, action TEXT);
    CREATE TABLE IF NOT EXISTS tasks(
      task TEXT PRIMARY KEY, repo INTEGER NOT NULL, issue INTEGER NOT NULL, epoch TEXT NOT NULL,
      worker TEXT NOT NULL, signal INTEGER UNIQUE NOT NULL, kind TEXT NOT NULL,
      branch TEXT NOT NULL, base TEXT NOT NULL, target TEXT NOT NULL, state TEXT NOT NULL,
      expires INTEGER NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL,
      pr INTEGER, head TEXT, cost INTEGER DEFAULT 0, attempts INTEGER DEFAULT 1,
      UNIQUE(repo,issue,epoch));
    CREATE INDEX IF NOT EXISTS task_slots ON tasks(worker,state,expires);
    CREATE INDEX IF NOT EXISTS task_recent ON tasks(updated DESC);
    CREATE INDEX IF NOT EXISTS task_budget ON tasks(repo,created);
    CREATE INDEX IF NOT EXISTS task_log ON audit(task,seq);
    CREATE TABLE IF NOT EXISTS approvals(signal INTEGER PRIMARY KEY, worker TEXT, expires INTEGER);
    PRAGMA user_version=1;
    COMMIT;`);
  const stmt=sql=>db.prepare(sql);
  function atomic(fn){
    db.exec('BEGIN IMMEDIATE');
    try { const r=fn();db.exec('COMMIT');return r; }
    catch(e){db.exec('ROLLBACK');throw e;}
  }
  const log=(worker,task,action)=>stmt('INSERT INTO audit(at,worker,task,action) VALUES(?,?,?,?)').run(now(),worker,task,action);
  function revoke(worker){
    check(name(worker));
    stmt('DELETE FROM devices WHERE worker=?').run(worker);
    stmt('DELETE FROM approvals WHERE worker=?').run(worker);
    stmt("UPDATE tasks SET state='cancelled',updated=? WHERE worker=? AND state IN ('working','blocked','publishing')").run(now(),worker);
    log(worker,null,'revoked');
  }
  function authenticate(token){
    check(typeof token==='string' && /^[a-f0-9]{64}$/.test(token));
    const device=stmt('SELECT worker FROM devices WHERE verifier=?').get(digest(token));
    check(device);
    stmt('UPDATE devices SET seen=? WHERE worker=? AND (seen IS NULL OR seen<?)').run(now(),device.worker,now()-60000);
    return device.worker;
  }
  return {
    close:()=>db.close(),atomic,stmt,log,now,authenticate,
    invite(worker){
      check(name(worker));
      const code=secret();
      return atomic(()=>{
        check(!stmt('SELECT 1 FROM devices WHERE worker=? AND verifier IS NOT NULL').get(worker),'revoke-first');
        stmt('INSERT OR REPLACE INTO devices(worker,code,expires) VALUES(?,?,?)').run(worker,digest(code),now()+300000);
        log(worker,null,'invite');
        return code;
      });
    },
    pair(worker,code){
      check(name(worker)&&typeof code==='string'&&/^[a-f0-9]{64}$/.test(code));
      const token=secret();
      return atomic(()=>{
        check(stmt('UPDATE devices SET code=NULL,expires=NULL,verifier=?,seen=? WHERE worker=? AND code=? AND expires>?')
          .run(digest(token),now(),worker,digest(code),now()).changes===1);
        log(worker,null,'paired');
        return token;
      });
    },
    revoke:worker=>atomic(()=>revoke(worker)),
    approve(worker,signal){
      check(name(worker)&&id(signal));
      atomic(()=>{
        stmt('INSERT OR REPLACE INTO approvals VALUES(?,?,?)').run(signal,worker,now()+900000);
        log(worker,null,'review-approved:'+signal);
      });
    },
    board(){
      return {
        tasks:stmt('SELECT * FROM tasks ORDER BY updated DESC LIMIT 100').all(),
        devices:stmt('SELECT worker,seen,verifier IS NOT NULL AS paired FROM devices').all(),
        audit:stmt('SELECT * FROM audit ORDER BY seq DESC LIMIT 100').all(),
      };
    },
  };
}
