# Fase 3B: Mercado Pago, Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Each hotel connects its own Mercado Pago account. Guests then pay the deposit by Pix with a QR code on the reservation page, and the reservation confirms itself. Refunds of MP payments go out through the API, and the front desk can send a payment link.

**Architecture:**
- A thin `fetch` client sits behind an injectable `MpClient` interface. Tests use an in-memory `FakeMp`.
- Each hotel's OAuth tokens are stored encrypted with AES-256-GCM.
- One idempotent `syncMpPayment` state machine applies MP's truth. Four triggers feed it:
  - the webhook (processed inline);
  - the token page's status poll (throttled);
  - the worker's `payments.sweep` cron, every minute;
  - manual retry.
- The web app never touches pg-boss. The worker reads `webhook_event` and PENDING rows as an outbox.

**Tech Stack:** Next.js 16 (route handlers and server actions; read `node_modules/next/dist/docs/` first), Prisma 7 + Postgres RLS, Zod 4, pg-boss 12 (worker only), Vitest, Playwright, and Node `crypto`.

**Spec:** `docs/superpowers/specs/2026-12-08-fase-3b-mercado-pago-design.md`. Read it fully, especially the section "Decisões depois do builder check", which overrides earlier text. The 3A base is `docs/superpowers/specs/2026-12-07-fase-3a-reserva-direta-design.md`.

**Code base: `main` after PR #1 (3D showcase and staff panel).** This plan was written against commit `1581587` (end of 3A). PR #1 then changed files this plan touches. Start every task from the latest `origin/main`, and re-read these files before editing them:
- `src/app/(public-booking)/reservar/[tenantSlug]/` (Task 4). `page.tsx` now renders the 3D building showcase (`_components/building-*`, `room-detail-panel.tsx`, `rate-table.tsx`), and `booking-flow.tsx` takes guest options from `_lib/guest-options.ts`. Put the CPF field and the QR display into the existing booking flow and token page. Do not rebuild the page.
- `src/modules/public-hotel/` is new. It holds the showcase's read model (rooms, rates, floor plan). Public search, booking and pricing still live in `src/modules/booking/`. Keep `paymentMode` there (Task 4), and expose it in `public-hotel` only if the showcase needs it.
- `src/modules/demo/seed-pilot.ts` (Task 9) now seeds the Hotel Líder inventory through `seed-lider-inventory.ts`. The showcase's floor plan is in `src/brands/hotel-lider/floor-plan.ts`. Add the MP test connection after that step, and keep the seed idempotent.
- The staff shell (`src/app/(app)/[tenantSlug]/layout.tsx`, `_shell/app-nav.tsx`, `_shell/context-bar.tsx`, `_shell/nav-items.ts`) was redesigned. The bottom bar now always reserves a "Mais" slot. Any new settings entry for the MP connection follows the new `nav-items.ts`.
- `painel` is now a reserved tenant slug (`src/modules/tenants/slug.ts`).

## Global Constraints

- **Money:** integer cents everywhere. MP wants reais, so convert only at the client boundary: `transaction_amount = cents / 100`, and compare back with `Math.round(x * 100)`.
- **Status rules:**
  - Never trust the webhook body or client input. Status comes only from `GET /v1/payments/{id}` with the hotel's token.
  - `external_reference` must equal the local `payment.id`.
  - The amount must match.
- **Idempotency:** `X-Idempotency-Key` = the local `Payment.id` on create and on refund. Each retry of a rejected refund is a new REFUND row, so it gets a new key.
- **Token secrecy:** tokens and CPF are encrypted at rest with `PAYMENTS_ENCRYPTION_KEY` (32 bytes, base64). Never log, audit or send them to the client. The CPF is shown only masked: `***.456.789-**`.
- **Locking:** every money transition locks the reservation first (`lockReservation`, FOR UPDATE), then the rooms (sorted), then the rest. Same order as 3A.
- **No HTTP to MP inside a DB transaction.** Call MP before or after the transaction, and record the intent and result in rows.
- **Clock:** injectable `now` (`deps.now`). No bare `new Date()` in modules.
- **Tenancy:**
  - Tenant isolation: RLS ENABLE+FORCE on every new table, composite tenant FKs, an explicit `tenantId` in every query, and work done through `withTenant`.
  - The worker uses the owner connection only to discover tenant ids (ESLint-restricted import), as in 3A.
- **Web app and pg-boss:** the web app must not import pg-boss or the owner DB client.
- **Env:**
  - New variables: `APP_URL` and `PAYMENTS_ENCRYPTION_KEY`, both required only when `MP_CLIENT_ID` is set.
  - Without MP env the app behaves exactly like 3A.
- **Copy:** all UI copy in pt-BR, in the warm tone. Mobile touch targets are 44px. Status is never conveyed by colour alone.
- **Tests:**
  - Never run tests against the dev Postgres on 54320; test global-setup rewrites the cluster-wide `phzm_web` password.
  - Never run `prisma migrate reset`.
  - Migrations go through `prisma migrate dev`, and `pnpm db:drift` must be clean.
  - Parallel implementers in one worktree: run Playwright on distinct temp ports (3101+), deleted afterwards.
