# Fase 6B: cartão recorrente, e-mails de cobrança, produção e pacote jurídico — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** O piloto em https://phzm.com.br ganha monitor, backup fora da VM e runbook. O Dono recebe
e-mails de cobrança e pode redefinir a senha. Os termos ganham versões, histórico de aceite e
reaceite. A assinatura pode ser paga no cartão pelo `/preapproval` do Mercado Pago da plataforma,
desligada por padrão e testada só com o `FakeMp`.

**Architecture:**
- Quatro PRs verdes, na ordem da spec §9: produção (Tarefas 1–3), outbox e e-mails com reset de
  senha (4–9), termos (10–12) e cartão (13–19).
- Uma migração só (`fase6b_cartao_emails_termos`), entregue no PR 2 com todas as tabelas: as do
  cartão e dos termos ficam vazias até os PRs seguintes 🟡 (a spec §6 pede uma migração; tabela
  vazia não quebra nada e evita três migrações conflitando com a 5B).
- E-mail de cobrança sai só pelo worker: o evento grava `billing_notification` na mesma transação, e
  a fila `billing.notify` envia. O cartão usa `getPlatformMp()`, nunca o token do hotel. O crédito
  de período passa por uma função só, `creditSubscriptionPeriod`.

**Tech Stack:** Next.js 16.4 (ler `node_modules/next/dist/docs/` antes de rota, page, action ou
redirect), Prisma 7 + Postgres RLS, Zod 4, pg-boss (só worker), Better Auth 1.7.29, Resend 6.41,
Sentry 11, Vitest, Playwright, bash + docker compose na VM Oracle.

**Spec:** `docs/superpowers/specs/2026-12-22-fase-6b-cobranca-recorrente-producao-design.md`. A §11
prevalece sobre o texto anterior da spec. A spec da 6A (`2026-12-18-fase-6-assinatura-onboarding-design.md`)
vale onde a 6B não diz nada.

## Global Constraints

- **Banco:**
  - toda tabela nova com `tenant_id` tem RLS ENABLE + FORCE, política `tenant_isolation` igual às
    outras, entrada em `tests/integration/rls-structure.test.ts` e teste de isolamento entre dois
    hotéis;
  - consultas de hotel em `withTenant`; a conexão owner (`ownerQuery`) só lista ids no worker;
  - o web nunca usa `DATABASE_URL_OWNER` nem pg-boss;
  - migração não destrutiva (expand/contract): o auto-deploy volta o código, não o schema;
  - `ALTER TYPE ... ADD VALUE` não é usado pela própria migração.
- **Dinheiro:** centavos em todo lugar; reais só dentro de `src/modules/payments/mp/http-client.ts`.
- **Zod** em toda fronteira: actions, webhook, respostas do MP no http-client, variáveis novas em
  `src/env.ts`.
- **Auditoria:** `recordAudit` em toda mudança, sem dado pessoal. E-mail é dado pessoal: nunca em
  `audit_log.metadata`, `billing_notification.data`, `last_error`, log ou Sentry. Alertas seguem o
  padrão atual: `metadata.alert: true` mais `console.error(JSON.stringify({ event, ids }))`.
- **Cartão:** nenhum dado do cartão (número, final, bandeira, validade, token) em tipo, banco ou
  log. `payerEmail` vai só ao MP.
- **Flag:** `MP_PLATFORM_CARD_ENABLED === '1'` controla só a ativação nova. Sync, webhook,
  varredura, troca de plano e cancelamento rodam sempre que `getPlatformMp()` não é nulo.
- **Fake:** `FakeMp` só com `MP_FAKE=1` e `APP_URL` local (trava de `get-client.ts`). O mesmo vale
  para `EMAIL_CONSOLE=1` e `TERMS_E2E_VERSION=1`.
- **Valores fixos da spec:** `start_date` = `paidUntil − 3 dias` ou agora + 10 min; `PENDING`
  reaproveitável por 24 h; `PENDING` cancelado após 7 dias; varredura a cada 30 min com janela de
  45 dias e lotes de 100; `billing.notify` a cada minuto, 50 linhas por vez, reserva de 5 min, espera
  de 1, 5, 30, 120 e 720 min e `FAILED` na 6ª falha; `DUE_SOON` em 7, 3 e 1 dia; `PAST_DUE` com
  cartão `AUTHORIZED` adiado para `paidUntil + 48 h`; aviso de termos ≥ 15 dias; senha com mínimo 10
  (`MIN_PASSWORD_LENGTH`); reset limitado a 3 por e-mail e 10 por IP por hora.
- **Permissões** só em `src/server/auth/permissions.ts`. Nova: `terms.accept` = `['owner']`. Toda
  action nova entra em `tests/integration/actions-auth.test.ts` com teste de recusa (observação
  0049). Rota HTTP nova ou alterada tem teste de recusa.
- **Limpeza de testes (observação 0054):** toda tabela nova entra, na ordem das FKs, em:
  - `tests/setup/factories.ts` `deleteTenantAsOwner`;
  - `tests/e2e/support/map-seed.ts` `resetHotel`;
  - `tests/integration/audit.test.ts` (o delete de organization, linhas ~176–179);
  - `tests/integration/room-limit.test.ts` (o delete de `subscription`, linha ~113).
- **Interface:** pt-BR, frases curtas, mobile primeiro, alvos de 44 px, sem rolagem horizontal,
  status nunca só pela cor, página nova com `loading.tsx`.
- **Testes:** nunca no Postgres de dev (54320), nunca `prisma migrate reset`. Vitest um projeto por
  vez e `--maxWorkers=1`:
  - `pnpm exec vitest run --project unit --maxWorkers=1 <arquivos>`;
  - `pnpm exec vitest run --project integration --maxWorkers=1 <arquivos>`.
  Build e Playwright só pelo controlador, com o dev server parado.
- **Git:** pathspecs explícitos; mensagens `tipo(escopo): descrição` em português, terminando com
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Cada PR parte de `origin/main`
  atualizada (AGENTS.md). Não tocar nos arquivos da 5B (`docs/superpowers/specs/2026-12-22-fase-5b-*`).
- **Conflito com a 5B:** se a 5B entrar antes, refazer a migração da 6B com timestamp posterior e
  resolver `prisma/schema.prisma` e `.env.example` no merge; rodar `pnpm db:drift`.

## Review Focus

1. **Usuário Dono num hotel e Recepção em outro** → o reaceite usa o papel do hotel da URL: no hotel
   em que é Recepção, só a faixa; no hotel em que é Dono, o redirecionamento. Teste na Tarefa 11.
2. **`DUE_SOON` ou `PAST_DUE` pendente e o hotel paga antes do envio** (o `paidUntil` muda) → a
   linha vira `SKIPPED`, nenhum e-mail sai, e o novo `paidUntil` gera chaves novas no tick seguinte.
   Teste na Tarefa 8.
3. **Hotel sem nenhum Dono** (Dono removido, só Gerente) → a notificação vira `SKIPPED` com
   `last_error = 'NO_RECIPIENTS'`, sem retentativa infinita e sem mandar para o Gerente. Teste na
   Tarefa 8.
4. **Link de redefinição usado duas vezes, ou depois de vencido** → a segunda vez recusa com "Este
   link não vale mais. Peça outro." e a senha não muda de novo. Teste na Tarefa 9.
5. **`payerEmail` diferente do e-mail de login** → aparece só em `FakeMp.calls`; nenhuma linha de
   `audit_log`, `card_preapproval` ou `billing_notification` contém o endereço. Teste na Tarefa 14.

---

## PR 1 — Produção

### Task 1: Sentry com ambiente e commit, e limite de logs do Docker

**Files:**
- Create: `src/server/observability/sentry-env.ts`
- Modify:
  - `src/instrumentation.ts`, `src/worker/sentry.ts` (usar `sentryRuntimeOptions`);
  - `Dockerfile` (`ARG GIT_SHA=unknown` e `ENV SENTRY_RELEASE=$GIT_SHA` no **fim** dos estágios
    `worker` e `web`, depois das cópias; não no topo do `runtime`, senão o ARG muda a cada commit e
    refaz a cópia do `node_modules` em todo deploy na VM);
  - `deploy/oracle/docker-compose.yml` (`build.args.GIT_SHA: ${GIT_SHA:-unknown}` só em `release`
    (que gera a imagem `phzm-worker`) e `web`, os dois que têm `build:`; o `worker` só usa
    `image: phzm-worker` e não ganha bloco `build`; `logging: { driver: json-file, options:
    { max-size: "10m", max-file: "5" } }` em todos os serviços);
  - `deploy/oracle/auto-deploy.sh` (`GIT_SHA="$(git rev-parse HEAD)"` como prefixo de ambiente só no
    `$compose up -d --build`, nas duas chamadas; ex.: `if GIT_SHA="$(git rev-parse HEAD)" $compose up -d --build ...`);
  - `src/env.ts`, `.env.example` (`APP_ENV`, `SENTRY_RELEASE`, opcionais).
- Test: `tests/unit/sentry-env.test.ts`, `tests/unit/oracle-deploy.test.ts`

**Interfaces — Produces:**
- `sentryRuntimeOptions(env: NodeJS.ProcessEnv): { environment: string | undefined; release: string | undefined }`:
  - `environment = APP_ENV ?? RAILWAY_ENVIRONMENT_NAME ?? NODE_ENV`;
  - `release = SENTRY_RELEASE ?? RAILWAY_GIT_COMMIT_SHA`; o valor `'unknown'` (padrão do build sem
    `GIT_SHA`) vira `undefined` 🟡.

- [ ] **Step 1: testes que falham.**
  - `sentryRuntimeOptions({ APP_ENV: 'production', RAILWAY_ENVIRONMENT_NAME: 'staging', NODE_ENV: 'production' }).environment === 'production'`;
  - sem `APP_ENV`, `RAILWAY_ENVIRONMENT_NAME: 'staging'` → `'staging'`; sem os dois → `NODE_ENV`;
  - `SENTRY_RELEASE: 'abc123'` com `RAILWAY_GIT_COMMIT_SHA: 'zzz'` → `release === 'abc123'`;
  - `SENTRY_RELEASE: 'unknown'` → `release === undefined`;
  - `oracle-deploy.test.ts` lê os arquivos como texto:
    - o número de blocos `logging:` em `docker-compose.yml` é igual ao número de serviços (5);
    - `docker-compose.yml` contém `GIT_SHA: ${GIT_SHA:-unknown}` duas vezes (`release` e `web`);
    - `Dockerfile` contém `ARG GIT_SHA` e `ENV SENTRY_RELEASE=$GIT_SHA` dentro dos estágios `worker` e `web` (depois do `FROM ... AS worker`/`AS web` e antes do próximo `FROM`);
    - toda linha de `auto-deploy.sh` com `up -d --build` contém `GIT_SHA="$(git rev-parse HEAD)"` antes de `$compose` (a linha pode começar com `if`).
- [ ] **Step 2:** `pnpm exec vitest run --project unit --maxWorkers=1 tests/unit/sentry-env.test.ts tests/unit/oracle-deploy.test.ts` → FAIL.
- [ ] **Step 3:** implementar. **Step 4:** mesmo comando → PASS; `pnpm typecheck`; `bash -n deploy/oracle/auto-deploy.sh`; se o Docker estiver no PC, `docker compose -f deploy/oracle/docker-compose.yml config -q` sai 0.
- [ ] **Step 5: commit** `feat(observabilidade): Sentry com ambiente e commit da imagem, e limite de logs no compose`.

### Task 2: Backup cifrado fora da VM, restauração, heartbeats e crontab

