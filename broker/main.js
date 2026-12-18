import {createPrivateKey} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {openBroker,check,id,digest} from './state.js';
import {createBroker,proofClient} from './server.js';
import {github} from './github.js';
import {transport} from './git.js';

process.umask(0o077);
const env=process.env;
const db=openBroker(join(env.STATE_DIRECTORY||'/var/lib/gitbroker','broker.sqlite'));
const [cmd,worker,signal]=process.argv.slice(2);
if(cmd==='serve'){
  const policy=JSON.parse(readFileSync(env.BROKER_POLICY||'/etc/gitbroker/policy.json','utf8'));
  check(id(policy.appId)&&id(policy.port)&&policy.port<=65535);
  const key=createPrivateKey(readFileSync(join(env.CREDENTIALS_DIRECTORY,'broker.pem')));
  check(key.asymmetricKeyType==='rsa'&&key.asymmetricKeyDetails.modulusLength>=2048);
  const {server,jobs}=createBroker(db,{policies:policy.repositories,git:transport,
    session:github({key,appId:policy.appId}),proof:proofClient('/run/hookhub-proof/delivery.sock')});
  db.log('admin',null,'policy:'+digest(JSON.stringify(policy.repositories)));
  server.listen(policy.port,'127.0.0.1');
  let running=false;
  const timer=setInterval(async()=>{
    if(running)return;
    running=true;
    try{await jobs.reconcile();}catch{console.error('Reconciliation unavailable');}
    finally{running=false;}
  },60000);
  process.once('SIGTERM',()=>{clearInterval(timer);server.close();});
}else{
  try{
    if(cmd==='invite'){
      check(process.stdout.isTTY,'terminal-required');
      console.log(db.invite(worker));
    }else if(cmd==='revoke')db.revoke(worker);
    else if(cmd==='approve-review')db.approve(worker,Number(signal));
    else if(cmd==='board')console.log(JSON.stringify(db.board()));
    else throw Error('serve | invite WORKER | revoke WORKER | approve-review WORKER SIGNAL | board');
  }finally{db.close();}
}
