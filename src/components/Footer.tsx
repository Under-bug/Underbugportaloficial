import React from 'react';
import UnderbugLogo from './UnderbugLogo';
import NavLink from './NavLink';

interface FooterProps {
  currentPath: string;
  onNavigate: (path: string) => void;
}

interface FooterLink {
  label: string;
  href: string;
}

const SOLUCOES: FooterLink[] = [
  { label: 'Inteligência artificial', href: '/solucoes/ia' },
  { label: 'Infraestrutura', href: '/solucoes/infra' },
  { label: 'Desenvolvimento', href: '/solucoes/dev' },
  { label: 'Cibersegurança', href: '/solucoes/ciberseguranca' },
  { label: 'Pacotes', href: '/pacotes' },
  { label: 'Pequenos negócios', href: '/pequenos-negocios' },
];

const PLATAFORMAS: FooterLink[] = [
  { label: 'SecMaturity', href: '/plataformas/secmaturity' },
  { label: 'Cyber Explainer', href: '/plataformas/explainer' },
  { label: 'Recondark', href: '/plataformas/recondark' },
  { label: 'VulnScan360', href: '/plataformas/vulnscan' },
  { label: 'Ferramentas grátis', href: '/ferramentas-gratis' },
];

const EMPRESA: FooterLink[] = [
  { label: 'Sobre', href: '/sobre' },
  { label: 'Blog', href: '/blog' },
  { label: 'Parceiros', href: '/parceiros' },
  { label: 'Carreira', href: '/carreira' },
  { label: 'Contato', href: '/contato' },
];

const LEGAL: FooterLink[] = [
  { label: 'Política de privacidade', href: '/politica-de-privacidade' },
  { label: 'Termos de uso', href: '/termos-de-uso' },
];

const linkClass =
  'text-sm text-gray-400 hover:text-brand-green transition-colors rounded-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-green';

export default function Footer({ currentPath, onNavigate }: FooterProps) {
  const currentYear = new Date().getFullYear();

  const renderColumn = (title: string, links: FooterLink[]) => (
    <nav aria-label={title}>
      <h2 className="text-xs font-semibold text-white uppercase tracking-wider font-mono mb-4">{title}</h2>
      <ul className="space-y-2">
        {links.map((link) => (
          <li key={link.href}>
            <NavLink href={link.href} currentPath={currentPath} onNavigate={onNavigate} className={linkClass}>
              {link.label}
            </NavLink>
          </li>
        ))}
      </ul>
    </nav>
  );

  return (
    <footer className="bg-brand-bg border-t border-brand-border pt-16 pb-8" id="underbug-footer">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-10 pb-12 border-b border-brand-border/40">
          <div className="space-y-4 lg:col-span-1">
            <NavLink
              href="/"
              currentPath={currentPath}
              onNavigate={onNavigate}
              aria-label="UnderBug, página inicial"
              className="inline-flex items-center group rounded-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-brand-green"
            >
              <UnderbugLogo size="sm" className="transition-transform group-hover:scale-105 duration-200" />
            </NavLink>
            <p className="text-sm text-gray-400 leading-relaxed">
              Segurança cibernética inteligente focada na resiliência de negócios digitais críticos.
            </p>
            <NavLink
              href="/contato"
              currentPath={currentPath}
              onNavigate={onNavigate}
              className="inline-block px-4 py-2 rounded-lg border border-brand-green text-brand-green text-sm font-semibold hover:bg-brand-green hover:text-brand-bg transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
            >
              Falar com especialista
            </NavLink>
          </div>

          {renderColumn('Soluções', SOLUCOES)}
          {renderColumn('Plataformas', PLATAFORMAS)}
          {renderColumn('Empresa', EMPRESA)}
          {renderColumn('Legal', LEGAL)}
        </div>

        <div className="pt-8 text-sm text-gray-500">
          <span>© {currentYear} UnderBug</span>
        </div>
      </div>
    </footer>
  );
}
