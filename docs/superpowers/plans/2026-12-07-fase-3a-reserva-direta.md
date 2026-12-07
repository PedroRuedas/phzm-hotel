# Fase 3A: reserva direta, Pix manual e ciclo da reserva (plano de implementação)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Objetivo:** o hóspede reserva pelo site do hotel com Pix manual. A reserva fica pendente segurando o quarto, a recepção confirma o sinal, e a reserva expira, cancela com reembolso calculado, faz check-in e check-out e pode ser marcada como no-show.

**Arquitetura:**
- Os módulos de domínio ficam em `src/modules/` e as actions continuam finas.
- A página pública não tem sessão: resolve o tenant pelo slug (`tenant_id_by_slug`) e roda tudo dentro de `withTenant` com o papel app.
- O worker (papel owner) faz a expiração por tenant.
- Funções puras (`depositFor`, `refundFor`) concentram as regras de dinheiro.

**Stack:** Next.js 16 App Router (ler `node_modules/next/dist/docs/` antes de usar uma API), Prisma 7 + Postgres 17 (RLS FORCE e EXCLUDE), pg-boss 12, Zod 4, Vitest, Playwright e pnpm.

**Spec:** `docs/superpowers/specs/2026-12-07-fase-3a-reserva-direta-design.md`. A base é `docs/superpowers/specs/2026-12-01-phzm-hotel-design.md`, seções 6, 9.1, 9.2, 9.4 e 12.

## Restrições globais

- **Dinheiro e datas:**
  - Dinheiro sempre em centavos `int`. Nada de float em valores: percentuais usam aritmética inteira e arredondam para cima o sinal e para baixo o reembolso, em centavos.
  - Datas de estadia são `LocalDate`, e "hoje" vem de `todayIn(timezone do hotel)`. Instantes vêm do `now()` injetável (`Clock`/`deps.now`), nunca de `new Date()` solto no domínio.
- **Tabelas de tenant:**
  - Toda tabela nova de tenant tem `tenant_id`, RLS `ENABLE` + `FORCE` com a policy `tenant_isolation`, FKs compostas `(tenant_id, x_id) → pai(tenant_id, id)` ON DELETE RESTRICT, e filtro explícito por `tenantId` em toda query.
  - O teste `rls-structure` precisa continuar verde, e `db:drift` precisa dizer "No difference detected".
  - **Nunca rodar `prisma migrate reset`.**
- **Ocupação:**
  - Só `occupy`, `reshape` e `release` gravam `room_occupancy`.
  - Os erros de banco passam pelo caminho `mapped`/`mapConflict` (23P01 vira `RoomUnavailableError`; 40P01 e P2028 viram `ReservationConflictError`).
- **Actions:**
  - Cada action valida com Zod, chama `requireMembership(headers, slug, <ação>)` e devolve `ActionResult`.
  - Todo `actions.ts` novo entra no `tests/integration/actions-auth.test.ts`.
  - As permissões já existem em `src/server/auth/permissions.ts`:
    - `settings.manage`: configurações;
    - `reservations.write`: confirmar sinal, check-in, check-out e no-show;
    - `refunds.request`: solicitar reembolso;
    - `refunds.approve`: aprovar ou rejeitar e cancelar com reembolso direto.
- **Auditoria:** usar exatamente estas ações:
  - `settings.updated`;
  - `reservation.deposit_confirmed`, `reservation.expired`, `reservation.checked_in`, `reservation.checked_out`, `reservation.no_show`;
  - `refund.requested`, `refund.approved`, `refund.rejected`.

  O cancelamento continua `reservation.cancelled`, agora com `refundAmount` na metadata.
- **Rotas públicas:**
  - `/reservar/<slug>` e `/reservar/<slug>/r/<token>`.
  - `reservar` entra em `RESERVED_SLUGS`.
  - Os limites usam `consumeRateLimit` (`src/server/security/rate-limit.ts`):
    - busca: 60 por IP por minuto;
    - criação: 5 por IP por hora e 30 por hotel por hora.
  - Até 5 quartos por reserva do site.
  - O token tem 32 bytes aleatórios em base64url, e a busca por token ocorre dentro do tenant.
- **Valores padrão:**
  - sinal: `PCT` 30;
  - `siteHoldMinutes` 30;
  - `deskHoldHours` 24;
  - `noShowCutoffTime` "18:00";
  - `publicBookingEnabled` false.

  A reserva pelo site só fica disponível com `publicBookingEnabled` **e** uma chave Pix preenchida.
