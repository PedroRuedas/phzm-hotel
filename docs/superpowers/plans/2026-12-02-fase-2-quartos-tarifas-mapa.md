# Fase 2: Quartos, Tarifas e Mapa de Reservas — Plano de Implementação

> **Para agentes:** sub-skill obrigatória: superpowers:subagent-driven-development (recomendado) ou superpowers:executing-plans, executando tarefa por tarefa. Os passos usam checkbox (`- [ ]`).

**Objetivo:** ao fim desta fase, a recepção cadastra tipos de quarto, quartos e tarifas, vê o mapa quartos × dias e cria, move, bloqueia e cancela reservas de balcão com pagamento manual. O banco torna impossível sobrepor duas ocupações ativas no mesmo quarto.

**Arquitetura:**
- Mesmo monolito modular da Fase 1.
- Domínio novo em `src/modules/inventory`, `src/modules/rates` e `src/modules/reservations`.
- Toda ocupação de quarto (estadia ou bloqueio) é uma linha de `room_occupancy`, com `EXCLUDE USING gist` sobre `daterange(start_date, end_date, '[)')`.
- O motor de tarifas (`quoteStay`) é uma função pura sobre datas locais (`'YYYY-MM-DD'`), sem `Date` no domínio.

**Stack:** a mesma da Fase 1 (Next.js 16.4, Prisma 7.10, Postgres 17, Better Auth 1.7, Zod 4, pg-boss 12, Vitest 5, Playwright), mais `@dnd-kit/core` para o arrastar no mapa. Antes de instalar, conferir no Context7 e fixar a versão estável atual.

**Spec:** `docs/superpowers/specs/2026-12-01-phzm-hotel-design.md`: §6 (modelo), §7 (disponibilidade), §8 (tarifas), §9.3 (mapa), §10 (permissões), §13 (interface) e decisões D7, D8, D14, D15, D18 e D19.

## Restrições globais

Valem todas as da Fase 1 (`.superpowers/sdd/2026-12-01-fase-1-fundacao/global-constraints.md`), mais estas:
- **Toda tabela de negócio** tem `tenant_id uuid not null`, com FK para `tenant` **ON DELETE RESTRICT** (regra herdada do achado I1) e RLS `ENABLE` + `FORCE` com a policy `tenant_isolation` no padrão de `20261201150000_rls`. A Tarefa 1 vigia isso por estrutura.
- **Datas de estadia** são `date` no banco e `LocalDate` (string `'YYYY-MM-DD'`, Tarefa 2) no domínio. `Date` do JS só aparece para instantes (`timestamptz`). "Hoje" é sempre calculado no `tenant.timezone`, nunca no fuso do servidor.
- **Dinheiro** é `Int` em centavos. O arredondamento é *half-up* por noite (spec §8).
- **Toda Server Action é um endpoint público** (o id da action vai para o cliente). Por isso **cada action chama `requireMembership(headers, slug, <action>)` dentro dela mesma**, nunca confiando na página que a renderiza. Cada arquivo `actions.ts` novo ganha um teste chamando a action sem sessão e esperando recusa. (Mesmo princípio do C1: o wrapper só protege se o caminho cru estiver fechado.)
- Toda escrita de domínio grava `recordAudit` na mesma transação. Nomes das ações: `room_type.created`, `room.updated`, `reservation.created`, `reservation.moved`, `reservation.cancelled`, `block.created`, `block.removed`, `payment.recorded` etc.
- Permissões (spec §10):
  - quartos, tarifas e feriados exigem `settings.manage`;
  - criar, mover e cancelar reservas, e lançar pagamento, exigem `reservations.write`;
  - ver o mapa exige `frontdesk.operate`.
- A interface fica em pt-BR e é **mobile-first** nas telas de recepção (alvos ≥ 44 px). O arrastar existe só no desktop (≥ 1024 px).

## Decisões desta fase (🟡 = tomadas sem pergunta explícita, para revisão)

- 🟡 **Reserva de balcão nasce `CONFIRMED`.** O sinal com prazo e a expiração automática (D7) chegam na Fase 3, junto com o job `reservations.expire`. Os status ficam todos no enum desde já.
- 🟡 **Feriados nacionais são calculados por uma função pura** `brazilianHolidays(year)`, sem tabela global. Feriados locais ficam na tabela `holiday`, por tenant. Isso substitui a `NationalHoliday` da spec §6 e elimina um job anual.
- 🟡 **Noite de feriado:** a noite que começa em `d` é "de feriado" se `d` **ou `d+1`** for feriado. Assim a véspera, quando o hóspede chega para o feriadão, também é coberta.
- 🟡 **Regra de preço:** cada regra tem **ou** `amount` (preço da noite em centavos, substitui a base) **ou** `pctAdjust` (inteiro, % sobre `roomType.basePrice`), garantido por um `CHECK`. `HOLIDAY` e `WEEKEND` podem ter janela de datas opcional. `WEEKEND` usa `weekdays` com padrão `[5, 6]` (noites de sexta e sábado, 0 = domingo).
- 🟡 **Estadia mínima:** a de cada noite vem da regra vencedora (padrão 1). A da estadia é o **máximo** entre as noites.
- 🟡 **Hóspede extra:** `extraAdults = max(0, adults − baseOccupancy)`. Crianças ocupam as vagas base que sobrarem; as que passarem disso pagam `extraChildPrice`. Mais que `maxOccupancy` (adultos + crianças) é recusado.
- 🟡 **Código da reserva:** 6 caracteres do alfabeto `ABCDEFGHJKMNPQRSTUVWXYZ23456789`, único por tenant, com nova tentativa se colidir.
- 🟡 **Cancelar nesta fase** só libera o quarto e audita. O cálculo de reembolso pela política (D8) fica para a Fase 3. A política é gravada como snapshot já agora.
- 🟡 **Hóspede mínimo:** `guest` com nome, telefone (E.164), e-mail e notas. Os campos FNRH entram na Fase 5 (aditivos).
- 🟡 **Saldo da reserva** = `total − Σ pagamentos APPROVED` (estornos entram negativos). O folio completo fica para a Fase 5.

## Pontos de atenção na revisão (Review Focus)

