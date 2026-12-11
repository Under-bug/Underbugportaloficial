import http from 'node:http';
import https from 'node:https';
import type { Transport } from './safe-fetch.js';

/**
 * Transporte real. Conecta ao IP já validado (via `lookup` fixo) e mantém o nome do domínio no SNI e no
 * cabeçalho Host, então um segundo lookup de DNS nunca acontece. Não segue redirects, não reutiliza conexão
 * (agent: false) e lê no máximo `maxBytes`. A verificação do certificado TLS permanece ligada.
 */
export const nodeTransport: Transport = (request) =>
  new Promise((resolve, reject) => {
    const abortError = () => Object.assign(new Error('aborted'), { code: 'ABORT_ERR' });
    if (request.signal?.aborted) {
      reject(abortError());
      return;
    }

    const isHttps = request.url.protocol === 'https:';
    const client = isHttps ? https : http;
    const port = request.url.port ? Number(request.url.port) : isHttps ? 443 : 80;
    let settled = false;

    const finish = (action: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request.signal?.removeEventListener('abort', onAbort);
      action();
    };

    // Prazo total estourado: derruba a conexão e rejeita, sem esperar o tempo limite próprio da requisição.
    const onAbort = () => {
      const error = abortError();
      req.destroy(error);
      finish(() => reject(error));
    };

    const req = client.request(
      {
        hostname: request.url.hostname,
        port,
        path: `${request.url.pathname}${request.url.search}`,
        method: request.method,
        headers: { ...request.headers, Host: request.url.host },
        servername: isHttps ? request.url.hostname : undefined,
        agent: false,
        lookup: ((_hostname: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) => {
          if (options?.all) callback(null, [{ address: request.ip, family: request.family }]);
          else callback(null, request.ip, request.family);
        }) as never,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let received = 0;
        let truncated = false;

        const done = () =>
          finish(() =>
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers as Record<string, string | string[] | undefined>,
              body: new Uint8Array(Buffer.concat(chunks)),
              truncated: truncated || !res.complete,
            }),
          );

        // maxBytes 0 = só cabeçalhos: encerra já, sem esperar nem guardar nenhum pedaço do corpo.
        if (request.maxBytes <= 0) {
          truncated = true;
          done();
          res.destroy();
          return;
        }

        res.on('data', (chunk: Buffer) => {
          if (settled) return;
          const room = request.maxBytes - received;
          if (chunk.length > room) {
            if (room > 0) chunks.push(chunk.subarray(0, room));
            received += Math.max(room, 0);
            truncated = true;
            done();
            res.destroy();
            return;
          }
          chunks.push(chunk);
          received += chunk.length;
        });
        res.on('end', done);
        res.on('error', (error) => finish(() => reject(error)));
        res.on('close', done);
      },
    );

    const timer = setTimeout(() => {
      const error = Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
      req.destroy(error);
      finish(() => reject(error));
    }, request.timeoutMs);

    req.on('error', (error) => finish(() => reject(error)));
    request.signal?.addEventListener('abort', onAbort, { once: true });
    req.end();
  });
