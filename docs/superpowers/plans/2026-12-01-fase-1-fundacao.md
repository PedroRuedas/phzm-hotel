# Fase 1 — Fundação: Plano de Implementação

> **Para agentes:** sub-skill obrigatória: superpowers:subagent-driven-development (recomendado) ou superpowers:executing-plans, executando tarefa por tarefa. Os passos usam checkbox (`- [ ]`).

**Objetivo:** ao fim desta fase existe um repositório Next.js com Postgres e RLS, autenticação com hotéis (tenants), papéis e convites, log de auditoria, worker de jobs e CI verde. A prova central é um teste mostrando que um hotel não acessa dados de outro.

**Arquitetura:**

- Um monolito modular com dois processos (`web` Next.js e `worker` pg-boss) sobre o mesmo PostgreSQL.
- O Better Auth gerencia usuários e organizações. Cada `organization` corresponde 1:1 a um `Tenant` (mesmo id).
- Os dados de negócio ficam em tabelas com `tenant_id` e RLS forçado. A aplicação conecta com um papel sem `BYPASSRLS` e só acessa esses dados via `withTenant`.

**Stack:**

- Next.js 16.4 (App Router), TypeScript 5 estrito, pnpm.
- Prisma 7.10 com `@prisma/adapter-pg`.
- Better Auth 1.7 (plugin `organization`).
- Zod 4, pg-boss 12, Vitest 5, Playwright, Tailwind 4, shadcn/ui.
- embedded-postgres 17.12 (local e testes sem Docker).

**Spec:** `docs/superpowers/specs/2026-12-01-phzm-hotel-design.md`. Seções 3, 4, 5, 10, 12, 13, 14 e 15 e decisões D5, D6, D13 e D17.

## Restrições globais

- O Node do projeto é o 24.x. Usar `pnpm` sempre (nunca npm/yarn para instalar). Lockfile commitado.
- Fixar as versões exatas acima no `package.json`. **Prisma 7.10.x** (`prisma` e `@prisma/client`), nunca a 8 RC (a tag `latest` do npm aponta para 8.0.0-rc).
- Antes de usar qualquer biblioteca, consultar o Context7 (pedido do usuário). As snippets deste plano refletem a doc consultada em 2026-12-01.
- TypeScript com `"strict": true` e `"noUncheckedIndexedAccess": true`.
- Todo id é `uuid`. Instantes em `timestamptz`. Dinheiro em centavos (`Int`).
- Nomes de tabela e coluna em snake_case no banco (`@@map`/`@map`) e camelCase no TypeScript.
- Nenhum acesso a tabela de tenant fora de `withTenant` (`src/server/db/tenant.ts`).
- Papéis: `owner | manager | front_desk | housekeeping` (D13).
- O trial do hotel novo dura **30 dias** (D11).
- Fuso padrão do hotel: `America/Sao_Paulo`. Check-in padrão `14:00`, check-out `11:00`. 🟡 (Padrões razoáveis, não citados na spec, e ajustáveis.)
- Variáveis de ambiente validadas por Zod em `src/env.ts`, e toda variável nova vai também para o `.env.example`.
- Interface em português do Brasil. Código e identificadores em inglês.
- Commits pequenos, um por tarefa (ou por passo de commit), terminando com a linha `Co-Authored-By` da sessão.
- TDD: nenhuma linha de produção sem um teste falhando antes.

## Pontos de atenção na revisão

1. **Pool de conexões e contexto de tenant vazando entre requisições.** `set_config(..., true)` só pode ser chamado dentro de transação. Se alguém usar `false` ou chamar fora de transação, a conexão reutilizada carrega o tenant anterior. Teste na Tarefa 4: duas chamadas `withTenant` sequenciais com tenants diferentes na mesma conexão, e uma consulta fora de `withTenant` retornando zero linhas.
2. **O papel da aplicação ser dono das tabelas ou superusuário**, o que ignora o RLS em silêncio. Teste na Tarefa 3: `select rolbypassrls, rolsuper from pg_roles where rolname = current_user` com a conexão da aplicação retorna `false, false`. A Tarefa 4 confirma que `FORCE ROW LEVEL SECURITY` está ativo via `pg_class.relforcerowsecurity`.
3. **Um usuário de um hotel trocar o `tenantId` na URL ou no formulário para agir em outro hotel.** Teste na Tarefa 7: `requireMembership` com um `tenantId` onde o usuário não é membro lança `ForbiddenError`.
4. **Cadastro concorrente com o mesmo slug ou e-mail.** Teste na Tarefa 6: duas chamadas `registerHotel` com o mesmo slug, sendo que a segunda falha com `SlugTakenError` e não deixa usuário órfão (tudo ou nada).
5. **Convite aceito por um e-mail diferente do convidado, ou convite expirado/reutilizado.** Teste na Tarefa 9.

