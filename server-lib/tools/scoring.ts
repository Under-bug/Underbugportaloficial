import type { CheckStatus, Grade, ToolCheck } from './types.js';

/**
 * Cálculo da nota, igual para as três ferramentas ("Cálculo e conceito: mesma regra"):
 * soma dos pontos obtidos ÷ soma dos pesos VERIFICADOS × 100.
 * Parcial vale metade do peso; fraco vale 20%; falha vale 0. `not_verified` e `info` ficam fora do cálculo,
 * assim como item de peso 0. Sem nenhum item verificado com peso, não há nota (null).
 */
const FACTOR_TENTHS: Partial<Record<CheckStatus, number>> = { ok: 10, partial: 5, weak: 2, fail: 0 };

/** Conceito: A ≥ 90, B ≥ 75, C ≥ 60, D ≥ 40, F < 40. */
export function gradeFor(score: number): Grade {
  if (score >= 90) return 'A';
  if (score >= 75) return 'B';
  if (score >= 60) return 'C';
  if (score >= 40) return 'D';
  return 'F';
}

export interface Scored {
  score: number;
  grade: Grade;
}

export function scoreChecks(checks: readonly ToolCheck[]): Scored | null {
  // Em décimos de ponto, para a soma ficar exata (sem erro de ponto flutuante em casos como 32,5).
  let earnedTenths = 0;
  let total = 0;
  for (const check of checks) {
    const factor = FACTOR_TENTHS[check.status];
    if (factor === undefined || !(check.weight > 0)) continue;
    earnedTenths += factor * check.weight;
    total += check.weight;
  }
  if (total === 0) return null;
  const score = Math.round((earnedTenths * 10) / total);
  return { score, grade: gradeFor(score) };
}
