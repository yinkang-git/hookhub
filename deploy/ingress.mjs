import { X509Certificate } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { lstatSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { renderWebhook } from './nginx/render.mjs';

const MANAGED = '# Managed exclusively by hookhub-release (v1)\n';
const META = '# HookHub ingress routes: ';
const includeDir = '/etc/nginx/conf.d';
const fn = 'hookhub-managed.conf';
const slug = /^(?!-)[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const fqdn = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const pathPattern = /^\/(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
const probeHeader = 'x-hookhub-revision';

export function ingressConfig(c, expectedPort) {
  if (!c || typeof c !== 'object' || Array.isArray(c)) throw new Error('Invalid ingress.json');
  for (const k of ['domain','container']) {
    if (typeof c[k] !== 'string' || !(k==='domain'?fqdn:slug).test(c[k])) throw new Error('Invalid ingress '+k);
  }
  for (const k of ['configDir','cert','key']) {
    if (typeof c[k] !== 'string' || !pathPattern.test(c[k])) throw new Error('Invalid ingress '+k);
  }
  if (!Array.isArray(c.repoKeys) || c.repoKeys.length<1 || c.repoKeys.length>32 ||
      new Set(c.repoKeys).size!==c.repoKeys.length ||
      !c.repoKeys.every(x=>typeof x==='string'&&slug.test(x)))
    throw new Error('Supply 1–32 distinct registered repo keys');
  if (!Number.isInteger(c.upstreamPort) || c.upstreamPort!==expectedPort) throw new Error('Ingress upstreamPort must match the service health port.');
  for (const name of c.repoKeys) renderWebhook(name,c.upstreamIp,String(c.upstreamPort));
  return c;
}

export function renderSite(config, port) {
  const c=ingressConfig(config,port);
  const limit=readFileSync(new URL('./nginx/http.conf',import.meta.url),'utf8').replaceAll('hookhub_webhook','hookhub_managed_webhook');
  const rules=c.repoKeys.map(k=>renderWebhook(k,c.upstreamIp,String(c.upstreamPort)).replaceAll('hookhub_webhook','hookhub_managed_webhook')).join('\n');
  return MANAGED+META+JSON.stringify({domain:c.domain,repoKeys:c.repoKeys})+'\n'+limit+`
server {
    listen 443 ssl;
    server_name ${c.domain};
    ssl_certificate ${c.cert};
    ssl_certificate_key ${c.key};
    ssl_verify_client off;
    ssl_protocols TLSv1.2 TLSv1.3;
    ${rules}
    location / { return 404; }
}
`;
}

export function swapManaged(configDir, content) {
  const f=join(configDir,fn);
  if (content===null) { try { unlinkSync(f); } catch(e) { if(e.code!=='ENOENT')throw e; } return; }
  const d=mkdtempSync(join(configDir,'.hookhub-stage-'));
  try {
    const scratch=join(d,'candidate');
    writeFileSync(scratch,content,{flag:'wx',mode:0o644});
    renameSync(scratch,f);
  } finally { rmSync(d,{recursive:true,force:true}); }
}

export function publicProbeMatches(response, sha) {
  return response.status===401 && response.headers.get(probeHeader)===sha;
}

// BusyBox wget exits on 401 before reading response headers; the status line
// proves the direct container route only. Revision checks belong to loopback
// health and the independently verified HTTPS request.
export function containerProbeMatches(result) {
  if (result.error || result.signal || !Number.isInteger(result.status) || result.status === 0) return false;
  const lines = String(result.stderr ?? '').split(/\r?\n/);
  for (const line of lines) {
    const status = /^\s*(?:wget:\s*server returned error:\s*)?HTTP\/1\.[01]\s+([1-5][0-9]{2})(?:\s|$)/.exec(line)?.[1];
    if (status && !status.startsWith('1')) return status === '401';
  }
  return false;
}

function globalIPv4(address) {
  const [a,b]=address.split('.').map(Number);
  return !(a===0 || a===10 || a===127 || a>=224 || (a===169&&b===254) ||
    (a===172&&b>=16&&b<=31) || (a===192&&b===168) || (a===100&&b>=64&&b<=127) || (a===198&&(b===18||b===19)));
}

export async function productionIngress({ docker, run, probeUpstream, config, port, verifyExisting = true }) {
  const c=ingressConfig(config,port);
  const container=(...args)=>run(docker,args);
  const info=lstatSync(c.configDir);
  if (!info.isDirectory()||info.uid!==0||(info.mode&0o022)||realpathSync(c.configDir)!==c.configDir)
    throw new Error('Nginx configDir must be root-owned and non-writable by group/others.');
  const mounts=JSON.parse(container('inspect','--format','{{json .Mounts}}',c.container));
  if(!Array.isArray(mounts)||!mounts.some(m=>m.Type==='bind'&&m.Source===c.configDir&&m.Destination===includeDir&&m.RW===false))
    throw new Error('Expected a read-only bind mount from configDir to /etc/nginx/conf.d.');
  const network=container('inspect','--format','{{.HostConfig.NetworkMode}}',c.container).trim();
  if ((c.upstreamIp==='127.0.0.1') !== (network==='host')) throw new Error('Upstream and Nginx container network mode disagree.');
  const exec=(...args)=>container('exec',c.container,...args);
  // Preflight never requests a certificate or prints container config/credentials.
  const ips=await lookup(c.domain,{all:true,family:4});
  if (!ips.length || ips.some(x=>!globalIPv4(x.address))) throw new Error('Ingress requires a public IPv4 DNS record.');
  const cert=new X509Certificate(exec('cat',c.cert));
  if (!cert.checkHost(c.domain)||Date.parse(cert.validFrom)>Date.now()||Date.parse(cert.validTo)<=Date.now())
    throw new Error('TLS certificate is not currently valid for the ingress domain.');
  if (verifyExisting) for(const key of c.repoKeys) probeUpstream(c.container,c.upstreamIp,port,key);
  const f=join(c.configDir,fn);
  let before=null;
  let changed=false, reloaded=false;
  try {
    const stat=lstatSync(f);
    if (!stat.isFile()||stat.uid!==0||(stat.mode&0o022)) throw new Error('Refusing to replace an unmanaged Nginx file.');
    before=readFileSync(f,'utf8');
    if (!before.startsWith(MANAGED)) throw new Error('Refusing to replace an unmanaged Nginx file.');
  } catch (error) { if(error.code!=='ENOENT')throw error; }

  let previousRoutes=null;
  if(before) {
    const line=before.split('\n')[1];
    if(!line?.startsWith(META))throw new Error('Missing managed ingress metadata; inspect previous configuration.');
    previousRoutes=JSON.parse(line.slice(META.length));
    ingressConfig({...c,domain:previousRoutes.domain,repoKeys:previousRoutes.repoKeys},port);
  }
  const candidate=renderSite(c,port);
  async function verifyHttps(routes,sha) {
    for (const key of routes.repoKeys) {
      const url='https://'+routes.domain+'/webhooks/'+key;
      let ok=false;
      for(let i=0;i<10&&!ok;i++){
        try {
          const r=await fetch(url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(1800)});
          ok=publicProbeMatches(r,sha);
          await r.body?.cancel();
        } catch { /* Wait for reload; validate standard TLS, no redirects. */ }
        if(!ok)await sleep(300);
      }
      if(!ok)throw new Error('HTTPS callback did not reach the intended HookHub revision.');
    }
  }
  return {
    prepare() {
      swapManaged(c.configDir,candidate);
      changed=true;
      exec('nginx','-t');
      const configDump=exec('nginx','-T');
      if (!configDump.includes('# configuration file '+includeDir+'/'+fn+':') || !configDump.includes(candidate.trim()))
        throw new Error('Nginx does not include the generated HookHub configuration.');
    },
    async apply(sha) {
      for (const key of c.repoKeys) probeUpstream(c.container,c.upstreamIp,port,key);
      // Set before invoking reload: if reload exits unexpectedly, recovery reloads old config.
      reloaded=true;
      exec('nginx','-s','reload');
      await verifyHttps(c,sha);
    },
    async restore(previous) {
      if(changed) {
        swapManaged(c.configDir,before);
        exec('nginx','-t');
        if(reloaded)exec('nginx','-s','reload');
      }
      if(previous&&previousRoutes)await verifyHttps(previousRoutes,previous);
    },
  };
}
