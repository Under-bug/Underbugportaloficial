import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

/**
 * Trava de regressão: as ferramentas só podem devolver resultado de verificação real.
 * Falha se código do servidor das ferramentas usar Math.random() ou fixar nota/conceito no código.
 */
const ROOT = path.resolve(import.meta.dirname, '..', '..');
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', 'docs', 'tests']);

function walk(target: string): string[] {
  const full = path.join(ROOT, target);
  const info = statSync(full);
  if (info.isFile()) return [target];
  const found: string[] = [];
  for (const entry of readdirSync(full)) {
    if (SKIP_DIRS.has(entry)) continue;
    found.push(...walk(path.join(target, entry)));
  }
  return found;
}

const isSource = (file: string) => /\.(ts|tsx|js|jsx|mjs|cjs)$/.test(file);
const read = (file: string) => readFileSync(path.join(ROOT, file), 'utf8');
const norm = (file: string) => file.split(path.sep).join('/');

const MATH_RANDOM = /Math\s*\.\s*random\s*\(/;
const HARDCODED_SCORE = /\bscore\s*:\s*\d+/;
const HARDCODED_GRADE = /\bgrade\s*:\s*['"`][A-F]['"`]/;

describe('sem resultados inventados', () => {
  it('código do servidor das ferramentas (api/, server-lib/, server.ts) não usa Math.random nem nota/conceito fixos', () => {
    const files = ['api', 'server-lib', 'server.ts'].flatMap(walk).filter(isSource);
    assert.ok(files.length >= 10, 'varredura deveria enxergar os arquivos da API');
    const offenders: string[] = [];
    for (const file of files) {
      const text = read(file);
      if (MATH_RANDOM.test(text)) offenders.push(`${norm(file)}: Math.random()`);
      if (HARDCODED_SCORE.test(text)) offenders.push(`${norm(file)}: score fixo`);
      if (HARDCODED_GRADE.test(text)) offenders.push(`${norm(file)}: grade fixo`);
    }
    assert.deepEqual(offenders, []);
  });

  /**
   * Front-end: Math.random só é permitido em efeitos visuais. FerramentasView.tsx é a tela LEGADA com simulações
   * (notas e portas "sorteadas") e será reescrita na F2; sai desta lista junto com a reescrita. O teste também
   * falha se um arquivo da lista deixar de usar Math.random, para a lista só encolher.
   */
  const FRONTEND_ALLOWLIST = new Set([
    'src/components/TechMotionBackground.tsx', // decorativo
    'src/components/InteractiveTopology.tsx', // decorativo
    'src/views/FerramentasView.tsx', // LEGADO: simulações a remover na F2
  ]);

  it('front-end (src/) não adiciona Math.random fora da lista conhecida', () => {
    const offenders = walk('src')
      .filter(isSource)
      .map(norm)
      .filter((file) => MATH_RANDOM.test(read(file)) && !FRONTEND_ALLOWLIST.has(file));
    assert.deepEqual(offenders, []);
  });

  it('a lista de exceções do front-end não tem arquivo que já não usa Math.random', () => {
    const stale = [...FRONTEND_ALLOWLIST].filter((file) => !MATH_RANDOM.test(read(file)));
    assert.deepEqual(stale, [], 'remova da lista os arquivos limpos');
  });

  it('o detector funciona: reconhece os padrões proibidos', () => {
    assert.ok(MATH_RANDOM.test('const x = Math.random() * 100'));
    assert.ok(MATH_RANDOM.test('Math . random ()'));
    assert.ok(HARDCODED_SCORE.test('return { score: 87, grade: "B" }'));
    assert.ok(HARDCODED_GRADE.test("grade: 'A'"));
    assert.equal(HARDCODED_SCORE.test('score: number | null;'), false);
  });
});