**Files:**
- Create: `deploy/oracle/restore.sh`, `deploy/oracle/crontab`, `deploy/oracle/.env.example`
- Modify: `deploy/oracle/backup.sh`, `deploy/oracle/auto-deploy.sh`
- Test: `tests/unit/oracle-deploy.test.ts` (estender)

**Interfaces — Produces (contrato dos scripts):**
- Leitura de variáveis: função `env_get KEY` em cada script, `grep -m1 "^KEY=" /opt/phzm/deploy/oracle/.env | cut -d= -f2-`, sem `source` e sem exportar outras chaves. Chave ausente → vazio.
- `backup.sh --pre-deploy`: só dump local `pre-deploy-phzm-<data>.dump` (`pg_dump -Fc`), retenção
  local 3 dias, sem envio e sem ping. Falha do `pg_dump` sai ≠ 0.
- `backup.sh` (sem argumento, cron 03:30):
  1. `pg_dump -Fc` → `age -r "$BACKUP_AGE_RECIPIENT"` → `phzm-<data>.dump.age` local;
  2. `rclone --config /opt/phzm/rclone.conf copy <arquivo> r2:phzm-backups/daily/`; no dia 1, também
     `r2:phzm-backups/monthly/`;
  3. retenção remota: `rclone delete --min-age 30d r2:phzm-backups/daily/` e `--min-age 365d` no
     `monthly/` 🟡;
  4. retenção local: `find` de 14 dias para `phzm-*.sql.gz` e `phzm-*.dump.age`, 3 dias para
     `pre-deploy-*`;
  5. sucesso: `curl -fsS -m 10 --retry 3 "$HC_BACKUP_URL"`; falha de `age` ou `rclone`, ou falta de
     `BACKUP_AGE_RECIPIENT`/`rclone.conf`: grava no log, `curl ... "$HC_BACKUP_URL/fail"` e sai 0 se o
     dump local existe (sem recipient, o dump local fica sem cifra, como hoje). Sem `HC_BACKUP_URL`,
     não pinga.
- `auto-deploy.sh`: chama `bash "$app/deploy/oracle/backup.sh" --pre-deploy`; pinga
  `"$HC_DEPLOY_URL"` quando o deploy termina saudável e `"$HC_DEPLOY_URL/fail"` no rollback ou quando
  o site fica fora depois de voltar.
- `restore.sh <arquivo|r2:caminho> [chave-age]`:
  - `r2:` baixa com `rclone copyto` para `/tmp`;
  - `.sql.gz` → `gunzip | psql`; `.dump.age` → `age -d -i <chave> | pg_restore --no-owner`;
  - sempre num banco novo `phzm_restore` (recusa se já existe, com mensagem para apagar à mão);
  - `psql` e `pg_restore` rodam no contêiner: `docker compose exec -T postgres ...` (a VM não tem
    garantia de cliente Postgres no host);
  - imprime `tenants=<n> reservas=<n>` e `decifra=ok|falhou`. A checagem decifra um
    `billing_document_enc` ou `mp_connection` sem imprimir o valor, assim:
    `docker run --rm -i -e PAYMENTS_ENCRYPTION_KEY node:24-slim node -e '<AES-256-GCM inline: base64 → iv 12 | tag 16 | corpo>'`.
    A imagem `runtime` não leva `src/`, então não dá para importar `openSecret`; o snippet inline
    repete o formato. A chave vem do `.env` por `env_get` e vai por variável de ambiente
    (`PAYMENTS_ENCRYPTION_KEY="$(env_get PAYMENTS_ENCRYPTION_KEY)" docker run -e PAYMENTS_ENCRYPTION_KEY ...`),
    nunca por argv (apareceria no `ps`); o valor cifrado vai por stdin; a saída é só `ok` ou `falhou`.
- `crontab`: `30 3 * * * bash /opt/phzm/deploy/oracle/backup.sh >> /opt/phzm/backup.log 2>&1` e
  `*/5 * * * * bash /opt/phzm/deploy/oracle/auto-deploy.sh >> /opt/phzm/deploy.log 2>&1` (manter os
  caminhos de log que o README já usa, se diferentes).
- `.env.example` da VM: `HC_BACKUP_URL=`, `HC_DEPLOY_URL=`, `BACKUP_AGE_RECIPIENT=`, `APP_ENV=production`, cada uma com uma linha de comentário.

- [ ] **Step 1: testes que falham** (`oracle-deploy.test.ts`, texto):
  - `backup.sh` tem o ramo `--pre-deploy` e não chama `rclone` nem `curl` dentro dele;
  - `backup.sh` cita os dois padrões `phzm-*.sql.gz` e `*.dump.age` no `find`;
  - nenhum script faz `source` ou `.` do `.env` (regex `^\s*(source|\.)\s+.*\.env`);
  - `auto-deploy.sh` chama `backup.sh --pre-deploy`;
  - `crontab` tem exatamente as duas linhas (03:30 e `*/5`);
  - `deploy/oracle/.env.example` tem as 4 chaves.
- [ ] **Step 2:** FAIL. **Step 3:** implementar. **Step 4:** PASS; `bash -n` nos três scripts; `shellcheck deploy/oracle/*.sh` se disponível (anotar no relatório se não estiver).
- [ ] **Step 5: commit** `feat(deploy): backup cifrado no R2, restauração testável, heartbeats e crontab versionado`.

### Task 3: Runbook e README (fecha o PR 1)

**Files:**
- Create: `docs/operacao/runbook.md`
- Modify: `README.md` ("Piloto no servidor próprio" aponta para o runbook; as linhas 370 e 516 e o
  roadmap trocam "6B: ir ao ar" por "6B: cobrança no cartão, e-mails, operação e jurídico")

**Conteúdo do runbook** (seções, na ordem da spec §5.7 item 9): onde está cada coisa; cofre (chave
privada `age` e cópia do `.env`, com dono e Mantovani, atualizar a cada `set-secret.sh`); UptimeRobot
(keyword `"worker":"up"` em `/api/health` a cada 5 min e HTTP em `/`); Healthchecks (backup 1 dia +
2 h; deploy só falha) e conferir o primeiro ping; Sentry (alerta de problema novo ou > 10 eventos/h
no worker); e-mail de produção (domínio no Resend, SPF, DKIM, DMARC `none` → `quarantine` após uma
semana, `EMAIL_REPLY_TO`); site fora; deploy falhou (`deploy.log`, `deploy-failed`); rollback e a regra
de migração; restaurar (local e R2) com a checagem de decifração e o teste mensal com tabela de datas;
recriar a VM do zero (incluindo `apt install age rclone`) com tempo estimado em branco; risco da Always Free ociosa e a decisão de Pay As
You Go com alerta de orçamento de R$ 1; girar segredos (`PAYMENTS_ENCRYPTION_KEY` não gira);
verificações manuais da spec §8 "Produção" com coluna de data. As seções "Estorno em dobro" e "Ligar
o cartão" entram na Tarefa 19.

- [ ] **Step 1:** escrever o runbook e o README.
- [ ] **Step 2: gate do PR 1 (controlador):** `pnpm format:check`, `pnpm lint`, `pnpm typecheck`,
  `pnpm exec vitest run --project unit --maxWorkers=1`, depois `--project integration --maxWorkers=1`,
  `pnpm build`, `pnpm worker:build`, `npx playwright test`.
- [ ] **Step 3: commit** `docs(operacao): runbook do piloto e README apontando para ele`. Abrir o PR 1.

---

## PR 2 — Outbox, e-mails de cobrança e esqueci minha senha

### Task 4: Migração da 6B e rotinas de limpeza

**Files:**
- Create: `prisma/migrations/<timestamp>_fase6b_cartao_emails_termos/migration.sql`
- Modify: `prisma/schema.prisma`, `tests/setup/factories.ts`, `tests/e2e/support/map-seed.ts`,
  `tests/integration/audit.test.ts`, `tests/integration/room-limit.test.ts`,
  `tests/integration/rls-structure.test.ts`
- Test: `tests/integration/fase6b-schema.test.ts`

**Interfaces — Produces (Prisma, nomes em camelCase com `@map` snake_case, como o schema atual):**
- `SubscriptionPaymentMethod` ganha `CARD_MP`.
- `enum CardSubscriptionStatus { PENDING AUTHORIZED PAUSED CANCELLED }`.
- `CardPreapproval { id uuid, tenantId, preapprovalId String @unique, status CardSubscriptionStatus, cardPlan PlanKey, cardCycle BillingCycle, cardAmount Int, cardAmountPending Int?, startDate DateTime, initPoint String?, createdAt, authorizedAt DateTime?, cancelledAt DateTime? }`, `@@index([status])`, `@@map("card_preapproval")`.
- `Subscription.cardPreapprovalId String? @db.Uuid` → FK `card_preapproval(id)`.
- `SubscriptionPayment` ganha `providerAuthorizedPaymentId String? @unique`, `reversedAt DateTime?`, `reversalStatus String?`.
- `enum BillingNotificationKind { DUE_SOON PAST_DUE RESTRICTED SUSPENDED PAYMENT_CONFIRMED CARD_PAYMENT_FAILED CARD_CANCELLED TERMS_UPDATED }`; `enum BillingNotificationStatus { PENDING SENDING SENT SKIPPED FAILED }`.
- `BillingNotification { id uuid, tenantId, kind, dedupeKey String, data Json, status @default(PENDING), attempts Int @default(0), nextAttemptAt DateTime @default(now()), lockedUntil DateTime?, sentAt DateTime?, lastError String?, createdAt }`, `@@unique([tenantId, dedupeKey])`, índice parcial `(status, next_attempt_at) where status = 'PENDING'` (no SQL).
- `enum TermsAcceptanceSource { SIGNUP REACCEPT }`; `TermsAcceptance { id uuid, tenantId, userId String (sem FK), version String, source TermsAcceptanceSource, acceptedAt DateTime }`, `@@index([tenantId, acceptedAt(sort: Desc)])`.
- **SQL além do Prisma:**
  - RLS ENABLE + FORCE e `tenant_isolation` nas três tabelas; `GRANT` como nas outras;
  - políticas do owner (padrão `owner_*` do repositório, ex.: `owner_subscription_payment_lookup`,
    `owner_consume_state_update`), porque a conexão owner e as funções `SECURITY DEFINER` leem
    tabelas com FORCE RLS:
    - `CREATE POLICY owner_card_preapproval_lookup ON "card_preapproval" FOR SELECT TO CURRENT_USER USING (true);`
      (lookup, left join do `platform_subscription_overview`, listagem do `DUE_SOON` e da varredura);
    - `owner_billing_notification_select` (`FOR SELECT`) e `owner_billing_notification_update`
      (`FOR UPDATE ... USING (true) WITH CHECK (true)`) em `billing_notification`, `TO CURRENT_USER`
      (reserva `SENDING` e liberação feitas pelo owner no `billing.notify`);
  - backfill de `terms_acceptance` feito **antes** do `ENABLE`/`FORCE ROW LEVEL SECURITY` dessa tabela;
    a leitura de `audit_log` no backfill usa uma política temporária
    `CREATE POLICY owner_backfill_audit ON "audit_log" FOR SELECT TO CURRENT_USER USING (true);`
    removida (`DROP POLICY`) no fim da mesma migração; se isso for frágil, usar só o `member` owner
    mais antigo (registrar a escolha no relatório);
  - `REVOKE UPDATE, DELETE, TRUNCATE ON "terms_acceptance" FROM phzm_app;` e o mesmo `FROM PUBLIC` (padrão de `20261201160000_audit_append_only`);
  - `subscription_preapproval_lookup(p_preapproval_id text) returns table(tenant_id uuid)`, `SECURITY DEFINER`, `set search_path = public`, `REVOKE ... FROM PUBLIC`, `GRANT EXECUTE ... TO phzm_app`;
  - `DROP FUNCTION platform_subscription_overview(); CREATE ...` com as colunas atuais mais `card_status text`, `card_amount int`, `card_amount_pending int` do preapproval vigente (`left join card_preapproval on id = subscription.card_preapproval_id`), mesmos grants;
  - backfill de `terms_acceptance`: uma linha por `subscription` com `terms_version` não nulo; `user_id` = `actor_user_id` da auditoria `tenant.terms_accepted` mais antiga do hotel, senão o `member` `role = 'owner'` mais antigo; `source = 'SIGNUP'`; `accepted_at = coalesce(terms_accepted_at, now())`; hotel sem ninguém fica sem linha.
