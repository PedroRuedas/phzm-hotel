# Fase 6A: assinatura, onboarding, landing e preparo do deploy — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** O hotel escolhe um plano, paga a assinatura por Pix da conta Mercado Pago da plataforma e fica restrito ou suspenso por atraso. O hotel novo recebe "Primeiros passos". A landing ganha preços, termos e privacidade. O projeto fica pronto para subir no Railway.

**Architecture:**
- Novo módulo `src/modules/billing/`, com três partes:
  - `plans.ts` e `state.ts`, puros;
  - `subscription.ts`, para cobrança e aprovação;
  - `gates.ts`, para os portões.
- Uma migração cria `subscription` e `subscription_payment` (RLS) e duas funções `SECURITY DEFINER`: o lookup do webhook e a visão do admin.
- O estado continua em `Tenant.status`, recalculado das datas por um job diário. Os portões ficam em `requireMembership` e em `createReservationCore`.

**Tech Stack:** Next.js 16 (ler `node_modules/next/dist/docs/` antes de código de rota/action/proxy), Prisma 7 + Postgres RLS, Zod 4, pg-boss, Vitest, Playwright, Docker.

**Spec:** `docs/superpowers/specs/2026-12-18-fase-6-assinatura-onboarding-design.md`. A §10 (D1–D13) prevalece sobre o texto anterior.

## Global Constraints

- **Valores:**
  - planos `ESSENCIAL` 10 quartos / 9900, `POUSADA` 25 / 19900, `HOTEL` 50 / 34900 centavos por mês;
  - anual = 10 × mensal;
  - fundador = −50% (arredonda para baixo, em centavos);
  - tolerância de +2 quartos;
  - teste de 30 dias.
- **Estados:**
  - `paidUntil` = `currentPeriodEnd ?? trialEndsAt`;
  - atraso de 1–7 dias → `PAST_DUE`, de 8–59 → `RESTRICTED`, de ≥ 60 → `SUSPENDED`;
  - os dias contam no fuso do hotel.
- **Banco:**
  - toda tabela nova tem `tenant_id`, FK composta onde houver, RLS ENABLE + FORCE e a política `tenant_isolation` igual às outras;
  - toda consulta roda em `withTenant` com `tenantId`;
  - o web nunca usa `DATABASE_URL_OWNER` (D9).
- **Código:**
  - permissões só de `src/server/auth/permissions.ts` (`billing.manage` = owner), sem papel novo;
  - todo `actions.ts` novo é registrado em `tests/integration/actions-auth.test.ts` com teste de recusa (observação 0049);
  - toda rota HTTP nova (webhook da plataforma, `/admin`) tem testes de recusa.
- **Auditoria:** sem dado pessoal. CPF/CNPJ cifrado com `sealSecret` (`src/server/security/secrets.ts`), nunca em log ou auditoria.
- **Mercado Pago:** o cliente falso só existe com `MP_FAKE=1` e `APP_URL` local; o cliente da plataforma não exige as credenciais OAuth (D2).
- **Tabelas novas e limpeza de testes:** cada tabela nova entra nas três rotinas de limpeza (observação 0054):
  - `tests/setup/factories.ts` `deleteTenantAsOwner`;
  - `tests/e2e/support/map-seed.ts` `resetHotel`;
  - `tests/integration/audit.test.ts`, que apaga a organization.
