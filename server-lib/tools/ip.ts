import { isIPv4, isIPv6 } from 'node:net';

/** Blocos IPv4 que nunca são "públicos" (RFC 6890 e correlatos, CGNAT, link-local, metadados de nuvem). */
const BLOCKED_V4: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // CGNAT (inclui metadata da Alibaba, 100.100.100.200)
  ['127.0.0.0', 8],
  ['168.63.129.16', 32], // Azure wireserver/metadata
  ['169.254.0.0', 16], // link-local (inclui 169.254.169.254 da AWS/GCP/Azure)
  ['172.16.0.0', 12],
  ['192.0.0.0', 24], // IETF protocol assignments (inclui 192.0.0.192 da Oracle Cloud)
  ['192.0.2.0', 24],
  ['192.31.196.0', 24],
  ['192.52.193.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['192.175.48.0', 24],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reservado + broadcast
];

function parseIPv4(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value;
}

const BLOCKED_V4_PARSED = BLOCKED_V4.map(([base, bits]) => {
  const start = parseIPv4(base) as number;
  const size = 2 ** (32 - bits);
  return { start, end: start + size - 1 };
});

export function parseIPv6(ip: string): bigint | null {
  if (!isIPv6(ip) || ip.includes('%')) return null;
  let text = ip;
  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseIPv4(tail);
    if (v4 === null) return null;
    text = `${text.slice(0, lastColon + 1)}${Math.floor(v4 / 65536).toString(16)}:${(v4 % 65536).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  let groups: string[];
  if (halves.length === 2) {
    const missing = 8 - head.length - rest.length;
    if (missing < 1) return null;
    groups = [...head, ...Array<string>(missing).fill('0'), ...rest];
  } else {
    groups = head;
  }
  if (groups.length !== 8) return null;
  let value = 0n;
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(group)) return null;
    value = (value << 16n) | BigInt(parseInt(group, 16));
  }
  return value;
}

function v6Prefix(text: string, bits: number): { prefix: bigint; bits: number } {
  const value = parseIPv6(text) as bigint;
  return { prefix: value >> BigInt(128 - bits), bits };
}

/** IPv6: só unicast global (2000::/3) é aceito, menos os blocos especiais abaixo. */
const GLOBAL_UNICAST_V6 = v6Prefix('2000::', 3);
const BLOCKED_V6 = [
  v6Prefix('2001::', 23), // IETF protocol assignments (inclui Teredo 2001::/32)
  v6Prefix('2001:db8::', 32), // documentação
  v6Prefix('2002::', 16), // 6to4 (embute IPv4)
  v6Prefix('3fff::', 20), // documentação
];

function inV6(value: bigint, block: { prefix: bigint; bits: number }): boolean {
  return value >> BigInt(128 - block.bits) === block.prefix;
}

/**
 * true só para endereço IPv4/IPv6 realmente público. Qualquer coisa que não seja IP válido, ou que caia
 * em faixa privada, loopback, link-local, CGNAT, metadados, multicast, reservada, IPv4-mapeada ou NAT64, é false.
 */
export function isPublicIp(ip: string): boolean {
  if (isIPv4(ip)) {
    const value = parseIPv4(ip);
    if (value === null) return false;
    return !BLOCKED_V4_PARSED.some((block) => value >= block.start && value <= block.end);
  }
  if (isIPv6(ip)) {
    const value = parseIPv6(ip);
    if (value === null) return false;
    if (!inV6(value, GLOBAL_UNICAST_V6)) return false;
    return !BLOCKED_V6.some((block) => inV6(value, block));
  }
  return false;
}

export function ipFamily(ip: string): 4 | 6 {
  return isIPv4(ip) ? 4 : 6;
}