- **Limpeza:** ordem `billing_notification`, `terms_acceptance`, `subscription_payment`, `subscription`, `card_preapproval` (a `subscription` aponta para `card_preapproval`), antes de `organization`. Em `resetHotel`, acrescentar `'billing_notification'`, `'terms_acceptance'`, `'card_preapproval'` depois de `'subscription'`.

- [ ] **Step 1: testes que falham.**
  - RLS forçado e `tenant_isolation` nas três tabelas (`rls-structure.test.ts`);
  - estrutura: `pg_policies` tem `owner_card_preapproval_lookup`, `owner_billing_notification_select`
    e `owner_billing_notification_update`, e não tem `owner_backfill_audit` (o teste de comportamento
    não pega a falta, porque roda com o owner `postgres` superusuário, que ignora RLS);
  - o app no hotel A não lê nem insere linha das três tabelas com `tenant_id` do hotel B;
  - `terms_acceptance`: `UPDATE` e `DELETE` como `phzm_app` e como `phzm_web` falham com permissão negada;
  - segunda `billing_notification` com o mesmo `(tenant_id, dedupe_key)` viola a unicidade; com outro hotel, entra;
  - `subscription_preapproval_lookup('PA-1')` devolve o hotel de uma linha inserida pela owner, e nada para id desconhecido;
  - `platform_subscription_overview()` devolve `card_status` nulo para hotel sem cartão e `'AUTHORIZED'` com o vigente;
  - backfill: um hotel criado antes da migração (fábrica que grava `termsVersion`) tem uma linha `SIGNUP` com o ator da auditoria;
  - `deleteTenantAsOwner` apaga um hotel com uma linha em cada tabela nova sem erro.
- [ ] **Step 2:** FAIL. **Step 3:** `pnpm prisma migrate dev --create-only` contra o banco de teste ou o shadow (nunca 54320), completar o SQL. **Step 4:** PASS; `pnpm db:drift` limpo; rodar `tests/integration/platform-admin.test.ts` e `audit.test.ts`.
- [ ] **Step 5: commit** `feat(billing): migração da 6B com cartão, outbox de e-mail e histórico de aceites`.

### Task 5: Transporte de e-mail

**Files:**
- Create: `src/server/email/escape.ts`
- Modify: `src/server/email/email.ts`, `src/modules/invitations/invitation-email.ts` (importar o
  `escapeHtml` extraído), `src/env.ts`, `.env.example`, `playwright.config.ts` (`EMAIL_CONSOLE: '1'`
  e `RESEND_API_KEY: ''` no `webServer.env`; o Resend tem precedência, e um `.env` local ou do CI
  com a chave mandaria e-mail de verdade no E2E)
- Test: `tests/unit/email.test.ts` (estender), `tests/unit/env.test.ts` (estender)

**Interfaces — Produces:**
- `escapeHtml(value: string): string` (mesmo comportamento do atual).
- `EmailMessage` ganha `replyTo?: string` e `idempotencyKey?: string`.
- `EMAIL_REPLY_TO: z.email().optional()`; `EMAIL_CONSOLE: z.enum(['1']).optional()`.
- `getEmailSender()`: com `RESEND_API_KEY` → Resend (passa `replyTo` e, no segundo argumento de
  `resend.emails.send`, `{ idempotencyKey }`); senão, em produção, console só com
  `EMAIL_CONSOLE === '1'` e `APP_URL` local (mesma regra de `appUrlIsLocal` do `get-client.ts`;
  extrair para `src/server/http/local-app-url.ts` se ainda não for compartilhada); senão lança como hoje.
- Console sender: `console.info('[email] dominio=<dominio do destinatário> assunto="..."')`, sem o endereço.
- Quem monta e-mail usa `replyTo: env.EMAIL_REPLY_TO` quando definido.

- [ ] **Step 1: testes que falham.**
  - o console sender com `to: 'ana@exemplo.com.br'` loga `dominio=exemplo.com.br` e nenhuma saída contém `ana@`;
  - `NODE_ENV=production`, sem `RESEND_API_KEY`, `EMAIL_CONSOLE=1`, `APP_URL=http://localhost:3100` → console;
  - o mesmo com `APP_URL=https://phzm.com.br` → lança;
  - `escapeHtml('<b>"&\'')` === `'&lt;b&gt;&quot;&amp;&#39;'` (ou o que o atual produz, conferido antes);
  - `EMAIL_REPLY_TO=nao-email` → erro de env.
- [ ] **Step 2:** FAIL. **Step 3:** implementar (conferir a assinatura do `send` do Resend 6.41 em `node_modules/resend/dist/index.d.mts`). **Step 4:** PASS; `tests/integration/invitations.test.ts` verde.
- [ ] **Step 5: commit** `feat(email): reply-to, idempotência, console no E2E e log sem endereço`.

### Task 6: Textos dos e-mails de cobrança e a função de enfileirar

**Files:**
- Create: `src/modules/billing/billing-emails.ts`, `src/modules/billing/notifications.ts`
- Test: `tests/unit/billing-emails.test.ts`, `tests/unit/billing-notifications.test.ts`

**Interfaces — Produces:**
- `type BillingNotificationData = { paidUntil?: string; amount?: number; periodEnd?: string; plan?: PlanKey; version?: string; effectiveAt?: string; days?: 1 | 3 | 7 }` (só isso; nada pessoal).
- `buildBillingEmail(kind: BillingNotificationKind, ctx: { hotelName: string; slug: string; appUrl: string; timezone: string; hasCard: boolean; replyTo?: string; data: BillingNotificationData }): { subject: string; text: string; html: string }`. Assuntos:
  - `DUE_SOON`: `Sua assinatura do Phzm Hotel vence em ${days} dias` (`1 dia` no singular);
  - `PAST_DUE`: `Pagamento em atraso: ${hotelName}`;
  - `RESTRICTED`: `Reservas novas bloqueadas: ${hotelName}`;
  - `SUSPENDED`: `Painel suspenso: ${hotelName}`;
  - `PAYMENT_CONFIRMED`: `Pagamento confirmado: ${hotelName} até ${dd/MM/yyyy de periodEnd no fuso}`;
  - `CARD_PAYMENT_FAILED`: `A cobrança no cartão não passou`;
  - `CARD_CANCELLED`: `A cobrança automática no cartão foi cancelada`;
  - `TERMS_UPDATED`: `Os Termos de uso do Phzm Hotel vão mudar em ${dd/MM/yyyy de effectiveAt}`.
  - Corpo: textos de prazo e estado vêm de `dueLabel`, `payByLabel` e `statusText` de `status-text.ts`. Com `hasCard` e kind de atraso, a frase `A cobrança no cartão não passou. Atualize o cartão no Mercado Pago ou pague por Pix.` Botão para `${appUrl}/${slug}/assinatura` (`/${slug}/termos-atualizados` no `TERMS_UPDATED`). Rodapé com `replyTo` se houver. Todo valor interpolado no HTML passa por `escapeHtml`.
- `enqueueBillingNotification(tx: TenantTx, tenantId: string, kind: BillingNotificationKind, dedupeKey: string, data: BillingNotificationData, opts?: { nextAttemptAt?: Date; status?: 'PENDING' | 'SKIPPED' }): Promise<boolean>`: `insert ... on conflict (tenant_id, dedupe_key) do nothing`; `true` se entrou.
- Chaves: `dueKey(paidUntil: Date, days: 1|3|7)` = `due:${iso}:${days}`; `statusKey(to, paidUntil)` = `status:${to}:${iso}`; `paidKey(id)` = `paid:${id}`; `cardFailedKey(id)` = `card_failed:${id}`; `cardCancelledKey(id)` = `card_cancelled:${id}`; `termsKey(version)` = `terms:${version}`.
- `dueSoonThreshold(paidUntil: Date, now: Date, tz: string): 1 | 3 | 7 | null`: dias de calendário entre `todayIn(tz, now)` e a data local de `paidUntil`; `≤ 0` → `null`; `1` → 1; `2..3` → 3; `4..7` → 7; `> 7` → `null`.

- [ ] **Step 1: testes que falham.**
  - um teste por `kind` conferindo o assunto exato acima, com `hotelName: 'Pousada Sol'` e `timezone: 'America/Sao_Paulo'`;
  - `hotelName: '<script>x</script>'` → o `html` contém `&lt;script&gt;` e não contém `<script>`;
  - o texto do `PAST_DUE` contém exatamente `payByLabel(paidUntil, tz)`;
  - `hasCard: true` no `PAST_DUE` → contém a frase do cartão; `false` → não contém;
  - `dueSoonThreshold` com `paidUntil = 2027-01-10T03:00Z`, tz São Paulo: em `2027-01-03T12:00-03:00` → 7; em `2027-01-02T12:00-03:00` → `null`; em `2027-01-07T12:00-03:00` → 3; em `2027-01-09T23:30-03:00` → 1; em `2027-01-10T08:00-03:00` → `null`;
  - `dueKey(new Date('2027-01-10T03:00:00Z'), 3) === 'due:2027-01-10T03:00:00.000Z:3'`.
- [ ] **Step 2:** FAIL. **Step 3:** implementar. **Step 4:** PASS.
- [ ] **Step 5: commit** `feat(billing): textos dos e-mails de cobrança e chaves da outbox`.

### Task 7: Crédito de período único e notificações gravadas nos eventos

**Files:**
- Create: `src/modules/billing/status-change.ts`
- Modify: `src/modules/billing/subscription-sync.ts`, `src/worker/jobs/billing-tick.ts`,
  `src/modules/billing/platform-admin.ts` (`extendTrial`), `tests/integration/billing-tick.test.ts`
  (o resultado ganha campos)
- Test: `tests/integration/subscription-approve.test.ts` (estender), `tests/integration/billing-notifications-enqueue.test.ts`

