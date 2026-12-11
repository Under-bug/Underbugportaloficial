import { lookup } from 'node:dns/promises';
import { ipFamily, isPublicIp } from './ip.js';
import { normalizeTarget } from './target.js';
import { ToolError } from './types.js';

export const USER_AGENT = 'UnderBugSecurityCheck/1.0 (+https://underbug.com.br/ferramentas)';
export const MAX_REDIRECTS = 5;
export const MAX_BODY_BYTES = 64 * 1024;
export const REQUEST_TIMEOUT_MS = 5000;
const ALLOWED_PORTS = new Set([80, 443]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** Resolve A/AAAA. Lança erro com `code` ENOTFOUND/ENODATA quando o nome não existe. Injetável nos testes. */
export type Resolver = (hostname: string) => Promise<string[]>;

export interface TransportRequest {
  url: URL;
  /** IP já validado como público: é a ÚNICA coisa a que a conexão pode se ligar. */
  ip: string;
  family: 4 | 6;
  method: 'GET' | 'HEAD';
  headers: Record<string, string>;
  timeoutMs: number;
  maxBytes: number;
  /** Prazo total do pedido: ao abortar, o transporte precisa derrubar a conexão e rejeitar. */
  signal?: AbortSignal;
}

export interface TransportResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Uint8Array;
  truncated: boolean;
}

/** Faz a requisição HTTP(S) real ao IP indicado. Injetável nos testes (sem rede). */
export type Transport = (request: TransportRequest) => Promise<TransportResponse>;

export interface SafeFetchOptions {
  method?: 'GET' | 'HEAD';
  timeoutMs?: number;
  maxBytes?: number;
  /**
   * Cancelamento (prazo total estourado). Depois de abortar, nenhum DNS novo, conexão nova nem próximo
   * redirect é iniciado, e a requisição em curso é derrubada pelo transporte.
   */
  signal?: AbortSignal;
  /**
   * Padrão `true` (comportamento de sempre: até 5 redirecionamentos, cada um revalidado). Com `false`, só o PRIMEIRO
   * destino é consultado (com todas as checagens anti-SSRF) e a resposta, inclusive um 3xx com `Location`, volta como
   * está: nenhum redirecionamento é seguido nem resolvido.
   */
  followRedirects?: boolean;
}

export interface SafeFetchResult {
  /** URL final, depois dos redirects. */
  url: string;
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Uint8Array;
  truncated: boolean;
  redirects: string[];
}

export type SafeFetch = (url: string, options?: SafeFetchOptions) => Promise<SafeFetchResult>;

/** Resolver padrão: getaddrinfo do sistema (A + AAAA), na ordem original. */
export const nodeResolver: Resolver = async (hostname) => {
  const addresses = await lookup(hostname, { all: true, verbatim: true });
  return addresses.map((entry) => entry.address);
};

function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout: () => Error): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(onTimeout()), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export interface PublicAddress {
  ip: string;
  family: 4 | 6;
}

/**
 * Resolve o hostname e só devolve se TODOS os endereços forem públicos.
 * Um único IP privado/reservado reprova o domínio inteiro (evita misturar público + interno).
 */
export async function resolvePublicAddresses(resolve: Resolver, hostname: string): Promise<PublicAddress[]> {
  let ips: string[];
  try {
    ips = await withTimeout(resolve(hostname), REQUEST_TIMEOUT_MS, () =>
      Object.assign(new Error('dns timeout'), { code: 'ETIMEOUT' }),
    );
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    if (code === 'ENOTFOUND' || code === 'ENODATA') throw new ToolError('domain_not_found');
    throw new ToolError('dns_unavailable');
  }
  if (!Array.isArray(ips) || ips.length === 0) throw new ToolError('domain_not_found');
  if (!ips.every((ip) => typeof ip === 'string' && isPublicIp(ip))) throw new ToolError('private_target');
  return ips.map((ip) => ({ ip, family: ipFamily(ip) }));
}

