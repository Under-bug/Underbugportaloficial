import { TURNSTILE_SCRIPT_URL } from './toolsClient';

export interface TurnstileApi {
  render(container: HTMLElement, options: Record<string, unknown>): string;
  execute(widgetId: string): void;
  reset(widgetId: string): void;
  remove(widgetId: string): void;
}

/** Parte mínima do DOM usada pelo carregador (permite testar sem navegador). */
export interface ScriptEnv {
  getTurnstile(): TurnstileApi | undefined;
  appendScript(src: string, onLoad: () => void, onError: () => void): { remove(): void };
}

export interface TurnstileLoader {
  load(): Promise<TurnstileApi>;
}

/**
 * Carrega o script do Turnstile uma vez. Qualquer falha (erro de rede ou onload sem `window.turnstile`)
 * remove o script e zera a promise guardada, para a próxima chamada tentar de novo.
 */
export function createTurnstileLoader(env: ScriptEnv): TurnstileLoader {
  let pending: Promise<TurnstileApi> | null = null;
  return {
    load() {
      const ready = env.getTurnstile();
      if (ready) return Promise.resolve(ready);
      if (!pending) {
        pending = new Promise<TurnstileApi>((resolve, reject) => {
          let element: { remove(): void } | null = null;
          const fail = (reason: string) => {
            pending = null;
            element?.remove();
            reject(new Error(reason));
          };
          element = env.appendScript(
            TURNSTILE_SCRIPT_URL,
            () => {
              const api = env.getTurnstile();
              if (api) resolve(api);
              else fail('turnstile_unavailable');
            },
            () => fail('turnstile_script_failed'),
          );
        });
      }
      return pending;
    },
  };
}

export const browserTurnstileLoader = createTurnstileLoader({
  getTurnstile: () => (typeof window === 'undefined' ? undefined : (window as unknown as { turnstile?: TurnstileApi }).turnstile),
  appendScript(src, onLoad, onError) {
    const script = document.createElement('script');
    script.src = src;
    script.async = true;
    script.defer = true;
    script.onload = onLoad;
    script.onerror = onError;
    document.head.appendChild(script);
    return script;
  },
});