**Interfaces — Consumes:** Tarefas 4 e 6. **Produces:**
- `creditSubscriptionPeriod` fica em `subscription-sync.ts` (spec §5.1); `status-change.ts` guarda só `recordStatusChange`.
- `creditSubscriptionPeriod(tx: TenantTx, tenantId: string, payment: { id: string; plan: PlanKey; billingCycle: BillingCycle; amount: number; createdAt: Date }, now: Date): Promise<{ periodStart: Date; periodEnd: Date; status: TenantStatus; planApplied: boolean }>` (`planApplied = !newer`, usado pelo alerta `subscription.late_payment` e, na Tarefa 15, pelo `card_late_payment`): o miolo atual de `approveSubscriptionPayment` (período D7, regra do `newer`, `periodStart`/`periodEnd` na linha, upsert da `Subscription`, status, audit `subscription.paid`, mudança de status por `recordStatusChange`) mais `enqueueBillingNotification(..., 'PAYMENT_CONFIRMED', paidKey(payment.id), { amount, periodEnd, plan })`. Não lê nem muda o `status` da linha.
- `approveSubscriptionPayment` mantém assinatura e retorno: trava o tenant, lê a linha `for update`, `'ALREADY'` se `APPROVED`, senão marca `APPROVED`/`approvedAt`, chama `creditSubscriptionPeriod` e grava o alerta `subscription.late_payment` como hoje, com `planApplied` do retorno.
- `recordStatusChange(tx: TenantTx, tenantId: string, change: { from: TenantStatus; to: TenantStatus; paidUntil: Date; actorUserId: string | null }): Promise<void>`: audita `subscription.status_changed {from, to}` e, se `to` ∈ {`PAST_DUE`, `RESTRICTED`, `SUSPENDED`}, enfileira `statusKey(to, paidUntil)` com `{ paidUntil }`. `PAST_DUE` com o preapproval vigente `AUTHORIZED` (`subscription.card_preapproval_id` → `card_preapproval.status`) → `nextAttemptAt = paidUntil + 48 h`. Substitui as três auditorias diretas (`applyStatus`, `extendTrial`, aprovação).
- `runBillingTick` ganha o passo `DUE_SOON` e devolve `{ changed, expired, dueSoon }` (a Tarefa 11 soma `termsNotices`):
  - owner lista hotéis com `status` ≠ `SUSPENDED`, sem preapproval vigente `AUTHORIZED`, com `paidUntil`;
  - para cada um, `dueSoonThreshold`; se não nulo, em `withTenant`: se já existe chave de limiar menor ou igual para o mesmo `paidUntil`, nada; senão grava os limiares maiores como `SKIPPED` e o limiar atual como `PENDING` com `{ paidUntil, days }`.

- [ ] **Step 1: testes que falham.**
  - Pix aprovado em `PAST_DUE` → uma linha `PAYMENT_CONFIRMED` com chave `paid:<id>` e `data.amount` 19900; aprovar de novo → `'ALREADY'` e ainda uma linha;
  - `creditSubscriptionPeriod` chamado para uma linha `MANUAL` já `APPROVED` estende `currentPeriodEnd` em 1 mês (prova que não olha o status);
  - tick com `TRIAL` vencido há 1 dia → `PAST_DUE` e uma notificação `status:PAST_DUE:<paidUntil>`; rodar de novo → nenhuma nova;
  - mesmo cenário com preapproval vigente `AUTHORIZED` (inserido pela owner) → `next_attempt_at = paidUntil + 48 h`;
  - `extendTrial` de `RESTRICTED` para `TRIAL` não grava notificação; um `extendTrial` curto que deixa `PAST_DUE` grava;
  - `DUE_SOON`: hotel com 1 dia restante avaliado pela primeira vez → uma linha `PENDING` `due:…:1` e as linhas `due:…:3` e `due:…:7` `SKIPPED`; hotel avaliado com 7, depois com 3 → `PENDING` em 7 e em 3; com 2 dias depois de já ter a chave 1 → nada novo; hotel com cartão `AUTHORIZED` → nenhuma;
  - os testes atuais de `billing-tick.test.ts` passam com o novo formato do resultado.
- [ ] **Step 2:** FAIL. **Step 3:** implementar. **Step 4:** PASS, mais `subscription-charge`, `platform-webhook`, `platform-admin` e `billing-tick` verdes.
- [ ] **Step 5: commit** `refactor(billing): crédito de período único e notificações de cobrança na outbox`.

### Task 8: Job `billing.notify`

**Files:**
- Create: `src/worker/jobs/billing-notify.ts`
- Modify: `src/worker/boss.ts` (`QUEUES.billingNotify = 'billing.notify'`, `'* * * * *'`), `tests/integration/worker.test.ts` (agendamento)
- Test: `tests/integration/billing-notify.test.ts`

**Interfaces — Consumes:** Tarefas 5–7. **Produces:**
- `runBillingNotify(deps: { now?: () => Date; sender?: EmailSender } = {}, ownerDb: OwnerQuery = ownerQuery()): Promise<{ sent: number; skipped: number; retried: number; failed: number }>`:
  1. libera `SENDING` com `locked_until < $1` → `PENDING`;
  2. reserva com o SQL da spec §5.5 (`for update skip locked limit 50`), mas com o relógio
     parametrizado: o `now` injetado vai como `$1` no lugar de `now()` do banco, na elegibilidade
     (`next_attempt_at <= $1`), no `locked_until = $1 + interval '5 min'` e na liberação do passo 1.
     Sem isso, os testes que avançam o `now` injetado não passam;
  3. por linha, em `withTenant`: lê hotel, `Subscription`, preapproval vigente e destinatários;
     checa validade; monta com `buildBillingEmail`; envia com `idempotencyKey = id`;
  4. sucesso → `SENT`, `sent_at`, audit `billing.notification_sent {kind}`; falha → `attempts + 1`,
     `PENDING`, `next_attempt_at = now + [1,5,30,120,720][attempts-1] min`, `last_error` = nome da
     classe do erro; na 6ª falha → `FAILED` e `reportJobError('billing.notify', ...)` só com id e kind.
- `ownerRecipients(tx: TenantTx, tenantId: string): Promise<string[]>`: `member` com `organization_id = tenantId` e `role = 'owner'`, join `"user"`, e-mails distintos.
- **Validade na hora do envio** (senão `SKIPPED`):
  - `PAST_DUE`/`RESTRICTED`/`SUSPENDED`: `subscriptionState(now, datas atuais, tz)` igual ao kind e `paidUntil` atual igual a `data.paidUntil`;
  - `DUE_SOON`: `paidUntil` atual igual a `data.paidUntil`, status ainda não vencido e sem cartão `AUTHORIZED`;
  - sem destinatário → `SKIPPED`, `last_error = 'NO_RECIPIENTS'` (Review Focus 3);
  - kinds sem regra aqui (`PAYMENT_CONFIRMED`, `CARD_PAYMENT_FAILED`, `CARD_CANCELLED`, `TERMS_UPDATED`) sempre enviam; a Tarefa 11 acrescenta a regra do `TERMS_UPDATED`.

- [ ] **Step 1: testes que falham** (sender padrão = console; ler `sentEmails` e limpar no `beforeEach`).
  - uma `PAYMENT_CONFIRMED` pendente → um e-mail para o Dono, linha `SENT`, audit `billing.notification_sent` sem `@` no metadata;
  - dois hotéis, cada um com Dono e Recepção → cada e-mail vai só para o Dono do hotel certo;
  - sender que lança → `attempts = 1`, `next_attempt_at = now + 1 min`, `PENDING`; seis execuções avançando `now` → `FAILED`;
  - `Promise.all([runBillingNotify(), runBillingNotify()])` com 3 linhas → 3 e-mails no total;
  - linha `SENDING` com `locked_until` vencido → volta e é enviada; com `locked_until` futuro → intocada;
  - `PAST_DUE` pendente e o hotel paga antes (Pix aprovado) → `SKIPPED`, nenhum e-mail (Review Focus 2);
  - `DUE_SOON` com `paidUntil` antigo depois de um pagamento → `SKIPPED`;
  - hotel sem Dono → `SKIPPED` com `NO_RECIPIENTS` (Review Focus 3);
  - `console.info` e `console.error` espionados durante o teste não recebem nenhum endereço;
  - `registerJobs` agenda `billing.notify` em `* * * * *`.
- [ ] **Step 2:** FAIL. **Step 3:** implementar. **Step 4:** PASS.
- [ ] **Step 5: commit** `feat(worker): envio dos e-mails de cobrança pela fila billing.notify`.

### Task 9: Esqueci minha senha (fecha o PR 2)

**Files:**
- Create:
  - `src/app/(auth)/esqueci-senha/{page.tsx,actions.ts,forgot-form.tsx,loading.tsx}`;
  - `src/app/(auth)/redefinir-senha/{page.tsx,actions.ts,reset-form.tsx,loading.tsx}`;
  - `src/server/auth/reset-password-email.ts`;
  - `tests/e2e/esqueci-senha.spec.ts`.
- Modify: `src/server/auth/auth.ts` (`emailAndPassword.sendResetPassword`, `revokeSessionsOnPasswordReset: true`), `src/server/auth/attempt-limits.ts`, `src/app/(auth)/entrar/sign-in-form.tsx` (link "Esqueci minha senha"), `tests/e2e/support/rate-limits.ts` (limpar `reset:%`)
- Test: `tests/integration/password-reset.test.ts`, `tests/integration/auth-route.test.ts` (estender)

**Interfaces — Produces:**
- `buildResetPasswordEmail({ appUrl, token }): { subject: 'Redefinir sua senha do Phzm Hotel'; text; html }`, link `${appUrl}/redefinir-senha?token=${encodeURIComponent(token)}`.
- `sendResetPassword: async ({ user, token }) => getEmailSender().send(...)`, síncrono, ignorando a `url` do Better Auth.
- `enforcePasswordResetLimit(email: string): Promise<void>`: `reset:email:${email minúsculo}` 3/h e `reset:ip:${ip}` 10/h.
- `requestPasswordResetAction(prev, formData): Promise<{ done?: true; error?: string }>`: Zod `{ email: z.email() }`; limite; `auth.api.requestPasswordReset({ body: { email, redirectTo: '/redefinir-senha' } })` (conferir o nome e o corpo na 1.7.29 em `node_modules/better-auth`); sempre `{ done: true }` com a mensagem "Se houver conta com esse e-mail, enviamos um link."; limite estourado → `error` com a mensagem do `RateLimitedError`.
- `resetPasswordAction(prev, formData)`: Zod `{ token: z.string().min(1), password: z.string().min(MIN_PASSWORD_LENGTH) }`; `auth.api.resetPassword({ body: { token, newPassword } })`; erro de token → "Este link não vale mais. Peça outro."; sucesso → `redirect('/entrar?senha=redefinida')`.
- Auditoria 🟡: o audit exige hotel, então `auth.password_reset_requested` e `auth.password_reset_completed` são gravados em cada hotel de que o usuário é membro, com `actorUserId = userId` e metadata vazio; e-mail sem conta não grava nada. Onde: `requested` dentro de `sendResetPassword({ user })` e `completed` em `emailAndPassword.onPasswordReset({ user })` (conferir o nome na 1.7.29), porque a action não recebe o `userId`. Cada um lista os `member` do usuário e faz `withTenant` por hotel.

- [ ] **Step 1: testes que falham.**
  - pedido para e-mail inexistente → `{ done: true }` e nenhum e-mail em `sentEmails`;
  - pedido para conta existente → um e-mail cujo link começa com `${APP_URL}/redefinir-senha?token=`;
  - token do link + senha nova de 10 caracteres → login com a nova funciona e com a antiga falha; outra sessão aberta antes deixa de valer;
  - o mesmo token outra vez → "Este link não vale mais. Peça outro." (Review Focus 4);
  - senha de 9 caracteres → erro de campo;
  - 4º pedido para o mesmo e-mail na hora → mensagem de limite;
  - audit `auth.password_reset_completed` nos dois hotéis do usuário, sem `@` no metadata;
  - `auth-route.test.ts`: `POST /api/auth/request-password-reset`, `POST /api/auth/reset-password` e `GET /api/auth/reset-password/abc` → 404.
- [ ] **Step 2:** FAIL. **Step 3:** implementar; páginas com `expectMobileFriendly`-friendly layout (campo e botão de 44 px). **Step 4:** PASS.
- [ ] **Step 5: E2E** `esqueci-senha.spec.ts`: pede o link em `/esqueci-senha`; lê o token na tabela `verification` pela conexão do E2E (identificador `reset-password:<token>`, conferir o formato na 1.7.29); abre `/redefinir-senha?token=...`; redefine; entra. O controlador roda o Playwright.
- [ ] **Step 6: gate do PR 2 (controlador):** o mesmo da Tarefa 3, mais `pnpm db:drift`.
- [ ] **Step 7: commits** `feat(auth): esqueci minha senha por Server Actions, com limite e auditoria` e `test(e2e): redefinição de senha`. Abrir o PR 2.

