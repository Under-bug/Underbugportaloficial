import { getDeps } from './deps.js';
import { handleToolRequest } from './pipeline.js';
import type { ToolId } from './types.js';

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

/**
 * Handler compatível com Vercel (api/tools/<ferramenta>.ts) e Express (/api/tools/:tool).
 * Sem argumento, lê a ferramenta de req.params.tool.
 */
export function createToolHandler(tool?: ToolId) {
  return async function toolHandler(req: any, res: any): Promise<void> {
    const result = await handleToolRequest(getDeps(), tool ?? String(req.params?.tool ?? ''), {
      method: req.method,
      body: req.body,
      remoteIp: getClientIp(req),
    });
    for (const [name, value] of Object.entries(result.headers)) res.setHeader(name, value);
    res.status(result.status).json(result.body);
  };
}