---

## Estrutura de arquivos (fixada nesta fase)

```
.env.example, .gitignore, package.json, pnpm-lock.yaml, tsconfig.json, eslint.config.mjs,
prettier.config.mjs, vitest.config.ts, playwright.config.ts, next.config.ts, docker-compose.yml,
prisma.config.ts, components.json, README.md
.github/workflows/ci.yml
prisma/schema.prisma
prisma/migrations/<ts>_init/migration.sql             (gerada pelo Prisma + SQL manual de RLS)
scripts/dev-db.ts                                       (Postgres embutido para dev)
scripts/db-setup.sql                                    (papéis de login: rodado 1x por ambiente)
src/env.ts                                              (Zod das variáveis)
src/generated/prisma/                                   (gerado, no .gitignore)
src/server/db/client.ts                                 (PrismaClient do app: papel sem RLS bypass)
src/server/db/tenant.ts                                 (withTenant)
src/server/auth/auth.ts                                 (config Better Auth)
src/server/auth/permissions.ts                          (Role, Action, can())
src/server/auth/session.ts                              (requireSession, requireMembership)
src/server/auth/errors.ts                               (UnauthorizedError, ForbiddenError)
src/modules/tenants/register-hotel.ts                   (cadastro do hotel)
src/modules/tenants/slug.ts                             (slugify + validação)
src/modules/audit/audit.ts                              (recordAudit)
src/modules/invitations/invitations.ts                  (inviteMember, acceptInvitation)
src/server/email/email.ts                               (EmailSender + console/Resend)
src/worker/index.ts, src/worker/boss.ts, src/worker/jobs/heartbeat.ts
src/app/api/auth/[...all]/route.ts
src/app/(public)/page.tsx, src/app/(auth)/cadastro/page.tsx, src/app/(auth)/entrar/page.tsx
src/app/(app)/painel/[tenantSlug]/layout.tsx, src/app/(app)/painel/[tenantSlug]/page.tsx
src/app/globals.css                                     (tokens de design)
tests/setup/global-setup.ts, tests/setup/db.ts          (Postgres de teste + helpers)
tests/integration/*.test.ts, tests/unit/*.test.ts, tests/e2e/*.spec.ts
docs/design/design-system.md
```

---

### Task 1: Scaffold Next.js + qualidade

**Arquivos:**

- Criar (via create-next-app): `package.json`, `tsconfig.json`, `next.config.ts`, `src/app/*`
- Criar: `vitest.config.ts`, `prettier.config.mjs`, `tests/unit/smoke.test.ts`
- Modificar: `.gitignore` (já existe; manter as entradas e adicionar `src/generated/`, `playwright-report/`, `test-results/`)

**Interfaces:**

- Produz os scripts do `package.json` que todas as tarefas usam: `dev`, `build`, `start`, `lint`, `typecheck` (`tsc --noEmit`), `test` (`vitest run`), `test:unit` (`vitest run tests/unit`), `test:int` (`vitest run tests/integration`), `format`.

- [ ] **Passo 1:** Rodar `pnpm dlx create-next-app@16.4.6 . --ts --app --src-dir --tailwind --eslint --import-alias "@/*" --use-pnpm --turbopack --yes` na raiz (a pasta já tem `docs/` e `.gitignore`; se o CLI recusar a pasta não vazia, gerar num diretório temporário do scratchpad e mover os arquivos). Ativar `strict` e `noUncheckedIndexedAccess` no `tsconfig.json`.
- [ ] **Passo 2:** Instalar `vitest@5.1.2 @vitest/coverage-v8 vite-tsconfig-paths prettier` como devDependencies. Criar `vitest.config.ts` com `environment: 'node'`, plugin de paths e `include: ['tests/**/*.test.ts']`.
- [ ] **Passo 3: Escrever o teste que falha** em `tests/unit/smoke.test.ts`:
  ```ts
  import { describe, it, expect } from 'vitest';
  import { APP_NAME } from '@/config/app';
  describe('smoke', () => {
    it('exposes app name', () => {
      expect(APP_NAME).toBe('Phzm Hotel');
    });
  });
  ```
- [ ] **Passo 4:** `pnpm test:unit`. Esperado: FAIL (não encontra o módulo `@/config/app`).
- [ ] **Passo 5:** Criar `src/config/app.ts` com `export const APP_NAME = process.env.NEXT_PUBLIC_APP_NAME ?? 'Phzm Hotel'` (o nome é configurável, spec §17).
- [ ] **Passo 6:** `pnpm test:unit && pnpm lint && pnpm typecheck && pnpm build`. Esperado: tudo passa.
- [ ] **Passo 7:** Commit `chore: scaffold Next.js 16 com TS estrito, Vitest e Prettier`.

