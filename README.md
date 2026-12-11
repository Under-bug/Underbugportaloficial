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
```

Não há suíte de testes automatizados neste momento.

## Estrutura

- `src/`: aplicação React.
- `api/chat.ts`: função serverless do chat (Vercel).
- `server.ts`: servidor Express usado em `npm run dev` e `npm start`.
- `public/` e `assets/`: arquivos estáticos.
- `vercel.json`: cabeçalhos de segurança (incluindo CSP), rewrites e `cleanUrls`.

## Deploy

O deploy é feito pela Vercel a partir do GitHub. A branch `main` é a produção (underbug.com.br). Pull requests geram um Preview automático da Vercel.

## Fluxo da V2

O trabalho da V2 acontece na branch `v2`, por pull requests pequenos com base `v2`. A `main` só recebe a V2 no lançamento, com aprovação explícita.
