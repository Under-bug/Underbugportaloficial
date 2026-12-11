import { useEffect } from 'react';
import HubSpotContactForm from '../components/HubSpotContactForm';

/**
 * Página de contato da V2: só o formulário HubSpot já existente, sem dados de contato,
 * prazo de resposta nem pontuação que não estejam confirmados.
 */
export default function ContatoView() {
  useEffect(() => {
    const previousTitle = document.title;
    document.title = 'Contato | UnderBug';
    return () => {
      document.title = previousTitle;
    };
  }, []);

  return (
    <div className="space-y-12 pb-20 pt-28" id="contato-deep-view">
      <section className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 space-y-4" aria-labelledby="contato-titulo">
        <h1 id="contato-titulo" className="font-display font-extrabold text-4xl sm:text-5xl text-white tracking-tight">
          Falar com especialista
        </h1>
        <p className="text-lg text-[#9CA3AF] max-w-2xl leading-relaxed">
          Diga qual é o gargalo da sua operação e fale com a equipe técnica pelo formulário de contato.
        </p>
      </section>

      <section className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8" aria-label="Formulário de contato">
        <HubSpotContactForm />
      </section>
    </div>
  );
}