### Task 2: Postgres local e de teste sem Docker

**Arquivos:**

- Criar: `scripts/dev-db.ts`, `docker-compose.yml`, `tests/setup/global-setup.ts`, `tests/setup/db.ts`, `tests/integration/db-connection.test.ts`
- Modificar: `vitest.config.ts` (adicionar o `globalSetup`, `fileParallelism: false` e `testTimeout: 30000` só para integração), `package.json` (scripts `db:dev`)

**Interfaces:**

- Produz:
  - `tests/setup/global-setup.ts`: se `TEST_DATABASE_URL` estiver definida (CI), usa essa URL. Senão, sobe o `embedded-postgres` em `.pg-data/test` na porta `54329`, usuário `postgres`, senha `postgres`, e define `process.env.TEST_DATABASE_OWNER_URL`. O teardown para o servidor.
  - `tests/setup/db.ts`: `ownerUrl(): string` e `appUrl(): string` (este último a partir da Tarefa 3).

- [ ] **Passo 1:** Instalar `embedded-postgres@17.12.0-beta.19 pg @types/pg tsx`.
- [ ] **Passo 2: Escrever o teste que falha** em `tests/integration/db-connection.test.ts`: conecta com `new pg.Client(ownerUrl())`, roda `select version()` e espera `rows[0].version` conter `PostgreSQL 17`. Também roda `create extension if not exists btree_gist` sem erro, porque a Fase 2 precisa da extensão nos binários embutidos.
- [ ] **Passo 3:** `pnpm test:int`. Esperado: FAIL (global setup inexistente).
- [ ] **Passo 4:** Implementar o `global-setup.ts`, o `db.ts` e o `scripts/dev-db.ts`. O `dev-db.ts` sobe o embedded na porta `54320`, persistente em `.pg-data/dev`, e fica em foreground até Ctrl+C. Criar o `docker-compose.yml` com `postgres:17` na porta 54320 como alternativa.
- [ ] **Passo 5:** `pnpm test:int`. Esperado: PASS. Se `btree_gist` faltar nos binários, **parar e usar superpowers:systematic-debugging** antes de trocar de abordagem.
- [ ] **Passo 6:** Commit `chore: postgres embutido para dev e testes`.

### Task 3: Prisma 7, schema inicial e papéis do banco

**Arquivos:**

- Criar: `prisma.config.ts`, `prisma/schema.prisma`, `prisma/migrations/*_init/migration.sql`, `scripts/db-setup.sql`, `src/server/db/client.ts`, `tests/integration/db-roles.test.ts`
- Modificar: `tests/setup/global-setup.ts` (rodar `db-setup.sql` + `prisma migrate deploy` contra o banco de teste), `package.json` (scripts `db:migrate`, `db:generate`, `postinstall: prisma generate`)

**Interfaces:**

- Produz:
  - `src/server/db/client.ts`: `export const db: PrismaClient`, usando `DATABASE_URL` (o papel da aplicação). Singleton em `globalThis` fora de produção.
  - `createPrismaClient(url: string): PrismaClient` para os testes.
  - Modelos Prisma:
    - Better Auth: `User`, `Session`, `Account`, `Verification`, `Organization`, `Member`, `Invitation`. Gerar com `pnpm dlx @better-auth/cli generate` **depois** da Tarefa 6 configurar o plugin. Nesta tarefa, escrever à mão os campos que a doc do Better Auth 1.7 lista, conferidos no Context7.
    - Negócio:
      - `Tenant`: `id` (= organization.id), `slug` unique, `name`, `timezone`, `checkInTime`, `checkOutTime`, `status` enum `TenantStatus { TRIAL ACTIVE PAST_DUE RESTRICTED SUSPENDED }`, `trialEndsAt`, `createdAt`.
      - `AuditLog`: `id`, `tenantId`, `actorUserId?`, `action`, `entity`, `entityId?`, `metadata Json`, `ip?`, `createdAt`.
- SQL de papéis:
  - A migration cria o papel `phzm_app NOLOGIN` (se não existir) e faz `GRANT USAGE ON SCHEMA public` e `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES` e `ALTER DEFAULT PRIVILEGES`.
  - `scripts/db-setup.sql` cria o login `phzm_web` com `LOGIN PASSWORD :'app_password' IN ROLE phzm_app NOSUPERUSER NOBYPASSRLS`.

