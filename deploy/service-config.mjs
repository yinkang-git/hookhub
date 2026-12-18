import { listenerSettings } from '../src/settings.js';

const allowed=new Set(['HOOKHUB_NODE','HOOKHUB_PORT','HOOKHUB_WEBHOOK_BIND']);

// Use a deliberately small, literal subset of systemd EnvironmentFile syntax.
// Never source the file as a shell script, and never silently ignore a line
// that could cause the running service to bind somewhere else.
export function parseServiceConfig(contents='') {
  const values=Object.create(null);
  for (const [index,line] of contents.split(/\r?\n/).entries()) {
    const text=line.trim();
    if (!text || text.startsWith('#') || text.startsWith(';')) continue;
    const entry=/^([A-Z_][A-Z0-9_]*)[ \t]*=[ \t]*(?:"([^"\\]*)"|'([^'\\]*)'|([^"'\\ \t]*))[ \t]*$/.exec(text);
    if(/^HOOKHUB_WS_(PORT|BIND)\s*=/.test(text))
      throw new Error('WebSocket setting at line '+(index+1)+' belongs in a systemd drop-in (Environment=), not service.env.');
    if (!entry || !allowed.has(entry[1]) || Object.hasOwn(values,entry[1]))
      throw new Error('Invalid or duplicate setting in service.env at line '+(index+1)+'; use one literal KEY=value per line.');
    values[entry[1]]=entry[2]??entry[3]??entry[4];
  }
  return listenerSettings(values);
}