---

## PR 3 — Termos versionados e reaceite

### Task 10: Versões dos termos, páginas por versão, privacidade corrigida e aceite no cadastro

**Files:**
- Create:
  - `src/content/legal/termos/2026-12-18.tsx`, `src/content/legal/privacidade/2026-12-18.tsx` (o texto atual, sem mudança);
  - `src/content/legal/termos/2026-12-22.tsx` (igual ao anterior, só a referência de versão) e `src/content/legal/privacidade/2026-12-22.tsx` (operadores reais, spec §5.9);
  - `src/content/legal/registry.ts`;
  - `src/app/(public)/termos/[versao]/page.tsx`, `src/app/(public)/privacidade/[versao]/page.tsx`.
- Modify: `src/modules/billing/terms.ts`, `src/components/legal/legal-page.tsx`, `src/app/(public)/termos/page.tsx`, `src/app/(public)/privacidade/page.tsx`, `src/modules/tenants/register-hotel.ts`, `src/env.ts` e `playwright.config.ts` (`TERMS_E2E_VERSION`)
- Test: `tests/unit/terms-versions.test.ts`, `tests/integration/register-hotel.test.ts` (estender)

**Interfaces — Produces:**
- `type TermsVersion = { version: string; effectiveAt: Date; publishedAt: Date; summary: string[] }` (3 a 5 linhas).
- `TERMS_VERSIONS: readonly TermsVersion[]`, ordenada por `effectiveAt`:
  - `{ version: '2026-12-18', effectiveAt: 2026-12-18T03:00Z, publishedAt: 2026-12-18T03:00Z }`;
  - `{ version: '2026-12-22', publishedAt: <dia previsto do merge do PR 3, meia-noite de São Paulo>, effectiveAt: publishedAt + 15 dias }` (as datas são conferidas e ajustadas no gate da Tarefa 12, para o aviso real ter 15 dias a partir do deploy), resumo: operadores reais (Oracle, Cloudflare, Resend, Sentry, Mercado Pago, e Meta e FNRH a partir da ativação), transferência internacional, Railway removido, contato do encarregado.
- Com `TERMS_E2E_VERSION === '1'` e `APP_URL` local, a lista ganha no fim `{ version: 'e2e', effectiveAt: <carga do módulo − 1 dia>, publishedAt: igual }`, que passa a ser a vigente no E2E 🟡 (o `next start` do Playwright é outro processo; isso permite testar o reaceite sem depender da data real). Os textos da versão `e2e` reusam os da mais nova.
- `currentTermsVersion(now: Date): TermsVersion` (a de maior índice com `effectiveAt <= now`); `upcomingTermsVersion(now: Date): TermsVersion | null` = a primeira entrada **depois do índice da vigente** com `effectiveAt > now`, nunca uma de índice menor (no modo E2E a `e2e` fica depois de todas, então a próxima é `null`); `termsVersionIndex(version: string | null): number` (−1 se desconhecida).
- As versões reais de `TERMS_VERSIONS` são estritamente crescentes em `effectiveAt` (teste unitário).
- `TERMS_VERSION` sai. `legal-page` usa `currentTermsVersion(new Date())`; `register-hotel` usa `currentTermsVersion(now)`/`upcomingTermsVersion(now)` com o `now` de `deps.now` (o `clock()` da spec).
- `registerHotel` grava `terms_acceptance` `SIGNUP` da vigente e, se houver próxima, também dela; `Subscription.termsVersion` = próxima se houver, senão vigente; o audit `tenant.terms_accepted` leva `{ termsVersion, source: 'SIGNUP' }`.
- `legalComponent(kind: 'termos' | 'privacidade', version: string): React.ComponentType | null` em `registry.ts`. `/termos/[versao]` com versão desconhecida → `notFound()`; versão anterior mostra a faixa `Versão anterior, vigente de {dd/MM/yyyy} a {dd/MM/yyyy}`; a vigente redireciona para `/termos`.
- O texto da privacidade `2026-12-22` tem o contato do encarregado escrito fixo (o e-mail de suporte), não de variável de ambiente.

- [ ] **Step 1: testes que falham.**
  - `currentTermsVersion(new Date('2026-12-20T12:00:00Z')).version === '2026-12-18'`; `upcomingTermsVersion` na mesma data → `'2026-12-22'`;
  - em `effectiveAt` da `2026-12-22` + 1 min → vigente `'2026-12-22'` e próxima `null`;
  - regra dos 15 dias: para a última entrada real, `effectiveAt − publishedAt ≥ 15 dias` (a garantia real em relação ao deploy é o passo do gate da Tarefa 12);
  - versões reais estritamente crescentes em `effectiveAt`;
  - com `TERMS_E2E_VERSION=1` e `APP_URL` local: `currentTermsVersion(now).version === 'e2e'`, `upcomingTermsVersion(now) === null` (mesmo antes do `effectiveAt` da `2026-12-22`), e o cadastro grava `Subscription.termsVersion = 'e2e'` com `pending: false`;
  - `summary` de cada versão tem 3 a 5 linhas;
  - sem `TERMS_E2E_VERSION`, nenhuma versão `'e2e'`; com ela e `APP_URL` público, também nenhuma;
  - `legalComponent` existe para todo `TERMS_VERSIONS × {termos, privacidade}`;
  - cadastro com `now` antes da vigência da `2026-12-22` → duas linhas `SIGNUP` e `Subscription.termsVersion === '2026-12-22'`; depois da vigência → uma linha.
- [ ] **Step 2:** FAIL. **Step 3:** implementar. **Step 4:** PASS, mais `signup-action.test.ts`.
- [ ] **Step 5: commit** `feat(termos): versões dos termos e da privacidade, versões anteriores públicas e aceite no cadastro`.

### Task 11: Reaceite dos termos

**Files:**
- Create:
  - `src/app/(app)/[tenantSlug]/_lib/terms-gate.ts`;
  - `src/app/(app)/[tenantSlug]/termos-atualizados/{page.tsx,loading.tsx,actions.ts,accept-form.tsx}`;
  - `src/app/(app)/[tenantSlug]/_shell/terms-banner.tsx`;
  - `src/modules/billing/terms-acceptance.ts`;
  - `tests/integration/terms-pages-structure.test.ts`, `tests/e2e/termos-reaceite.spec.ts`.
- Modify:
  - todo `page.tsx` sob `src/app/(app)/[tenantSlug]/` exceto `assinatura` e `termos-atualizados` (hoje 14, incluindo `reservas/[code]/dados/imprimir`): chamar `await redirectIfTermsPending(ctx)` logo depois do `getTenantContext` **no componente da página**, não no `generateMetadata` (que também chama `getTenantContext` em algumas);
  - exceção `reservas/[code]/dados/imprimir`: não chama `getTenantContext` e usa um `load()` próprio que já audita `guest.exported`; ali, `await redirectIfTermsPending(await getTenantContext(tenantSlug))` vem **antes** do `load()`, para não gravar o audit e só depois redirecionar;
  - `src/worker/jobs/billing-notify.ts` (regra do `TERMS_UPDATED`: envia só se `data.version` ainda é a próxima ou a vigente; senão `SKIPPED`);
  - `src/app/(app)/[tenantSlug]/layout.tsx` (renderiza `TermsBanner`);
  - `src/server/auth/permissions.ts` (`terms.accept: ['owner']`), `src/server/auth/session.ts` (`terms.accept` em `ALLOWED_WHEN_SUSPENDED`);
  - `src/worker/jobs/billing-tick.ts` (passo `TERMS_UPDATED`);
  - a página de aceitar convite em `src/app/(auth)/convite/[id]/` (linha com os links, sem caixa);
  - `tests/integration/actions-auth.test.ts`, `tests/unit/permissions.test.ts`.
- Test: `tests/integration/terms-reaccept.test.ts`, `tests/integration/billing-notify.test.ts` (estender)

**Interfaces — Consumes:** Tarefas 4 e 10. **Produces:**
- `termsStatusFor(tenantId: string, role: Role, now: Date): Promise<{ pending: boolean; unaccepted: boolean; upcomingUnaccepted: boolean; upcoming: TermsVersion | null; current: TermsVersion }>` em `terms-acceptance.ts` (`unaccepted` = sem `Subscription` ou `termsVersion` nulo; `upcomingUnaccepted` = há próxima e o índice do aceite é menor que o dela): `pending` só se `Subscription.termsVersion` não é nulo e `termsVersionIndex(termsVersion) < termsVersionIndex(current.version)`. Hotel sem `Subscription` ou com `termsVersion` nulo → `pending: false`.
- `redirectIfTermsPending(ctx: TenantContext, deps?: { now?: () => Date }): Promise<void>`: se `ctx.role === 'owner'` e `pending`, `redirect(\`/${ctx.tenant.slug}/termos-atualizados\`)` (conferir `redirect` em página com `loading.tsx` na doc do Next 16).
- `acceptTerms(headers, slug, { version }, deps?)`: `requireMembership(..., 'terms.accept')`; recusa versão que não seja a vigente nem a próxima com "Essa versão dos termos não está mais valendo. Recarregue a página."; se `Subscription.termsVersion` já tem índice ≥ ao da versão, devolve sem gravar (idempotente); senão grava `terms_acceptance` `REACCEPT`, `Subscription.termsVersion/termsAcceptedAt` e audit `tenant.terms_accepted {termsVersion, source: 'REACCEPT'}`.
- `acceptTermsAction` (shape `result` do `actions-auth`), que redireciona para `/${slug}` no sucesso.
- Página `termos-atualizados`: resumo da versão, links para `/termos` e `/privacidade`, botão "Li e aceito", link "Assinatura" e "Sair". Para quem não é Dono, mostra "O dono do hotel precisa aceitar os termos novos." sem botão.
- `TermsBanner` (no layout, só informa):
  - Dono com `upcoming` e sem aceite dela → `Os termos vão mudar em {dd/MM}. Ver o que muda.` com "Aceitar agora" (vai à página);
  - Dono de hotel sem `termsVersion` (sem redirecionamento, spec §5.8) → `Os Termos de uso foram atualizados. Ver o que muda.` com "Aceitar agora";
  - outros papéis com `pending` → `O dono do hotel precisa aceitar os termos novos.`
- Tick: passo `TERMS_UPDATED`: com `upcomingTermsVersion(now)`, owner lista hotéis não `SUSPENDED`, e em `withTenant` enfileira `termsKey(version)` com `{ version, effectiveAt }`. O resultado ganha `termsNotices`. O `billing.notify` (Tarefa 8) passa a enviar `TERMS_UPDATED` só se a versão ainda é a próxima ou a vigente (mudança feita nesta tarefa, em `billing-notify.ts`).