- [ ] **Passo 1:** Instalar `prisma@7.10.1 @prisma/client@7.10.1 @prisma/adapter-pg@7.10.1 dotenv`. Configurar `prisma.config.ts`, com `datasource.url = env('DATABASE_URL_OWNER')`, e o generator `prisma-client` com `output = "../src/generated/prisma"`.
- [ ] **Passo 2: Escrever o teste que falha** `tests/integration/db-roles.test.ts`:
  - `app connection is not superuser and cannot bypass RLS`: conecta com `appUrl()` e espera `rolsuper=false` e `rolbypassrls=false`.
  - `app role does not own business tables`: `select tableowner from pg_tables where tablename='tenant'` ≠ `phzm_web`.
- [ ] **Passo 3:** `pnpm test:int`. Esperado: FAIL.
- [ ] **Passo 4:** Escrever o schema, rodar `pnpm prisma migrate dev --create-only --name init` contra o `db:dev` e acrescentar à `migration.sql` o bloco de criação e grants do `phzm_app`. Escrever o `db-setup.sql` e ajustar o global setup: owner → setup → migrate deploy → `appUrl()` com `phzm_web`.
- [ ] **Passo 5:** `pnpm test:int`. Esperado: PASS.
- [ ] **Passo 6:** Commit `feat(db): prisma 7, schema inicial e papel de app sem bypass de RLS`.

### Task 4: RLS e `withTenant` (a prova de isolamento)

**Arquivos:**

- Criar: `src/server/db/tenant.ts`, `prisma/migrations/*_rls/migration.sql`, `tests/integration/tenant-isolation.test.ts`, `tests/setup/factories.ts`

**Interfaces:**

- Consome: `createPrismaClient`, `appUrl`, `ownerUrl`.
- Produz:
  - `withTenant<T>(tenantId: string, fn: (tx: TenantTx) => Promise<T>, client?: PrismaClient): Promise<T>`. Abre `client.$transaction` interativa, executa `select set_config('app.tenant_id', ${tenantId}, true)` via `$executeRaw` (com parâmetro, nunca interpolando string) e chama `fn(tx)`.
  - `type TenantTx`: o client da transação.
  - `tests/setup/factories.ts`: `createTenantAsOwner(owner: pg.Client, overrides?): Promise<{id, slug}>`, que insere uma `organization` e um `tenant` pela conexão owner.
- SQL (migration `rls`), aplicado a **toda** tabela com `tenant_id`, que nesta fase são `tenant` (comparando `id`) e `audit_log`:

  ```sql
  ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
  ALTER TABLE audit_log FORCE ROW LEVEL SECURITY;
  CREATE POLICY tenant_isolation ON audit_log
    USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
    WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);
  ```

  Para `tenant`, a policy usa `id = current_setting(...)::uuid`.
  - Função `public.tenant_id_by_slug(p_slug text) returns uuid`, `SECURITY DEFINER`, `STABLE`, com `set search_path = public` e `GRANT EXECUTE ... TO phzm_app`. É usada por fluxos sem sessão.

- [ ] **Passo 1: Escrever os testes que falham** em `tenant-isolation.test.ts`, com os tenants A e B, cada um com 1 linha de `audit_log`:
  - `reads only own rows`: `withTenant(A, tx => tx.auditLog.findMany())` tem tamanho 1 e todas as linhas com `tenantId === A`.
  - `forgotten where still isolated`: `tx.auditLog.count()` dentro de A é 1.
  - `cannot update other tenant rows`: `tx.auditLog.updateMany({ where: { tenantId: B }, data: {...} })` dentro de A retorna `count === 0`.
  - `cannot delete other tenant rows`: idem com `deleteMany`, `count === 0`. Depois, pela conexão owner, confirmar que a linha de B existe.
  - `cannot insert into another tenant`: `tx.auditLog.create({ data: { tenantId: B, ... } })` dentro de A rejeita com erro de RLS.
  - `no context returns nothing`: `db.auditLog.count()` fora de `withTenant` é 0.
  - `context does not leak across transactions`: client com `pool max=1`, `withTenant(A)` e depois `withTenant(B)`, e por fim `db.auditLog.count()` fora de transação é 0.
  - `tenant_id_by_slug resolves without context`.
  - `force RLS is on`: `select relforcerowsecurity from pg_class where relname in ('tenant','audit_log')` só retorna `true`.