1. **"Hoje" no fuso do hotel.** Às 22:30 em São Paulo (01:30Z do dia seguinte), o mapa e as chegadas mostram o dia local, não o do servidor. Teste na Tarefa 13.
2. **Mover ou estender uma estadia sobre as próprias noites** (encurtar 1 dia, empurrar 1 dia no mesmo quarto) não pode entrar em conflito com ela mesma. Teste na Tarefa 10.
3. **Duplo clique em "Criar reserva"** não cria duas reservas, e o segundo envio mostra uma mensagem em português, não um 500. Teste na Tarefa 9 (a constraint barra; o teste confere a mensagem).
4. **Desativar um quarto ou excluir um tipo de quarto com reservas futuras** é recusado com explicação. Excluir um tipo sem uso funciona. Teste na Tarefa 4.
5. **Mudar a tarifa depois da reserva** não altera o total de reservas existentes (snapshot por noite). Teste na Tarefa 9.

---

## Estrutura de arquivos

```
prisma/migrations/<ts>_inventory/migration.sql        (room_type, room, rate_plan, price_rule, holiday + RLS)
prisma/migrations/<ts>_reservations/migration.sql     (guest, reservation, stay, block, room_occupancy, payment + EXCLUDE + RLS)
src/lib/dates.ts                                      (LocalDate e aritmética de datas)
src/modules/rates/holidays.ts                         (brazilianHolidays)
src/modules/rates/quote.ts                            (quoteStay, função pura)
src/modules/rates/rates.ts                            (CRUD de rate_plan, price_rule, holiday)
src/modules/inventory/inventory.ts                    (CRUD de room_type e room)
src/modules/reservations/occupancy.ts                 (occupy, release, RoomUnavailableError, findAvailableRooms)
src/modules/reservations/code.ts                      (código da reserva)
src/modules/reservations/desk.ts                      (createDeskReservation, moveStay, previewMove, cancelReservation)
src/modules/reservations/blocks.ts                    (createBlock, removeBlock)
src/modules/reservations/payments.ts                  (recordDeskPayment, reservationBalance)
src/modules/reservations/map-view.ts                  (getMapView)
src/worker/jobs/purge-rate-limit.ts
src/app/(app)/painel/[tenantSlug]/quartos/{page.tsx,actions.ts,...}
src/app/(app)/painel/[tenantSlug]/tarifas/{page.tsx,actions.ts,...}
src/app/(app)/painel/[tenantSlug]/mapa/{page.tsx,actions.ts,map-grid.tsx,map-list.tsx,...}
src/app/(app)/painel/[tenantSlug]/reservas/{nova/page.tsx,[code]/page.tsx,actions.ts}
tests/integration/rls-structure.test.ts
tests/integration/{inventory,rates,occupancy,desk-reservations,blocks,payments,map-view}.test.ts
tests/unit/{dates,holidays,quote,reservation-code}.test.ts
tests/integration/actions-auth.test.ts
tests/e2e/{inventory,map}.spec.ts
tests/setup/factories.ts                              (createRoomTypeAsOwner, createRoomAsOwner)
```

---

### Task 0: Pendências da Fase 1 que a revisão empurrou para cá

**Arquivos:** `.github/workflows/ci.yml`, `package.json`, `tests/unit/slug.test.ts`, `src/modules/tenants/slug.ts`, `src/modules/invitations/invitations.ts`, `tests/integration/invitations.test.ts`, `src/app/(app)/painel/[tenantSlug]/equipe/actions.ts`, `src/worker/jobs/purge-rate-limit.ts`, `src/worker/index.ts`, `tests/integration/worker.test.ts`

- [ ] **Passo 1:** Na CI, atualizar `actions/checkout`, `actions/setup-node` e `pnpm/action-setup` para as majors atuais que rodam em Node 24 (conferir os releases). Adicionar o script `db:drift` = `prisma migrate diff --from-migrations prisma/migrations --to-schema prisma/schema.prisma --exit-code` (conferir no Context7 os nomes das flags do Prisma 7) e um passo na CI que o executa depois das migrations. Rodar localmente; esperado: exit 0. **Se não for 0, corrigir o drift antes de qualquer outra tarefa.**
- [ ] **Passo 2:** Teste de slug: descer recursivamente em pastas `(grupo)`, ignorar `@slot` e reservar `icon`, `apple-icon`, `opengraph-image`, `twitter-image` e `manifest`. Ver o teste novo falhar e depois passar.
- [ ] **Passo 3: Escrever os testes que falham** em `invitations.test.ts`:
  - `owner can invite owner`;
  - `re-invite writes invitation.canceled audit for the replaced invitation`: depois do segundo convite, o owner lê `audit_log` e encontra `member.invitation_canceled` com `entityId` = id do primeiro convite.
- [ ] **Passo 4:** Implementar em `inviteMember`: antes de criar, buscar o convite pendente para o mesmo e-mail e organização. Se existir, gravar `member.invitation_canceled` na mesma `withTenant` do `member.invited`. Remover de `equipe/actions.ts` a mensagem "já tem um convite pendente", que não é mais alcançável.
- [ ] **Passo 5: Escrever o teste que falha** em `worker.test.ts`, `purge-rate-limit deletes hits older than 24h`: insere um hit com 25 h e outro com 1 h, roda o handler com `now` fixo e espera que só reste o de 1 h.
- [ ] **Passo 6:** Implementar `QUEUES.purgeRateLimit = 'system.purge-rate-limit'`, agendado de hora em hora (`'0 * * * *'`), com o handler recebendo `JobDeps.now`.
- [ ] **Passo 7:** `pnpm lint && pnpm typecheck && pnpm test`. Commit `chore: pendências da revisão da Fase 1 (CI, drift, slugs, auditoria de reconvite, purga do rate limit)`.

### Task 1: Guarda estrutural de RLS

**Arquivos:** `tests/integration/rls-structure.test.ts`

**Interfaces:** produz `findRlsViolations(owner: pg.Client, schema = 'public'): Promise<string[]>` (helper do próprio teste, exportado de `tests/setup/rls.ts`). Ele lista as tabelas com coluna `tenant_id` (ou a própria `tenant`) que não cumprem uma das regras: `relrowsecurity`, `relforcerowsecurity`, policy `tenant_isolation`, FK de `tenant_id` com `confdeltype = 'r'` (RESTRICT).