- **Consentimento:** a versão atual é a constante `CONSENT_VERSION = '2026-12-07'`, exportada de `src/modules/booking/consent.ts`.
- **Interface:**
  - textos em pt-BR, alvos de toque ≥ 44 px e status nunca indicado só por cor;
  - a página pública usa a marca do hotel quando existe, pelo mesmo `<style>` de `brandStyleSheet`, e mostra "Reservas por Phzm Hotel" no rodapé.
- **Commits:** terminam com `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **Corrida pelo último quarto:** dois hóspedes no site e um no balcão pedem o mesmo quarto ao mesmo tempo. Só um consegue, e os outros recebem "Quarto ocupado nessas datas." sem nada gravado. O teste fica na Task 5.
2. **Preço vindo do cliente:** o formulário público manda preço, total ou `ratePlanId` não público. O servidor ignora o preço, recalcula, e recusa um plano que não seja `publicVisible`. O teste fica na Task 5.
3. **Expiração e confirmação ao mesmo tempo:** a recepção confirma o sinal no mesmo instante em que o job expira a reserva. O resultado é consistente: ou CONFIRMED com as ocupações ativas, ou EXPIRED com elas liberadas. Nunca CONFIRMED sem ocupação. O teste fica na Task 4.
4. **Fronteira do prazo de reembolso no fuso:** um cancelamento às 23:30 de São Paulo cai no dia local, não no dia UTC. O teste fica na Task 7.
5. **Token de outra reserva ou de outro hotel:** `/reservar/a/r/<token-do-hotel-b>` responde 404 igual ao de um token inexistente. O teste fica na Task 6.

---

### Task 1: Configurações do hotel (dados, serviço e tela)

**Arquivos:**
- Modificar: `prisma/schema.prisma`; `src/app/(app)/[tenantSlug]/_shell/nav-items.ts` ("Configurações" passa a estar disponível); `src/modules/demo/seed-demo.ts` (a demo liga a reserva pelo site, com uma chave Pix fictícia `pix@pousada-demo.local`, tipo e-mail).
- Criar:
  - a migration `prisma/migrations/20261207090000_tenant_settings/migration.sql`;
  - `src/modules/settings/settings.ts` e `src/modules/settings/deposit.ts`;
  - `src/app/(app)/[tenantSlug]/configuracoes/{page.tsx,actions.ts,settings-form.tsx}`.
- Testes: `tests/unit/deposit.test.ts`, `tests/integration/settings.test.ts` e o `actions-auth`.

**Interfaces (produz):**
- Modelo `TenantSettings` (`tenant_settings`, 1:1 com `tenant`, PK `tenant_id`, RLS):
  - `depositType` enum `PCT FIXED FULL`, `depositValue Int`;
  - `siteHoldMinutes Int`, `deskHoldHours Int`, `noShowCutoffTime String` (HH:MM);
  - `pixKey String?`, `pixKeyType` enum `CPF CNPJ EMAIL PHONE RANDOM`?, `pixHolderName String?`;
  - `whatsappContact String?` (E.164), `addressLine String?`, `publicDescription String?`;
  - `publicBookingEnabled Boolean`, `updatedAt`.
  - CHECKs:
    - `deposit_value >= 0`, e `<= 100` quando `PCT`;
    - `site_hold_minutes` entre 10 e 120;
    - `desk_hold_hours` entre 1 e 168.
- `depositFor(total: number, policy: { type: 'PCT'|'FIXED'|'FULL'; value: number }): number`:
  - `PCT` usa `ceil(total*value/100)` com aritmética inteira;
  - `FIXED` usa `min(value, total)`;
  - `FULL` usa `total`;
  - o resultado fica sempre entre 0 e `total`.
- Leitura e escrita:
  - `getSettings(tx, tenantId): Promise<SettingsView>` devolve os padrões das Restrições globais se ainda não existe linha. A linha é criada só na primeira gravação.
  - `getTenantSettings(headers, slug)` exige `settings.manage`.
  - `updateTenantSettings(headers, slug, patch)`:
    - exige `settings.manage`;
    - valida com Zod **sem `.default()`** no schema do patch (armadilha do Zod 4 `.partial()`);
    - faz upsert e grava audit `settings.updated` com as chaves alteradas, sem valores da chave Pix.
- Tela `/<slug>/configuracoes`:
  - seções "Sinal e prazos", "Pix" e "Página de reservas";
  - na última, o link público e um trecho HTML de botão "Reservar" pronto para copiar.

- [ ] **Passo 1: Testes que falham.**
  - `deposit.test.ts`, em tabela:
    - `PCT 30` de 10001 dá 3001;
    - `FIXED` maior que o total dá o total;
    - `FULL` dá o total;
    - total 0 dá 0.
  - `settings.test.ts`:
    - os padrões aparecem sem linha;
    - a atualização parcial preserva os outros campos;
    - a Recepção recebe `ForbiddenError`;
    - o audit não contém a chave Pix;
    - o CHECK recusa `PCT 101` (insert cru pela conexão owner);
    - isolamento: o hotel B não lê as configurações de A.
- [ ] **Passo 2:** RED, depois implementar, depois GREEN. Rodar também `rls-structure`, `db:drift` (com `SHADOW_DATABASE_URL` do `.env.example`) e `actions-auth`.
- [ ] **Passo 3: Commit** `feat(settings): sinal, prazos, Pix manual e página de reservas por hotel`.

### Task 2: Reserva com sinal, token e consentimento, e reembolso puro

**Arquivos:**
- Modificar: `prisma/schema.prisma`.
- Criar:
  - a migration `prisma/migrations/20261207100000_booking/migration.sql`;
  - `src/modules/booking/consent.ts`;
  - `src/modules/booking/refund-policy.ts`.
- Testes: `tests/unit/refund-policy.test.ts`, `tests/integration/booking-schema.test.ts`.

**Interfaces (produz):**
- `reservation`:
  - `depositAmount Int @default(0)` com `CHECK (deposit_amount >= 0 AND deposit_amount <= total)`;
  - `publicToken String?` unique;
  - `consentVersion String?` e `consentAt DateTime?`.
- `guest`: `consentVersion String?` e `consentAt DateTime?`.
- `RefundRequest` (`refund_request`, RLS, FKs compostas):
  - `id`, `tenantId`, `reservationId`, `amount Int` (> 0), `reason String`;
  - `status` enum `PENDING APPROVED REJECTED`;
  - `requestedByUserId`, `decidedByUserId?`, `decidedAt?`, `createdAt`;
  - unique parcial: só um `PENDING` por reserva.
- `CONSENT_VERSION = '2026-12-07'`.
- `refundFor({ policy: CancellationPolicy, paid: number, checkIn: LocalDate, cancelledOn: LocalDate, byHotel: boolean }): { amount: number; pct: number; free: boolean }`:
  - `byHotel` dá 100%;
  - se `daysUntil(cancelledOn, checkIn) >= policy.freeUntilDays`, dá 100%;
  - senão, `refundPctAfter`;
  - o valor é `floor(paid*pct/100)`;
  - `paid <= 0` dá 0.

  O chamador converte o instante em `cancelledOn` com `todayIn(timezone)`.

- [ ] **Passo 1: Testes que falham.**
  - `refund-policy.test.ts`, em tabela:
    - Flexível `{1,0}`: cancelado 1 dia antes dá 100%; no próprio dia dá 0%.
    - Moderada `{7,50}`: 7 dias antes dá 100%; 6 dias antes dá 50%, com `floor` em valores ímpares.
    - Não reembolsável dá 0.
    - `byHotel` dá 100% em qualquer política.
    - `paid` 0 dá 0.
  - `booking-schema.test.ts`:
    - o CHECK recusa `deposit_amount > total`;
    - um segundo `refund_request` PENDING na mesma reserva dá 23505;
    - `public_token` duplicado dá 23505;
    - RLS em `refund_request`.
- [ ] **Passo 2:** RED, depois GREEN, mais `rls-structure` e `db:drift`. **Commit** `feat(booking): sinal, token público, consentimento e regra de reembolso`.

### Task 3: Sinal pendente no balcão e confirmação do Pix manual

**Arquivos:**
- Modificar:
  - `src/modules/reservations/desk.ts`, para aceitar `awaitDeposit?: boolean`;
  - `src/modules/reservations/payments.ts`;
  - as telas `reservas/nova` (opção "Aguardar sinal (segura o quarto por N horas)"), `reservas/[code]` (botão "Confirmar recebimento do sinal") e `reservas/page.tsx` (filtro "Aguardando sinal").
- Criar: `src/modules/reservations/deposit.ts`.
- Testes: `tests/integration/deposit-confirm.test.ts` e o e2e `tests/e2e/reservations.spec.ts` (um caso novo).

**Interfaces:**
- Consome: `getSettings` e `depositFor` (Task 1); `depositAmount` (Task 2).
- Produz:
  - `createDeskReservation`, quando chamado com `awaitDeposit: true`:
    - cria a reserva com status `PENDING`;
    - define `holdExpiresAt = now + deskHoldHours`;
    - grava `depositAmount = depositFor(total, settings)`;
    - registra o audit `reservation.created`, com `awaitDeposit` na metadata.
  - Sem `awaitDeposit`, o comportamento atual continua igual, com `depositAmount = depositFor(...)` também.
  - `confirmDeposit(headers, slug, { reservationId, method: 'PIX_MANUAL'|'CASH'|'CARD_DESK'|'TRANSFER', amount? }): Promise<{ reactivated: boolean }>`:
    - exige `reservations.write`;
    - `amount` padrão = `depositAmount`;
    - grava um `Payment` DEPOSIT APPROVED com `confirmedByUserId`;
    - a reserva passa de `PENDING` para `CONFIRMED` e `holdExpiresAt` fica null;
    - em reserva `EXPIRED`, reocupa as mesmas noites e quartos (`occupy` para cada estadia, tudo ou nada, com `lockRooms`). Se der certo, a reserva vira `CONFIRMED` com `reactivated: true`. Se der `RoomUnavailableError`, a confirmação é recusada com `LateDepositRoomTakenError`, mensagem "O quarto já foi ocupado por outra reserva. Devolva o Pix ao hóspede ou faça uma nova reserva.", e nada é gravado;
    - em qualquer outro status, dá `InvalidTransitionError`;
    - grava o audit `reservation.deposit_confirmed` com `reactivated`.

- [ ] **Passo 1: Testes que falham.**
  - Balcão com `awaitDeposit` fica PENDING, com o prazo certo (`now` injetado) e o sinal em 30%.
  - Confirmar uma reserva PENDING a deixa CONFIRMED, com o pagamento gravado e o saldo correto.
  - Confirmar uma EXPIRED com o quarto livre a reativa.
  - Confirmar uma EXPIRED com o quarto já tomado dá `LateDepositRoomTakenError`, sem mudar nada.
  - Confirmar uma CANCELLED dá `InvalidTransitionError`.
  - A Limpeza recebe `ForbiddenError`.
  - e2e: criar no balcão com "Aguardar sinal", ver o selo "Aguardando sinal", confirmar e ver "Confirmada".
- [ ] **Passo 2:** RED, depois GREEN. **Commit** `feat(reservations): sinal pendente no balcão e confirmação do Pix manual`.

### Task 4: Expiração automática

**Arquivos:**
- Modificar: `src/worker/boss.ts`.
- Criar:
  - `src/worker/jobs/expire-reservations.ts`;
  - `src/modules/reservations/expire.ts`.
- Testes: `tests/integration/expire.test.ts`.

**Interfaces:**
- `expireDueReservations(ownerDb, now: Date): Promise<{ expired: number }>`:
  - para cada tenant com PENDING vencida (uma consulta global pela conexão owner que devolve só os ids dos tenants), roda dentro de `withTenant`, com o papel e a função que os jobs já usam; seguir o padrão de `src/worker/jobs/purge-rate-limit.ts`;
  - trava cada reserva `FOR UPDATE`, confere de novo `status = PENDING AND hold_expires_at <= now`, libera as ocupações, marca `EXPIRED` e grava o audit `reservation.expired` com ator nulo.
- A fila `QUEUES.expireReservations = 'reservations.expire'` usa o cron `* * * * *`.

- [ ] **Passo 1: Testes que falham.**
  - Uma PENDING vencida passa a EXPIRED e libera o quarto, que um novo `occupy` consegue ocupar.
  - Uma PENDING dentro do prazo não muda.
  - Uma CONFIRMED não muda.
  - Duas execuções seguidas expiram só uma vez (o audit é contado uma vez).
  - Review Focus 3: `Promise.allSettled([confirmDeposit, expireDueReservations])` na mesma reserva vencida. O estado final é uma das duas opções consistentes, sem CONFIRMED com ocupação inativa (repetir 10 vezes).
  - Dois hotéis: expira os dois sem misturar.
- [ ] **Passo 2:** RED, depois GREEN. **Commit** `feat(worker): expiração de reservas pendentes a cada minuto`.

### Task 5: Busca e criação da reserva pública (serviço)

**Arquivos:**
- Criar:
  - `src/modules/booking/public-search.ts`;
  - `src/modules/booking/public-booking.ts`.
- Modificar:
  - `src/modules/reservations/desk.ts`, extraindo o núcleo tudo ou nada para um `createReservationCore(tx, tenantId, parsed, { channel, status, holdExpiresAt, depositAmount, publicToken?, consent?, actorUserId? })` que o balcão e o site usam;
  - `src/modules/tenants/slug.ts`, adicionando `reservar`.
- Testes: `tests/integration/public-booking.test.ts`.

**Interfaces:**
- `resolvePublicHotel(slug): Promise<{ tenantId, name, brand, settings: PublicSettings } | null>`:
  - devolve null se o slug é inválido ou não existe, ou se a reserva pelo site está desligada ou sem chave Pix, sempre com o mesmo null;
  - `PublicSettings` traz só `{ depositType, depositValue, siteHoldMinutes, pixKey, pixKeyType, pixHolderName, whatsappContact, addressLine, publicDescription }`.
- `searchAvailability(slug, { checkIn, checkOut, adults, children }, ip): Promise<SearchResult>`:
  - limite de 60 buscas por IP por minuto, com `RateLimitedError`;
  - devolve, por tipo de quarto com unidade livre e ocupação compatível, o nome, a descrição, as fotos, o número de quartos livres, os planos `publicVisible` com `quoteStay` (total e noites), `minStayViolated` e a política;
  - `guestPicksUnit` também lista as unidades livres `{ roomId, name }`.
- `createPublicReservation(slug, input, ip, deps?: { now?, generateToken? }): Promise<{ token: string; code: string }>`:
  - entrada:
    - `guest { name, phone (E.164 obrigatório), email (obrigatório) }`;
    - `items: Array<{ roomTypeId, ratePlanId, roomId?, checkIn, checkOut, adults, children }>` (1 a 5);
    - `consent: true`;
  - limites de 5 por IP por hora e 30 por hotel por hora;
  - recusa um plano que não seja `publicVisible` ou que seja de outro tipo (`PublicPlanError`);
  - atribui a unidade:
    - usa o `roomId` quando o tipo é `guestPicksUnit` e a unidade está livre;
    - senão, pega o primeiro quarto ativo livre do tipo por `sort_order`/nome, sem repetir dentro do carrinho;
  - chama `createReservationCore` com canal `DIRECT`, status `PENDING`, `holdExpiresAt = now + siteHoldMinutes`, `depositAmount = depositFor(total, settings)`, token e consentimento (`CONSENT_VERSION` e now, na reserva e no hóspede);
  - grava o audit `reservation.created` com o ator nulo e `channel: 'DIRECT'`;
  - nenhum preço vindo do cliente é aceito: o schema nem tem campo de preço.

- [ ] **Passo 1: Testes que falham.**
  - A busca devolve tipos com disponibilidade e preço iguais ao `quoteStay`, sem planos não públicos e sem quartos inativos.
  - `minStay` é sinalizado.
  - Um hotel desligado dá null e a busca dá 404.
  - A criação gera PENDING com o prazo e o sinal corretos, o token tem 43 caracteres base64url, e o consentimento fica gravado.
  - Um carrinho de 2 tipos atribui unidades distintas.
  - `guestPicksUnit` respeita a unidade escolhida.
  - Review Focus 2: um plano não público ou de outro tipo dá `PublicPlanError`; um campo `total` extra no input é ignorado e não altera o preço.
  - Review Focus 1: 3 site + 1 balcão concorrendo pelo último quarto dá exatamente 1 sucesso e `RoomUnavailableError` nos outros, com contagens de `reservation`, `stay`, `guest` e `room_occupancy` sem resíduos.
  - O 6º pedido do mesmo IP na hora dá `RateLimitedError`.
- [ ] **Passo 2:** RED, depois GREEN, e rodar a suíte de `desk` inteira (o refactor não pode mudar o comportamento do balcão). **Commit** `feat(booking): busca de disponibilidade e reserva pública com sinal e prazo`.

### Task 6: Páginas públicas (reservar e pagamento)

**Arquivos:**
- Criar:
  - `src/app/(public-booking)/reservar/[tenantSlug]/{layout.tsx,page.tsx,booking-flow.tsx,actions.ts}`;
  - `src/app/(public-booking)/reservar/[tenantSlug]/r/[token]/{page.tsx,status-poller.tsx}`;
  - `src/modules/booking/public-reservation-view.ts`.
- Testes: `tests/integration/public-reservation-view.test.ts`, `tests/e2e/public-booking.spec.ts`.

**Interfaces:**
- `getPublicReservationView(slug, token): Promise<PublicReservationView | null>` traz:
  - código, status, `holdExpiresAt`, valor do sinal, total e estadias (tipo, datas e pessoas);
  - nome do hóspede e e-mail mascarado (`j***@g***.com`);
  - os dados Pix do hotel enquanto a reserva estiver PENDING, e a política.

  Um token de outro hotel ou inexistente dá null, e a página responde 404 (`notFound()`).
- As actions públicas `searchAction` e `createReservationAction` pegam o IP do header (como o cadastro já faz) e, depois de criar, fazem `redirect` para `/reservar/<slug>/r/<token>`.
- A página de pagamento:
  - mostra a contagem regressiva até `holdExpiresAt`, a chave Pix com "Copiar" e o valor do sinal;
  - consulta a cada 15 s numa rota GET leve do mesmo segmento, com o mesmo limite de busca, até a reserva ficar `CONFIRMED` ou `EXPIRED`;
  - nos estados finais, mostra "Reserva confirmada" ou "O prazo acabou", com o WhatsApp do hotel.
- O layout usa a marca (`getPublicBrand` e `brandStyleSheet`), com "Reservas por Phzm Hotel" no rodapé e `noindex` em `/r/<token>`.

- [ ] **Passo 1: Testes que falham.**
  - View: dados mascarados; Review Focus 5 (token do hotel B na URL do hotel A dá null, igual a um token inexistente); Pix omitido quando CONFIRMED.
  - e2e no celular (390 px):
    - buscar datas, escolher um quarto, preencher, aceitar e criar;
    - a tela de pagamento mostra o código, o valor do sinal e a chave Pix;
    - a recepção confirma pela ficha (outro contexto logado) e a página do hóspede passa a mostrar "Reserva confirmada";
    - sem rolagem lateral, com alvos de 44 px.
  - e2e no desktop: com a marca `hotel-lider` aplicada, `--primary` da marca na página pública.
- [ ] **Passo 2:** RED, depois GREEN. Rodar o Playwright completo numa config temporária na porta 3101 e apagá-la depois. **Commit** `feat(booking): página pública de reservas e tela de pagamento Pix`.

### Task 7: Cancelamento com reembolso e solicitações

**Arquivos:**
- Modificar:
  - `src/modules/reservations/change.ts` (`cancelReservation`);
  - a ficha `reservas/[code]` (diálogo de cancelamento com o reembolso calculado e a opção "Cancelado pelo hotel");
  - `reservas/page.tsx` (contador "Reembolsos a aprovar" para quem pode aprovar).
- Criar: `src/modules/reservations/refunds.ts`.
- Testes: `tests/integration/refunds.test.ts`.

**Interfaces:**
- `previewCancellation(headers, slug, { reservationId, byHotel }): Promise<{ paid, refund: { amount, pct, free } }>`. Usa `refundFor` com `cancelledOn = todayIn(tz, now)`.
- `cancelReservation(headers, slug, { reservationId, reason?, byHotel?, refundMethod? })`:
  - **quem tem `refunds.approve`:** cancela e, se o reembolso for maior que 0, grava o `Payment` `REFUND` APPROVED com valor positivo na coluna e `kind REFUND` (o saldo já trata REFUND como negativo) e o método `refundMethod` (padrão: o método do maior pagamento aprovado);
  - **quem só tem `refunds.request` e o reembolso é maior que 0:** cria o `RefundRequest` PENDING e cancela a reserva, liberando os quartos. O dinheiro só sai na aprovação;
  - sem nada pago, só cancela;
  - grava o audit `reservation.cancelled` com `{ refundAmount, byHotel }`.
- Solicitações:
  - `approveRefund(headers, slug, { requestId, method })` exige `refunds.approve`, grava o `Payment` REFUND, passa a solicitação para APPROVED e audita `refund.approved`;
  - `rejectRefund(headers, slug, { requestId, reason })` passa para REJECTED e audita `refund.rejected`;
  - a criação da solicitação audita `refund.requested`.

- [ ] **Passo 1: Testes que falham.**
  - Gerente, Moderada, 10 dias antes, pago 3000: reembolso de 3000 gravado, saldo correto.
  - Gerente, 3 dias antes: 1500.
  - Recepção: cria a solicitação PENDING, a reserva fica CANCELLED, ainda sem pagamento REFUND; o Gerente aprova e o REFUND é gravado.
  - Rejeitar: sem pagamento.
  - `byHotel`: 100% mesmo em Não reembolsável.
  - Review Focus 4: `now` = 2026-03-09T02:30Z (23:30 de 08/03 em São Paulo) com check-in em 15/03 e Moderada `{7,50}` dá 100%, porque o dia local é 08/03.
  - A Recepção tentando `approveRefund` recebe `ForbiddenError`.
- [ ] **Passo 2:** RED, depois GREEN. **Commit** `feat(reservations): cancelamento com reembolso pela política e aprovação de estorno`.

### Task 8: Check-in, check-out e no-show

**Arquivos:**
- Criar: `src/modules/reservations/lifecycle.ts`.
- Modificar: a ficha `reservas/[code]` (botões contextuais) e o mapa (barra CHECKED_IN, se ainda não houver o estado).
- Testes: `tests/integration/lifecycle.test.ts`.

**Interfaces:**
- `checkIn(headers, slug, { reservationId })`:
  - aceita só `CONFIRMED`, e a partir do dia do check-in da primeira estadia (`todayIn`);
  - resultado: `CHECKED_IN`;
  - audit `reservation.checked_in`.
- `checkOut(headers, slug, { reservationId })`:
  - aceita só `CHECKED_IN`, e o resultado é `CHECKED_OUT`;
  - se hoje for antes do check-out de uma estadia, faz `reshape` da estadia para terminar hoje, liberando as noites futuras, e grava o novo `checkOut` da estadia sem mudar o `total` (o ajuste financeiro fica para o folio da Fase 5);
  - audit `reservation.checked_out` com `early: boolean`.
- `markNoShow(headers, slug, { reservationId })`:
  - aceita só `CONFIRMED`, e só quando `now` no fuso do hotel é igual ou posterior a `checkIn` + `noShowCutoffTime` da primeira estadia;
  - resultado: `NO_SHOW`;
  - libera **todas** as ocupações; o sinal fica retido, sem reembolso;
  - audit `reservation.no_show`.
- Todos exigem `reservations.write`. Uma transição fora da regra dá `InvalidTransitionError`, com uma mensagem pt-BR clara do motivo (ex.: "O check-in só pode ser feito a partir de 15/03.").

- [ ] **Passo 1: Testes que falham.**
  - Check-in antes do dia é recusado; no dia, OK.
  - Check-out no último dia: `early` false.
  - Check-out antecipado: a ocupação é encurtada e o quarto fica livre para as noites seguintes (um novo `occupy` OK).
  - No-show antes do corte é recusado; depois do corte, OK, com o quarto liberado e o pagamento mantido.
  - No-show de reserva CHECKED_IN é recusado.
  - A Limpeza recebe `ForbiddenError`.
- [ ] **Passo 2:** RED, depois GREEN. **Commit** `feat(reservations): check-in, check-out (com saída antecipada) e no-show`.

### Task 9: Fechamento (seeds, README, skill e verificação)

**Arquivos:**
- Modificar:
  - `src/modules/demo/seed-demo.ts` e `src/modules/demo/seed-pilot.ts` (o piloto liga a página pública com uma chave Pix fictícia de teste e uma reserva PENDING de exemplo);
  - `README.md` (seção "Fase 3A");
  - `.claude/skills/hotel-branding/SKILL.md` (a página pública também usa a marca; conferir `/reservar/<slug>` na verificação visual).
- Testes: o teste de seed existente, atualizado.

- [ ] **Passo 1:** Atualizar as seeds e o teste de idempotência delas.
- [ ] **Passo 2:** README: link público, como testar o fluxo (reservar como hóspede numa aba anônima, confirmar o sinal no painel, deixar expirar com o worker rodando `pnpm worker:dev`) e o que fica para a 3B.
- [ ] **Passo 3:** Verificação completa: `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm db:drift`, `pnpm test`, o Playwright completo (porta temporária), `pnpm build` e `pnpm worker:build`. Tudo com exit 0.
- [ ] **Passo 4: Commit** `docs: Fase 3A no README, seeds com reserva pelo site e skill de marca`.