- [ ] **Passo 2:** `pnpm test:int tests/integration/tenant-isolation.test.ts`. Esperado: FAIL.
- [ ] **Passo 3:** Escrever a migration `rls` (`prisma migrate dev --create-only --name rls`, com o SQL manual acima) e implementar `withTenant`.
- [ ] **Passo 4:** Rodar de novo. Esperado: os 9 testes PASS.
- [ ] **Passo 5:** Adicionar uma regra ESLint `no-restricted-imports` proibindo importar `@/server/db/client` fora de `src/server/**` e `src/modules/**`. Documentar no `README` (seção Arquitetura) a regra "dados de tenant só via `withTenant`".
- [ ] **Passo 6:** Commit `feat(db): RLS forçado por tenant e withTenant com testes de isolamento`.

### Task 5: Permissões por papel

**Arquivos:**

- Criar: `src/server/auth/permissions.ts`, `tests/unit/permissions.test.ts`

**Interfaces:**

- Produz:
  - `type Role = 'owner' | 'manager' | 'front_desk' | 'housekeeping'`
  - `type Action = 'billing.manage' | 'members.manage' | 'members.manage_owner' | 'settings.manage' | 'finance.view' | 'reservations.write' | 'refunds.approve' | 'refunds.request' | 'guests.view_documents' | 'frontdesk.operate' | 'housekeeping.update' | 'guests.export_delete'`
  - `can(role: Role, action: Action): boolean`
  - `PERMISSIONS: Record<Action, readonly Role[]>`

- [ ] **Passo 1: Escrever o teste de tabela que falha**, cobrindo a matriz inteira da spec §10 (todas as 4 × 12 combinações), com `it.each` sobre uma tabela literal que copia a matriz:
  - `billing.manage` → só owner;
  - `members.manage` → owner, manager;
  - `members.manage_owner` → só owner;
  - `settings.manage` e `finance.view` → owner, manager;
  - `reservations.write` → owner, manager, front_desk;
  - `refunds.approve` → owner, manager;
  - `refunds.request` → owner, manager, front_desk;
  - `guests.view_documents` e `frontdesk.operate` → owner, manager, front_desk;
  - `housekeeping.update` → todos os 4;
  - `guests.export_delete` → owner, manager.
- [ ] **Passo 2:** `pnpm test:unit`. Esperado: FAIL.
- [ ] **Passo 3:** Implementar `PERMISSIONS` e `can`.
- [ ] **Passo 4:** `pnpm test:unit`. Esperado: PASS (48 casos).
- [ ] **Passo 5:** Commit `feat(auth): matriz de permissões por papel`.

### Task 6: Better Auth e cadastro do hotel

**Arquivos:**

- Criar: `src/server/auth/auth.ts`, `src/app/api/auth/[...all]/route.ts`, `src/modules/tenants/slug.ts`, `src/modules/tenants/register-hotel.ts`, `src/env.ts`, `tests/unit/slug.test.ts`, `tests/integration/register-hotel.test.ts`
- Modificar: `prisma/schema.prisma` (conferir com `@better-auth/cli generate` e gerar uma migration se houver diferença)

**Interfaces:**

- Consome: `db`, `withTenant`, `Role`.
- Produz:
  - `auth` (Better Auth). Plugins: `emailAndPassword` (mínimo de 10 caracteres) e `organization`, com papéis `owner`, `manager`, `front_desk` e `housekeeping` via `createAccessControl`. O `creatorRole` é `owner`.
  - `slugify(name: string): string`, em minúsculas, sem acento e com hífens, até 48 caracteres.
  - `isReservedSlug(slug: string): boolean`. Slugs reservados: `api`, `app`, `entrar`, `cadastro`, `admin`, `ical`, `webhooks`, `_next`, `static`, `planos`, `privacidade`, `termos`.
  - `registerHotel(input: RegisterHotelInput, deps?: { now?: () => Date }): Promise<{ userId: string; tenantId: string; slug: string }>`.
    - `RegisterHotelInput` (Zod): `{ ownerName: string(2..80), email: email, password: string(10..128), hotelName: string(2..80), slug?: string }`.
    - Erros: `SlugTakenError`, `EmailTakenError`.
    - Cria o usuário (`auth.api.signUpEmail`), a organização e o `Tenant` (`status=TRIAL`, `trialEndsAt = now + 30 dias`, `timezone='America/Sao_Paulo'`, `checkInTime='14:00'`, `checkOutTime='11:00'`) e grava `recordAudit('tenant.created')` na Tarefa 8. Se qualquer etapa falhar depois de criar o usuário, remove o usuário (compensação), o que garante tudo ou nada.
  - `src/env.ts`: `env` validado. Nesta tarefa: `DATABASE_URL`, `DATABASE_URL_OWNER`, `BETTER_AUTH_SECRET` (≥ 32 caracteres), `BETTER_AUTH_URL`, `APP_URL`.