- **Git:** commit with an explicit pathspec. Plain git commands. End each message with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- **HTTP entry points** (observation 0049): every new route or action is listed in its task with who may call it, and has a test proving refusal for the wrong caller. New `actions.ts` files are registered in `tests/integration/actions-auth.test.ts`.

## Review Focus

1. **The webhook and the status poll process the same approval at the same time.** Exactly one APPROVED transition, one confirmation and one audit. Owner: Task 5 (a concurrent `syncMpPayment` test).
2. **MP says `approved` but the amount differs, or the `external_reference` points to another payment.** The payment is not approved locally, and an alert-level audit is written. Owner: Task 5.
3. **A webhook arrives on hotel A's URL with a payment id that belongs to hotel B.** Nothing changes in either hotel, and the response is still 200. Owner: Task 6.
4. **The token expires, or is revoked (401), between the reservation commit and the Pix creation.**
   - The reservation still exists, PENDING.
   - The page offers manual Pix if a key exists, otherwise "Tentar de novo".
   - The connection goes to NEEDS_RECONNECT.
   Owner: Task 4.
5. **A refund is approved while the same MP payment's sync is running, or two refunds race.** The refundable ceiling counts PENDING and APPROVED REFUNDs, so the total sent to MP never exceeds what was paid. Owner: Task 7.

---

### Task 1: Foundations: env, encryption, CPF, permission, schema

**Files:**
- Modify:
  - `src/env.ts` (adds `APP_URL` and `PAYMENTS_ENCRYPTION_KEY`, required only if `MP_CLIENT_ID` is set);
  - `src/server/auth/permissions.ts` (adds `payments.connect`: `['owner']`);
  - `prisma/schema.prisma`.
- Create:
  - `src/server/security/secrets.ts`;
  - `src/modules/payments/cpf.ts`;
  - the migration `prisma/migrations/<ts>_mercado_pago/`.
- Test:
  - `tests/unit/secrets.test.ts`;
  - `tests/unit/cpf.test.ts`;
  - `tests/integration/mp-schema.test.ts`;
  - update the permission matrix test, if one exists.

**Interfaces:**
- Produces:
  - `sealSecret(plain: string): string` and `openSecret(sealed: string): string`. Format: base64 of `iv(12)|tag(16)|ciphertext`, AES-256-GCM. `openSecret` throws `SecretError` on tamper or a wrong key.
  - `isValidCpf(raw: string): boolean` and `normalizeCpf(raw: string): string`, which return 11 digits. Also `maskCpf(digits: string): string`, which returns `***.456.789-**`.
  - The Prisma models below.
- **Migration** (RLS ENABLE+FORCE and the `tenant_isolation` policy on each new tenant table; composite FKs `(tenant_id, x)` → parent `(tenant_id, id)` ON DELETE RESTRICT):
  - `mp_connection`:
    - columns: `tenant_id` PK and FK, `mp_user_id text`, `nickname text?`, `public_key text?`, `live_mode bool`, `access_token_enc text`, `refresh_token_enc text?`, `expires_at timestamptz`, `status mp_connection_status` (CONNECTED, NEEDS_RECONNECT, DISCONNECTED), `connected_by_user_id text`, `connected_at`, `last_error text?`, `updated_at`.
  - `oauth_state`:
    - columns: `state text PK`, `tenant_id`, `user_id`, `code_verifier text`, `expires_at`, `used_at?`.
    - It is read by the callback before the tenant is known. Give it a SECURITY DEFINER function `consume_oauth_state(state) returns (tenant_id, user_id, code_verifier)`, which is single-use and rejects expired rows, instead of RLS reads.
  - `webhook_event`:
    - columns: `id uuid`, `tenant_id`, `provider text default 'mercadopago'`, `request_id text`, `data_id text`, `topic text`, `received_at`, `processed_at?`, `attempts int default 0`, `last_error text?`.
    - Unique `(tenant_id, provider, request_id, data_id)`.
  - `payment` gets new columns:
    - `qr_code text?`, `qr_code_base64 text?`, `provider_status text?`, `provider_account_id text?`, `provider_refund_id text?`, `orphan bool not null default false`;
    - `refund_of_payment_id uuid?`, a composite FK to payment;
    - `last_synced_at timestamptz?`.
    - A partial index `(tenant_id, status) where method = 'PIX_MP'`.
  - `guest` gets `cpf_enc text?`.

- [ ] **Step 1: Write the failing tests.**
  - `secrets.test.ts`:
    - round trip;
    - two seals of the same plain text differ (random IV);
    - one flipped byte → `SecretError`;
    - a different key → `SecretError`.
  - `cpf.test.ts`:
    - `isValidCpf('529.982.247-25') === true`;
    - `'111.111.111-11'` → false;
    - a wrong check digit → false;
    - `maskCpf('52998224725') === '***.982.247-**'`.
  - `mp-schema.test.ts`:
    - as `phzm_web` under `withTenant(A)`, rows of B in `mp_connection` and `webhook_event` are invisible;
    - `consume_oauth_state` returns once, then nothing;
    - an expired state returns nothing.
