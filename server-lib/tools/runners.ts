import { createDomainRunner } from './domain.js';
import type { ToolId } from './types.js';
import type { ToolRunner } from './pipeline.js';

/**
 * Registro das verificações reais de cada ferramenta.
 *
 * Uma ferramenta sem runner responde 501 "ainda não disponível". Nunca devolvemos nota, checagem ou evidência
 * de exemplo. Cada fatia registra aqui o runner da sua ferramenta: `domain` já existe; `cert` e `headers` virão.
 */
export const RUNNERS: Partial<Record<ToolId, ToolRunner>> = {
  domain: createDomainRunner(),
};
