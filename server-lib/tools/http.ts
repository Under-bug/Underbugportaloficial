import { getDeps } from './deps.js';
import type { PipelineDeps, ToolStreamHooks } from './pipeline.js';
import { handleToolRequest } from './pipeline.js';
import { TOOL_STREAM_CONTENT_TYPE, type ToolErrorBody, type ToolId, type ToolResult, type ToolStreamEvent } from './types.js';

/**
 * IP do visitante. Na Vercel, x-real-ip/x-forwarded-for são definidos pela plataforma (o valor enviado pelo
 * cliente é sobrescrito). Fora da Vercel esses cabeçalhos são falsificáveis, então usamos o endereço do socket.
 */
export function getClientIp(req: {
  headers?: Record<string, string | string[] | undefined>;
  socket?: { remoteAddress?: string };
}): string {
  const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);
  let ip: string | undefined;
  if (process.env.VERCEL) {
    ip = first(req.headers?.['x-real-ip'])?.trim() || first(req.headers?.['x-forwarded-for'])?.split(',')[0]?.trim();
  }
  ip ||= req.socket?.remoteAddress;
  if (!ip) return 'unknown';
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip;
}

/** O cliente pediu o fluxo ao vivo (Accept: application/x-ndjson)? Sem o pedido, a resposta é o JSON de sempre. */
export function wantsEventStream(req: { headers?: Record<string, string | string[] | undefined> }): boolean {
  const accept = req.headers?.accept;
  const value = Array.isArray(accept) ? accept.join(',') : accept ?? '';
  return value.toLowerCase().includes(TOOL_STREAM_CONTENT_TYPE);
}

/**
 * Handler compatível com Vercel (api/tools/<ferramenta>.ts) e Express (/api/tools/:tool).
 * Sem argumento, lê a ferramenta de req.params.tool.
 *
 * Dois modos, mesmo contrato final:
 *  - JSON (padrão): uma resposta com o ToolResult ou o erro.
 *  - Fluxo ao vivo (Accept: application/x-ndjson): uma linha JSON por evento real (start, check, ...) e, no fim,
 *    `result` (o mesmo ToolResult) ou `error`. O fluxo só abre depois das validações e do cache; antes disso os
 *    erros e o cache saem como JSON normal, com o mesmo status HTTP de sempre.
 */
export function createToolHandler(tool?: ToolId, depsProvider: () => PipelineDeps = getDeps) {
  return async function toolHandler(req: any, res: any): Promise<void> {
    const toolParam = tool ?? String(req.params?.tool ?? '');
    const request = { method: req.method, body: req.body, remoteIp: getClientIp(req) };

    if (!wantsEventStream(req)) {
      const result = await handleToolRequest(depsProvider(), toolParam, request);
      for (const [name, value] of Object.entries(result.headers)) res.setHeader(name, value);
      res.status(result.status).json(result.body);
      return;
    }

    const clientGone = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) clientGone.abort();
    };
    res.on?.('close', onClose);

    let started = false;
    const send = (event: ToolStreamEvent) => {
      if (res.destroyed || res.writableEnded) return;
      res.write(`${JSON.stringify(event)}\n`);
    };
    const hooks: ToolStreamHooks = {
      signal: clientGone.signal,
      onStart(info) {
        started = true;
        res.statusCode = 200;
        res.setHeader('Content-Type', `${TOOL_STREAM_CONTENT_TYPE}; charset=utf-8`);
        // no-transform + X-Accel-Buffering: pedem a proxies e CDNs que não segurem nem recomprimam o fluxo.
        res.setHeader('Cache-Control', 'no-store, no-transform');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders?.();
        send({ type: 'start', tool: info.tool, target: info.target });
      },
      onCheck(check) {
        send({ type: 'check', check });
      },
    };

    try {
      const result = await handleToolRequest(depsProvider(), toolParam, request, hooks);
      if (!started) {
        // Nunca chegou a começar (erro de validação, limite, cache...): resposta JSON comum.
        for (const [name, value] of Object.entries(result.headers)) res.setHeader(name, value);
        res.status(result.status).json(result.body);
        return;
      }
      if (result.status === 200) {
        send({ type: 'result', result: result.body as ToolResult });
      } else {
        send({ type: 'error', status: result.status, error: (result.body as ToolErrorBody).error });
      }
      if (!res.writableEnded) res.end();
    } finally {
      res.off?.('close', onClose);
    }
  };
}
