import dns from 'node:dns';
import { Socket } from 'node:net';

const originalConnect = Socket.prototype.connect;
const originalFetch = globalThis.fetch;
const originalLookup = dns.lookup;
const originalDns: Array<{ target: object; key: string; descriptor: PropertyDescriptor }> = [];
let allowLoopback = false;
const blocked = () => {
  throw new Error('LOCAL_TEST_NETWORK_BLOCKED');
};
const isLoopback = (host: unknown) => host === '127.0.0.1' || host === '::1';

// Evaluated by vi.hoisted before all application imports, not a late import.
Socket.prototype.connect = function (...args: unknown[]) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = first && typeof first === 'object' && 'host' in first ? first.host : args[1];
  if (!allowLoopback || !isLoopback(host)) {
    return blocked();
  }
  // Forward the original overload unchanged after checking its explicit host.
  return Reflect.apply(originalConnect, this, args);
};
const lookupLoopback = (hostname: string, ...args: unknown[]) => {
  if (allowLoopback && isLoopback(hostname)) {
    // Node's lookup returns IP literals locally without a DNS query.
    Reflect.apply(originalLookup, dns, [hostname, ...args]);
    return;
  }
  return blocked();
};
for (const target of [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype]) {
  for (const key of Object.getOwnPropertyNames(target)) {
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    if (/^(lookup|resolve)/.test(key) && descriptor && typeof descriptor.value === 'function') {
      originalDns.push({ target, key, descriptor });
      Object.defineProperty(target, key, {
        ...descriptor,
        value: target === dns && key === 'lookup' ? lookupLoopback : blocked,
      });
    }
  }
}
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (allowLoopback && isLoopback(url.hostname)) {
    return originalFetch(input, init);
  }
  return Promise.reject(new Error('LOCAL_TEST_NETWORK_BLOCKED'));
};

export const allowRuntimeLogsLoopback = () => {
  allowLoopback = true;
};
export const restoreRuntimeLogsNetwork = () => {
  Socket.prototype.connect = originalConnect;
  globalThis.fetch = originalFetch;
  for (const { target, key, descriptor } of originalDns) {
    Object.defineProperty(target, key, descriptor);
  }
  allowLoopback = false;
};
