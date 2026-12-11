import { getDeps } from '../tools/deps.js';
import { getClientIp } from '../tools/http.js';
import { readReportConfig } from './config.js';
import { createHubSpotAdapter } from './hubspot.js';
import { handleLeadRequest, type LeadDeps } from './service.js';

/** Monta as dependências a partir do ambiente. Sem configuração completa, `config` e `hubspot` ficam null (recurso desligado). */
export function createLeadDeps(env: NodeJS.ProcessEnv = process.env, overrides: Partial<LeadDeps> = {}): LeadDeps {
  const base = getDeps();
  const config = readReportConfig(env);
  return {
    config,
    hubspot: config ? createHubSpotAdapter(config, base.fetchFn) : null,
    store: base.store,
    fetchFn: base.fetchFn,
    turnstileSecret: base.turnstileSecret,
    environment: base.environment,
    ipSalt: base.ipSalt,
    now: base.now,
    ...overrides,
  };
}

let shared: LeadDeps | undefined;

/** Handler compatível com Vercel (api/lead.ts) e Express (/api/lead). */
export function createLeadHandler(depsProvider: () => LeadDeps = () => (shared ??= createLeadDeps())) {
  return async function leadHandler(req: any, res: any): Promise<void> {
    const result = await handleLeadRequest(depsProvider(), {
      method: req.method,
      body: req.body,
      remoteIp: getClientIp(req),
    });
    for (const [name, value] of Object.entries(result.headers)) res.setHeader(name, value);
    res.status(result.status).json(result.body);
  };
}
