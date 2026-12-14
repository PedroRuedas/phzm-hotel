# Fase 4: iCal e jobs, Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Each physical room imports the Booking/Airbnb/other iCal calendars as `EXTERNAL` blocks every 15 min (conflicts only alert), publishes its own `.ics` per destination channel without echo, and the "Hoje" page alerts on conflicts, stale calendars and likely no-shows.

**Architecture:**
- A pure, small iCal parser plus a hardened `fetch` (SSRF-safe) live in `src/modules/ical/`. Network happens outside DB transactions; the diff runs in one `withTenant` transaction, one savepoint per event.
- `syncIcalFeed` is the single sync entry point. Two triggers: the worker cron `ical.sync` (every 15 min) and the "Sincronizar agora" server action (inline; the web app never imports pg-boss).
- The public `GET /ical/<token>.ics` finds the room through a `SECURITY DEFINER` lookup by token hash, then reads through `withTenant`.

**Tech Stack:** Next.js 16 (route handlers and server actions; read `node_modules/next/dist/docs/` first), Prisma 7 + Postgres RLS, Zod 4, pg-boss 12 (worker only), Node `dns`/`http`/`https`/`crypto`, Vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-14-fase-4-ical-jobs-design.md`. Base decisions: D10, D18 and §9.5 of `docs/superpowers/specs/2026-12-01-phzm-hotel-design.md`.

## Global Constraints

- **Never touch local reservations** because of an external calendar: a conflict creates a `SyncConflict` + audit alert; it never deletes, moves or cancels a stay (D10).
- **A failed download or parse changes no block** (records `lastError` only). An empty feed removes blocks only when the body is a valid `VCALENDAR`.
- **Network never inside a DB transaction.** Download first, then one `withTenant` transaction for the diff.
- **SSRF:** `https:` only; DNS-resolve and refuse private/loopback/link-local/CGNAT/multicast/unspecified IPv4 and IPv6 (incl. IPv4-mapped IPv6); connect to the checked IP; at most 3 redirects, each re-checked; 10 s timeout; 2 MB body cap; max 2 000 events. `ICAL_ALLOW_INSECURE=1` allows `http:` and loopback, honoured only when `NODE_ENV !== 'production'` OR the `APP_URL` host is local (same rule as `MP_FAKE`, R6 of the 3B).
- **Secrets:** the import URL and the export token are sealed with `sealSecret` (`PAYMENTS_ENCRYPTION_KEY`). Never log, audit or send the full URL to the client; the UI shows `urlHost` only. Adding a feed without the key → friendly error.
- **Dates:** `VALUE=DATE` as is, `DTEND` exclusive; date-times converted to the hotel's timezone date; no `DTEND` → 1 night; `DTEND <= DTSTART` ignored; events ending before today (hotel tz) ignored and past blocks never removed.
- **Export:** one token per (room, channel); events from today −30 days to +2 years; stays, maintenance blocks and `EXTERNAL` blocks from other channels; never the blocks imported from the same channel; `SUMMARY:Indisponível`, no personal data; `UID` = `<occupancyId>@phzm`.
- **Permissions:** `reservations.write` sees the room calendars; `settings.manage` adds, removes, rotates and syncs.
- **Tenancy:** RLS ENABLE+FORCE on every new table, composite tenant FKs, explicit `tenantId` in every query, work through `withTenant`. The worker uses the owner connection only to discover tenant ids.
- **Clock:** injectable `now` (`deps.now`); no bare `new Date()` in modules.
- **Copy:** pt-BR, warm tone; 44 px touch targets; status never by colour alone.
- **Tests:** never against the dev Postgres on 54320; never `prisma migrate reset`; Playwright only on a temporary config with port 3101+, or the default E2E port 3100 when no other session runs it. Migrations through `prisma migrate dev` (or `migrate diff` + `deploy`, as ruled in 3B T1), then `pnpm db:drift` clean.
- **HTTP entry points** (observation 0049): every new route or action lists who may call it and has a refusal test; new `actions.ts` files are registered in `tests/integration/actions-auth.test.ts`.
- **Git:** explicit pathspecs; Portuguese `tipo(escopo): ...` messages ending with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **A provider returns 200 with an HTML error page or an empty body** → nothing is removed; `lastError = 'NOT_ICAL'`. Test in Task 5.
2. **The same UID appears twice in one feed** (Airbnb does this on edits) → the last occurrence wins, one block. Test in Task 2 (parser dedup) and Task 5.
3. **A conflict that later clears** (the local reservation was moved) → the next sync creates the block and closes the conflict as `SYNCED`; a second sync does not reopen it. Test in Task 5.
4. **Hotel A's export token used on hotel B / a rotated token** → 404 identical to a non-existent token; lookup returns no other column. Test in Task 6.
5. **DNS rebinding / redirect to `127.0.0.1` or `169.254.169.254`** → refused as `BLOCKED_HOST` before any byte is sent. Test in Task 3.

---

### Task 1: Schema, migration and lookup function

**Files:**
- Modify: `prisma/schema.prisma`, `src/env.ts`, `.env.example`
- Create: `prisma/migrations/<ts>_ical/migration.sql`
- Test: `tests/integration/ical-schema.test.ts`, `tests/integration/rls-structure.test.ts` (it already enumerates tables; extend it if it lists them explicitly)

**Interfaces:**
- Produces (Prisma): `enum IcalChannel { BOOKING AIRBNB OTHER }` (`ical_channel`); `enum SyncConflictStatus { OPEN RESOLVED }`; models `IcalFeed` (`ical_feed`: `id`, `tenantId`, `roomId`, `channel`, `urlEnc`, `urlHost`, `urlHash`, `lastSyncAt?`, `lastSuccessAt?`, `lastError?`, `createdByUserId`, `createdAt`; `@@unique([tenantId, id])`, `@@unique([tenantId, roomId, urlHash])`), `IcalExportToken` (`ical_export_token`: `id`, `tenantId`, `roomId`, `channel`, `tokenEnc`, `tokenHash @unique`, `createdAt`; `@@unique([tenantId, roomId, channel])`), `SyncConflict` (`sync_conflict`: `id`, `tenantId`, `icalFeedId`, `externalUid`, `startDate @db.Date`, `endDate @db.Date`, `conflictingStayId?`, `status`, `resolution?` text, `createdAt`, `resolvedAt?`). `Block` gains `icalFeedId?` with composite FK `(tenant_id, ical_feed_id) → ical_feed(tenant_id, id) ON DELETE RESTRICT` and `@@unique([tenantId, icalFeedId, externalUid])`.
- Produces (SQL): partial unique index `sync_conflict_open_uniq on sync_conflict(tenant_id, ical_feed_id, external_uid) where status = 'OPEN'`; function `public.ical_export_lookup(p_hash text) returns table(tenant_id uuid, room_id uuid, channel ical_channel)` — `SECURITY DEFINER`, `SET search_path = public`, `STABLE`, `EXECUTE` revoked from `PUBLIC` and granted to the app role only (copy the grant pattern of `tenant_id_by_slug` in `20261201150000_rls`).
- Produces (env): `ICAL_ALLOW_INSECURE` (optional `'1'`), and `icalInsecureAllowed(): boolean` exported from `src/env.ts` applying the R6 rule.

- [ ] **Step 1: Write the failing tests** in `tests/integration/ical-schema.test.ts`: `it('as três tabelas novas têm RLS ENABLE e FORCE e a política tenant_isolation')`; `it('um hotel não lê ical_feed, ical_export_token nem sync_conflict de outro')`; `it('dois conflitos OPEN para o mesmo uid do mesmo feed → 23505; um RESOLVED e um OPEN convivem')`; `it('ical_export_lookup devolve só tenant_id, room_id e channel, e nada para hash desconhecido')`; `it('o papel da aplicação não lê ical_export_token de outro hotel nem pelo hash')`. Unit test in `tests/unit/env.test.ts`: `icalInsecureAllowed()` is true with `NODE_ENV=test` and the flag, false in production with a public `APP_URL`, true in production with `APP_URL=http://localhost:3100`.
- [ ] **Step 2:** Run `pnpm vitest run tests/integration/ical-schema.test.ts tests/unit/env.test.ts` → FAIL (tables do not exist).
- [ ] **Step 3:** Edit the schema; generate the migration with `pnpm prisma migrate diff --from-migrations prisma/migrations --to-schema prisma/schema.prisma --shadow-database-url "$SHADOW_DATABASE_URL" --script`, append RLS (ENABLE, FORCE, `tenant_isolation` policy as in `20261209100000_mercado_pago`), the partial index, the function and grants; apply with `pnpm prisma migrate deploy` (dev DB) and check `pnpm db:drift` → "No difference detected". Add the env var to `src/env.ts` and `.env.example` (section "Fase 4: iCal", dev/E2E only).
- [ ] **Step 4:** Run the Step 2 command → PASS. Run `pnpm prisma generate && pnpm typecheck` → clean.
- [ ] **Step 5: Commit** `feat(ical): tabelas de calendários, tokens de exportação e conflitos`.