- [ ] **Passo 1: Escrever os testes que falham:**
  - `slug.test.ts`:
    - `slugify('Pousada Água Viva!') === 'pousada-agua-viva'`;
    - colapsa hífens;
    - corta em 48;
    - `isReservedSlug('api') === true`.
  - `register-hotel.test.ts`:
    - `creates user, org, tenant in TRIAL with trialEndsAt = now+30d` (relógio fixo em `2026-12-01T12:00:00Z` → `2026-12-31T12:00:00Z`);
    - `creator is owner member`;
    - `duplicate slug → SlugTakenError and no orphan user` (contar usuários com o e-mail da segunda chamada = 0);
    - `duplicate email → EmailTakenError`;
    - `reserved slug rejected`;
    - `invalid input → ZodError`.
- [ ] **Passo 2:** `pnpm test`. Esperado: FAIL.
- [ ] **Passo 3:** Instalar `better-auth@1.7.29 zod@4.6.7`. Configurar o `auth.ts` com `prismaAdapter(db, { provider: 'postgresql' })` e o plugin de organização. Conferir no Context7 a assinatura atual de `createAccessControl` e `organization({ ac, roles, creatorRole })`. Criar o route handler com `toNextJsHandler(auth)`. Implementar `slug.ts` e `registerHotel`.
- [ ] **Passo 4:** `pnpm test`. Esperado: PASS.
- [ ] **Passo 5:** Commit `feat(auth): Better Auth com organizações e cadastro de hotel em trial de 30 dias`.

### Task 7: Sessão e contexto do hotel no servidor

**Arquivos:**

- Criar: `src/server/auth/session.ts`, `src/server/auth/errors.ts`, `tests/integration/session.test.ts`

**Interfaces:**

- Consome: `auth`, `can`, `Action`, `Role`.
- Produz:
  - `requireSession(headers: Headers): Promise<{ userId: string; email: string }>`. Lança `UnauthorizedError`.
  - `requireMembership(headers: Headers, tenantSlug: string, action?: Action): Promise<{ userId: string; tenantId: string; role: Role }>`. Resolve o slug por `tenant_id_by_slug`, busca o `Member` do usuário nessa organização e checa `can(role, action)` quando `action` for informada. Lança `UnauthorizedError` (sem sessão), `NotFoundError` (slug inexistente) e `ForbiddenError` (não é membro ou não tem permissão).
  - `listMyTenants(userId: string): Promise<Array<{ tenantId: string; slug: string; name: string; role: Role }>>` para o seletor de hotel.

- [ ] **Passo 1: Escrever os testes que falham:** gerar a sessão com `auth.api.signInEmail({ body, asResponse: true })` e repassar o cookie em `Headers`.
  - `no session → UnauthorizedError`;
  - `member of A requesting B → ForbiddenError`;
  - `front_desk requesting settings.manage → ForbiddenError`;
  - `owner requesting settings.manage → returns tenantId and role owner`;
  - `unknown slug → NotFoundError`;
  - `listMyTenants returns both hotels for a user in two orgs`.
- [ ] **Passo 2:** Rodar. Esperado: FAIL.
- [ ] **Passo 3:** Implementar.
- [ ] **Passo 4:** Rodar. Esperado: PASS.
- [ ] **Passo 5:** Commit `feat(auth): requireMembership com checagem de papel no servidor`.

### Task 8: Log de auditoria append-only

**Arquivos:**

- Criar: `src/modules/audit/audit.ts`, `prisma/migrations/*_audit_append_only/migration.sql`, `tests/integration/audit.test.ts`
- Modificar: `src/modules/tenants/register-hotel.ts` (chamar `recordAudit`)

**Interfaces:**

- Consome: `withTenant`, `TenantTx`.
- Produz: `recordAudit(tx: TenantTx, entry: { actorUserId: string | null; action: string; entity: string; entityId?: string; metadata?: Record<string, unknown>; ip?: string }): Promise<void>`. Recebe o `tx` para gravar na **mesma transação** da ação auditada.
- SQL: `REVOKE UPDATE, DELETE ON audit_log FROM phzm_app;`

- [ ] **Passo 1: Escrever os testes que falham:**
  - `records entry in same transaction`: um erro lançado depois do `recordAudit` dentro do `withTenant` faz rollback e o count fica 0;
  - `app role cannot update audit_log`: `$executeRaw update` rejeita com erro de permissão;
  - `app role cannot delete audit_log`;
  - `registerHotel writes tenant.created`.
- [ ] **Passo 2:** Rodar. Esperado: FAIL.
- [ ] **Passo 3:** Implementar a migration e o `recordAudit`.
- [ ] **Passo 4:** Rodar. Esperado: PASS.
- [ ] **Passo 5:** Commit `feat(audit): log de auditoria append-only na mesma transação`.

