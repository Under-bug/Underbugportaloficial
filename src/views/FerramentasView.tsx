import { FormEvent, ReactNode, RefObject, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import NavLink from '../components/NavLink';
import ReportRequestForm from '../components/ReportRequestForm';
import ReportRevokePanel from '../components/ReportRevokePanel';
import TurnstileWidget, { TurnstileHandle } from '../components/TurnstileWidget';
import { REPORT_NOTICE } from '../config/report-notice';
import { isReportUiEnabled, parsePrefill, parseRevokeToken } from '../lib/reportClient';
import {
  STATUS_INFO,
  TOOL_META,
  TOOL_ORDER,
  ProgressEvent,
  ToolCheck,
  ToolClientError,
  ToolId,
  ToolResult,
  formatCheckedAt,
  formatCountdown,
  gradeClass,
  isRateLimited,
  isRetryable,
  normalizeSiteKey,
  runTool,
  startClock,
  safeInternalHref,
} from '../lib/toolsClient';

interface FerramentasViewProps {
  navigateTo: (path: string) => void;
}

type Phase =
  | { kind: 'idle' }
  /** `started`: o servidor confirmou o início. `live`: verificações já concluídas, na ordem em que chegaram. */
  | { kind: 'loading'; startedAt: number; started: boolean; live: ToolCheck[] }
  | { kind: 'done'; result: ToolResult }
  | { kind: 'error'; error: ToolClientError; retryAt?: number };

const CAPTCHA_ERROR: ToolClientError = {
  code: 'captcha_failed',
  status: 403,
  message: 'Não conseguimos confirmar que você não é um robô. Tente de novo.',
};

/** Site key pública do Turnstile (variável VITE_TURNSTILE_SITE_KEY). Sem ela, o widget não é carregado. */
const TURNSTILE_SITE_KEY = normalizeSiteKey(import.meta.env.VITE_TURNSTILE_SITE_KEY);

/** Relatório por e-mail: só aparece com a flag de build "true" E com aviso aprovado em src/config/report-notice.ts. */
const ENABLED_NOTICE = isReportUiEnabled(import.meta.env.VITE_REPORT_EMAIL_ENABLED, REPORT_NOTICE) ? REPORT_NOTICE : null;

const focusRing =
  'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-green';

function useNow(active: boolean, until?: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return undefined;
    setNow(Date.now());
    return startClock(setNow, until, {
      now: () => Date.now(),
      setInterval: (fn, ms) => window.setInterval(fn, ms),
      clearInterval: (id) => window.clearInterval(id),
    });
  }, [active, until]);
  return now;
}

