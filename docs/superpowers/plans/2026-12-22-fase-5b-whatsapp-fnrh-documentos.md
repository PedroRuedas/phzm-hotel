# Fase 5B: documentos do hóspede, dados sensíveis, WhatsApp e FNRH, Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A recepção e o hóspede anexam fotos de documento (cifradas, vistas só com permissão e auditadas), cada hóspede da reserva tem ficha com dados sensíveis opcionais, o hóspede que autorizou recebe avisos pelo WhatsApp (e por e-mail) com status de entrega, e a ficha vai sozinha à FNRH no check-in e no check-out; tudo funciona com clientes falsos e fica "não configurado" sem credenciais.

**Architecture:**
- Uma migração (Task 1) com todas as tabelas, colunas, funções `SECURITY DEFINER`, a semente dos domínios oficiais, o mapa dos códigos da 5A e o backfill de `reservation_guest`.
- Três integrações no padrão do Mercado Pago (`interface` + `Http*` + `Fake*` + `get*`/`set*ForTests` + env `*_FAKE`): `src/server/storage/` (disco e S3 via `aws4fetch`), `src/modules/whatsapp/api/`, `src/modules/fnrh/api/`.
- "Enfileirar" = linha de outbox (`message_log`, `fnrh_submission`) gravada na transação do evento; jobs novos do worker varrem a cada minuto. O web nunca usa pg-boss nem `DATABASE_URL_OWNER`.
- Uma regra por assunto: `reservationGuests` (quem é hóspede da reserva), `fnrhReady` (quem pode ir ao governo), `reconcileFnrh` (quais linhas FNRH devem existir), `enqueueGuestMessage` (quais canais podem receber).