- [ ] **Passo 1: Escrever os testes:**
  - `every tenant table has forced RLS, tenant_isolation policy and RESTRICT fk`: `expect(await findRlsViolations(owner)).toEqual([])`.
  - `checker flags a non-compliant table` (guarda do instrumento): cria o schema `rls_probe`, uma tabela `rls_probe.bad(tenant_id uuid references tenant(id) on delete cascade)` sem RLS, e espera que `findRlsViolations(owner, 'rls_probe')` contenha `'bad'`. Depois faz `drop schema rls_probe cascade`.
- [ ] **Passo 2:** Rodar. Esperado: o primeiro já passa (audit_log e tenant cumprem as regras depois do I1). O segundo falha até o checker existir.
- [ ] **Passo 3:** Implementar o checker com consultas a `pg_class`, `pg_policy` e `pg_constraint`. Rodar: PASS. Commit `test(db): guarda estrutural de RLS e FK RESTRICT para toda tabela de tenant`.

### Task 2: Datas locais

**Arquivos:** `src/lib/dates.ts`, `tests/unit/dates.test.ts`

**Interfaces (produz):**
- `type LocalDate = string & { readonly __brand: 'LocalDate' }`
- `parseLocalDate(s: string): LocalDate`: valida `YYYY-MM-DD` e se a data existe; lança `RangeError`.
- `addDays(d: LocalDate, n: number): LocalDate`
- `diffDays(from: LocalDate, to: LocalDate): number`
- `eachNight(checkIn: LocalDate, checkOut: LocalDate): LocalDate[]`: intervalo `[checkIn, checkOut)`.
- `weekday(d: LocalDate): 0..6` (0 = domingo)
- `todayIn(timezone: string, now: Date): LocalDate`, via `Intl.DateTimeFormat('en-CA', { timeZone })`.
- `toDbDate(d: LocalDate): Date` e `fromDbDate(d: Date): LocalDate` (UTC à meia-noite, o formato que o Prisma usa para `@db.Date`).

- [ ] **Passo 1: Escrever os testes que falham:**
  - `parseLocalDate('2026-02-30')` lança erro;
  - `addDays('2026-12-31', 1) === '2027-01-01'`;
  - `addDays('2028-02-28', 1) === '2028-02-29'`;
  - `eachNight('2026-12-30', '2027-01-02')` tem 3 noites;
  - `eachNight(d, d)` é `[]`;
  - `weekday('2026-12-04') === 5`;
  - `todayIn('America/Sao_Paulo', new Date('2026-12-02T01:30:00Z')) === '2026-12-01'`;
  - ida e volta `toDbDate`/`fromDbDate` mantém a data **com `process.env.TZ = 'Asia/Tokyo'`** (obs. 0050: observar sob ambiente não padrão).
- [ ] **Passo 2:** Rodar (FAIL), implementar, rodar (PASS). Commit `feat(dates): LocalDate e aritmética de datas sem fuso`.

### Task 3: Feriados nacionais

**Arquivos:** `src/modules/rates/holidays.ts`, `tests/unit/holidays.test.ts`

**Interfaces:** `brazilianHolidays(year: number): Array<{ date: LocalDate; name: string; optional: boolean }>`.
- Fixos: 01-01, 04-21, 05-01, 09-07, 10-12, 11-02, 11-15, 11-20 (Consciência Negra, nacional desde 2024) e 12-25.
- Móveis a partir da Páscoa (algoritmo de Meeus/Butcher):
  - Sexta-feira Santa (Páscoa − 2);
  - Carnaval, segunda e terça (Páscoa − 48 e − 47), com `optional: true`;
  - Corpus Christi (Páscoa + 60), com `optional: true`.
- Os opcionais **contam** como feriado para tarifa, porque é quando a pousada lota.

- [ ] **Passo 1: Escrever os testes que falham:**
  - Páscoa de 2026 = 04-05, logo `2026-04-03` é Sexta Santa e o Carnaval cai em `2026-02-16`/`2026-02-17`;
  - Páscoa de 2027 = 03-28;
  - 2026 tem 13 entradas;
  - `2026-11-20` está presente.
- [ ] **Passo 2:** Rodar (FAIL), implementar, rodar (PASS). Commit `feat(rates): feriados nacionais calculados (fixos e móveis)`.

### Task 4: Inventário (tipos de quarto e quartos)

**Arquivos:** `prisma/schema.prisma`, `prisma/migrations/<ts>_inventory/migration.sql`, `src/modules/inventory/inventory.ts`, `tests/integration/inventory.test.ts`, `tests/setup/factories.ts`

**Interfaces:**
- Modelos (snake_case no banco):
  - `RoomType`: `id`, `tenantId`, `name`, `description`, `photos String[]`, `baseOccupancy Int`, `maxOccupancy Int`, `basePrice Int`, `extraAdultPrice Int @default(0)`, `extraChildPrice Int @default(0)`, `childMaxAge Int @default(12)`, `guestPicksUnit Boolean @default(false)`, `createdAt`. `@@unique([tenantId, name])`.
  - `Room`: `id`, `tenantId`, `roomTypeId` (FK RESTRICT), `name`, `floor String?`, `active Boolean @default(true)`, `housekeepingStatus` enum `CLEAN DIRTY CLEANING MAINTENANCE`, com padrão `CLEAN`, `sortOrder Int @default(0)`. `@@unique([tenantId, name])`.
  - A migration cria também os `CHECK`: `base_occupancy >= 1`, `max_occupancy >= base_occupancy` e preços `>= 0`.
- Serviço (todos `(headers, slug, input)`, com `requireMembership(..., 'settings.manage')`, Zod e audit):
  - `createRoomType`, `updateRoomType` e `deleteRoomType` (este só se não houver quarto);
  - `createRoom` e `updateRoom` (inclui `active`);
  - `listInventory(headers, slug)` (exige só membership), que devolve os tipos com seus quartos, ordenados por `sortOrder` e depois `name`.
  - Erros: `RoomTypeInUseError` e `RoomHasFutureStaysError`. Este último é verificado a partir da Tarefa 8; até lá a checagem consulta uma tabela que ainda não existe, então **a Tarefa 8 adiciona a checagem e o teste do Review Focus 4**.