- [ ] **Step 2: Run the tests.** `pnpm vitest run tests/unit/secrets.test.ts tests/unit/cpf.test.ts tests/integration/mp-schema.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement**, plus the migration via `pnpm prisma migrate dev --name mercado_pago`.
  - Generate `PAYMENTS_ENCRYPTION_KEY` into the developer's `.env` only, and never print it.
  - Add `APP_URL=http://localhost:3100` to `.env.example`, and add `PAYMENTS_ENCRYPTION_KEY=` to `.env.example` with a comment on how to generate it.
- [ ] **Step 4: Run the tests** and `pnpm db:drift`. Expected: PASS, "No difference detected".
- [ ] **Step 5: Commit** `feat(payments): base do Mercado Pago (cifra de segredos, CPF, permissão e tabelas)`.

### Task 2: MpClient, FakeMp and webhook signature

**Files:**
- Create:
  - `src/modules/payments/mp/client.ts`, the interface and types;
  - `src/modules/payments/mp/http-client.ts`, the `fetch` implementation;
  - `src/modules/payments/mp/signature.ts`;
  - `tests/support/fake-mp.ts`;
  - `scripts/mp-smoke.ts`, with `"mp:smoke"` in `package.json`.
- Test:
  - `tests/unit/mp-signature.test.ts`;
  - `tests/unit/mp-http-client.test.ts` (stubs global `fetch`).

**Interfaces:**
- Produces:

  ```ts
  interface MpClient {
    exchangeCode(i: { code: string; codeVerifier: string; redirectUri: string }): Promise<MpTokens>;
    refresh(refreshToken: string): Promise<MpTokens>;
    me(accessToken: string): Promise<{ userId: string; nickname: string | null }>;
    createPix(accessToken: string, i: { idempotencyKey: string; amountCents: number; description: string;
      expiresAt: Date; externalReference: string; notificationUrl: string | null;
      payer: { email: string; firstName: string; lastName: string; cpf: string } }): Promise<MpPayment>;
    getPayment(accessToken: string, id: string): Promise<MpPayment>;
    cancelPayment(accessToken: string, id: string): Promise<MpPayment>;
    refund(accessToken: string, paymentId: string, i: { idempotencyKey: string; amountCents: number }): Promise<MpRefund>;
  }
  type MpTokens = { accessToken: string; refreshToken: string | null; expiresInSeconds: number; userId: string; publicKey: string | null; liveMode: boolean };
  type MpPayment = { id: string; status: 'pending'|'approved'|'authorized'|'in_process'|'in_mediation'|'rejected'|'cancelled'|'refunded'|'charged_back';
    amountCents: number; externalReference: string | null; collectorId: string | null; qrCode: string | null; qrCodeBase64: string | null; dateOfExpiration: Date | null };
  type MpRefund = { id: string; status: 'approved'|'in_process'|'rejected'|'cancelled'; amountCents: number };
  class MpError extends Error { status: number; code: 'UNAUTHORIZED'|'NOT_FOUND'|'BAD_REQUEST'|'UNAVAILABLE' }
  ```

  - `verifyMpSignature({ xSignature, xRequestId, dataId, secret, now, toleranceMs = 300_000 }): boolean`. Build the manifest `id:<dataId>;request-id:<xRequestId>;ts:<ts>;` and omit any absent part, as the MP docs say. Use HMAC-SHA256 hex and `timingSafeEqual`. Reject when `|now - ts| > tolerance`; ts is in ms.
  - `FakeMp implements MpClient`: an in-memory store with test helpers `approve(id)`, `reject(id)`, `failNext(code)`, `setRefundStatus(...)`. It records calls and honours idempotency keys (the same key returns the same object).
  - `getMpClient(): MpClient`: a module-level default (`HttpMpClient`), overridable by `setMpClientForTests(c)`.
- **Endpoints**, base `https://api.mercadopago.com`:
  - `POST /oauth/token` (with `grant_type` `authorization_code` or `refresh_token`);
  - `GET /users/me`;
  - `POST /v1/payments`;
  - `GET /v1/payments/{id}`;
  - `PUT /v1/payments/{id}` with `{status:'cancelled'}`;
  - `POST /v1/payments/{id}/refunds`.
- Timeout: 8 s via `AbortSignal.timeout`. 401 → `MpError('UNAUTHORIZED')`. 5xx or network → `'UNAVAILABLE'`.

- [ ] **Step 1: Write the failing tests.**
  - Signature:
    - a known vector (compute the expected hex in the test with node crypto from a fixed secret and manifest) → true;
    - a wrong secret → false;
    - ts 6 min old → false;
    - missing `x-request-id` → the manifest omits that part, and it is still verifiable.
  - HTTP client with stubbed fetch:
    - `createPix` sends `transaction_amount: 150.5` for 15050 cents, the `X-Idempotency-Key` header, `payment_method_id: 'pix'` and `payer.identification {type:'CPF', number}`;
    - it maps `point_of_interaction.transaction_data.qr_code(_base64)`;
    - a 401 → `MpError` with code UNAUTHORIZED;
    - it never logs the token (spy on console).
