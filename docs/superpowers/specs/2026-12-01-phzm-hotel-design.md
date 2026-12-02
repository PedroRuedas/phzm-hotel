# Phzm Hotel — Documento de Design (MVP)

- **Data:** 2026-12-01
- **Status:** aprovado por delegação. No fim do brainstorming, o dono do produto pediu para "fazer tudo como recomendado". Todas as decisões abaixo são as opções recomendadas na conversa. As que foram tomadas **sem pergunta explícita** estão marcadas com 🟡 e listadas na seção 17 para revisão.
- **Público:** o dono do produto e qualquer engenheiro que venha a trabalhar no código.

---

## 1. Produto em uma página

**O problema:** pousadas e hotéis pequenos (5–50 quartos) controlam reservas em caderno, planilha e WhatsApp. Isso gera:

- overbooking entre o balcão e as OTAs;
- sinais esquecidos;
- check-in lento;
- nenhuma visão de ocupação ou de faturamento;
- dependência de OTAs que cobram de 15% a 20% por reserva.

**A promessa:** "Reservas organizadas, zero overbooking e mais reservas diretas sem comissão, com Pix e WhatsApp automáticos."

**Sobre "zero overbooking":** dentro do Phzm, o overbooking é **impossível**, porque o banco recusa. Entre canais externos sincronizados por iCal, o atraso de sincronização das OTAs (de 30 min a horas) não depende de nós. Esse risco é **minimizado e alertado**, nunca resolvido em silêncio. O material de venda deve dizer exatamente isso.

**Diferencial adicional, descoberto na pesquisa:** a FNRH Digital é obrigatória desde 20/04/2026 e tem API para sistemas de gestão. Em abril, só cerca de 20% do setor tinha aderido. O envio automático da FNRH é um argumento de venda forte (seção 11).

**Usuários:** Dono, Gerente, Recepção, Limpeza e o Hóspede (sem login).

## 2. Decisões tomadas no brainstorming

| # | Tema | Decisão |
|---|---|---|
| D1 | Ordem das fases | A ordem original (1–6) foi mantida. |
| D2 | Dinheiro do hóspede | Cada hotel conecta **a própria conta Mercado Pago via OAuth**. O Phzm nunca custodia dinheiro de hóspede. |
| D3 | Hotel sem Mercado Pago | **Pix manual** como opção secundária: o hotel informa a chave Pix e a recepção confirma o pagamento. |
| D4 | WhatsApp | **Número único do Phzm** (Cloud API oficial) enviando em nome do hotel, com um botão "Falar com a pousada" que abre o WhatsApp do hotel. O modelo de dados já permite número próprio por hotel no futuro. |
| D5 | Multi-tenant | Banco único, tabelas compartilhadas, `tenantId` em tudo **e RLS no PostgreSQL**. |
| D6 | Hospedagem | **Railway**: app web, worker, cron e Postgres no mesmo projeto. Tudo em Docker para facilitar trocar de provedor. |
| D7 | Sinal e expiração | Sinal configurável (padrão 30%). Reserva pendente **segura o quarto**. Prazo de 30 min no site e de 24h no balcão (os dois configuráveis). Pagamento tardio reativa a reserva se o quarto estiver livre; se não estiver, vira alerta de "pagamento sem reserva". |
| D8 | Cancelamento e no-show | A política fica no plano tarifário (Flexível, Moderada ou Não reembolsável), com um snapshot gravado na reserva. O estorno é confirmado com um clique (Recepção só pode solicitar). O sistema sugere o no-show e a recepção confirma. Cancelamento pelo hotel devolve 100%. |
| D9 | FNRH | **Integração com a API FNRH v2** na Fase 5: envio automático por fila, com status visível, e importação dos pré-check-ins feitos no gov.br. |
| D10 | iCal | Mapeamento por quarto físico. O bloqueio externo entra na constraint de exclusão. Conflito gera alerta e nunca apaga ou move reserva local. Sincroniza a cada 15 min, com alerta de "calendário desatualizado" após 2h sem sucesso. |
| D11 | Planos | Essencial (até 10 quartos) R$ 99, Pousada (até 25) R$ 199, Hotel (até 50) R$ 349. Plano anual com 2 meses grátis. **Trial de 30 dias.** Tolerância de +2 quartos. Pedido de avaliação no WhatsApp desligado por padrão. Preço de fundador de -50% vitalício para os 10 primeiros hotéis. |
| D12 | Cobrança do SaaS | Mercado Pago **do Phzm**: cartão recorrente (`/preapproval`) ou Pix mensal/anual gerado por job. Inadimplência: aviso nos dias 1–7, modo restrito a partir do dia 8, suspensão no dia 60 e exclusão após 12 meses com aviso. |
| D13 | Papéis | Usuário com N vínculos (`Membership`). Papéis fixos: Dono, Gerente, Recepção e Limpeza (matriz na seção 10). A Limpeza entra por PIN num dispositivo autorizado. |
| D14 | Núcleo de reservas | `Reservation` 1→N `Stay`. Tabela única de ocupação `RoomOccupancy`, com `EXCLUDE` sobre um `daterange` de noites `[entrada, saída)`. Grupos são gravados tudo ou nada. |
| D15 | Tarifas | Preço por noite pela regra mais específica (data manual > feriado > temporada > fim de semana > base). Adicional por hóspede extra, estadia mínima, planos tarifários, valores em centavos e snapshot por noite. |
| D16 | Página pública | `https://<domínio>/<slug-do-hotel>`, mais um widget/botão "Reservar" para colar no site, no Instagram e no Google Perfil. Domínio próprio do hotel fica para depois do MVP. |
| D17 | Autenticação | **Better Auth** no lugar de Auth.js (justificativa na seção 4). |
| D18 | Ordem das fases (adendo de 2026-12-02, substitui parte de D1) | Sem cliente piloto, o núcleo vendável vem primeiro: **WhatsApp sai da Fase 4 e vai para a Fase 5**. A Fase 4 fica só com iCal e jobs (expiração, sync, alertas). A verificação da Meta leva semanas e corre em paralelo. Assim que o mapa e o iCal funcionarem, o dono do produto mostra o sistema a 3 a 5 pousadas; o que elas disserem reordena as Fases 5 e 6. |
| D19 | Escolha da unidade (adendo de 2026-12-02) | O hóspede reserva por **tipo de quarto** e o sistema atribui a unidade. O hotel pode marcar um tipo como `guestPicksUnit` (ex.: chalés únicos): aí o site lista as unidades livres e o hóspede escolhe uma. |

