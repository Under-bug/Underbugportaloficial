import tls from 'node:tls';

/**
 * Sonda TLS real (`node:tls`) da ferramenta de certificado.
 *
 * Segurança:
 *  - Só conecta ao IP que o chamador JÁ validou como público (`lookup` fixo, sem novo DNS), na porta 443, mantendo o
 *    nome do domínio no SNI e na verificação do nome do certificado.
 *  - Nenhuma sonda envia dados da aplicação: o handshake é feito, o resultado lido e o socket destruído.
 *  - `verify: true` mantém a verificação do certificado LIGADA (é ela que decide a confiança). `verify: false` existe só
 *    para sondas de diagnóstico (ler o certificado apresentado, testar versões antigas) e nunca decide confiança.
 *  - Todo socket é encerrado ao concluir, falhar, estourar o prazo ou receber o abort; sem listeners pendurados.
 */

export type TlsVersionName = 'TLSv1' | 'TLSv1.1' | 'TLSv1.2' | 'TLSv1.3';

export const TLS_PORT = 443;

export interface TlsProbeRequest {
  /** Nome do domínio: vai no SNI e é o nome verificado no certificado. */
  hostname: string;
  /** IP já validado como público: é a ÚNICA coisa a que a conexão pode se ligar. */
  ip: string;
  family: 4 | 6;
  minVersion?: TlsVersionName;
  maxVersion?: TlsVersionName;
  /** true = verificação do certificado ligada (decide a confiança). false = só diagnóstico. */
  verify: boolean;
  /** Libera cifras antigas (SECLEVEL 0) só para conseguir TENTAR TLS 1.0/1.1. */
  legacyCiphers?: boolean;
  /** Pede o grampeamento OCSP, para informar se o servidor o entrega. */
  requestOcsp?: boolean;
  timeoutMs: number;
  signal: AbortSignal;
}

export interface TlsProbeResult {
  protocol: string | null;
  cipher: string | null;
  authorized: boolean;
  authorizationError: string | null;
  /** Certificado do servidor (folha) em DER. */
  certificate: Uint8Array | null;
  ocspStapled: boolean;
}

export class TlsProbeError extends Error {
  readonly code: string;
  constructor(code: string, message?: string) {
    super(message ?? code);
    this.name = 'TlsProbeError';
    this.code = code;
  }
}

/** Faz o handshake real. Injetável nos testes (sem rede). */
export type TlsProbe = (request: TlsProbeRequest) => Promise<TlsProbeResult>;

export interface TlsProbeOptions {
  /** Âncoras de confiança extras. Só os testes usam (CA local); em produção vale o repositório do sistema. */
  ca?: string | Buffer | Array<string | Buffer>;
  /** Porta de destino. Só os testes mudam (servidor local); em produção é sempre 443. */
  port?: number;
}

export function createTlsProbe(options: TlsProbeOptions = {}): TlsProbe {
  return (request) =>
    new Promise<TlsProbeResult>((resolve, reject) => {
      if (request.signal.aborted) {
        reject(new TlsProbeError('ABORT_ERR', 'aborted'));
        return;
      }

      let settled = false;
      let ocspStapled = false;
      let socket: tls.TLSSocket | undefined;

      const cleanup = () => {
        clearTimeout(timer);
        request.signal.removeEventListener('abort', onAbort);
        if (socket) {
          socket.removeAllListeners('secureConnect');
          socket.removeAllListeners('OCSPResponse');
          socket.removeAllListeners('timeout');
          // Erros tardios depois de destruir não podem virar exceção não tratada.
          socket.removeAllListeners('error');
          socket.on('error', () => {});
          socket.destroy();
        }
      };
      const settle = (action: () => void) => {
        if (settled) return;
        settled = true;
        cleanup();
        action();
      };
      const fail = (error: unknown) =>
        settle(() => {
          const code = (error as { code?: unknown } | null)?.code;
          const message = error instanceof Error ? error.message : 'erro de TLS';
          reject(new TlsProbeError(typeof code === 'string' && code ? code : 'ERR_UNKNOWN', message));
        });

      const onAbort = () => fail(Object.assign(new Error('aborted'), { code: 'ABORT_ERR' }));
      const timer = setTimeout(() => fail(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })), request.timeoutMs);
      request.signal.addEventListener('abort', onAbort, { once: true });

      try {
        // `requestOCSP` é opção real do tls.connect (documentada), mas ainda falta nos tipos do @types/node.
        const connectOptions: tls.ConnectionOptions & { requestOCSP?: boolean } = {
          host: request.hostname,
          port: options.port ?? TLS_PORT,
          servername: request.hostname,
          // Conecta ao IP já validado; nenhum segundo lookup de DNS acontece (anti-rebinding).
          lookup: ((_hostname: string, lookupOptions: { all?: boolean }, callback: (...args: unknown[]) => void) => {
            if (lookupOptions?.all) callback(null, [{ address: request.ip, family: request.family }]);
            else callback(null, request.ip, request.family);
          }) as never,
          minVersion: request.minVersion,
          maxVersion: request.maxVersion,
          rejectUnauthorized: request.verify,
          requestOCSP: request.requestOcsp === true,
          ...(request.legacyCiphers ? { ciphers: 'ALL:@SECLEVEL=0' } : {}),
          ...(options.ca ? { ca: options.ca } : {}),
        };
        socket = tls.connect(connectOptions);
      } catch (error) {
        fail(error);
        return;
      }

      socket.on('OCSPResponse', (response: Buffer | null) => {
        ocspStapled = !!response && response.length > 0;
      });
      socket.once('error', fail);
      socket.once('secureConnect', () => {
        const current = socket;
        if (!current) return;
        const peer = current.getPeerCertificate(false) as { raw?: Buffer } | null;
        const authorizationError = current.authorizationError;
        // Lê tudo ANTES de encerrar: depois do destroy o socket já não informa protocolo nem cifra.
        const result: TlsProbeResult = {
          protocol: current.getProtocol(),
          cipher: current.getCipher()?.name ?? null,
          authorized: current.authorized,
          authorizationError: authorizationError ? String(authorizationError) : null,
          certificate: peer?.raw && peer.raw.length > 0 ? new Uint8Array(peer.raw) : null,
          ocspStapled,
        };
        settle(() => resolve(result));
      });
    });
}