- [ ] **Step 2: Run.** `pnpm vitest run tests/unit/mp-*.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Check the current MP docs (Context7 `/websites/mercadopago_br_developers_pt`) for the Pix `date_of_expiration` minimum and format, and the `users/me` fields.
  - Write `scripts/mp-smoke.ts`, which uses `MP_TEST_ACCESS_TOKEN` to create a R$ 1,00 Pix, prints only the id, status and whether a QR is present, then cancels it.
- [ ] **Step 4: Run** the tests. Expected: PASS. Run `pnpm mp:smoke` once, and record its output (no secrets) in the report.
- [ ] **Step 5: Commit** `feat(payments): cliente do Mercado Pago, MP falso para testes e assinatura do webhook`.

### Task 3: Connection: OAuth, test account, disconnect, refresh, settings screen

**Files:**
- Create:
  - `src/modules/payments/connection.ts`;
  - `src/app/api/mp/connect/route.ts`;
  - `src/app/api/mp/callback/route.ts`;
  - `src/app/(app)/[tenantSlug]/configuracoes/pagamentos/` (page, actions and form);
  - `src/worker/jobs/refresh-mp-tokens.ts`.
- Modify:
  - `src/worker/boss.ts` (queue `payments.refresh-tokens`, cron `0 4 * * *`);
  - the settings navigation (add the "Pagamentos" section).
- Test:
  - `tests/integration/mp-connection.test.ts`;
  - `tests/e2e/payments-settings.spec.ts`.

**Interfaces:**
- Consumes: Task 1 `sealSecret`/`openSecret`, `payments.connect`; Task 2 `getMpClient`.
- Produces:
  - `startConnect(headers, slug): Promise<{ authorizeUrl: string }>`. It requires `payments.connect`, creates `oauth_state` (32-byte state, PKCE S256 verifier, 10 min) and builds `https://auth.mercadopago.com/authorization?client_id&response_type=code&platform_id=mp&state&redirect_uri=${APP_URL}/api/mp/callback&code_challenge&code_challenge_method=S256`.
  - `completeConnect({ state, code }, deps?): Promise<{ tenantSlug: string }>`.
    - It consumes the state and re-checks that the user is still an owner of that tenant.
    - It calls exchange, then `me`, upserts `mp_connection` CONNECTED with sealed tokens, and audits `payments.connected` with `{ mpUserId, liveMode }`.
  - `connectTestAccount(headers, slug)`.
    - It requires `payments.connect`, `NODE_ENV !== 'production'` and `MP_TEST_ACCESS_TOKEN`.
    - It calls `me(MP_TEST_ACCESS_TOKEN)` and stores the connection with `live_mode=false`, `refresh_token null` and `expires_at` = now + 180 d.
  - `disconnect(headers, slug, deps?)`.
    - It requires `payments.connect`.
    - It cancels the open PIX_MP PENDING payments at MP (best-effort, outside the transaction) and marks them EXPIRED.
    - It sets DISCONNECTED and wipes the encrypted tokens. Audit: `payments.disconnected`.
  - `getMpAccess(tenantId, deps?): Promise<{ accessToken: string; mpUserId: string } | null>`.
    - It returns null unless the status is CONNECTED.
    - It decrypts the token. If `expires_at` < now, it returns null and sets NEEDS_RECONNECT.
  - `markNeedsReconnect(tenantId, reason)`: called on any `MpError('UNAUTHORIZED')`. Audit: `payments.token_refresh_failed`.
  - `refreshExpiringTokens(deps?)`: refreshes tokens expiring within 30 days. It loops per tenant, with a try/catch per tenant, and failure → `markNeedsReconnect`.
  - `getConnectionView(headers, slug)`: returns `{ status, nickname, mpUserId, liveMode, expiresAt, testAccountAvailable }`, and never the tokens.
- **HTTP entry points:**

  | Route | Who may call it | When refused |
  |---|---|---|
  | `GET /api/mp/connect?slug=` | a session that is owner of the slug | otherwise 403 |
  | `GET /api/mp/callback` | anyone, but works only with a valid unused state whose user is still owner | otherwise a redirect to `/<slug>/configuracoes/pagamentos?erro=...`, or 400 with no slug |

  The server actions (test account, disconnect) live in a new `actions.ts`, registered in actions-auth with owner only.

- [ ] **Step 1: Write the failing tests** (FakeMp injected):
  - connect then callback stores CONNECTED, and the DB holds no plaintext token (a raw select shows no FakeMp token substring);
  - a reused state → refused;
  - an expired state → refused;
  - a state from user U after U was demoted to manager → refused;
  - a manager calling `startConnect` → `ForbiddenError`;
  - `getMpAccess` on DISCONNECTED → null;
  - expired → null, with status NEEDS_RECONNECT;
  - `disconnect` cancels the open Pix in FakeMp and marks them EXPIRED;
  - `refreshExpiringTokens`:
    - refreshes one tenant;
    - another tenant's failure sets NEEDS_RECONNECT on that one only;
  - `connectTestAccount` throws when `NODE_ENV='production'`.
  - e2e:
    - the owner sees "Pagamentos" with the "Conectar Mercado Pago" button;
    - after a (stubbed) test-account connect it shows "Conectado (conta de teste)";
    - a manager doesn't see the connect buttons.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the integration tests, plus e2e on a temp port. Expected: PASS.