### Task 9: Convites de equipe e e-mail

**Arquivos:**

- Criar: `src/server/email/email.ts`, `src/modules/invitations/invitations.ts`, `tests/integration/invitations.test.ts`
- Modificar: `src/env.ts` (`RESEND_API_KEY` opcional, `EMAIL_FROM`), `src/server/auth/auth.ts` (`sendInvitationEmail` usa `EmailSender`)

**Interfaces:**

- Consome: `auth`, `requireMembership`, `can`, `recordAudit`.
- Produz:
  - `interface EmailSender { send(msg: { to: string; subject: string; html: string; text: string }): Promise<void> }`.
  - `getEmailSender(): EmailSender`. Usa o Resend se houver `RESEND_API_KEY`. Senão, usa o console, que guarda as mensagens em `sentEmails` (exportado para os testes).
  - `inviteMember(headers: Headers, tenantSlug: string, input: { email: string; role: Role }): Promise<{ invitationId: string }>`. Exige `members.manage`, e convidar um `owner` exige `members.manage_owner`. Grava o audit `member.invited`.
  - `acceptInvitation(headers: Headers, invitationId: string): Promise<{ tenantSlug: string }>`. Grava o audit `member.joined`.
  - O convite expira em **7 dias**. 🟡

- [ ] **Passo 1: Escrever os testes que falham:**
  - `manager invites front_desk → email sent containing accept link`;
  - `manager cannot invite owner → ForbiddenError`;
  - `front_desk cannot invite → ForbiddenError`;
  - `accept by matching email → member with role front_desk`;
  - `accept by different email → ForbiddenError`;
  - `expired invitation (clock +8d) → InvitationExpiredError`;
  - `accept twice → second fails`.
- [ ] **Passo 2:** Rodar. Esperado: FAIL.
- [ ] **Passo 3:** Implementar sobre `auth.api.createInvitation` e `auth.api.acceptInvitation` (conferir os nomes no Context7). Se o Better Auth não validar o e-mail do convidado, validar em `acceptInvitation`.
- [ ] **Passo 4:** Rodar. Esperado: PASS.
- [ ] **Passo 5:** Commit `feat(team): convites por papel com e-mail e expiração`.

### Task 10: Identidade visual e telas de entrada

**Use a skill `frontend-design`** (pedido do usuário; se não estiver instalada, usar `design-taste-frontend`) antes desta tarefa, seguindo a direção da spec §13.

**Arquivos:**

- Criar: `docs/design/design-system.md`, `src/app/globals.css` (tokens), `components.json` + componentes shadcn (`button`, `input`, `label`, `card`, `form`, `sonner`), `src/app/(public)/page.tsx` (placeholder da landing), `src/app/(auth)/cadastro/page.tsx` + `actions.ts`, `src/app/(auth)/entrar/page.tsx`, `src/app/(app)/painel/[tenantSlug]/layout.tsx` (shell: barra lateral no desktop, barra inferior no mobile, seletor de hotel), `src/app/(app)/painel/[tenantSlug]/page.tsx` ("Hoje" vazio), `src/app/(app)/painel/[tenantSlug]/equipe/page.tsx` (listar e convidar), `tests/e2e/signup.spec.ts`, `playwright.config.ts`

**Interfaces:**

- Consome: `registerHotel`, `requireMembership`, `listMyTenants`, `inviteMember`.
- Produz:
  - Tokens CSS em `:root` e `.dark`: `--background` (areia/linho), `--foreground` (verde-mata), `--primary` (terracota), `--success` (sálvia), `--warning` (mostarda), `--radius`.
  - Fontes: Fraunces (títulos) e Inter (texto), via `next/font`.

- [ ] **Passo 1: Escrever o E2E que falha** `signup.spec.ts`:
  - abre `/cadastro`;
  - preenche nome, e-mail, senha, "Pousada Água Viva";
  - envia;
  - espera a URL `/painel/pousada-agua-viva`, o título com "Pousada Água Viva" e o texto "30 dias de teste".
    Em seguida, num viewport de 390×844, confere que a barra inferior está visível e a lateral está oculta.
- [ ] **Passo 2:** `pnpm exec playwright test`. Esperado: FAIL.
- [ ] **Passo 3:** Implementar as telas. A Server Action de cadastro valida com o mesmo schema Zod do `registerHotel` e mostra os erros de campo em português ("Este endereço já está em uso", "E-mail já cadastrado").
- [ ] **Passo 4:** Rodar o E2E. Esperado: PASS. Depois, rodar `pnpm lint && pnpm typecheck && pnpm build`.
- [ ] **Passo 5:** Commit `feat(ui): identidade visual, cadastro, login e shell responsivo`.

