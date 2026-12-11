import { MemoryStore } from '../../server-lib/tools/store.js';
import type { PipelineDeps, ToolHttpResponse } from '../../server-lib/tools/pipeline.js';
import { handleToolRequest } from '../../server-lib/tools/pipeline.js';
import type { ToolErrorBody, ToolResult, ToolRunnerOutput } from '../../server-lib/tools/types.js';

export const PUBLIC_IP = '93.184.216.34';

/** Dados só de teste. Nunca importados fora de tests/. */
export const FAKE_OUTPUT: ToolRunnerOutput = {
  score: 80,
  grade: 'B',
  checks: [
    {
      id: 'check-de-teste',
      label: 'Verificação de teste',
      status: 'ok',
      weight: 10,
      evidence: 'valor de teste',
      explanation: 'explicação de teste',
    },
  ],
  notVerified: [],
};

export interface Clock {
  ms: number;
}

export function makeDeps(clock: Clock, overrides: Partial<PipelineDeps> = {}) {
  const counters = { runner: 0, resolve: 0, fetch: 0 };
  const deps: PipelineDeps = {
    runners: {
      domain: async () => {
        counters.runner += 1;
        return FAKE_OUTPUT;
      },
      cert: async () => {
        counters.runner += 1;
        return FAKE_OUTPUT;
      },
      headers: async () => {
        counters.runner += 1;
        return FAKE_OUTPUT;
      },
    },
    store: new MemoryStore(() => clock.ms),
    resolve: async () => {
      counters.resolve += 1;
      return [PUBLIC_IP];
    },
    safeFetch: async () => {
      throw new Error('sem rede nos testes');
    },
    fetchFn: async () => {
      counters.fetch += 1;
      throw new Error('sem rede nos testes');
    },
    turnstileSecret: undefined,
    environment: 'development',
    ipSalt: 'sal-de-teste',
    now: () => new Date(clock.ms),
    totalTimeoutMs: 1000,
    ...overrides,
  };
  return { deps, counters };
}

export function post(
  deps: PipelineDeps,
  body: unknown,
  options: { tool?: string; ip?: string; method?: string } = {},
): Promise<ToolHttpResponse> {
  return handleToolRequest(deps, options.tool ?? 'domain', {
    method: options.method ?? 'POST',
    body,
    remoteIp: options.ip ?? '203.0.113.7',
  });
}

export function errorOf(response: ToolHttpResponse): ToolErrorBody['error'] {
  return (response.body as ToolErrorBody).error;
}

export function resultOf(response: ToolHttpResponse): ToolResult {
  return response.body as ToolResult;
}
