import { FormEvent, RefObject, useEffect, useRef, useState } from 'react';
import { revokeReport } from '../lib/reportClient';
import type { ToolClientError } from '../lib/toolsClient';
import { formatCountdown, isRateLimited } from '../lib/toolsClient';
import type { TurnstileHandle } from './TurnstileWidget';

interface ReportRevokePanelProps {
  /** Token do link "revogar" recebido no relatório (#revogar=...). Sem ele esta tela nem aparece. */
  token: string;
  turnstileRef: RefObject<TurnstileHandle | null>;
  hasTurnstile: boolean;
}

const focusRing =
  'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-green';
const inputClass = `w-full bg-brand-bg border border-brand-border rounded-xl px-4 py-3 text-base text-white placeholder:text-gray-500 ${focusRing}`;

/**
 * Revogação da autorização do relatório por e-mail. Só existe a partir do link assinado enviado no próprio relatório:
 * a pessoa confirma o e-mail e o servidor valida que o link foi emitido para ele (e que não expirou nem foi usado).
 * Nada é enviado sem o clique no botão.
 */
export default function ReportRevokePanel({ token, turnstileRef, hasTurnstile }: ReportRevokePanelProps) {
  const [email, setEmail] = useState('');
  const [state, setState] = useState<'form' | 'sending' | 'done'>('form');
  const [error, setError] = useState<ToolClientError | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [retryAt, setRetryAt] = useState<number | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => () => abortRef.current?.abort(), []);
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

  function fail(next: ToolClientError) {
    setState('form');
    setError(next);
    if (isRateLimited(next) && next.retryAfterSeconds) {
      setNow(Date.now());
      setRetryAt(Date.now() + next.retryAfterSeconds * 1000);
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (state === 'sending') return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setState('sending');
    setError(null);
    let turnstileToken: string | undefined;
    if (hasTurnstile) {
      try {
        turnstileToken = await (turnstileRef.current?.getToken() ?? Promise.reject(new Error('sem widget')));
      } catch {
        fail({ code: 'captcha_failed', status: 403, message: 'Não conseguimos confirmar que você não é um robô. Tente de novo.' });
        return;
      }
    }
    if (controller.signal.aborted) return;
    const outcome = await revokeReport({ email, token, turnstileToken, signal: controller.signal });
    if (controller.signal.aborted) return;
    if ('error' in outcome) fail(outcome.error);
    else setState('done');
  }

  if (state === 'done') {
    return (
      <section className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8" aria-label="Revogação da autorização">
        <div role="status" className="border border-brand-border rounded-xl p-5 space-y-2">
          <h2 className="font-display font-bold text-lg text-white">Revogação registrada</h2>
          <p className="text-[#D1D5DB]">Registramos a revogação da autorização para o e-mail informado.</p>
        </div>
      </section>
    );
  }

  const sending = state === 'sending';
  const blocked = remaining > 0;
  return (
    <section className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8" aria-label="Revogação da autorização">
      <form onSubmit={submit} noValidate className="border border-brand-border rounded-xl p-5 space-y-4">
        <h2 className="font-display font-bold text-lg text-white">Revogar autorização do relatório por e-mail</h2>
        <p className="text-sm text-[#D1D5DB]">Confirme o e-mail que recebeu o relatório para registrar a revogação.</p>
        {error && (
          <div role="alert" className="border border-brand-alert/50 bg-brand-alert/10 rounded-xl p-4 text-[#E5E7EB]">
            <p>{error.message}</p>
            {isRateLimited(error) && remaining > 0 && (
              <p className="text-sm text-[#9CA3AF] mt-1">
                Você poderá tentar de novo em <strong className="text-white">{formatCountdown(remaining)}</strong>.
              </p>
            )}
          </div>
        )}
        <div className="space-y-1.5">
          <label htmlFor="report-revoke-email" className="text-sm font-medium text-white">
            E-mail
          </label>
          <input
            id="report-revoke-email"
            type="email"
            inputMode="email"
            autoComplete="email"
            maxLength={254}
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            className={inputClass}
          />
        </div>
        <button
          type="submit"
          disabled={sending || blocked}
          className={`px-6 py-3 rounded-lg bg-brand-green text-brand-bg font-semibold disabled:opacity-50 disabled:cursor-not-allowed ${focusRing}`}
        >
          {sending ? 'Registrando…' : blocked ? `Aguarde ${formatCountdown(remaining)}` : 'Revogar autorização'}
        </button>
      </form>
    </section>
  );
}