### Task 11: Worker de jobs (pg-boss)

**Arquivos:**

- Criar: `src/worker/boss.ts`, `src/worker/index.ts`, `src/worker/jobs/heartbeat.ts`, `tests/integration/worker.test.ts`
- Modificar: `package.json` (scripts `worker:dev` = `tsx watch src/worker/index.ts`, `worker:build`, `worker:start`)

**Interfaces:**

- Produz:
  - `createBoss(connectionString: string): PgBoss` (schema `pgboss`, conexão owner, porque o pg-boss cria o próprio schema);
  - `registerJobs(boss: PgBoss, deps: JobDeps): Promise<void>`;
  - `type JobDeps = { now: () => Date }`;
  - `const QUEUES = { heartbeat: 'system.heartbeat' } as const`.
    As próximas fases adicionam filas aqui. O `heartbeat` grava o último horário de execução numa tabela global `worker_heartbeat(id int pk, beat_at timestamptz)`, usada para o health check.

- [ ] **Passo 1: Escrever o teste que falha:** `heartbeat job runs and updates worker_heartbeat` (iniciar o boss, `send(QUEUES.heartbeat)`, aguardar com polling até 10 s e conferir que `beat_at` está preenchido); `stop() resolves cleanly`.
- [ ] **Passo 2:** Rodar. Esperado: FAIL.
- [ ] **Passo 3:** Instalar `pg-boss@12.40.0` e conferir no Context7 a API da v12 (`createQueue`, `work`, `schedule`). Implementar, com `schedule(QUEUES.heartbeat, '* * * * *')`.
- [ ] **Passo 4:** Rodar. Esperado: PASS.
- [ ] **Passo 5:** Commit `feat(worker): pg-boss com heartbeat agendado`.

### Task 12: Variáveis de ambiente, README e CI

**Arquivos:**

- Criar: `.env.example`, `README.md`, `.github/workflows/ci.yml`, `src/app/api/health/route.ts`, `tests/integration/health.test.ts`
- Modificar: `tests/setup/global-setup.ts` (aceitar `TEST_DATABASE_URL` da CI)

**Interfaces:**

- Produz: `GET /api/health`, que responde `{ ok: true, db: 'up', worker: 'up' | 'stale' }`, com `stale` se o heartbeat tiver mais de 3 min.

- [ ] **Passo 1: Escrever o teste que falha** `health.test.ts`, chamando o handler `GET` diretamente:
  - `db up and worker stale when no heartbeat`;
  - `worker up when heartbeat < 3 min`.
- [ ] **Passo 2:** Rodar (FAIL), implementar e rodar de novo (PASS).
- [ ] **Passo 3:** Escrever o `.env.example` com **todas** as variáveis da spec §15, cada uma com um comentário de uma linha e um valor de exemplo seguro. As que entram só em fases futuras ficam marcadas `# Fase N`.
- [ ] **Passo 4:** Escrever o `ci.yml`:
  - `ubuntu-latest` com o service `postgres:17` (usuário e senha `postgres`);
  - `pnpm/action-setup` e `actions/setup-node` com Node 24 e cache pnpm;
  - `pnpm install --frozen-lockfile`;
  - `pnpm lint`, `pnpm typecheck`;
  - `pnpm test` com `TEST_DATABASE_URL`;
  - `pnpm exec playwright install --with-deps chromium && pnpm exec playwright test`;
  - `pnpm build`.
- [ ] **Passo 5:** Escrever o `README.md` com:
  - o que é o produto;
  - requisitos;
  - setup local (`pnpm i`, `pnpm db:dev` num terminal, `cp .env.example .env`, rodar `db-setup.sql`, `pnpm db:migrate`, `pnpm dev` e `pnpm worker:dev`);
  - testes;
  - arquitetura (regra do `withTenant`);
  - deploy (Railway, preenchido na Fase 6).
- [ ] **Passo 6:** Verificação completa: `pnpm lint && pnpm typecheck && pnpm test && pnpm exec playwright test && pnpm build`. Esperado: tudo verde, com a saída mostrada ao usuário.
- [ ] **Passo 7:** Commit `chore: CI, health check, .env.example e README`.

---

## Fora desta fase (vai para os planos seguintes)

- Login por PIN da Limpeza em dispositivo autorizado → Fase 5 (governança).
- Rate limiting próprio das rotas públicas e criptografia AES-GCM de tokens → Fase 3 (são as primeiras rotas públicas e os primeiros tokens).
- Seletor de hotel com troca rápida: o mínimo entra aqui (Tarefa 10), e o refinamento fica para a Fase 6.