### Task 2: iCal parser and date rules (pure)

**Files:**
- Create: `src/modules/ical/parse.ts`
- Test: `tests/unit/ical-parse.test.ts`

**Interfaces:**
- Produces: `type IcalEvent = { uid: string; startDate: LocalDate; endDate: LocalDate; cancelled: boolean }`; `class IcalParseError extends Error { code: 'NOT_ICAL' | 'TOO_MANY_EVENTS' }`; `parseIcal(body: string, opts: { timezone: string; today: LocalDate; maxEvents?: number }): IcalEvent[]` (`LocalDate` from `@/lib/dates`; `maxEvents` default 2 000). Throws `NOT_ICAL` unless the body contains `BEGIN:VCALENDAR`.

- [ ] **Step 1: Write the failing tests:** `desdobra linhas continuadas (CRLF + espaço/tab)`; `VALUE=DATE: 20270110–20270113 → 2027-01-10..2027-01-13`; `data-hora UTC 20270110T030000Z em America/Sao_Paulo → 2027-01-10 (00:00 local)`; `DTSTART;TZID=America/Sao_Paulo:20270110T140000 → 2027-01-10`; `DTEND à meia-noite local conta como o próprio dia (exclusivo)`; `sem DTEND → uma noite`; `DTEND <= DTSTART é ignorado`; `evento que termina antes de hoje é ignorado, um que termina hoje também, um que termina amanhã entra`; `STATUS:CANCELLED → cancelled: true`; `sem UID → uid = sha256 de "DTSTART|DTEND" e é estável entre chamadas`; `UID repetido: vale a última ocorrência`; `corpo HTML → IcalParseError NOT_ICAL`; `VCALENDAR sem eventos → []`; `2 001 eventos → TOO_MANY_EVENTS`; a real-looking Booking fixture and an Airbnb fixture (written in the test file, `PRODID:-//Booking.com//...`, `PRODID:-//Airbnb Inc//...`) each parse to the expected list.
- [ ] **Step 2:** `pnpm vitest run tests/unit/ical-parse.test.ts` → FAIL.
- [ ] **Step 3:** Implement `parseIcal`. Only `BEGIN/END:VEVENT`, `UID`, `DTSTART`, `DTEND`, `STATUS` are read; property params split on `;`, value after the first `:`. Date-times: `Z` → UTC instant; `TZID=` → that zone; floating → hotel zone; convert with the existing helpers in `@/lib/dates` (read it first; add `localDateOfInstant(instant, timezone)` there only if missing).
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5: Commit** `feat(ical): leitura tolerante de calendários iCal`.