## 3. Arquitetura

```
                        ┌──────────────── Railway (1 projeto) ────────────────┐
 Hóspede (site público) │  ┌───────────────┐        ┌─────────────────────┐   │
 Equipe (painel web) ───┼─▶│  web: Next.js  │──SQL──▶│ PostgreSQL 17+       │   │
 Webhooks MP/Meta ──────┼─▶│  App Router    │        │ RLS + EXCLUDE (gist) │   │
                        │  └──────┬────────┘        │ pg-boss (schema pgboss)│  │
                        │         │ enfileira jobs   └─────────▲───────────┘   │
                        │  ┌──────▼────────┐                  │               │
                        │  │ worker: Node   │──────────────────┘               │
                        │  │ pg-boss + cron │                                  │
                        │  └──────┬────────┘                                  │
                        └─────────┼───────────────────────────────────────────┘
                                  ▼
   Mercado Pago (OAuth por hotel + conta Phzm) · WhatsApp Cloud API · API FNRH (Serpro)
   iCal Booking/Airbnb · Storage S3-compatível privado (Cloudflare R2) · E-mail (Resend)
```

- **Monolito modular.** Um repositório com dois processos (`web` e `worker`) e o mesmo código de domínio.
  - `src/modules/<domínio>/` concentra regras de negócio puras e serviços.
  - Route Handlers e Server Actions são finos: validam com Zod, checam permissão e chamam o serviço.
- **Toda integração externa passa por fila** (pg-boss), com retry exponencial e idempotência. Webhooks só **gravam o evento e enfileiram**, e respondem 200 rapidamente.
- **pg-boss** usa o próprio Postgres como fila e cron. Não há Redis, e é um serviço a menos.
- **Relógio injetável** (`Clock`) em todo o domínio, para testar expiração, no-show e fuso.

## 4. Stack (versões checadas em 2026-12-01)