- Factories: `createRoomTypeAsOwner(owner, tenantId, overrides?)` e `createRoomAsOwner(owner, tenantId, roomTypeId, overrides?)`.

- [ ] **Passo 1: Escrever os testes que falham:**
  - `owner creates room type and rooms, listInventory returns them grouped`;
  - `front_desk cannot create room type → ForbiddenError`;
  - `tenant B cannot see or update A's rooms` (o `updateRoom` com id de A, chamado no contexto de B, lança `NotFoundError`);
  - `maxOccupancy < baseOccupancy → ZodError`;
  - `duplicate room name in same hotel → friendly error`, com a mesma mensagem permitida em outro hotel;
  - `deleteRoomType with rooms → RoomTypeInUseError; without rooms → ok`;
  - `audit room_type.created written`.
- [ ] **Passo 2:** Rodar. Esperado: FAIL.
- [ ] **Passo 3:** Fazer o schema e a migration (`prisma migrate dev --create-only`), mais o SQL manual de RLS, FK RESTRICT e CHECKs. Implementar o serviço.
- [ ] **Passo 4:** Rodar estes testes, `rls-structure` e `pnpm db:drift`. Esperado: PASS e drift vazio.
- [ ] **Passo 5:** Commit `feat(inventory): tipos de quarto e quartos com RLS`.

### Task 5: Planos tarifários, regras de preço e feriados locais

**Arquivos:** `prisma/schema.prisma`, `prisma/migrations/<ts>_rates/migration.sql`, `src/modules/rates/rates.ts`, `tests/integration/rates.test.ts`

**Interfaces:**
- `RatePlan`: `id`, `tenantId`, `roomTypeId`, `name`, `discountPct Int @default(0)` (0..100), `cancellationPolicy Json`, `active` e `publicVisible`.
  - A política segue o schema Zod `CancellationPolicy = { kind: 'FLEXIBLE'|'MODERATE'|'NON_REFUNDABLE', freeUntilDays: int>=0, refundPctAfter: 0..100 }`, exportado de `rates.ts`.
  - Padrões dos modelos: Flexível `{1, 0}`, Moderada `{7, 50}`, Não reembolsável `{0, 0}`.
- `PriceRule`: `id`, `tenantId`, `roomTypeId`, `kind` enum `DATE_OVERRIDE HOLIDAY SEASON WEEKEND`, `name`, `startDate @db.Date?`, `endDate @db.Date?` (inclusive), `weekdays Int[]`, `amount Int?`, `pctAdjust Int?`, `minStay Int?` e `createdAt`.
  - CHECKs:
    - exatamente um de `amount` e `pct_adjust` preenchido;
    - `DATE_OVERRIDE` e `SEASON` exigem as duas datas;
    - `end_date >= start_date`.
- `Holiday` (local): `id`, `tenantId`, `date @db.Date`, `name`. `@@unique([tenantId, date])`.
- Serviço com `settings.manage` e audit:
  - `createRatePlan` e `updateRatePlan`; ao criar um `RoomType`, ele já ganha um plano "Tarifa padrão" Flexível (alterar `createRoomType` da Tarefa 4 e o teste);
  - `createPriceRule` e `deletePriceRule`;
  - `addHoliday` e `removeHoliday`;
  - `getPricingContext(tx, { roomTypeId, ratePlanId, checkIn, checkOut }): Promise<Omit<QuoteInput, 'checkIn'|'checkOut'|'adults'|'children'>>`, que carrega `roomType`, o `ratePlan`, as `rules` e os `holidays` (locais e nacionais de `checkIn` até `checkOut + 1 dia`, para cobrir a véspera) no formato que `quoteStay` consome (Tarefa 6).

- [ ] **Passo 1: Escrever os testes que falham:**
  - `new room type gets default flexible rate plan`;
  - `rule with both amount and pctAdjust → rejected` (pelo Zod **e** pelo CHECK, inserindo cru pela conexão owner);
  - `SEASON without dates → rejected`;
  - `holiday unique per tenant`;
  - `isolation: B cannot list A's rules`.
- [ ] **Passo 2:** FAIL → implementar → PASS, mais `rls-structure` e `db:drift`. Commit `feat(rates): planos tarifários, regras de preço e feriados locais`.

### Task 6: Motor de tarifas `quoteStay`

**Arquivos:** `src/modules/rates/quote.ts`, `tests/unit/quote.test.ts`

**Interfaces:**
```ts
type QuoteInput = {
  roomType: { basePrice: number; baseOccupancy: number; maxOccupancy: number;
              extraAdultPrice: number; extraChildPrice: number };
  ratePlan: { id: string; discountPct: number };
  rules: Array<{ id: string; kind: 'DATE_OVERRIDE'|'HOLIDAY'|'SEASON'|'WEEKEND';
                 startDate: LocalDate|null; endDate: LocalDate|null; weekdays: number[];
                 amount: number|null; pctAdjust: number|null; minStay: number|null; createdAt: Date }>;
  holidays: LocalDate[];
  checkIn: LocalDate; checkOut: LocalDate; adults: number; children: number;
};
type QuoteNight = { date: LocalDate; base: number; extras: number; discount: number; total: number; ruleId: string|null };
type Quote = { nights: QuoteNight[]; subtotal: number; discount: number; total: number;
               minStay: number; minStayViolated: boolean };
function quoteStay(input: QuoteInput): Quote
class InvalidStayError extends Error {}  // checkOut <= checkIn, ocupação > max, adults < 1
```
Precedência por noite: `DATE_OVERRIDE > HOLIDAY > SEASON > WEEKEND > base`. Empate dentro do mesmo tipo: vence o `createdAt` mais recente. Uma regra se aplica a uma noite `d` quando `d` está na janela (se houver) e:
- `HOLIDAY`: `d` ou `d+1` está em `holidays`;
- `WEEKEND`: `weekday(d)` está em `weekdays`.

Por noite: `total = roundHalfUp((base + extras) × (100 − discountPct) / 100)`, e `discount = base + extras − total`.

