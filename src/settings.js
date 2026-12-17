import { isIPv4 } from 'node:net';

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
