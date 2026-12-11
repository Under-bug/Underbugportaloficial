import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import { browserTurnstileLoader, TurnstileApi } from '../lib/turnstileLoader';

export interface TurnstileHandle {
  /** Pede um token novo (cada token vale para um único teste). Rejeita se a verificação falhar. */
  getToken(): Promise<string>;
}

interface TurnstileWidgetProps {
  siteKey: string;
}

const loadTurnstile = (): Promise<TurnstileApi> => browserTurnstileLoader.load();

/**
 * Cloudflare Turnstile em modo "execute" e aparência "interaction-only": o desafio roda a cada teste
 * e só aparece para o visitante se o Cloudflare pedir uma interação. Só é montado quando há site key pública.
 */
const TurnstileWidget = forwardRef<TurnstileHandle, TurnstileWidgetProps>(function TurnstileWidget({ siteKey }, ref) {
  const containerRef = useRef<HTMLDivElement>(null);
  const widgetIdRef = useRef<string | null>(null);
  const pendingRef = useRef<{ resolve: (token: string) => void; reject: (error: Error) => void } | null>(null);

  useEffect(() => {
    let cancelled = false;
    loadTurnstile()
      .then((api) => {
        if (cancelled || !containerRef.current) return;
        widgetIdRef.current = api.render(containerRef.current, {
          sitekey: siteKey,
          execution: 'execute',
          appearance: 'interaction-only',
          language: 'pt-br',
          callback: (token: string) => {
            pendingRef.current?.resolve(token);
            pendingRef.current = null;
          },
          'error-callback': () => {
            pendingRef.current?.reject(new Error('turnstile_error'));
            pendingRef.current = null;
          },
          'timeout-callback': () => {
            pendingRef.current?.reject(new Error('turnstile_timeout'));
            pendingRef.current = null;
          },
        });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      pendingRef.current?.reject(new Error('turnstile_unmounted'));
      pendingRef.current = null;
      const widgetId = widgetIdRef.current;
      if (widgetId) void loadTurnstile().then((api) => api.remove(widgetId)).catch(() => undefined);
      widgetIdRef.current = null;
    };
  }, [siteKey]);

  useImperativeHandle(ref, () => ({
    async getToken() {
      const api = await loadTurnstile();
      // O widget pode ainda estar sendo criado logo após a montagem.
      for (let i = 0; i < 50 && !widgetIdRef.current; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      const widgetId = widgetIdRef.current;
      if (!widgetId) throw new Error('turnstile_not_ready');
      return new Promise<string>((resolve, reject) => {
        pendingRef.current?.reject(new Error('turnstile_superseded'));
        pendingRef.current = { resolve, reject };
        api.reset(widgetId);
        api.execute(widgetId);
      });
    },
  }));

  return <div ref={containerRef} className="flex justify-center empty:hidden" data-testid="turnstile-container" />;
});

export default TurnstileWidget;
