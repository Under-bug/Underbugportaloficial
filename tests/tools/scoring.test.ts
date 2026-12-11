import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { gradeFor, scoreChecks } from '../../server-lib/tools/scoring.js';
import type { CheckStatus, ToolCheck } from '../../server-lib/tools/types.js';

const check = (status: CheckStatus, weight: number, id = `c-${status}-${weight}`): ToolCheck => ({
  id,
  label: id,
  status,
  weight,
  evidence: 'e',
  explanation: 'x',
});

describe('scoreChecks: soma dos pontos ÷ soma dos pesos verificados × 100', () => {
  it('tudo OK = 100 (A)', () => {
    assert.deepEqual(scoreChecks([check('ok', 25), check('ok', 30)]), { score: 100, grade: 'A' });
  });

  it('tudo falho = 0 (F)', () => {
    assert.deepEqual(scoreChecks([check('fail', 25), check('fail', 30)]), { score: 0, grade: 'F' });
  });

  it('parcial vale metade; fraco vale 20%', () => {
    assert.equal(scoreChecks([check('partial', 10)])?.score, 50);
    assert.equal(scoreChecks([check('weak', 10)])?.score, 20);
  });

  it('mistura com pesos diferentes', () => {
    // ok 25 (25) + partial 30 (15) + fail 15 (0) = 40 de 70 → 57,14 → 57
    assert.equal(scoreChecks([check('ok', 25), check('partial', 30), check('fail', 15)])?.score, 57);
  });

  it('exemplo da especificação: SPF ~all, DMARC none, DNSSEC ausente, CAA ausente, MX ok, DKIM não verificado', () => {
    const checks = [
      check('ok', 5),
      check('partial', 25),
      check('weak', 30),
      check('not_verified', 15),
      check('fail', 15),
      check('partial', 5),
    ];
    // ok 5 + 12,5 + 6 + 0 + 2,5 = 26 de 80 → 32,5 → 33
    assert.deepEqual(scoreChecks(checks), { score: 33, grade: 'F' });
  });

  it('not_verified e info saem do cálculo (a nota é proporcional ao que foi verificado)', () => {
    assert.equal(scoreChecks([check('ok', 25), check('not_verified', 75)])?.score, 100);
    assert.equal(scoreChecks([check('ok', 25), check('info', 50)])?.score, 100);
  });

  it('item de peso 0 não conta', () => {
    assert.equal(scoreChecks([check('ok', 0), check('fail', 10)])?.score, 0);
  });

  it('sem nenhum item verificado com peso: sem nota (null)', () => {
    assert.equal(scoreChecks([]), null);
    assert.equal(scoreChecks([check('not_verified', 25), check('info', 0), check('ok', 0)]), null);
  });

  it('arredonda sem erro de ponto flutuante', () => {
    assert.equal(scoreChecks([check('partial', 1), check('ok', 1), check('fail', 1), check('weak', 1)])?.score, 43);
    assert.equal(scoreChecks([check('partial', 25), check('weak', 30), check('ok', 5), check('fail', 15), check('partial', 5)])?.score, 33);
  });
});

describe('gradeFor: A ≥ 90, B ≥ 75, C ≥ 60, D ≥ 40, F < 40', () => {
  const table: Array<[number, string]> = [
    [100, 'A'],
    [90, 'A'],
    [89, 'B'],
    [75, 'B'],
    [74, 'C'],
    [60, 'C'],
    [59, 'D'],
    [40, 'D'],
    [39, 'F'],
    [0, 'F'],
  ];
  for (const [score, grade] of table) {
    it(`${score} → ${grade}`, () => assert.equal(gradeFor(score), grade));
  }
});
