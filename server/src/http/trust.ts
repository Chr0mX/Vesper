import net from 'node:net';
import type { VesperConfig } from '../config.js';

/**
 * Decides which peers are reverse proxies whose X-Forwarded-* headers are believed. It reads the
 * configuration on every call (the list is rebuilt only when it changes), so an administrator can
 * change the proxy settings without restarting the server.
 */
export function makeTrustProxy(getServer: () => VesperConfig['server']): (address: string, hop: number) => boolean {
  let key = '';
  let list: net.BlockList | null = null;
  return (address) => {
    const s = getServer();
    if (s.trustedProxies.length === 0) return s.trustProxy;
    const k = s.trustedProxies.join(',');
    if (k !== key || !list) {
      list = new net.BlockList();
      for (const entry of s.trustedProxies) {
        const [addr, bits] = entry.split('/');
        const family = net.isIP(addr) === 6 ? 'ipv6' : 'ipv4';
        if (bits === undefined) list.addAddress(addr, family);
        else list.addSubnet(addr, Number(bits), family);
      }
      key = k;
    }
    const plain = address.startsWith('::ffff:') ? address.slice(7) : address;
    const family = net.isIP(plain);
    return family !== 0 && list.check(plain, family === 6 ? 'ipv6' : 'ipv4');
  };
}