**Tech Stack:** Next.js 16 (read `node_modules/next/dist/docs/` before route handlers and actions), Prisma 7 + Postgres RLS, Zod 4, pg-boss 12 (worker only), `aws4fetch` (new dependency; confirm version and API in Context7 before coding), Resend, Vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-22-fase-5b-whatsapp-fnrh-documentos-design.md` (cited below as §x.y). References: `docs/superpowers/refs/fnrh-api-v2.1-manual-2026-03-09.pdf`, `docs/superpowers/refs/fnrh-api-v2-swagger-2026-12-22.json`.

## Global Constraints

- `withTenant` in every read/write of hotel data; Zod at every boundary (actions, routes, webhook, FNRH/Meta responses, outbox rows read by jobs).
- `recordAudit` on every relevant write and every read of a document or sensitive datum; metadata only ids, codes and field names, never values.
- Money in centavos; stay dates as hotel-local dates; times sent to FNRH in ISO 8601 UTC (`YYYY-MM-DDTHH:mm:ss.sssZ`); injectable `now` (no bare `new Date()` in modules).
- Permissions only from `src/server/auth/permissions.ts`, no new role and no new action (§6.4): documents and sensitive `guests.view_documents`; ficha, companions, upload, opt-in, sending messages, resubmitting FNRH `frontdesk.operate`; "Não enviar" FNRH `reservations.write` (🟡 the Recepção HAS `reservations.write` and the spec, §5.3.3, says the recepção marks "Não enviar": both FNRH "Não enviar" actions go into `FRONT_DESK_ALLOWED` and their refusal is tested with the Limpeza); FNRH/Mensagens/Privacidade settings `settings.manage`; LGPD `guests.export_delete`.
- Suspended hotel: documents, ficha and FNRH use `allowWhenSuspended: true`; manual message sending does not; `ALLOWED_WHEN_SUSPENDED` unchanged.
- No phone, CPF, e-mail, name, message content, FNRH payload, object key or credential in logs, Sentry or audit metadata. Logs only `JSON.stringify({ event, tenantId, code })`; `last_error` columns only short codes ≤ 64 chars (`FNRH_400_cpf`, `WA_131026`, `STORAGE_UNAVAILABLE`).
- HTTP to an external provider never inside a transaction: read → call outside → write in a new transaction.
- Every new tenant table: `tenant_id`, composite FKs, RLS ENABLE + FORCE, policy `tenant_isolation`, tenant FK `ON DELETE RESTRICT`; added to `deleteTenantAsOwner` (`tests/setup/factories.ts`) and `resetHotel` (`tests/e2e/support/map-seed.ts`), child before parent.
- Every new `actions.ts` export registered in `tests/integration/actions-auth.test.ts` (§6.3); route handlers get their own refusal tests.
- Migration non-destructive (new tables; new columns nullable or defaulted); `pnpm db:drift` clean (needs database `phzm_shadow`). The migration runs as the owner role, which is **not superuser in production** (Railway): every data `UPDATE`/`INSERT`/`SELECT` on a table with FORCE RLS needs an owner policy or a temporary `NO FORCE` (Task 1). Tests and the Oracle pilot use the superuser `postgres` and do not catch this, hence the non-superuser test in Task 1.
- Worker jobs discover hotels with `ownerDb.query('select id from tenant order by id')` (pattern of `src/worker/jobs/ical-sync.ts`) and do everything else inside `withTenant`. They never `SELECT` `message_log`, `fnrh_submission`, `guest_document` or `guest_sensitive` through `ownerQuery` (those tables have no owner policy and would return 0 rows on Railway without error).
- Copy in pt-BR, short sentences, no jargon; 44 px targets; no horizontal scroll (`expectMobileFriendly` from `tests/e2e/support/mobile.ts`); status never by colour alone; new pages get `loading.tsx`.
- E2E waits for a signal produced by the action itself (toast text, response), never for a state text that may already be on screen (§5.7).
- Running tests on this machine: Vitest always one project and one worker, e.g. `pnpm vitest run --project unit --maxWorkers=1 tests/unit/x.test.ts` and `pnpm vitest run --project integration --maxWorkers=1 tests/integration/x.test.ts`. Never `pnpm build` or Playwright while a dev server is running. Never against dev Postgres 54320; never `prisma migrate reset`.
- Git: explicit pathspecs; messages `tipo(escopo): descrição` in Portuguese, ending with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **Hóspede toca em "Enviar ficha" com uma foto ainda subindo** → o botão fica desabilitado com "Aguarde a foto terminar de enviar" até todos os uploads responderem; nenhum arquivo chega depois do envio. Test in Task 9c.
2. **Storage cheio ou fora do ar no upload** (`put` lança `UNAVAILABLE`, inclusive o piso de 2 GB) → 503 com "Não deu para guardar o arquivo agora. Tente de novo em instantes.", nenhuma linha gravada, nenhum audit. Test in Task 8.
3. **Hóspede pede opt-out (ficha ou PARAR) depois de a mensagem estar `QUEUED`** → `messages.send` relê o opt-out e a supressão antes de enviar e marca `CANCELLED`, sem chamar a Meta. Test in Task 14.
4. **Ficha editada depois do `REGISTER` `SENT`** → nenhuma linha nova (a 5B não atualiza pessoa no governo); o cartão FNRH diz "Enviada. Mudanças depois do envio não vão ao governo." Test in Task 21.
5. **Webhook com vários `statuses[]`, um deles de `wamid` desconhecido ou de outro app** → os conhecidos são aplicados, o desconhecido é ignorado, resposta 200. Test in Task 15.

---

## Frente 0: CI

### Task 0: Corrigir o E2E intermitente do iCal

**Files:**
- Modify: `tests/e2e/ical.spec.ts`

**Interfaces:** none (test only, no production code, §5.7).

- [ ] **Step 1:** Change `syncNow(page)` to `syncNow(page: Page, expectedToast: string)`: after clicking "Sincronizar agora", wait for `page.getByText(expectedToast, { exact: true })` (the sonner toast) instead of "Sincronizado agora há pouco.". Every call passes `'Calendário sincronizado.'` except the second call in the test at line ~189, which passes `'Sincronizado, com 1 conflito: veja o aviso em Hoje.'`.
- [ ] **Step 2:** In that test, before `page.goto(\`/${SLUG}\`)`, add `await expect.poll(async () => (await db.query("select count(*)::int as n from sync_conflict where tenant_id = $1 and status = 'OPEN'", [tenantId])).rows[0].n).toBe(1)`.
- [ ] **Step 3:** With no dev server running: `npx playwright test tests/e2e/ical.spec.ts --repeat-each=5` → 5/5 PASS for every test in the file.
- [ ] **Step 4: Commit** `test(e2e): sincronização do iCal espera o aviso da própria ação`.

---

## Frente 1: documentos, acompanhantes, dados sensíveis e domínios oficiais

### Task 1: Migração única da Fase 5B

**Files:**
- Modify: `prisma/schema.prisma`, `tests/setup/factories.ts` (`deleteTenantAsOwner`), `tests/e2e/support/map-seed.ts` (`resetHotel`)
- Create: `prisma/migrations/20261222120000_fase5b_documentos_mensagens_fnrh/migration.sql`, `tests/integration/fase5b-schema.test.ts`

**Interfaces — Produces (Prisma, exactly the columns of §6.1):**
- Enums: `GuestDocumentKind { FRONT BACK PASSPORT OTHER }`, `DocumentDeleteReason { MANUAL RETENTION ANONYMIZED ORPHAN }`, `SensitiveSource { PRECHECKIN DESK }`, `SensitiveConsentBy { SELF GUARDIAN DESK }`, `FnrhConnectionStatus { CONNECTED NEEDS_RECONNECT }`, `FnrhOperation { REGISTER ADD_GUEST CHECKOUT }`, `FnrhSubmissionStatus { PENDING PROCESSING SENT FAILED BLOCKED CANCELLED }`, `MessageChannel { WHATSAPP EMAIL }`, `MessageStatus { QUEUED SENDING SENT DELIVERED READ FAILED CANCELLED }`, `WhatsappOptInSource { CHECKOUT DESK PRECHECKIN }`, `PrecheckinDocumentsMode { OFF OPTIONAL REQUIRED }`.
- Models `ReservationGuest`, `GuestDocument`, `GuestSensitive`, `FnrhConnection`, `FnrhSubmission`, `MessageLog`, `FnrhDomain` (global), `WhatsappSuppression` (global), with the columns, uniques and indexes of §6.1. 🟡 plan decision: `fnrh_connection` also gets `last_import_at timestamptz?`, `last_import_imported int default 0`, `last_import_unmatched int default 0`, `last_import_ambiguous int default 0` (only counts; the spec asks for these counters on the settings screen but gives them no home).
- New columns on `guest`, `reservation`, `pre_checkin`, `tenant`, `tenant_settings` exactly as §6.1 (`tenant_settings.reminder_days_before` default 2, `document_retention_days` default 90, `precheckin_documents` default `OPTIONAL`, `review_enabled` default false, `reminder_enabled` default true; `pre_checkin.issued_at` default `now()` + `UPDATE pre_checkin SET issued_at = created_at` inside the data block below).
- `PreCheckin` gains `@@unique([tenantId, id])` (target of the composite FK from `guest_document`).
- SQL appended to the generated migration, **in this order**:
  1. Create the six tenant tables (generated part) **without** RLS yet.
  2. Backfill block `-- fase5b:guest-backfill:begin` / `-- fase5b:guest-backfill:end`, **before** RLS is enabled on `reservation_guest` (as the `subscription` backfill of the Fase 6): `INSERT INTO reservation_guest (id, tenant_id, reservation_id, guest_id, is_primary, position, created_at) SELECT gen_random_uuid(), r.tenant_id, r.id, r.guest_id, true, 0, r.created_at FROM reservation r WHERE NOT EXISTS (SELECT 1 FROM reservation_guest rg WHERE rg.tenant_id = r.tenant_id AND rg.reservation_id = r.id)`. The `WHERE NOT EXISTS` makes the block re-runnable (the test runs it again). `reservation` has FORCE RLS, so the block is preceded by `ALTER TABLE reservation NO FORCE ROW LEVEL SECURITY` and followed by `ALTER TABLE reservation FORCE ROW LEVEL SECURITY` (the owner role bypasses RLS on its own table only without FORCE).
  3. Data block `-- fase5b:domain-map:begin` / `-- fase5b:domain-map:end`, wrapped by `ALTER TABLE guest|reservation|pre_checkin NO FORCE ROW LEVEL SECURITY` before and `... FORCE ROW LEVEL SECURITY` after (🟡 plan decision: temporary `NO FORCE` instead of temporary policies; both are in the same migration transaction, so the app never sees the table without FORCE). Contents:
     - Code mapping of §5.4.3: `guest.gender` FEMININO→MULHER, MASCULINO→HOMEM, NAO_INFORMADO→NAOINFORMADO, NAO_BINARIO→OUTRO; `reservation.travel_reason` LAZER→LAZER_FERIAS, EVENTO→CONGRESSO_FEIRA, ESTUDOS→ESTUDOS_CURSOS. Before writing it, diff the codes in `src/modules/guests/fnrh-domains.ts` against the manual; anything without an equivalent stays untouched.
     - `UPDATE guest SET nationality_country = 'BR' WHERE nationality_type = 'BRASILEIRO' AND nationality_country IS NULL` (in the 5A, brasileiro did not require the country; from Task 5 on, brasileiro is derived from `nationalityCountry === 'BR'`).
     - `UPDATE pre_checkin SET issued_at = created_at`.
  4. RLS ENABLE + FORCE + `tenant_isolation` on the six tenant tables.
  5. FKs written by hand: `ALTER TABLE guest_document ADD CONSTRAINT guest_document_pre_checkin_fkey FOREIGN KEY (tenant_id, pre_checkin_id) REFERENCES pre_checkin(tenant_id, id) ON DELETE SET NULL (pre_checkin_id)` (column list in `SET NULL` needs Postgres 15+; a plain `SET NULL` on a composite FK would null `tenant_id`, NOT NULL, and break the anonymization with `23502`). If Prisma cannot express it, keep the relation out of the Prisma schema (plain `preCheckinId String?` + comment explaining the drift exception, as in the reservations migration) and confirm `pnpm db:drift` is clean. Partial unique `reservation_guest (tenant_id, reservation_id) WHERE is_primary`.
  6. `REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON fnrh_domain FROM phzm_app`; `REVOKE ALL ON whatsapp_suppression FROM phzm_app`.
  7. Owner policies needed by the `SECURITY DEFINER` functions (the owner is not superuser on Railway): `CREATE POLICY owner_message_lookup ON message_log FOR SELECT TO CURRENT_USER USING (true)` and `CREATE POLICY owner_message_suppress ON message_log FOR UPDATE TO CURRENT_USER USING (true) WITH CHECK (true)`. No other owner policy on the new tables (jobs follow the Global Constraint "Worker jobs discover hotels").
  8. Functions `message_log_lookup(text) RETURNS TABLE (tenant_id uuid, id uuid)`, `whatsapp_inbound_lookup(text) RETURNS TABLE (tenant_id uuid, guest_id uuid)` (latest `message_log` row with that `to_lookup`), `whatsapp_suppress(text) RETURNS void` (insert `ON CONFLICT DO NOTHING` + `UPDATE message_log SET status='CANCELLED' WHERE to_lookup = p AND channel='WHATSAPP' AND status='QUEUED'`), `whatsapp_unsuppress(text) RETURNS void`, `whatsapp_is_suppressed(text) RETURNS boolean`; each `SECURITY DEFINER`, `SET search_path = public, pg_temp`, `REVOKE ALL FROM PUBLIC`, `GRANT EXECUTE TO phzm_app`.
  9. Seed `fnrh_domain` with the table of §5.4.1 (label = code; `active = true`; `fetched_at = now()`) (global table without RLS).

- [ ] **Step 1: Failing test** `tests/integration/fase5b-schema.test.ts` (model: `fase5a-schema.test.ts`, `TABLES = ['reservation_guest','guest_document','guest_sensitive','fnrh_connection','fnrh_submission','message_log']`):
  - each table `relrowsecurity` and `relforcerowsecurity` true with policy `tenant_isolation`;
  - tenant B sees 0 rows of A; insert with A's id as B → `42501`; composite FK with B's reservation → `23503`; duplicate `(tenant_id, idempotency_key)` in `message_log` and `fnrh_submission` → `23505`; second `is_primary` for the same reservation → `23505`; app without context → 0 rows;
  - app role `insert into fnrh_domain` → `42501`; `select from whatsapp_suppression` → `42501`;
  - `fnrh_domain` has 4 rows for `pessoas/generos` and 8 for `fnrh/meios_transporte`;
  - `message_log_lookup('wamid.X')` returns the row of A only; `whatsapp_suppress(h)` with QUEUED WhatsApp rows in hotels A and B → both `CANCELLED`, an EMAIL row untouched, `whatsapp_is_suppressed(h)` true; `whatsapp_unsuppress(h)` → false;
  - code mapping: the migration wraps the mapping `UPDATE`s between the comment lines `-- fase5b:domain-map:begin` and `-- fase5b:domain-map:end`; the test reads `migration.sql`, extracts that block, inserts (as owner, in a test tenant) a guest with gender `FEMININO` and one with `NAO_BINARIO`, a reservation with travel reason `LAZER` and one with `OUTRO`, runs the block, and asserts `MULHER`, `OUTRO`, `LAZER_FERIAS` and `OUTRO` (untouched);
  - backfill: a reservation inserted by raw SQL *after* the migration has no `reservation_guest` (proves the seeds rely on `reservationGuests`, Task 6), and the backfill `INSERT` block (markers `-- fase5b:guest-backfill:begin/end`), run again over the whole test DB, creates exactly one `is_primary` row for that reservation and does not fail on the reservations that already have one (`WHERE NOT EXISTS`);
  - nationality: a guest with `nationality_type 'BRASILEIRO'` and `nationality_country` null gets `'BR'` from the data block; a foreigner with `'AR'` stays `'AR'`;
  - loose document: insert a `pre_checkin` and a `guest_document` with `pre_checkin_id` set and `guest_id` null, delete the `pre_checkin` → the document has `pre_checkin_id` null and `tenant_id` intact (no `23502`);
  - non-superuser owner: the test creates a role `phzm_mig_<random>` `LOGIN NOSUPERUSER` and a disposable database `phzm_mig_<random>` owned by it (from the superuser test URL); as that role it applies every migration before the 5B one (`prisma migrate deploy` on a temporary copy of `prisma/migrations` without the 5B folder), inserts one hotel with a 5A guest `FEMININO`, brasileiro sem país, one reservation and one pre-check-in, then applies the 5B `migration.sql` → the reservation has its `reservation_guest`, gender is `MULHER`, country `BR`, `issued_at = created_at`; drop the database at the end. 🟡 If creating databases is not allowed in CI, mark this test `skipIf(!process.env.CAN_CREATE_DB)` and run it once by hand before the PR (record it in the sandbox checklist).
  Run `pnpm vitest run --project integration --maxWorkers=1 tests/integration/fase5b-schema.test.ts` → FAIL (tables missing).
- [ ] **Step 2:** Edit the schema. Generate the SQL **without touching the dev database (54320/`phzm`)**: `SHADOW_DATABASE_URL=postgresql://postgres:postgres@localhost:54320/phzm_shadow pnpm prisma migrate diff --from-migrations prisma/migrations --to-schema prisma/schema.prisma --script > prisma/migrations/20261222120000_fase5b_documentos_mensagens_fnrh/migration.sql` (create the folder first; never `migrate dev`, which applies to `DATABASE_URL` and may offer a reset). Reorder and append the manual SQL in the order listed above (with the marker blocks). The migration is applied to the test database by the integration global setup (`migrate deploy` in `tests/setup/global-setup.ts`).
- [ ] **Step 3:** Add the six tables to `deleteTenantAsOwner` and `resetHotel` before `guest`/`reservation` (`message_log`, `fnrh_submission`, `guest_document`, `guest_sensitive`, `reservation_guest`, then `fnrh_connection`).
- [ ] **Step 4:** Same Vitest command → PASS; `pnpm vitest run --project integration --maxWorkers=1 tests/integration/rls-structure.test.ts` → PASS; `pnpm db:drift` → clean; `pnpm typecheck` → clean.
- [ ] **Step 5: Commit** `feat(db): tabelas e colunas da Fase 5B (documentos, acompanhantes, mensagens, FNRH)`.

### Task 2: Base comum (envs, fakes, corpo em bytes, mesma origem, helper mobile)

**Files:**
- Modify: `src/env.ts`, `src/modules/payments/mp/get-client.ts`, `src/app/api/webhooks/mercadopago/[tenantId]/route.ts`, `src/app/api/webhooks/mercadopago/plataforma/route.ts`, `playwright.config.ts`, `tests/e2e/support/db-urls.ts`, `tests/e2e/global-setup.ts`, `package.json` (add `aws4fetch`)
- Create: `src/server/http/read-limited.ts`, `src/server/http/same-origin.ts`, `tests/e2e/support/mobile.ts`
- Test: `tests/unit/env.test.ts`, `tests/unit/read-limited.test.ts`, `tests/unit/same-origin.test.ts`

**Interfaces — Produces:**
- `appUrlIsLocal(): boolean` and `fakeAllowed(flag: 'MP_FAKE' | 'STORAGE_FAKE' | 'WHATSAPP_FAKE' | 'FNRH_FAKE'): boolean` in `src/env.ts` (read `process.env` on each call; true only when the flag is `'1'` and `NODE_ENV !== 'production'` or `appUrlIsLocal()`). `getProcessFakeMp` and `icalInsecureAllowed` use them.
- `envObject` gains, all optional: `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_GRAPH_VERSION` (regex `^v\d+\.\d+$`, default `'v25.0'`), `WHATSAPP_FAKE`, `FNRH_BASE_URL` (https URL), `FNRH_FAKE`, `STORAGE_DRIVER` (`'disk' | 's3'`), `STORAGE_DIR` (default `'/data/uploads'`), `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_REGION` (default `'auto'`), `STORAGE_FAKE`. `superRefine`: the four `WHATSAPP_*` credentials all or none, except `WHATSAPP_APP_SECRET` alone when `WHATSAPP_FAKE=1`; `STORAGE_DRIVER=s3` requires the four `S3_*`; any of WhatsApp, FNRH or storage on → `PAYMENTS_ENCRYPTION_KEY` required with 32 bytes.
- `readLimited(request: Request, maxBytes: number): Promise<Uint8Array | null>` (`null` = over the limit). Both MP routes switch to it and decode with `new TextDecoder().decode(bytes)`; their behaviour (413 over 64 KB) is unchanged.
- `class CrossOriginError extends Error`; `assertSameOrigin(request: Request): void` — passes when `Origin` equals `new URL(APP_URL).origin`, or when `Origin` is absent and `Sec-Fetch-Site` is `same-origin`; `Sec-Fetch-Site: cross-site` always throws.
- `expectMobileFriendly(page: Page, opts?: { controls?: string }): Promise<void>` — the same checks as the copies in the existing specs (no horizontal overflow; every visible `main input:not([type=hidden]), main select, main button` ≥ 44 px tall; viewport set by the caller to 390×844).
- `playwright.config.ts` `webServer.env` adds `WHATSAPP_FAKE: '1'`, `WHATSAPP_APP_SECRET: E2E_WA_SECRET`, `FNRH_FAKE: '1'`, `STORAGE_DRIVER: 'disk'`, `STORAGE_DIR: E2E_STORAGE_DIR` (both constants exported from `tests/e2e/support/db-urls.ts`; the dir is `path.join(os.tmpdir(), 'phzm-e2e-uploads')`, created in global setup). With the same comment as the MP ones (the `.env` must not leak into the E2E), it also sets to `''`: `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_VERIFY_TOKEN`, `FNRH_BASE_URL`, `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` (and the `superRefine`/`parseEnv` treats `''` as absent).

- [ ] **Step 1: Failing tests:** `parseEnv` with only `WHATSAPP_PHONE_NUMBER_ID` → error naming the missing three; with all `WHATSAPP_*`, `FNRH_BASE_URL` and `S3_*` set to `''` → ok (absent); with `WHATSAPP_FAKE=1` + `WHATSAPP_APP_SECRET` alone → ok; `STORAGE_DRIVER=s3` without `S3_BUCKET` → error; `STORAGE_DRIVER=disk` without `PAYMENTS_ENCRYPTION_KEY` → error; defaults `WHATSAPP_GRAPH_VERSION === 'v25.0'`, `STORAGE_DIR === '/data/uploads'`, `S3_REGION === 'auto'`; `fakeAllowed('STORAGE_FAKE')` false in production with `APP_URL=https://x.com.br`, true with `http://localhost:3100`. `readLimited` returns the exact bytes of a 3-byte binary body `[0xff,0xd8,0xff]` and `null` for `maxBytes + 1`. `assertSameOrigin`: same Origin ok; `Origin: https://evil.example` throws; no Origin + `Sec-Fetch-Site: same-origin` ok; `Sec-Fetch-Site: cross-site` throws even with a matching Origin.
- [ ] **Step 2:** Run each with the unit command → FAIL.
- [ ] **Step 3:** Implement; `pnpm add aws4fetch` (pin the exact version, as the repo does).
- [ ] **Step 4:** Unit tests PASS; `pnpm vitest run --project integration --maxWorkers=1 tests/integration/mp-webhook.test.ts tests/integration/platform-webhook.test.ts` → PASS; `pnpm typecheck && pnpm lint` → clean.
- [ ] **Step 5: Commit** `feat(base): envs da 5B, trava única dos fakes, corpo em bytes e conferência de origem`.

### Task 3: Cifra com AAD, hash de busca e limpeza de exceções no Sentry

**Files:**
- Modify: `src/server/security/secrets.ts`, `src/server/observability/scrub.ts`
- Test: `tests/unit/secrets.test.ts`, `tests/unit/sentry-scrub.test.ts`

**Interfaces — Produces (§5.1.4, §7.4):**
- `type KeyPurpose = 'documents' | 'sensitive' | 'credentials' | 'messages' | 'lookup'`; `deriveKey(purpose: KeyPurpose): Buffer` — HKDF-SHA256 over `PAYMENTS_ENCRYPTION_KEY`, `info = \`phzm/${purpose}/v1\``, 32 bytes.
- `sealBound(plain: string, purpose: KeyPurpose, aad: string): string` → `'v1.' + base64(iv12|tag16|cipher)`; `openBound(sealed: string, purpose: KeyPurpose, aad: string): string` (throws `SecretError` on wrong AAD, wrong purpose or missing prefix).
- `sealBytes(bytes: Uint8Array, aad: string): Uint8Array` → `0x01|iv|tag|cipher` with purpose `documents`; `openBytes(bytes: Uint8Array, aad: string): Uint8Array`.
- `lookupHash(value: string): string` — hex HMAC-SHA256 with `deriveKey('lookup')`.
- `sealSecret`/`openSecret` unchanged.
- `scrubEvent`: every `exception.values[].value` whose `type` starts with `PrismaClient`, or whose length > 300, becomes `'[removido]'`.

- [ ] **Step 1: Failing tests:** `openBound(sealBound('x','sensitive','t:g1'),'sensitive','t:g2')` throws `SecretError`; with purpose `messages` throws; round trip returns `'x'`; output starts with `v1.`; `openBytes(sealBytes(b,'t:d'),'t:d')` equals `b` for a 1 MB random buffer and first byte is `0x01`; `lookupHash('12345678909')` equal across two calls and different from `lookupHash('12345678900')`; scrub of an event with `type: 'PrismaClientValidationError', value: 'Invalid ... phone: "+5511999990000"'` → value `'[removido]'`; a 301-char value of type `Error` → `'[removido]'`; a short `Error` value unchanged.
- [ ] **Step 2:** FAIL. **Step 3:** Implement with `node:crypto` (`hkdfSync`, `createCipheriv('aes-256-gcm')` + `setAAD`). **Step 4:** PASS.
- [ ] **Step 5: Commit** `feat(seguranca): selo com AAD por finalidade, hash de busca e mensagens do Prisma fora do Sentry`.

### Task 4: Storage de objetos (disco, S3, memória) e tipo pelos bytes

**Files:**
- Create: `src/server/storage/{storage.ts,object-key.ts,disk-storage.ts,s3-storage.ts,memory-storage.ts,get-storage.ts}`, `src/modules/documents/file-type.ts`
- Test: `tests/unit/storage-disk.test.ts`, `tests/unit/storage-s3.test.ts`, `tests/unit/file-type.test.ts`

**Interfaces — Produces (§5.1.1):**
- `interface ObjectStorage { put(key: string, bytes: Uint8Array): Promise<void>; get(key: string): Promise<Uint8Array | null>; delete(key: string): Promise<void>; check(): Promise<void> }`; `class StorageError extends Error { code: 'NOT_CONFIGURED' | 'UNAVAILABLE' | 'NOT_FOUND' }` (message = code).
- `assertObjectKey(key: string): void` — two parts split by `/`, each matching `^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`; `objectKey(tenantId, documentId): string`.
- `class DiskStorage implements ObjectStorage` (`constructor(root: string, deps?: { statfs?, minFreeBytes? = 2 * 1024 ** 3 })`): atomic write (tmp + `rename`), mode `0o600`, per-tenant dir, resolved path must start with `root + path.sep`, refuses symlinks (`lstat`), `put` → `StorageError('UNAVAILABLE')` when free space < `minFreeBytes`; `listKeys(): AsyncIterable<{ key: string; mtime: Date }>`.
- `class S3Storage implements ObjectStorage` (`constructor(cfg: { endpoint; bucket; accessKeyId; secretAccessKey; region })`) with `AwsClient` from `aws4fetch` (`service: 's3'`), path-style `${endpoint}/${bucket}/${key}`, `AbortSignal.timeout(15_000)`, `get` 404 → `null`, `delete` 404 → ok, other non-2xx and network → `UNAVAILABLE`.
- `class MemoryStorage implements ObjectStorage { objects: Map<string, Uint8Array> }`.
- `getStorage(): ObjectStorage | null`, `storageConfigured(): boolean`, `setStorageForTests(s: ObjectStorage | null): void`, `getProcessMemoryStorage(): MemoryStorage | null` — order: test override → `fakeAllowed('STORAGE_FAKE')` → `STORAGE_DRIVER=disk` → `s3` → `null`.
- `type AcceptedMime = 'image/jpeg' | 'image/png' | 'image/webp' | 'application/pdf'`; `ACCEPTED_MIMES`; `detectFileType(bytes: Uint8Array): AcceptedMime | null` (JPEG `FF D8 FF`, PNG `89 50 4E 47`, WebP `RIFF????WEBP`, PDF `%PDF-`).

- [ ] **Step 1: Failing tests:** `assertObjectKey` throws for `'../x'`, `'a/b'`, a UUID with uppercase, a UUID missing one hyphen group, three parts; `DiskStorage` in a `mkdtemp` dir: put/get round trip, file mode `0o600` (skip the mode assertion on win32), `get` of missing key → `null`, `put` with a fake `statfs` reporting 1 GB free → `StorageError` code `UNAVAILABLE`, a symlink planted at the key path → `get` throws, `listKeys` yields the written key; `S3Storage` with `vi.stubGlobal('fetch')`: PUT URL `https://acc.r2.cloudflarestorage.com/bucket/<t>/<d>`, request carries `authorization` starting `AWS4-HMAC-SHA256`, GET 404 → `null`, DELETE 404 resolves, 500 → `UNAVAILABLE` and the error message contains neither the key nor the secret; `detectFileType` for each magic number, a HEIC header → `null`, a 3-byte buffer → `null`.
- [ ] **Step 2:** FAIL. **Step 3:** Implement (read `aws4fetch` docs in Context7 first). **Step 4:** PASS.
- [ ] **Step 5: Commit** `feat(storage): armazenamento de objetos em disco, S3/R2 e memória`.

### Task 5: Domínios oficiais da FNRH na ficha

**Files:**
- Modify: `src/modules/guests/fnrh-domains.ts`, `src/modules/guests/ficha-rules.ts`, `src/components/ficha/ficha-fields.tsx`, `src/app/(app)/[tenantSlug]/reservas/[code]/_lib/ficha-action.ts`, `guest-ficha-form.tsx`, `src/app/pre-checkin/[token]/{page.tsx,precheckin-form.tsx,actions.ts}`, `src/modules/guests/ficha.ts`, `src/modules/guests/precheckin.ts`
- Create: `src/modules/guests/guardian-document.ts`
- Test: `tests/unit/ficha.test.ts`, `tests/integration/ficha.test.ts`

**Interfaces — Produces (§5.4):**
- `FNRH_DOMAIN_NAMES = ['pessoas/generos','fnrh/motivos_viagem','fnrh/meios_transporte','pessoas/tipos_documento','pessoas/racas','pessoas/opcao_deficiencia','pessoas/tipos_deficiencia','hospedes/situacoes','reservas/situacoes'] as const`; `type FnrhDomainName`; `DomainOption` gains `active: boolean`; `type FnrhDomains = Record<FnrhDomainName, DomainOption[]>`.
- `loadFnrhDomains(tx: TenantTx): Promise<FnrhDomains>` (server only; label from the local pt-BR map `LOCAL_LABELS`, government label as fallback). The static lists `GENDERS`, `DOCUMENT_TYPES`, `TRAVEL_REASONS`, `TRANSPORT_MODES`, `NATIONALITY_TYPES` are removed; `UFS`, `COUNTRY_CODES`, `countryOptions`, `codesOf`, `labelOf` stay. `DOCUMENT_TYPES_LOCAL` keeps RG/CNH/RNM/DNI/CERTIDAO_NASCIMENTO as local-only options (§5.4.2).
- `fichaSchemaFor(domains: FnrhDomains)` and `completeFichaSchemaFor(domains, checkInDate: LocalDate)` replace `fichaSchema`/`completeFichaSchema`; inactive codes fail as missing with message `'A opção anterior não existe mais na ficha do governo. Escolha de novo.'`. `nationalityType` leaves the form; brasileiro is derived from `nationalityCountry === 'BR'`.
- `fichaStatus(guest, reservation, checkInDate, domains)` — inactive code counts as missing; minor needs `guardianGuestId` or `guardianDocument`.
- `fnrhReady(guest: FichaGuest & { guardianGuestId?: string | null }, reservation: FichaReservation, domains: FnrhDomains, checkInDate: LocalDate): { ready: boolean; reasons: string[] }` — ready = `fichaStatus` complete and document type `CPF` or `PASSAPORTE` (CPF present counts); minor without both passes with guardian document or `guardianGuestId`. Reason text for local document types: `'Para o governo, informe CPF ou passaporte.'`.
- `guardianDocumentFor(i: { guardianGuest: { cpf: string | null; documentType: string | null; documentNumber: string | null } | null; guardianDocument: string | null }): { documentNumber: string; documentType: 'CPF' | 'PASSAPORTE' } | null` in `src/modules/guests/guardian-document.ts` (pure; rule in Task 20). `fnrhReady` for a minor requires it to be non-null (the guardian guest is passed in by the caller when `guardianGuestId` is set).
- Forms receive `domains` by props from the server page; the client builds the same schema with `fichaSchemaFor(props.domains)`.

- [ ] **Step 1: Failing tests (unit, with a fixture `FnrhDomains` built from the §5.4.1 table):** gender `FEMININO` → missing with the "Escolha de novo" message; `MULHER` ok; travel reason marked `active:false` → missing; foreigner with `PASSAPORTE` → `fnrhReady.ready` true; foreigner with `DNI` → `fichaStatus.complete` true but `fnrhReady.ready` false with reason "Para o governo, informe CPF ou passaporte."; minor (17 on check-in) with neither CPF nor passport but `guardianDocument` → ready; `guardianDocumentFor`: guardian guest with CPF → `CPF`; guardian guest with only passport → `PASSAPORTE`; `guardianDocument '529.982.247-25'` → `{ '52998224725', 'CPF' }`; `guardianDocument 'ab 123'` → `{ 'AB123', 'PASSAPORTE' }`; nothing → null; minor with nothing → not ready; brasileiro (`nationalityCountry: 'BR'`) without CPF → missing "CPF"; a complete 5A brasileiro guest after the migration's data block (`nationalityCountry: 'BR'`, filled from `nationality_type 'BRASILEIRO'`, gender already mapped) → still complete and `fnrhReady` uses `PaisNacionalidade_id 'BR'`; a guest with `nationalityCountry` null → missing "Nacionalidade" (never treated as estrangeiro). Integration: `loadFnrhDomains` returns the seeded codes with pt-BR labels (`HOMEM` → `'Homem'`); `saveFicha` with `gender: 'NAO_BINARIO'` refused by Zod.
- [ ] **Step 2:** FAIL. **Step 3:** Implement and switch every caller (balcão, pré-check-in, `readFicha`). **Step 4:** PASS; `pnpm typecheck` clean.
- [ ] **Step 5: Commit** `feat(ficha): domínios oficiais da FNRH com validação de código inativo`.

### Task 6: Acompanhantes (`ReservationGuest`) e ficha por hóspede

**Files:**
- Create: `src/modules/guests/reservation-guests.ts`, `src/modules/guests/companions.ts`, `reservas/[code]/guests-section.tsx`
- Modify: `src/modules/reservations/desk.ts` (`createReservationCore` writes the primary row), `src/modules/guests/ficha.ts`, `src/modules/guests/lgpd.ts` (extract `clearGuestPersonalData`), `reservas/[code]/{page.tsx,actions.ts,guest-ficha-form.tsx}`, `tests/integration/actions-auth.test.ts`
- Test: `tests/integration/companions.test.ts`, `tests/integration/ficha.test.ts`

**Interfaces — Produces (§5.2.1):**
- `interface ReservationGuestRow { guestId: string; isPrimary: boolean; guardianGuestId: string | null; position: number; fnrhHospedeId: string | null; fnrhExcludedAt: Date | null; fnrhExcludedReason: string | null; fnrhCheckedOutAt: Date | null; linkId: string | null }`.
- `reservationGuests(tx: TenantTx, tenantId: string, reservationId: string): Promise<ReservationGuestRow[]>` — union of `reservation_guest` and `Reservation.guestId` (primary with `linkId: null` when the row is missing), ordered by `position`. The only reader of `reservation_guest` in the codebase.
- `guestCapacity(tx, tenantId, reservationId): Promise<number>` — sum of `adults + children` over the stays (counts the primary).
- `writeFicha(tx, tenantId, reservationId, guestId, parse, opts: { keepBlank?: string[]; onlyEmpty?: boolean })` — guest must belong to the reservation (via `reservationGuests`); `onlyEmpty: true` writes only fields that are null today (used by the pre-check-in companion match in Task 9b and the gov.br import in Task 24); also writes `cpfLookup = lookupHash(cpf digits)` and `passportLookup = lookupHash(number upper without spaces)` when CPF / PASSAPORTE number changes (null when cleared).
- `getFicha(headers, slug, code)` → `FichaView { reservationId; checkIn; capacity; guests: GuestFichaView[]; precheckin }`, `GuestFichaView { guestId; isPrimary; guardianGuestId; anonymized; values; documents; status }`; `domains` included for the form.
- `saveFicha(headers, slug, { reservationId, guestId, data })`.
- `clearGuestPersonalData(tx, tenantId, guestId, now): Promise<void>` — the field clearing of `anonymizeGuests` (CLEARED_GUEST_FIELDS + lookups + opt-in columns + name `Hóspede anonimizado` + `anonymizedAt`), extracted; `anonymizeGuests` calls it.
- `addCompanion(headers, slug, { reservationId, data, guardianGuestId? }): Promise<{ guestId }>` — `frontdesk.operate`, `allowWhenSuspended`, `lockReservation`; refuses beyond `guestCapacity` with `CompanionLimitError` message `'A reserva já tem todos os hóspedes cadastrados.'`; audit `guest.companion_added` `{ guestId }`.
- `removeCompanion(headers, slug, { reservationId, guestId }): Promise<void>` — refuses the primary and a guest with `fnrhHospedeId` or any `fnrh_submission` `SENT` (`InvalidTransitionError` `'Este hóspede já foi enviado ao governo.'`); deletes the link, the `guest_sensitive` row, marks the guest's documents `deletedAt`/`MANUAL`, and calls `clearGuestPersonalData` (🟡 plan decision: the removed companion belongs to no other reservation, so their data is not kept); audit `guest.companion_removed` `{ guestId }`.
- Actions `addCompanionAction`, `removeCompanionAction`; `saveFichaAction` gains `guestId`. Both new actions go into `FRONT_DESK_ALLOWED`.

- [ ] **Step 1: Failing tests:** a reservation inserted by raw SQL without `reservation_guest` → `reservationGuests` returns one primary with `linkId: null`; `createDeskReservation` writes exactly one primary row; stays 2 adults + 1 child → capacity 3; adding 2 companions ok, 3rd → `CompanionLimitError`; removing the primary → refused; companion with `fnrhHospedeId` set by SQL → refused; removal clears the companion's `name` to "Hóspede anonimizado" and marks a document row `MANUAL`; `saveFicha` with a `guestId` of another reservation → `NotFoundError`; saving a CPF writes `cpf_lookup` equal to `lookupHash('12345678909')`; housekeeping `addCompanionAction` → refused (actions-auth).
- [ ] **Step 2:** FAIL. **Step 3:** Implement; the ficha aside becomes "Hóspedes" with one collapsible ficha per guest, "Adicionar acompanhante" and "Remover" (only before any FNRH send). **Step 4:** PASS (companions, ficha, lgpd, precheckin, actions-auth).
- [ ] **Step 5: Commit** `feat(hospedes): acompanhantes na reserva com ficha por hóspede`.

### Task 7: Dados sensíveis (`GuestSensitive`)

**Files:**
- Create: `src/modules/guests/sensitive.ts`, `reservas/[code]/sensitive-section.tsx`
- Modify: `reservas/[code]/{actions.ts,guests-section.tsx}`, `tests/integration/actions-auth.test.ts`
- Test: `tests/unit/sensitive.test.ts`, `tests/integration/sensitive.test.ts`

**Interfaces — Produces (§5.2.2):**
- `SENSITIVE_CONSENT_VERSION = '2026-12-22'`; consent copy `'Quero informar raça e deficiência para a ficha do governo. É opcional. Só a recepção vê, e cada acesso fica registrado.'`.
- `sensitiveSchemaFor(domains)` → `{ race?: code of pessoas/racas; disability?: code of pessoas/opcao_deficiencia; disabilityType?: code of pessoas/tipos_deficiencia }`, `disabilityType` required when `disability === 'SIM'` and forbidden otherwise.
- `writeSensitive(tx, tenantId, guestId, data, meta: { source: 'PRECHECKIN' | 'DESK'; consentedBy: 'SELF' | 'GUARDIAN' | 'DESK'; guardianGuestId?: string; now: Date }): Promise<{ fields: string[] }>` — seals each field with `sealBound(code, 'sensitive', \`${tenantId}:${guestId}\`)`.
- `readSensitive(tx, tenantId, guestId): Promise<{ race: string | null; disability: string | null; disabilityType: string | null; consentVersion: string; consentAt: Date; consentedBy } | null>`.
- `revealSensitive(headers, slug, { reservationId, guestId })` — `guests.view_documents`, audit `guest.sensitive_viewed` `{ guestId }` before decrypting.
- `saveSensitive(headers, slug, { reservationId, guestId, data, guestAsked: true })` — `guests.view_documents` via `requireMembership` plus `can(role, 'frontdesk.operate')`, both `allowWhenSuspended`; audit `guest.sensitive_updated` `{ guestId, fields }`.
- `deleteSensitive(headers, slug, { reservationId, guestId })` — audit `guest.sensitive_deleted` `{ guestId }`.
- Actions `revealSensitiveAction`, `saveSensitiveAction`, `deleteSensitiveAction` (in `FRONT_DESK_ALLOWED`). The section only renders for `guests.view_documents`, shows "Informado"/"Não informado" and loads values only on "Mostrar". (The FNRH hook comes in Task 21.)

- [ ] **Step 1: Failing tests:** schema refuses `disability: 'SIM'` without type and `NAO` with type; save then reveal returns the codes and writes `guest.sensitive_viewed` with metadata exactly `{ guestId }`; DB column `race_enc` starts with `v1.` and does not contain `PARDA`; moving the sealed value to another guest row by SQL → `revealSensitive` throws `SecretError`; housekeeping → refused for all three actions; `saveSensitive` without `guestAsked` → Zod error; audit metadata of `guest.sensitive_updated` contains no code value.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS.
- [ ] **Step 5: Commit** `feat(hospedes): raça e deficiência opcionais, cifradas e com leitura auditada`.

### Task 8: Documentos no painel (upload, ver, apagar)

**Files:**
- Create: `src/modules/documents/documents.ts`, `src/app/(app)/[tenantSlug]/reservas/[code]/documentos/route.ts`, `.../documentos/[id]/route.ts`, `reservas/[code]/guest-documents.tsx`, `src/components/documents/prepare-upload.ts`
- Modify: `reservas/[code]/{actions.ts,guests-section.tsx}`, `tests/integration/actions-auth.test.ts`
- Test: `tests/integration/documents-desk.test.ts`

**Interfaces — Produces (§5.1.2–§5.1.5):**
- `DOCUMENTS_CONSENT_VERSION = '2026-12-22'`; `MAX_DOCUMENT_BYTES = 10 * 1024 * 1024`; `MAX_ACTIVE_PER_GUEST = 6`.
- `class DocumentError extends Error { code: 'TYPE' | 'TOO_LARGE' | 'LIMIT' | 'CONSENT' | 'NOT_FOUND' | 'ANONYMIZED' | 'STORAGE' | 'NOT_CONFIGURED' }` with HTTP mapping and copy: `TOO_LARGE` 413 `'Arquivo grande demais. O limite é 10 MB.'`; `TYPE` 415 `'Envie uma foto (JPG, PNG ou WebP) ou um PDF.'` 🟡; `LIMIT` 409 `'Este hóspede já tem 6 documentos. Apague um para enviar outro.'`; `CONSENT` 400 `'Confirme que o hóspede autorizou guardar a foto do documento.'`; `STORAGE` 503 `'Não deu para guardar o arquivo agora. Tente de novo em instantes.'`; `NOT_CONFIGURED` 503 `'Documentos não disponíveis neste servidor.'`; `NOT_FOUND` 404.
- `uploadDeskDocument(input: { headers; tenantSlug; code; guestId; kind: GuestDocumentKind; consent: true; contentType: string; bytes: Uint8Array }, deps?: { storage?: ObjectStorage | null; now?: () => Date }): Promise<{ documentId: string }>` — `frontdesk.operate`, `allowWhenSuspended`; the four-step sequence of §5.1.3 (type check outside tx → short tx checks → seal with `sealBytes(bytes, \`${tenantId}:${documentId}\`)` + `put` outside tx → `lockReservation` tx re-checks and inserts with `sha256` of the plain bytes, `uploadedByUserId`, `consentVersion`); audit `guest.document_uploaded` `{ documentId, guestId, kind, mime, sizeBytes }`.
- `readDeskDocument(input: { headers; tenantSlug; code; documentId }, deps?): Promise<{ mime: AcceptedMime; bytes: Uint8Array }>` — `guests.view_documents`, `allowWhenSuspended`; audit `guest.document_viewed` `{ documentId, guestId, kind }` committed **before** `storage.get`.
- `deleteDocument(headers, slug, { reservationId, documentId }): Promise<void>` — `guests.view_documents`; sets `deletedAt`, `deleteReason: 'MANUAL'`; audit `guest.document_deleted`.
- `listGuestDocuments(tx, tenantId, guestIds: string[]): Promise<Map<string, DocumentMeta[]>>`, `DocumentMeta { id; kind; mime; sizeBytes; createdAt; uploadedBy: 'guest' | string }`.
- POST route: query `guest`, `kind`, `consent=1` parsed by one Zod schema; `assertSameOrigin`; `readLimited(request, MAX_DOCUMENT_BYTES)`; JSON `{ ok: true, documentId }` or `{ ok: false, error }` with the status above; no session → 401.
- GET `[id]` route: `assertSameOrigin`; headers `Cache-Control: private, no-store`, `X-Content-Type-Options: nosniff`; image → `Content-Disposition: inline; filename="documento"` + `Content-Security-Policy: sandbox; default-src 'none'; img-src 'self'; style-src 'unsafe-inline'`; PDF → `Content-Disposition: attachment; filename="documento.pdf"`.
- `prepareUpload(file: File): Promise<Blob>` — images > 2.5 MB or > 2400 px on the longer side → canvas JPEG quality 0.85 at max 2400 px; PDFs unchanged.
- Action `deleteDocumentAction` (in `FRONT_DESK_ALLOWED`).
- `StorageError('UNAVAILABLE')` in either route is reported to Sentry as a new `Error('STORAGE_UNAVAILABLE')` with `{ event, tenantId, code }` only (§7.4).

- [ ] **Step 1: Failing tests** (`setStorageForTests(new MemoryStorage())`, routes called directly as in `mp-webhook.test.ts`, `vi.mock('next/headers')`):
  - JPEG upload → 200, DB row has `storage_key = <tenantId>/<documentId>`, `sha256` of the plain bytes, and `MemoryStorage.objects` value starts with `0x01` and does not contain the JPEG bytes;
  - PNG bytes sent with `Content-Type: image/jpeg` → 415; HEIC → 415; `10 MB + 1` byte → 413; no `consent=1` → 400;
  - 7th active document for one guest → 409;
  - storage stub whose `put` throws `StorageError('UNAVAILABLE')` → 503 with the exact copy, zero rows, zero `guest.document_uploaded` audits (Review Focus 2);
  - `getStorage()` null → 503 `'Documentos não disponíveis neste servidor.'`;
  - housekeeping → 403; no session → 401; document of hotel A requested in hotel B's URL → 404; document of reservation X requested through the URL of reservation Y of the same hotel → 404; POST with a `guest` that is not a guest of the URL's reservation → 404 and zero rows; `Origin: https://evil.example` → 403 on both routes;
  - GET image: `Content-Security-Policy` starts with `sandbox`, body equals the original bytes; GET PDF: `Content-Disposition` starts with `attachment`;
  - `guest.document_viewed` exists even when the storage `get` stub throws;
  - deleted document → GET 404; anonymized guest → upload refused.
- [ ] **Step 2:** FAIL. **Step 3:** Implement routes, module and UI (list with kind, date, who sent; "Anexar foto" with `<input type="file" accept="image/jpeg,image/png,image/webp,application/pdf" capture="environment">` + consent checkbox "O hóspede autorizou guardar a foto do documento"; "Ver" opens a dialog with `<img src>`; PDF dialog shows only "Baixar"; "Apagar" in the dialog). **Step 4:** PASS.
- [ ] **Step 5: Commit** `feat(documentos): foto do documento na ficha, cifrada e vista só com permissão`.

### Task 9a: Rota pública de upload do pré-check-in

**Files:**
- Modify: `src/modules/guests/precheckin.ts` (`issuePrecheckinToken`, `findPrecheckin`)
- Create: `src/app/pre-checkin/[token]/documentos/route.ts`
- Test: `tests/integration/documents-precheckin.test.ts`

**Interfaces:**
- Consumes: `reservationGuests`, `guestCapacity` (Task 6); `detectFileType`, `DocumentError`, `MAX_DOCUMENT_BYTES` (Tasks 4, 8).
- Produces:
  - `issuePrecheckinToken(tx: TenantTx, tenantId: string, reservationId: string, now: Date): Promise<{ token: string; preCheckinId: string; expiresAt: Date; rotated: boolean }>` — extracted from `issuePrecheckinLink` (which now calls it); keeps the `pre_checkin.id`, swaps the hash, sets `issued_at = now`, and marks loose documents of that pre-check-in (`guest_id IS NULL`, not deleted) `ORPHAN` in the same transaction.
  - `uploadPrecheckinDocument(input: { token; slot: number; kind; consent: true; companionAuthorized?: boolean; contentType; bytes; ip }, deps?): Promise<{ documentId }>` — rate limits `precheckin:upload:token:<hashPrefix16>` 20 per 600 s and `precheckin:upload:ip:<ip>` 30 per 600 s; submitted/expired/unknown → same 404 as the page; `slot` in `0..capacity−1`; slot ≥ 1 adult needs `companionAuthorized=1`; per slot max 3 active, 60 MB summed per pre-check-in (checked under `lockReservation`); same `(slot, kind)` replaces the previous (old → `ORPHAN`); row stores `preCheckinId`, `slot`, `uploadTokenPrefix` (first 16 chars of `tokenHash`), `uploadedByUserId: null`; audit `guest.document_uploaded` `{ documentId, slot, kind, mime, sizeBytes }` with actor null.
  - `findPrecheckin(token, now)` view gains `capacity`, `registeredCount` (from `reservationGuests`), `documentsMode: 'OFF' | 'OPTIONAL' | 'REQUIRED'` (effective: `OFF` when `getStorage() === null`), `domains`.

- [ ] **Step 1: Failing tests (integration):** upload for slot 1 adult without `companionAuthorized` → refused; slot = capacity → refused; 21st upload by token in 10 min → rate-limited; 4th active doc in one slot → refused; re-upload of `(0, FRONT)` → previous row `ORPHAN`; reissue link → loose docs `ORPHAN`; submitted pre-check-in → upload route 404 identical to unknown token; `findPrecheckin` with no storage → `documentsMode 'OFF'`.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS (plus `precheckin.test.ts`).
- [ ] **Step 5: Commit** `feat(pre-checkin): envio das fotos do documento pelo link do hóspede`.

### Task 9b: `submitPrecheckin` com acompanhantes, documentos e dados sensíveis

**Files:**
- Modify: `src/modules/guests/precheckin.ts`, `src/app/pre-checkin/[token]/actions.ts`
- Test: `tests/integration/precheckin.test.ts`

**Interfaces:**
- Consumes: `writeFicha` (Task 6); `writeSensitive`, `SENSITIVE_CONSENT_VERSION` (Task 7); `uploadTokenPrefix` rows (Task 9a).
- Produces: `submitPrecheckin(token, input: PrecheckinSubmission, ip, now)` with `PrecheckinSubmission = { consent: true; documentsConsent?: boolean; guests: Array<{ slot: number; data: FichaInput; guardianSlot?: number; sensitive?: SensitiveInput; sensitiveConsent?: boolean; guardianConfirmed?: boolean }> }` — slot 0 is always the reservation's primary `Guest`; companions matched by `cpfLookup`/`passportLookup` against the reservation's guests fill only empty fields; unmatched create `Guest` + `reservation_guest`; new ones beyond capacity → error code `COMPANION_LIMIT` `'A reserva já tem todos os hóspedes cadastrados. Fale com a recepção.'`; sensitive accepted only for slot 0 (`SELF`) and for minors whose `guardianSlot === 0` with `guardianConfirmed` (`GUARDIAN`), ignored without `sensitiveConsent`, refused for adult companions; `REQUIRED` mode: each guest ≥ 18 on check-in needs `PASSPORT` or `FRONT`+`BACK` among documents with the current `uploadTokenPrefix`, else code `DOCUMENTS_REQUIRED` `'Falta a foto do documento de {nome}.'`; links documents of the current token by slot to the resulting `Guest`; stores `documents_consent_version` and `sensitive_consent_version` on `pre_checkin`.

- [ ] **Step 1: Failing tests (integration):** a later submit with a new token links none of the docs orphaned by the reissue; submit with one companion and documents in slots 0 and 1 → docs linked to the right `guestId`; companion whose CPF matches a desk-registered companion → no new `Guest`, empty fields filled, filled fields untouched; capacity exceeded → `COMPANION_LIMIT`; `REQUIRED` with an adult without docs → `DOCUMENTS_REQUIRED` naming them, minor without docs ok; sensitive for slot 0 without consent → no `guest_sensitive` row; sensitive for an adult companion → refused; minor with `guardianSlot: 0` + `guardianConfirmed` → row with `consented_by = 'GUARDIAN'`.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS.
- [ ] **Step 5: Commit** `feat(pre-checkin): acompanhantes e dados opcionais no envio da ficha pelo hóspede`.

### Task 9c: Formulário do pré-check-in e E2E de documentos

**Files:**
- Modify: `src/app/pre-checkin/[token]/{page.tsx,precheckin-form.tsx}`, `src/components/ficha/ficha-fields.tsx` (field name prefix), `reservas/[code]/_lib/ficha-action.ts` (`readFicha(form, prefix)`)
- Create: `tests/e2e/documentos.spec.ts`

**Interfaces — Produces:** form field names prefixed `g<slot>.` (`g0.name`, `g1.birthDate`), `readFicha(form, prefix)`.

- [ ] **Step 1:** Implement the form ("Adicionar acompanhante"; counter "A reserva é para N pessoas. A recepção já cadastrou K."; photo per guest with the documents consent; collapsed "Dados opcionais (raça e deficiência)" only on slot 0 and minors; the "Enviar ficha" button is disabled with "Aguarde a foto terminar de enviar" while any upload is pending — Review Focus 1).
- [ ] **Step 2: E2E** `tests/e2e/documentos.spec.ts` (viewport 390×844): desk attaches a JPEG with `setInputFiles`, "Ver" shows the image, "Apagar" removes it; attaches a PDF and "Baixar" triggers a download whose bytes start with `%PDF-`; public pre-check-in with one companion, a photo and sensitive data — while the upload response is delayed with `page.route`, the submit button is disabled (Review Focus 1) — then the desk sees both fichas complete and "Informado"; `expectMobileFriendly` on the ficha and the pre-check-in. Reset `precheckin:%` rate-limit rows in `beforeEach`.
- [ ] **Step 3:** Integration PASS (`precheckin`, `ficha`); with no dev server, `npx playwright test tests/e2e/documentos.spec.ts` → PASS.
- [ ] **Step 4: Commit** `feat(pre-checkin): formulário com acompanhantes, fotos e dados opcionais`.

### Task 10: LGPD dos documentos, expurgo e prazo dos documentos

**Files:**
- Modify: `src/modules/guests/lgpd.ts`, `reservas/[code]/guest-data-menu.tsx`, `reservas/[code]/dados/{actions.ts,route.ts}`, `src/worker/boss.ts`, `src/modules/settings/settings.ts`, `src/app/(app)/[tenantSlug]/configuracoes/{actions.ts,settings-form.tsx}`, `tests/integration/actions-auth.test.ts`
- Create: `src/worker/jobs/documents-purge.ts`, `src/worker/jobs/guests-retention.ts`
- Test: `tests/integration/lgpd.test.ts`, `tests/integration/documents-purge.test.ts`, `tests/integration/guests-retention.test.ts`, `tests/integration/worker.test.ts`

**Interfaces — Produces (§5.1.6, §5.6):**
- `anonymizeGuestsCore(tx, tenantId, guestIds: string[], opts: { actorUserId: string | null; reason: 'MANUAL' | 'RETENTION'; now: Date }): Promise<{ guests: number; reservations: number }>` — extracted from `anonymizeGuests` (which calls it after its checks). **Affected reservations come from `reservation_guest` of the marked ids (union with `reservation.guest_id`), not only from `reservation.guest_id`**: the lock (`lockReservation`) and the "reserva ativa" refusal (`CHECKED_IN` etc.) of `anonymizeGuests` use the same set, so a companion of a `CHECKED_IN` reservation is refused like the primary. Per guest: `clearGuestPersonalData`, delete `guest_sensitive`, mark documents `ANONYMIZED`; also marks documents with `reservation_id` of the affected reservations and `guest_id IS NULL`; audit `guest.anonymized` `{ guests, reservations, reason }`.
- `relatedGuests` includes the companions of every reservation of the guest (from `reservation_guest`), so the guest-data menu lists them for marking (§5.2.1, §5.6). `buildExport` adds per guest: companions of the reservation, `sensitive` decrypted with `consentVersion`/`consentAt` (writes `guest.sensitive_viewed`), `documents: { kind, mime, sizeBytes, sha256, createdAt, deletedAt }[]` (no file, no key).
- `type JobDeps = { now: () => Date; storage?: ObjectStorage | null }` (later tasks add `whatsapp?`, `email?`, `fnrh?`). Both jobs discover hotels with `select id from tenant` via `ownerDb` and read/write `guest_document`, `message_log`, `guest` only inside `withTenant` (Global Constraint).
- `runDocumentsPurge(deps, ownerDb = ownerQuery()): Promise<{ orphaned: number; purged: number; strays: number; paramsCleared: number }>` — marks `ORPHAN` loose docs whose pre-check-in is submitted, expired, deleted (`pre_checkin_id IS NULL`) or whose `upload_token_prefix` differs from the current `token_hash` prefix; deletes objects of rows `deleted_at IS NOT NULL AND purged_at IS NULL` then sets `purged_at`, `storage_key = null`, `sha256 = null`; on `DiskStorage` deletes keys without a row and `mtime` older than 1 h; clears `params_enc` of `message_log` rows in a final status (`SENT`, `DELIVERED`, `READ`, `FAILED`, `CANCELLED`) older than 30 days. Skips when `getStorage()` is null except the `params_enc` part.
- `runGuestsRetention(deps, ownerDb = ownerQuery()): Promise<{ documentsExpired: number; lookupsFilled: number }>` — marks `RETENTION` documents of reservations `CHECKED_OUT | CANCELLED | NO_SHOW | EXPIRED` whose last `checkOut` + `documentRetentionDays` (0 = next day) is past in hotel tz; fills null `cpf_lookup`/`passport_lookup` in batches of 200 for non-anonymized guests with `cpf_enc`/`document_number_enc` (opening with `openSecret`). (Task 12 adds `phone_lookup`; Task 25 adds auto-anonymization.)
- `QUEUES.documentsPurge = 'documents.purge'` cron `*/15 * * * *`; `QUEUES.guestsRetention = 'guests.retention'` cron `30 4 * * *`.
- Settings: `documentRetentionDays` int 0–1825 (default 90), `precheckinDocuments` `OFF | OPTIONAL | REQUIRED`; `updatePrivacySettingsAction` in `configuracoes/actions.ts` (`settings.manage`); copy `'As fotos de documento são apagadas {N} dias depois da saída. As cópias de segurança são apagadas em até 14 dias depois disso.'`; without storage, the documents choice shows `'Documentos não disponíveis neste servidor'`.

- [ ] **Step 1: Failing tests:** anonymize a guest with 2 docs and a loose pre-check-in doc → all three `ANONYMIZED`, `guest_sensitive` gone, `cpf_lookup` null; purge then removes the three objects from `MemoryStorage` and sets `purged_at`; export contains `documents[0].sha256` and no `storage_key`, and `sensitive.race`; purge marks a loose doc of a submitted pre-check-in `ORPHAN` and leaves a loose doc of an open, current-token pre-check-in alone; disk stray older than 1 h deleted, 10 min old kept; retention with `documentRetentionDays: 0` marks the doc of a reservation that checked out yesterday and not one checking out today; backfill fills `cpf_lookup` for a guest of a hotel with no FNRH connection; a companion (only in `reservation_guest`) of a `CHECKED_IN` reservation → manual anonymization refused; anonymizing a companion of a checked-out reservation marks the loose pre-check-in doc of that reservation `ANONYMIZED` and counts the reservation; `relatedGuests` of the primary lists the companion; `worker.test.ts` asserts both crons; `updatePrivacySettingsAction` with 1826 → refused, front_desk → refused (actions-auth). Jobs filter to the test tenant (pattern `only(tenantId)` of `mp-sweep.test.ts`).
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS.
- [ ] **Step 5: Commit** `feat(lgpd): documentos e dados sensíveis na exportação e na anonimização, expurgo e prazo das fotos`.

---

## Frente 2: WhatsApp e e-mail

### Task 11: Cliente da WhatsApp Cloud API, telefone e assinatura

**Files:**
- Create: `src/modules/whatsapp/api/{client.ts,http-client.ts,fake-client.ts,get-client.ts}`, `src/modules/whatsapp/phone.ts`, `src/modules/whatsapp/signature.ts`
- Test: `tests/unit/wa-http-client.test.ts`, `tests/unit/wa-phone.test.ts`, `tests/unit/wa-signature.test.ts`

**Interfaces — Produces (§5.5.1):**
- `interface WhatsAppClient { sendTemplate(input: { to: string; template: string; language: 'pt_BR'; components: TemplateComponent[] }): Promise<{ messageId: string }>; sendText(input: { to: string; body: string }): Promise<{ messageId: string }> }`; `type TemplateComponent` = body with named text parameters, or `{ type: 'button'; sub_type: 'url'; index: '0'; parameters: [{ type: 'text'; text }] }`.
- `class WaError extends Error { code: 'UNAUTHORIZED' | 'RATE_LIMITED' | 'BAD_REQUEST' | 'TEMPLATE' | 'RECIPIENT' | 'UNAVAILABLE'; metaCode: number | null; status: number }` (message = `WA_<code>` only); `waCodeFor(metaCode: number | null, status: number)` with the map of §5.5.1.
- `HttpWhatsAppClient(cfg: { phoneNumberId; accessToken; graphVersion })` → `POST https://graph.facebook.com/<graphVersion>/<phoneNumberId>/messages`, `Authorization: Bearer`, `AbortSignal.timeout(10_000)`, response validated by Zod (`messages[0].id`).
- `FakeWhatsApp` (`constructor(idBase?)`): `sent: Array<{ to; template?; body?; components?; messageId }>`, ids `wamid.FAKE-<n>`, `failNext(code, metaCode?)`, `deliver(messageId)` / `read(messageId)` / `fail(messageId, metaCode)` returning a Meta webhook body object for that status.
- `getWhatsAppClient(): WhatsAppClient | null`, `whatsappConfigured(): boolean`, `whatsappSenderId(): string | null` (`'FAKE'` with the fake), `setWhatsAppClientForTests(c: WhatsAppClient | null)`, `getProcessFakeWhatsApp()` — env read on each call (model `getPlatformMp`).
- `normalizeWaId(phone: string): string | null` — digits only; `55` + DDD + 8 digits starting 6–9 gets the ninth digit.
- `verifyMetaSignature(rawBody: Uint8Array, header: string | null, secret: string): boolean` — never throws, constant time, requires the `sha256=` prefix.

- [ ] **Step 1: Failing tests:** `normalizeWaId('+5511987654321') === normalizeWaId('551187654321') === '5511987654321'`; landline `'+551133334444'` stays `'551133334444'`; `'+14155550100'` → `'14155550100'`; signature valid/invalid/no prefix/different length; HTTP client sends the Bearer header and the template body with `language.code = 'pt_BR'`; Meta error `{ error: { code: 131026 } }` → `RECIPIENT` with `metaCode 131026`; 190 → `UNAUTHORIZED`; 132001 → `TEMPLATE`; 503 → `UNAVAILABLE`; network error → `UNAVAILABLE`; error messages never contain the token, the phone or the body; `whatsappConfigured()` false without envs, true with `WHATSAPP_FAKE=1` outside production.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS.
- [ ] **Step 5: Commit** `feat(whatsapp): cliente da Cloud API com fake, telefone normalizado e assinatura do webhook`.

### Task 12: Autorização de avisos pelo WhatsApp (opt-in e opt-out)

**Files:**
- Create: `src/modules/messages/consent.ts`
- Modify: `src/modules/booking/public-booking.ts` (`publicInput.whatsappOptIn`), `src/app/(public-booking)/reservar/[tenantSlug]/{booking-flow.tsx,actions.ts}`, `src/modules/reservations/desk.ts` (desk input + `phoneLookup`), desk creation form, `src/modules/guests/ficha.ts` (`phoneLookup`), `src/modules/guests/precheckin.ts` + form (`whatsappOptIn`), `reservas/[code]/{actions.ts,guests-section.tsx}`, `src/worker/jobs/guests-retention.ts` (backfill `phone_lookup`), `tests/integration/actions-auth.test.ts`
- Test: `tests/integration/whatsapp-consent.test.ts`

**Interfaces — Produces (§5.5.2):**
- `WHATSAPP_CONSENT_VERSION = '2026-12-22'`; `recordWhatsappOptIn(tx, tenantId, guestId, source: 'CHECKOUT' | 'DESK' | 'PRECHECKIN', now): Promise<void>` (sets `whatsappOptInAt/Version/Source`, clears `whatsappOptOutAt`); `recordWhatsappOptOut(tx, tenantId, guestId, now)`; `whatsappOptInState(g: { whatsappOptInAt; whatsappOptOutAt }): 'OPTED_IN' | 'OPTED_OUT' | 'NONE'` (opted in only when opt-in is after any opt-out).
- `phoneLookupOf(phone: string | null): string | null` = `lookupHash(normalizeWaId(phone))`; written by `createReservationCore` and `writeFicha` whenever `phone` changes; the retention backfill also fills null `phone_lookup`.
- Checkout: optional unchecked checkbox `'Quero receber avisos desta reserva pelo WhatsApp.'` below the policy consent; `whatsappOptIn: z.boolean()`.
- Desk creation and ficha: `'O hóspede autorizou avisos pelo WhatsApp'` (in `createReservationCore` the opt-in and `phoneLookup` are written right after the guest, before anything that enqueues messages — Task 13b depends on this order); ficha also shows "Parar mensagens pelo WhatsApp" when opted in. `setWhatsappOptInAction({ reservationId, guestId, optIn: boolean })` — `frontdesk.operate`, audit `guest.whatsapp_opt_in` `{ source: 'DESK' }` or `guest.whatsapp_opt_out` `{ guestId }`; in `FRONT_DESK_ALLOWED`.
- Pre-check-in: the same optional checkbox for slot 0, `PrecheckinSubmission.whatsappOptIn?: boolean`, stored on the primary guest (`PRECHECKIN`) and informatively on `pre_checkin.whatsapp_opt_in`.

- [ ] **Step 1: Failing tests:** public booking with `whatsappOptIn: true` → guest `whatsapp_opt_in_source = 'CHECKOUT'`, version `'2026-12-22'`; with false → all null; desk reservation with phone `+5511987654321` → `phone_lookup = lookupHash('5511987654321')`; opt-out after opt-in → state `OPTED_OUT`; new opt-in after that → `OPTED_IN`; pre-check-in opt-in sets source `PRECHECKIN`; audit metadata has no phone; housekeeping `setWhatsappOptInAction` → refused.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS (whatsapp-consent, public-booking, desk-reservations, precheckin, actions-auth).
- [ ] **Step 5: Commit** `feat(whatsapp): autorização do hóspede no site, no balcão e no pré-check-in`.

### Task 13a: Templates, e-mails e canais elegíveis (puros)

**Files:**
- Create: `src/modules/messages/{templates.ts,emails.ts,eligibility.ts}`
- Modify: `src/server/email/email.ts` (`idempotencyKey`)
- Test: `tests/unit/message-templates.test.ts`, `tests/unit/message-eligibility.test.ts`, `tests/unit/email.test.ts`

**Interfaces — Produces (§5.5.3–§5.5.5):**
- `type TemplateName = 'reserva_confirmada' | 'reserva_confirmada_sem_contato' | 'lembrete_checkin' | 'lembrete_checkin_sem_contato' | 'pre_checkin' | 'link_pagamento' | 'pos_estadia_avaliacao'`; `type SessionMessage = 'resposta_automatica' | 'opt_out_confirmacao' | 'opt_in_confirmacao'`; `TEMPLATES: Record<TemplateName | SessionMessage, { kind: 'template' | 'session'; variables: readonly string[]; button?: 'wa_me' | 'precheckin' | 'payment' | 'review'; label: string /* pt-BR card name */ }>` with the variables and buttons of the §5.5.3 table; `buildComponents(name: TemplateName, params: Record<string, string>): TemplateComponent[]`; `sessionText(name: SessionMessage, params): string` with the exact texts of §5.5.2/§5.5.6.
- `buildMessageEmail(name: TemplateName, params, brand: { hotelName; color; whatsappContact: string | null }): EmailMessage` in `emails.ts` (subject contains the hotel name; HTML + text; "Falar com a pousada" link when `whatsappContact`).
- `EmailMessage.idempotencyKey?: string`; `createResendSender` passes it as the `Idempotency-Key` header (check the Resend header name and window in Context7 first).
- `eligibleChannels(i: { whatsappConfigured: boolean; phone: string | null; email: string | null; optIn: 'OPTED_IN' | 'OPTED_OUT' | 'NONE'; suppressed: boolean; anonymized: boolean; suspended: boolean; template: TemplateName }): MessageChannel[]` — WhatsApp only when configured, phone present, `OPTED_IN`, not suppressed, not anonymized, not suspended; EMAIL when e-mail present and not anonymized, for every template except `pos_estadia_avaliacao` 🟡.

- [ ] **Step 1: Failing tests:** `buildComponents('reserva_confirmada', {...})` has 5 named body params and a URL button whose text is the hotel number in digits; `_sem_contato` has no button; `eligibleChannels` table (no opt-in → `['EMAIL']`, suppressed → `['EMAIL']`, suspended → `['EMAIL']`, anonymized → `[]`, no e-mail and no opt-in → `[]`); Resend sender called with `idempotencyKey` sets the header (fetch stub).
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS.
- [ ] **Step 5: Commit** `feat(mensagens): templates do WhatsApp, e-mails da reserva e canais elegíveis`.

### Task 13b: `enqueueGuestMessage` e os gatilhos

**Files:**
- Create: `src/modules/messages/enqueue.ts`
- Modify: `src/modules/reservations/deposit.ts` (`applyDepositApproved`), `src/modules/reservations/desk.ts` (`createReservationCore` when born `CONFIRMED`), `src/modules/reservations/change.ts` (`cancelReservation`)
- Test: `tests/integration/messages-enqueue.test.ts`

**Interfaces — Produces (§5.5.4):**
- `enqueueGuestMessage(tx, tenantId, input: { template: TemplateName; reservationId: string; guestId: string; params: Record<string, string>; idempotencyBase: string; staleAt: Date; channels?: MessageChannel[]; queuedByUserId?: string; now: Date }): Promise<{ queued: MessageChannel[] }>` — computes eligibility (suppression via `whatsapp_is_suppressed`, suspension via `isPanelLocked(tenant.status)`), picks the `_sem_contato` variant when the hotel has no `whatsappContact`, inserts `QUEUED` rows with `idempotencyKey = \`${idempotencyBase}:${channel}\`` (`ON CONFLICT DO NOTHING`), `paramsEnc = sealBound(JSON.stringify(params), 'messages', \`${tenantId}:${messageId}\`)`, `toLookup`, `toLast4`, `senderId = whatsappSenderId()`, `nextAttemptAt = now`. Never calls the Meta.
- Idempotency bases: `reserva_confirmada:<reservationId>`; `pre_checkin:<preCheckinId>:<tokenHashPrefix16>`; `link_pagamento:<reservationId>:<sha256(token) prefix 16>`; (`lembrete:<reservationId>:<checkIn>` used in Task 16). `staleAt`: confirmation now + 48 h; pre-check-in and reminder = check-in date 00:00 hotel tz; payment link = link expiry.
- Triggers: `applyDepositApproved` and `createReservationCore` (born `CONFIRMED`) enqueue `reserva_confirmada` for the primary guest — `createReservationCore` writes the WhatsApp opt-in (`recordWhatsappOptIn`, Task 12) and `phoneLookup` **before** calling `enqueueGuestMessage`, in the same transaction, otherwise the WhatsApp row is never created; `cancelReservation` sets the reservation's `QUEUED` rows to `CANCELLED`.

- [ ] **Step 1: Failing tests:** `confirmDeposit` for a guest with opt-in and e-mail → two `QUEUED` rows keyed `reserva_confirmada:<id>:WHATSAPP` and `:EMAIL`; calling `applyDepositApproved` again → still two rows; desk reservation born `CONFIRMED` (no deposit) with the opt-in checkbox, phone and e-mail → two `QUEUED` rows (`WHATSAPP` and `EMAIL`); hotel without `whatsappContact` → template `reserva_confirmada_sem_contato`; `params_enc` starts with `v1.` and has no guest name in clear; cancel the reservation → both `CANCELLED`.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS (plus deposit-confirm, desk-reservations).
- [ ] **Step 5: Commit** `feat(mensagens): caixa de saída gravada na confirmação e cancelada com a reserva`.

### Task 13c: Envio manual do pré-check-in e do link de pagamento

**Files:**
- Modify: `src/modules/guests/precheckin.ts` (`issuePrecheckinLink({ send })`), `src/modules/payments/payment-link.ts`, `reservas/[code]/{actions.ts,precheckin-card.tsx,payment-link-card.tsx}`, `tests/integration/actions-auth.test.ts`
- Test: `tests/integration/messages-enqueue.test.ts`

**Interfaces — Produces (§5.5.5):**
- `issuePrecheckinLink(headers, slug, { reservationId, send?: boolean }, now, deps)` → with `send`, enqueues `pre_checkin` in the same transaction; `sendPrecheckinMessageAction({ reservationId })` and `sendPaymentLinkMessageAction({ reservationId })` (`frontdesk.operate`, not allowed when suspended; audit `message.queued` `{ messageId, template, channel }` per row; both in `FRONT_DESK_ALLOWED`). Cards show "Enviar ao hóspede" when at least one channel is eligible; the `wa.me` buttons stay.

- [ ] **Step 1: Failing tests:** `sendPrecheckinMessageAction` writes `message.queued` audits without phone and a row keyed `pre_checkin:<preCheckinId>:<prefix>`; `sendPaymentLinkMessageAction` keyed by the link token prefix, twice → one row per channel; suspended hotel → both refused; housekeeping → refused (actions-auth).
- [ ] **Step 2:** FAIL. **Step 3:** Implement actions and cards. **Step 4:** PASS (plus payment-link, precheckin, actions-auth).
- [ ] **Step 5: Commit** `feat(mensagens): enviar pré-check-in e link de pagamento ao hóspede pela ficha`.

### Task 14: Job `messages.send`

**Files:**
- Create: `src/worker/jobs/messages-send.ts`, `src/modules/messages/send.ts`, `src/modules/messages/retry.ts`
- Modify: `src/worker/boss.ts`
- Test: `tests/unit/message-retry.test.ts`, `tests/integration/messages-send.test.ts`, `tests/integration/worker.test.ts`

**Interfaces — Produces (§5.5.7):**
- `nextAttemptDelayMs(attempts: number): number | null` → 60_000, 300_000, 900_000, 3_600_000, 21_600_000, then `null` (= give up).
- `JobDeps` gains `whatsapp?: WhatsAppClient | null; email?: EmailSender`.
- `runMessagesSend(deps, ownerDb = ownerQuery()): Promise<{ sent: number; failed: number; cancelled: number }>` — hotels from `select id from tenant` (Global Constraint), then inside `withTenant` per hotel: `QUEUED` rows with `next_attempt_at <= now`, batches of 50; `SENDING` rows older than 10 min back to `QUEUED`; mark `SENDING` in a tx; outside: re-read guest phone/e-mail, opt-in state, suppression, anonymization, hotel status and `stale_at`; cancel (`CANCELLED`, `last_error` `STALE`/`OPT_OUT`/`SUPPRESSED`/`NO_PHONE`/`ANONYMIZED`/`SUSPENDED`) instead of sending when any fails (suspension cancels only WhatsApp); send with `openBound` params; record `SENT` + `provider_message_id` + `sent_at`, or retry/`FAILED` per §5.5.7 (`RATE_LIMITED`/`UNAVAILABLE` retry; `RECIPIENT`/`BAD_REQUEST` `FAILED`; `TEMPLATE` `FAILED` + Sentry with code only; `UNAUTHORIZED` stops the whole run + Sentry); `last_error = \`WA_${metaCode ?? code}\``; `message.failed` `{ messageId, code }` audit with actor null; e-mail via `deps.email ?? getEmailSender()` with `idempotencyKey = row.id`.
- `QUEUES.messagesSend = 'messages.send'` cron `* * * * *`.

- [ ] **Step 1: Failing tests:** retry table; `FakeWhatsApp` sends a queued row → `SENT` with `provider_message_id = 'wamid.FAKE-1'`; guest opts out after queueing → `CANCELLED` `OPT_OUT` and `fake.sent` empty (Review Focus 3); suppression inserted via `whatsapp_suppress` after queueing → `CANCELLED`; phone changed after queueing → message sent to the new number; `failNext('UNAVAILABLE')` → `QUEUED` with `next_attempt_at = now + 60 s`, attempts 1; `failNext('RECIPIENT', 131026)` → `FAILED`, `last_error 'WA_131026'`; `UNAUTHORIZED` → second hotel's row untouched; `stale_at` past → `CANCELLED`; suspended hotel → WhatsApp `CANCELLED`, EMAIL `SENT` (`sentEmails` has one with the idempotency key); `SENDING` 11 min old → sent this run; worker schedule asserted.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS.
- [ ] **Step 5: Commit** `feat(mensagens): envio da caixa de saída com novas tentativas e cancelamento seguro`.

### Task 15: Webhook da Meta

**Files:**
- Create: `src/app/api/webhooks/whatsapp/route.ts`, `src/modules/whatsapp/webhook.ts`, `src/modules/whatsapp/status.ts`
- Test: `tests/unit/wa-status.test.ts`, `tests/integration/whatsapp-webhook.test.ts`

**Interfaces — Produces (§5.5.6):**
- `advanceStatus(current: MessageStatus, incoming: 'sent' | 'delivered' | 'read' | 'failed'): MessageStatus | null` (`null` = ignore): `SENT < DELIVERED < READ`; `FAILED` final; `failed` after `DELIVERED`/`READ` ignored.
- `handleWhatsappWebhook(input: { rawBody: Uint8Array; signature: string | null }, deps?: { client?; now?; budgetMs? = 3000 }): Promise<{ status: 200 | 401 }>` — secret from `WHATSAPP_APP_SECRET` (missing → 401); Zod over the used fields only; statuses first: `message_log_lookup` → `withTenant` update forward only with `delivered_at`/`read_at`/`failed_at`, `pricing_category`, `meta_code`; then inbound `messages[]`: `toLookup = lookupHash(normalizeWaId(from))`; `PARAR|SAIR|STOP` (accent-insensitive, case-insensitive, trimmed) → `whatsapp_suppress` + `sendText(opt_out_confirmacao)`; `VOLTAR` → `whatsapp_unsuppress` + `opt_in_confirmacao`; other text → `whatsapp_inbound_lookup`; if a hotel is found and `consumeRateLimit(\`wa:autoreply:${toLookup}\`, 1, 86400)` allows, `sendText(resposta_automatica)` with or without the `wa.me` link; with a hotel found, insert a `message_log` row already `SENT`/`FAILED`, `guestId` from the lookup, key `<template>:<toLookup>:<incoming message id>`; no hotel → nothing stored. Never stores message content. Over budget → still 200.
- Route: `export const dynamic = 'force-dynamic'`; `GET` verifies `hub.mode === 'subscribe'` and `hub.verify_token` against `WHATSAPP_VERIFY_TOKEN` with `timingSafeEqual` → 200 `text/plain` `hub.challenge`, else 403; `POST` → `readLimited(request, 4 * 1024 * 1024)` (413 over) → handler; `Cache-Control: no-store`.

- [ ] **Step 1: Failing tests:** `advanceStatus` table (`READ` + `delivered` → null; `FAILED` + `sent` → null; `DELIVERED` + `failed` → null; `SENT` + `read` → `READ`); GET right token → 200 with the challenge, wrong → 403; POST with bad signature → 401 and zero DB writes; body from `fake.deliver(id)` signed → `DELIVERED`, then a late `sent` → stays `DELIVERED`; one POST with two statuses, one unknown `wamid` → known applied, 200 (Review Focus 5); "PARAR" from a number that got messages from hotels A and B → suppression row and both hotels' QUEUED WhatsApp `CANCELLED`, `opt_out_confirmacao` sent; "VOLTAR" → `whatsapp_is_suppressed` false; "oi" twice in one day → one `resposta_automatica`, logged with the guest's `guestId`; "oi" from an unknown number → nothing sent, nothing stored; no `message_log` column contains the inbound text.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS.
- [ ] **Step 5: Commit** `feat(whatsapp): webhook da Meta com status de entrega, PARAR/VOLTAR e resposta automática`.

### Task 16: Lembretes, avaliação pós-estadia e Configurações → Mensagens

**Files:**
- Create: `src/worker/jobs/messages-reminders.ts`, `src/modules/messages/reminders.ts`, `src/app/avaliar/[tenantSlug]/route.ts`, `src/app/(app)/[tenantSlug]/configuracoes/mensagens/{page.tsx,loading.tsx,actions.ts,message-settings-form.tsx}`
- Modify: `src/worker/boss.ts`, `src/modules/settings/settings.ts`, `_shell/nav-items.ts` (entry "Mensagens", `settings.manage`, segment `configuracoes/mensagens`), `tests/integration/actions-auth.test.ts` (module `configuracoes/mensagens`)
- Test: `tests/unit/reminder-choice.test.ts`, `tests/integration/messages-reminders.test.ts`, `tests/integration/review-route.test.ts`, `tests/integration/worker.test.ts`

**Interfaces — Produces (§5.5.7, §5.5.8):**
- `chooseReminder(i: { fichaComplete: boolean; precheckinSubmitted: boolean; link: { issuedAt: Date; expiresAt: Date } | null; now: Date }): 'lembrete_checkin' | 'pre_checkin_existing' | 'pre_checkin_new'` — complete or submitted → `lembrete_checkin`; incomplete with a valid link issued < 72 h ago → `pre_checkin_existing` (sends `lembrete_checkin`, no rotation); else `pre_checkin_new` (`issuePrecheckinToken` then `pre_checkin`).
- `runMessagesReminders(deps, ownerDb = ownerQuery()): Promise<{ queued: number }>` — hotels from `select id from tenant`, then per hotel (inside `withTenant`) with `reminderEnabled`, not suspended, local hour ≥ 10: `CONFIRMED` reservations with check-in = local today + `reminderDaysBefore`, base `lembrete:<reservationId>:<checkIn>`; `pos_estadia_avaliacao` for check-outs of local yesterday when `reviewEnabled` and `reviewUrl`.
- `QUEUES.messagesReminders = 'messages.reminders'` cron `5 * * * *`.
- Settings fields: `reminderEnabled` (default true), `reminderDaysBefore` int 1–7 (default 2), `arrivalInstructions` ≤ 300 chars without line breaks (empty → `'Até breve!'` in the template), `reviewEnabled` (default false), `reviewUrl` https URL required when enabled. `updateMessageSettingsAction` (`settings.manage`, denied `NO_SETTINGS`). Page shows "Ativo" or `'Em preparação: por enquanto, os avisos vão por e-mail'` from `whatsappConfigured()`, and a preview of each template text.
- `GET /avaliar/<tenantSlug>` → 302 to `reviewUrl`, 404 when disabled or unknown.

- [ ] **Step 1: Failing tests:** `chooseReminder` table (link issued 71 h ago → existing; 73 h → new; expired link → new); job at 09:00 hotel time → nothing; at 10:05 → one reminder per channel; second run the same day → no duplicate and the pre-check-in token hash unchanged; incomplete ficha without link → `pre_checkin` and a new `pre_checkin.issued_at`; review enabled with check-out yesterday → `pos_estadia_avaliacao` WhatsApp only; suspended hotel → nothing; `arrivalInstructions` with `\n` → Zod error; `/avaliar` 302 and 404 cases; cron asserted; module in actions-auth.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS.
- [ ] **Step 5: Commit** `feat(mensagens): lembrete de chegada, avaliação pós-estadia e tela de configurações`.

### Task 17: Telas de mensagens, LGPD das mensagens e E2E

**Files:**
- Create: `reservas/[code]/messages-card.tsx`, `src/modules/messages/view.ts`, `(hoje)/message-alerts.tsx` (or a block inside `calendar-alerts.tsx`), `tests/e2e/support/integrations-helper.ts`, `tests/e2e/mensagens.spec.ts`
- Modify: `reservas/[code]/page.tsx`, `(hoje)/page.tsx`, `src/modules/guests/lgpd.ts`
- Test: `tests/integration/messages-view.test.ts`, `tests/integration/lgpd.test.ts`

**Interfaces — Produces:**
- `reservationMessages(headers, slug, reservationId): Promise<{ optIn: { state; at: Date | null }; suppressed: boolean; items: Array<{ id; label; channel; status; statusText; at: Date }> }>` — `frontdesk.operate`; `statusText` from `metaCode`: 131026 → `'Não entregue: o número não tem WhatsApp'`, otherwise "Na fila", "Enviada", "Entregue", "Lida", "Não entregue", "Cancelada". Suppressed shows `'Este número pediu para não receber avisos. Para voltar, o hóspede responde VOLTAR.'`.
- `failedMessagesSince(headers, slug, now): Promise<Array<{ reservationCode; label; at }>>` — `FAILED` of the last 7 days, shown in Hoje under `can(role, 'reservations.write')` as "Mensagens não entregues"; renders nothing when empty.
- LGPD: export adds `messages: { template, channel, status, createdAt, sentAt, deliveredAt, readAt, toLast4 }[]` and opt-in/out dates; `anonymizeGuestsCore` clears `params_enc`, `to_lookup`, `to_last4` of the guest's messages and cancels their `QUEUED` rows.
- `integrations-helper.ts` commands (JSON on the last line, model `billing-helper.ts`): `run-messages-send`, `wa-status <messageId> <delivered|read>` printing the signed webhook body and header computed with `E2E_WA_SECRET`. (Task 23 adds `run-fnrh-submit`.)

- [ ] **Step 1: Failing tests:** view of a reservation with a `FAILED` 131026 row shows the exact phrase; Hoje loader returns only the last 7 days; anonymize → message row `to_lookup` null and `QUEUED` → `CANCELLED`; export contains `toLast4` and no phone.
- [ ] **Step 2:** FAIL. **Step 3:** Implement cards and Hoje block. **Step 4:** PASS.
- [ ] **Step 5: E2E** `tests/e2e/mensagens.spec.ts`: desk reservation with phone and the opt-in checkbox → confirm deposit → card "Mensagens" shows "Confirmação" "Na fila" → helper `run-messages-send` → reload shows "Enviada" → test POSTs the signed delivered webhook to `/api/webhooks/whatsapp` and gets 200 → reload shows "Entregue"; Configurações → Mensagens saves "2 dias antes" and shows the toast; `expectMobileFriendly` on both pages. With no dev server: `npx playwright test tests/e2e/mensagens.spec.ts` → PASS.
- [ ] **Step 6: Commit** `feat(mensagens): histórico na ficha, avisos em Hoje e mensagens na LGPD`.

---

## Frente 3: FNRH

### Task 18: Cliente da API FNRH v2

**Files:**
- Create: `src/modules/fnrh/api/{client.ts,http-client.ts,fake-client.ts,get-client.ts,schemas.ts,fields.ts}`, `src/modules/fnrh/access.ts`
- Test: `tests/unit/fnrh-http-client.test.ts`, `tests/unit/fnrh-fake-client.test.ts`

**Interfaces — Produces (§5.3.2):**
- `FnrhCredential = { user: string; key: string; requesterCpf: string }`; `interface FnrhClient { listDomain(cred, name: FnrhDomainName): Promise<{ id: string; label: string }[]>; testAccess(cred): Promise<void>; registerStay(cred, body: RegisterBody): Promise<{ reservaId: string; hospedes: { hospedeId: string; numeroDocumento: string | null; isPrincipal: boolean }[] }>; findReservation(cred, numeroReserva: string): Promise<{ reservaId: string } | null>; addGuest(cred, reservaId, body: AddGuestBody): Promise<void>; listReservationGuests(cred, reservaId): Promise<{ hospedeId: string; numeroDocumento: string | null }[]>; checkinGuest(cred, hospedeId, at: Date): Promise<void>; checkoutGuest(cred, hospedeId, at: Date): Promise<void>; listPrecheckins(cred, q: { from: LocalDate; to: LocalDate; linked: false }): Promise<FnrhPrecheckin[]> }`.
- `class FnrhError extends Error { code: 'UNAUTHORIZED' | 'BAD_REQUEST' | 'NOT_FOUND' | 'CONFLICT' | 'UNAVAILABLE'; status: number; detail: string /* 'FNRH_400' or 'FNRH_400_<campo>' */ }`.
- `FNRH_FIELDS`: closed list of property names from the copied swagger (`numero_documento`, `data_nascimento`, `cidade_id`, `genero_id`, …); `fnrhDetailFor(body: unknown): string` returns `FNRH_400_<campo>` only for a field in the list.
- `HttpFnrhClient(baseUrl)`: Basic `base64(user:key)`, header `cpf_solicitante` on `POST /hospedagem/registrar` and person endpoints, `AbortSignal.timeout(15_000)`, check-in/check-out `PATCH /hospedes/{id}/checkin|checkout` with `text/plain` UTC body, responses validated by Zod in `schemas.ts`.
- `FakeFnrh(idBase?)`: seeded domains of §5.4.1, `calls`, `callsTo(method)`, `failNext(code, detail?)`, `addPrecheckin(p)`, `registered: Map<numeroReserva, ...>` (second `registerStay` with the same `numero_reserva` → `CONFLICT`).
- `getFnrhClient(): FnrhClient | null`, `fnrhAvailable(): boolean` (`FNRH_BASE_URL` or `fakeAllowed('FNRH_FAKE')`), `fnrhEnvironment(): 'homologacao' | 'producao' | 'fake' | null` (by host), `setFnrhClientForTests`.
- `getFnrhAccess(tenantId): Promise<{ cred: FnrhCredential; autoSubmit: boolean } | null>` (opens with `openBound(..., 'credentials', tenantId)`; status `NEEDS_RECONNECT` → null); `markFnrhNeedsReconnect(tenantId, reason, rejected?: FnrhCredential)` (ignores when the stored credential differs from `rejected`).

- [ ] **Step 1: Failing tests:** `Authorization` equals `Basic ` + base64 `'u:k'`; `cpf_solicitante` header present on `registerStay`, absent on `listDomain`; 401 → `UNAUTHORIZED`; 409 → `CONFLICT`; 503 and network → `UNAVAILABLE`; a 400 body `{"mensagem":"CPF 123.456.789-09 inválido","campo":"numero_documento"}` → `detail 'FNRH_400_numero_documento'` and `error.message` contains no digit sequence of the CPF; unknown field → `FNRH_400`; check-in sends `Content-Type: text/plain` and `2026-12-22T15:00:00.000Z`; fake second register with same number → `CONFLICT`.
- [ ] **Step 2:** FAIL. **Step 3:** Implement (types from `docs/superpowers/refs/fnrh-api-v2-swagger-2026-12-22.json`). **Step 4:** PASS.
- [ ] **Step 5: Commit** `feat(fnrh): cliente da API v2 com fake, erros sem dados pessoais e acesso do worker`.

### Task 19: Conexão FNRH por hotel e tela de configurações

**Files:**
- Create: `src/modules/fnrh/connection.ts`, `src/app/(app)/[tenantSlug]/configuracoes/fnrh/{page.tsx,loading.tsx,actions.ts,fnrh-panel.tsx}`
- Modify: `_shell/nav-items.ts` (entry "Ficha do governo", `settings.manage`, segment `configuracoes/fnrh`), `src/modules/onboarding/checklist.ts` + `onboarding-card.tsx` (optional key `fnrh`), `tests/integration/actions-auth.test.ts` (module `configuracoes/fnrh`)
- Test: `tests/integration/fnrh-connection.test.ts`, `tests/integration/onboarding.test.ts`

**Interfaces — Produces (§5.3.1):**
- `connectFnrh(headers, slug, input: { user; key; requesterCpf; cnpj?; cadastur? }, deps?: { client?; now? }): Promise<void>` — `settings.manage`; `isValidCpf`; `testAccess` outside tx (`GET /reservas?page_number=1`, fallback `GET /dominios/pessoas/generos` on 404/405); 401 → `FnrhConnectError` `'Usuário ou chave recusados pelo governo.'`; upserts `fnrh_connection` with `sealBound(value, 'credentials', tenantId)` for user, key and CPF, `requester_cpf_last4`, `status CONNECTED`; saves `tenant.cnpj`/`cadastur`; audit `fnrh.connected` `{}`; calls `reconcileFnrh` for reservations with `BLOCKED` rows (wired in Task 21; until then a no-op import).
- `testFnrhConnection(headers, slug, deps?)` → updates `last_checked_at`/`last_error`; `disconnectFnrh(headers, slug)` — deletes the row and sets the hotel's `PENDING` submissions to `BLOCKED` with `last_error 'SEM_CONEXAO'` in the same tx; audit `fnrh.disconnected` `{}`; `setFnrhAutoSubmit(headers, slug, { autoSubmit: boolean })`.
- `getFnrhConnectionView(headers, slug)` → `{ available; environment; status: 'NOT_CONNECTED' | 'CONNECTED' | 'NEEDS_RECONNECT'; userMasked; cpfLast4; autoSubmit; counters: { failed; blocked; imported; unmatched; ambiguous }; lastImportAt }` — never returns credentials.
- Actions in `configuracoes/fnrh/actions.ts`: `connectFnrhAction`, `testFnrhAction`, `disconnectFnrhAction`, `setFnrhAutoSubmitAction` (module entry with `role: 'front_desk'`, `permission: 'settings.manage'`, `denied: NO_SETTINGS`).
- Screen states and copy of §5.3.1 (not available without `FNRH_BASE_URL`; step-by-step when not connected; masked data, "Testar conexão", "Enviar sozinho no check-in", counters, "Desconectar"; warnings about new key invalidating the old one and the CPF sent as requester).
- Onboarding item `fnrh` "Conectar a ficha do governo", `optional: true`, `requiredTotal` stays 4.

- [ ] **Step 1: Failing tests:** invalid CPF → Zod error; fake 401 → the exact copy and no row; success → `user_enc` starts with `v1.`, `requester_cpf_last4 = '8909'`, audit metadata `{}`; view never contains the key; disconnect with a `PENDING` submission → row gone and submission `BLOCKED`/`SEM_CONEXAO`; front_desk refused for all four actions; onboarding shows `fnrh` as optional and `requiredTotal` 4.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS.
- [ ] **Step 5: Commit** `feat(fnrh): conexão do hotel com a ficha do governo e tela de configurações`.

### Task 20: Montagem do corpo enviado ao governo

**Files:**
- Create: `src/modules/fnrh/payload.ts`
- Test: `tests/unit/fnrh-payload.test.ts`

**Interfaces — Produces (§5.3.3 "Corpo do REGISTER", §5.4.4):**
- `interface FnrhGuestInput { guestId: string; name: string; birthDate: LocalDate; gender: string; cpf: string | null; documentType: string | null; documentNumber: string | null; nationalityCountry: string | null; residenceCountry: string | null; cityCode: string | null; uf: string | null; street: string | null; number: string | null; district: string | null; zip: string | null; email: string | null; phone: string | null; occupation: string | null; guardianDocument: string | null }` — plain (already decrypted) values; the loader is in Task 22.
- Consumes `guardianDocumentFor` from Task 5 (`src/modules/guests/guardian-document.ts`). Its rule (🟡 plan decision): `guardianGuest` present → its CPF (`'CPF'`) or, without CPF, its passport (`'PASSAPORTE'`), else null; otherwise `guardianDocument` whose digits pass `isValidCpf` → `'CPF'` (digits only); any other non-empty `guardianDocument` → `'PASSAPORTE'` (upper, no spaces); nothing → null. `fnrhReady` uses the same function: a minor is ready only when `guardianDocumentFor(...)` is not null.
- `toFnrhPessoa(guest: FnrhGuestInput, sensitive: { race; disability; disabilityType } | null, guardian: { documentNumber: string; documentType: 'CPF' | 'PASSAPORTE' } | null): FnrhPessoa` — fields of §5.4.4; document digits only; sensitive fields omitted when null; `cidade_id` as number from the 7-digit `cityCode` and `estado_id` only when `residenceCountry === 'BR'`.
- `buildRegisterBody(reservation: { code; channel; stays: { checkIn: LocalDate; checkOut: LocalDate }[]; checkedInAt: Date; checkedOutAt: Date | null; travelReason; transportMode; status }, guests: Array<{ isPrimary; pessoa: FnrhPessoa; birthDate: LocalDate }>): RegisterBody` — `numero_reserva = code`; min check-in / max check-out; counts by `isMinorOn(birthDate, data_entrada)`; `origem_reserva_id = 'OTA'` for `BOOKING`/`AIRBNB`, else `'MEIOHOSPEDAGEM'`; no `numero_reserva_ota`; `situacao_hospede` `CHECKIN_REALIZADO` or `CHECKOUT_REALIZADO` with `check_out_em` when `checkedOutAt`; `check_in_em` = `checkedInAt.toISOString()`.
- `eventTimeFallback(checkIn: LocalDate, timezone: string, checkInTime: string): Date` — for reservations checked in before the migration (no `checked_in_at`).

- [ ] **Step 1: Failing tests:** minor with `guardian` built by `guardianDocumentFor` → `responsavel` document with that type. Brazilian with CPF `123.456.789-09` → `documento_id { numero_documento: '12345678909', tipo_documento_id: 'CPF' }`, `contato.cidade_id: 3550308`, `estado_id: 'SP'`; foreigner with passport living in AR → no `cidade_id`/`estado_id`, `PaisResidencia_id 'AR'`; minor with guardian → guardian document present; sensitive null → no `raca_id` key at all; `SIM` + `FISICA` → both keys; two stays Jan 10–12 and Jan 12–15 → `data_entrada 2027-01-10`, `data_saida 2027-01-15`; 2 adults + 1 child aged 9 → 2 / 1; channel `BOOKING` → `OTA`; checked out → `CHECKOUT_REALIZADO` with `check_out_em`; `numero_reserva_ota` absent.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS.
- [ ] **Step 5: Commit** `feat(fnrh): montagem da hospedagem e da pessoa no formato da API`.

### Task 21: `reconcileFnrh` e os pontos que chamam

**Files:**
- Create: `src/modules/fnrh/enqueue.ts`
- Modify: `src/modules/reservations/lifecycle.ts` (`checkIn`/`checkOut` write `checkedInAt`/`checkedOutAt` and call it; check-in warning copy), `src/modules/guests/ficha.ts` (`writeFicha`), `src/modules/guests/companions.ts`, `src/modules/guests/sensitive.ts`, `src/modules/fnrh/connection.ts`, `reservas/[code]/lifecycle-form.tsx` / `page.tsx`
- Test: `tests/unit/fnrh-reconcile.test.ts`, `tests/integration/fnrh-reconcile.test.ts`

**Interfaces — Produces (§5.3.3):**
- `planFnrh(state: ReconcileState): ReconcilePlan` (pure, the six rules of §5.3.3) where `ReconcileState = { connection: 'NONE' | 'CONNECTED' | 'NEEDS_RECONNECT'; autoSubmit: boolean; manual: boolean; reservationStatus: ReservationStatus; rows: { key; operation; guestId: string | null; status }[]; guests: { guestId; excluded: boolean; ready: boolean; hospedeId: string | null; checkedOutAt: Date | null }[] }` and `ReconcilePlan = { upserts: { operation; guestId: string | null; status: 'PENDING' | 'BLOCKED'; lastError: string | null; resetAttempts: boolean }[]; blockPending: 'SEM_CONEXAO' | 'CONEXAO_RECUSADA' | null; cancelUnsent: boolean }`.
- `reconcileFnrh(tx, tenantId, reservationId, opts?: { manual?: boolean; now?: Date }): Promise<void>` — loads state (`reservationGuests`, `fnrhReady` with `loadFnrhDomains`), applies the plan by upsert on `idempotency_key = \`${reservationId}:${operation}:${guestId ?? '-'}\``; never calls the government.
- `fnrhBlockReason(rows): string | null` for the screen: `'Parada: falta a ficha de {primeiro nome}'`.
- Callers (same tx, after `recordAudit`): `checkIn`, `checkOut`, `writeFicha`, `addCompanion`/`removeCompanion`, `writeSensitive`/`deleteSensitive`, `connectFnrh`. Check-in warning becomes `'Ficha incompleta: o envio ao governo fica parado até completar'` and never blocks.

- [ ] **Step 1: Failing tests:** unit per rule — no connection + a PENDING row → `blockPending 'SEM_CONEXAO'` and no upsert; autoSubmit false, not manual, no rows → empty plan; `CONFIRMED` → empty; `CHECKED_IN`, all ready → `REGISTER PENDING`; one guest not ready → `REGISTER BLOCKED FICHA_INCOMPLETA`; excluded not-ready guest → `PENDING`; manual on `FAILED` REGISTER → `PENDING` with `resetAttempts`; REGISTER `SENT` + new companion ready → `ADD_GUEST PENDING`; `CHECKED_OUT` + REGISTER `SENT` + guest with `hospedeId` and no `checkedOutAt` → `CHECKOUT PENDING`; `CHECKED_OUT` without REGISTER → only `REGISTER`; REGISTER `CANCELLED` → `cancelUnsent`. Integration: check-in writes `checked_in_at = now` and one `REGISTER`; incomplete ficha → `BLOCKED`, saving the ficha → `PENDING`; same via a pre-check-in submitted after check-in; editing the ficha after REGISTER `SENT` (set by SQL) creates no row (Review Focus 4; the card text is asserted in Task 23); check-in with no connection → no row.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS (plus lifecycle, ficha, companions, sensitive).
- [ ] **Step 5: Commit** `feat(fnrh): regra única que decide os envios ao governo a partir do estado da reserva`.

### Task 22: Job `fnrh.submit`

**Files:**
- Create: `src/worker/jobs/fnrh-submit.ts`, `src/modules/fnrh/submit.ts`
- Modify: `src/worker/boss.ts`
- Test: `tests/integration/fnrh-submit.test.ts`, `tests/integration/worker.test.ts`

**Interfaces — Produces (§5.3.3):**
- `fnrhRetryDelayMs(attempts: number): number | null` → 1 min, 5 min, 15 min, 1 h, 6 h, 24 h, then `null`.
- `JobDeps` gains `fnrh?: FnrhClient | null`.
- `loadRegisterInput(tx: TenantTx, tenantId: string, reservationId: string): Promise<{ reservation: Parameters<typeof buildRegisterBody>[0]; guests: Array<{ guestId: string; isPrimary: boolean; excluded: boolean; birthDate: LocalDate; input: FnrhGuestInput; sensitive: { race; disability; disabilityType } | null; guardian: { documentNumber: string; documentType: 'CPF' | 'PASSAPORTE' } | null }>; hasSensitive: boolean }>` in `src/modules/fnrh/submit.ts` — the only place that opens `cpfEnc`, `documentNumberEnc`, `guardianDocumentEnc` (`openSecret`) and `guest_sensitive` (`openBound(..., 'sensitive', \`${tenantId}:${guestId}\`)`) for the FNRH; uses `reservationGuests` and resolves `guardianGuestId` to that guest's document via `guardianDocumentFor`; `hasSensitive` = any included guest has a `guest_sensitive` row. Runs inside the read transaction; the HTTP call happens after it.
- `runFnrhSubmit(deps, ownerDb = ownerQuery()): Promise<{ sent: number; failed: number; blocked: number }>` — runs regardless of subscription status; hotels from `select id from tenant` then `getFnrhAccess` per hotel (Global Constraint; everything else inside `withTenant`); `PROCESSING` rows with `updated_at` > 10 min → `PENDING`; per hotel with access, per reservation in creation order: re-check `fnrhReady` (not ready → `BLOCKED`); `ADD_GUEST`/`CHECKOUT` only when the reservation's `REGISTER` is `SENT`; mark `PROCESSING` in a tx; outside, call the client; write result in a new tx:
  - `REGISTER` ok → `SENT`, `sent_at`, `fnrh_id`, `reservation.fnrh_reserva_id`, each `reservation_guest.fnrh_hospede_id` (matched by document number, else by `is_principal`), `fnrh_checked_out_at` when sent as `CHECKOUT_REALIZADO`; then `reconcileFnrh` (creates `CHECKOUT` if check-out happened meanwhile).
  - `CONFLICT` → `findReservation` + `listReservationGuests`, store ids, `SENT`.
  - `ADD_GUEST` → `listReservationGuests` first (skip add if the document is already there), then `addGuest` + `checkinGuest(checkedInAt)` when needed.
  - `CHECKOUT` → `checkoutGuest(checkedOutAt)`, `fnrh_checked_out_at`.
  - `UNAVAILABLE`/network → retry with delay; `BAD_REQUEST` → `FAILED`, `last_error = error.detail`; `UNAUTHORIZED` → `markFnrhNeedsReconnect`, all hotel `PENDING` → `BLOCKED`/`CONEXAO_RECUSADA`, and `captureException(new Error('FNRH_UNAUTHORIZED'), { extra: { event: 'fnrh.submit', tenantId, code: 'FNRH_UNAUTHORIZED' } })` once per hotel per run (§7.4; nothing else in the event).
  - Audits (actor null): `fnrh.submitted` `{ submissionId, operation, hasSensitive }`, `fnrh.failed` `{ submissionId, operation, code }`.
  - Concurrency with `reconcileFnrh` (Task 21 review): the tx that marks `PROCESSING` and the tx that writes the result take `lockReservation` first (same lock as check-in, ficha, companions), and their `updateMany` is guarded by the status read (`where: { id, status: 'PENDING' }` / `status: 'PROCESSING'`); `reconcileFnrh` already guards its updates by the status it read, so neither side overwrites the other.
  - The principal's `reservation_guest` row: `reconcileFnrh` creates it when missing (reservations inserted by raw SQL) before any `REGISTER` exists, so the job always has a row to write `fnrh_hospede_id` to; if it is still missing, the job creates it (`is_primary`, `position 0`) before writing the id, never skips it.
- `QUEUES.fnrhSubmit = 'fnrh.submit'` cron `* * * * *`.

- [ ] **Step 1: Failing tests (FakeFnrh):** `loadRegisterInput` returns the decrypted CPF and document number, the guardian document of a minor linked by `guardianGuestId`, and `hasSensitive` true only when a `guest_sensitive` row exists; `UNAUTHORIZED` calls the Sentry stub once with `Error('FNRH_UNAUTHORIZED')` and extra exactly `{ event, tenantId, code }`; check-in → job → `SENT`, `fnrh_reserva_id` and both guests' `fnrh_hospede_id` set; excluded companion absent from `fake.callsTo('registerStay')[0]` body; check-out with REGISTER `SENT` → `CHECKOUT` sent with `checked_out_at` ISO; check-out before the first job run → one REGISTER with `CHECKOUT_REALIZADO`, no CHECKOUT row; check-out while REGISTER is `PROCESSING` → after `SENT` a `CHECKOUT` row exists; stuck `PROCESSING` 11 min → re-sent and the fake's `CONFLICT` path stores the same ids; `failNext('UNAVAILABLE')` → `PENDING`, attempts 1, `next_attempt_at` +1 min; 7th failure → `FAILED`; `failNext('BAD_REQUEST', 'FNRH_400_numero_documento')` → `FAILED` with that code; `UNAUTHORIZED` → connection `NEEDS_RECONNECT`, other PENDING `BLOCKED`, reconnect → `PENDING`; suspended hotel still sends; `hasSensitive: true` when the guest has a `guest_sensitive` row; cron asserted.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS.
- [ ] **Step 5: Commit** `feat(fnrh): envio das fichas ao governo pela fila com novas tentativas`.

### Task 23: Cartão FNRH na ficha, avisos em Hoje e E2E

**Files:**
- Create: `reservas/[code]/fnrh-card.tsx`, `src/modules/fnrh/view.ts`, `(hoje)/fnrh-alerts.tsx` (or a block in `calendar-alerts.tsx`), `tests/e2e/fnrh.spec.ts`
- Modify: `reservas/[code]/{page.tsx,actions.ts}`, `(hoje)/page.tsx`, `tests/integration/actions-auth.test.ts`, `tests/e2e/support/integrations-helper.ts` (command `run-fnrh-submit` with its own `FakeFnrh`)
- Test: `tests/integration/fnrh-actions.test.ts`

**Interfaces — Produces (§5.3.4):**
- `reservationFnrh(headers, slug, reservationId)` → `{ available; connected; canConfigure; guests: Array<{ guestId; firstName; statusText; lastSentAt; excluded }>; missingCompanions: number }` with the texts "Enviada", "Na fila", "Parada: ficha incompleta", "Parada: falta a ficha de {nome}", `'Erro: o governo recusou o {campo em palavras}'` (from `FNRH_400_<campo>` via a pt-BR map), "Enviada. Mudanças depois do envio não vão ao governo.", `'Faltam {N} acompanhantes na ficha'`; without connection `'Conecte a FNRH em Configurações para enviar sozinho'` (link only for `settings.manage`).
- Actions: `submitFnrhAction({ reservationId })` (`frontdesk.operate`, `allowWhenSuspended`, `reconcileFnrh({ manual: true })`, audit `fnrh.resubmitted`), `resubmitFnrhAction({ submissionId })` (`FAILED` → `PENDING`, attempts 0), `cancelFnrhSubmissionAction({ submissionId, reason })` (`reservations.write`, reason 3–200, `CANCELLED`, audit `fnrh.cancelled`, then `reconcileFnrh` in the same tx so rule 6 cancels the reservation's unsent rows when the cancelled row is the `REGISTER`), `excludeFnrhGuestAction({ reservationId, guestId, reason })` (`reservations.write`, primary refused, sets `fnrh_excluded_at/reason`, `reconcileFnrh`, audit `fnrh.guest_excluded`). All four in `FRONT_DESK_ALLOWED` (🟡 the Recepção has `reservations.write`; the refusal of all four is tested with the Limpeza, message `NO_PERMISSION`, by the `reservas/[code]` module loop).
- `fnrhAlerts(headers, slug)` → `{ blocked; failed; reservations: { code; guestName }[]; needsReconnect: boolean }` for the Hoje block "Fichas do governo" under `can(role, 'reservations.write')` (retention warning added in Task 25).

- [ ] **Step 1: Failing tests:** `submitFnrhAction` reactivates a `CANCELLED` REGISTER; `resubmitFnrhAction` on `SENT` → refused; `cancelFnrhSubmissionAction` on a `FAILED` REGISTER → an `ADD_GUEST` `PENDING` of the same reservation becomes `CANCELLED`; housekeeping refused for the four actions (actions-auth); excluding the primary → refused; excluding a not-ready companion turns a `BLOCKED` REGISTER into `PENDING`; Hoje loader counts one `BLOCKED` and one `FAILED`; status text for `FNRH_400_numero_documento` is `'Erro: o governo recusou o número do documento'`; a guest whose REGISTER is `SENT` and whose ficha changed after `sent_at` shows `'Enviada. Mudanças depois do envio não vão ao governo.'` (Review Focus 4).
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS.
- [ ] **Step 5: E2E** `tests/e2e/fnrh.spec.ts`: owner opens Configurações → Ficha do governo, fills user, key and CPF `529.982.247-25`, "Conectar" → toast and "Conectado"; desk reservation with complete ficha → check-in → card shows "Na fila" → helper `run-fnrh-submit` → reload shows "Enviada"; `expectMobileFriendly` on the settings page and the card. With no dev server: `npx playwright test tests/e2e/fnrh.spec.ts` → PASS.
- [ ] **Step 6: Commit** `feat(fnrh): cartão da ficha do governo na reserva e avisos em Hoje`.

### Task 24: Atualização dos domínios e importação dos pré-check-ins do gov.br

**Files:**
- Create: `src/worker/jobs/fnrh-domains-refresh.ts`, `src/worker/jobs/fnrh-import-precheckins.ts`, `src/modules/fnrh/import.ts`
- Modify: `src/worker/boss.ts`
- Test: `tests/unit/fnrh-import-parse.test.ts`, `tests/integration/fnrh-domains-refresh.test.ts`, `tests/integration/fnrh-import.test.ts`, `tests/integration/worker.test.ts`

**Interfaces — Produces (§5.3.5, §5.3.6, §5.4.1):**
- `runFnrhDomainsRefresh(deps, ownerDb = ownerQuery()): Promise<{ upserted: number; deactivated: number }>` — hotels from `select id from tenant`, credential (`getFnrhAccess`) of the first connected hotel by id, next one on error; per domain upsert via the owner connection (`fnrh_domain` is not writable by the app), `active = false` for codes that disappeared (never delete); when a code becomes active again, `reconcileFnrh` for reservations with `BLOCKED`/`FICHA_INCOMPLETA` rows. Cron `0 5 * * *`, `QUEUES.fnrhDomainsRefresh = 'fnrh.domains-refresh'`.
- `precheckinToFicha(p: FnrhPrecheckin): Partial<FichaData>` (pure) — maps person and contact fields; drops `raca_id`, `deficiencia_id`, `tipo_deficiencia_id`.
- `runFnrhImportPrecheckins(deps, ownerDb = ownerQuery()): Promise<{ imported: number; unmatched: number; ambiguous: number }>` — hotels from `select id from tenant`, per hotel with `getFnrhAccess` not null (reads inside `withTenant`): `listPrecheckins({ from: today, to: today + 7, linked: false })`; match by `cpfLookup`/`passportLookup` against guests of `CONFIRMED` reservations with check-in in the window (via `reservationGuests`); one match → `writeFicha(..., { onlyEmpty: true })`, audit `guest.fnrh_precheckin_imported` `{ guestId, fields }`; several → ambiguous; none → unmatched; stores the run counts on `fnrh_connection.last_import_*`; never stores `hospede_id`. Cron `*/30 * * * *`, `QUEUES.fnrhImportPrecheckins = 'fnrh.import-precheckins'`.

- [ ] **Step 1: Failing tests:** parse output has no key containing `raca`/`deficiencia`; refresh with a fake domain list lacking `BICICLETA` → that row `active = false`, not deleted, others `fetched_at` updated; app role cannot run the upsert (job uses owner); import: guest with CPF matching → empty `street` filled, existing `email` untouched, audit fields list; same CPF on two reservations → ambiguous 1, nothing written; unknown CPF → unmatched 1; counters on `fnrh_connection`; hotel without connection skipped; both crons asserted.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS.
- [ ] **Step 5: Commit** `feat(fnrh): domínios atualizados pela API e pré-check-ins do gov.br preenchendo a ficha`.

### Task 25: Retenção automática e LGPD com a FNRH

**Files:**
- Modify: `src/worker/jobs/guests-retention.ts`, `src/modules/guests/lgpd.ts`, `src/modules/settings/settings.ts`, `configuracoes/{actions.ts,settings-form.tsx}`, `src/modules/fnrh/view.ts` + Hoje block
- Test: `tests/integration/guests-retention.test.ts`, `tests/integration/lgpd.test.ts`

**Interfaces — Produces (§5.6):**
- `TenantSettings.autoAnonymizeYears` int 1–20 or null (default null), edited in the "Privacidade" section through `updatePrivacySettingsAction`.
- FNRH checks here and in `anonymizeGuests` are **by `reservation_id` of the affected reservations** (the set of Task 10, through `reservation_guest`), never by `guest_id`: the `REGISTER` row has `guest_id` null.
- `runGuestsRetention` adds: guests whose reservations all ended more than `autoAnonymizeYears` ago → the `FAILED`/`BLOCKED` submissions of those reservations (REGISTER included) `CANCELLED` with `last_error 'RETENCAO'` (audit `fnrh.cancelled` actor null), then `anonymizeGuestsCore(..., { actorUserId: null, reason: 'RETENTION' })`; guests with `PENDING`/`PROCESSING` submissions are skipped until the next day.
- `anonymizeGuests` (manual) refuses with `'Espere o envio ao governo terminar ou marque "Não enviar".'` when any affected reservation has submissions `PENDING`, `PROCESSING`, `BLOCKED` or `FAILED`; `SENT` rows and `fnrh_hospede_id` stay after anonymization.
- Export adds `fnrh: { operation, status, sentAt, fnrhHospedeId }[]`.
- `fnrhAlerts` adds `retentionSoon: { code }[]` — reservations whose `FAILED`/`BLOCKED` rows will be cancelled by retention within 30 days; Hoje shows them.

- [ ] **Step 1: Failing tests:** `autoAnonymizeYears: 2`, reservation ended 2 years + 1 day ago with a `BLOCKED` submission → submission `CANCELLED` `RETENCAO`, guest anonymized, audit `guest.anonymized` with `reason: 'RETENTION'`; ended 1 year ago → untouched; with a `PENDING` submission → skipped; manual anonymize with a `FAILED` submission → refused with the exact copy; a `FAILED` REGISTER (`guest_id` null) blocks the manual anonymization of a companion of that reservation and is cancelled (`RETENCAO`) by the retention; a companion of the reservation is anonymized by retention together with the primary; with only `SENT` → ok and `fnrh_hospede_id` still set; export lists the `fnrh` block; Hoje lists the reservation 20 days before the deadline.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS.
- [ ] **Step 5: Commit** `feat(lgpd): anonimização automática por prazo respeitando o envio ao governo`.

---

## Frente 4: textos, deploy, documentação e gate

### Task 26: Privacidade, landing e rotas fora do Sentry

**Files:**
- Modify: `src/app/(public)/privacidade/page.tsx`, `src/modules/booking/consent.ts` (`CONSENT_VERSION = '2026-12-22'`), `src/app/(public)/page.tsx`
- Test: `tests/unit/sentry-scrub.test.ts`, `tests/unit/landing-pricing.test.ts` (or the landing test that pins the copy)

**Interfaces:** none new.

- [ ] **Step 1: Regression test (passes on the first run, no implementation expected):** scrub of events whose URL is `/pre-checkin/<token>/documentos`, `/<slug>/reservas/<code>/documentos/<uuid>` and `/api/webhooks/whatsapp` → `router_path`/transaction contains neither the token nor the UUID (`scrubEvent` already uses the route pattern; the exception-message cleanup is Task 3). If it fails, fix `scrubEvent` in this task. **Failing test:** the landing no longer renders `'O WhatsApp oficial chega em breve'`.
- [ ] **Step 2:** Landing test FAIL. **Step 3:** Privacy page section 6 lists Meta/WhatsApp, Resend, Oracle Cloud (servidor do piloto) and "Cloudflare R2, quando ligado"; one line on international transfer (LGPD art. 33); FNRH (SERPRO/MTur) as legal obligation (art. 7º, II), sensitive data only with consent; the hotel's responsible CPF sent as requester; text version bumped. Landing copy depends on `whatsappConfigured()`/`fnrhAvailable()` (neutral sentence when off). **Step 4:** PASS.
- [ ] **Step 5: Commit** `docs(privacidade): operadores, envio ao governo e WhatsApp no aviso de privacidade`.

### Task 27: Deploy, envs, scripts de smoke, docs e checklist de sandbox

**Files:**
- Modify: `.env.example`, `deploy/oracle/docker-compose.yml`, `Dockerfile`, `deploy/oracle/backup.sh` (header with the crontab line), `.railway/railway.ts`, `src/worker/index.ts` (start message lists every queue), `README.md`, `AGENTS.md`, `package.json` (`wa:smoke`, `fnrh:smoke`)
- Create: `scripts/wa-smoke.ts`, `scripts/fnrh-smoke.ts`, `docs/superpowers/checklists/2026-12-22-fase-5b-sandbox.md`

**Interfaces:** none new.

- [ ] **Step 1:** `.env.example`: labels "Fase 4"/"Fase 5" → "Fase 5B"; remove `FNRH_BASE_URL=https://example.invalid/fnrh` (commented examples with the homologação and produção URLs of §7.1); add every var of §7.1 with a one-line comment; note that `PAYMENTS_ENCRYPTION_KEY` also seals documents, sensitive data, credentials and messages (name kept as documented debt).
- [ ] **Step 2:** Oracle: named volume `uploads` mounted at `/data/uploads` in `web` and `worker`; `Dockerfile` creates `/data/uploads` owned by `node` before `USER node`; `.env` of the pilot gets `STORAGE_DRIVER=disk` (documented). `backup.sh` gains `--with-uploads` (only the cron passes it): `docker run --rm -v <real volume name from docker volume ls>:/data/uploads:ro -v "$dir":/out busybox tar -cf /out/phzm-uploads-$(date +%F-%H%M).tar -C /data uploads || echo "backup dos uploads falhou"`; retention `-mtime +14` for both `phzm-*.sql.gz` and `phzm-uploads-*.tar`; header comment repeats that nothing is readable without `PAYMENTS_ENCRYPTION_KEY` and off-server copy is manual. `auto-deploy.sh` keeps calling it without the flag. The pilot's crontab lives on the VM, not in the repo: the exact line `30 3 * * * bash /opt/phzm/deploy/oracle/backup.sh --with-uploads` goes in the `backup.sh` header, in the README deploy section (Step 6) and as a checkbox in the sandbox checklist (Step 5).
- [ ] **Step 3:** `.railway/railway.ts`: every new var as `preserve()` on `web` and `${{web.X}}` on `worker`; `STORAGE_DRIVER` documented as `s3` there.
- [ ] **Step 4:** `scripts/wa-smoke.ts` (`pnpm wa:smoke <E.164>`: sends `reserva_confirmada` with fixed params through `HttpWhatsAppClient`, prints only the `wamid`) and `scripts/fnrh-smoke.ts` (`pnpm fnrh:smoke`: reads user/key/CPF from prompt-free env vars `FNRH_SMOKE_USER`, `FNRH_SMOKE_KEY`, `FNRH_SMOKE_CPF`, runs `testAccess` and `listDomain` for every domain, prints counts only), both refusing to run when `FNRH_BASE_URL` points to production unless `--producao`.
- [ ] **Step 5:** Checklist `docs/superpowers/checklists/2026-12-22-fase-5b-sandbox.md` with the items of §7.6 and §8.4, one checkbox each, including: "trocar o cron do piloto para `30 3 * * * bash /opt/phzm/deploy/oracle/backup.sh --with-uploads` e conferir no dia seguinte que um `phzm-uploads-*.tar` apareceu"; the non-superuser migration test of Task 1 if it was skipped in CI; each 🟡 **a validar** of §4, §5.3.1, §5.3.2, §5.3.3, §5.4.2, §5.4.4 with "resultado:" blank; Meta `from` with/without ninth digit; upload from iPhone and Android; PDF download on both; backup tar + restore; and "registrar o resultado na seção 'Decisões depois da homologação' da spec".
- [ ] **Step 6:** README: Fase 5B section (deploy part with the crontab line above), env table updated (no more "Futura (Fase 5B) … Ainda não são lidas"), jobs table with the seven new crons. AGENTS.md "Onde o projeto está": 5B pronta (with the sandbox checklist pending), próxima 6B.
- [ ] **Step 7:** `pnpm format:check && pnpm lint && pnpm typecheck` → clean; `bash -n deploy/oracle/backup.sh` → ok; `docker compose -f deploy/oracle/docker-compose.yml config` → valid (if Docker is available).
- [ ] **Step 8: Commit** `chore(deploy): volume de documentos, backup dos uploads e envs da Fase 5B` and `docs: Fase 5B no README, no AGENTS.md e checklist de sandbox`.

### Task 28: Gate final

**Files:** none new (fixes only).

- [ ] **Step 1:** With the dev server stopped, run one at a time: `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm vitest run --project unit --maxWorkers=1`, `pnpm vitest run --project integration --maxWorkers=1`, `pnpm db:drift`, `pnpm build`, `pnpm worker:build`, `npx playwright test`, then `npx playwright test tests/e2e/ical.spec.ts --repeat-each=5`.
- [ ] **Step 2:** Expected: all green, `ical.spec.ts` 5/5. Fix any failure with a focused commit (`fix(<escopo>): ...`).
- [ ] **Step 3:** `git fetch origin && git merge origin/main`, resolve, re-run Step 1.
- [ ] **Step 4:** Open the PR to `main` with the summary of the four fronts and the link to the sandbox checklist.