- [ ] **Step 5: Commit** `feat(payments): conectar e desconectar o Mercado Pago do hotel, com renovação do token`.

### Task 4: Create the Pix: site booking, token page QR, desk-link payer form

**Files:**
- Create: `src/modules/payments/pix.ts`.
- Modify:
  - `src/modules/booking/public-booking.ts` (CPF in the input when the hotel uses MP; the Pix is created after commit);
  - `src/modules/booking/public-search.ts` (`resolvePublicHotel` exposes `paymentMode`);
  - `src/modules/booking/public-reservation-view.ts` (QR fields and `paymentMode`);
  - the public pages under `src/app/(public-booking)/reservar/[tenantSlug]/` (CPF field, QR display with copy, "Tentar de novo", and the payer form when no Pix exists yet).
- Test:
  - `tests/integration/mp-pix-create.test.ts`;
  - update `tests/integration/public-booking.test.ts`;
  - `tests/e2e/public-booking-mp.spec.ts`.

**Interfaces:**
- Consumes: Task 3 `getMpAccess` and `markNeedsReconnect`; Task 2 `MpClient.createPix`; Task 1 CPF helpers and `sealSecret`.
- Produces:
  - `paymentModeFor(tenantId): Promise<'MP' | 'MANUAL' | 'NONE'>`:
    - `'MP'` if `getMpAccess` is not null;
    - `'MANUAL'` if a Pix key is configured;
    - otherwise `'NONE'`.
    The public hotel is bookable when the mode is not `'NONE'`. This replaces the 3A rule "needs a Pix key".
  - `ensurePixForReservation(tenantId, reservationId, payer?, deps?): Promise<{ ok: true; paymentId: string } | { ok: false; reason: 'NO_MP' | 'NEEDS_PAYER' | 'MP_FAILED' }>`. It reuses an open PIX_MP PENDING payment if one exists. Otherwise:
    1. a transaction locks the reservation, requires PENDING, and inserts a `Payment` (DEPOSIT, PIX_MP, PENDING, amount = `depositAmount`, `provider_account_id` = mpUserId);
    2. it calls `createPix` with `idempotencyKey = payment.id`, `externalReference = payment.id`, `expiresAt = max(holdExpiresAt, now + 30min)` and `notificationUrl = ${APP_URL}/api/webhooks/mercadopago/${tenantId}`. The notification URL is null when `APP_URL` is localhost;
    3. a transaction stores the `providerPaymentId`, QR, `provider_status` and `expires_at`.
    - On `MpError`, it marks the local payment REJECTED with a reason. A 401 → `markNeedsReconnect`.
  - `submitPayerAndCreatePix(slug, token, { cpf, email? })`: public, used on the token page when no Pix exists. It is rate-limited with `enforceSearchLimit(ip)`, validates the CPF, stores `guest.cpf_enc` (sealed) and the email if missing, then calls `ensurePixForReservation`.
  - The public input adds `guest.cpf`, required when the mode is `'MP'` and ignored otherwise. Create flow: commit the reservation (3A core, unchanged), then `ensurePixForReservation` with the payer. Failure never rolls back the reservation.
- **Token page states**, when the mode is MP:
  - Pix ready: the QR image (`data:image/png;base64`), the copy-paste code with a "Copiar" button, and the countdown;
  - no Pix yet (desk link): a CPF form, plus email if missing;
  - `MP_FAILED`: "Não conseguimos gerar o Pix agora." with "Tentar de novo", and the manual key if configured.
  - Per spec decision 7, a QR that was already issued keeps showing even if the connection later needs a reconnect.
- **HTTP entry point:** the new public action `submitPayerAndCreatePix`. It is refused when:
  - the token is not of that slug (same null/404 as 3A);
  - the reservation is not PENDING;
  - the rate limit is exceeded;
  - the CPF is invalid (pt-BR message).

- [ ] **Step 1: Write the failing tests:**
  - an MP hotel booking with a valid CPF → a reservation PENDING with one PIX_MP PENDING payment holding a QR; FakeMp received `transaction_amount = depositAmount/100` and `X-Idempotency-Key = payment.id`;
  - FakeMp `failNext('UNAVAILABLE')` → the reservation still exists, with a REJECTED payment; the view `pixState: 'FAILED'`;
  - a retry → a new payment with a QR;
  - `failNext('UNAUTHORIZED')` → the connection is NEEDS_RECONNECT and `paymentModeFor` returns MANUAL when a key exists;
  - an invalid CPF → a ZodError-equivalent pt-BR error, with nothing written;
  - an MP hotel without a Pix key is bookable; a hotel with neither → null (not bookable);
  - `submitPayerAndCreatePix` with another hotel's token → null/404;
  - the view never contains the CPF or `qr_code_base64` of another reservation;
  - the e2e (FakeMp wired via a test env flag `MP_FAKE=1` read only when `NODE_ENV !== 'production'`): a guest fills in the CPF, sees the QR image and "Copiar", with 44px targets and no horizontal scroll.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS. The existing 3A manual-Pix tests still pass.
