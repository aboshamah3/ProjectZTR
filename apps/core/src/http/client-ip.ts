// Client address for rate limiting, derived from the trusted proxy chain.
//
// Caddy (deploy/Caddyfile) appends its direct peer to `X-Forwarded-For`. It keeps a client-sent
// `X-Forwarded-For` only when that peer is in ZTR_TRUSTED_PROXIES (A3's trusted-proxy model):
//   - direct mode: ZTR_TRUSTED_PROXIES is empty. Caddy replaces any client-sent value, so the
//     right-most entry is the real peer and cannot be spoofed.
//   - behind-proxy mode: ZTR_TRUSTED_PROXIES=private_ranges (deploy/docker-compose.behind-proxy.yml,
//     passed to both Caddy and core). The right-most entry is the edge proxy, the same for every
//     user, so core walks the list right to left, skips trusted hops and takes the first untrusted
//     address (the same rule as Caddy's `trusted_proxies_strict`).
// Core reads the same variable, so Caddy and core always agree on which hops are proxies.
import { BlockList, isIP } from 'node:net';
import type { Context } from 'hono';

/** Caddy's `private_ranges` shorthand. */
const PRIVATE_RANGES = ['192.168.0.0/16', '172.16.0.0/12', '10.0.0.0/8', '127.0.0.0/8', 'fd00::/8', '::1/128'];

/** Strips brackets, an IPv6 zone and the IPv4-mapped IPv6 prefix; null when not an IP address. */
function normalize(raw: string): string | null {
  let s = raw.trim();
  if (s.startsWith('[') && s.includes(']')) s = s.slice(1, s.indexOf(']'));
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);
  if (/^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(s)) s = s.slice(7);
  return isIP(s) ? s : null;
}

const cache = new Map<string, BlockList>();

/** Parses a ZTR_TRUSTED_PROXIES value: space or comma separated CIDRs, IPs or `private_ranges`. */
export function trustedProxies(spec: string | undefined): BlockList {
  const key = (spec ?? '').trim();
  const hit = cache.get(key);
  if (hit) return hit;
  const list = new BlockList();
  for (const tok of key.split(/[\s,]+/).filter(Boolean)) {
    for (const item of tok === 'private_ranges' ? PRIVATE_RANGES : [tok]) {
      const [addr, bits] = item.split('/');
      const ip = addr ? normalize(addr) : null;
      if (!ip) continue;
      const type = isIP(ip) === 6 ? 'ipv6' : 'ipv4';
      if (bits === undefined) list.addAddress(ip, type);
      else list.addSubnet(ip, Number(bits), type);
    }
  }
  cache.set(key, list);
  return list;
}

function isTrusted(list: BlockList, ip: string): boolean {
  return list.check(ip, isIP(ip) === 6 ? 'ipv6' : 'ipv4');
}

/**
 * The client address from an `X-Forwarded-For` value: right to left, the first entry that is not a
 * trusted proxy. With no trusted proxies that is the right-most entry. If every entry is trusted,
 * the left-most one. Null when the header holds no address.
 */
export function clientIpFromForwarded(xff: string, trusted: BlockList): string | null {
  const parts = xff.split(',').map(normalize).filter((s): s is string => s !== null);
  if (!parts.length) return null;
  for (let i = parts.length - 1; i >= 0; i--) {
    if (!isTrusted(trusted, parts[i]!)) return parts[i]!;
  }
  return parts[0]!;
}

/**
 * The client address for rate limiting (`X-Forwarded-For` through the trusted chain, else the
 * socket address). Used only as a hashed bucket key, never stored.
 */
export function clientIp(c: Context): string {
  const spec = (c.get('deps') as { env?: { ZTR_TRUSTED_PROXIES?: string } } | undefined)?.env?.ZTR_TRUSTED_PROXIES;
  const xff = c.req.header('x-forwarded-for');
  if (xff) {
    const ip = clientIpFromForwarded(xff, trustedProxies(spec));
    if (ip) return ip;
  }
  const sock = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket
    ?.remoteAddress;
  return (sock && normalize(sock)) || sock || 'unknown';
}

/**
 * What a rate limit counts an address by: IPv4 as it is, IPv6 by its /64, because one machine normally
 * has a whole /64 to pick addresses from. Better Auth's own limiter groups the same way (`ipv6Subnet`).
 */
export function rateLimitAddress(ip: string): string {
  if (isIP(ip) !== 6) return ip;
  // The URL parser writes every spelling of an address the same way: lower case, no leading zeros.
  const [head = '', tail] = new URL(`http://[${ip}]`).hostname.slice(1, -1).split('::');
  const groups = head ? head.split(':') : [];
  if (tail !== undefined) {
    const after = tail ? tail.split(':') : [];
    groups.push(...Array<string>(8 - groups.length - after.length).fill('0'), ...after);
  }
  return `${groups.slice(0, 4).join(':')}::/64`;
}