- [ ] **Step 1: testes que falham.**
  - `now` depois da vigência da `2026-12-22`, hotel com `termsVersion = '2026-12-18'`: Dono → `pending: true`; Recepção → a página não redireciona;
  - hotel com `termsVersion` nulo → `pending: false`;
  - usuário Dono do hotel A e Recepção do hotel B, os dois pendentes: `redirectIfTermsPending` redireciona em A e não em B (Review Focus 1);
  - `acceptTerms` do Dono → linha `REACCEPT`, `Subscription.termsVersion = '2026-12-22'`, audit; chamar de novo → nenhuma linha nova;
  - versão `'2026-12-18'` depois da vigência da nova → recusa com a mensagem;
  - Recepção chamando `acceptTermsAction` → recusa; hotel `SUSPENDED` → o Dono aceita;
  - tick com versão próxima e dois hotéis (um `SUSPENDED`) → uma `TERMS_UPDATED`; segundo tick → nenhuma nova;
  - `billing-notify.test.ts`: `TERMS_UPDATED` de versão que já não é a próxima nem a vigente → `SKIPPED`, nenhum e-mail; da próxima → enviada;
  - `imprimir` com Dono pendente → redireciona e nenhum audit `guest.exported` é gravado;
  - `terms-pages-structure.test.ts`: varre `src/app/(app)/[tenantSlug]/**/page.tsx`; todo arquivo fora de `assinatura/` e `termos-atualizados/` contém `redirectIfTermsPending(`; um arquivo novo sem a chamada faz o teste falhar;
  - `actions-auth.test.ts` com o módulo `termos-atualizados` (papel sem permissão: `manager`).
- [ ] **Step 2:** FAIL. **Step 3:** implementar. **Step 4:** PASS, mais `session.test.ts` e `permissions.test.ts`.
- [ ] **Step 5: E2E** `termos-reaceite.spec.ts` (`TERMS_E2E_VERSION=1` no `webServer.env`):
  1. cadastra hotel (grava a versão `e2e`);
  2. por SQL, `subscription.terms_version = '2026-12-18'`;
  3. abre `/{slug}/mapa` → cai em `/{slug}/termos-atualizados`; clica "Li e aceito" → volta ao painel;
  4. por SQL de novo `'2026-12-18'`; navega pelo menu do cliente entre "Mapa" e "Reservas" → levado à tela nas duas;
  5. `expectMobileFriendly` na tela.
  O controlador roda o Playwright.
- [ ] **Step 6: commits** `feat(termos): reaceite do Dono com página própria, faixas e aviso por e-mail` e `test(e2e): reaceite dos termos`.

### Task 12: Pacote para o advogado (fecha o PR 3)

**Files:**
- Create: `docs/legal/pacote-advogado-2026-12.md`

**Conteúdo:** os 5 itens da spec §5.9 na ordem: quem é quem (operadora dos dados de hóspede,
controladora dos dados do hotel e da equipe); links para `/termos`, `/privacidade` e as versões, e o
texto de `CONSENT_VERSION` e `PRECHECKIN_CONSENT_VERSION` colado num anexo (copiar do código, sem
mudar); o que mudou desde a 6A (cartão, e-mails, operadores, histórico de aceites e reaceite); as
9 perguntas da spec (LGPD/DPA, FNRH, retenção com os números 30 diários + 12 mensais, subprocessadores
e transferência, aceite e IP, reaceite com 15 dias e bloqueio do Dono, cobrança e CDC, foro,
overbooking por iCal); o que devolver (textos, respostas, prazos) e como a resposta vira versão nova
(Tarefa 10: nova entrada em `TERMS_VERSIONS` com `effectiveAt` ≥ 15 dias).

- [ ] **Step 1:** escrever o documento.
- [ ] **Step 2: gate do PR 3 (controlador):** o mesmo da Tarefa 3, mais: conferir que o
  `effectiveAt` da `2026-12-22` em `registry.ts`/`terms.ts` é ≥ data do merge + 15 dias e que o
  `publishedAt` não é anterior ao dia do merge; senão, ajustar as duas datas antes de abrir o PR (e
  de novo antes do merge, se ele atrasar). O aviso `TERMS_UPDATED` sai no primeiro tick depois do deploy.
- [ ] **Step 3: commit** `docs(legal): pacote de revisão para o advogado`. Abrir o PR 3.

---

## PR 4 — Cartão recorrente

### Task 13: `MpClient` com preapproval, http-client e `FakeMp`

**Files:**
- Modify: `src/modules/payments/mp/client.ts`, `src/modules/payments/mp/http-client.ts`, `src/modules/payments/mp/fake-client.ts`, `src/modules/payments/mp/get-client.ts` (`getProcessFakeMp` cria o fake com `autoAuthorizePreapproval: true`)
- Test: `tests/unit/mp-http-client.test.ts`, `tests/unit/mp-fake-client.test.ts` (estender; respostas gravadas em `tests/unit/fixtures/mp-preapproval-*.json`)

**Interfaces — Produces:**
- `type MpPreapprovalStatus = 'pending' | 'authorized' | 'paused' | 'cancelled'`.
- `type Preapproval = { id: string; status: MpPreapprovalStatus; externalReference: string | null; initPoint: string | null; nextPaymentDate: Date | null; amountCents: number; frequency: number; frequencyType: 'months' | 'days' }`.
- `type AuthorizedPaymentStatus = 'scheduled' | 'processed' | 'recycling' | 'cancelled'`; `type AuthorizedPayment = { id: string; preapprovalId: string; status: AuthorizedPaymentStatus; paymentId: string | null; amountCents: number; debitDate: Date | null }`.
- `type CreatePreapprovalInput = { reason: string; externalReference: string; payerEmail: string; frequency: 1 | 12; amountCents: number; startDate: Date; backUrl: string; notificationUrl?: string }` (sempre `frequency_type: 'months'`, `currency_id: 'BRL'`, `status: 'pending'`).
- `type PreapprovalPatch = { status?: 'cancelled' | 'paused' | 'authorized'; amountCents?: number }`.
- `MpClient` ganha `createPreapproval(accessToken, input)`, `getPreapproval(accessToken, id)`, `updatePreapproval(accessToken, id, patch)`, `getAuthorizedPayment(accessToken, id)`, `searchAuthorizedPayments(accessToken, preapprovalId): Promise<AuthorizedPayment[]>`, com as rotas da spec §5.2. Erros pelo `MpError` existente (`NOT_FOUND`, `BAD_REQUEST`...).
- `FakeMp`:
  - mapas `preapprovals` e `authorizedPayments`, ids por `nextId()`, `record()` com o token;
  - `createPreapproval` → `pending`, `initPoint = input.backUrl`;
  - autorização automática só com opção: `new FakeMp({ autoAuthorizePreapproval: true })` faz o primeiro `getPreapproval` de um `pending` devolver `authorized` e mantê-lo assim (simula o checkout concluído). Ligada só no fake do processo com `MP_FAKE=1` (`getProcessFakeMp`, usado pelo E2E). Sem a opção (padrão dos testes de integração), o `pending` continua `pending` até `fakeAuthorizePreapproval(id)`;
  - `updatePreapproval`: valor em `paused` → `MpError('BAD_REQUEST')`; qualquer mudança depois de `cancelled` → `BAD_REQUEST`;
  - helpers de teste: `fakeAuthorizePreapproval(id)`, `fakeChargePreapproval(id, { outcome: 'approved' | 'rejected' | 'recycling' }): AuthorizedPayment` (aprovada cria o `payment` `approved` com o mesmo valor; `rejected` cria `processed` com payment `rejected`), `fakeRefundCardPayment(paymentId, status: 'refunded' | 'charged_back' | 'in_mediation')`, `fakeCancelPreapproval(id)`.

- [ ] **Step 1: testes que falham.**
  - http-client: `createPreapproval` envia `auto_recurring.transaction_amount: 99.5` para `amountCents: 9950`, `frequency: 12`, `frequency_type: 'months'`, `currency_id: 'BRL'`, `start_date` em ISO; a resposta gravada vira `amountCents: 9950`;
  - resposta sem `id` ou com `status` desconhecido → erro do Zod, não um objeto parcial;
  - 404 → `MpError` `NOT_FOUND`;
  - nenhuma chave dos tipos contém `card`, `last_four`, `bin` ou `token` (teste com a resposta gravada, que tem esses campos);
  - fake sem opção: create → `pending` com `initPoint === backUrl`; get → ainda `pending`; depois de `fakeAuthorizePreapproval` → `authorized`;
  - fake com `autoAuthorizePreapproval: true`: primeiro get → `authorized`; e `getProcessFakeMp()` com `MP_FAKE=1` vem com a opção ligada;
  - fake: valor em `paused` → `BAD_REQUEST`; `fakeChargePreapproval(..., { outcome: 'approved' })` → `processed` com `paymentId` cujo `getPayment` é `approved`; `calls` registra o token.
- [ ] **Step 2:** FAIL. **Step 3:** implementar (conferir os campos na doc oficial do `/preapproval` e `/authorized_payments`; o que não for confirmável fica anotado para o sandbox, Tarefa 19). **Step 4:** PASS.
- [ ] **Step 5: commit** `feat(mp): assinaturas preapproval e cobranças autorizadas no cliente e no fake`.

### Task 14: Ativar, cancelar e trocar o plano do cartão

**Files:**
- Create: `src/modules/billing/card-subscription.ts`
- Modify: `src/modules/billing/platform-mp.ts` (`cardAvailable`), `src/env.ts`, `.env.example` (`MP_PLATFORM_CARD_ENABLED`), `playwright.config.ts` (`MP_PLATFORM_CARD_ENABLED: '1'`)
- Test: `tests/unit/card-rules.test.ts`, `tests/integration/card-subscription.test.ts`

**Interfaces — Consumes:** Tarefas 4, 7 e 13. **Produces:**
- `cardAvailable(): boolean` = `process.env.MP_PLATFORM_CARD_ENABLED === '1' && getPlatformMp() !== null`.
- Erros: `CardSubscriptionUnavailableError` ("Pagamento no cartão ainda não está disponível."), `CardAlreadyActiveError` ("A cobrança automática no cartão já está ativa."), `CardPlanChangeError(message)` com as mensagens da spec ("Não deu para atualizar o valor no Mercado Pago. Tente de novo.", "Reative o cartão no Mercado Pago antes de trocar de plano.").
- Puras: `cardStartDate(paidUntil: Date, now: Date): Date`; `pendingBaseChanged(row: { startDate: Date; createdAt: Date }, paidUntil: Date): boolean` = `base ≠ row.startDate && base > row.createdAt`, com `base = paidUntil − 3 dias` (a base é o que mudou, não o relógio: quando a data gravada veio de "agora + 10 min", o PENDING vale enquanto o `paidUntil` não muda) 🟡; `canReusePending(row: { plan; cycle; amount; startDate: Date; createdAt: Date }, want: { plan; cycle; amount; paidUntil: Date }, now: Date): boolean` = plano, ciclo e valor iguais, criado há menos de 24 h e `!pendingBaseChanged(row, want.paidUntil)`; `cardReason(plan, cycle): string` (`Phzm Hotel – plano ${PLANS[plan].label} ${mensal|anual}`, ≤ 60).
- `type CardDeps = SubscriptionSyncDeps`.
- `startCardSubscription(headers, slug, input: { plan: PlanKey; cycle: BillingCycle; payerEmail: string }, deps?): Promise<{ initPoint: string }>`: `billing.manage`; os três passos da spec §5.1 (trava, documento D1, limite D5, `CardAlreadyActiveError` com `AUTHORIZED`/`PAUSED`, reaproveitar `PENDING`, Pix `PENDING` aberto cancelado no MP e `CANCELLED`, `createPreapproval` fora da transação com `externalReference: sub:${tenantId}`, `backUrl: ${APP_URL}/${slug}/assinatura?cartao=retorno`, `notificationUrl: platformNotificationUrl(appUrl)`, insert em `card_preapproval`, `subscription.card_preapproval_id`, audit `subscription.card_started {plan, cycle, amount}`). Sem `cardAvailable()` → `CardSubscriptionUnavailableError`.
- `cancelCardSubscriptionCore(tenantId: string, by: 'owner' | 'admin', actorUserId: string, deps?): Promise<'CANCELLED' | 'NOOP'>` e `cancelCardSubscription(headers, slug, deps?)` (`billing.manage`): `updatePreapproval(token, id, { status: 'cancelled' })`, depois `CANCELLED`, `cancelled_at`, `init_point = null`, audit `subscription.card_cancelled {by}`. Funciona com a flag desligada.
- `changeCardPlan(headers, slug, { plan }, deps?)`: `billing.manage`, D5, `card_amount_pending` antes, `updatePreapproval(..., { amountCents })` fora da transação, depois `card_plan` + `card_amount`, limpa o pendente, audit `subscription.card_amount_changed {from, to, plan}`; falha → limpa o pendente e lança `CardPlanChangeError`. Mesmo ciclo só; `Subscription.plan` não muda.

