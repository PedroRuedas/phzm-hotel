# Phzm Hotel

## O que é

PMS (sistema de gestão hoteleira) multi-tenant para hotéis e pousadas: reservas, tarifas, mapa de
quartos, motor de reservas direto com Pix, check-in/out e governança. Cada hotel é um tenant isolado
no mesmo banco. Stack: Next.js 16, TypeScript, Postgres 17, Prisma 7, Better Auth e pg-boss.

A especificação completa está em `docs/superpowers/specs/2026-12-01-phzm-hotel-design.md`.

## Requisitos

- Node 24
- pnpm 12 (versão fixada no campo `packageManager`; use `corepack enable`)
- `psql` (cliente do Postgres) para criar o banco `phzm` no passo 3 do setup; o resto do setup
  (`pnpm db:setup`) não o usa.
- Docker **não é necessário**: o Postgres de desenvolvimento roda embutido (`pnpm db:dev`).
  Se preferir, `docker compose up -d db` sobe um Postgres 17 na mesma porta (54320) e com as
  mesmas credenciais.

## Setup local

1. Instale as dependências (também gera o client do Prisma):

   ```bash
   pnpm install
   ```

2. Terminal 1: suba o Postgres de desenvolvimento (porta 54320) e deixe rodando:

   ```bash
   pnpm db:dev
   ```

3. Terminal 2: crie o banco `phzm` (uma vez) e o arquivo de ambiente:

   ```bash
   psql "postgresql://postgres:postgres@localhost:54320/postgres" -c "CREATE DATABASE phzm"
   cp .env.example .env
   ```

   Edite o `.env`: troque `BETTER_AUTH_SECRET` (mínimo de 32 caracteres) e defina a mesma senha em
   `APP_DB_PASSWORD` e dentro de `DATABASE_URL`.

4. Crie o login da aplicação (`phzm_web`, sem superuser e sem `BYPASSRLS`). Ele lê
   `DATABASE_URL_OWNER` e `APP_DB_PASSWORD` do `.env`:

   ```bash
   pnpm db:setup
   ```

   Alternativa manual, equivalente:
   `psql "$DATABASE_URL_OWNER" -v app_password='SENHA' -f scripts/db-setup.sql`.

5. Aplique as migrations:

   ```bash
   pnpm db:migrate
   ```

6. Rode a aplicação e o worker (cada um em seu terminal):

   ```bash
   pnpm dev
   pnpm worker:dev
   ```

   A aplicação sobe em <http://localhost:3000>. `GET /api/health` mostra o estado do banco e do worker.

## Testes

| Comando                     | O que roda                       | O que precisa                                                                                                                        |
| --------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `pnpm test:unit`            | Testes unitários (Vitest)        | Nada.                                                                                                                                |
| `pnpm test:int`             | Integração (Vitest), RLS e banco | Um Postgres. Sem `TEST_DATABASE_URL`, sobe um embutido na porta 54329. Com ela, usa esse servidor (superuser) e recria `phzm_test`.  |
| `pnpm test`                 | Unitários e integração           | O mesmo de `test:int`.                                                                                                               |
| `pnpm exec playwright test` | E2E (Playwright, Chromium)       | Um Postgres (embutido na porta 54330, ou `TEST_DATABASE_URL`; recria `phzm_e2e`), `pnpm exec playwright install chromium` e o build. |

O E2E faz `pnpm build` e sobe a aplicação na porta 3100 sozinho. Antes de abrir um PR rode também
`pnpm format:check`, `pnpm lint` e `pnpm typecheck`. A CI (`.github/workflows/ci.yml`) roda tudo isso,
mais `pnpm build` e `pnpm worker:build`, num Postgres 17 de serviço.

## Arquitetura

Monólito com dois processos que compartilham o mesmo código e o mesmo Postgres:

- **web**: Next.js (`pnpm start`);
- **worker**: pg-boss (`pnpm worker:build` gera `dist/worker.js`; `pnpm worker:start` o executa).
  Grava um heartbeat por minuto em `worker_heartbeat`, que o `/api/health` consulta.

Regras que sustentam o isolamento e a consistência:

- **Dados de tenant só via `withTenant` (`src/server/db/tenant.ts`).** Ele abre uma transação,
  define `app.tenant_id` e o Postgres filtra cada consulta por RLS forçado (`FORCE ROW LEVEL SECURITY`).
  Importar `@/server/db/client` só é permitido em `src/server/**`, `src/modules/**` e `tests/**`
  (regra ESLint `no-restricted-imports`). Toda tabela nova com `tenant_id` precisa de `ENABLE` +
  `FORCE ROW LEVEL SECURITY`, da policy `tenant_isolation` e de teste de isolamento.