- [ ] **Passo 1: Escrever os testes de tabela que falham** (`it.each`), com base 20000, base occupancy 2, extra adulto 5000, extra criança 2500:
  - 2 noites de terça a quinta, sem regras: total 40000;
  - sexta e sábado com `WEEKEND` de 25000: noites de 25000;
  - `SEASON` de dezembro a fevereiro de +30% sobre um fim de semana: a temporada vence;
  - `DATE_OVERRIDE` em 31/12 sobre a temporada: a sobreposição vence;
  - virada de ano: 30/12 → 02/01 dá 3 noites, com datas certas;
  - `HOLIDAY` no Carnaval de 2026 (feriados em 16 e 17/02): as noites de 15/02 (véspera), 16/02 e 17/02 aplicam, e a de 14/02 **não**. Este caso fixa a regra da véspera;
  - 3 adultos + 1 criança com base 2: `extras = 5000 + 2500`;
  - 2 adultos + 1 criança com base 3: sem extras;
  - ocupação acima do máximo: `InvalidStayError`;
  - `discountPct` 10 em 33333: arredonda half-up por noite (`29999.7 → 30000`);
  - regra com `minStay` 3 em uma noite de uma estadia de 2: `minStayViolated` é true e `minStay` é 3;
  - empate de duas `SEASON`: vence a criada por último.
- [ ] **Passo 2:** `pnpm test:unit`. Esperado: FAIL.
- [ ] **Passo 3:** Implementar `quoteStay` como função pura, sem I/O.
- [ ] **Passo 4:** PASS. Commit `feat(rates): motor de tarifas quoteStay`.

### Task 7: Schema de reservas e a trava anti-overbooking

**Arquivos:** `prisma/schema.prisma`, `prisma/migrations/<ts>_reservations/migration.sql`, `tests/integration/occupancy-constraint.test.ts`

**Interfaces (modelos):**
- `Guest`: `id`, `tenantId`, `name`, `phone String?` (E.164), `email String?`, `notes String?` e `createdAt`.
- `Reservation`:
  - `id`, `tenantId`, `code` (`@@unique([tenantId, code])`), `guestId`;
  - `channel` enum `DIRECT DESK WHATSAPP BOOKING AIRBNB OTHER`;
  - `status` enum `PENDING CONFIRMED CHECKED_IN CHECKED_OUT CANCELLED NO_SHOW EXPIRED`;
  - `total Int`, `policySnapshot Json`, `holdExpiresAt DateTime?`, `notes String?`, `createdByUserId String?`, `createdAt`, `cancelledAt DateTime?`.
- `Stay`: `id`, `tenantId`, `reservationId`, `roomId`, `ratePlanId`, `checkIn @db.Date`, `checkOut @db.Date`, `adults`, `children`, `priceBreakdown Json` (os `QuoteNight[]`) e `total Int`.
- `Block`: `id`, `tenantId`, `roomId`, `kind` enum `MAINTENANCE EXTERNAL`, `startDate`, `endDate`, `reason String?`, `externalUid String?` (Fase 4), `createdByUserId String?` e `createdAt`.
- `RoomOccupancy`: `id`, `tenantId`, `roomId`, `startDate @db.Date`, `endDate @db.Date`, `kind` enum `STAY BLOCK`, `stayId String? @unique`, `blockId String? @unique` e `active Boolean @default(true)`.
- `Payment`:
  - `id`, `tenantId`, `reservationId`;
  - `kind` enum `DEPOSIT BALANCE EXTRA REFUND`;
  - `method` enum `PIX_MP PIX_MANUAL CASH CARD_DESK TRANSFER`;
  - `amount Int`;
  - `status` enum `PENDING APPROVED REJECTED EXPIRED REFUNDED`;
  - `providerPaymentId String? @unique`, `expiresAt DateTime?`, `confirmedByUserId String?`, `createdAt`.
- SQL manual:
  ```sql
  CREATE EXTENSION IF NOT EXISTS btree_gist;
  ALTER TABLE room_occupancy ADD CONSTRAINT occupancy_dates CHECK (end_date > start_date);
  ALTER TABLE room_occupancy ADD CONSTRAINT occupancy_one_owner
    CHECK ((kind = 'STAY' AND stay_id IS NOT NULL AND block_id IS NULL)
        OR (kind = 'BLOCK' AND block_id IS NOT NULL AND stay_id IS NULL));
  ALTER TABLE room_occupancy ADD CONSTRAINT no_overlap
    EXCLUDE USING gist (room_id WITH =, daterange(start_date, end_date, '[)') WITH &&) WHERE (active);
  ```
  O mesmo vale para `stay` e `block`: `CHECK (check_out > check_in)` e `CHECK (end_date > start_date)`. Também: RLS e FK RESTRICT em todas as tabelas, e `CHECK (amount > 0)` em `payment`.
- **Conferir no Context7** se o Prisma 7 preserva uma `EXCLUDE` criada em SQL manual sem acusar drift. O `pnpm db:drift` desta tarefa precisa sair vazio. Se acusar, documentar o caminho escolhido no topo da migration.

- [ ] **Passo 1: Escrever os testes que falham**, com inserts crus pela conexão do **app** dentro de `set_config`, e não pela owner, para provar que a constraint vale para o papel real:
  - `overlapping active occupancies on same room → 23P01`;
  - `adjacent stays (checkout day = checkin day) do not conflict`;
  - `inactive occupancy does not block`;
  - `same nights on a different room are fine`;
  - `end_date <= start_date → check violation`;
  - `pg_constraint has no_overlap of type 'x'`.
- [ ] **Passo 2:** FAIL → schema e migration → PASS, mais `rls-structure` e `db:drift`. Commit `feat(db): reservas, estadias, bloqueios e EXCLUDE anti-overbooking`.

### Task 8: Serviço de ocupação e disponibilidade

**Arquivos:** `src/modules/reservations/occupancy.ts`, `tests/integration/occupancy.test.ts`, `src/modules/inventory/inventory.ts` (checagem de estadias futuras)

