import { createHash } from 'node:crypto';
import {
  closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { isAbsolute, join, normalize } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ingressConfig } from './ingress.mjs';

const MAX = 8192;
const FIELDS = ['domain','container','configDir','cert','key','upstreamIp','upstreamPort','repoKeys'];
const HASH = /^[a-f0-9]{64}$/;
export function readProposal(path, port, approvedDigest) {
  if (typeof path !== 'string' || !isAbsolute(path) || normalize(path)!==path)
    throw new Error('Pass the absolute path of a local proposal file.');
  if (approvedDigest !== undefined && !HASH.test(approvedDigest))
    throw new Error('Approval requires an exact lowercase SHA-256 digest.');
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  let bytes;
  try {
    const stat=fstatSync(fd);
    const {size,mode}=stat;
    if(!stat.isFile() || size<1 || size>MAX || (mode&0o077))
      throw new Error('Proposal must be a regular file, 0600 or stricter, at most 8 KiB.');
    const buffer=Buffer.alloc(MAX+1);
    let sizeRead=0;
    for(let n;(n=readSync(fd,buffer,sizeRead,buffer.length-sizeRead,null))>0;) {
      sizeRead+=n;
      if(sizeRead>MAX)throw new Error('Proposal exceeds 8 KiB.');
    }
    bytes=buffer.subarray(0,sizeRead);
  } finally { closeSync(fd); }
  const digest=createHash('sha256').update(bytes).digest('hex');
  if(approvedDigest!==undefined && digest!==approvedDigest)
    throw new Error('Proposal changed after review; refuse deployment. Review it again.');
  let config;
  try { config=JSON.parse(bytes.toString('utf8')); } catch { throw new Error('Invalid proposal JSON.'); }
  if (!config || typeof config !== 'object' || Array.isArray(config) ||
      Object.keys(config).length!==FIELDS.length || Object.keys(config).some(k=>!FIELDS.includes(k)))
    throw new Error('Use only the documented ingress fields; never put credentials in a proposal.');
  ingressConfig(config,port);
  return {config,bytes,digest};
}

export function proposalArgs(action, input) {
  if(input.length===0)return null;
  if(action!=='deploy'||input.length!==4||input[0]!=='--ingress'||input[2]!=='--config-sha256'||!HASH.test(input[3]))
    throw new Error('Only deploy accepts --ingress <absolute-file> --config-sha256 <reviewed-sha256>.');
  return {path:input[1],digest:input[3]};
}

// Called after the version, proxy configuration and HTTPS verification succeed.
// Production caller verifies the directory is root-owned and not writable to Pi.
export function installApprovedIngress(directory, proposal, expectedUid=0) {
  const dest=join(directory,'ingress.json');
  try {
    const stat=lstatSync(dest);
    if(!stat.isFile()||stat.uid!==expectedUid||(stat.mode&0o077))
      throw new Error('Refusing to replace ingress.json with unexpected owner, type or permissions.');
  } catch(error) { if(error.code!=='ENOENT')throw error; }
  const scratch=mkdtempSync(join(directory,'.proposal-'));
  try {
    const file=join(scratch,'ingress.json');
    writeFileSync(file,proposal.bytes,{flag:'wx',mode:0o600});
    renameSync(file,dest);
  } finally {
    // The rename is the commit point. Never turn successful installation into
    // a failed deploy because cleanup of an empty staging directory failed.
    try { rmSync(scratch,{force:true,recursive:true}); } catch {}
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  try {
    const [path,rawPort='3192',...rest]=process.argv.slice(2);
    const port=Number(rawPort);
    if(rest.length||!/^[1-9][0-9]{3,4}$/.test(rawPort)||port<1024||port>65535)
      throw new Error('Usage: node deploy/ingress-proposal.mjs <absolute-file> [port]');
    const proposal=readProposal(path,port);
    console.log(JSON.stringify({sha256:proposal.digest,config:proposal.config},null,2));
  } catch(error) { console.error(error.message);process.exitCode=1; }
}
