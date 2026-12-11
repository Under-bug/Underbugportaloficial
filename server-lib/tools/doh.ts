/**
 * Cliente DNS-over-HTTPS (formato JSON) com reserva. Cloudflare 1.1.1.1 primeiro; se falhar, Google 8.8.8.8.
 *
 * Os endpoints são FIXOS e por IP (sem consulta DNS para chegar neles). O domínio testado só aparece como nome
 * da pergunta (já validado por normalizeTarget), nunca como destino de conexão: por isso este cliente não passa
 * pelo safeFetch e não há risco de SSRF.
 *
 * Cada verificação (uma consulta, com reserva) tem no máximo `checkTimeoutMs` (5 s). O primário recebe
 * `primaryShare` desse tempo; a reserva fica com o restante.
 */

export type DnsType = 'A' | 'AAAA' | 'MX' | 'TXT' | 'DS' | 'CAA';

export const DNS_TYPE_CODE = { A: 1, AAAA: 28, MX: 15, TXT: 16, DS: 43, CAA: 257 } as const;

export interface DohProvider {
  name: string;
  endpoint: string;
}

export const DEFAULT_PROVIDERS: readonly DohProvider[] = [
  { name: 'cloudflare', endpoint: 'https://1.1.1.1/dns-query' },
  { name: 'google', endpoint: 'https://8.8.8.8/resolve' },
];

export type DohFetch = (
  url: string,
  init: { signal: AbortSignal; headers: Record<string, string>; redirect: 'error' },
) => Promise<Response>;

export interface DohAnswer {
  name: string;
  type: number;
  ttl: number;
  data: string;
}

export interface DohResponse {
  /** 0 = NOERROR, 3 = NXDOMAIN. Outros códigos nunca chegam aqui: contam como falha do provedor. */
  rcode: number;
  /** Flag AD: o resolvedor validou DNSSEC. */
  ad: boolean;
  answers: DohAnswer[];
  provider: string;
}

export class DohError extends Error {
  constructor(readonly reason: 'aborted' | 'unavailable') {
    super(reason === 'aborted' ? 'consulta DNS cancelada' : 'nenhum provedor DoH respondeu');
    this.name = 'DohError';
  }
}

export interface DohOptions {
  fetchFn: DohFetch;
  providers?: readonly DohProvider[];
  /** Orçamento de uma verificação, com reserva incluída. Padrão: 5000 ms. */
  checkTimeoutMs?: number;
  /** Fatia do orçamento para o provedor primário. Padrão: 0,6. */
  primaryShare?: number;
}

export type DohQuery = (
  name: string,
  type: DnsType,
  signal: AbortSignal,
  options?: { dnssec?: boolean },
) => Promise<DohResponse>;

/** Limite do corpo em BYTES (já descomprimidos), aplicado enquanto o stream é lido. */
export const MAX_BODY_BYTES = 64 * 1024;
const DEFINITIVE_RCODES = new Set([0, 3]); // NOERROR e NXDOMAIN
const MAX_ANSWERS = 100;

function rejectOnAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    const fail = () => reject(new Error('abort'));
    if (signal.aborted) fail();
    else signal.addEventListener('abort', fail, { once: true });
  });
}

/**
 * Lê o corpo com limite REAL de memória: conta bytes enquanto o stream chega (o fetch já entrega o corpo
 * descomprimido) e, ao passar de 64 KB, cancela o leitor e falha, sem nunca bufferizar o resto.
 * `response.text()` não serve: ele bufferiza tudo antes de qualquer conferência.
 * A falha conta como falha do provedor (o cliente tenta a reserva). Respeita o sinal da tentativa.
 */
async function readBodyLimited(response: Response, signal: AbortSignal): Promise<string> {
  const declared = Number(response.headers.get('content-length'));
  const reader = response.body?.getReader();
  if (!reader) throw new Error('resposta sem corpo');
  const stop = () => void reader.cancel().catch(() => {}); // sem await: um stream mal-comportado não pode travar a falha
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    stop();
    throw new Error('resposta grande demais');
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  // Um `reader.read()` pendente não enxerga o sinal: ao abortar, cancelamos o leitor na hora (isso também
  // encerra a leitura pendente). O listener é removido no finally.
  signal.addEventListener('abort', stop, { once: true });
  try {
    for (;;) {
      if (signal.aborted) throw new Error('abort');
      const { done, value } = await reader.read();
      if (signal.aborted) throw new Error('abort'); // o cancelamento fecha o stream: não é fim normal do corpo
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) throw new Error('resposta grande demais');
      chunks.push(value);
    }
  } catch (error) {
    stop();
    throw error;
  } finally {
    signal.removeEventListener('abort', stop);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8').decode(bytes);
}