- [ ] **Step 5: Commit** `feat(booking): Pix do Mercado Pago na reserva pelo site e na tela do hóspede`.

### Task 5: Sync state machine: confirm, late payment, orphan; manual confirm and cancel cancel the open Pix

**Files:**
- Create: `src/modules/payments/sync.ts`.
- Modify:
  - `src/modules/reservations/deposit.ts` (extract `applyDepositApproved(tx, tenantId, reservation, payment, actorUserId | null, deps)` from `confirmDeposit`, keeping the 3A behaviour);
  - `src/modules/reservations/change.ts` (cancel cancels the open PIX_MP);
  - `deposit.ts` `confirmDeposit` (cancels the open PIX_MP).
- Test: `tests/integration/mp-sync.test.ts`.

**Interfaces:**
- Consumes: Task 4's payments; Task 3 `getMpAccess`; 3A's late-deposit logic (`LateDepositRoomTakenError`, `LateDepositPastCheckInError`).
- Produces `syncMpPayment(tenantId, providerPaymentId, deps?): Promise<SyncOutcome>`, where `SyncOutcome` is `'CONFIRMED' | 'LATE_CONFIRMED' | 'ORPHANED' | 'NOOP' | 'REJECTED' | 'IGNORED'`.
  1. Without access, return `IGNORED`.
  2. `getPayment` happens **outside** the transaction.
  3. In a transaction:
     - lock the reservation of the local payment found by `(tenantId, providerPaymentId)`. If none is found, or `externalReference !== payment.id`, return `IGNORED`;
     - set `last_synced_at` and `provider_status`.
  4. Then apply the rules in order:
     - Local status is already terminal and equals the target → `NOOP`.
     - `approved`:
       - The amount differs → keep it PENDING, audit `payment.amount_mismatch`, return `IGNORED`.
       - Mark it APPROVED, then branch on the reservation status:
         - PENDING → `applyDepositApproved`, which confirms. Audit `payment.approved`. Return `CONFIRMED`.
         - EXPIRED → try the 3A late reoccupy. On success → `LATE_CONFIRMED`. On failure: `orphan = true`, audit `payment.orphaned`, `ORPHANED`.
         - Any other status → `orphan = true`, `ORPHANED`.
     - `rejected`, `cancelled` → local REJECTED or EXPIRED, return `REJECTED`.
     - `refunded`, `charged_back` → record `provider_status`, audit `payment.provider_reversed` (alert), `NOOP`.
     - `pending`, `in_process` → `NOOP`.
  - `cancelOpenPix(tenantId, reservationId, deps?)`: after commit, it calls `cancelPayment` for each PIX_MP PENDING (best-effort) and marks them EXPIRED. It is called by `confirmDeposit` (manual) and by `cancelReservation`, after their transactions.
- **`applyDepositApproved` with an MP payment** must **reuse** that payment row (no second DEPOSIT), unlike the manual path, which creates `PIX_MANUAL`.

- [ ] **Step 1: Write the failing tests:**
  - FakeMp approves → `CONFIRMED`; the reservation is CONFIRMED with exactly one DEPOSIT payment, APPROVED;
  - **Review Focus 1:** `Promise.all` of two `syncMpPayment` calls on the same approved id → one returns `CONFIRMED`, the other `NOOP`; one `payment.approved` audit;
  - **Review Focus 2:** an amount mismatch → the payment stays PENDING and a `payment.amount_mismatch` audit exists; an `external_reference` of another payment → `IGNORED`;
  - expired, room free → `LATE_CONFIRMED`;
  - expired, room taken by another reservation → `ORPHANED`, and the other reservation is untouched;
  - CANCELLED reservation + approval → `ORPHANED`;
  - manual confirm while a PIX_MP is open → FakeMp got `cancelPayment`, and the local payment is EXPIRED;
  - cancel likewise;
  - `rejected` → `REJECTED`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** this file plus the 3A `deposit-confirm` and `refunds` suites. Expected: PASS.
- [ ] **Step 5: Commit** `feat(payments): sincronização do Pix do MP com confirmação automática, pagamento tardio e Pix sem quarto`.

### Task 6: Triggers: webhook route, status poll, worker sweep

**Files:**
- Create:
  - `src/app/api/webhooks/mercadopago/[tenantId]/route.ts`;
  - `src/modules/payments/webhook.ts`;
  - `src/worker/jobs/payments-sweep.ts`.
- Modify:
  - the 3A status route `src/app/(public-booking)/reservar/[tenantSlug]/r/[token]/status/route.ts` (throttled sync);
  - `src/worker/boss.ts` (queue `payments.sweep`, cron `* * * * *`);
  - the ESLint owner restriction (allow the sweep job).
- Test:
  - `tests/integration/mp-webhook.test.ts`;
  - `tests/integration/mp-sweep.test.ts`.