### Task 3: SSRF-safe download

**Files:**
- Create: `src/modules/ical/fetch.ts`
- Test: `tests/unit/ical-fetch.test.ts`

**Interfaces:**
- Produces: `class IcalFetchError extends Error { code: 'INVALID_URL' | 'BLOCKED_HOST' | 'TIMEOUT' | 'TOO_LARGE' | 'TOO_MANY_REDIRECTS' | `HTTP_${number}` | 'NETWORK' }`; `isBlockedAddress(ip: string): boolean`; `fetchIcal(url: string, deps?: { lookup?: (host: string) => Promise<string[]>; timeoutMs?: number; maxBytes?: number; allowInsecure?: boolean }): Promise<string>`; `normalizeIcalUrl(raw: string): { url: string; host: string; hash: string }` (trims, lower-cases scheme and host, keeps path/query; `hash` = SHA-256 hex; throws `INVALID_URL` for non-http(s), credentials in URL, or > 2 048 chars).

- [ ] **Step 1: Write the failing tests:** `isBlockedAddress` true for `127.0.0.1`, `10.1.2.3`, `172.16.0.1`, `192.168.1.1`, `169.254.169.254`, `100.64.0.1`, `0.0.0.0`, `224.0.0.1`, `::1`, `fe80::1`, `fc00::1`, `::ffff:127.0.0.1`; false for `8.8.8.8` and `2606:4700::1111`. `fetchIcal`: `http:` without `allowInsecure` → `INVALID_URL`; a host whose injected `lookup` returns `['8.8.8.8', '127.0.0.1']` → `BLOCKED_HOST` (any blocked address refuses) and no socket opened; with `allowInsecure: true`, a local `http.createServer` on port 0: 200 body returned; 404 → `HTTP_404`; body of 2 MB + 1 → `TOO_LARGE`; a server that never answers with `timeoutMs: 200` → `TIMEOUT`; a redirect chain of 4 → `TOO_MANY_REDIRECTS`; with `allowInsecure: false` and an injected lookup, a redirect whose `Location` resolves to `169.254.169.254` → `BLOCKED_HOST`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement with `node:http`/`node:https` `request` and the `lookup` option pinned to the checked address (so the connection uses the IP that passed `isBlockedAddress`; keep `servername`/`Host` as the original host for TLS). Loopback is allowed only when `allowInsecure` is true. Default `allowInsecure` = `icalInsecureAllowed()` from Task 1; default lookup = `dns.promises.lookup(host, { all: true })`. Send `User-Agent: PhzmHotel-iCal/1.0` and `Accept: text/calendar, */*`.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5: Commit** `feat(ical): download de calendário com proteção contra SSRF`.