**Interfaces (produz):**
- `class RoomUnavailableError extends Error { roomId: string; startDate: LocalDate; endDate: LocalDate }`, com a mensagem "Quarto ocupado nessas datas."
- `occupy(tx, { roomId, startDate, endDate, kind, stayId?, blockId? }): Promise<void>`. Roda dentro de um `SAVEPOINT` para que o erro `23P01` (Prisma `P2010` ou erro do driver com `code === '23P01'`) seja traduzido em `RoomUnavailableError` sem envenenar a transação do chamador.
- `reshape(tx, occupancyRef: { stayId } | { blockId }, { roomId, startDate, endDate }): Promise<void>`. Faz `UPDATE` da própria linha, então a constraint compara só com as **outras** linhas (Review Focus 2).
- `release(tx, ref): Promise<void>`, que faz `active = false`.
- `findAvailableRooms(tx, { roomTypeId?, startDate, endDate }): Promise<Array<{ roomId; roomTypeId; name }>>`: quartos `active` sem ocupação ativa sobreposta.
- `listAvailableRooms(headers, slug, { roomTypeId?, startDate, endDate })`: invólucro autenticado (`reservations.write`) usado pela tela de nova reserva.
- Em `inventory.ts`: `updateRoom({ active: false })` e `deleteRoomType` lançam `RoomHasFutureStaysError` se existir `room_occupancy` ativa do tipo `STAY` com `end_date > todayIn(tenant.timezone)`.

- [ ] **Passo 1: Escrever os testes que falham:**
  - `10 concurrent occupy() on same room/nights → exactly 1 fulfilled, 9 RoomUnavailableError` (`Promise.allSettled`, cada chamada no seu próprio `withTenant`);
  - `reshape stay onto its own nights shifted by one day succeeds`;
  - `reshape onto another stay → RoomUnavailableError and original unchanged`;
  - `release frees room for a new occupy`;
  - `findAvailableRooms excludes occupied and inactive rooms`;
  - `deactivating a room with a future stay → RoomHasFutureStaysError; with only past stays → ok` (Review Focus 4).
- [ ] **Passo 2:** FAIL → implementar → PASS. Commit `feat(reservations): ocupação com savepoint, reshape e disponibilidade`.

### Task 9: Reserva de balcão (inclusive grupo)

**Arquivos:** `src/modules/reservations/code.ts`, `src/modules/reservations/desk.ts`, `tests/unit/reservation-code.test.ts`, `tests/integration/desk-reservations.test.ts`

**Interfaces:**
- `generateReservationCode(random?: () => number): string`, com 6 caracteres do alfabeto definido nas decisões.
- `createDeskReservation(headers, slug, input): Promise<{ reservationId: string; code: string }>`. Exige `reservations.write`.
  - Input (Zod): `{ guest: { name, phone?, email?, notes? }, stays: Array<{ roomId, ratePlanId, checkIn, checkOut, adults, children }> (1..10), notes? }`.
  - Numa única `withTenant`:
    1. cria o `guest`;
    2. para cada estadia: `getPricingContext` → `quoteStay`; recusa `minStayViolated` (`MinStayError`, com o mínimo) e um quarto `inactive`;
    3. cria a `reservation` (`DESK`, `CONFIRMED`, com `policySnapshot` do plano da primeira estadia), as `stay`s e `occupy` para cada uma;
    4. grava o audit `reservation.created`.
  - **Tudo ou nada.** Colisão de código: nova tentativa até 3 vezes.
- `class MinStayError extends Error { minStay: number }`

- [ ] **Passo 1: Escrever os testes que falham:**
  - código: 1000 gerações só usam o alfabeto, com tamanho 6;
  - `creates reservation, stays, occupancies; total = sum of quotes`;
  - `group with one unavailable room → RoomUnavailableError and nothing persisted` (contar `reservation`, `stay`, `guest` e `room_occupancy` antes e depois);
  - `double submit same room/dates → second fails with RoomUnavailableError whose message is 'Quarto ocupado nessas datas.'` (Review Focus 3);
  - `changing price rule after booking keeps stored total and priceBreakdown` (Review Focus 5);
  - `minStay violated → MinStayError(3)`;
  - `housekeeping role → ForbiddenError`;
  - `audit reservation.created with code in metadata`.
- [ ] **Passo 2:** FAIL → implementar → PASS. Commit `feat(reservations): reserva de balcão com grupo tudo-ou-nada e snapshot de preço`.

### Task 10: Mover, estender e cancelar

**Arquivos:** `src/modules/reservations/desk.ts`, `tests/integration/desk-reservations.test.ts`

**Interfaces:**
- `previewMove(headers, slug, { stayId, roomId, checkIn, checkOut }): Promise<{ oldTotal: number; newTotal: number; diff: number; available: boolean }>`. Só leitura. O preço é recalculado pelas regras **atuais** e pelo tipo do quarto de destino.
- `moveStay(headers, slug, { stayId, roomId, checkIn, checkOut }): Promise<void>`. Exige `reservations.write` e status `CONFIRMED` ou `PENDING`.
  - Faz `reshape` da ocupação, atualiza `stay`, `priceBreakdown` e `total` da estadia e o `reservation.total`.
  - Grava o audit `reservation.moved` com o antes e depois.
- `cancelReservation(headers, slug, { reservationId, reason? })`. Exige `reservations.write`. Faz `status = CANCELLED`, `cancelledAt`, `release` de todas as ocupações e o audit `reservation.cancelled`. Cancelar uma reserva já cancelada lança `InvalidTransitionError`.

- [ ] **Passo 1: Escrever os testes que falham:**
  - `shorten stay by one night on same room succeeds and lowers total`;
  - `shift stay by one day overlapping its own nights succeeds` (Review Focus 2);
  - `move onto occupied room → RoomUnavailableError, nothing changed`;
  - `previewMove reports diff and availability without writing` (contar o audit antes e depois);
  - `move to a different room type reprices`;
  - `cancel frees occupancy so another reservation can take the room`;
  - `cancel twice → InvalidTransitionError`;
  - `cannot move a CANCELLED reservation`.
- [ ] **Passo 2:** FAIL → implementar → PASS. Commit `feat(reservations): mover, estender e cancelar com prévia de preço`.

### Task 11: Bloqueios de manutenção

**Arquivos:** `src/modules/reservations/blocks.ts`, `tests/integration/blocks.test.ts`

