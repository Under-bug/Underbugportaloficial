import type { ToolId } from './types.js';
import type { ToolRunner } from './pipeline.js';

/**
 * Registro das verificações reais de cada ferramenta.
 *
 * Vazio de propósito nesta fatia (API comum): enquanto uma ferramenta não tem runner, o endpoint responde
 * 501 "ainda não disponível". Nunca devolvemos nota, checagem ou evidência de exemplo.
 * Cada fatia seguinte registra aqui o runner da sua ferramenta (domain, cert, headers).
 */
export const RUNNERS: Partial<Record<ToolId, ToolRunner>> = {};
