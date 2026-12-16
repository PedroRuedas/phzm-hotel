# Fase 5A: operação do hotel, Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A recepção lança consumos na conta, o check-out exige saldo zero (ou pendência do gerente) e suja os quartos, a Limpeza opera a Governança no celular, o Dono/Gerente vê indicadores, o hóspede preenche a ficha FNRH por link e o hotel exporta/anonimiza dados de hóspede.

**Architecture:**
- One balance rule: `src/modules/reservations/balance.ts` replaces the three current calculations (`reservationBalance`, `reservationBalances`, `recordDeskPayment`'s `overpaid`).
- New modules: `reservations/charges.ts` (folio items), `housekeeping/`, `dashboard/kpis.ts` (pure) + `dashboard/load.ts`, `guests/` (ficha, pré-check-in, LGPD). Pages follow the existing `[tenantSlug]/<segment>` pattern with `actions.ts`.
- One Prisma migration (Task 1) for every schema change of the phase, plus the `SECURITY DEFINER` pre-check-in lookup.

**Tech Stack:** Next.js 16 (read `node_modules/next/dist/docs/` before route/action code), Prisma 7 + Postgres RLS, Zod 4, Vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-16-fase-5a-operacao-design.md` (+ §9.7–9.9, §11, §12 of `docs/superpowers/specs/2026-12-01-phzm-hotel-design.md`).

## Global Constraints

- Money in integer centavos; stay dates are `LocalDate` in the hotel timezone; injectable `now` (no bare `new Date()` in modules).
- Every new table: `tenant_id`, composite tenant FKs, RLS ENABLE + FORCE with the same policy as the others; every query passes `tenantId` and runs in `withTenant`.
- Permissions only from `src/server/auth/permissions.ts`: lançar consumo `frontdesk.operate`; estornar item `reservations.write`; pendência e devolver crédito `refunds.approve`; governança `housekeeping.update`; indicadores `finance.view`; ficha `frontdesk.operate`; exportar/anonimizar `guests.export_delete`. No new roles.
- Every new `actions.ts` is registered in `tests/integration/actions-auth.test.ts` with a refusal test (observation 0049); the public pre-check-in route has rate limit by IP and by token.
- Personal data never in audit metadata or logs (audit lists changed field names only); the Limpeza never sees guest names.
- Document numbers sealed with `sealSecret` like `cpfEnc`.
- Copy in pt-BR, warm tone; 44 px targets; no horizontal scroll (`expectMobileFriendly`); status never by colour alone; each new page gets a `loading.tsx` skeleton like the other tabs.
- No destructive migration; new columns nullable or defaulted; `payment.approved_at` backfilled from `created_at`.
- Tests never against dev Postgres 54320; never `prisma migrate reset`; Playwright on its own port (3100, or 3101+ if another session runs E2E). After the migration, `pnpm db:drift` clean (needs database `phzm_shadow`).
- Git: explicit pathspecs; messages `tipo(escopo): ...` in Portuguese ending with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **A voided folio item** must leave the balance, the dashboard "Consumos" and the export; voiding twice is refused. Test in Task 2.
2. **Payment that settles the pending balance after check-out** → `pendingBalance` cleared to null in the same transaction. Test in Task 3.
3. **Early check-out with "não cobrar"** of a reservation whose old rows use the short `{price}` breakdown → removes exactly the cut nights' prices, total never negative. Test in Task 3.
4. **Pre-check-in token of hotel A / expired / already submitted** → 404 identical for unknown and expired; submitted shows "Recebido" and a second POST is refused. Test in Task 9.
5. **Anonymize a guest whose other (marked) row has an active reservation** → whole request refused, nothing changed. Test in Task 10.

---

### Task 1: Migração única da Fase 5A

**Files:**
- Modify: `prisma/schema.prisma`
- Create: `prisma/migrations/<timestamp>_fase5a_operacao/migration.sql`
- Test: `tests/integration/rls.test.ts` (or the existing RLS coverage file: add the three new tables to its table list)

**Interfaces — Produces (Prisma models):**
- `FolioItem { id, tenantId, reservationId, stayId?, description, quantity, unitPrice, amount, createdBy, createdAt, voidedAt?, voidedBy?, voidReason? }` → `folio_item`, index `(tenant_id, reservation_id)`.
- `enum HousekeepingSource { MANUAL CHECKOUT }`; `HousekeepingEvent { id, tenantId, roomId, from HousekeepingStatus, to HousekeepingStatus, reason?, source, actorUserId?, createdAt }` → `housekeeping_event`, index `(tenant_id, room_id, created_at)`.
- `PreCheckin { id, tenantId, reservationId @unique, tokenHash @unique, expiresAt, submittedAt?, consentVersion?, createdAt }` → `pre_checkin`.
- `Guest` + nullable: `socialName, nationalityType, nationalityCountry, residenceCountry, gender, birthDate (@db.Date), documentType, documentNumberEnc, zipCode, street, number, complement, district, cityCode, cityName, state, guardianDocumentEnc, anonymizedAt`.
- `Reservation` + nullable: `travelReason, transportMode, pendingBalance Int?, pendingReason`.
- `Payment.approvedAt DateTime? @db.Timestamptz(3)`; SQL backfill `UPDATE payment SET approved_at = created_at WHERE status IN ('APPROVED','REFUNDED')`.
- SQL function `public.precheckin_lookup(p_hash text) RETURNS TABLE (tenant_id uuid, reservation_id uuid, expires_at timestamptz, submitted_at timestamptz)`, `SECURITY DEFINER`, same pattern as `ical_export_lookup` (owner SELECT policy, `REVOKE ALL FROM PUBLIC`, `GRANT EXECUTE TO phzm_app`).

- [ ] **Step 1:** Add the three tables to the RLS test list (a session of tenant B sees zero rows of tenant A, insert with another tenant id is refused). Run → FAIL (tables missing).
- [ ] **Step 2:** Edit the schema, create the migration with `prisma migrate dev --create-only`, append RLS, backfill and the lookup function to the SQL, apply.
- [ ] **Step 3:** `pnpm test tests/integration/rls.test.ts` → PASS; `pnpm db:drift` → clean; `pnpm typecheck` → clean.
- [ ] **Step 4: Commit** `feat(db): tabelas e colunas da Fase 5A (conta, governança, pré-check-in, ficha FNRH)`.

### Task 2: Regra única de saldo e consumos na conta

**Files:**
- Create: `src/modules/reservations/balance.ts`, `src/modules/reservations/charges.ts`, `tests/integration/charges.test.ts`, `tests/unit/balance.test.ts`
- Modify: `src/modules/reservations/payments.ts` (remove `reservationBalance(s)` bodies; re-export from `balance.ts` or update callers), `src/modules/reservations/folio.ts` (expose items in `ReservationFolio`), `src/app/(app)/[tenantSlug]/reservas/[code]/` (new `charges-section.tsx`, actions), `tests/integration/actions-auth.test.ts`

**Interfaces — Produces:**
- `interface Balance { total: number; extras: number; paid: number; balance: number }`
- `reservationBalance(tx, tenantId, reservationId): Promise<Balance>`; `reservationBalances(tx, tenantId, reservations: ReadonlyArray<{id; total}>): Promise<Map<string, Balance>>` — one query for extras (`groupBy reservationId` where `voidedAt: null`), `paidByReservation` reused. `balance = total + extras − paid`.
- `addFolioItem(headers, tenantSlug, input: { reservationId; description; quantity; unitPrice; stayId? }, options?): Promise<{ itemId }>` — `frontdesk.operate`, reservation `CONFIRMED|CHECKED_IN` else `InvalidTransitionError`; Zod: description trim 1–80, quantity int 1–99, unitPrice int 1–10_000_000; audit `folio.item_added`.
- `voidFolioItem(headers, tenantSlug, input: { itemId; reason }): Promise<void>` — `reservations.write`, reason 3–200, already voided → `InvalidTransitionError`; audit `folio.item_voided`.
- `recentChargeDescriptions(tx, tenantId): Promise<string[]>` — last 10 distinct.
- Actions `addFolioItemAction`, `voidFolioItemAction` in `reservas/[code]/actions.ts`.

- [ ] **Step 1: Failing tests:** unit `balance = total + extras − paid` with refunds and voided item excluded; integration: add 2 items (R$ 12,00 × 2, R$ 30,00) → `extras = 5400`; void one → `extras = 2400`; void again → refused; front_desk void → `UnauthorizedError`; housekeeping add → `UnauthorizedError`; item on `CHECKED_OUT` → refused; `recordDeskPayment` returns `overpaid` true only when `paid > total + extras`; map/list balances equal the single-reservation balance for the same reservation.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement `balance.ts`, `charges.ts`; switch `recordDeskPayment`, `map-view.ts`, reservation list and ficha to `Balance`; "Conta" section on the ficha (diárias por estadia, consumos com "Estornar", pagamentos, saldo; "Lançar consumo" form with description datalist from `recentChargeDescriptions`).
- [ ] **Step 4:** `pnpm test` → PASS; `pnpm typecheck && pnpm lint` → clean.
- [ ] **Step 5: Commit** `feat(conta): consumos na conta da estadia e saldo único com extras`.

### Task 3: Check-out com saldo, pendência, saída antecipada e quarto sujo

**Files:**
- Modify: `src/modules/reservations/lifecycle.ts`, `src/modules/reservations/payments.ts` (clear pendência), `reservas/[code]/lifecycle-form.tsx`, `reservas/[code]/actions.ts`, reservation list filter "Com pendência"
- Test: `tests/unit/lifecycle.test.ts`, `tests/integration/lifecycle.test.ts`

**Interfaces:**
- Consumes: `reservationBalance` (Task 2), `HousekeepingEvent` (Task 1).
- Produces: `LifecycleFacts` gains `balance: number`; `checkOutBlocker(f)` returns `InvalidTransitionError` with message `Falta receber R$ X. Registre o pagamento ou peça ao gerente para liberar como pendência.` (X via `formatMoney`) when `f.balance > 0` and no pendência. `checkOut(headers, slug, { reservationId, pendingReason?, chargeUnusedNights?: boolean /* default true */ }, options)` → `{ early: boolean; pending: number | null; removedAmount: number }`. `pendingReason` (3–200) requires `refunds.approve` else `UnauthorizedError`. `markRoomsDirty(tx, { tenantId, roomIds, actorUserId, source: 'CHECKOUT' })` exported from `src/modules/housekeeping/status.ts` (create file here; Task 6 extends it).
- Early with `chargeUnusedNights: false`: remove cut nights from `Stay.priceBreakdown` (both JSON formats, reuse folio.ts' reader), lower `Stay.total` and `Reservation.total` by the same sum, audit `removedAmount`.

- [ ] **Step 1: Failing tests:** blocker with balance 1 → message contains "Falta receber R$ 0,01"; balance 0 or negative → null. Integration: front_desk check-out with balance → refused; front_desk with `pendingReason` → `UnauthorizedError`; manager with `pendingReason` → CHECKED_OUT, `pendingBalance` = balance; later desk payment of the full amount → `pendingBalance` null; check-out sets every room of the last night `DIRTY` with an event `source CHECKOUT`; early check-out on day 2 of 4 with `chargeUnusedNights:false` on a legacy `{price}` stay → total drops by exactly nights 3–4; with default → total unchanged and blocker counts the unused nights.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement; the form shows the balance, the "Cobrar as noites não usadas?" choice only when early, and the pendência field only for `refunds.approve`. Negative balance shows "Hóspede tem R$ X a receber de volta".
- [ ] **Step 4:** `pnpm test` → PASS.
- [ ] **Step 5: Commit** `feat(check-out): exige saldo zero, pendência do gerente, saída antecipada e quarto sujo`.

### Task 4: Devolver crédito

**Files:**
- Modify: `src/modules/reservations/refunds.ts`, `reservas/[code]/actions.ts`, `reservas/[code]/payments-section.tsx`
- Test: `tests/integration/credit-refund.test.ts`

**Interfaces — Produces:** `creditRefundCeiling(balance: Balance): number` = `max(0, paid − (total + extras))`; `refundCredit(headers, slug, { reservationId, amount, method?, sourcePaymentId? }, options: RefundOptions)` → `{ paymentId }`, `refunds.approve`, status `CHECKED_IN|CHECKED_OUT` else `InvalidTransitionError`, amount > ceiling → `RefundExceedsPaidError`; delegates to `recordRefund` (MP when source is `PIX_MP`, else manual); audit `reservation.credit_refunded`. Action `refundCreditAction`.

- [ ] **Step 1: Failing tests:** paid 50000, total 40000, extras 2000 → ceiling 8000; refund 8001 → refused; 8000 manual → balance 0; front_desk → `UnauthorizedError`; `CONFIRMED` reservation → refused; MP source uses the fake MP like the 3B tests.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement + "Devolver crédito" button next to the negative-balance notice. **Step 4:** `pnpm test` → PASS.
- [ ] **Step 5: Commit** `feat(reembolso): devolver crédito do hóspede que pagou a mais`.

### Task 5: `approvedAt` em todo caminho de aprovação

**Files:**
- Modify: `src/modules/payments/pix.ts`, `src/modules/payments/sync.ts`, `src/modules/payments/refund-mp.ts`, `src/modules/reservations/deposit.ts`, `src/modules/reservations/payments.ts`, `src/modules/reservations/refunds.ts`
- Test: `tests/integration/approved-at.test.ts`

- [ ] **Step 1: Failing test:** for each path (desk payment, `confirmDeposit`, MP sync approve, orphan Pix, manual refund, MP refund settle) the resulting `APPROVED` row has `approvedAt` equal to the injected `now`. Also grep guard: a unit test reading `src/modules/**/*.ts` asserts every `status: 'APPROVED'` write sits in an object that also sets `approvedAt`.
- [ ] **Step 2:** FAIL. **Step 3:** Set `approvedAt: now` on each path. **Step 4:** PASS.
- [ ] **Step 5: Commit** `feat(pagamentos): data de aprovação em todo pagamento e estorno`.

### Task 6: Governança

**Files:**
- Modify: `src/modules/housekeeping/status.ts`, `_shell/nav-items.ts` (`governanca.available = true`; role `housekeeping` lands on `/governanca` and sees only it), login redirect
- Create: `src/app/(app)/[tenantSlug]/governanca/{page.tsx,loading.tsx,actions.ts,room-status-list.tsx}`
- Test: `tests/unit/housekeeping.test.ts`, `tests/integration/housekeeping.test.ts`

**Interfaces — Produces:** `nextStatus(s)`: DIRTY→CLEANING→CLEAN; `previousStatus(s)`: reverse; `setRoomStatus(headers, slug, { roomId, to, reason? })` — `housekeeping.update`; `to = MAINTENANCE` requires reason 3–120; from MAINTENANCE only to DIRTY; writes `HousekeepingEvent source MANUAL`. `housekeepingBoard(headers, slug, now)` → `{ groups: Record<HousekeepingStatus, { roomId; name; floor; leavesToday: boolean; arrivesToday: boolean }[]> }` (no guest data). Action `setRoomStatusAction`. Client polls with `router.refresh()` every 15 s while `document.visibilityState === 'visible'`.

- [ ] **Step 1: Failing tests:** transitions table; MAINTENANCE without reason → refused; MAINTENANCE→CLEAN → refused; housekeeping user allowed; board marks a room leaving today and one arriving today in hotel tz; board payload JSON contains no guest name.
- [ ] **Step 2:** FAIL. **Step 3:** Implement page (groups Sujo/Limpando/Limpo/Manutenção, one big button per room, "voltar" link, MAINTENANCE dialog with the note "não tira o quarto da venda" and "Bloquear no mapa" for `reservations.write`). **Step 4:** PASS.
- [ ] **Step 5: Commit** `feat(governanca): tela da limpeza com status dos quartos e histórico`.

### Task 7: Indicadores (dashboard)

**Files:**
- Create: `src/modules/dashboard/kpis.ts`, `src/modules/dashboard/load.ts`, `src/app/(app)/[tenantSlug]/indicadores/{page.tsx,loading.tsx,period-picker.tsx}`, `tests/unit/kpis.test.ts`, `tests/integration/dashboard-load.test.ts`
- Modify: `_shell/nav-items.ts` (entry "Indicadores", `finance.view`)

**Interfaces — Produces:**
- `interface KpiDataset { from: LocalDate; to: LocalDate /* exclusive */; activeRooms: number; maintenanceNights: number; externalNights: number; soldNights: { date: LocalDate; amount: number; channel: ReservationChannel; reservationId: string }[]; extras: { date: LocalDate; amount: number }[]; cash: { amount: number; isRefund: boolean }[] }`
- `computeKpis(d): { availableNights; soldNights; externalNights; occupancy /* (sold+external)/available, 0 when available=0 */; adr /* rooms revenue / sold, 0 when 0 */; revpar; roomsRevenue; extrasRevenue; cashIn; byChannel: { channel; reservations; revenue }[]; occupancyByDay: { date; pct }[] }`
- `loadKpiDataset(headers, slug, { from, to }, now)` — `finance.view`; sold nights from `priceBreakdown` of stays in `CONFIRMED|CHECKED_IN|CHECKED_OUT`, plus `NO_SHOW` stays whose reservation has paid > 0; cash by `approvedAt` in [from 00:00, to 00:00) hotel tz; period max 366 days else `ZodError`.
- Arrivals/departures today reuse the "Hoje" query.

- [ ] **Step 1: Failing unit test with fixed dataset:** 10 rooms, 30 days, 20 maintenance nights → available 280; 140 sold nights totalling R$ 28.000,00 and 14 external → occupancy 0.55, ADR 20000, RevPAR 10000; extras 3000 separate; cash 50000 − refund 5000 = 45000; zero-available period → all ratios 0.
- [ ] **Step 2:** Integration: NO_SHOW with retained deposit counts, without payment doesn't; payment approved before `from` excluded; housekeeping/front_desk → `UnauthorizedError`. FAIL.
- [ ] **Step 3:** Implement; cards on top, per-day occupancy bars in CSS, channel table; external nights labelled "Canais externos (sem receita conhecida)". **Step 4:** PASS.
- [ ] **Step 5: Commit** `feat(indicadores): ocupação, ADR, RevPAR, faturamento e canais por período`.

### Task 8: Ficha do hóspede (formato FNRH) na recepção

**Files:**
- Create: `src/modules/guests/fnrh-domains.ts`, `src/modules/guests/ficha.ts`, `scripts/build-ibge-cities.ts`, `public/data/ibge-municipios.json` (generated, committed), `reservas/[code]/guest-ficha-form.tsx`
- Test: `tests/unit/ficha.test.ts`, `tests/integration/ficha.test.ts`

**Interfaces — Produces:**
- `FNRH_DOMAINS_VERSION = '2026-01-28'`; `GENDERS`, `DOCUMENT_TYPES`, `TRAVEL_REASONS`, `TRANSPORT_MODES` as `{ code: string; label: string }[]` from the API v2 manual.
- `fichaSchema` (Zod) shared by recepção and pré-check-in; required: name, nationalityType, birthDate, gender, documentType + number (CPF when BRASILEIRO), phone or email, residence country; address + IBGE city when Brazilian resident; guardian document when age < 18 at check-in; travelReason, transportMode.
- `fichaStatus(guest, reservation, checkInDate): { complete: boolean; missing: string[] /* field labels in pt-BR */ }`.
- `saveFicha(headers, slug, { reservationId, data })` — `frontdesk.operate`, seals document numbers, audit `guest.ficha_updated` with `{ fields: string[] }` only. Action `saveFichaAction`.
- Check-in shows "Ficha incompleta: faltam N dados" as a warning; never blocks.

- [ ] **Step 1: Failing tests:** minor without guardian → missing contains "Documento do responsável"; foreigner without CPF → complete; audit metadata has no value of any field; document number stored sealed (not equal to plain).
- [ ] **Step 2:** FAIL. **Step 3:** Implement (city search loads the JSON only in the form). **Step 4:** PASS.
- [ ] **Step 5: Commit** `feat(ficha): ficha do hóspede no formato da FNRH`.

### Task 9: Pré-check-in por link

**Files:**
- Create: `src/modules/guests/precheckin.ts`, `src/app/pre-checkin/[token]/{page.tsx,actions.ts,precheckin-form.tsx}`, `reservas/[code]/precheckin-card.tsx`
- Test: `tests/integration/precheckin.test.ts`

**Interfaces — Produces:** `PRECHECKIN_CONSENT_VERSION = '2026-12-16'`; `issuePrecheckinLink(headers, slug, { reservationId }, now)` → `{ url }` (32 random bytes base64url, stores sha256; re-issuing rotates; `expiresAt` = last checkout + 1 day, end of day hotel tz); `findPrecheckin(token, now)` via `precheckin_lookup` → `null` for unknown or expired; `submitPrecheckin(token, data, consent: true, ip, now)` — rate limit `precheckin:ip:<ip>` 10/10 min and `precheckin:token:<hash>` 5/10 min, uses `fichaSchema`, sets `submittedAt`, `consentVersion`, audit `guest.precheckin_submitted`; already submitted → `PrecheckinClosedError`. Card on the ficha: "Copiar link" and "Abrir no WhatsApp" (`https://wa.me/<E.164 digits>?text=<encoded pt-BR message with url>`, hidden when no phone).

- [ ] **Step 1: Failing tests:** token of tenant A resolves only A's reservation; expired and unknown both → null (page renders the same 404); submit twice → second refused; 11th request from one IP in 10 min → rate-limited; consent false → refused; re-issue invalidates the old token.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS.
- [ ] **Step 5: Commit** `feat(pre-checkin): link público para o hóspede preencher a ficha`.

### Task 10: LGPD — exportar e anonimizar

**Files:**
- Create: `src/modules/guests/lgpd.ts`, `reservas/[code]/guest-data-menu.tsx`, `src/app/(app)/[tenantSlug]/reservas/[code]/dados/{route.ts,imprimir/page.tsx}`
- Test: `tests/integration/lgpd.test.ts`

**Interfaces — Produces:** `relatedGuests(headers, slug, reservationId)` → other reservations with same email (case-insensitive) or same phone (normalized via `src/lib/phone.ts`), `{ guestId; reservationCode; checkIn; status }[]`; `exportGuests(headers, slug, guestIds)` → JSON `{ exportedAt; guests: [{ personal (decrypted), consent, reservations: [{ code, status, stays, charges, payments: { kind, method, amount, status, approvedAt } }] }] }`, audit `guest.exported`; `anonymizeGuests(headers, slug, { guestIds, confirmName })` — `guests.export_delete`; refused (`InvalidTransitionError`, nothing changed) if any listed guest has a `PENDING|CONFIRMED|CHECKED_IN` reservation; `confirmName` must equal the reservation guest's name (trim, case-insensitive); clears personal fields, sets name `Hóspede anonimizado` and `anonymizedAt`, deletes `PreCheckin` rows; audit `guest.anonymized` with counts only. JSON download via `route.ts` (`Content-Disposition: attachment`), print view as a page with print CSS.

- [ ] **Step 1: Failing tests:** export contains decrypted CPF and charges, no `providerPaymentId`; front_desk export → `UnauthorizedError`; anonymize with a related row that is `CONFIRMED` → refused and both rows unchanged; success keeps payments and totals, dashboard dataset unchanged; audit metadata contains no name/email/phone.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS.
- [ ] **Step 5: Commit** `feat(lgpd): exportar e anonimizar dados do hóspede`.

### Task 11: E2E, seed do Líder, docs e gate

**Files:**
- Create: `tests/e2e/operacao.spec.ts`
- Modify: `src/modules/demo/seed-pilot.ts` (some checked-out stays with charges, dirty rooms, approved payments with `approvedAt` so Indicadores shows numbers), `README.md` ("Fase 5A" section), `AGENTS.md` (status: 5A pronta, próxima 5B)

- [ ] **Step 1: E2E:** desk reservation → check-in → lança consumo R$ 15,00 → check-out refused with "Falta receber" → registra pagamento → check-out ok → (mobile viewport, housekeeping user) Governança shows the room in "Sujo" → toca até "Limpo"; pré-check-in link opened in a new context, form filled, ficha shows "Ficha completa"; Indicadores shows occupancy card; export downloads JSON; anonymize the checked-out guest. `expectMobileFriendly` on Governança and pré-check-in. Reset `booking:create:ip:%` and `precheckin:%` rate-limit rows in `beforeEach`.
- [ ] **Step 2:** Run → PASS after fixes.
- [ ] **Step 3:** Seed + docs.
- [ ] **Step 4: Gate:** `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`, `pnpm worker:build`, `npx playwright test`, `pnpm db:drift` → all clean.
- [ ] **Step 5: Commit** `test(e2e): operação do dia da reserva ao quarto limpo` and `docs: Fase 5A no README e no AGENTS.md`.