| Camada | Escolha | Por quê |
|---|---|---|
| Web | **Next.js 16** (App Router) + TypeScript estrito | Pedido do usuário. Uma base só para painel, site público e API. |
| UI | **Tailwind CSS 4** + **shadcn/ui** | Pedido do usuário. A identidade visual própria vem da seção 13. |
| ORM | **Prisma 7.x** (estável; não a 8.0 RC) | Pedido do usuário. O que o Prisma não expressa (EXCLUDE, RLS, policies, roles) vai em **SQL nas migrations**. |
| Auth | **Better Auth 1.x** | O Auth.js agora é mantido pela equipe do Better Auth **só com correções de segurança**. O `next-auth` v5 nunca saiu do beta, e a recomendação oficial para projetos novos é o Better Auth ([anúncio](https://better-auth.com/blog/security-update-july-2026)). O Better Auth também tem plugin de **organizações com papéis** (que encaixa no `Membership`), link mágico e rate limit embutido. |
| Validação | **Zod 4** | Pedido do usuário. |
| Fila e cron | **pg-boss 12** | Postgres como fila, com retry, singleton e cron. |
| Testes | **Vitest** (unitários e integração com Postgres real) + **Playwright** (alguns E2E críticos) | |
| Postgres local | **embedded-postgres** (binários reais) quando não há Docker; `docker compose` como alternativa | A máquina de desenvolvimento não tem Docker rodando. A CI usa um service container. |
| Storage | **Cloudflare R2** (S3-compatível) em bucket privado + URLs pré-assinadas curtas | Plano grátis generoso e sem custo de saída. A interface é S3, então dá para trocar. 🟡 |
| E-mail | **Resend** | Convites, link mágico e cobranças. 🟡 |
| Monitoramento | Logs estruturados (pino) + Sentry (plano grátis) | 🟡 |

**Regra de trabalho:** antes de usar qualquer biblioteca, consultar a documentação atual no Context7. Versões exatas ficam travadas no lockfile.

## 5. Multi-tenant e RLS

- Toda tabela de negócio tem `tenant_id uuid not null`. As únicas exceções são as tabelas globais: `user`, `session`, `plan` e `holiday_national`.
- **Dois papéis no Postgres:**
  - `phzm_owner` é dono das tabelas e roda as migrations.
  - `phzm_app` é o usuário da aplicação: **não tem `BYPASSRLS`** e não é dono de nada.
- Todas as tabelas de tenant têm `ENABLE` e `FORCE ROW LEVEL SECURITY`, com esta policy:
  ```sql
  CREATE POLICY tenant_isolation ON <tabela>
    USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
    WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);
  ```
- **`withTenant(tenantId, fn)`** abre uma transação, executa `SELECT set_config('app.tenant_id', $1, true)` (que vale só dentro da transação, o que é seguro com pool de conexões) e roda `fn(tx)`. É a **única** forma de acessar dados de tenant, e quem usa o client "cru" é barrado por lint ou revisão.
- **Fluxos sem sessão** (site público, webhooks, jobs) resolvem o tenant antes de abrir a transação: pelo slug, pelo `external_reference` do pagamento ou pelo payload do job.
- Lookups globais (resolver slug → tenant, token de iCal → quarto) usam **funções `SECURITY DEFINER`** que retornam só o id necessário.
- **Testes obrigatórios de isolamento** (Fase 1, e repetidos em cada módulo novo):
  1. Hotel A não lê, não altera e não apaga linhas do hotel B, mesmo com um `where` esquecido.
  2. Sem `app.tenant_id`, nenhuma linha é retornada.
  3. Inserir com `tenant_id` diferente do contexto falha.

## 6. Modelo de dados (entidades principais)

Convenções:

- Todos os ids são `uuid`.
- Dinheiro em `int` (centavos).
- Datas de estadia em `date`; instantes em `timestamptz` (UTC).
- Cada hotel tem um `timezone` (IANA, padrão `America/Sao_Paulo`).

**Plataforma e acesso**

| Entidade | Campos principais |
|---|---|
| `Tenant` (hotel) | `slug`, `name`, `timezone`, `checkInTime`, `checkOutTime`, `noShowCutoffTime`, `currency=BRL`, `cnpj?`, `cadastur?`, `address`, `branding` (logo, cores, fotos), `whatsappContact`, `status` (TRIAL/ACTIVE/PAST_DUE/RESTRICTED/SUSPENDED) |
| `User` e `Session` | Do Better Auth. |
| `Membership` | `userId`, `tenantId`, `role` (OWNER/MANAGER/FRONT_DESK/HOUSEKEEPING), `pinHash?` |
| `AuthorizedDevice` | Para o login por PIN da Limpeza. |
| `AuditLog` | `tenantId`, `actorUserId`, `action`, `entity`, `entityId`, `metadata`, `ip`, `at`. Append-only: a policy proíbe `UPDATE` e `DELETE`. |

**Inventário e tarifas**

| Entidade | Campos principais |
|---|---|
| `RoomType` | `name`, `description`, `photos[]`, `baseOccupancy`, `maxOccupancy`, `basePrice`, `extraAdultPrice`, `extraChildPrice`, `childMaxAge`, `guestPicksUnit` (D19) |
| `Room` | `roomTypeId`, `name/number`, `floor?`, `active`, `housekeepingStatus` (CLEAN/DIRTY/CLEANING/MAINTENANCE) |
| `RatePlan` | `roomTypeId`, `name`, `cancellationPolicy` (tipo, dias, % de reembolso), `discountPct`, `active`, `publicVisible` |
| `PriceRule` | `roomTypeId`, `kind` (DATE_OVERRIDE/HOLIDAY/SEASON/WEEKEND), `startDate`, `endDate`, `weekdays?`, `amount` ou `pctAdjust`, `minStay?`, `name` |
| `Holiday` | Por tenant (local). `NationalHoliday` é global, gerada por ano. |
| `DepositPolicy` | No tenant: `type` (PCT/FIXED/FULL), `value`, `siteHoldMinutes`, `deskHoldHours` |

**Reservas e ocupação (núcleo)**

| Entidade | Campos principais |
|---|---|
| `Guest` | Dados pessoais no formato FNRH (seção 11). `consentAt`, `consentVersion`. Os campos sensíveis ficam separados em `GuestSensitive`. |
| `Reservation` | `code` (curto, legível), `channel` (DIRECT/DESK/WHATSAPP/BOOKING/AIRBNB/OTHER), `status` (PENDING/CONFIRMED/CHECKED_IN/CHECKED_OUT/CANCELLED/NO_SHOW/EXPIRED), `holdExpiresAt?`, `primaryGuestId`, `totalAmount`, `depositAmount`, `paidAmount` (derivado), `policySnapshot` (json), `notes`, `createdBy?` |
| `Stay` | `reservationId`, `roomId`, `checkIn` (date), `checkOut` (date), `adults`, `children`, `ratePlanId`, `nightlyPrices` (json `[{date, amount, ruleId}]`), `amount`, `status` |
| `StayGuest` | Hóspedes de cada estadia, com `isPrimary` e `guardianGuestId?` para menores. |
| `Block` | `roomId`, `kind` (MAINTENANCE/EXTERNAL), `start`, `end`, `reason`, `icalFeedId?`, `externalUid?` |
| `RoomOccupancy` | `tenantId`, `roomId`, `nights daterange`, `source` (STAY/BLOCK), `stayId?`, `blockId?`, `active bool`. **Constraint de exclusão aqui.** |

**Pagamentos e conta**

| Entidade | Campos principais |
|---|---|
| `PaymentAccount` | Conexão MP do hotel: `mpUserId`, `accessToken` e `refreshToken` **criptografados** (AES-256-GCM, chave em env), `expiresAt`, `pixManualKey?`, `mode` (MP/MANUAL) |
| `Payment` | `reservationId`, `kind` (DEPOSIT/BALANCE/EXTRA/REFUND), `method` (PIX_MP/PIX_MANUAL/CASH/CARD_DESK/TRANSFER), `amount`, `status` (PENDING/APPROVED/REJECTED/EXPIRED/REFUNDED), `providerPaymentId?` (unique), `qrCode?`, `qrCodeBase64?`, `expiresAt?`, `confirmedBy?` |
| `Folio` e `FolioItem` | Conta da estadia: diárias, consumos extras (descrição, qtd, preço) e pagamentos. O saldo é derivado. |
| `RefundRequest` | Solicitação feita pela Recepção e aprovada por Gerente ou Dono. |
| `WebhookEvent` | `provider`, `eventKey` (**unique**), `payload`, `receivedAt`, `processedAt?`, `error?`. É a base da idempotência. |

**Integrações e operação**

| Entidade | Campos principais |
|---|---|
| `IcalFeed` | `roomId`, `provider`, `importUrl` (criptografada), `lastSyncAt`, `lastSuccessAt`, `lastError` |
| `IcalExportToken` | `roomId`, `token` (aleatório, rotacionável) |
| `SyncConflict` | `icalFeedId`, `externalUid`, `nights`, `conflictingStayId`, `status` (OPEN/RESOLVED), `resolution` |
| `MessageLog` | WhatsApp: `template`, `to`, `reservationId`, `status` (QUEUED/SENT/DELIVERED/READ/FAILED), `providerMessageId`, `cost?` |
| `FnrhCredential` | Usuário e chave criptografados. |
| `FnrhSubmission` | `stayGuestId`, `operation`, `status`, `fnrhHospedeId?`, `lastError` |
| `PreCheckin` | Token público por reserva, dados enviados pelo hóspede e uploads. |
| `Document` | `guestId`, `storageKey`, `mime`, `sha256`, `uploadedAt`. Os arquivos ficam no bucket privado. |
| `HousekeepingEvent` | Histórico de mudanças de status do quarto. |
| `Subscription` | `tenantId`, `plan`, `billingCycle`, `status`, `trialEndsAt`, `currentPeriodEnd`, `mpPreapprovalId?`, `founderDiscount` |
| `Invoice` | Cobranças do SaaS. |

## 7. Disponibilidade e prevenção de overbooking

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;
ALTER TABLE room_occupancy ADD CONSTRAINT no_overlap
  EXCLUDE USING gist (room_id WITH =, nights WITH &&) WHERE (active);
```

- `nights = daterange(checkIn, checkOut, '[)')`. Quem sai no dia 10 e quem entra no dia 10 não conflitam.
- **Toda** gravação que ocupa um quarto cria ou atualiza uma `RoomOccupancy` **na mesma transação**. Isso vale para criar, mover ou estender uma reserva, para bloqueio de manutenção e para bloqueio de iCal. Os status que liberam o quarto (CANCELLED, EXPIRED, NO_SHOW nas noites futuras, CHECKED_OUT antecipado) marcam `active=false`, ou encurtam o range.
- Uma violação da constraint (`23P01`) vira o erro de domínio `RoomUnavailableError`, com o quarto e as noites em conflito.
- A **validação na aplicação** consulta a disponibilidade antes, para dar uma resposta amigável. O banco é a **garantia final**, e a corrida entre duas requisições é resolvida por ele.
- **Busca de disponibilidade do site:** para cada tipo de quarto, conta os quartos ativos sem ocupação ativa sobreposta ao período, aplica a estadia mínima e calcula o preço.
- **Testes obrigatórios:**
  - N requisições concorrentes (`Promise.all`) tentando o mesmo quarto e as mesmas noites: exatamente 1 sucesso.
  - Site, balcão e iCal concorrendo pelo mesmo quarto.
  - Arrastar no mapa para cima de uma ocupação é recusado.
  - Grupo com um quarto indisponível: nada é gravado.

## 8. Motor de tarifas

Função pura `quoteStay({roomType, ratePlan, rules, holidays, checkIn, checkOut, adults, children})`. Ela retorna `{nights:[{date, base, extras, ruleId}], subtotal, discount, total, minStayViolated}`.

Precedência de regras para cada noite: `DATE_OVERRIDE > HOLIDAY > SEASON > WEEKEND > basePrice`. Se houver empate dentro do mesmo tipo, vale a regra criada mais recentemente.

Depois aplica:
- os adicionais por hóspede acima de `baseOccupancy`;
- o desconto do plano tarifário;
- e o arredondamento para centavos **só no fim de cada noite**.

A estadia mínima vale pela regra mais restritiva entre as noites do período. É a função mais testada do sistema: testes de tabela cobrem fins de semana, virada de mês e de ano, feriado dentro de temporada, Carnaval e estadia de 1 noite.

## 9. Fluxos principais

### 9.1 Reserva direta pelo site (Pix via Mercado Pago)

1. O hóspede abre `/<slug>`, escolhe as datas e a ocupação e vê os tipos de quarto disponíveis com preço.
2. Monta o carrinho (um ou mais quartos), informa nome, WhatsApp, e-mail e CPF (o CPF é exigido pelo Pix do MP), aceita a política e a privacidade e registra o consentimento.
3. Uma transação cria a `Reservation` PENDING, as `Stay`s e as `RoomOccupancy`s, com `holdExpiresAt = agora + siteHoldMinutes`. É tudo ou nada.
4. O sistema cria o pagamento Pix no MP **com o token do hotel**:
   - `POST /v1/payments` com `payment_method_id=pix`, `transaction_amount=sinal`, `date_of_expiration=holdExpiresAt`, `external_reference=<paymentId>` e `notification_url` contendo o tenant;
   - header `X-Idempotency-Key` = id do `Payment`.
   A tela mostra o QR Code e o copia-e-cola, com contagem regressiva, e consulta o status periodicamente.
5. O webhook do MP:
   - valida a assinatura `x-signature` (HMAC-SHA256 do manifesto `id:<data.id>;request-id:<x-request-id>;ts:<ts>;` com o segredo do app, mais uma janela de tempo);
   - grava o `WebhookEvent` (unique) e enfileira.
   O worker **busca o pagamento na API do MP** (nunca confia no corpo do webhook). Se estiver aprovado e o valor bater, a `Reservation` vira CONFIRMED, o `Payment` vira APPROVED e o sistema enfileira a mensagem de confirmação no WhatsApp e no e-mail.
6. **Expiração:** o job `reservations.expire` roda a cada minuto e expira as reservas PENDING vencidas (`active=false` na ocupação). O QR Code vence junto.
7. **Pagamento tardio:** se o pagamento for aprovado com a reserva já EXPIRED, o sistema tenta reativar as ocupações numa transação. Se der certo, a reserva vira CONFIRMED. Se não der (o quarto foi ocupado), vira `PaymentOrphan` e gera alerta para estorno ou realocação. Nunca sobrescreve outra reserva.

**Pix manual (D3):** o passo 4 mostra a chave Pix do hotel e o valor. A reserva fica PENDING até a recepção clicar em "Confirmar recebimento" (pagamento PIX_MANUAL APPROVED, com o nome de quem confirmou). A expiração é a mesma.

### 9.2 Reserva no balcão ou por WhatsApp
A recepção cria a reserva pelo mapa ou pelo formulário, com o preço calculado e possível ajuste manual (motivo obrigatório e auditado). Ela pode:
- confirmar direto, com pagamento já recebido no balcão;
- ou deixar PENDING com prazo `deskHoldHours` e gerar um **link de pagamento Pix** para mandar ao hóspede.

### 9.3 Mapa de reservas
- Grade de quartos × dias (14 ou 30 dias, com rolagem). As barras são coloridas por status e por canal, e os bloqueios aparecem hachurados.
- Para criar, arrasta numa faixa vazia. Para mover ou mudar a data, arrasta a barra. Antes de gravar, aparece uma confirmação mostrando a diferença de preço. Conflitos são recusados com a explicação.
- **No celular:** vira uma lista por dia e por quarto com ações (o arrastar é só no desktop).

### 9.4 Cancelamento, no-show e estorno
- **Cancelamento:** o sistema calcula o reembolso a partir do `policySnapshot` e da data do cancelamento no fuso do hotel.
  - Se a Recepção cancela, ela gera uma `RefundRequest`; Gerente ou Dono podem cancelar direto.
  - O estorno é feito via `POST /v1/payments/{id}/refunds` (com o token do hotel e idempotência). No Pix manual, só fica registrado.
- **No-show:** depois de `noShowCutoffTime` do dia da chegada, se a reserva não teve check-in, o job a marca como "suspeita de no-show" e notifica. A recepção confirma, o sinal fica retido e as noites futuras são liberadas.
- **Cancelamento pelo hotel:** reembolso de 100%.

### 9.5 iCal
- **Importação:** o job `ical.sync` roda a cada 15 min para cada feed (singleton por feed; o botão "Sincronizar agora" enfileira na hora).
  - O download tem timeout, limite de tamanho e allowlist de esquema https. O parse é tolerante: considera só os VEVENTs com DTSTART e DTEND.
  - O diff é feito pelo `UID`:
    - **novo:** cria o `Block EXTERNAL` com a ocupação. Se o banco recusar (`23P01`), cria um `SyncConflict` e alerta.
    - **alterado:** atualiza o bloco. Se houver conflito, cria um `SyncConflict` e o bloco antigo continua.
    - **sumiu:** desativa o bloco.
  - Grava `lastSuccessAt`. Se o último sucesso tiver mais de 2h, o painel mostra um alerta.
- **Exportação:** `GET /ical/<token>.ics` traz as ocupações ativas do quarto (reservas e bloqueios de manutenção, **exceto** os bloqueios importados desse mesmo provedor, para não criar eco), com `SUMMARY:Indisponível` e sem dados pessoais. A rota tem rate limit.

### 9.6 WhatsApp
- Os templates aprovados ficam no número do Phzm: `reserva_confirmada`, `lembrete_checkin` (X dias antes, padrão 2, com instruções de chegada do hotel), `link_pagamento`, `pre_checkin` e `pos_estadia_avaliacao` (desligado por padrão).
- A fila trata do retry, e o webhook da Meta atualiza o `MessageLog` (entregue ou lida). A assinatura `X-Hub-Signature-256` é validada.
- Só envia se o hóspede tiver aceitado comunicação por WhatsApp no checkout. Respostas do hóspede ao número do Phzm recebem uma resposta automática com o link para o WhatsApp do hotel.

### 9.7 Check-in e check-out
- **Pré-check-in:** um link com token (enviado por WhatsApp) leva a um formulário mobile no formato FNRH, com upload do documento (frente e verso ou passaporte) para o bucket privado e consentimento específico. Quando a chave FNRH estiver configurada, o sistema também importa os pré-check-ins feitos no gov.br.
- **Check-in:** a recepção confere a ficha, completa os dados que faltam e registra o check-in. Isso marca o quarto como ocupado e enfileira o envio para a FNRH.
- **Consumo:** itens lançados no folio durante a estadia.
- **Check-out:** mostra o saldo do folio, registra os pagamentos (Pix MP, Pix manual, dinheiro ou cartão no balcão) e só fecha com saldo zero (ou com uma "pendência" autorizada pelo Gerente). O quarto vira DIRTY e o envio do check-out para a FNRH é enfileirado.

### 9.8 Governança
Tela mobile para a Limpeza com a lista de quartos agrupada por status e indicadores de "sai hoje" e "chega hoje". Um toque muda o status (DIRTY → CLEANING → CLEAN, ou MAINTENANCE com motivo). Cada mudança fica no histórico com quem fez e quando. O status pode ser atualizado ao vivo no painel da recepção via polling de 15 s (MVP). 🟡

### 9.9 Dashboard
Considera um período e o fuso do hotel. Noites disponíveis = quartos ativos × dias − noites bloqueadas por manutenção.
- **Ocupação** = noites vendidas ÷ noites disponíveis.
- **ADR** = receita de diárias ÷ noites vendidas.
- **RevPAR** = receita de diárias ÷ noites disponíveis.
- **Faturamento** = pagamentos aprovados no período (caixa) e receita de diárias (competência). As duas visões são mostradas.
- **Reservas por canal.**
- **Chegadas e saídas de hoje.**

Bloqueios do iCal contam como noites vendidas **de canal externo**, mas sem receita conhecida. Isso é mostrado explicitamente para não distorcer o ADR. As fórmulas têm teste com um dataset fixo.

### 9.10 Assinatura do SaaS
- **Cadastro:** cria o Tenant em TRIAL de 30 dias, o primeiro usuário como OWNER e um onboarding guiado: hotel → tipos de quarto e quartos → tarifas → pagamento (MP ou chave Pix) → iCal → página pública.
- **Cobrança:** cartão via `/preapproval` da conta Phzm, ou um job que gera a cobrança Pix (5 dias antes).
- **Máquina de estados:** TRIAL → ACTIVE → PAST_DUE (dias 1–7) → RESTRICTED (dia 8+) → SUSPENDED (dia 60). Pagar a qualquer momento volta para ACTIVE.
- **Modo RESTRICTED:**
  - o site público mostra "reservas indisponíveis no momento";
  - não dá para criar reservas;
  - o mapa, os check-ins e check-outs de reservas já existentes e o iCal continuam funcionando.
- **Limite de quartos:** `rooms ≤ limite do plano + 2`.

## 10. Permissões (D13)

| Ação | Dono | Gerente | Recepção | Limpeza |
|---|---|---|---|---|
| Assinatura e cobrança | ✅ | — | — | — |
| Usuários e convites | ✅ | ✅ (exceto Dono) | — | — |
| Quartos, tarifas, políticas, integrações | ✅ | ✅ | — | — |
| Dashboard financeiro | ✅ | ✅ | — | — |
| Reservas: criar, editar, mover, cancelar | ✅ | ✅ | ✅ | — |
| Estorno | ✅ | ✅ | solicita | — |
| Ficha com documentos (auditado) | ✅ | ✅ | ✅ | — |
| Check-in/out, folio, pagamentos no balcão | ✅ | ✅ | ✅ | — |
| Status de limpeza e chegadas/saídas sem dados pessoais | ✅ | ✅ | ✅ | ✅ |
| Exportar ou excluir dados de hóspede | ✅ | ✅ | — | — |

Implementação:
- Uma função pura `can(role, action)` com teste de tabela que cobre a matriz inteira.
- A checagem acontece **no servidor** em toda action e rota. A interface só esconde o que o papel não pode fazer.

## 11. FNRH Digital (D9)

- **Base legal:** Portaria MTur nº 41/2025, com o prazo alterado pela Portaria nº 4/2026. Obrigatória desde 20/04/2026.
- **API v2 (manual de 28/01/2026):**
  - homologação: `https://hom-lowcode.serpro.gov.br/FNRH_API/rest/v2/`
  - produção: `https://fnrh.turismo.serpro.gov.br/FNRH_API/rest/v2/`
  - autenticação **Basic** com a chave que cada hotel gera no portal FNRH (exige gov.br e Cadastur).
- **Campos que o modelo `Guest`/`StayGuest` guarda** (espelhando `dados_pessoais`):
  - nome e nome social;
  - tipo de nacionalidade, país de nacionalidade e país de residência (siglas IBGE);
  - gênero e data de nascimento;
  - documento (tipo e número);
  - contato: e-mail, telefone, CEP, logradouro, número, complemento, bairro, cidade (código IBGE) e UF;
  - responsável legal para menores (documento);
  - na ficha: motivo da viagem e meio de transporte.
  Os domínios (gêneros, tipos de documento, motivos, transportes) são **lidos dos endpoints `/dominios/*` e guardados em cache**, nunca codificados à mão.
- **Raça e deficiência** são opcionais na API e, pela LGPD (art. 5º, II), **dados pessoais sensíveis**. Ficam em `GuestSensitive`, só são coletados se o hóspede declarar, com consentimento específico, não aparecem para a Limpeza e todo acesso é auditado.
- **Operações:**
  - `POST /hospedagem/registrar`, com `origem_reserva_id` MEIOHOSPEDAGEM ou OTA, `situacao_hospede` conforme o momento e `cpf_solicitante` do usuário;
  - `PATCH /hospedes/{id}/checkin|checkout|no-show`;
  - `GET /hospedes/pre-checkins`.
  Todas passam pela fila, com retry e status por hóspede.
- **Ainda a validar em homologação** (Fase 5, primeira tarefa): o formato exato de `cidade_id` e se o endpoint `/reservas` deve ser usado em vez de `/hospedagem/registrar` para reservas futuras. 🟡

## 12. Segurança e LGPD

- **Entrada:** Zod em toda fronteira (actions, rotas, webhooks, jobs, parse de iCal).
- **Rate limiting:**
  - rotas públicas (busca, criar reserva, pré-check-in, iCal export, login) com janela deslizante numa tabela do Postgres;
  - por IP e por slug ou token;
  - além do rate limit do Better Auth.
- **Segredos:**
  - todos em variáveis de ambiente; `.env` fica no `.gitignore` e só `.env.example` vai para o repositório;
  - tokens de terceiros guardados no banco são criptografados (AES-256-GCM, `ENCRYPTION_KEY`, com versão da chave para rotação).
- **Documentos:**
  - bucket privado, chave aleatória e URL pré-assinada de 60 s gerada só após checagem de permissão e registro de auditoria;
  - validação de MIME e tamanho (≤ 10 MB) e hash sha256.
- **LGPD:**
  - consentimento versionado no checkout e no pré-check-in;
  - política de privacidade e termos públicos (modelo em `docs/legal/`, **a revisar por advogado**);
  - o hotel é o **controlador** e o Phzm é o **operador**, o que precisa constar nos termos;
  - exportação dos dados do hóspede em JSON+PDF;
  - **anonimização** em vez de exclusão física quando há obrigação legal de guarda (a FNRH já foi enviada ao governo; registros financeiros são anonimizados, mas os valores ficam);
  - log de auditoria de todo acesso a dados sensíveis;
  - retenção configurável.
- **Cabeçalhos:** CSP, HSTS e `X-Frame-Options`. O widget de reserva usa um `frame-ancestors` específico.
- **Webhooks:** assinatura validada, janela de tempo, idempotência por `WebhookEvent.eventKey` e dados reconsultados na API do provedor.

## 13. Interface: direção visual

A interface deve ter a cara de hospitalidade brasileira, acolhedora e calma, e não de painel genérico de SaaS. O `frontend-design` refina isso na Fase 1 e o resultado vira o design system em `docs/design/`.
- **Paleta:**
  - base em areia e linho (off-white quente);
  - texto em verde-mata escuro;
  - acento terracota para ações;
  - verde-sálvia e mostarda suave para status;
  - modo escuro com o mesmo calor.
- **Tipografia:** uma serifada humanista para títulos (por exemplo, Fraunces) e uma sans legível para dados (por exemplo, Inter ou Geist). Números tabulares no mapa e no dashboard.
- **Mobile-first** nas telas de Recepção e Limpeza:
  - alvos de toque ≥ 44 px;
  - ações principais no polegar (barra inferior);
  - funciona em 3G lento, com páginas leves e estados otimistas.
- **Página pública do hotel:** as fotos do hotel são as protagonistas e o Phzm aparece pouco (só "reservas por Phzm" no rodapé).
- **Acessibilidade:** contraste AA, foco visível e status nunca indicado só por cor.

## 14. Estratégia de testes

- **TDD obrigatório** (RED → GREEN → REFACTOR) em todo código de produção.
- **Unitários (Vitest):** tarifas, políticas de cancelamento, máquina de estados de reserva e de assinatura, `can()`, parse de iCal, validação de assinatura de webhook e métricas do dashboard.
- **Integração (Vitest + Postgres real):**
  - RLS e isolamento;
  - constraint de exclusão e concorrência;
  - fluxos de serviço completos com MP, Meta e FNRH **simulados por HTTP** (msw);
  - jobs pg-boss executados de forma síncrona nos testes.
  Cada arquivo de teste usa um schema ou banco limpo.
- **E2E (Playwright, poucos):** cadastro → onboarding → reserva direta com pagamento simulado; check-in/out.
- **Sandbox real** (fora da CI, com checklist manual): Pix no ambiente de testes do MP, templates de WhatsApp e homologação da FNRH.
- **CI (GitHub Actions):** `pnpm install --frozen-lockfile` → lint (ESLint) → type-check (`tsc --noEmit`) → migrations num Postgres service → testes → `next build`.

## 15. Deploy e variáveis de ambiente

- **Railway, um projeto com três serviços:**
  - `web`: `next start`;
  - `worker`: `node dist/worker.js`;
  - Postgres gerenciado com backups.
  `prisma migrate deploy` roda no pre-deploy do `web`. Ambientes `staging` e `production`.
- O `.env.example` documenta todas as variáveis:
  - `DATABASE_URL` (app), `DATABASE_URL_OWNER` (migrations);
  - `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`;
  - `APP_URL`, `ENCRYPTION_KEY`;
  - `MP_CLIENT_ID`, `MP_CLIENT_SECRET`, `MP_WEBHOOK_SECRET`, `MP_PLATFORM_ACCESS_TOKEN` (cobrança do SaaS);
  - `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN`;
  - `FNRH_BASE_URL`;
  - `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`;
  - `RESEND_API_KEY`, `EMAIL_FROM`;
  - `SENTRY_DSN`.
- O README explica o setup local (Postgres embutido ou docker compose), as seeds de demonstração, como rodar o worker e o deploy.

## 16. Fases de entrega (D1, ajustada por D18)

1. **Fundação:**
   - repositório, Next.js, Tailwind e shadcn com tokens visuais;
   - Prisma, papéis do Postgres, RLS e `withTenant`;
   - Better Auth com cadastro de hotel e convites;
   - `Membership` e `can()`, AuditLog;
   - worker pg-boss vazio;
   - CI e `.env.example`.
   - Teste de isolamento verde.
2. **Quartos, tarifas e mapa:**
   - RoomType, Room, RatePlan e PriceRule, feriados;
   - `quoteStay`;
   - Reservation, Stay e RoomOccupancy com EXCLUDE;
   - mapa de reservas, bloqueios de manutenção e reserva de balcão;
   - pagamentos manuais no balcão.
3. **Motor direto e Pix:**
   - página pública e widget;
   - carrinho multi-quarto;
   - OAuth MP e Pix MP com webhook idempotente;
   - Pix manual;
   - expiração, pagamento tardio, cancelamento, estorno e no-show.
4. **iCal e jobs:**
   - import/export iCal, conflitos e alerta de calendário desatualizado;
   - jobs agendados restantes (no-show sugerido, limpeza de rate limit).
5. **WhatsApp, check-in/out, governança e dashboard:**
   - templates e envio de WhatsApp com webhook de status, lembretes (D18);
   - pré-check-in, uploads e ficha;
   - integração FNRH;
   - folio;
   - governança mobile;
   - dashboard;
   - exportação e exclusão LGPD.
6. **Assinatura, landing e onboarding:**
   - planos, trial, cobrança e inadimplência;
   - landing page de venda;
   - onboarding guiado;
   - termos e privacidade;
   - deploy de produção.

Cada fase é feita num worktree ou branch próprio e termina com revisão de código, verificação (testes, lint e build, com a saída mostrada) e as opções de integração.

## 17. Suposições, riscos e pendências do dono do produto

**Decisões tomadas sem pergunta (🟡), revisáveis:**
- R2 para storage, Resend para e-mail, Sentry para monitoramento;
- polling em vez de websockets;
- os pontos da FNRH que dependem da homologação;
- Better Auth no lugar de Auth.js (justificado na seção 4);
- Prisma 7 estável em vez da 8 RC.

**Contas que o dono precisa criar** (nenhuma bloqueia as Fases 1 e 2):
1. Mercado Pago Developers: aplicação com OAuth habilitado e credenciais de teste. É necessária para a Fase 3.
2. Meta Business: verificação de empresa, número de WhatsApp dedicado e aprovação de templates. **Comece cedo:** a verificação pode levar semanas. Necessária para a Fase 4.
3. Um hotel piloto com gov.br e Cadastur para a homologação da FNRH (Fase 5).
4. Railway, Cloudflare R2, Resend, domínio (verificar `phzm.com.br`) e repositório no GitHub (Fase 6, ou antes para a CI).
5. CNPJ (para cobrar a assinatura e verificar a empresa na Meta) e revisão jurídica dos termos e da política de privacidade.

**Riscos:**
- atraso do iCal (mitigado com alerta);
- reclassificação de template pela Meta (custo);
- mudanças na API da FNRH (domínios lidos dinamicamente);
- validade do token OAuth do MP (refresh automático com alerta se falhar);
- nome "Phzm" pouco pronunciável (o nome é configurável: `APP_NAME`).
