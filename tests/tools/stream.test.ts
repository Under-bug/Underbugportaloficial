import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterEach, describe, it } from 'node:test';
import express from 'express';
import { createToolHandler } from '../../server-lib/tools/http.js';
import type { PipelineDeps, ToolRunner, ToolStreamHooks } from '../../server-lib/tools/pipeline.js';
import { handleToolRequest } from '../../server-lib/tools/pipeline.js';
import { ToolError, type ToolCheck, type ToolRunnerOutput, type ToolStreamEvent } from '../../server-lib/tools/types.js';
import { errorOf, makeDeps, post, type Clock } from './helpers.js';

const T0 = Date.parse('2026-12-01T12:00:00Z');
const clock = (): Clock => ({ ms: T0 });

const check = (id: string, status: ToolCheck['status'] = 'ok'): ToolCheck => ({
  id,
  label: `Verificação ${id}`,
  status,
  weight: 10,
  evidence: `valor ${id}`,
  explanation: `explicação ${id}`,
});

const outputOf = (...ids: string[]): ToolRunnerOutput => ({
  score: 100,
  grade: 'A',
  checks: ids.map((id) => check(id)),
  notVerified: [],
});

/** Runner de teste que anuncia cada verificação e devolve todas no final. */
const announcing = (ids: string[]): ToolRunner => async (context) => {
  for (const id of ids) context.onCheck?.(check(id));
  return outputOf(...ids);
};

function recorder() {
  const log: string[] = [];
  const events: ToolStreamEvent[] = [];
  const hooks: ToolStreamHooks = {
    onStart: (info) => {
      log.push('start');
      events.push({ type: 'start', ...info });
    },
    onCheck: (item) => {
      log.push(`check:${item.id}`);
      events.push({ type: 'check', check: item });
    },
  };
  return { log, events, hooks };
}

async function stream(deps: PipelineDeps, hooks: ToolStreamHooks, body: unknown = { target: 'exemplo.com.br' }, tool = 'domain') {
  return handleToolRequest(deps, tool, { method: 'POST', body, remoteIp: '203.0.113.7' }, hooks);
}