### Task 4: Room calendars service (feeds and export tokens)

**Files:**
- Create: `src/modules/ical/feeds.ts`
- Test: `tests/integration/ical-feeds.test.ts`

**Interfaces:**
- Consumes: `normalizeIcalUrl` (Task 3), `sealSecret`/`openSecret`, `requireMembership`, `withTenant`, `recordAudit`, `publicUrl` (`@/config/public-url`).
- Produces:
  - `type RoomCalendars = { room: { id: string; name: string }; feeds: Array<{ id: string; channel: IcalChannel; host: string; lastSyncAt: Date | null; lastSuccessAt: Date | null; lastError: string | null; stale: boolean }>; exports: Array<{ channel: IcalChannel; url: string }>; canManage: boolean; encryptionReady: boolean }`
  - `getRoomCalendars(headers: Headers, slug: string, roomId: string, deps?: { now?: () => Date }): Promise<RoomCalendars>` — `reservations.write`; creates missing export tokens (one per channel) only when `canManage` and the key exists; `stale` = has synced at least once and `lastSuccessAt` is null or older than 2 h.
  - `addIcalFeed(headers, slug, input: { roomId: string; channel: IcalChannel; url: string }): Promise<{ feedId: string }>` — `settings.manage`; `IcalFeedExistsError` on the `(tenantId, roomId, urlHash)` unique; `EncryptionNotConfiguredError` without `PAYMENTS_ENCRYPTION_KEY`; audit `ical.feed_added` with `{ roomId, channel, host }` (never the URL).
  - `removeIcalFeed(headers, slug, { feedId }): Promise<void>` — `settings.manage`; in one transaction: release each block's occupancy, delete the blocks, close open conflicts as `FEED_REMOVED`, delete the feed; audit `ical.feed_removed`.
  - `rotateExportToken(headers, slug, { roomId, channel }): Promise<{ url: string }>` — `settings.manage`; audit `ical.export_rotated`.
  - `exportTokenHash(token: string): string` (SHA-256 hex) — shared with Task 6.
  - Export URL format: `publicUrl(`/ical/${token}.ics`)`; token = 32 random bytes, base64url.

- [ ] **Step 1: Write the failing tests:** add/list shows `host` only and the response never contains the URL path or query; duplicate URL (different case in host) → `IcalFeedExistsError`; room of another hotel → `NotFoundError`; front desk can list but `addIcalFeed`/`removeIcalFeed`/`rotateExportToken` → `ForbiddenError`; housekeeping cannot list; `removeIcalFeed` frees the nights (a desk reservation on those nights succeeds afterwards) and closes its open conflicts as `FEED_REMOVED`; rotation: the old token's hash no longer resolves through `ical_export_lookup`, the new one does; three export links exist after the first `getRoomCalendars` by the owner; `stale` false before the first sync, true 2 h 1 min after a failure with no success; no `PAYMENTS_ENCRYPTION_KEY` → `encryptionReady: false` and `addIcalFeed` throws `EncryptionNotConfiguredError`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5: Commit** `feat(ical): cadastro de calendários e links de exportação por quarto`.

