import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { webhookBind } from '../../src/settings.js';

export function renderWebhook(repoKey, ip, portText = '3192') {
  if (typeof repoKey !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(repoKey))
    throw new Error('Invalid HookHub repository key.');
  if (ip !== '127.0.0.1' && !webhookBind(ip))
    throw new Error('Provide an explicit upstream IPv4 address.');
  if (typeof portText !== 'string' || !/^[1-9][0-9]{3,4}$/.test(portText) ||
      Number(portText) < 1024 || Number(portText) > 65535)
    throw new Error('Invalid upstream port.');
  const fields = { REPO_KEY:repoKey, UPSTREAM_IP:ip, UPSTREAM_PORT:portText };
  return readFileSync(new URL('./webhook.conf.in',import.meta.url),'utf8')
    .replace(/@([A-Z_]+)@/g,(_,key)=>{
      if (!Object.hasOwn(fields,key)) throw new Error('Unexpected nginx placeholder.');
      return fields[key];
    });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const [repoKey,ip,port,...extra]=process.argv.slice(2);
    if (extra.length) throw new Error('Usage: node deploy/nginx/render.mjs <repo-key> <upstream-ip> [port]');
    process.stdout.write(renderWebhook(repoKey,ip,port));
  } catch (error) {
    console.error(error.message);
    process.exitCode=1;
  }
}
