import React, { useState } from 'react';
import Header from './components/Header';
import Footer from './components/Footer';
import HomeView from './views/HomeView';
import PlataformasView from './views/PlataformasView';
import PlataformaDetalheView from './views/PlataformaDetalheView';
import { findPlataforma } from './plataformas';
import ServicosView from './views/ServicosView';
import SobreView from './views/SobreView';
import ConteudoView from './views/ConteudoView';
import ContatoView from './views/ContatoView';
import PoliticaView from './views/PoliticaView';
import TermosView from './views/TermosView';
import ParceirosView from './views/ParceirosView';
import CarreiraView from './views/CarreiraView';
import FerramentasView from './views/FerramentasView';
import NaoEncontradoView from './views/NaoEncontradoView';
import ErroView from './views/ErroView';
import EmDesenvolvimentoView from './views/EmDesenvolvimentoView';
import { ServiceId } from './types';
import SolucoesView from './views/SolucoesView';
import PilarView from './views/PilarView';
import { findPilar } from './solucoes';
import ArtigoView from './views/ArtigoView';
import { findArtigo } from './blog';
import { useRouter, isProductionHost, SHELL_VIEWS, SHELL_PILARES } from './router';
import { motion, AnimatePresence } from 'motion/react';

export default function App() {
  const { route, navigate: setCurrentView, navigateTo } = useRouter();
  const currentView = route.view;
  const plataforma = findPlataforma(route.platformId);
  const selectedServiceId: ServiceId = route.serviceId ?? 'pentest';
  const [scrollProgress, setScrollProgress] = useState(0);

  React.useEffect(() => {
    const handleScroll = () => {
      const totalHeight = document.documentElement.scrollHeight - window.innerHeight;
      if (totalHeight > 0) {
        const progress = (window.scrollY / totalHeight) * 100;
        setScrollProgress(progress);
      } else {
        setScrollProgress(0);
      }
    };

    window.addEventListener('scroll', handleScroll, { passive: true });
    handleScroll();

    const timeoutId = setTimeout(handleScroll, 100);

    return () => {
      window.removeEventListener('scroll', handleScroll);
      clearTimeout(timeoutId);
    };
  }, [route.path]);

  // Depois de navegar pelo roteador, o link clicado some da tela: leva o foco para o <main>.
  // Não roda no carregamento inicial nem quando só o hash muda (ex.: "pular para o conteúdo").
  const lastPathRef = React.useRef(route.path);
  React.useEffect(() => {
    if (lastPathRef.current === route.path) return;
    lastPathRef.current = route.path;
    document.getElementById('main-content-layout')?.focus({ preventScroll: true });
  }, [route.path]);

  // A V2 é só escura: ignora a preferência antiga `underbug-theme=light` (a chave não é lida nem apagada).
  React.useEffect(() => {
    document.documentElement.classList.remove('light');
  }, []);

  const renderActiveView = () => {
    // Shells de desenvolvimento nunca aparecem no site de produção.
    const pilar = currentView === 'pilar' ? findPilar(route.param) : undefined;
    const isShellPilar = currentView === 'pilar' && (!pilar || SHELL_PILARES.includes(pilar.slug));
    const artigo = currentView === 'artigo' ? findArtigo(route.param) : undefined;
    if (artigo) return <ArtigoView artigo={artigo} navigateTo={navigateTo} />;
    if (SHELL_VIEWS.includes(currentView) || isShellPilar) {
      return isProductionHost(window.location.hostname)
        ? <NaoEncontradoView onNavigate={setCurrentView} />
        : <EmDesenvolvimentoView path={route.path} onNavigate={setCurrentView} />;
    }
    // Páginas de erro (/erro/:codigo) são só para o Preview: em produção viram 404.
    if (currentView === 'erro' && route.errorCode) {
      return isProductionHost(window.location.hostname)
        ? <NaoEncontradoView onNavigate={setCurrentView} />
        : <ErroView codigo={route.errorCode} onNavigate={setCurrentView} />;
    }
    switch (currentView) {
      case 'solucoes':
        return <SolucoesView navigateTo={navigateTo} />;
      case 'pilar':
        return pilar ? <PilarView pilar={pilar} navigateTo={navigateTo} /> : <NaoEncontradoView onNavigate={setCurrentView} />;
      case 'home':
        return <HomeView navigateTo={navigateTo} />;
      case 'plataforma':
        return plataforma
          ? <PlataformaDetalheView plataforma={plataforma} navigateTo={navigateTo} />
          : <PlataformasView navigateTo={navigateTo} />;
      case 'servicos':
        return (
          <ServicosView
            initialServiceId={selectedServiceId}
            onNavigate={setCurrentView}
          />
        );
      case 'sobre':
        return <SobreView navigateTo={navigateTo} />;
      case 'conteudo':
        return <ConteudoView navigateTo={navigateTo} />;
      case 'contato':
        return <ContatoView />;
      case 'parceiros':
        return <ParceirosView onNavigate={setCurrentView} />;
      case 'carreira':
        return <CarreiraView onNavigate={setCurrentView} />;
      case 'ferramentas':
        return <FerramentasView onNavigate={setCurrentView} />;
      case 'politica':
        return <PoliticaView onNavigate={setCurrentView} />;
      case 'termos':
        return <TermosView onNavigate={setCurrentView} />;
      default:
        return <NaoEncontradoView onNavigate={setCurrentView} />;
    }
  };

  return (
    <div className="bg-brand-bg min-h-screen text-white font-sans selection:bg-brand-green selection:text-brand-bg flex flex-col justify-between overflow-x-hidden relative" id="app-root-container">
      
      {/* Scroll Progress Bar Indicator */}
      <div 
        className="fixed top-0 left-0 h-[3px] bg-brand-green z-[100] transition-all duration-75 ease-out shadow-[0_0_8px_rgba(16,185,129,0.5)]" 
        style={{ width: `${scrollProgress}%` }}
        id="scroll-progress-bar"
      />
      
      {/* 2. Global Navbar */}
      <a
        href="#main-content-layout"
        className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-[110] focus:px-4 focus:py-2 focus:rounded-lg focus:bg-brand-green focus:text-brand-bg focus:font-semibold"
      >
        Pular para o conteúdo
      </a>
      <Header currentPath={route.path} onNavigate={navigateTo} />

      {/* Spacer padding for fixed navbar layout clearance */}
      <div className="pt-2" />

      {/* 3. Main View Render Area with Framer Motion transitions */}
      <main className="flex-grow w-full relative z-10 focus:outline-none" id="main-content-layout" tabIndex={-1}>
        <AnimatePresence mode="wait">
          <motion.div
            key={route.path}
            initial={{ opacity: 0, y: 15 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -15 }}
            transition={{ duration: 0.28, ease: 'easeOut' }}
            className="w-full"
          >
            {renderActiveView()}
          </motion.div>
        </AnimatePresence>
      </main>

      {/* 4. Global Footer */}
      <Footer currentPath={route.path} onNavigate={navigateTo} />
    </div>
  );
}
