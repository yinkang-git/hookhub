import {spawn} from 'node:child_process';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {check} from './state.js';

export const limit=16*1024*1024;
export function run(cwd,args,{input,token,max=limit,timeout=90000}={}){
  return new Promise((resolve,reject)=>{
    const env={PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,
      GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:process.platform==='win32'?'NUL':'/dev/null',
      GIT_TERMINAL_PROMPT:'0',GIT_ALLOW_PROTOCOL:'https',GIT_NO_REPLACE_OBJECTS:'1',
      GIT_CONFIG_COUNT:'0',GIT_LITERAL_PATHSPECS:'1'};
    if(token)Object.assign(env,{GIT_CONFIG_COUNT:'1',GIT_CONFIG_KEY_0:'http.https://github.com/.extraHeader',
      GIT_CONFIG_VALUE_0:'Authorization: Basic '+Buffer.from('x-access-token:'+token).toString('base64')});
    const git=spawn('git',['-c','core.hooksPath=/dev/null','-c','http.followRedirects=false',
      '-c','protocol.file.allow=never','-c','gc.auto=0','-c','fetch.fsckObjects=true',...args],
      {cwd,env,windowsHide:true,timeout,killSignal:'SIGKILL',stdio:['pipe','pipe','ignore']});
    const chunks=[];
    let total=0;
    git.stdout.on('data',chunk=>{
      total+=chunk.length;
      if(total>max)git.kill('SIGKILL');else chunks.push(chunk);
    });
    git.stdin.on('error',()=>{});
    git.stdin.end(input);
    // Name only the subcommand: arguments may hold refs, paths or remotes.
    const action=/^[a-z-]{2,20}$/.test(args[0])?args[0]:'operation';
    git.on('error',()=>reject(Error('Git unavailable')));
    git.on('close',(code,signal)=>code===0&&total<=max?resolve(Buffer.concat(chunks)):
      reject(Error('Git '+action+' '+(total>max?'output limit':signal==='SIGKILL'?'timed out':'failed'))));
  });
}

export async function unpack(dir,{head,pack}){
  check(typeof head==='string'&&/^[a-f0-9]{40}$/.test(head)&&typeof pack==='string'&&pack.length<=Math.ceil(limit/3)*4);
  const input=Buffer.from(pack,'base64');
  check(input.length<=limit&&input.length>=32&&input.toString('base64')===pack);
  await run(dir,['index-pack','--strict','--stdin','--max-input-size='+limit],{input});
  check((await run(dir,['cat-file','-t',head])).toString().trim()==='commit');
}
export async function makePack(dir,head,base){
  check(/^[a-f0-9]{40}$/.test(head)&&(!base||/^[a-f0-9]{40}$/.test(base)));
  const body=await run(dir,['pack-objects','--stdout','--revs'],{input:head+'\n'+(base?'^'+base+'\n':'')});
  return {head,pack:body.toString('base64')};
}

export async function validate(dir,base,head){
  check(head!==base,'empty');
  const history=(await run(dir,['rev-list','--parents','--max-count=33',base+'..'+head])).toString().trim().split('\n');
  check(history.length<=32,'history-limit');
  let expected=head;
  for(const line of history){
    const [commit,parent,...rest]=line.split(' ');
    check(commit===expected&&parent&&rest.length===0,'nonlinear');
    expected=parent;
    const diff=await run(dir,['diff-tree','--raw','-r','--no-renames','--no-abbrev','-z',parent,commit],{max:256*1024});
    const fields=new TextDecoder('utf-8',{fatal:true}).decode(diff).split('\0');
    check(fields.length<=401,'file-limit');
    for(let i=0;i<fields.length-1;i+=2){
      const file=fields[i+1],mode=fields[i].split(' ')[1];
      check(['100644','100755','000000'].includes(mode)&&
        !/(^|\/)\.git(?:hub|modules|attributes)?(\/|$)/i.test(file)&&
        !/[\\:\x00-\x1f]/.test(file),'forbidden-path');
    }
  }
  check(expected===base,'wrong-base');
}

async function temporary(fn){
  const dir=await mkdtemp(join(tmpdir(),'gitbroker-'));
  try{
    await run(dir,['init','--bare','--template=','.']);
    return await fn(dir);
  } finally {await rm(dir,{recursive:true,force:true});}
}
function remote(p){return 'https://github.com/'+p.slug+'.git';}
async function prepare(dir,p,task,token){
  const ref='refs/heads/'+(task.kind==='review'?task.branch:task.target);
  await run(dir,['fetch','--no-tags','--no-recurse-submodules',remote(p),ref+':refs/base/source'],{token});
  await run(dir,['merge-base','--is-ancestor',task.base,'refs/base/source']);
}
export const transport={
  read:(p,task,token)=>temporary(async dir=>{
    await prepare(dir,p,task,token);
    return makePack(dir,task.base);
  }),
  push:(p,task,token,bundle,guard)=>temporary(async dir=>{
    await prepare(dir,p,task,token);
    await unpack(dir,bundle);
    const {head}=bundle;
    await validate(dir,task.base,head);
    const ref='refs/heads/'+task.branch;
    const current=(await run(dir,['ls-remote','--refs',remote(p),ref],{token})).toString().split('\t')[0];
    const expected=task.kind==='review'?task.base:'';
    check(current===expected||(current===head&&task.head===head),'remote-changed');
    await guard(head);
    if(current!==head){
      // Exact CAS. New branches must not exist. Revisions are proven fast-forwards.
      await run(dir,['push','--no-verify','--no-follow-tags','--force-with-lease='+ref+':'+expected,
        remote(p),head+':'+ref],{token});
    }
    return head;
  }),
};