export default function FerramentasView({ navigateTo }: FerramentasViewProps) {
  // Link "refazer" do e-mail: só pré-preenche (não executa o teste).
  const [revokeToken] = useState(() => {
    if (typeof window === 'undefined' || !ENABLED_NOTICE) return null;
    const found = parseRevokeToken(window.location.hash);
    // Tira o token da barra de endereço/histórico assim que lido (fica só na memória desta página).
    if (found) window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.search}`);
    return found;
  });
  const [prefill] = useState(() => (typeof window === 'undefined' ? null : parsePrefill(window.location.search)));
  const [activeTool, setActiveTool] = useState<ToolId>(prefill?.tool ?? 'domain');
  const [targets, setTargets] = useState<Record<ToolId, string>>({
    domain: prefill?.tool === 'domain' ? prefill.target : '',
    headers: prefill?.tool === 'headers' ? prefill.target : '',
    cert: prefill?.tool === 'cert' ? prefill.target : '',
  });
  const [phases, setPhases] = useState<Record<ToolId, Phase>>({
    domain: { kind: 'idle' },
    headers: { kind: 'idle' },
    cert: { kind: 'idle' },
  });

  const abortRef = useRef<Partial<Record<ToolId, AbortController>>>({});
  const turnstileRef = useRef<TurnstileHandle>(null);
  const resultHeadingRef = useRef<HTMLHeadingElement>(null);
  const errorRef = useRef<HTMLDivElement>(null);

  const meta = TOOL_META[activeTool];
  const phase = phases[activeTool];
  const retryAt = phase.kind === 'error' ? phase.retryAt : undefined;
  const now = useNow(phase.kind === 'loading' || (retryAt !== undefined && Date.now() < retryAt), retryAt);

  useEffect(() => {
    const previousTitle = document.title;
    document.title = 'Ferramentas grátis de segurança | UnderBug';
    const controllers = abortRef.current;
    return () => {
      document.title = previousTitle;
      (Object.values(controllers) as AbortController[]).forEach((controller) => controller.abort());
    };
  }, []);

  // Leva o foco para o resultado ou para o erro quando eles chegam (leitor de tela e teclado).
  useEffect(() => {
    if (phase.kind === 'done') resultHeadingRef.current?.focus();
    if (phase.kind === 'error') errorRef.current?.focus();
  }, [phase.kind, activeTool]);

  const setPhase = useCallback((tool: ToolId, next: Phase) => {
    setPhases((current) => ({ ...current, [tool]: next }));
  }, []);

  const retryRemaining =
    phase.kind === 'error' && phase.retryAt !== undefined ? Math.max(0, Math.ceil((phase.retryAt - now) / 1000)) : 0;
  const blockedByLimit = phase.kind === 'error' && isRateLimited(phase.error) && retryRemaining > 0;
  const loading = phase.kind === 'loading';

  const submit = useCallback(
    async (event?: FormEvent) => {
      event?.preventDefault();
      const tool = activeTool;
      const target = targets[tool];
      if (phases[tool].kind === 'loading') return;

      if (target.trim().length === 0) {
        setPhase(tool, {
          kind: 'error',
          error: { code: 'empty_target', status: 0, message: 'Digite o endereço do site que você quer testar.' },
        });
        return;
      }

      abortRef.current[tool]?.abort();
      const controller = new AbortController();
      abortRef.current[tool] = controller;
      const startedAt = Date.now();
      setPhase(tool, { kind: 'loading', startedAt, started: false, live: [] });

      let turnstileToken: string | undefined;
      if (TURNSTILE_SITE_KEY && turnstileRef.current) {
        try {
          turnstileToken = await turnstileRef.current.getToken();
        } catch {
          if (!controller.signal.aborted) setPhase(tool, { kind: 'error', error: CAPTCHA_ERROR });
          return;
        }
        if (controller.signal.aborted) return;
      }

      // Só entram na tela os eventos que o servidor enviou, na ordem em que chegaram.
      const onProgress = (event: ProgressEvent) => {
        if (controller.signal.aborted) return;
        setPhases((current) => {
          const now = current[tool];
          if (now.kind !== 'loading' || now.startedAt !== startedAt) return current;
          const next =
            event.type === 'start' ? { ...now, started: true } : { ...now, live: [...now.live, event.check] };
          return { ...current, [tool]: next };
        });
      };
      const outcome = await runTool({ tool, target, turnstileToken, signal: controller.signal, onProgress });
      if (controller.signal.aborted) return;

      if ('result' in outcome) {
        setPhase(tool, { kind: 'done', result: outcome.result });
        return;
      }
      const retryAfter = outcome.error.retryAfterSeconds;
      setPhase(tool, {
        kind: 'error',
        error: outcome.error,
        ...(retryAfter ? { retryAt: Date.now() + retryAfter * 1000 } : {}),
      });
    },
    [activeTool, phases, setPhase, targets],
  );

  const elapsed = phase.kind === 'loading' ? Math.max(0, Math.floor((now - phase.startedAt) / 1000)) : 0;

  return (
    <div className="space-y-12 pb-20 pt-28" id="ferramentas-gratis">
      <section className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 space-y-4" aria-labelledby="ferramentas-titulo">
        <h1 id="ferramentas-titulo" className="font-display font-extrabold text-4xl sm:text-5xl text-white tracking-tight">
          Ferramentas grátis de segurança
        </h1>
        <p className="text-lg text-[#9CA3AF] max-w-2xl leading-relaxed">
          Teste de verdade o domínio, o certificado e os cabeçalhos do seu site. O resultado mostra o valor encontrado em
          cada verificação, o que ele significa e como corrigir. Teste apenas sites seus ou que você tem autorização para verificar.
        </p>
      </section>

      {revokeToken && <ReportRevokePanel token={revokeToken} turnstileRef={turnstileRef} hasTurnstile={!!TURNSTILE_SITE_KEY} />}

      <section className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 space-y-6" aria-label="Teste agora">
        <div role="group" aria-label="Escolha a ferramenta" className="grid grid-cols-1 sm:grid-cols-3 gap-2">
          {TOOL_ORDER.map((id) => {
            const selected = id === activeTool;
            return (
              <button
                key={id}
                type="button"
                aria-pressed={selected}
                onClick={() => setActiveTool(id)}
                className={`px-4 py-3 rounded-xl border text-sm font-semibold text-left transition-colors ${focusRing} ${
                  selected
                    ? 'bg-brand-card border-brand-green text-brand-green'
                    : 'border-brand-border text-[#9CA3AF] hover:text-white hover:border-brand-green/50'
                }`}
              >
                {TOOL_META[id].nome}
              </button>
            );
          })}
        </div>

        <form onSubmit={submit} noValidate className="bg-brand-card border border-brand-border rounded-2xl p-5 sm:p-6 space-y-4">
          <p className="text-sm text-[#9CA3AF] leading-relaxed">{meta.pergunta}</p>
          <div className="space-y-1.5">
            <label htmlFor="ferramenta-alvo" className="text-sm font-medium text-white">
              {meta.campo}
            </label>
            <input
              id="ferramenta-alvo"
              name="target"
              type="text"
              inputMode="url"
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              maxLength={2048}
              value={targets[activeTool]}
              onChange={(event) => setTargets((current) => ({ ...current, [activeTool]: event.target.value }))}
              placeholder={`Ex.: ${meta.placeholder}`}
              aria-describedby="ferramenta-alvo-dica"
              aria-invalid={phase.kind === 'error' && ['empty_target', 'invalid_target'].includes(phase.error.code) ? true : undefined}
              className={`w-full bg-brand-bg border border-brand-border rounded-xl px-4 py-3 text-base text-white font-mono placeholder:text-gray-500 ${focusRing}`}
            />
            <p id="ferramenta-alvo-dica" className="text-xs text-[#9CA3AF]">
              Pode digitar com ou sem https:// e com ou sem caminho.
            </p>
          </div>

          {TURNSTILE_SITE_KEY && <TurnstileWidget ref={turnstileRef} siteKey={TURNSTILE_SITE_KEY} />}

          <button
            type="submit"
            disabled={loading || blockedByLimit}
            className={`w-full sm:w-auto px-6 py-3 rounded-lg bg-brand-green text-brand-bg font-semibold disabled:opacity-50 disabled:cursor-not-allowed ${focusRing}`}
          >
            {loading ? 'Testando…' : blockedByLimit ? `Aguarde ${formatCountdown(retryRemaining)}` : 'Testar grátis'}
          </button>
        </form>

        <div aria-live="polite" aria-atomic="true">
          {loading && (
            <div className="bg-brand-card border border-brand-border rounded-2xl p-5 text-sm text-[#9CA3AF]" role="status">
              <p className="text-white font-semibold">Verificando {targets[activeTool].trim()}…</p>
              <p>
                {phase.started
                  ? 'O servidor iniciou a verificação. As etapas aparecem abaixo conforme terminam.'
                  : 'Aguardando o servidor iniciar a verificação.'}{' '}
                Pode levar até 12 segundos. Tempo decorrido: {elapsed} s.
              </p>
              {phase.live.length > 0 && (
                <ol className="mt-3 space-y-2" aria-label="Verificações concluídas até agora">
                  {phase.live.map((item) => {
                    const info = STATUS_INFO[item.status];
                    return (
                      <li key={item.id} className="flex flex-wrap items-center gap-2 border border-brand-border rounded-lg px-3 py-2">
                        <span className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border text-xs font-semibold ${info.className}`}>
                          <span aria-hidden="true">{info.symbol}</span>
                          {info.label}
                        </span>
                        <span className="text-[#E5E7EB]">{item.label}</span>
                        {item.evidence && <code className="font-mono text-xs text-[#9CA3AF] break-all">{item.evidence}</code>}
                      </li>
                    );
                  })}
                </ol>
              )}
              <p className="mt-3 text-xs">A nota e o conceito só aparecem quando todas as verificações terminam.</p>
            </div>
          )}
        </div>

        {phase.kind === 'error' && (
          <ErrorPanel panelRef={errorRef} error={phase.error} retryRemaining={retryRemaining} onRetry={() => void submit()} />
        )}

        {phase.kind === 'done' && (
          <ResultPanel
            result={phase.result}
            headingRef={resultHeadingRef}
            navigateTo={navigateTo}
            onRetry={() => void submit()}
            disabled={loading}
            report={
              ENABLED_NOTICE ? (
                <div key={`${phase.result.tool}|${phase.result.target}|${phase.result.checkedAt}`}>
                  <ReportRequestForm
                    tool={phase.result.tool}
                    target={phase.result.target}
                    notice={ENABLED_NOTICE}
                    turnstileRef={turnstileRef}
                    hasTurnstile={!!TURNSTILE_SITE_KEY}
                    navigateTo={navigateTo}
                  />
                </div>
              ) : null
            }
          />
        )}
      </section>

      <section className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 space-y-4" aria-labelledby="regra-nota">
        <h2 id="regra-nota" className="font-display font-bold text-2xl text-white">
          Como calculamos a nota
        </h2>
        <ul className="list-disc pl-5 space-y-2 text-[#9CA3AF] leading-relaxed">
          <li>Cada verificação tem um peso. A nota vai de 0 a 100 e o conceito vai de A (90 ou mais) a F (abaixo de 40).</li>
          <li>Verificação ok vale o peso inteiro, parcial vale metade, fraca vale 20% e falha não vale nada.</li>
          <li>
            O que não conseguimos verificar aparece como “não verificado” e sai do cálculo: a nota considera só o que foi
            verificado de verdade. Se nada foi verificado, não há nota.
          </li>
          <li>Itens informativos aparecem no relatório, mas não entram na nota.</li>
        </ul>
      </section>

      <section className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 space-y-4" aria-labelledby="faq-ferramentas">
        <h2 id="faq-ferramentas" className="font-display font-bold text-2xl text-white">
          Perguntas frequentes
        </h2>
        <dl className="space-y-4 text-[#9CA3AF] leading-relaxed">
          <div>
            <dt className="text-white font-semibold">O que o teste faz no meu site?</dt>
            <dd>
              Só o que um navegador ou um servidor de e-mail já fazem ao visitar o domínio: consultas DNS, uma conexão HTTPS
              e a leitura dos cabeçalhos. O conteúdo das páginas não é lido nem mostrado.
            </dd>
          </div>
          <div>
            <dt className="text-white font-semibold">Por que o mesmo resultado aparece de novo?</dt>
            <dd>
              O resultado de cada domínio e ferramenta fica guardado por 10 minutos. Dentro desse prazo você vê o horário da
              verificação original; depois dele, o teste roda de novo.
            </dd>
          </div>
          <div>
            <dt className="text-white font-semibold">Existe limite de testes?</dt>
            <dd>Sim. Há um limite de testes por visitante e por domínio. Ao atingi-lo, mostramos quanto tempo falta para testar de novo.</dd>
          </div>
        </dl>
        <p>
          <NavLink
            href="/contato"
            onNavigate={navigateTo}
            className={`inline-block text-brand-green underline underline-offset-4 ${focusRing}`}
          >
            Falar com a equipe técnica
          </NavLink>
        </p>
      </section>
    </div>
  );
}

