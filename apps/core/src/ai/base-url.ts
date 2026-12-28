// The address of a self-hosted or custom AI server. Private and loopback addresses
// stay allowed (a local Ollama or LAN model server is a feature); cloud metadata, link-local,
// unspecified and multicast addresses are refused, in every IPv4-mapped spelling. Requests to the
// address never follow a redirect (`packages/ai`, `redirect: 'error'`).
import { BlockList, isIP } from 'node:net';
import { lookup as dnsLookup } from 'node:dns/promises';
import { ZtrError } from '@ztr/sdk';

const never = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['169.254.0.0', 16], ['224.0.0.0', 4], ['240.0.0.0', 4]] as const) never.addSubnet(net, bits, 'ipv4');
// Metadata services outside link-local: Alibaba Cloud and Oracle Cloud.
never.addAddress('100.100.100.200', 'ipv4');
never.addAddress('192.0.0.192', 'ipv4');
for (const [net, bits] of [['::', 128], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8]] as const) never.addSubnet(net, bits, 'ipv6');
// AWS's IPv6 metadata address.
never.addAddress('fd00:ec2::254', 'ipv6');

/** The IPv4 address inside an IPv4-mapped or -compatible IPv6 address (`::ffff:a.b.c.d`, `::ffff:a9fe:a9fe`). */
function mappedV4(address: string): string | null {
  const a = address.toLowerCase();
  const dotted = /^::(?:ffff:)?(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (dotted?.[1]) return dotted[1];
  const hex = /^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(a);
  if (hex?.[1] && hex[2]) {
    const hi = parseInt(hex[1], 16);
    const lo = parseInt(hex[2], 16);
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  return null;
}

/** Whether an AI server may never live at this IP address. */
export function isForbiddenAiAddress(address: string): boolean {
  const v4 = mappedV4(address);
  if (v4) return never.check(v4, 'ipv4');
  const kind = isIP(address);
  return kind === 4 ? never.check(address, 'ipv4') : kind === 6 ? never.check(address.toLowerCase(), 'ipv6') : false;
}

export type AiLookup = (host: string) => Promise<Array<{ address: string }>>;
const defaultLookup: AiLookup = (host) => dnsLookup(host, { all: true, verbatim: true });

/** Refuses an AI base URL that is not http(s) or that resolves to a metadata or link-local address. */
export async function assertAiBaseUrl(url: string, lookup: AiLookup = defaultLookup): Promise<void> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new ZtrError('invalid_input', 'the AI address is not a URL', { fields: ['baseUrl'] });
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new ZtrError('invalid_input', 'the AI address must start with http:// or https://', { fields: ['baseUrl'] });
  }
  if (u.username || u.password) throw new ZtrError('invalid_input', 'the AI address may not carry a user name or password', { fields: ['baseUrl'] });
  const host = u.hostname.replace(/^\[(.*)\]$/, '$1');
  let addresses: string[];
  if (isIP(host)) addresses = [host];
  else {
    try {
      addresses = (await lookup(host)).map((a) => a.address);
    } catch {
      return; // unresolvable: the call reports it as unreachable
    }
  }
  if (addresses.some(isForbiddenAiAddress)) {
    throw new ZtrError('forbidden', 'the AI address resolves to a cloud metadata or link-local address, which is never an AI server', { fields: ['baseUrl'] });
  }
}