### Task 5: Sync (diff, conflicts, "Sincronizar agora")

**Files:**
- Create: `src/modules/ical/sync.ts`
- Test: `tests/integration/ical-sync.test.ts`

**Interfaces:**
- Consumes: `fetchIcal`, `parseIcal`, `occupy`, `reshape`, `release`, `inSavepoint`, `RoomUnavailableError`/`mapConflict` (reservations), `lockRooms`.
- Produces:
  - `type SyncDeps = { now?: () => Date; fetch?: (url: string) => Promise<string> }`
  - `type FeedSyncResult = { ok: boolean; created: number; updated: number; removed: number; conflicts: number; error?: string }`
  - `syncIcalFeed(tenantId: string, feedId: string, deps?: SyncDeps): Promise<FeedSyncResult>` — never throws for feed problems (records them); rethrows only unexpected DB errors.
  - `syncFeedNow(headers: Headers, slug: string, { feedId }: { feedId: string }, deps?: SyncDeps): Promise<FeedSyncResult>` — `settings.manage`; `enforceLimit(`ical:sync:${feedId}`, 1, 60)` → `RateLimitedError`.
  - `syncTenantFeeds(tenantId: string, deps?: SyncDeps, onError?: (feedId: string) => void): Promise<number>` — every feed of the tenant, one by one, an error in one does not stop the others.

Algorithm (not determined by the tests alone): (1) read feed + hotel timezone in a short `withTenant`; (2) download + parse outside any transaction — on error, update `lastSyncAt`/`lastError` and return `ok:false`; (3) one `withTenant`: `lockRooms(tx, tenantId, [roomId])`, load the feed's blocks with their active occupancy and its open conflicts; for each event not cancelled: absent → create block + `occupy` inside `inSavepoint`; present with other dates → `reshape` inside `inSavepoint`; on `RoomUnavailableError` upsert an OPEN conflict (`conflictingStayId` = the active stay overlapping the nights, if any) and audit `ical.conflict` with `alert: true` only when the conflict is new; on success close the open conflict for that uid as `SYNCED`. For each existing block whose uid is missing or cancelled and whose `endDate > today`: release + delete. Close open conflicts whose uid vanished as `EVENT_REMOVED`. Finally set `lastSyncAt = lastSuccessAt = now`, `lastError = null`.

- [ ] **Step 1: Write the failing tests** (inject `fetch` returning fixture bodies; `now` fixed): new event → `EXTERNAL` block with `icalFeedId`, `externalUid`, active occupancy, visible in `loadMapView`; same feed again → no change (idempotent, no new audit); dates changed → block moved; event gone → block deleted, nights free; past block (ended yesterday) is kept when it disappears; `STATUS:CANCELLED` → removed; night already taken by a local stay → OPEN `SyncConflict` with `conflictingStayId`, the stay untouched, one `ical.conflict` audit; second sync with the same conflict → still one OPEN conflict and one audit; stay cancelled locally then sync → block created, conflict `RESOLVED`/`SYNCED`; event removed while in conflict → `EVENT_REMOVED`; `fetch` throws `IcalFetchError('TIMEOUT')` → blocks untouched, `lastError='TIMEOUT'`, `lastSuccessAt` unchanged; HTML body → `NOT_ICAL`, blocks untouched; valid empty VCALENDAR → future blocks removed; duplicate UID in feed → one block; feed of hotel A never touches hotel B (sync with A's tenantId and B's feedId → `NotFoundError`-free no-op returning `ok:false`); `syncFeedNow` by front desk → `ForbiddenError`; two `syncFeedNow` within a minute → `RateLimitedError`; `syncTenantFeeds` with one feed failing still syncs the other.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5: Commit** `feat(ical): sincronização dos calendários externos com conflito só por alerta`.

### Task 6: Export route `/ical/<token>.ics`

