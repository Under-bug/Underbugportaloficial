import { FormEvent, RefObject, useEffect, useRef, useState } from 'react';
import type { ReportNotice } from '../config/report-notice';
import { requestReport, revokeReport } from '../lib/reportClient';
import type { ToolClientError, ToolId } from '../lib/toolsClient';
import { formatCountdown, isRateLimited } from '../lib/toolsClient';
import NavLink from './NavLink';
import type { TurnstileHandle } from './TurnstileWidget';

interface ReportRequestFormProps {
  tool: ToolId;
  /** Domínio do resultado exibido (o servidor busca o relatório no resultado guardado por ele, nunca no que o navegador envia). */
  target: string;
  notice: ReportNotice;
  turnstileRef: RefObject<TurnstileHandle | null>;
  hasTurnstile: boolean;
  navigateTo: (path: string) => void;
}

type Step =
  | { kind: 'closed' }
  | { kind: 'form' }
  | { kind: 'sending' }
  | { kind: 'sent'; email: string }
  | { kind: 'error'; error: ToolClientError }
  | { kind: 'revoked' };

const focusRing =
  'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-green';
const inputClass = `w-full bg-brand-bg border border-brand-border rounded-xl px-4 py-3 text-base text-white placeholder:text-gray-500 ${focusRing}`;

/**
 * Pedido de relatório por e-mail. Nunca envia sozinho: só depois do clique em abrir, do preenchimento e do
 * clique em enviar com o checkbox (opcional, sempre desmarcado) marcado. Todo o texto do aviso vem de `notice`.
 */
