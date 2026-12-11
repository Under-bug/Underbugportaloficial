import { createCertRunner } from './cert.js';
import { createDomainRunner } from './domain.js';
import { createHeadersRunner } from './headers.js';
import type { ToolId } from './types.js';
import type { ToolRunner } from './pipeline.js';

/**
 * Registro das verificações reais de cada ferramenta.
 *
 * Uma ferramenta sem runner responde 501 "ainda não disponível". Nunca devolvemos nota, checagem ou evidência
 * de exemplo. Cada fatia registra aqui o runner da sua ferramenta: as três ferramentas (`domain`, `headers` e `cert`) já têm runner.
 */
export const RUNNERS: Partial<Record<ToolId, ToolRunner>> = {
  domain: createDomainRunner(),
  cert: createCertRunner(),
  headers: createHeadersRunner(),
};