- [ ] **Step 1: testes que falham.**
  - unit: `cardStartDate(2027-01-10T03:00Z, 2027-01-01T12:00Z)` = `2027-01-07T03:00Z`; com `now = 2027-01-08T12:00Z` → `now + 10 min`;
  - unit: `canReusePending` verdadeiro com tudo igual, criado há 23 h e `startDate = paidUntil − 3 d`; verdadeiro com `startDate` = "agora + 10 min" da criação e o mesmo `paidUntil` (hotel `PAST_DUE`), mesmo 40 min depois; falso com 25 h, com valor diferente, e com `paidUntil` estendido depois da criação (`pendingBaseChanged`);
  - unit: `pendingBaseChanged` falso para `startDate = paidUntil − 3 d`; falso para `startDate = createdAt + 10 min` com `paidUntil − 3 d < createdAt`; verdadeiro depois de o `paidUntil` ganhar um mês;
  - unit: `cardReason('POUSADA','YEARLY').length <= 60`;
  - flag ligada → linha `PENDING` com `init_point`, `subscription.card_preapproval_id` apontando para ela, `createPreapproval` chamado com `FAKE_PLATFORM_TOKEN` e nunca com o token de um hotel conectado ao MP;
  - chamar de novo com o mesmo plano → mesmo `initPoint`, nenhum `createPreapproval` novo; com outro plano → o antigo cancelado no fake e no banco, um novo criado;
  - com `AUTHORIZED` → `CardAlreadyActiveError`; sem documento → `BillingDocumentMissingError`; 30 quartos ativos e plano `ESSENCIAL` fora do teste → `RoomLimitError`;
  - com Pix `PENDING` aberto → o Pix vira `CANCELLED`;
  - flag desligada → `CardSubscriptionUnavailableError`; com preapproval `AUTHORIZED` existente e a flag desligada, `cancelCardSubscription` funciona;
  - `payerEmail: 'outro@mp.com'` (≠ do login) → aparece em `FakeMp.calls`, e `select` em `audit_log`, `card_preapproval` e `billing_notification` (texto do JSON) não contém `outro@mp.com` (Review Focus 5);
  - cancelar → `CANCELLED` no fake e no banco, `currentPeriodEnd` igual;
  - `changeCardPlan` → `updatePreapproval` com o valor novo, `card_plan`/`card_amount` gravados, `Subscription.plan` igual; com falha simulada → nada muda e a mensagem; com `PAUSED` → "Reative o cartão no Mercado Pago antes de trocar de plano."
- [ ] **Step 2:** FAIL. **Step 3:** implementar. **Step 4:** PASS.
- [ ] **Step 5: commit** `feat(billing): ativar, cancelar e trocar o plano do cartão recorrente`.

### Task 15: Sincronização do cartão, crédito da cobrança e estorno

**Files:**
- Create: `src/modules/billing/card-sync.ts`
- Modify: `src/modules/billing/subscription-sync.ts` (alerta `subscription.double_charge_possible` no `approveSubscriptionPayment`)
- Test: `tests/unit/card-status-map.test.ts`, `tests/integration/card-sync.test.ts`

**Interfaces — Consumes:** Tarefas 7, 13 e 14. **Produces:**
- `mapPreapprovalStatus(s: MpPreapprovalStatus): CardSubscriptionStatus`.
- `syncCardSubscription(tenantId, preapprovalId, deps?): Promise<'CHANGED' | 'UNCHANGED' | 'IGNORED'>`: spec §5.1 "Sincronizar". `external_reference ≠ sub:${tenantId}` → `'IGNORED'` e audit `subscription.card_foreign_preapproval` com alerta. `CANCELLED` sem ação nossa (a linha não estava `CANCELLED`) → audit `subscription.card_cancelled {by: 'provider'}` e `CARD_CANCELLED`. Drift → `subscription.card_amount_drift` com alerta; `card_amount_pending` igual ao do MP → confirma (`card_amount = pendente`, limpa). `NOT_FOUND` → `'IGNORED'`.
- `syncAuthorizedPayment(tenantId, authorizedPaymentId, deps?): Promise<'APPROVED' | 'ALREADY' | 'FAILED' | 'NOOP' | 'IGNORED'>`: os 7 passos da spec. Aprovada: trava tenant, procura por `provider_authorized_payment_id`, `insert ... on conflict (provider_authorized_payment_id) do nothing returning id`, sem linha → `'ALREADY'`; com linha → `creditSubscriptionPeriod`. Alertas `subscription.card_amount_mismatch` e `subscription.card_late_payment`. Recusa/`recycling` → `CARD_PAYMENT_FAILED` (`cardFailedKey`) e audit `subscription.card_payment_failed` com `entityId` = id do `card_preapproval`.
- `syncCardPaymentReversal(tenantId, subscriptionPaymentId, deps?): Promise<'REVERSED' | 'NOOP' | 'IGNORED'>`: `getPayment`; `refunded`/`charged_back`/`in_mediation` → `reversed_at`, `reversal_status`, audit `subscription.card_payment_reversed {status}` com alerta; período intocado.
- **Cobrança em dobro 🟡:** `approveSubscriptionPayment` (Pix e manual), com o preapproval vigente `AUTHORIZED`, grava `subscription.double_charge_possible` com alerta quando o tenant está em `PAST_DUE`/`RESTRICTED`/`SUSPENDED` ou quando existe audit `subscription.card_payment_failed` desse preapproval mais novo que a última linha `CARD_MP` `APPROVED` (é como o app sabe que há cobrança em `recycling` sem chamar o MP dentro da transação).

- [ ] **Step 1: testes que falham.**
  - unit: os 4 status mapeiam como na spec;
  - `fakeAuthorizePreapproval` + `syncCardSubscription` → `AUTHORIZED`, `init_point` nulo, audit `card_status_changed {from: 'PENDING', to: 'AUTHORIZED'}`;
  - `fakeChargePreapproval(approved)` + `syncAuthorizedPayment` → linha `CARD_MP` `APPROVED` com `providerAuthorizedPaymentId`, `currentPeriodEnd` = período anterior + 1 mês, status `ACTIVE`, `PAYMENT_CONFIRMED` na outbox;
  - `Promise.all` de duas chamadas da mesma cobrança → uma linha `CARD_MP`, período somado uma vez;
  - recusada → período igual, uma `CARD_PAYMENT_FAILED`; chamar de novo → ainda uma;
  - cobrança de preapproval substituído (outra linha vigente) → creditada, audit `subscription.card_late_payment`;
  - valor da cobrança ≠ `card_amount` → creditada, audit `card_amount_mismatch`;
  - plano trocado (Tarefa 14) e cobrança seguinte → `Subscription.plan` = plano novo;
  - MP com valor ≠ `card_amount` e sem pendente → `card_amount_drift`;
  - `fakeRefundCardPayment(paymentId, 'refunded')` + `syncCardPaymentReversal` → `reversed_at` gravado, audit, `currentPeriodEnd` igual;
  - `NOT_FOUND` em `getPreapproval` e em `getAuthorizedPayment` → `'IGNORED'`, nada muda, nada enfileirado;
  - `external_reference` de outro hotel → `'IGNORED'` e auditado;
  - Pix aprovado com cartão `AUTHORIZED` depois de uma cobrança `recycling` → audit `subscription.double_charge_possible`;
  - `fakeCancelPreapproval` + sync → `CANCELLED` e uma `CARD_CANCELLED`.
- [ ] **Step 2:** FAIL. **Step 3:** implementar. **Step 4:** PASS, mais `subscription-approve` e `subscription-charge`.
- [ ] **Step 5: commit** `feat(billing): sincronização do cartão, crédito da cobrança e estorno`.

### Task 16: Webhook por tópico e varredura `billing.card-sweep`

**Files:**
- Create: `src/worker/jobs/billing-card-sweep.ts`
- Modify: `src/modules/billing/platform-webhook.ts`, `src/worker/boss.ts` (`QUEUES.billingCardSweep = 'billing.card-sweep'`, `'*/30 * * * *'`), `tests/integration/worker.test.ts`
- Test: `tests/integration/platform-webhook.test.ts` (estender), `tests/integration/card-sweep.test.ts`

**Interfaces — Consumes:** Tarefas 14 e 15. **Produces:**
- `handlePlatformWebhook`: depois da assinatura válida, `topic` validado por Zod em `'payment' | 'subscription_preapproval' | 'subscription_authorized_payment'`; outro → 200. `DATA_ID_RE` para todos. Despacho pela tabela da spec §5.3:
  - `payment`: `subscription_payment_lookup` → linha `PIX_MP` → `syncSubscriptionPayment`; linha `CARD_MP` → `syncCardPaymentReversal`; nada → 200 (a lookup precisa devolver também `method`; se não devolve, ler o método em `withTenant` pelo id);
  - `subscription_preapproval`: `subscription_preapproval_lookup` → `syncCardSubscription`;
  - `subscription_authorized_payment`: `getAuthorizedPayment` (plataforma) → `preapprovalId` → lookup → `syncAuthorizedPayment`.
- `runCardSweep(deps: { now?: () => Date; platform?: PlatformMp | null } = {}, ownerDb = ownerQuery()): Promise<{ synced: number; credited: number; cancelled: number; failed: number }>`: sem `getPlatformMp()` → zeros; owner lista `card_preapproval` com `status in ('PENDING','AUTHORIZED','PAUSED')` ou `CANCELLED` com `cancelled_at > now − 45 dias`, lotes de 100; por linha em `withTenant`: `syncCardSubscription`; se não `PENDING`, `searchAuthorizedPayments` e `syncAuthorizedPayment` para cada cobrança com `debitDate > now − 45 dias` sem linha; `PENDING` com `created_at < now − 7 dias` ou `pendingBaseChanged(row, paidUntil atual)` (Tarefa 14; não compara com `cardStartDate(..., now)`, que muda a cada execução) → cancela no MP e marca `CANCELLED`. A regra dos 7 dias é a única que muda estado sem resposta do MP: um `PENDING` com `created_at < now − 7 d` vira `CANCELLED` mesmo se `getPreapproval` (sync `'IGNORED'`) ou `updatePreapproval` de cancelamento derem `NOT_FOUND`, com audit `subscription.card_cancelled {by: 'sweep', reason: 'expired_not_found'|'expired'}`. `pendingBaseChanged` com `NOT_FOUND` no cancelamento também marca `CANCELLED` (não existe no MP); outro erro do MP deixa a linha como está e conta em `failed`. Erro de um hotel não para os outros (`reportJobError` só com ids); no fim, `failed > 0` lança.

