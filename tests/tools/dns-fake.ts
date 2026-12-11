import type { DohFetch } from '../../server-lib/tools/doh.js';

/** DNS falso para testes: nenhuma rede. Só aceita os dois endpoints DoH fixos. */

export interface Rec {
  type: number;
  data: string;
  name?: string;
}

export interface ZoneEntry {
  rcode?: number;
  ad?: boolean;
  answers?: Rec[];
}

export type Zone = Record<string, ZoneEntry>;
export type Provider = 'cloudflare' | 'google';
export type Mode = 'ok' | 'network' | 'http500' | 'badjson' | 'servfail' | 'hang';

export const T = { A: 1, AAAA: 28, MX: 15, TXT: 16, DS: 43, CAA: 257, CNAME: 5 } as const;

export const key = (name: string, type: string) => `${name}|${type}`;
export const txt = (...parts: string[]): Rec => ({ type: T.TXT, data: parts.map((part) => `"${part}"`).join(' ') });
export const a = (ip: string): Rec => ({ type: T.A, data: ip });
export const aaaa = (ip: string): Rec => ({ type: T.AAAA, data: ip });
export const mx = (pref: number, host: string): Rec => ({ type: T.MX, data: `${pref} ${host}` });

export interface Call {
  provider: Provider;
  name: string;
  type: string;
  dnssec: boolean;
  url: string;
  accept: string | null;
}

export function makeFakeDoh(zone: Zone, behavior: (provider: Provider, name: string, type: string) => Mode = () => 'ok') {
  const calls: Call[] = [];
  const fetchFn: DohFetch = async (url, init) => {
    const parsed = new URL(url);
    const provider: Provider =
      parsed.hostname === '1.1.1.1' ? 'cloudflare' : parsed.hostname === '8.8.8.8' ? 'google' : (() => {
        throw new Error(`host inesperado nos testes: ${parsed.hostname} (só DoH fixo é permitido)`);
      })();
    const name = parsed.searchParams.get('name') ?? '';
    const type = parsed.searchParams.get('type') ?? '';
    calls.push({
      provider,
      name,
      type,
      dnssec: parsed.searchParams.get('do') === '1',
      url,
      accept: new Headers(init.headers).get('accept'),
    });

    const mode = behavior(provider, name, type);
    if (mode === 'network') throw new Error('ECONNRESET');
    if (mode === 'hang') {
      await new Promise<never>((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('abort')), { once: true });
        if (init.signal.aborted) reject(new Error('abort'));
      });
    }
    if (mode === 'http500') return new Response('erro', { status: 500 });
    if (mode === 'badjson') return new Response('<html>não é json</html>', { status: 200 });
    if (mode === 'servfail') return new Response(JSON.stringify({ Status: 2 }), { status: 200 });

    const entry = zone[key(name, type)] ?? {};
    const body: Record<string, unknown> = { Status: entry.rcode ?? 0, AD: entry.ad ?? false };
    if (entry.answers && entry.answers.length > 0) {
      body.Answer = entry.answers.map((record) => ({
        name: record.name ?? name,
        type: record.type,
        TTL: 300,
        data: record.data,
      }));
    }
    return new Response(JSON.stringify(body), { status: 200 });
  };
  return { fetchFn, calls };
}

/** Domínio de exemplo bem configurado, para os testes partirem de um caso 100 e mexerem em um item de cada vez. */
export function goodZone(domain: string): Zone {
  return {
    [key(domain, 'A')]: { answers: [a('93.184.216.34')] },
    [key(domain, 'AAAA')]: { answers: [aaaa('2606:4700:4700::1111')] },
    [key(domain, 'MX')]: { answers: [mx(10, 'mail.exemplo-provedor.test.')] },
    [key(domain, 'TXT')]: { answers: [txt('google-site-verification=abc'), txt('v=spf1 include:_spf.exemplo-provedor.test -all')] },
    [key(`_dmarc.${domain}`, 'TXT')]: { answers: [txt('v=DMARC1; p=reject; rua=mailto:dmarc@', domain)] },
    [key(`google._domainkey.${domain}`, 'TXT')]: { answers: [txt('v=DKIM1; k=rsa; p=MIGfMA0GCSqGSIb3DQEBAQUAA4GN')] },
    [key(domain, 'DS')]: { ad: true, answers: [{ type: T.DS, data: '12345 13 2 ABCDEF0123456789' }] },
    [key(domain, 'CAA')]: { answers: [{ type: T.CAA, data: '0 issue "autoridade.example"' }] },
    [key(`_mta-sts.${domain}`, 'TXT')]: { answers: [txt('v=STSv1; id=20260101T000000')] },
  };
}