describe('pipeline: ganchos do fluxo ao vivo', () => {
  it('start vem antes dos checks, que saem na ordem do runner; o retorno é o mesmo resultado do modo JSON', async () => {
    const ids = ['c', 'a', 'b'];
    const live = recorder();
    const { deps } = makeDeps(clock(), { runners: { domain: announcing(ids) } });
    const response = await stream(deps, live.hooks);
    assert.equal(response.status, 200);
    assert.deepEqual(live.log, ['start', 'check:c', 'check:a', 'check:b']);

    const { deps: plainDeps } = makeDeps(clock(), { runners: { domain: announcing(ids) } });
    const plain = await post(plainDeps, { target: 'exemplo.com.br' });
    assert.deepEqual(response.body, plain.body);
    assert.deepEqual(response.headers, plain.headers);
  });

  it('sem ganchos o runner não recebe onCheck (modo JSON intacto)', async () => {
    let received: unknown = 'nunca-chamado';
    const runner: ToolRunner = async (context) => {
      received = context.onCheck;
      return outputOf('a');
    };
    const { deps } = makeDeps(clock(), { runners: { domain: runner } });
    await post(deps, { target: 'exemplo.com.br' });
    assert.equal(received, undefined);
  });

  it('o start informa ferramenta e alvo já normalizado', async () => {
    const live = recorder();
    const { deps } = makeDeps(clock(), { runners: { domain: announcing(['a']) } });
    await stream(deps, live.hooks, { target: 'https://Exemplo.com.br/x' });
    assert.deepEqual(live.events[0], { type: 'start', tool: 'domain', target: 'exemplo.com.br' });
  });

  describe('erros antes de começar NÃO abrem o fluxo (viram resposta HTTP normal)', () => {
    const cases: [string, (clk: Clock) => Partial<PipelineDeps>, unknown, number, string][] = [
      ['alvo inválido', () => ({}), { target: '127.0.0.1' }, 400, 'invalid_target'],
      ['corpo inválido', () => ({}), 'não é json', 400, 'invalid_body'],
      ['domínio inexistente (DNS)', () => ({ resolve: async () => { throw Object.assign(new Error('x'), { code: 'ENOTFOUND' }); } }), { target: 'a.com.br' }, 404, 'domain_not_found'],
      ['IP privado', () => ({ resolve: async () => ['10.0.0.1'] }), { target: 'a.com.br' }, 422, 'private_target'],
      ['Turnstile ausente', () => ({ turnstileSecret: 'segredo-de-teste' }), { target: 'a.com.br' }, 400, 'captcha_required'],
    ];
    for (const [name, overrides, body, status, code] of cases) {
      it(name, async () => {
        const live = recorder();
        const { deps, counters } = makeDeps(clock(), overrides(clock()));
        const response = await stream(deps, live.hooks, body);
        assert.equal(response.status, status);
        assert.equal(errorOf(response).code, code);
        assert.deepEqual(live.log, []);
        assert.equal(counters.runner, 0);
      });
    }

    it('limite por IP (429)', async () => {
      const { deps } = makeDeps(clock(), { runners: { domain: announcing(['a']) } });
      for (let i = 0; i < 10; i += 1) await post(deps, { target: `s${i}.com.br` });
      const live = recorder();
      const response = await stream(deps, live.hooks, { target: 's11.com.br' });
      assert.equal(response.status, 429);
      assert.deepEqual(live.log, []);
    });

    it('resultado em cache sai como JSON, sem fluxo e sem rodar o runner', async () => {
      const { deps, counters } = makeDeps(clock(), { runners: { domain: announcing(['a']) } });
      await post(deps, { target: 'exemplo.com.br' });
      const live = recorder();
      const response = await stream(deps, live.hooks);
      assert.equal(response.status, 200);
      assert.equal((response.body as { cached: boolean }).cached, true);
      assert.deepEqual(live.log, []);
      void counters;
    });

    it('método ou ferramenta inválidos', async () => {
      const live = recorder();
      const { deps } = makeDeps(clock());
      const wrongMethod = await handleToolRequest(deps, 'domain', { method: 'GET', body: {}, remoteIp: '1.1.1.1' }, live.hooks);
      assert.equal(wrongMethod.status, 405);
      const unknown = await stream(deps, live.hooks, { target: 'a.com.br' }, 'portas');
      assert.equal(unknown.status, 404);
      assert.deepEqual(live.log, []);
    });
  });

  it('erro depois de começar: o start já saiu e o retorno traz o status e o código reais', async () => {
    const runner: ToolRunner = async (context) => {
      context.onCheck?.(check('exists', 'fail'));
      throw new ToolError('domain_not_found');
    };
    const live = recorder();
    const { deps } = makeDeps(clock(), { runners: { domain: runner } });
    const response = await stream(deps, live.hooks);
    assert.deepEqual(live.log, ['start', 'check:exists']);
    assert.equal(response.status, 404);
    assert.equal(errorOf(response).code, 'domain_not_found');
  });

  it('o prazo total aborta o runner, devolve 504 e nada sai depois do prazo', async () => {
    const live = recorder();
    let lateEmitted = false;
    const runner: ToolRunner = async (context) => {
      context.onCheck?.(check('rapido'));
      await new Promise((resolve) => context.signal.addEventListener('abort', resolve, { once: true }));
      context.onCheck?.(check('tarde'));
      lateEmitted = true;
      throw new ToolError('target_timeout');
    };
    const { deps } = makeDeps(clock(), { runners: { domain: runner }, totalTimeoutMs: 40 });
    const response = await stream(deps, live.hooks);
    assert.equal(response.status, 504);
    assert.deepEqual(live.log, ['start', 'check:rapido']);
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(lateEmitted, true);
    assert.ok(!live.log.includes('check:tarde'));
  });

  it('o visitante fecha a conexão: o runner é abortado e nada é guardado em cache', async () => {
    const gone = new AbortController();
    let runnerSignal: AbortSignal | undefined;
    let runs = 0;
    const runner: ToolRunner = async (context) => {
      runs += 1;
      runnerSignal = context.signal;
      context.onCheck?.(check('a'));
      await new Promise((resolve) => context.signal.addEventListener('abort', resolve, { once: true }));
      throw new ToolError('target_timeout');
    };
    const live = recorder();
    const { deps } = makeDeps(clock(), { runners: { domain: runner }, totalTimeoutMs: 5000 });
    const pending = stream(deps, { ...live.hooks, signal: gone.signal });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(live.log, ['start', 'check:a']);
    gone.abort();
    await pending;
    assert.equal(runnerSignal?.aborted, true);

    assert.equal(runs, 1);
    // novo pedido normal não encontra resultado em cache do pedido abortado
    const again = recorder();
    const { deps: deps2 } = makeDeps(clock(), { runners: { domain: announcing(['a']) }, store: deps.store });
    const response = await stream(deps2, again.hooks);
    assert.equal((response.body as { cached: boolean }).cached, false);
  });

  it('já abortado antes de começar: o runner nem roda', async () => {
    const gone = new AbortController();
    gone.abort();
    let runs = 0;
    const runner: ToolRunner = async () => {
      runs += 1;
      return outputOf('a');
    };
    const { deps } = makeDeps(clock(), { runners: { domain: runner } });
    await stream(deps, { ...recorder().hooks, signal: gone.signal });
    assert.equal(runs, 0);
  });

  it('descarta check inválido, id repetido e excesso (50); o resultado final não é afetado', async () => {
    const runner: ToolRunner = async (context) => {
      context.onCheck?.(check('ok1'));
      context.onCheck?.(check('ok1'));
      context.onCheck?.({ ...check('ruim'), status: 'otimo' as ToolCheck['status'] });
      context.onCheck?.({ ...check('sem-evidencia'), evidence: undefined as unknown as string });
      context.onCheck?.(null as unknown as ToolCheck);
      for (let i = 0; i < 80; i += 1) context.onCheck?.(check(`extra${i}`));
      return outputOf('ok1');
    };
    const live = recorder();
    const { deps } = makeDeps(clock(), { runners: { domain: runner } });
    const response = await stream(deps, live.hooks);
    assert.equal(response.status, 200);
    const checks = live.events.filter((event) => event.type === 'check');
    assert.equal(checks.length, 50);
    assert.equal(live.log.filter((item) => item === 'check:ok1').length, 1);
    assert.ok(!live.log.includes('check:ruim'));
    assert.ok(!live.log.includes('check:sem-evidencia'));
  });

  it('copia só os campos do contrato (campo extra do runner não vaza)', async () => {
    const runner: ToolRunner = async (context) => {
      context.onCheck?.({ ...check('a'), segredo: 'não deve sair' } as ToolCheck);
      return outputOf('a');
    };
    const live = recorder();
    const { deps } = makeDeps(clock(), { runners: { domain: runner } });
    await stream(deps, live.hooks);
    const first = live.events.find((event) => event.type === 'check');
    assert.ok(first && first.type === 'check');
    assert.equal('segredo' in first.check, false);
  });

  it('gancho que lança erro não derruba a verificação', async () => {
    const { deps } = makeDeps(clock(), { runners: { domain: announcing(['a', 'b']) } });
    const response = await stream(deps, {
      onStart: () => {
        throw new Error('falha de escrita');
      },
      onCheck: () => {
        throw new Error('falha de escrita');
      },
    });
    assert.equal(response.status, 200);
  });
});