interface ErrorPanelProps {
  panelRef: RefObject<HTMLDivElement | null>;
  error: ToolClientError;
  retryRemaining: number;
  onRetry: () => void;
}

function ErrorPanel({ panelRef, error, retryRemaining, onRetry }: ErrorPanelProps) {
  const limited = isRateLimited(error);
  const title = limited ? 'Limite de testes atingido' : 'Não foi possível concluir o teste';
  return (
    <div
      ref={panelRef}
      tabIndex={-1}
      role="alert"
      className="border border-brand-alert/50 bg-brand-alert/10 rounded-2xl p-5 space-y-3 outline-none focus-visible:outline-2 focus-visible:outline-brand-alert"
    >
      <h2 className="font-display font-bold text-xl text-white">{title}</h2>
      <p className="text-[#E5E7EB]">{error.message}</p>
      {limited && retryRemaining > 0 && (
        <p className="text-sm text-[#9CA3AF]">
          Você poderá testar de novo em <strong className="text-white">{formatCountdown(retryRemaining)}</strong>.
        </p>
      )}
      {limited && error.retryAfterSeconds !== undefined && retryRemaining === 0 && (
        <p className="text-sm text-[#9CA3AF]">O prazo terminou. Você já pode testar de novo.</p>
      )}
      {(isRetryable(error) || (limited && retryRemaining === 0)) && (
        <button
          type="button"
          onClick={onRetry}
          className={`px-5 py-2.5 rounded-lg border border-brand-border text-white font-semibold hover:border-brand-green transition-colors ${focusRing}`}
        >
          Tentar novamente
        </button>
      )}
    </div>
  );
}