export default function ReportRequestForm({ tool, target, notice, turnstileRef, hasTurnstile, navigateTo }: ReportRequestFormProps) {
  const [step, setStep] = useState<Step>({ kind: 'closed' });
  const [mode, setMode] = useState<'send' | 'revoke'>('send');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [company, setCompany] = useState('');
  const [consent, setConsent] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [retryAt, setRetryAt] = useState<number | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => () => abortRef.current?.abort(), []);
  useEffect(() => {
    if (step.kind === 'form' || step.kind === 'sent' || step.kind === 'revoked') headingRef.current?.focus();
  }, [step.kind]);
  useEffect(() => {
    if (retryAt === null) return undefined;
    const timer = window.setInterval(() => {
      const current = Date.now();
      setNow(current);
      if (current >= retryAt) {
        setRetryAt(null);
        window.clearInterval(timer);
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [retryAt]);

  const remaining = retryAt === null ? 0 : Math.max(0, Math.ceil((retryAt - now) / 1000));

  async function token(): Promise<string | undefined | null> {
    if (!hasTurnstile) return undefined;
    try {
      return await (turnstileRef.current?.getToken() ?? Promise.reject(new Error('sem widget')));
    } catch {
      return null;
    }
  }

  function fail(error: ToolClientError) {
    setStep({ kind: 'error', error });
    if (isRateLimited(error) && error.retryAfterSeconds) {
      setNow(Date.now());
      setRetryAt(Date.now() + error.retryAfterSeconds * 1000);
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (step.kind === 'sending') return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setStep({ kind: 'sending' });
    const turnstileToken = await token();
    if (controller.signal.aborted) return;
    if (turnstileToken === null) {
      fail({ code: 'captcha_failed', status: 403, message: 'Não conseguimos confirmar que você não é um robô. Tente de novo.' });
      return;
    }
    const outcome = await requestReport({ tool, target, name, email, company, notice, consent, turnstileToken, signal: controller.signal });
    if (controller.signal.aborted) return;
    if ('error' in outcome) fail(outcome.error);
    else setStep({ kind: 'sent', email: email.trim().toLowerCase() });
  }

  async function submitRevoke(event: FormEvent) {
    event.preventDefault();
    if (step.kind === 'sending') return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setStep({ kind: 'sending' });
    const turnstileToken = await token();
    if (controller.signal.aborted) return;
    if (turnstileToken === null) {
      fail({ code: 'captcha_failed', status: 403, message: 'Não conseguimos confirmar que você não é um robô. Tente de novo.' });
      return;
    }
    const outcome = await revokeReport({ email, turnstileToken, signal: controller.signal });
    if (controller.signal.aborted) return;
    if ('error' in outcome) fail(outcome.error);
    else setStep({ kind: 'revoked' });
  }

  if (step.kind === 'closed') {
    return (
      <div className="border-t border-brand-border pt-5">
        <button
          type="button"
          onClick={() => setStep({ kind: 'form' })}
          className={`px-6 py-3 rounded-lg border border-brand-green text-brand-green font-semibold hover:bg-brand-green/10 transition-colors ${focusRing}`}
        >
          Receber o relatório completo por e-mail
        </button>
      </div>
    );
  }

  if (step.kind === 'sent') {
    return (
      <div className="border-t border-brand-border pt-5 space-y-2" role="status">
        <h3 ref={headingRef} tabIndex={-1} className="font-display font-bold text-lg text-white outline-none">
          Pedido registrado
        </h3>
        <p className="text-[#D1D5DB]">Solicitamos o envio do relatório para {step.email}.</p>
        <RevokeLink onClick={() => {
          setMode('revoke');
          setStep({ kind: 'form' });
        }} />
      </div>
    );
  }

  if (step.kind === 'revoked') {
    return (
      <div className="border-t border-brand-border pt-5 space-y-2" role="status">
        <h3 ref={headingRef} tabIndex={-1} className="font-display font-bold text-lg text-white outline-none">
          Revogação registrada
        </h3>
        <p className="text-[#D1D5DB]">Registramos a revogação da autorização para o e-mail informado.</p>
      </div>
    );
  }

  const revoking = mode === 'revoke';
  const sending = step.kind === 'sending';
  const blocked = remaining > 0;

  return (
    <div className="border-t border-brand-border pt-5 space-y-4">
      <h3 ref={headingRef} tabIndex={-1} className="font-display font-bold text-lg text-white outline-none">
        {revoking ? 'Revogar autorização' : 'Receber o relatório completo por e-mail'}
      </h3>

      {step.kind === 'error' && (
        <div role="alert" className="border border-brand-alert/50 bg-brand-alert/10 rounded-xl p-4 text-[#E5E7EB]">
          <p>{step.error.message}</p>
          {isRateLimited(step.error) && remaining > 0 && (
            <p className="text-sm text-[#9CA3AF] mt-1">
              Você poderá tentar de novo em <strong className="text-white">{formatCountdown(remaining)}</strong>.
            </p>
          )}
        </div>
      )}

      {revoking ? (
        <form onSubmit={submitRevoke} noValidate className="space-y-4">
          <div className="space-y-1.5">
            <label htmlFor="report-revoke-email" className="text-sm font-medium text-white">
              E-mail
            </label>
            <input
              id="report-revoke-email"
              type="email"
              inputMode="email"
              autoComplete="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              className={inputClass}
            />
          </div>
          <div className="flex flex-wrap gap-3">
            <button
              type="submit"
              disabled={sending || blocked}
              className={`px-6 py-3 rounded-lg bg-brand-green text-brand-bg font-semibold disabled:opacity-50 disabled:cursor-not-allowed ${focusRing}`}
            >
              {sending ? 'Registrando…' : blocked ? `Aguarde ${formatCountdown(remaining)}` : 'Revogar autorização'}
            </button>
            <button
              type="button"
              onClick={() => {
                setMode('send');
                setStep({ kind: 'form' });
              }}
              className={`px-6 py-3 rounded-lg border border-brand-border text-white font-semibold ${focusRing}`}
            >
              Voltar
            </button>
          </div>
        </form>
      ) : (
        <form onSubmit={submit} noValidate className="space-y-4">
          <div className="space-y-1.5">
            <label htmlFor="report-name" className="text-sm font-medium text-white">
              Nome
            </label>
            <input id="report-name" type="text" autoComplete="name" maxLength={100} value={name} onChange={(event) => setName(event.target.value)} className={inputClass} />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="report-email" className="text-sm font-medium text-white">
              E-mail
            </label>
            <input
              id="report-email"
              type="email"
              inputMode="email"
              autoComplete="email"
              maxLength={254}
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              className={inputClass}
            />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="report-company" className="text-sm font-medium text-white">
              Empresa <span className="text-[#9CA3AF] font-normal">(opcional)</span>
            </label>
            <input id="report-company" type="text" autoComplete="organization" maxLength={120} value={company} onChange={(event) => setCompany(event.target.value)} className={inputClass} />
          </div>

          <fieldset className="space-y-3 border border-brand-border rounded-xl p-4">
            <legend className="px-1 text-sm font-medium text-white">Autorização (opcional para usar o site)</legend>
            <p id="report-notice-summary" className="text-sm text-[#D1D5DB] leading-relaxed">
              {notice.summary}
            </p>
            <label className="flex items-start gap-3 text-sm text-[#E5E7EB] cursor-pointer">
              <input
                type="checkbox"
                checked={consent}
                onChange={(event) => setConsent(event.target.checked)}
                aria-describedby="report-notice-summary"
                className={`mt-1 h-5 w-5 shrink-0 accent-[#0fd996] ${focusRing}`}
              />
              <span>{notice.checkboxLabel}</span>
            </label>
            {notice.layers.map((layer) => (
              <details key={layer.title} className="text-sm text-[#D1D5DB]">
                <summary className={`cursor-pointer text-brand-green ${focusRing}`}>{layer.title}</summary>
                <p className="mt-2 leading-relaxed whitespace-pre-line">{layer.body}</p>
              </details>
            ))}
            <p className="text-sm">
              <NavLink href="/politica-de-privacidade" onNavigate={navigateTo} className={`text-brand-green underline underline-offset-4 ${focusRing}`}>
                Política de privacidade
              </NavLink>
            </p>
          </fieldset>

          <div className="flex flex-wrap gap-3">
            <button
              type="submit"
              disabled={sending || blocked || !consent}
              className={`px-6 py-3 rounded-lg bg-brand-green text-brand-bg font-semibold disabled:opacity-50 disabled:cursor-not-allowed ${focusRing}`}
            >
              {sending ? 'Enviando…' : blocked ? `Aguarde ${formatCountdown(remaining)}` : 'Enviar relatório por e-mail'}
            </button>
            <button
              type="button"
              onClick={() => {
                setMode('send');
                setStep({ kind: 'closed' });
              }}
              className={`px-6 py-3 rounded-lg border border-brand-border text-white font-semibold ${focusRing}`}
            >
              Cancelar
            </button>
          </div>
          {!consent && <p className="text-xs text-[#9CA3AF]">O botão de enviar só fica ativo depois de marcar a autorização acima.</p>}
          <RevokeLink onClick={() => {
          setMode('revoke');
          setStep({ kind: 'form' });
        }} />
        </form>
      )}
    </div>
  );
}

function RevokeLink({ onClick }: { onClick: () => void }) {
  return (
    <p>
      <button type="button" onClick={onClick} className={`text-sm text-[#9CA3AF] underline underline-offset-4 hover:text-white ${focusRing}`}>
        Revogar autorização já dada
      </button>
    </p>
  );
}