- **Testes:** nunca no Postgres de dev (54320), nunca `prisma migrate reset`. Playwright usa a porta 3100.
- **Texto e interface:** pt-BR em tom acolhedor; alvos de 44 px; sem rolagem horizontal; status nunca só pela cor; página nova com `loading.tsx`.
- **Git:**
  - pathspecs explícitos;
  - mensagens no formato `tipo(escopo): ...` em português, terminando com `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- **Carga do PC:**
  - vitest com `--maxWorkers=2`;
  - suíte completa uma vez por tarefa, em segundo plano;
  - build e Playwright só pelo controlador, com o dev server parado.

## Review Focus

1. **Webhook da plataforma repetido ou fora de ordem** → aprova uma vez só, e o período não estende duas vezes. Teste na Tarefa 3.
2. **Pagar no último dia do teste e no primeiro dia de atraso** → período começa em `trialEndsAt` no primeiro caso e em agora no segundo; o status vai a `ACTIVE`. Teste na Tarefa 3.
3. **Hotel em `RESTRICTED` com hóspede hospedado** → check-out, pagamento e consumo funcionam; criar reserva no balcão e na vitrine é recusado. Teste na Tarefa 4.
4. **Hotel em `SUSPENDED`** → ação qualquer (criar quarto) recusada com `SubscriptionSuspendedError`; check-out e `billing.manage` passam. Teste na Tarefa 4.
5. **E-mail fora de `PLATFORM_ADMIN_EMAILS` na rota `/admin`** → 404, igual a rota inexistente, inclusive para Dono de hotel. Teste na Tarefa 6.

---

### Task 1: Planos, estado puro, migração e backfill

**Files:**
- Create: `src/modules/billing/plans.ts`, `src/modules/billing/state.ts`, `prisma/migrations/<timestamp>_fase6_assinatura/migration.sql`
- Modify:
  - `prisma/schema.prisma`;
  - `tests/setup/factories.ts` (`deleteTenantAsOwner`: apagar `subscription_payment` e `subscription` antes de `organization`);
  - `tests/e2e/support/map-seed.ts` (`resetHotel` só apaga dados do hotel; conferir se precisa das tabelas novas, e se não precisa, dizer por quê no relatório);
  - `tests/integration/audit.test.ts` (o delete de organization: apagar as tabelas novas antes).
- Test: `tests/unit/billing-plans.test.ts`, `tests/unit/billing-state.test.ts`, `tests/integration/fase6-schema.test.ts`

**Interfaces — Produces:**
- `type PlanKey = 'ESSENCIAL' | 'POUSADA' | 'HOTEL'`; `type BillingCycle = 'MONTHLY' | 'YEARLY'`.
- `PLANS: Record<PlanKey, { label: string; rooms: number; monthly: number }>`; `ROOM_TOLERANCE = 2`; `TRIAL_DAYS = 30`.
- `chargeAmount(plan, cycle, founder: boolean): number`.
- `roomLimit(plan, status): number`: no `TRIAL`, devolve `PLANS.HOTEL.rooms + 2`; senão, `PLANS[plan].rooms + 2`.
- `smallestPlanFor(activeRooms): PlanKey`.
- `subscriptionState(now: Date, dates: { trialEndsAt: Date; currentPeriodEnd: Date | null }, tz: string): TenantStatus`: puro, recalcula do zero (D8). `currentPeriodEnd` não nulo e no futuro → `ACTIVE`.
- **Prisma:**
  - `Subscription { tenantId @id, plan PlanKey @default(POUSADA), billingCycle @default(MONTHLY), currentPeriodEnd DateTime?, founderDiscount Boolean @default(false), billingDocumentEnc String?, billingDocumentType BillingDocumentType?, onboardingDismissedAt DateTime?, termsVersion String?, termsAcceptedAt DateTime?, createdAt, updatedAt }`;
  - `SubscriptionPayment { id uuid, tenantId, plan, billingCycle, amount Int, periodStart DateTime?, periodEnd DateTime?, method SubscriptionPaymentMethod (PIX_MP|MANUAL), status SubscriptionPaymentStatus (PENDING|APPROVED|EXPIRED|CANCELLED), providerPaymentId String? @unique, qrCode String?, qrCodeBase64 String?, expiresAt DateTime?, approvedAt DateTime?, createdAt }`;
  - índice único parcial `(tenant_id) where status = 'PENDING'`.
- **Migração:**
  - RLS ENABLE + FORCE + `tenant_isolation` nas duas tabelas;
  - `GRANT` para `phzm_app` como nas outras;
  - backfill: uma `subscription` por tenant, com `plan` = o menor plano que cabe nos quartos ativos e `currentPeriodEnd` nulo.

- [ ] **Step 1: testes que falham.**
  - **Plans:**
    - `chargeAmount('POUSADA','MONTHLY',false) === 19900`;
    - `chargeAmount('HOTEL','YEARLY',false) === 349000`;
    - `chargeAmount('ESSENCIAL','MONTHLY',true) === 4950`;
    - `roomLimit('ESSENCIAL','ACTIVE') === 12`;
    - `roomLimit('ESSENCIAL','TRIAL') === 52`;
    - `smallestPlanFor(11) === 'POUSADA'`;
    - `smallestPlanFor(60) === 'HOTEL'`.
  - **State** (tz `America/Sao_Paulo`, `trialEndsAt` = 2027-01-10T03:00Z, que é meia-noite local de 10/01):
    - em 2027-01-09 → `TRIAL`;
    - em 2027-01-10T12:00-03:00 → `PAST_DUE` (dia 1);
    - no dia 7 → `PAST_DUE`;
    - no dia 8 → `RESTRICTED`;
    - no dia 59 → `RESTRICTED`;
    - no dia 60 → `SUSPENDED`;
    - com `currentPeriodEnd` futuro → `ACTIVE`;
    - com `currentPeriodEnd` vencido há 8 dias → `RESTRICTED`.
  - **Schema:**
    - RLS forçado nas duas tabelas;
    - o app não lê a subscription de outro tenant;
    - o segundo `PENDING` do mesmo tenant viola a unicidade;
    - o backfill criou a linha para um tenant que já existia.
- [ ] **Step 2:** rodar, ver FAIL. **Step 3:** implementar e criar a migração (`pnpm prisma migrate dev --create-only` apontando para o banco de teste ou o shadow, nunca o 54320). **Step 4:** PASS e `pnpm db:drift` limpo.
- [ ] **Step 5: commit** `feat(billing): planos, estado da assinatura e tabelas`.

### Task 2: Cadastro com termos, páginas de termos e privacidade, e limite de quartos

**Files:**
- Create: `src/app/(public)/termos/page.tsx`, `src/app/(public)/privacidade/page.tsx`, `src/modules/billing/terms.ts`
- Modify:
  - `src/modules/tenants/register-hotel.ts`;
  - `src/app/(auth)/cadastro/{actions.ts,signup-form.tsx}`;
  - `src/modules/inventory/inventory.ts` (`createRoom`, `updateRoom`).
- Test: `tests/integration/register-hotel.test.ts` (estender), `tests/integration/room-limit.test.ts`

**Interfaces — Produces:**
- `TERMS_VERSION = '2026-12-18'`.
- `registerHotelSchema` ganha `acceptTerms: z.literal(true)`.
- `registerHotel` cria a `Subscription` (`POUSADA`, `MONTHLY`, `termsVersion`, `termsAcceptedAt`) na mesma transação e audita `tenant.terms_accepted` com `{ termsVersion }`.
- `RoomLimitError` com a mensagem `Seu plano permite até ${n} quartos. Troque de plano para cadastrar mais.`. A função `assertRoomCapacity(tx, tenantId, extra: number)` vive em `src/modules/billing/gates.ts`. Ela lê o status e a assinatura, conta os quartos ativos e usa `roomLimit`. Sem assinatura, vale `POUSADA` + o status atual (D5).
- **Copy das páginas de termos e privacidade:**
  - topo com "Versão ${TERMS_VERSION} — versão para revisão jurídica";
  - a privacidade cobre os pontos da spec §5.7.

- [ ] **Step 1: testes que falham.**
  - Cadastro sem `acceptTerms` → `ZodError` no campo.
  - Cadastro com aceite cria a subscription com `termsVersion = TERMS_VERSION`.
  - Hotel `ACTIVE` `ESSENCIAL` com 12 quartos ativos: `createRoom` → `RoomLimitError`.
  - O mesmo hotel em `TRIAL` cria o 13º quarto.
  - Reativar um quarto inativo acima do limite → `RoomLimitError`.
  - Desativar quarto nunca é recusado.
- [ ] **Step 2:** FAIL. **Step 3:** implementar. A caixa do formulário tem o texto "Li e aceito os Termos de uso e a Política de privacidade", com links que abrem em nova aba, e o label clicável tem 44 px. **Step 4:** PASS.
- [ ] **Step 5: commit** `feat(billing): aceite dos termos no cadastro e limite de quartos do plano`.

### Task 3: Cobrança por Pix da plataforma, aprovação, webhook e varredura

**Files:**
- Create:
  - `src/modules/billing/subscription.ts`;
  - `src/modules/billing/platform-mp.ts`;
  - `src/app/api/webhooks/mercadopago/plataforma/route.ts`.
- Modify:
  - `src/modules/payments/mp/client.ts` (`CreatePixInput.payer` ganha `documentType: 'CPF' | 'CNPJ'` e `document: string`, no lugar de `cpf`; atualizar todos os chamadores);
  - `src/modules/payments/mp/http-client.ts`;
  - `src/modules/payments/mp/fake-client.ts`, se precisar;
  - `src/modules/payments/sweep.ts`;
  - `src/worker/jobs/payments-sweep.ts`;
  - a migração da Tarefa 1 só se ainda não foi commitada; senão, uma migração nova com a função de lookup;
  - `src/modules/payments/cpf.ts` (adicionar `isValidCnpj`, ou criar `src/modules/payments/cnpj.ts`).
- Test: `tests/integration/subscription-charge.test.ts`, `tests/integration/platform-webhook.test.ts`

**Interfaces — Consumes:** Tarefa 1. **Produces:**
- **`getPlatformMpClient(): MpClient | null` (D2).** O falso vem com o mesmo teste de `getMpClient`; o HTTP vem com `MP_PLATFORM_ACCESS_TOKEN`; senão, `null`. `platformAccessToken(): string | null`.
- **`saveBillingDocument(headers, slug, { document })`**, permissão `billing.manage`. Detecta CPF (11 dígitos) ou CNPJ (14), valida os dígitos, grava cifrado e audita `subscription.document_saved` sem o número.
- **`createSubscriptionCharge(headers, slug, { plan, billingCycle }, deps?)`**, permissão `billing.manage`.
  - Recusas:
    - `BillingDocumentMissingError` sem documento;
    - `RoomLimitError` se os quartos ativos passam do limite do plano escolhido fora do teste (D5, usar `PLANS[plan].rooms + 2`);
    - `PlatformPaymentsUnavailableError` se `getPlatformMpClient()` é null.
  - Com um `PENDING` do mesmo plano e ciclo e ainda válido, devolve o existente.
  - Com plano ou ciclo diferente, cancela o antigo (`cancelPayment` e `CANCELLED`) e cria um novo (D13).
  - O Pix tem validade de 24 h. O pagador é o e-mail e o nome do Dono, mais o documento aberto.
  - `notificationUrl = ${APP_URL}/api/webhooks/mercadopago/plataforma`.
  - Devolve `{ id, amount, qrCode, qrCodeBase64, expiresAt, status }`.
- **`approveSubscriptionPayment(tx, tenantId, paymentId, now): Promise<'APPROVED' | 'ALREADY'>`.** É idempotente e trava a linha do pagamento.
  - `periodStart`:
    - no `TRIAL`, o maior entre `now` e `trialEndsAt` (D7);
    - nos outros estados, o maior entre `now` e `currentPeriodEnd ?? now`.
  - `periodEnd` = `periodStart` + 1 mês ou + 1 ano, no calendário.
  - Atualiza a subscription (`plan`, `billingCycle`, `currentPeriodEnd`), põe `tenant.status = subscriptionState(...)`, que dá `ACTIVE`, e audita `subscription.paid` com `{ plan, billingCycle, amount }`.
- **`syncSubscriptionPayment(tenantId, paymentId, deps?)`.** Reconsulta o pagamento no MP da plataforma: aprovado → `approve`; expirado ou cancelado → marca.
- **Migração:** a função `subscription_payment_lookup(provider_id text) returns table(tenant_id uuid, id uuid)`, `SECURITY DEFINER`, com `REVOKE PUBLIC` e `GRANT phzm_app`.
- **Rota do webhook.**
  - Valida a assinatura com `MP_PLATFORM_WEBHOOK_SECRET`, reusando `mp/signature.ts`.
  - Responde 401 com assinatura inválida e 200 com id desconhecido (sem revelar nada).
  - Senão, chama `syncSubscriptionPayment`.
- **Varredura.** `runPaymentsSweep` também roda quando há token da plataforma ou falso. A varredura inclui os `SubscriptionPayment` `PENDING`: o dono lista os ids e o trabalho de cada um roda em `withTenant`.

- [ ] **Step 1: testes que falham** (usar o `FakeMp` dos testes de integração existentes).
  - A cobrança sem documento é recusada.
  - O documento com dígitos errados é recusado.
  - O CNPJ válido é aceito, e no banco aparece cifrado (diferente do número).
  - A cobrança cria o `PENDING` com `amount` 19900. A chamada repetida devolve o mesmo id. Com plano diferente, o antigo vira `CANCELLED` e um novo é criado.
  - `fake.approve` + webhook assinado → `ACTIVE` e `currentPeriodEnd` = `periodStart` + 1 mês.
  - O webhook repetido → `'ALREADY'`, e o período não muda (Review Focus 1).
  - Pagar em `TRIAL` 10 dias antes do fim → `periodStart` = `trialEndsAt` (Review Focus 2).
  - Pagar em `PAST_DUE` → `periodStart` = agora.
  - O webhook com assinatura errada → 401. Com id desconhecido → 200, e nada muda.
  - A varredura aprova um `PENDING` aprovado no fake.
  - Sem token e sem fake → `PlatformPaymentsUnavailableError`.
  - O documento não aparece em nenhum `audit_log.metadata`.
- [ ] **Step 2:** FAIL. **Step 3:** implementar. **Step 4:** PASS, mais os testes existentes de Pix do hóspede (`public-pix`, `mp-*`) verdes depois da troca de `cpf` → `document`.
- [ ] **Step 5: commit** `feat(billing): assinatura por Pix da conta da plataforma, webhook e varredura`.

### Task 4: Job diário e portões do restrito e do suspenso

**Files:**
- Create: `src/worker/jobs/billing-tick.ts`
- Modify:
  - `src/modules/billing/gates.ts`;
  - `src/server/auth/session.ts` (`requireMembership`);
  - `src/modules/reservations/desk.ts` (`createReservationCore`);
  - `src/modules/booking/public-search.ts` (`PUBLIC_STATUSES`, `bookable`);
  - a página e o fluxo da vitrine (`src/app/(public-booking)/reservar/[tenantSlug]/...`);
  - `src/worker/boss.ts`;
  - as funções de check-out, pagamento de balcão, consumo (adicionar e estornar) e devolver crédito, que passam `allowWhenSuspended`.
- Test: `tests/integration/billing-tick.test.ts`, `tests/integration/billing-gates.test.ts`

**Interfaces — Consumes:** Tarefas 1 e 3. **Produces:**
- **`runBillingTick(deps: { now?: () => Date }, ownerDb?)`.**
  - O dono lista os tenants, com status, fuso, `trialEndsAt` e `currentPeriodEnd`.
  - Para cada um, calcula `subscriptionState`. Se o resultado difere do status atual, roda `withTenant`, atualiza `tenant.status` e audita `subscription.status_changed` com `{ from, to }`.
  - Expira os `SubscriptionPayment` `PENDING` com `expiresAt` < agora.
  - Devolve `{ changed: number, expired: number }`.
  - Fila `billing.tick`, agendada para `'15 3 * * *'`.
- **Portões:**
  - `canCreateReservations(status)`;
  - `SubscriptionRestrictedError`, com a mensagem `Reservas novas estão pausadas até a assinatura ser regularizada.`;
  - `SubscriptionSuspendedError`, com a mensagem `Assinatura suspensa. Só o dono pode reativar, na página Assinatura.`.
- **`requireMembership(headers, slug, action?, opts?: { allowWhenSuspended?: boolean })`.** Em `SUSPENDED`, recusa com `SubscriptionSuspendedError`, exceto quando:
  - `action` ∈ {`billing.manage`, `guests.export_delete`, `members.manage`};
  - `action` está ausente (leitura de página);
  - `opts.allowWhenSuspended` é verdadeiro.

  Os mapeadores de erro das actions (`member-action.ts` e afins) traduzem o erro para a mensagem dele.
- **`createReservationCore`.** Lê `tenant.status` na transação e lança `SubscriptionRestrictedError` se `!canCreateReservations`. O Pix tardio (`applyDepositApproved` → `reoccupy`) e o `moveStay` não passam por aí e continuam funcionando (D11).
- **Vitrine.**
  - `PUBLIC_STATUSES = ['TRIAL','ACTIVE','PAST_DUE','RESTRICTED']`.
  - `resolvePublicHotel` e a busca devolvem `bookable = status !== 'RESTRICTED'`. A página mostra `Reservas indisponíveis no momento. Fale com o hotel pelo WhatsApp ou telefone.` e esconde a busca.
  - `public-reservation-view` aceita também `SUSPENDED` só para leitura (D11). A página da reserva do hóspede continua.

- [ ] **Step 1: testes que falham.**
  - **Job:**
    - `TRIAL` vencido há 1 dia → `PAST_DUE`;
    - rodar de novo no mesmo dia → `changed` 0;
    - no dia 8 → `RESTRICTED`;
    - no dia 60 → `SUSPENDED`;
    - o pendente vencido → `EXPIRED`;
    - a auditoria registra `{ from, to }`.
  - **Portões** (Review Focus 3 e 4):
    - em `RESTRICTED`, `createDeskReservation` e `createPublicReservation` → `SubscriptionRestrictedError`;
    - em `RESTRICTED`, com uma reserva `CHECKED_IN`, consumo, pagamento e check-out funcionam;
    - em `SUSPENDED`, `createRoom` → `SubscriptionSuspendedError`;
    - em `SUSPENDED`, o check-out da reserva hospedada funciona e `createSubscriptionCharge` funciona;
    - em `RESTRICTED`, a vitrine devolve `bookable: false`;
    - em `SUSPENDED`, a busca devolve `null` e a página da reserva do hóspede ainda devolve dados.
- [ ] **Step 2:** FAIL. **Step 3:** implementar. **Step 4:** PASS, e rodar `tests/integration/actions-auth.test.ts`.
- [ ] **Step 5: commit** `feat(billing): job diário da assinatura e portões de restrito e suspenso`.

### Task 5: Página "Assinatura" e faixas no painel

**Files:**
- Create: `src/app/(app)/[tenantSlug]/assinatura/{page.tsx,loading.tsx,actions.ts,subscription-panel.tsx}`, `src/app/(app)/[tenantSlug]/_shell/billing-banner.tsx`
- Modify:
  - `src/app/(app)/[tenantSlug]/_shell/nav-items.ts`, com o item "Assinatura" (`segment: 'assinatura'`, sem `action`, para todos menos a Limpeza; ícone `CreditCard`);
  - o layout do shell, que renderiza a faixa;
  - `_shell/trial-badge.tsx`, com o link "Escolher plano" nos últimos 7 dias, só para o Dono;
  - `tests/integration/actions-auth.test.ts`.
- Test: `tests/integration/subscription-actions.test.ts`

**Interfaces — Consumes:** Tarefas 1, 3 e 4. **Produces:**
- **Actions:**
  - `saveBillingDocumentAction`;
  - `createSubscriptionChargeAction`;
  - `getSubscriptionChargeStatusAction(paymentId)`: lê o status e, se ainda `PENDING`, chama `syncSubscriptionPayment`. O cliente consulta a cada 5 s.
- **Página:**
  - Mostra o status em palavras: "Em teste até DD/MM", "Ativa até DD/MM", "Venceu em DD/MM", "Reservas pausadas desde DD/MM" ou "Suspensa".
  - Mostra os três cartões de plano, com "Seu hotel tem N quartos" e o plano recomendado marcado.
  - Tem o alternador mensal/anual ("2 meses grátis") e o preço com o desconto de fundador.
  - Tem o campo de documento, enquanto não houver um salvo.
  - O botão "Gerar Pix" mostra o QR e o copia e cola, reusando o componente Pix do hóspede da Fase 3B.
  - O histórico mostra data, plano, valor e status.
  - **Por papel:**
    - Gerente e Recepção veem só o status;
    - a Limpeza não vê o item no menu, e a página recusa com 403.
  - Sem MP da plataforma, a página mostra `PLATFORM_PIX_KEY` e `PLATFORM_CONTACT`, com o texto da spec §5.4.
- **Faixa** (ícone + texto):
  - `PAST_DUE`: `Sua assinatura venceu em DD/MM. Pague até DD/MM para não pausar as reservas novas.`;
  - `RESTRICTED`: `Reservas novas estão pausadas. Pague a assinatura para liberar.`;
  - `SUSPENDED`: `Assinatura suspensa: o painel está só para consulta. Pague para voltar a usar tudo.`.

  "Pagar agora" (link para `/[slug]/assinatura`) aparece só para o Dono. As datas vêm de `paidUntil` + 7 dias.

- [ ] **Step 1: testes que falham.**
  - Gerente → `createSubscriptionChargeAction` é recusada.
  - Limpeza → a página dá 403.
  - Dono com documento → a action devolve o QR.
  - O status action com fake aprovado → `APPROVED`, e o hotel fica `ACTIVE`.
  - O registro no actions-auth recusa recepção e limpeza.
- [ ] **Step 2:** FAIL. **Step 3:** implementar. **Step 4:** PASS, mais typecheck e lint.
- [ ] **Step 5: commit** `feat(billing): página Assinatura e avisos de atraso no painel`.

### Task 6: Administração da plataforma

**Files:**
- Create:
  - `src/modules/billing/platform-admin.ts`;
  - `src/app/admin/assinaturas/{page.tsx,actions.ts,loading.tsx}`;
  - a migração com `platform_subscription_overview()`.
- Modify: `.env.example` (`PLATFORM_ADMIN_EMAILS`, `PLATFORM_PIX_KEY`, `PLATFORM_CONTACT`, `MP_PLATFORM_ACCESS_TOKEN`, `MP_PLATFORM_WEBHOOK_SECRET`), `tests/integration/actions-auth.test.ts`
- Test: `tests/integration/platform-admin.test.ts`

**Interfaces — Produces:**
- **`requirePlatformAdmin(headers): Promise<{ userId; email }>`.** Lança `NotFoundError` sem sessão ou com e-mail fora da lista (comparação em minúsculas, lista separada por vírgula).
- **`listSubscriptionsOverview(headers)`.** Chama a função `SECURITY DEFINER`, que devolve:
  - `tenant_id`, `slug`, `name`, `status`;
  - `trial_ends_at`, `current_period_end`, `plan`;
  - `founder_discount`, `active_rooms`;
  - `pending_amount`, `pending_created_at`.

  A função tem `REVOKE PUBLIC` e `GRANT phzm_app`.
- **`confirmManualPayment(headers, { tenantId, plan, billingCycle, amount })`.** Cria um `SubscriptionPayment` `MANUAL` já `APPROVED`, via `approveSubscriptionPayment`. Roda em `withTenant(tenantId)`. Audita no hotel com o ator admin.
- **`setFounderDiscount(headers, { tenantId, on })`.**
- **`extendTrial(headers, { tenantId, days: 1..60 })`.** Soma os dias a `trialEndsAt` e recalcula o status (D8).

A página é uma tabela simples, com as ações em formulários. O layout é próprio, fora do shell do hotel.

- [ ] **Step 1: testes que falham** (Review Focus 5).
  - Sem sessão → `NotFoundError`.
  - Dono de hotel com e-mail fora da lista → `NotFoundError`, inclusive na página (`notFound()`).
  - O admin lista os hotéis de dois tenants.
  - A confirmação manual leva `PAST_DUE` → `ACTIVE`.
  - `extendTrial` em `RESTRICTED` volta para `TRIAL`.
  - Ligar o fundador → a próxima cobrança custa a metade.
  - O app sem a função não lê subscriptions de outro tenant (a RLS continua).
- [ ] **Step 2:** FAIL. **Step 3:** implementar. **Step 4:** PASS.
- [ ] **Step 5: commit** `feat(billing): tela do administrador da plataforma`.

### Task 7: Primeiros passos

**Files:**
- Create: `src/modules/onboarding/checklist.ts`, `src/app/(app)/[tenantSlug]/(hoje)/onboarding-card.tsx`, `src/app/(app)/[tenantSlug]/(hoje)/onboarding-actions.ts`
- Modify: `src/app/(app)/[tenantSlug]/(hoje)/page.tsx`, `tests/integration/actions-auth.test.ts`
- Test: `tests/integration/onboarding.test.ts`

**Interfaces — Produces:**
- `getOnboarding(headers, slug): Promise<{ items: { key: 'contact'|'rooms'|'payments'|'storefront'|'calendars'; done: boolean; optional: boolean; href: string }[]; requiredDone: number; requiredTotal: 4; visible: boolean; storefrontUrl: string }>`.
- As regras são as da D6. `visible` é falso quando os 4 obrigatórios estão feitos, quando `onboardingDismissedAt` está preenchido ou quando o papel não é Dono nem Gerente.
- `dismissOnboardingAction`, permissão `settings.manage`.
- O cartão mostra:
  - o título "Primeiros passos", "N de 4";
  - cada item com ícone de feito ou pendente e o texto, e o link para a tela;
  - "Copiar link da vitrine";
  - o botão "Esconder".

- [ ] **Step 1: testes que falham.**
  - Hotel recém-cadastrado → 0 de 4, `visible`.
  - Com tipo e quarto ativos e preço > 0 → `rooms` feito.
  - Com `pixKey` → `payments` feito.
  - Com `addressLine` e `whatsappContact` → `contact` feito.
  - Com `publicBookingEnabled` → `storefront` feito.
  - Com os 4 feitos → `visible` falso.
  - "Esconder" → `visible` falso.
  - Recepção → `visible` falso.
  - A action recusa a recepção.
- [ ] **Step 2:** FAIL. **Step 3:** implementar. **Step 4:** PASS.
- [ ] **Step 5: commit** `feat(onboarding): primeiros passos em Hoje`.

### Task 8: Landing com preços e perguntas frequentes

**Files:**
- Modify: `src/app/(public)/page.tsx`
- Create: `src/app/(public)/_components/pricing.tsx`, sendo client só o alternador
- Test: `tests/unit/landing-pricing.test.ts`, se houver lógica; senão, só o E2E da Tarefa 10

**Interfaces — Consumes:** `PLANS` e `chargeAmount` da Tarefa 1.

- **Seção "Preços":**
  - três cartões, com o limite de quartos e o valor do `PLANS`;
  - o alternador "Mensal / Anual (2 meses grátis)";
  - a nota "Preço de fundador: 50% de desconto vitalício para os 10 primeiros hotéis.";
  - o botão "Começar teste grátis de 30 dias" leva a `/cadastro`.
- **Seção "Perguntas frequentes":** usa `<details>` acessível, com as 6 perguntas da spec §5.7 respondidas a partir do que o produto faz de verdade:
  - Pix pelo Mercado Pago do próprio hotel;
  - iCal com Booking e Airbnb;
  - dados isolados por hotel;
  - cancelar quando quiser.
- **Rodapé:** links para Termos e Privacidade.
- `expectMobileFriendly` na landing.

- [ ] **Step 1:** se o valor exibido vem de uma função, testar que o anual do Pousada mostra "R$ 1.990/ano"; senão, pular para o Step 3. **Step 3:** implementar. **Step 4:** typecheck e lint.
- [ ] **Step 5: commit** `feat(landing): preços, perguntas frequentes e links legais`.

### Task 9: Docker, Railway e documentação do deploy

**Files:**
- Create: `Dockerfile`, `.dockerignore`, `railway.json`, `scripts/release.mjs`
- Modify: `.github/workflows/ci.yml` (job `docker build --target web` sem push), `README.md` (seção "Deploy no Railway"), `.env.example` (conferir que está completo)

**Decisões:**
- `node:24-slim` (D12), pnpm via corepack.
- Estágios: `deps` → `build` (`pnpm build` + `pnpm worker:build`).
- Alvo `web`: `pnpm start`, usa `PORT`.
- Alvo `worker`: `node dist/worker.js`.
- `scripts/release.mjs` roda `prisma migrate deploy` com `DATABASE_URL_OWNER`.
- `railway.json`: healthcheck `/api/health`, pre-deploy `node scripts/release.mjs`.
- **README**, os passos da spec §5.8:
  1. projeto;
  2. Postgres;
  3. `pnpm db:setup` contra o banco gerenciado, que cria `phzm_web`;
  4. os serviços `web` e `worker` com os alvos do Dockerfile;
  5. as variáveis (tabela com todas e para que servem);
  6. o domínio;
  7. o webhook MP da plataforma (URL `/api/webhooks/mercadopago/plataforma`);
  8. o primeiro admin (`PLATFORM_ADMIN_EMAILS`).

- [ ] **Step 1:** se o Docker estiver instalado no PC (`docker version`), rodar `docker build --target web .`, que deve sair 0. Se não estiver, anotar no relatório e confiar no job do CI.
- [ ] **Step 2: commit** `chore(deploy): Dockerfile, Railway e roteiro de deploy`.

### Task 10: E2E, seed do Líder, docs e gate

**Files:**
- Create: `tests/e2e/assinatura.spec.ts`
- Modify:
  - `src/modules/demo/seed-pilot.ts` (Líder: `ACTIVE`, `HOTEL`, `currentPeriodEnd` = agora + 1 ano, idempotente, D10);
  - `README.md` ("Fase 6A" e o roadmap);
  - `AGENTS.md` (status: 6A pronta; a próxima é 5B e 6B, que dependem de contas externas).

- [ ] **Step 1: E2E (D3).**
  - **Cenário 1:**
    1. cadastro com aceite dos termos;
    2. "Primeiros passos" mostra 0 de 4;
    3. criar tipo e quarto, e o item marca;
    4. salvar a chave Pix;
    5. levar `trialEndsAt` para 2 dias atrás por SQL;
    6. importar e chamar `runBillingTick`;
    7. recarregar: a faixa "Sua assinatura venceu" aparece;
    8. em Assinatura, informar o CNPJ válido e "Gerar Pix" (fake): o QR aparece;
    9. aprovar pelo helper que chama `approveSubscriptionPayment`;
    10. recarregar: "Ativa até", e a faixa some.
  - **Cenário 2:** hotel em `RESTRICTED` por SQL → a vitrine mostra "Reservas indisponíveis no momento". `expectMobileFriendly` na Assinatura e na landing. Limpar os rate limits no `beforeEach`.
- [ ] **Step 2:** o controlador roda o Playwright (o implementador não roda).
- [ ] **Step 3:** o seed, com o teste do seed-pilot cobrindo a assinatura `ACTIVE`, e as docs.
- [ ] **Step 4: Gate (controlador).**
  - `pnpm format:check`, `pnpm lint`, `pnpm typecheck`;
  - `pnpm exec vitest run --maxWorkers=2`;
  - `pnpm worker:build`, `pnpm db:drift`;
  - `npx playwright test` (inclui o build).
- [ ] **Step 5: commits** `test(e2e): assinatura do cadastro ao pagamento` e `docs: Fase 6A no README e no AGENTS.md`.
