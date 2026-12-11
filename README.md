# Portal UnderBug

Site institucional da UnderBug (underbug.com.br): aplicação React (Vite + Tailwind CSS 4) com um servidor Express para desenvolvimento local e uma função serverless em `api/chat.ts` para o assistente de chat em produção.

## Pré-requisitos

- Node.js e npm. O repositório não fixa versão; o build foi validado com Node 26 e npm 11.
- Uma chave da API Gemini é **opcional**. Sem ela, o chat responde com respostas locais fixas.

## Instalação

```powershell
npm install
```

## Variáveis de ambiente

Copie `.env.example` para `.env` e preencha. O `server.ts` chama `dotenv.config()` sem caminho, então só o arquivo `.env` é carregado; um `.env.local` **não** é lido pelo servidor Express. Arquivos `.env*` são ignorados pelo Git; **nunca versione chaves**.

```powershell
Copy-Item .env.example .env
```

Como o `.env.example` traz valores de exemplo (`MY_GEMINI_API_KEY`), troque `GEMINI_API_KEY` pela chave real ou apague a linha para usar as respostas locais.

| Variável | Obrigatória | Uso |
| --- | --- | --- |
| `GEMINI_API_KEY` | Não | Chave da API Gemini, lida só no servidor (`server.ts` e `api/chat.ts`). Sem ela, o chat usa respostas locais. |
| `DISABLE_HMR` | Não | Com valor `true`, desativa o hot reload e o file watching do Vite. |
| `UPSTASH_REDIS_REST_URL` e `UPSTASH_REDIS_REST_TOKEN` | Produção das ferramentas | Redis via REST (limites e cache da API das ferramentas). Aceita também `KV_REST_API_URL` e `KV_REST_API_TOKEN` (KV da Vercel). Só `https://`. |
| `TURNSTILE_SECRET_KEY` | Produção das ferramentas | Segredo do Cloudflare Turnstile, usado só no servidor. |
| `RATE_LIMIT_SALT` | Não | Sal do hash do IP nos contadores do limitador. Qualquer texto aleatório longo. |

`APP_URL`, presente no `.env.example` herdado do AI Studio, não é usada pelo código.

Em produção, as variáveis ficam nas configurações do projeto na Vercel, não no repositório.

## Desenvolvimento

```powershell
npm run dev
```

Executa `server.ts` (Express + Vite em modo middleware) em <http://localhost:3000>. A porta é fixa em 3000. O servidor expõe `POST /api/chat`.

## Build e execução

```powershell
npm run build   # vite build (frontend em dist/) + bundle do servidor em dist/server.cjs
```

Para executar o build, no PowerShell:

```powershell
$env:NODE_ENV = "production"; npm start
```

`npm start` roda `node dist/server.cjs`, que serve `dist/` como arquivos estáticos e a rota `/api/chat` em <http://localhost:3000>. Sem `NODE_ENV=production`, esse mesmo servidor sobe o Vite em modo desenvolvimento. A variável vale só para a sessão atual do PowerShell; para voltar ao normal, use `Remove-Item Env:NODE_ENV`.

## Verificações

```powershell
npm run lint    # tsc --noEmit (checagem de tipos)
npm test        # testes da API das ferramentas (node:test via tsx), sem rede externa
```

Os mesmos três passos (`lint`, `test`, `build`) rodam no GitHub Actions (`.github/workflows/ci.yml`) em cada pull request.

## API das ferramentas gratuitas (F2)

`POST /api/tools/domain`, `/api/tools/cert` e `/api/tools/headers` seguem o contrato da especificação funcional (corpo `{ "target": "suaempresa.com.br", "turnstileToken": "..." }`). O código comum fica em `server-lib/tools/`; `api/tools/*.ts` (Vercel) e `server.ts` (Express) usam o mesmo núcleo.