**Interfaces:**
- `createBlock(headers, slug, { roomId, startDate, endDate, reason? }): Promise<{ blockId }>`. Exige `reservations.write` e só cria `kind: 'MAINTENANCE'` (`EXTERNAL` é Fase 4). Faz `occupy` e o audit `block.created`.
- `removeBlock(headers, slug, { blockId })`. Faz `release`, apaga o `block` e grava o audit `block.removed`. Um bloco `EXTERNAL` lança `ForbiddenError`, porque quem o remove é o sync do iCal.

- [ ] **Passo 1: Escrever os testes que falham:**
  - `block over a stay → RoomUnavailableError`;
  - `stay over a block → RoomUnavailableError`;
  - `remove block frees nights`;
  - `cannot remove EXTERNAL block` (inserido cru pela conexão owner);
  - `housekeeping → ForbiddenError`.
- [ ] **Passo 2:** FAIL → implementar → PASS. Commit `feat(reservations): bloqueios de manutenção`.

### Task 12: Pagamentos manuais no balcão

**Arquivos:** `src/modules/reservations/payments.ts`, `tests/integration/payments.test.ts`

**Interfaces:**
- `recordDeskPayment(headers, slug, { reservationId, method: 'CASH'|'CARD_DESK'|'PIX_MANUAL'|'TRANSFER', kind: 'DEPOSIT'|'BALANCE'|'EXTRA', amount: int>0 }): Promise<{ paymentId }>`. Exige `reservations.write`. Cria o pagamento com `status APPROVED` e `confirmedByUserId`, e grava o audit `payment.recorded`.
- `reservationBalance(tx, reservationId): Promise<{ total; paid; balance }>`. `REFUND` com `APPROVED` subtrai do pago.
- Um pagamento acima do saldo é **aceito**, porque o hóspede pode deixar crédito, mas a resposta traz `overpaid: true` para a interface avisar.

- [ ] **Passo 1: Escrever os testes que falham:**
  - `two payments sum into paid; balance = total − paid`;
  - `amount 0 or negative → ZodError`;
  - `payment on cancelled reservation → InvalidTransitionError`;
  - `isolation: B cannot record on A's reservation → NotFoundError`.
- [ ] **Passo 2:** FAIL → implementar → PASS. Commit `feat(reservations): pagamentos manuais e saldo`.

### Task 13: Consulta do mapa

**Arquivos:** `src/modules/reservations/map-view.ts`, `tests/integration/map-view.test.ts`

**Interfaces:**
- `getMapView(headers, slug, { from?: LocalDate, days: 14 | 30 }, deps?: { now?: () => Date }): Promise<MapView>`. Exige `frontdesk.operate`. `from` tem como padrão `todayIn(tenant.timezone, now)`.
- Tipo de retorno:
  ```ts
  type MapView = {
    today: LocalDate;
    from: LocalDate;
    days: LocalDate[];
    rooms: Array<{ id; name; roomTypeId; roomTypeName; housekeepingStatus }>;
    bars: Array<{
      occupancyId; roomId; startDate; endDate; kind: 'STAY'|'BLOCK';
      reservation?: { id; code; guestName; status; channel; balance };
      block?: { id; kind; reason };
    }>;
  }
  ```
  `bars` traz só as ocupações ativas que tocam a janela. `rooms` traz só os quartos ativos, ordenados por tipo, `sortOrder` e nome. A consulta é única, sem N+1: um `join` só traz as barras com reserva e hóspede.

- [ ] **Passo 1: Escrever os testes que falham:**
  - `today is computed in hotel timezone` (`now = 2026-12-02T01:30:00Z` resulta em `today === '2026-12-01'`, Review Focus 1);
  - `bar starting before window is included and keeps its real startDate`;
  - `cancelled reservations are absent`;
  - `inactive rooms absent`;
  - `housekeeping → ForbiddenError`.
- [ ] **Passo 2:** FAIL → implementar → PASS. Commit `feat(reservations): consulta do mapa no fuso do hotel`.

### Task 14: Telas de quartos e tarifas

**Antes da tarefa, usar a skill `frontend-design`** (ou `design-taste-frontend`), seguindo `docs/design/design-system.md`.

**Arquivos:**
- `src/app/(app)/painel/[tenantSlug]/quartos/` (page, actions, formulários de tipo e de quarto);
- `src/app/(app)/painel/[tenantSlug]/tarifas/` (page, actions; planos por tipo, regras e feriados);
- `_shell/nav-items.ts`, com os itens "Quartos" e "Tarifas" (`settings.manage`) e o "Mapa" como `available: true`;
- `tests/integration/actions-auth.test.ts`;
- `tests/e2e/inventory.spec.ts`.

**Interfaces:**
- Cada action é um invólucro fino sobre o serviço das Tarefas 4 e 5. Ela traduz erros para mensagens em pt-BR: `ZodError`, nome duplicado, `RoomTypeInUseError` e `RoomHasFutureStaysError` ("Este quarto tem reservas futuras. Mova ou cancele antes de desativar.").
- Preços são digitados em reais (`R$ 250,00`) e convertidos para centavos num helper `parseBRL(s): number`, com teste unitário.
- A tela de tarifas mostra uma **prévia** do calendário do mês com o preço de cada noite para 2 adultos, chamando `quoteStay`. Assim o dono vê o efeito das regras antes de sair da tela.

- [ ] **Passo 1: Escrever os testes que falham:**
  - `actions-auth.test.ts`: para **cada** action exportada de `quartos/actions.ts` e `tarifas/actions.ts`, chamar sem cookie e esperar a recusa (`UnauthorizedError` ou o `redirect` para `/entrar`). A lista de actions vem de `Object.entries(await import(...))`, para pegar as actions novas automaticamente;
  - `parseBRL('1.234,56') === 123456`, `parseBRL('250') === 25000` e `parseBRL('abc')` lança erro;
  - E2E: o owner cria o tipo "Suíte Mar" (base R$ 250, 2 a 3 pessoas), os quartos "101" e "102" e uma regra de fim de semana de R$ 320, e vê R$ 320 numa sexta da prévia. No viewport de 390×844, os formulários continuam usáveis.
- [ ] **Passo 2:** FAIL → implementar → PASS; depois `pnpm lint && pnpm typecheck && pnpm build`. Commit `feat(ui): telas de quartos e tarifas com prévia de preço`.

