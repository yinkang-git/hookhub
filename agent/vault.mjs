import {spawnSync} from 'node:child_process';
import {lstatSync,readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {homedir} from 'node:os';
import {validateEndpoint} from './receive.mjs';

function protect(bytes,reverse){
  if(process.platform!=='win32')return bytes;
  const operation=reverse?'Unprotect':'Protect';
  const script=`$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security
    $b=[Convert]::FromBase64String([Console]::ReadLine())
    $r=[Security.Cryptography.ProtectedData]::${operation}($b,$null,'CurrentUser')
    [Console]::WriteLine([Convert]::ToBase64String($r))`;
  const result=spawnSync(join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),['-NoProfile','-NonInteractive','-Command',script],
    {input:bytes.toString('base64')+'\n',encoding:'utf8',windowsHide:true,timeout:10000});
  if(result.status!==0 || !result.stdout.trim())throw Error('Windows DPAPI unavailable');
  return Buffer.from(result.stdout.trim(),'base64');
}
export function privatePath(path,file=false){
  const s=lstatSync(path);
  if(!(file?s.isFile():s.isDirectory()) || (process.getuid && (s.uid!==process.getuid() || s.mode&0o077)))
    throw Error('Unsafe device storage');
}
export function vault(home=homedir()){
  const dir=join(home,'.hookhub-device');
  mkdirSync(dir,{recursive:true,mode:0o700});
  privatePath(dir);
  const file=join(dir,'identity');
  return {dir,
    save(data){writeFileSync(file,protect(Buffer.from(JSON.stringify(data)),false),{flag:'wx',mode:0o600});},
    read(){privatePath(file,true);return JSON.parse(protect(readFileSync(file),true).toString());},
  };
}
export function endpoints(origin,wss){
  const url=new URL(origin);
  if(url.protocol!=='https:' || url.origin!==origin || url.username || url.password)
    throw Error('Expected canonical HTTPS origin without path');
  const worker=new URL(validateEndpoint(wss)).pathname.split('/').at(-1);
  return {origin,wss,worker};
}