- **Dois papéis no banco.** `DATABASE_URL` usa `phzm_web` (sem superuser, sem `BYPASSRLS`, não é dono
  de tabela): é o que a aplicação usa. `DATABASE_URL_OWNER` usa o dono do schema: migrations e pg-boss.
  **As migrations devem rodar sempre com esse único papel owner.** Rodar migrations com outro papel
  cria objetos com donos diferentes e quebra os `GRANT`s e o RLS forçado.
- **Sessão do Prisma em UTC.** `createPrismaClient` adiciona `options=-c TimeZone=UTC` à URL. O
  `@prisma/adapter-pg` envia `Date` como texto sem fuso e relê `timestamptz` ignorando o offset; só
  acerta o instante com a sessão em UTC ([prisma/prisma#28629](https://github.com/prisma/prisma/issues/28629)).
  Veja `src/server/db/utc-session.ts`.
- **Rotas HTTP do Better Auth bloqueadas de propósito** para convite e membro: essas operações só
  existem como server actions com verificação de permissão e auditoria; expô-las pelo handler HTTP
  genérico criaria um caminho sem essas checagens.
- **Auditoria append-only.** `audit_log` aceita só `INSERT` para o papel da aplicação (sem `UPDATE`
  nem `DELETE`).
- **IP do cliente e rate limiting.** O limite de tentativas de login e cadastro usa o **primeiro** item
  de `x-forwarded-for` (`src/server/auth/attempt-limits.ts`). Esse valor só é confiável se o proxy na
  frente da aplicação **sobrescrever** o cabeçalho; sem isso, o cliente forja o IP e escapa do limite.
  Em produção a aplicação deve ficar atrás de um proxy assim. Segundo respostas da equipe da Railway,
  a borda deles sobrescreve `X-Forwarded-For` e `X-Real-IP` recebidos do cliente (vale para domínios
  próprios e `*.up.railway.app`); porém isso não consta na documentação oficial e não vale para tráfego
  pela rede privada (`*.railway.internal`) nem para TCP proxy. A equipe também recomenda `X-Real-IP`
  como o valor a confiar para o IP do cliente. Fontes (verificadas em 2026-12-01):
  [Which header should I rely on for real client IP?](https://station.railway.com/questions/which-header-should-i-rely-on-for-real-c-d78a6f96),
  [Security-Critical Questions on Edge Proxy Header Handling](https://station.railway.com/questions/security-critical-questions-on-edge-prox-8fddd775)
  e [Public Networking: Specs & Limits](https://docs.railway.com/networking/public-networking/specs-and-limits).
  Reavalie antes da Fase 6 (considere migrar para `X-Real-IP`) e não exponha o serviço `web` por
  outro caminho.

## Variáveis de ambiente

Todas estão documentadas, com exemplo e comentário, em [`.env.example`](.env.example); as de fases
futuras trazem o marcador `# Fase N`. A validação em tempo de execução fica em `src/env.ts` (Zod).

## Deploy (Railway)

Passos a completar na Fase 6. Plano:

1. Um projeto Railway com três serviços: `web` (`pnpm start`), `worker` (`node dist/worker.js`,
   após `pnpm worker:build`) e Postgres gerenciado com backups.
2. `prisma migrate deploy` no pre-deploy do `web`, com `DATABASE_URL_OWNER`.
3. Crie o login `phzm_web` uma vez (`pnpm db:setup`) e configure as variáveis de `.env.example`.
4. **Health check do `web`: caminho `/api/health`.** Responde 200 com o banco no ar (mesmo com o
   worker `stale`, para o deploy não oscilar) e 503 com o banco fora.
5. Ambientes `staging` e `production`.

## Fases do roadmap

1. **Fundação**: repositório, auth, multi-tenant com RLS, convites, permissões, auditoria, worker, CI.
2. **Quartos, tarifas e mapa**: tipos de quarto, tarifas, reservas, mapa e reserva de balcão.
3. **Motor direto e Pix**: página pública, carrinho, Mercado Pago, expiração e cancelamento.
4. **iCal, WhatsApp e jobs**: sincronização de calendários, mensagens e lembretes.
5. **Check-in/out, governança e dashboard**: ficha, FNRH, folio, governança, exportação LGPD.
6. **Assinatura, landing e onboarding**: planos e cobrança, landing, onboarding e deploy de produção.