- [ ] **Step 1: testes que falham.**
  - webhook com assinatura inválida → 401 e nenhuma consulta ao banco (espiar `db.$queryRaw`);
  - `subscription_preapproval` válido → `AUTHORIZED`; `subscription_authorized_payment` aprovado → período estendido;
  - id `'PA-ABC123'` em maiúsculas na query, assinado com o id em minúsculas → aceito;
  - id malformado (`'a b'`) nos tópicos novos → 200 sem ação; tópico `merchant_order` → 200 sem ação;
  - `payment` de uma linha `CARD_MP` estornada → `reversed_at`; de uma linha `PIX_MP` → o caminho atual;
  - varredura: cobrança aprovada sem webhook → creditada; rodar de novo → `credited: 0`;
  - varredura e webhook da mesma cobrança em `Promise.all` → uma linha;
  - Pix aprovado com cartão `PENDING` (o `paidUntil` mudou) → a varredura cancela o preapproval no fake e no banco;
  - `PENDING` de 8 dias → cancelado;
  - hotel `PAST_DUE` ativa o cartão (`start_date` = agora + 10 min) e a varredura 40 min depois **não** cancela; depois de um Pix aprovado (o `paidUntil` mudou), cancela;
  - linha `PENDING` de 8 dias inserida só no banco (o fake não conhece o id: `NOT_FOUND` no get e no cancel) → `CANCELLED` com audit `reason`; a mesma linha com 2 dias → intocada;
  - flag desligada e `AUTHORIZED` → a varredura ainda credita;
  - um hotel com erro simulado (`failures`) não impede o outro; o job lança no fim;
  - `registerJobs` agenda `billing.card-sweep` em `*/30 * * * *`.
- [ ] **Step 2:** FAIL. **Step 3:** implementar. **Step 4:** PASS.
- [ ] **Step 5: commit** `feat(billing): webhook de assinaturas no cartão e varredura a cada 30 minutos`.

### Task 17: Página "Assinatura" com cartão e faixa com cartão

**Files:**
- Create: `src/app/(app)/[tenantSlug]/assinatura/card-panel.tsx`, `src/app/(app)/[tenantSlug]/assinatura/card-return-sync.tsx` (client)
- Modify: `src/modules/billing/subscription-view.ts`, `src/app/(app)/[tenantSlug]/assinatura/{actions.ts,subscription-panel.tsx,page.tsx}`, `src/modules/billing/status-text.ts` (`bannerFor` com cartão), `src/app/(app)/[tenantSlug]/_shell/billing-banner.tsx`, `tests/integration/actions-auth.test.ts`
- Test: `tests/integration/subscription-actions.test.ts` (estender), `tests/unit/billing-status-text.test.ts` (estender)

**Interfaces — Consumes:** Tarefas 14 e 15. **Produces:**
- `type CardView = { available: boolean; status: CardSubscriptionStatus | null; amount: number | null; cycle: BillingCycle | null; plan: PlanKey | null; nextChargeAt: string | null; initPoint: string | null; canManage: boolean }`; `SubscriptionView.card: CardView | null`. Dono: tudo; Gerente: `initPoint: null`, `canManage: false`; Recepção: `null`. `nextChargeAt` vem de `getPreapproval` só na action de sync; na página, da última leitura gravada (`start_date` antes da primeira cobrança, depois `periodEnd − 3 dias`) 🟡 — a página não chama o MP.
- `SubscriptionView` ganha `pixHidden: boolean` (cartão `AUTHORIZED` e status `TRIAL`/`ACTIVE`) e `pixCardWarning: boolean` (cartão `AUTHORIZED` e status `PAST_DUE` ou pior).
- `bannerFor(status, paidUntil, tz, opts?: { hasCard?: boolean })`: com `hasCard` e status de atraso, `A cobrança no cartão não passou. Atualize o cartão no Mercado Pago ou pague por Pix.`
- Actions (shape `result`, `billing.manage`): `startCardSubscriptionAction(input)` → `{ ok: true, initPoint }`; `cancelCardSubscriptionAction()`; `changeCardPlanAction({ plan })`; `syncCardSubscriptionAction()` (sincroniza o preapproval vigente e devolve `{ ok: true, status }`).
- Blocos e textos da spec §7 (sem cartão; `PENDING` com "Continuar" e "Desistir"; `AUTHORIZED` com "Cobrança automática ativa. Próxima cobrança em {data}: R$ {valor}." e "Cancelar cobrança automática"; `PAUSED`; histórico "Cartão"/"Estornado"/"Contestado"); confirmação "Cancelar a cobrança automática? Você continua com acesso até {data}."; "Para mudar para anual, ative o cartão de novo."; campo "E-mail da sua conta Mercado Pago" pré-preenchido com o do login e a dica "Use o mesmo e-mail da sua conta Mercado Pago."; com `pixHidden`, o lugar do "Gerar Pix" diz "Cobrança automática no cartão. Próxima cobrança em {data}."; com `pixCardWarning`, o aviso de pagar duas vezes da spec §5.1.
- `card-return-sync.tsx`: com `?cartao=retorno`, chama `syncCardSubscriptionAction` uma vez no `useEffect` e depois `router.replace` sem o parâmetro e `router.refresh()`.

- [ ] **Step 1: testes que falham.**
  - `getSubscriptionView`: Dono com `PENDING` → `card.initPoint` preenchido; Gerente → `initPoint: null`, `canManage: false`; Recepção → `card: null`;
  - flag desligada, sem cartão → `card.available: false`; flag desligada com `AUTHORIZED` → bloco `AUTHORIZED` (cancelar continua);
  - `AUTHORIZED` em `ACTIVE` → `pixHidden: true`; em `PAST_DUE` → `pixHidden: false`, `pixCardWarning: true`;
  - Gerente chamando cada uma das 4 actions → recusa; módulo `assinatura` no `actions-auth.test.ts` já cobre os exports novos;
  - `bannerFor('PAST_DUE', d, tz, { hasCard: true })` contém a frase do cartão;
  - histórico com uma linha `CARD_MP` estornada → rótulo "Estornado".
- [ ] **Step 2:** FAIL. **Step 3:** implementar (mobile primeiro, botões de 44 px). **Step 4:** PASS, `pnpm typecheck`, `pnpm lint`.
- [ ] **Step 5: commit** `feat(billing): cartão recorrente na página Assinatura e faixa com cartão`.

### Task 18: Administração com cartão

**Files:**
- Modify: `src/modules/billing/platform-admin.ts`, `src/app/admin/assinaturas/{page.tsx,actions.ts,admin-forms.tsx}`
- Test: `tests/integration/platform-admin.test.ts` (estender)

**Interfaces — Consumes:** Tarefas 4, 14 e 15. **Produces:**
- `SubscriptionOverviewRow` ganha `cardStatus: CardSubscriptionStatus | null`, `cardAmount: number | null`, `cardAmountPending: number | null`; coluna "Cartão" com status em palavras e valor, e "valor pendente no MP" quando `cardAmountPending` não é nulo.
- `cancelCardSubscriptionAdmin(headers, { tenantId }, deps?)`: `requirePlatformAdmin`, depois `cancelCardSubscriptionCore(tenantId, 'admin', userId)`; `cancelCardSubscriptionAdminAction` no `actions.ts` do admin.
- `extendTrial`: com preapproval vigente `AUTHORIZED` e nenhuma linha `CARD_MP` `APPROVED` → lança com "Cancele a cobrança automática antes de estender o teste."
- `setFounderDiscount`: grava o desconto; se há preapproval vigente não `CANCELLED`, grava `card_amount_pending = chargeAmount(card_plan, card_cycle, on)` e chama `updatePreapproval` fora da transação; sucesso → `card_amount`, limpa o pendente, audit `subscription.card_amount_changed`; falha ou recusa do MP → mantém o pendente e audita `subscription.card_amount_pending {reason}`.

- [ ] **Step 1: testes que falham.**
  - sem sessão e com Dono fora da lista, `cancelCardSubscriptionAdminAction` → `NotFoundError`;
  - admin cancela → `CANCELLED` no fake e no banco, audit `{by: 'admin'}`, período igual;
  - `extendTrial` com `AUTHORIZED` sem cobrança → recusa com a mensagem; com uma cobrança aprovada → estende;
  - ligar o fundador com cartão `AUTHORIZED` → `updatePreapproval` com a metade do valor, `card_amount` atualizado; com falha simulada → desconto gravado, `card_amount_pending` preenchido e audit;
  - a lista mostra `cardStatus: 'AUTHORIZED'` para o hotel com cartão e `null` para o outro.
- [ ] **Step 2:** FAIL. **Step 3:** implementar. **Step 4:** PASS.
- [ ] **Step 5: commit** `feat(admin): coluna e cancelamento do cartão, extensão de teste e fundador com cartão`.

### Task 19: E2E do cartão, runbook do cartão, docs e gate final (fecha o PR 4)

**Files:**
- Create: `tests/e2e/assinatura-cartao.spec.ts`
- Modify:
  - `tests/e2e/support/billing-helper.ts` (comando `card-charge <tenantId>`: lê o preapproval vigente, insere a linha `CARD_MP` `APPROVED` com ids `e2e-ap-<uuid>`/`e2e-pay-<uuid>` e `card_plan`/`card_cycle`/`card_amount`, chama `creditSubscriptionPeriod` em `withTenant`, imprime `{ periodEnd }`);
  - `docs/operacao/runbook.md` (seções "Estorno de cobrança em dobro" e "Ligar o cartão em produção" com os 5 passos e o roteiro de sandbox da spec §5.10, com campos em branco para os nomes dos tópicos, o `notification_url`, o `x-signature` em minúsculas, o `payer_email` e o estorno de teste);
  - `README.md` (seção "Fase 6B" e roadmap), `AGENTS.md` ("Onde o projeto está": 6B pronta, cartão desligado até a aplicação MP de produção; próxima: o que restar e a 5B, se ainda não entrou).

- [ ] **Step 1: E2E** `assinatura-cartao.spec.ts` (`MP_FAKE=1`, `MP_PLATFORM_CARD_ENABLED=1`, `EMAIL_CONSOLE=1` no `webServer.env`):
  1. cadastra hotel, salva CNPJ válido;
  2. em Assinatura, "Ativar no Mercado Pago" → a volta é imediata (`initPoint` = `back_url`);
  3. a tela mostra "Cobrança automática ativa" (o sync na volta lê `authorized` do fake do servidor);
  4. `node --import tsx tests/e2e/support/billing-helper.ts card-charge <tenantId>`; recarrega e vê "Ativa até" com a data de `periodEnd`;
  5. "Cancelar cobrança automática", confirma → "Gerar Pix" de volta;
  6. `expectMobileFriendly` na Assinatura.
- [ ] **Step 2:** o controlador roda o Playwright (o implementador não roda).
- [ ] **Step 3:** runbook, README e AGENTS.md.
- [ ] **Step 4: gate final (controlador):**
  - `pnpm format:check`, `pnpm lint`, `pnpm typecheck`;
  - `pnpm exec vitest run --project unit --maxWorkers=1`, depois `pnpm exec vitest run --project integration --maxWorkers=1`;
  - `pnpm build`, `pnpm worker:build`, `pnpm db:drift`;
  - `npx playwright test`;
  - `shellcheck deploy/oracle/*.sh`, se disponível.
- [ ] **Step 5: commits** `test(e2e): cartão recorrente do início ao cancelamento` e `docs: Fase 6B no README, no AGENTS.md e no runbook`. Abrir o PR 4.

---

## Verificação manual depois do merge (registrar no runbook, com data)

Da spec §8 "Produção": derrubar o worker e ver o alerta do UptimeRobot; rodar `backup.sh` e ver o
arquivo no R2 e o ping do Healthchecks; `restore.sh` em `phzm_restore` com contagens e `decifra=ok`;
erro forçado no worker com `release` = commit, inclusive depois de um `set-secret.sh`; o roteiro do
sandbox do cartão (§5.10). Nenhum desses passos é feito pelos agentes.