function parseResponse(text: string, provider: string): DohResponse {
  const json = JSON.parse(text) as Record<string, unknown>;
  if (!json || typeof json !== 'object' || typeof json.Status !== 'number') throw new Error('formato inesperado');
  if (!DEFINITIVE_RCODES.has(json.Status)) throw new Error(`rcode ${json.Status}`);
  const rawAnswers = json.Answer === undefined ? [] : json.Answer;
  if (!Array.isArray(rawAnswers) || rawAnswers.length > MAX_ANSWERS) throw new Error('Answer inesperado');
  const answers: DohAnswer[] = rawAnswers.map((item) => {
    const entry = item as Record<string, unknown>;
    if (!entry || typeof entry.type !== 'number' || typeof entry.data !== 'string') throw new Error('registro inesperado');
    return {
      name: typeof entry.name === 'string' ? entry.name : '',
      type: entry.type,
      ttl: typeof entry.TTL === 'number' ? entry.TTL : 0,
      data: entry.data,
    };
  });
  return { rcode: json.Status, ad: json.AD === true, answers, provider };
}

export function createDohClient(options: DohOptions): DohQuery {
  const providers = options.providers ?? DEFAULT_PROVIDERS;
  const checkTimeoutMs = options.checkTimeoutMs ?? 5000;
  const primaryShare = options.primaryShare ?? 0.6;

  async function attempt(
    provider: DohProvider,
    name: string,
    type: DnsType,
    signal: AbortSignal,
    dnssec: boolean,
  ): Promise<DohResponse> {
    const url = `${provider.endpoint}?name=${encodeURIComponent(name)}&type=${type}${dnssec ? '&do=1' : ''}`;
    const run = (async () => {
      const response = await options.fetchFn(url, {
        signal,
        headers: { Accept: 'application/dns-json' },
        redirect: 'error',
      });
      if (!response.ok) throw new Error(`http ${response.status}`);
      return parseResponse(await readBodyLimited(response, signal), provider.name);
    })();
    run.catch(() => {}); // se a corrida abaixo terminar antes, evita rejeição não tratada
    return Promise.race([run, rejectOnAbort(signal)]);
  }

  return async function query(name, type, signal, queryOptions = {}) {
    const startedAt = Date.now();
    for (const [index, provider] of providers.entries()) {
      if (signal.aborted) throw new DohError('aborted');
      const remaining = checkTimeoutMs - (Date.now() - startedAt);
      if (remaining <= 0) break;
      const isLast = index === providers.length - 1;
      const budget = isLast ? remaining : Math.min(remaining, Math.round(checkTimeoutMs * primaryShare));
      // Sinal da tentativa = cancelamento externo OU tempo da fatia. Usamos setTimeout (e não AbortSignal.timeout)
      // porque o temporizador do AbortSignal.timeout não mantém o processo vivo: com um provedor pendurado, o
      // Node poderia encerrar o event loop antes do tempo limite disparar.
      const attemptController = new AbortController();
      const timer = setTimeout(() => attemptController.abort(), budget);
      const onOuterAbort = () => attemptController.abort();
      signal.addEventListener('abort', onOuterAbort, { once: true });
      try {
        return await attempt(provider, name, type, attemptController.signal, queryOptions.dnssec === true);
      } catch {
        if (signal.aborted) throw new DohError('aborted');
        // próximo provedor
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', onOuterAbort);
      }
    }
    throw new DohError('unavailable');
  };
}

/** Junta as strings de um registro TXT ("a" "b" → ab), como o DNS define. */
export function txtValue(data: string): string {
  const parts = [...data.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((match) => match[1].replace(/\\(.)/g, '$1'));
  return parts.length > 0 ? parts.join('') : data;
}

/** Valores de TXT de uma resposta (ignora CNAME e outros tipos). */
export function txtRecords(response: DohResponse): string[] {
  return response.answers.filter((answer) => answer.type === DNS_TYPE_CODE.TXT).map((answer) => txtValue(answer.data));
}