### Task 15: Mapa de reservas (desktop e celular)

**Usar `frontend-design`.** Seguir a spec §9.3 e §13.

**Arquivos:** `src/app/(app)/painel/[tenantSlug]/mapa/page.tsx`, `actions.ts`, `map-grid.tsx` (client, desktop), `map-list.tsx` (celular), `move-dialog.tsx` e `tests/e2e/map.spec.ts`. Também estender `tests/integration/actions-auth.test.ts` para `mapa/actions.ts`.

**Interfaces:**
- A página chama `getMapView`. A janela de 14 ou 30 dias e o `from` vêm da query string (`?de=2026-12-01&dias=30`), com navegação "← semana / hoje / semana →".
- Grade (≥ 1024 px):
  - linhas são quartos agrupados por tipo; colunas são dias, com a coluna "hoje" destacada;
  - as barras levam cor por status e um ícone por canal; bloqueios aparecem hachurados; a borda indica o saldo pendente;
  - status nunca é indicado só por cor (rótulo ou ícone);
  - arrastar uma faixa vazia abre "Nova reserva" já preenchida;
  - arrastar uma barra, ou as alças das pontas, abre o `move-dialog` com o resultado de `previewMove` (preço antigo, novo e diferença). Confirmar chama `moveStay`;
  - o arrastar usa `@dnd-kit/core`, e as colunas são calculadas por índice de dia (sem pixels no domínio).
- Celular (< 1024 px): lista por dia (chegadas, hospedados, saídas) e por quarto, com ações "Mover", "Bloquear" e "Cancelar" em folhas inferiores.
- Actions:
  - `previewMoveAction` e `moveStayAction`;
  - `createBlockAction` e `removeBlockAction`;
  - `cancelReservationAction`, que pede confirmação na interface.
  - `RoomUnavailableError` vira a mensagem "Esse quarto já está ocupado nessas datas", e o mapa recarrega para mostrar o estado real.

- [ ] **Passo 1: Escrever o E2E que falha** `map.spec.ts`, com seed por factories (2 quartos, 1 reserva em 101 de 10 a 12):
  - no desktop, arrastar a barra para 102 → o diálogo mostra a diferença → confirmar → a barra aparece em 102;
  - arrastar para cima de uma ocupação existente → aparece a mensagem de conflito e a barra volta;
  - criar um bloqueio em 101 → ele aparece hachurado;
  - num viewport de 390×844, a lista mostra a reserva no dia 10 com a ação "Mover".
- [ ] **Passo 2:** FAIL → implementar → PASS, mais `actions-auth`, lint, typecheck e build. Commit `feat(ui): mapa de reservas com arrastar, bloqueios e lista mobile`.

### Task 16: Nova reserva e ficha da reserva

**Usar `frontend-design`.**

**Arquivos:** `src/app/(app)/painel/[tenantSlug]/reservas/nova/page.tsx`, `reservas/[code]/page.tsx`, `reservas/actions.ts`, mais o item "Reservas" no `nav-items` (`available: true`), `tests/e2e/map.spec.ts` (estendido) e `actions-auth.test.ts` (estendido).

**Interfaces:**
- **Nova:** formulário com hóspede (nome, WhatsApp, e-mail) e uma ou mais estadias (tipo → quarto livre via `listAvailableRooms`, datas, adultos, crianças e plano).
  - O total é calculado ao vivo com uma action de cotação (`quoteAction`, só leitura).
  - Enviar chama `createDeskReservation` e redireciona para `/painel/[slug]/reservas/[code]`.
  - Os parâmetros `?quarto=&de=&ate=` preenchem o formulário vindo do mapa.
- **Ficha:** hóspede, estadias com as noites e preços (`priceBreakdown`), saldo, lista de pagamentos, o botão "Registrar pagamento" (`recordDeskPayment`, com aviso de crédito se `overpaid`) e "Cancelar reserva".
- Mensagens: `MinStayError` vira "Estadia mínima de N noites nessas datas"; `RoomUnavailableError` reaproveita a mensagem do mapa.

- [ ] **Passo 1: Escrever o E2E que falha:** pelo mapa, arrastar uma faixa vazia em 102 → o formulário vem preenchido → informar o hóspede → criar → a ficha mostra o código e o saldo igual ao total → registrar um pagamento em dinheiro do valor total → saldo R$ 0,00 → voltar ao mapa e ver a barra com a borda de "pago".
- [ ] **Passo 2:** FAIL → implementar → PASS, mais `actions-auth`, lint, typecheck e build. Commit `feat(ui): nova reserva de balcão e ficha com pagamentos`.

### Task 17: Verificação da fase e documentação

**Arquivos:** `README.md`, `.env.example` (sem variáveis novas esperadas; conferir) e `scripts/seed-demo.ts`, com o script `db:seed` (hotel demo com 2 tipos, 6 quartos, regras e 5 reservas, para mostrar às pousadas).

- [ ] **Passo 1:** Escrever `seed-demo.ts`, que usa só os serviços públicos (Tarefas 4 a 12), nunca SQL cru. Um teste de integração roda o seed duas vezes: a segunda execução não duplica nada (idempotente por slug `pousada-demo`).
- [ ] **Passo 2:** README: seção "Fase 2" com como rodar o seed e entrar no hotel demo, e a regra "toda ocupação passa por `occupy`/`reshape`".
- [ ] **Passo 3:** Verificação completa, com a saída mostrada ao usuário: `pnpm format:check && pnpm lint && pnpm typecheck && pnpm db:drift && pnpm test && pnpm exec playwright test && pnpm build && pnpm worker:build`.
- [ ] **Passo 4:** Commit `docs: Fase 2 no README e seed de demonstração`.

---

## Fora desta fase

- Expiração de PENDING, Pix (MP e manual com prazo), reembolso pela política e no-show: Fase 3.
- Bloqueios `EXTERNAL` via iCal e `SyncConflict`: Fase 4.
- Campos FNRH do hóspede, folio e consumo: Fase 5.
- Mapeamento heurístico de `BAD_REQUEST` do Better Auth (Minor 8 da Fase 1): ficou sem alvo depois da allowlist; revisar na Fase 6, junto com o fluxo de verificação de e-mail.