// ------------------------------------------------------------------ HTTP real (Express, localhost)

describe('HTTP: NDJSON de verdade, sem rede externa', () => {
  const servers: Server[] = [];

  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise<void>((resolve) => {
            server.closeAllConnections();
            server.close(() => resolve());
          }),
      ),
    );
  });

  async function serve(deps: PipelineDeps): Promise<string> {
    const app = express();
    app.use(express.json());
    app.all('/api/tools/:tool', createToolHandler(undefined, () => deps));
    const server = await new Promise<Server>((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    servers.push(server);
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/tools/domain`;
  }

  const NDJSON = { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' };
  const body = JSON.stringify({ target: 'exemplo.com.br' });

  async function readEvents(response: Response, onEvent?: (event: ToolStreamEvent) => void): Promise<ToolStreamEvent[]> {
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    const events: ToolStreamEvent[] = [];
    let buffer = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index: number;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        const event = JSON.parse(line) as ToolStreamEvent;
        events.push(event);
        onEvent?.(event);
      }
    }
    return events;
  }

  it('entrega cada evento quando ele acontece (o primeiro chega antes de o runner terminar)', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runner: ToolRunner = async (context) => {
      context.onCheck?.(check('primeiro'));
      await gate;
      context.onCheck?.(check('segundo'));
      return outputOf('segundo', 'primeiro');
    };
    const { deps } = makeDeps(clock(), { runners: { domain: runner } });
    const url = await serve(deps);

    const response = await fetch(url, { method: 'POST', headers: NDJSON, body });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /^application\/x-ndjson/);
    assert.match(response.headers.get('cache-control') ?? '', /no-store/);

    const seen: string[] = [];
    const all = await readEvents(response, (event) => {
      seen.push(event.type === 'check' ? `check:${event.check.id}` : event.type);
      // Se o servidor segurasse a resposta, este evento só chegaria depois de release() (que só roda aqui).
      if (event.type === 'check' && event.check.id === 'primeiro') {
        assert.deepEqual(seen, ['start', 'check:primeiro']);
        release();
      }
    });
    assert.deepEqual(seen, ['start', 'check:primeiro', 'check:segundo', 'result']);
    const last = all[all.length - 1];
    assert.ok(last.type === 'result');
    assert.equal(last.result.score, 100);
    assert.deepEqual(last.result.checks.map((item) => item.id), ['segundo', 'primeiro']);
  });

  it('resultado final do fluxo é idêntico ao do endpoint JSON', async () => {
    const { deps } = makeDeps(clock(), { runners: { domain: announcing(['a', 'b']) } });
    const url = await serve(deps);
    const streamed = await readEvents(await fetch(url, { method: 'POST', headers: NDJSON, body }));
    const final = streamed[streamed.length - 1];
    assert.ok(final.type === 'result');

    const { deps: other } = makeDeps(clock(), { runners: { domain: announcing(['a', 'b']) } });
    const jsonUrl = await serve(other);
    const plain = await fetch(jsonUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
    assert.match(plain.headers.get('content-type') ?? '', /application\/json/);
    assert.deepEqual(final.result, await plain.json());
  });

  it('sem Accept de fluxo, a resposta continua sendo o JSON de sempre', async () => {
    const { deps } = makeDeps(clock(), { runners: { domain: announcing(['a']) } });
    const url = await serve(deps);
    const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: '*/*' }, body });
    assert.match(response.headers.get('content-type') ?? '', /application\/json/);
    assert.equal(((await response.json()) as { tool: string }).tool, 'domain');
  });

  it('erro de validação mesmo pedindo fluxo: JSON com o mesmo status HTTP', async () => {
    const { deps } = makeDeps(clock());
    const url = await serve(deps);
    const response = await fetch(url, { method: 'POST', headers: NDJSON, body: JSON.stringify({ target: '127.0.0.1' }) });
    assert.equal(response.status, 400);
    assert.match(response.headers.get('content-type') ?? '', /application\/json/);
    assert.equal(((await response.json()) as { error: { code: string } }).error.code, 'invalid_target');
  });

  it('erro depois de começar vira evento "error" com status e mensagem do catálogo', async () => {
    const runner: ToolRunner = async (context) => {
      context.onCheck?.(check('exists', 'fail'));
      throw new ToolError('domain_not_found');
    };
    const { deps } = makeDeps(clock(), { runners: { domain: runner } });
    const url = await serve(deps);
    const response = await fetch(url, { method: 'POST', headers: NDJSON, body });
    assert.equal(response.status, 200);
    const events = await readEvents(response);
    const last = events[events.length - 1];
    assert.ok(last.type === 'error');
    assert.equal(last.status, 404);
    assert.equal(last.error.code, 'domain_not_found');
    assert.equal(last.error.message, 'Não encontramos esse domínio no DNS. Confira se está escrito certo.');
    assert.equal(JSON.stringify(events).includes('stack'), false);
  });

  it('erro inesperado do runner: evento error internal_error sem detalhes internos', async () => {
    const runner: ToolRunner = async () => {
      throw new Error('detalhe interno /etc/segredo');
    };
    const { deps } = makeDeps(clock(), { runners: { domain: runner } });
    const url = await serve(deps);
    const originalError = console.error;
    console.error = () => undefined;
    try {
      const events = await readEvents(await fetch(url, { method: 'POST', headers: NDJSON, body }));
      const last = events[events.length - 1];
      assert.ok(last.type === 'error');
      assert.equal(last.error.code, 'internal_error');
      assert.equal(JSON.stringify(events).includes('segredo'), false);
    } finally {
      console.error = originalError;
    }
  });

  it('prazo total: evento error 504 e conexão encerrada', async () => {
    const runner: ToolRunner = async (context) => {
      context.onCheck?.(check('a'));
      await new Promise((resolve) => context.signal.addEventListener('abort', resolve, { once: true }));
      throw new ToolError('target_timeout');
    };
    const { deps } = makeDeps(clock(), { runners: { domain: runner }, totalTimeoutMs: 60 });
    const url = await serve(deps);
    const events = await readEvents(await fetch(url, { method: 'POST', headers: NDJSON, body }));
    const last = events[events.length - 1];
    assert.ok(last.type === 'error');
    assert.equal(last.status, 504);
    assert.equal(last.error.code, 'target_timeout');
  });

  it('o navegador fecha a conexão no meio: o runner é abortado', async () => {
    let aborted: () => void = () => undefined;
    const runnerAborted = new Promise<void>((resolve) => {
      aborted = resolve;
    });
    const runner: ToolRunner = async (context) => {
      context.onCheck?.(check('a'));
      await new Promise((resolve) => context.signal.addEventListener('abort', resolve, { once: true }));
      aborted();
      throw new ToolError('target_timeout');
    };
    const { deps } = makeDeps(clock(), { runners: { domain: runner }, totalTimeoutMs: 5000 });
    const url = await serve(deps);
    const controller = new AbortController();
    const response = await fetch(url, { method: 'POST', headers: NDJSON, body, signal: controller.signal });
    const reader = response.body!.getReader();
    await reader.read(); // start
    controller.abort();
    await assert.doesNotReject(Promise.race([runnerAborted, new Promise((_, reject) => setTimeout(() => reject(new Error('runner não foi abortado')), 2000))]));
  });
});