**Files:**
- Create: `src/modules/ical/export.ts`, `src/app/ical/[file]/route.ts`
- Test: `tests/integration/ical-export.test.ts`, `tests/unit/ical-export-format.test.ts`

**Interfaces:**
- Consumes: `exportTokenHash` (Task 4), `ical_export_lookup` (Task 1), `consumeRateLimit`, `publicClientIpFrom`.
- Produces: `buildRoomCalendar(tenantId: string, roomId: string, channel: IcalChannel, deps?: { now?: () => Date }): Promise<string>`; `renderIcs(events: Array<{ uid: string; startDate: LocalDate; endDate: LocalDate }>, stamp: Date): string` (pure: CRLF line endings, `VERSION:2.0`, `PRODID:-//Phzm Hotel//iCal//PT-BR`, `CALSCALE:GREGORIAN`, `DTSTAMP` in UTC, `DTSTART;VALUE=DATE`, `DTEND;VALUE=DATE`, `SUMMARY:Indisponível`, lines folded at 75 octets).
- Route: `GET` only; who may call: anyone with the token. Path segment `<token>.ics`; anything else, unknown or rotated token → 404 with the same body. Rate limit 60/min per IP (`ical:export:ip:<ip>`) → 429 with `Retry-After`. Headers `Content-Type: text/calendar; charset=utf-8`, `Cache-Control: no-store`. Read the Next 16 route-handler guide in `node_modules/next/dist/docs/` before writing it.

- [ ] **Step 1: Write the failing tests:** unit — `renderIcs` output parses back with `parseIcal` (Task 2) to the same events; folding of a long UID. Integration — a stay, a maintenance block, an `EXTERNAL` block from an `AIRBNB` feed and one from a `BOOKING` feed: the `BOOKING` export has the stay, the maintenance block and the Airbnb block but not the Booking one; cancelled stays and inactive occupancies are absent; events older than today −30 days are absent; the body has no guest name, phone, e-mail or reservation code; route: valid token → 200 + headers; unknown token, rotated token, `token` without `.ics` → 404 with identical body; hotel B's room never appears in hotel A's token; 61st request in a minute → 429.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5: Commit** `feat(ical): exportação do calendário do quarto sem eco e sem dados pessoais`.

### Task 7: Worker job `ical.sync`

**Files:**
- Create: `src/worker/jobs/ical-sync.ts`
- Modify: `src/worker/boss.ts`
- Test: `tests/integration/worker.test.ts` (extend), `tests/integration/ical-sync.test.ts` (job runner case)

**Interfaces:**
- Consumes: `syncTenantFeeds` (Task 5), `ownerQuery`.
- Produces: `QUEUES.icalSync = 'ical.sync'`, scheduled `'*/15 * * * *'`; `runIcalSync(deps: JobDeps, ownerDb?: OwnerQuery): Promise<{ feeds: number; failed: number }>` — discovers tenant ids with `select distinct tenant_id from ical_feed` via the owner connection, then `syncTenantFeeds` per tenant; logs `{"event":"ical.sync_failed","tenantId","feedId"}` per failure, never rethrows.

- [ ] **Step 1: Write the failing tests:** `worker.test.ts` asserts the queue and schedule are registered (same style as the existing queues); `runIcalSync` with two tenants and one failing feed returns `{ feeds: 2, failed: 1 }` and the other tenant's block exists.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement and register (`boss.createQueue`, `work`, `schedule`) following `paymentsSweep`.
- [ ] **Step 4:** Run → PASS; `pnpm worker:build` → ok.
- [ ] **Step 5: Commit** `feat(worker): sincronização dos calendários a cada 15 minutos`.

### Task 8: Alerts on "Hoje" and the map

**Files:**
- Create: `src/modules/ical/alerts.ts`, `src/modules/reservations/no-show-suggestions.ts`, `src/app/(app)/[tenantSlug]/(hoje)/calendar-alerts.tsx`
- Modify: `src/app/(app)/[tenantSlug]/(hoje)/page.tsx`, `src/modules/reservations/map-view.ts`, `src/app/(app)/[tenantSlug]/mapa/map-board.tsx`
- Test: `tests/integration/ical-alerts.test.ts`, `tests/integration/map-view.test.ts` (extend)