function assertAllowedUrl(url: URL): void {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new ToolError('blocked_destination');
  if (url.username || url.password) throw new ToolError('blocked_destination');
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  if (!ALLOWED_PORTS.has(port)) throw new ToolError('blocked_destination');
  // O destino precisa ser um domínio público (nada de IP literal nem localhost), como o alvo original.
  try {
    normalizeTarget(url.hostname);
  } catch {
    throw new ToolError('blocked_destination');
  }
}

/**
 * Fetch endurecido contra SSRF. A cada salto (inclusive o primeiro):
 *  1. só http/https, só portas 80/443, sem credenciais, só domínio público;
 *  2. resolve A/AAAA e exige que todos os IPs sejam públicos;
 *  3. conecta ao IP validado (nunca ao nome), com o nome no SNI e no Host. Isso impede DNS rebinding.
 * Redirects são seguidos à mão, no máximo 5, cada um passando pelas mesmas checagens.
 * Lê no máximo 64 KB. Cabeçalhos do chamador não são aceitos: o User-Agent é fixo.
 */
export function createSafeFetch(deps: { resolve: Resolver; transport: Transport }): SafeFetch {
  return async function safeFetch(rawUrl, options = {}) {
    const method = options.method ?? 'GET';
    const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
    const maxBytes = Math.min(options.maxBytes ?? MAX_BODY_BYTES, MAX_BODY_BYTES);
    const deadline = Date.now() + timeoutMs;
    const redirects: string[] = [];
    const signal = options.signal;
    // Cancelado = prazo total estourado. Checado antes de cada DNS, conexão e salto.
    const ensureActive = () => {
      if (signal?.aborted) throw new ToolError('target_timeout');
    };

    ensureActive();
    let current: URL;
    try {
      current = new URL(rawUrl);
    } catch {
      throw new ToolError('blocked_destination');
    }

    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      ensureActive();
      assertAllowedUrl(current);

      let addresses: PublicAddress[];
      try {
        addresses = await resolvePublicAddresses(deps.resolve, current.hostname);
      } catch (error) {
        ensureActive();
        // Num redirect, "domínio não existe" ou "interno" significa que o destino não é testável.
        if (hop > 0 && error instanceof ToolError && error.code !== 'dns_unavailable') {
          throw new ToolError('blocked_destination');
        }
        throw error;
      }
      // dns.lookup não é cancelável: se o prazo estourou durante a resolução, não conectamos.
      ensureActive();

      let response: TransportResponse | undefined;
      let lastError: unknown;
      for (const address of addresses.slice(0, 4)) {
        ensureActive();
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new ToolError('target_timeout');
        try {
          response = await deps.transport({
            url: current,
            ip: address.ip,
            family: address.family,
            method,
            headers: { 'User-Agent': USER_AGENT, Accept: '*/*', 'Accept-Encoding': 'identity' },
            timeoutMs: remaining,
            maxBytes,
            signal,
          });
          break;
        } catch (error) {
          ensureActive(); // abortado: não tenta o próximo IP
          lastError = error;
        }
      }
      ensureActive();
      if (!response) {
        const code = (lastError as { code?: string } | null)?.code;
        throw new ToolError(code === 'ETIMEDOUT' ? 'target_timeout' : 'target_unreachable');
      }

      const location = response.headers.location;
      const locationValue = Array.isArray(location) ? location[0] : location;
      if (options.followRedirects !== false && REDIRECT_STATUSES.has(response.status) && locationValue) {
        if (hop === MAX_REDIRECTS) throw new ToolError('blocked_destination');
        let next: URL;
        try {
          next = new URL(locationValue, current);
        } catch {
          throw new ToolError('blocked_destination');
        }
        redirects.push(next.toString());
        current = next;
        continue;
      }

      return {
        url: current.toString(),
        status: response.status,
        headers: response.headers,
        body: response.body,
        truncated: response.truncated,
        redirects,
      };
    }
    throw new ToolError('blocked_destination');
  };
}