**Interfaces:**
- Consumes: Task 5 `syncMpPayment`; Task 2 `verifyMpSignature`.
- Produces:
  - `handleMpWebhook({ tenantId, headers, url, bodyText }, deps?): Promise<200 | 401>`.
    1. Validate that `tenantId` is a uuid; otherwise 200 with no effect.
    2. Read `data.id` from the query (fall back to the body).
    3. Verify the signature with `MP_WEBHOOK_SECRET`. On failure → 401, with no DB write.
    4. Insert `webhook_event` (ON CONFLICT DO NOTHING), then run `syncMpPayment` inline within a 5 s budget.
    5. Set `processed_at`, or `attempts+1` and `last_error`.
    6. Always return 200 after a valid signature, including for an unknown tenant or payment (no oracle).
    - Body ≤ 64 KB.
    - Only the `payment` topic is processed; others are stored and ignored.
  - In the status route, when the reservation has a PIX_MP PENDING whose `last_synced_at` is null or more than 10 s old → `await syncMpPayment` before answering. Keep the existing rate limit.
  - `sweepPayments(deps?)`: per tenant, with a try/catch per item:
    - unprocessed `webhook_event` with fewer than 10 attempts;
    - PIX_MP PENDING with `now < expires_at + 24h`;
    - REFUND PENDING (calls Task 7's `executeRefund`. Until Task 7 lands, guard with a no-op hook that Task 7 fills in).
    - It returns counts.
- **HTTP entry point:** `POST /api/webhooks/mercadopago/<tenantId>`. It is public. It is refused (401) without a valid signature. Other abuse is bounded:
  - a body over 64 KB → 413;
  - an unknown tenant → 200 with no effect.

- [ ] **Step 1: Write the failing tests:**
  - a valid signature → 200, a `webhook_event` row, and the reservation is CONFIRMED;
  - the same request twice → a single sync effect;
  - a bad signature → 401 with zero rows;
  - ts older than 5 min → 401;
  - **Review Focus 3:** hotel A's URL with hotel B's payment id → 200, both hotels unchanged;
  - an unknown tenant uuid → 200;
  - a non-uuid → 200;
  - the status route on a PENDING Pix that FakeMp approved → it responds with `CONFIRMED` in the same call;
  - a second call within 10 s does not hit FakeMp;
  - sweep: an unprocessed event is processed; a PENDING Pix past `expires_at + 24h` is not queried; one failing tenant doesn't stop the others.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the tests, plus `pnpm worker:build`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(payments): webhook do Mercado Pago, conferência pela tela do hóspede e varredura do worker`.

### Task 7: Refunds through the API, retries, manual registration, refunding an orphan Pix

**Files:**
- Create: `src/modules/payments/refund-mp.ts`.
- Modify:
  - `src/modules/reservations/refunds.ts` (`recordRefund`: PIX_MP → REFUND PENDING rows split across the MP payments; the ceiling counts PENDING plus APPROVED; method availability);
  - `src/modules/reservations/payment-methods.ts` (`refundMethodFor` and the options include PIX_MP only when the MP refundable sum covers the amount);
  - the ficha UI (refund states "Estorno em processamento", "Estornado" and "Falhou"; actions "Tentar de novo" and "Registrar devolução manual"; the orphan alert and "Estornar Pix");
  - the reservations list (a counter "Pix sem quarto (N)" for `refunds.approve`).
- Test: `tests/integration/mp-refunds.test.ts`.

**Interfaces:**
- Consumes: Task 3 `getMpAccess`; Task 2 `MpClient.refund`; Task 6 sweep hook.
- Produces:
  - `mpRefundableByPayment(tx, tenantId, reservationId): Promise<Array<{ paymentId, providerPaymentId, providerAccountId, refundable }>>`, newest first. `refundable` = amount − Σ REFUND (PENDING + APPROVED) whose `refund_of_payment_id` is this payment.
  - In `recordRefund(tx, …, method)` with `method === 'PIX_MP'`: insert REFUND PENDING rows with `refund_of_payment_id` and the per-payment split. Return their ids. Callers run `executeRefunds(tenantId, ids)` after commit.
  - `executeRefund(tenantId, refundPaymentId, deps?)`:
    - Load it (it must be PENDING), then get access.
    - The access `mpUserId` must equal the source `provider_account_id`. Otherwise mark it REJECTED with `last_error` = "Reconecte a conta do MP que recebeu este Pix ou registre a devolução manual" and audit `refund.failed`.
    - Call `refund(idempotencyKey = refund row id)`. Then:
      - `approved` → APPROVED with `provider_refund_id`, audit `refund.sent`;
      - `in_process` → stays PENDING;
      - `rejected`/`cancelled`, or an `MpError` that is not `UNAVAILABLE` → REJECTED, audit `refund.failed`;
      - `UNAVAILABLE` → stays PENDING, for the sweep.
  - `retryRefund(headers, slug, { refundPaymentId })` (`refunds.approve`): the row must be REJECTED. It creates a **new** PENDING row with the same source and amount, then executes it.
  - `registerManualRefund(headers, slug, { refundPaymentId, method })` (`refunds.approve`): the row must be REJECTED. It creates an APPROVED REFUND with the desk method.
  - `refundOrphan(headers, slug, { paymentId, expectedAmount })` (`refunds.approve`):
    - the payment must be APPROVED, orphan, and PIX_MP;
    - it refunds the full refundable amount via `recordRefund` and `executeRefund`;
    - the `expectedAmount` confirmation rule matches 3A's `RefundChangedError`.
- **HTTP entry points:** the new actions `retryRefund`, `registerManualRefund` and `refundOrphan` are `refunds.approve` only. Register them in actions-auth, and add a front-desk refusal test.

- [ ] **Step 1: Write the failing tests:**
  - A manager cancels a reservation paid by MP (deposit 3000, Moderate policy, 10 days ahead, `expectedRefund: 3000`, method PIX_MP) → a REFUND PENDING, then APPROVED after `executeRefund`.
    - FakeMp received an `X-Idempotency-Key` equal to the refund row id, and amount 30.00.
    - The balance is correct.
  - FakeMp refund `in_process` → it stays PENDING; the sweep later sees `approved` → APPROVED.
  - Rejected → REJECTED. `retryRefund` → a new row with a new key, then APPROVED.
  - `registerManualRefund` on a REJECTED refund → APPROVED CASH, and the refund ceiling still holds.
  - **Review Focus 5:** two concurrent `refundOrphan` calls → one succeeds, the other gets `RefundExceedsPaidError` or `RefundChangedError`. FakeMp received a single refund call.
  - A connection with a different `mpUserId` → REJECTED with the reconnect message.
  - The PIX_MP option is not offered when the MP refundable sum is below the amount (for example, a cash payment is the larger one).
  - Front desk calling `refundOrphan` → `ForbiddenError`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** these tests, plus the 3A `refunds`/`refund-actions` suites. Expected: PASS.
- [ ] **Step 5: Commit** `feat(payments): estorno do Pix do MP pela API, nova tentativa, devolução manual e Pix sem quarto`.

### Task 8: Desk payment link

**Files:**
- Modify:
  - `src/modules/reservations/folio.ts` and the ficha `reservas/[code]` (button "Gerar link de pagamento");
  - `reservas/[code]` actions, or the existing `reservas/actions.ts`.
- Create: `src/modules/payments/payment-link.ts`.
- Test:
  - `tests/integration/payment-link.test.ts`;
  - an e2e step in `tests/e2e/reservations.spec.ts`.

**Interfaces:**
- Consumes: 3A's public token format; Task 4's token page (payer form).
- Produces `createPaymentLink(headers, slug, { reservationId }): Promise<{ url: string; whatsappUrl: string | null }>`.
  - It requires `reservations.write` and a PENDING reservation.
  - It sets a `publicToken` if missing, with the 3A generator (32 random bytes, base64url).
  - `url` = `${APP_URL}/reservar/${slug}/r/${token}`.
  - `whatsappUrl` = `https://wa.me/<digits>?text=<encoded pt-BR message with url>` when the guest has a phone.
  - It does **not** create the Pix; the token page asks for the CPF (spec decision 3).
  - Audit `reservation.payment_link_created`.
- **HTTP entry point:** the action is `reservations.write`. Register it in actions-auth if it is a new module, and add a housekeeping refusal test.

- [ ] **Step 1: Write the failing tests:**
  - a desk PENDING reservation → a link whose token resolves on the public view;
  - calling it twice → the same token;
  - a CONFIRMED reservation → `InvalidTransitionError`;
  - housekeeping → Forbidden;
  - e2e: the ficha shows "Gerar link de pagamento", then "Copiar" and "Enviar pelo WhatsApp"; opening the link shows the CPF form (MP hotel) or the manual key (manual hotel).
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(reservations): link de pagamento do balcão para enviar pelo WhatsApp`.

### Task 9: Closing: seeds, README, skill note and full verification

**Files:**
- Modify:
  - `src/modules/demo/seed-pilot.ts`: optional. When `MP_TEST_ACCESS_TOKEN` is set and it is not production, connect hotel-lider with the test account. Idempotent.
  - `README.md`: a "Fase 3B" section covering:
    - how to connect with the test account;
    - `pnpm mp:smoke`;
    - how confirmation reaches you locally (status poll and sweep), and how to use a tunnel for the real webhook;
    - the physical steps from the spec.
  - `.env.example`.
- Test: the seed tests are updated.

- [ ] **Step 1:** Update the seeds and their idempotency test.
- [ ] **Step 2:** Update the README and `.env.example`.
- [ ] **Step 3: Full verification.** All must exit 0. Record the HEAD sha.
  - `pnpm format:check`
  - `pnpm lint`
  - `pnpm typecheck`
  - `pnpm db:drift` (with `SHADOW_DATABASE_URL=postgresql://postgres:postgres@localhost:54320/phzm_shadow`)
  - `pnpm test`
  - full Playwright on a temporary port (3101)
  - `pnpm build`
  - `pnpm worker:build`
- [ ] **Step 4: Commit** `docs: Fase 3B no README, seed com conta de teste do MP`.