- **Alvo:** aceita domínio com ou sem `https://`/caminho/porta, converte IDN, exige sufixo público (`tldts`) e recusa IP, `localhost`, `.local`, `.internal`, nomes sem ponto, credenciais na URL e mais de 253 caracteres.
- **Anti-SSRF:** o servidor resolve A/AAAA e só segue se **todos** os IPs forem públicos; conecta ao IP já validado (nome no SNI e no `Host`, sem segunda consulta de DNS); só portas 80/443; no máximo 5 redirects, cada um revalidado; lê no máximo 64 KB; User-Agent `UnderBugSecurityCheck/1.0`.
- **Limites:** 10/min e 100/dia por IP, 30/h por domínio registrável, cache de 10 min por domínio e ferramenta. O IP é guardado só como hash.
- **Armazenamento:** Redis via REST quando as variáveis acima existem. Sem elas, **memória do processo**, só em desenvolvimento e Preview: **não é global na Vercel** (cada instância serverless tem a sua memória e zera no cold start), então os limites valem por instância. Em **produção sem Redis a API responde 503** (falha fechada).
- **Turnstile:** com `TURNSTILE_SECRET_KEY`, o token é obrigatório e validado no servidor. Sem a chave, fica desligado em Preview/desenvolvimento e **falha fechada (503) em produção**.
- **Sem resultado inventado:** cada ferramenta só responde com um runner real registrado em `server-lib/tools/runners.ts`. Enquanto não houver runner, o endpoint responde `501`. O resultado do runner é conferido antes de sair, e um teste em CI barra `Math.random()` e nota/conceito fixos no código da API.
- **Ferramenta `domain`** (`server-lib/tools/domain.ts`): só consultas DNS-over-HTTPS (Cloudflare `1.1.1.1`, com Google `8.8.8.8` de reserva) para A/AAAA, MX, SPF, DMARC, DKIM (seletores comuns), DNSSEC (DS + flag AD), CAA e MTA-STS. Nunca conecta ao domínio testado (`connectsToTarget: false`). Cada verificação tem no máximo 5 s e o pedido 12 s; consulta sem resposta vira "não verificado" e sai da nota. Nota = pontos ÷ pesos verificados × 100 (`server-lib/tools/scoring.ts`). Atenção: o domínio testado é enviado aos resolvedores DoH.
- **Ferramenta `headers`** (`server-lib/tools/headers.ts`): um único GET real em `https://<domínio>/` por `context.fetch` (SSRF-safe, até 5 redirecionamentos), analisando só os cabeçalhos da resposta final. É um GET (não HEAD): o servidor pode iniciar o corpo, mas o pedido usa `maxBytes: 0`, então o transporte fecha a conexão assim que os cabeçalhos chegam e descarta o resto; o corpo nunca é guardado nem analisado, e políticas definidas só no HTML (`<meta>`) não contam. Avalia HSTS, CSP (só a aplicada conta; `Report-Only` não; avalia as diretivas efetivas com fallback — `script-src-elem` e `script-src-attr` → `script-src` → `default-src`; wildcard, `unsafe-inline`, `unsafe-eval`, ausência de limite ou fonte ilegível = parcial), clickjacking (`X-Frame-Options` ou `frame-ancestors` realmente restrito, validado pela gramática: só `'none'` sozinho, `'self'` e hosts; `*`, esquemas soltos e tokens fora da gramática não são), nosniff, Referrer-Policy, Permissions-Policy, cookies (todos os `Set-Cookie`; sem cookies = não verificado; o valor do cookie nunca é exibido) e versão em `Server`/`X-Powered-By`; COOP, CORP e WAF/CDN (Cloudflare, Akamai, Fastly) são informativos e ficam fora da nota. Falha de conexão ou prazo (5 s) devolve o erro do contrato, sem nota. Mesmo cálculo de `scoring.ts`.
- **Ferramenta `cert`** (`server-lib/tools/cert.ts`, sonda em `tls.ts`): conexão real `node:tls` na porta 443 com SNI = domínio, **sempre aos IPs que o pipeline já validou como públicos** (`context.addresses`; nenhum novo DNS). A confiança vem do handshake com a verificação do certificado LIGADA; sondas de diagnóstico (ler o certificado rejeitado, tentar TLS 1.0/1.1) não enviam dados e nunca decidem confiança. Avalia cadeia (30), nome pelo SAN (15), validade (15; ≥30 dias ok, 8–29 parcial, ≤7 fraco, vencido ou ainda não válido = falha), TLS 1.3 (10), versões antigas desligadas (15; "recusada" só com o alerta de versão TLS recebido do servidor e "aceita" só se o handshake negociar exatamente a versão testada; qualquer erro ambíguo, como reset, falha de handshake ou erro do OpenSSL local, = não verificado), chave RSA ≥ 2048 / ECDSA ≥ 256 (10) e HTTP→HTTPS (5; usa `safeFetch` com `followRedirects: false`: o `Location` é só lido, nunca visitado). Certificado vencido ou de outro domínio leva conceito F (nota limitada a 39). Emissor, datas, algoritmo de assinatura e OCSP stapling são informativos.

## Estrutura

- `src/`: aplicação React.
- `api/chat.ts`: função serverless do chat (Vercel).
- `api/tools/`: funções serverless das ferramentas gratuitas (Vercel).
- `server-lib/tools/`: núcleo compartilhado das ferramentas (validação, anti-SSRF, limites, cache, Turnstile).
- `tests/`: testes automatizados.
- `server.ts`: servidor Express usado em `npm run dev` e `npm start`.
- `public/` e `assets/`: arquivos estáticos.
- `vercel.json`: cabeçalhos de segurança (incluindo CSP), rewrites e `cleanUrls`.

## Deploy

O deploy é feito pela Vercel a partir do GitHub. A branch `main` é a produção (underbug.com.br). Pull requests geram um Preview automático da Vercel.

## Fluxo da V2

O trabalho da V2 acontece na branch `v2`, por pull requests pequenos com base `v2`. A `main` só recebe a V2 no lançamento, com aprovação explícita.