interface ResultPanelProps {
  result: ToolResult;
  headingRef: RefObject<HTMLHeadingElement | null>;
  navigateTo: (path: string) => void;
  onRetry: () => void;
  disabled: boolean;
  /** Pedido de relatório por e-mail (null = recurso desligado). Só é montado com o resultado concluído. */
  report: ReactNode;
}

function ResultPanel({ result, headingRef, navigateTo, onRetry, disabled, report }: ResultPanelProps) {
  // Mesma ordem em que a API devolveu os checks (a ordem das etapas do servidor).
  const checks = result.checks;
  const labelById = useMemo(() => new Map(result.checks.map((check) => [check.id, check.label])), [result.checks]);
  const time = formatCheckedAt(result.checkedAt);
  const ctaHref = result.cta ? safeInternalHref(result.cta.href) : null;

  return (
    <article className="bg-brand-card border border-brand-border rounded-2xl p-5 sm:p-6 space-y-6" aria-labelledby="resultado-titulo">
      <header className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div className="space-y-1 min-w-0">
          <h2
            id="resultado-titulo"
            ref={headingRef}
            tabIndex={-1}
            className="font-display font-bold text-xl text-white break-all outline-none focus-visible:outline-2 focus-visible:outline-brand-green"
          >
            Resultado para {result.target}
          </h2>
          <p className="text-sm text-[#9CA3AF]">
            Verificado às {time}
            {result.cached ? ' (resultado guardado há menos de 10 minutos)' : ''}.
          </p>
        </div>
        {result.score !== null && result.grade !== null ? (
          <div className="flex items-center gap-3 shrink-0">
            <span
              className={`flex items-center justify-center w-14 h-14 rounded-xl border-2 text-3xl font-display font-extrabold ${gradeClass(result.grade)}`}
              aria-label={`Conceito ${result.grade}`}
            >
              {result.grade}
            </span>
            <p className="text-white">
              <span className="text-3xl font-display font-extrabold">{result.score}</span>
              <span className="text-[#9CA3AF]"> / 100</span>
            </p>
          </div>
        ) : (
          <p className="text-sm text-[#E5E7EB] border border-brand-border rounded-lg px-3 py-2">
            Sem nota: nenhuma verificação pôde ser concluída.
          </p>
        )}
      </header>

      <ul className="space-y-3" aria-label="Verificações">
        {checks.map((check) => {
          const info = STATUS_INFO[check.status];
          return (
            <li key={check.id} className="border border-brand-border rounded-xl p-4 space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border text-xs font-semibold ${info.className}`}>
                  <span aria-hidden="true">{info.symbol}</span>
                  {info.label}
                </span>
                <h3 className="font-semibold text-white">{check.label}</h3>
              </div>
              {check.evidence && (
                <p className="text-sm text-[#9CA3AF]">
                  Encontrado: <code className="font-mono text-[#E5E7EB] break-all">{check.evidence}</code>
                </p>
              )}
              <p className="text-sm text-[#D1D5DB] leading-relaxed">{check.explanation}</p>
              {check.fix && (
                <p className="text-sm text-[#D1D5DB] leading-relaxed">
                  <strong className="text-brand-green">Como corrigir:</strong> {check.fix}
                </p>
              )}
            </li>
          );
        })}
      </ul>

      {result.notVerified.length > 0 && (
        <p className="text-sm text-[#9CA3AF]">
          Não verificado (fora da nota): {result.notVerified.map((id) => labelById.get(id) ?? id).join(', ')}.
        </p>
      )}

      <div className="flex flex-col sm:flex-row gap-3">
        {result.cta && ctaHref && (
          <NavLink
            href={ctaHref}
            onNavigate={navigateTo}
            className={`px-6 py-3 rounded-lg bg-brand-green text-brand-bg font-semibold text-center ${focusRing}`}
          >
            {result.cta.label}
          </NavLink>
        )}
        <button
          type="button"
          onClick={onRetry}
          disabled={disabled}
          className={`px-6 py-3 rounded-lg border border-brand-border text-white font-semibold hover:border-brand-green transition-colors disabled:opacity-50 ${focusRing}`}
        >
          Testar de novo
        </button>
      </div>

      {report}
    </article>
  );
}
