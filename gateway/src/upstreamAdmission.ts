import os from 'node:os';
import type { SessionCredentials } from './sessions.js';

const PER_LISTENER = 8;
const PROCESS_LIMIT = 16;
const active = new Map<string, number>();
let total = 0;

export class UpstreamBusyError extends Error {
  constructor() {
    super('Upstream request limit reached. Try again later.');
  }
}

function ipv6BudgetAddress(address: string): string {
  const [ip, zone] = address.split('%');
  // Zones distinguish links for link-local unicast and scoped multicast.
  if (!zone || !/^(?:fe[89ab][0-9a-f]:|ff[0-9a-f][123458]:)/.test(ip)) return ip;
  if (/^\d+$/.test(zone)) return ip + '%' + zone.replace(/^0+(?=\d)/, '');
  const interfaces = os.networkInterfaces();
  const index = Object.hasOwn(interfaces, zone)
    ? interfaces[zone]?.find((entry) => entry.family === 'IPv6' && entry.scopeid > 0)?.scopeid
    : undefined;
  return ip + '%' + (index ?? zone);
}

export async function withUpstreamSlot<T>(
  session: SessionCredentials,
  run: () => Promise<T>,
): Promise<T> {
  if (total >= PROCESS_LIMIT) throw new UpstreamBusyError();
  // Node can try any pinned address. Reserve them together, counting IPv4 and
  // its mapped IPv6 spelling once.
  const keys = new Set(
    session.resolvedAddresses.map(({ address, family }) => {
      const ip =
        family === 4
          ? new URL(`http://[::ffff:${address}]`).hostname
          : `[${ipv6BudgetAddress(address)}]`;
      return `${ip}:${session.port}`;
    }),
  );
  for (const key of keys) {
    if ((active.get(key) ?? 0) >= PER_LISTENER) throw new UpstreamBusyError();
  }
  for (const key of keys) active.set(key, (active.get(key) ?? 0) + 1);
  total++;
  try {
    return await run();
  } finally {
    total--;
    for (const key of keys) {
      const remaining = active.get(key)! - 1;
      if (remaining === 0) active.delete(key);
      else active.set(key, remaining);
    }
  }
}
