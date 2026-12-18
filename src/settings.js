import { isIPv4 } from 'node:net';

export const LOOPBACK = '127.0.0.1';
export const DEFAULT_PORT = 3192;

export function listenerPort(value = DEFAULT_PORT) {
  const decimal = typeof value === 'string' || typeof value === 'number';
  if (!decimal || !/^[1-9][0-9]{3,4}$/.test(String(value)) || Number(value)<1024 || Number(value)>65535)
    throw new Error('HookHub port must be a decimal integer from 1024 to 65535.');
  return Number(value);
}

// A second, webhook-only listener is opt-in. Disallow wildcard, public IP,
// DNS names, and other address families instead of silently broadening access.
export function webhookBind(value) {
  if (value === undefined || value === '') return null;
  if (isIPv4(value)) {
    const [a,b] = value.split('.').map(Number);
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return value;
  }
  throw new Error('HOOKHUB_WEBHOOK_BIND must be a specific RFC 1918 IPv4 address or empty');
}

export function listenerSettings(env) {
  return {port:listenerPort(env.HOOKHUB_PORT || undefined), webhookAddress:webhookBind(env.HOOKHUB_WEBHOOK_BIND)};
}

// Separate, disabled by default. Do not bind the internal HTTP API to this
// socket or expose it directly to the internet.
export function workerSocketSettings(env, internalPort) {
  const {HOOKHUB_WS_PORT:value,HOOKHUB_WS_BIND:bind}=env;
  if (!value && !bind) return null;
  if (!value) throw new Error('HOOKHUB_WS_BIND requires HOOKHUB_WS_PORT.');
  const port=listenerPort(value);
  if (port===internalPort) throw new Error('HOOKHUB_WS_PORT must differ from HOOKHUB_PORT.');
  const address=(!bind || bind===LOOPBACK) ? LOOPBACK : webhookBind(bind);
  return {port,address};
}