**Interfaces:**
- Produces:
  - `type CalendarAlerts = { conflicts: Array<{ id: string; roomId: string; roomName: string; channel: IcalChannel; startDate: LocalDate; endDate: LocalDate; reservationCode: string | null }>; stale: Array<{ feedId: string; roomId: string; roomName: string; channel: IcalChannel; lastSuccessAt: Date | null }> }`
  - `getCalendarAlerts(headers: Headers, slug: string, deps?: { now?: () => Date }): Promise<CalendarAlerts>` — `reservations.write`.
  - `getNoShowSuggestions(headers: Headers, slug: string, deps?: { now?: () => Date }): Promise<Array<{ reservationId: string; code: string; guestName: string }>>` — `reservations.write`; reservations `CONFIRMED` whose first check-in is today (hotel tz), not checked in, after `noShowCutoffTime`; reuse `noShowBlocker` facts so the rule is the same as the button.
  - `MapRoom` gains `calendarConflicts: number`.
- UI copy: card "Conflitos de calendário (N)", each line "Quarto 101 · Booking · 10 a 13 de jan · choca com a reserva ABC123" linking to the reservation; "Calendário do Booking do quarto 101 sem sincronizar desde 14:05" (or "ainda não sincronizou") linking to the room calendars page; "Possível não comparecimento (N)" listing the reservations with a link to the folio. The map row shows a warning icon plus visually hidden text "N conflitos de calendário".

- [ ] **Step 1: Write the failing tests:** conflicts listed with the right reservation code and only OPEN ones; resolved ones disappear; stale rule (2 h) with injected clock; housekeeping → `ForbiddenError`; no-show suggestions: before cutoff → empty, after → listed, checked-in → not listed, another hotel's → never; `loadMapView` returns `calendarConflicts` per room.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement the services and the cards (server components; follow the existing "Hoje" page patterns).
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5: Commit** `feat(hoje): alertas de conflito, calendário desatualizado e possível não comparecimento`.

### Task 9: Room calendars page, E2E and docs

**Files:**
- Create: `src/app/(app)/[tenantSlug]/quartos/[roomId]/calendarios/page.tsx`, `.../calendarios/actions.ts`, `.../calendarios/calendar-forms.tsx`, `tests/e2e/ical.spec.ts`
- Modify: `src/app/(app)/[tenantSlug]/quartos/page.tsx` (link "Calendários" per room), `tests/integration/actions-auth.test.ts`, `playwright.config.ts` (`ICAL_ALLOW_INSECURE=1` in the web server env), `README.md`, `AGENTS.md`
- Interfaces: actions `addIcalFeedAction`, `removeIcalFeedAction`, `syncFeedNowAction`, `rotateExportTokenAction` — each calls the Task 4/5 service (who may call: `settings.manage`; refusal comes from the service), registered in `actions-auth.test.ts`.

- [ ] **Step 1: Write the failing E2E** `tests/e2e/ical.spec.ts`: a local `http.createServer` serves a Booking-like `.ics`; the owner opens Quartos → "Calendários" of a room, adds the URL with channel Booking, clicks "Sincronizar agora", sees "Sincronizado agora há pouco"; the map shows the external block on those nights; a desk reservation on those nights is refused with the existing "quarto ocupado" message; the "para o Airbnb" export link is copied and a `request.get` of it returns `text/calendar` containing `SUMMARY:Indisponível`; changing the served `.ics` to overlap a local reservation and syncing again shows the conflict card on "Hoje"; mobile viewport: no horizontal scroll, 44 px targets (reuse `expectMobileFriendly`). Reset `booking:create:ip:%` rate limit rows in `beforeEach` as the other specs do.
- [ ] **Step 2:** Run the spec → FAIL.
- [ ] **Step 3:** Implement the page, forms and actions; update README ("Fase 4" section: how to get the iCal link in the Booking extranet and the Airbnb calendar, and where to paste the export link) and the AGENTS.md status.
- [ ] **Step 4:** Run the whole gate: `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`, `pnpm worker:build`, `npx playwright test`, `pnpm db:drift` → all clean.
- [ ] **Step 5: Commit** `feat(quartos): tela de calendários do quarto (importar, sincronizar e exportar)` and `docs: Fase 4 no README e no AGENTS.md`.
