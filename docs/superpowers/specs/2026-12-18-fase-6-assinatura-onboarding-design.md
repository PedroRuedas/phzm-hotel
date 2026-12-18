# Fase 6: assinatura, onboarding, landing e preparo do deploy

Status: aprovado por delegação. O dono do produto pediu em 2026-12-02 que as decisões fossem tomadas
sem perguntar, e repetiu em 2026-12-18 ("pode continuar com as fases faltantes"). As decisões tomadas
sem pergunta estão marcadas com 🟡 e podem ser revistas.

## 1. Intenção e porquê

A spec geral (seção 16, item 6) fecha o produto vendável com cinco frentes:
- planos, trial, cobrança e inadimplência;
- landing de venda;
- onboarding guiado;
- termos e privacidade;
- deploy de produção.

Hoje o cadastro (`/cadastro`) já cria o hotel em `TRIAL` de 30 dias e o painel mostra o selo
"N dias de teste". Faltam três coisas: o teste não acaba em nada, não há como pagar, e o hotel novo
cai num painel vazio sem saber por onde começar.

A Fase 5B (WhatsApp, FNRH, R2) espera contas externas. A Fase 6 vem antes porque sem ela não dá para
vender: o primeiro hotel pagante precisa de cadastro, de onboarding e de um jeito de pagar.

**Divisão 🟡:**

- **6A (esta spec, sem conta externa obrigatória):**
  - planos e limite de quartos;
  - a máquina de estados da assinatura, rodada por job diário;
  - o modo restrito;
  - a página "Assinatura", que gera o Pix mensal ou anual pela conta Mercado Pago da Phzm e roda com
    o cliente MP falso no dev e no E2E;
  - a confirmação manual do pagamento pelo administrador da plataforma;
  - o onboarding guiado;
  - a landing com preços;
  - os rascunhos de termos e de privacidade;
  - o Dockerfile e o roteiro de deploy no Railway.
- **6B (depois, depende do dono):**
  - criar a conta Railway, o domínio, o Resend e o Sentry, e subir de fato;
  - cobrança recorrente no cartão (`/preapproval`);
  - revisão jurídica dos termos.

## 2. Objetivos, não objetivos e anti-objetivos

**Objetivos**

1. **Planos.** Cada hotel tem um plano:
   - Essencial: até 10 quartos, R$ 99/mês;
   - Pousada: até 25 quartos, R$ 199/mês;
   - Hotel: até 50 quartos, R$ 349/mês.

   Também tem um ciclo, mensal ou anual (o anual custa 10 meses). Cadastrar quarto acima do limite
   do plano + 2 é recusado, com a mensagem "Seu plano permite até N quartos. Troque de plano para
   cadastrar mais." (D11).
2. **Assinatura.** O teste de 30 dias termina. Daí em diante o hotel paga por Pix gerado na página
   "Assinatura" (só o Dono, `billing.manage`). O pagamento aprovado leva a `ACTIVE` e estende o
   período.
3. **Inadimplência.** A máquina de estados da seção 9.10 roda num job diário:
   - `TRIAL` passa a `PAST_DUE` no dia seguinte ao fim do teste, se não houver pagamento;
   - `ACTIVE` passa a `PAST_DUE` no dia seguinte ao fim do período;
   - `PAST_DUE` passa a `RESTRICTED` no 8º dia;
   - `RESTRICTED` passa a `SUSPENDED` no 60º dia.

   Pagar em qualquer estado volta para `ACTIVE`.
4. **Modo restrito.** Em `RESTRICTED`:
   - a vitrine mostra "Reservas indisponíveis no momento";
   - não dá para criar reservas, nem no balcão nem na vitrine;
   - mapa, check-in e check-out das reservas que já existem, conta da estadia, governança e iCal
     continuam funcionando.

   Em `SUSPENDED`:
   - o painel mostra só a página "Assinatura" e a exportação LGPD;
   - a vitrine some.
5. **Onboarding.** O hotel novo vê em "Hoje" um checklist "Primeiros passos" com seis itens. Cada um
   marca sozinho quando o dado existe:
   1. dados do hotel;
   2. tipos de quarto e quartos;
   3. tarifas;
   4. recebimento (Mercado Pago conectado ou chave Pix manual);
   5. calendários iCal (opcional);
   6. vitrine publicada.

   Cada item leva à tela certa. O checklist some quando os itens obrigatórios estão feitos, ou se o
   Dono clicar em "Esconder".
6. **Landing.** A página inicial ganha:
   - a seção de preços, com os três planos, o anual e o "Preço de fundador";
   - as perguntas frequentes;
   - os links para Termos e Privacidade.
7. **Termos e privacidade.** As páginas `/termos` e `/privacidade` ficam em pt-BR claro e marcadas
   "versão para revisão jurídica". O cadastro passa a exigir o aceite e grava a versão aceita.
8. **Deploy preparado.**
   - Um `Dockerfile`, multi-stage, com dois alvos: `web` e `worker`.
   - O `railway.json` / roteiro.
   - O `.env.example` completo.
   - Uma seção "Deploy" no README, com o passo a passo para o dono subir no Railway quando criar a
     conta.

**Não objetivos (6A)**

- Cartão de crédito recorrente.
- Nota fiscal.
- Troca automática de plano com cobrança proporcional. A troca vale a partir do próximo pagamento 🟡.
- Painel completo de administração da plataforma. Basta uma tela mínima para o administrador
  confirmar o pagamento manual e dar o preço de fundador.
- E-mails de cobrança. Ficam para a 6B, com o Resend. Nesta fase, os avisos ficam no painel.

**Anti-objetivos**

- Bloquear a operação de hóspedes que já estão no hotel por falta de pagamento. O check-out sempre
  funciona, em qualquer estado que não seja `SUSPENDED`. Em `SUSPENDED` também, se houver hóspede
  hospedado (ver §5.3).
- Apagar dados de um hotel suspenso. Nada é apagado automaticamente.
- Misturar o dinheiro do hotel com o da Phzm. A assinatura usa a conta MP da plataforma
  (`MP_PLATFORM_ACCESS_TOKEN`), nunca o token OAuth do hotel.

## 3. Restrições

- Tudo o que já vale nas fases anteriores:
  - valores em centavos;
  - `now` injetável;
  - RLS ENABLE + FORCE em tabela nova com `tenant_id`;
  - permissões só de `permissions.ts`;
  - auditoria sem dado pessoal;
  - pt-BR;
  - alvos de 44 px;
  - nenhuma migração destrutiva;
  - testes nunca no Postgres de dev (54320).
- **Estado da assinatura.** `Tenant.status` continua sendo a fonte do estado, porque o site público e
  o contexto do painel já o leem. A assinatura fica numa tabela nova, `Subscription`, com um registro
  por hotel. Os pagamentos ficam em `SubscriptionPayment`.
- **Cliente MP.** O Mercado Pago da plataforma usa o mesmo `MpClient` da Fase 3B, com o token da
  plataforma. Com `MP_FAKE=1`, ou sem token, o cliente falso responde, como já acontece no E2E.
- **Leitura entre hotéis.** O job diário roda como dono do banco (`DATABASE_URL_OWNER`), como os
  outros jobs que varrem todos os hotéis. Ele só lê e grava assinatura e status.

## 4. Abordagens consideradas

1. **Pix gerado por cobrança, a partir da conta MP da plataforma, com confirmação por webhook ou
   polling (escolhida 🟡).** Reaproveita o fluxo Pix da Fase 3B: o cliente, a assinatura do webhook e
   a varredura. O dono do hotel paga como paga qualquer coisa. Funciona com o cliente falso em todos
   os testes.
2. **Cartão recorrente (`/preapproval`) desde já.** É o jeito mais confortável para o cliente, mas
   exige uma aplicação MP em produção para testar de verdade e tem outro fluxo de webhook. Fica para a
   6B.
3. **Só confirmação manual (o hotel paga Pix na chave da Phzm e o administrador marca como pago).**
   Não depende de nada, mas não escala e atrasa a volta para `ACTIVE`. Fica como alternativa sempre
   disponível ao lado da opção 1, para quando o MP da plataforma não está configurado.

## 5. Desenho

### 5.1 Dados (uma migração)

- `Subscription`, um registro por hotel, com:
  - `tenantId` (PK, FK);
  - `plan` (`ESSENCIAL`/`POUSADA`/`HOTEL`);
  - `billingCycle` (`MONTHLY`/`YEARLY`);
  - `currentPeriodEnd` (nulo durante o teste);
  - `founderDiscount` (bool);
  - `pastDueSince` (nulo);
  - `onboardingDismissedAt` (nulo);
  - `termsVersion`, `termsAcceptedAt`;
  - `createdAt`, `updatedAt`.

  Tem RLS. O cadastro cria o registro com plano `POUSADA` e ciclo mensal 🟡.
- **Backfill.** A migração cria uma `Subscription` para cada hotel existente: plano pelo número de
  quartos (o menor que cabe) e `currentPeriodEnd` nulo.
- `SubscriptionPayment`, com:
  - `id`, `tenantId`;
  - `plan`, `billingCycle`, `amount` (centavos), `periodStart`, `periodEnd`;
  - `method` (`PIX_MP`/`MANUAL`);
  - `status` (`PENDING`/`APPROVED`/`EXPIRED`/`CANCELLED`);
  - `providerPaymentId?`, `qrCode?`, `qrCodeBase64?`, `expiresAt?`;
  - `approvedAt?`, `createdAt`.

  Tem RLS. Há um índice único parcial: no máximo um `PENDING` por hotel.
- **Preço.**
  - Valor mensal = preço do plano. O anual vale 10× o mensal.
  - Com `founderDiscount`, aplica −50%.
  - É calculado na hora de gerar a cobrança e gravado no pagamento.
- **Limite de quartos.** `src/modules/billing/plans.ts`, um módulo puro, com
  `PLANS = { ESSENCIAL: { rooms: 10, monthly: 9900 }, ... }` e `ROOM_TOLERANCE = 2`.

### 5.2 Regras da assinatura (`src/modules/billing/`)

- `subscriptionState(tenant, subscription, now)` é uma função pura que devolve o próximo `status`, se
  ele deve mudar, a partir da tabela da seção 9.10:
  - os dias de atraso contam a partir de `trialEndsAt` (no teste) ou de `currentPeriodEnd`;
  - `PAST_DUE` vai do dia 1 ao dia 7;
  - `RESTRICTED` vai do dia 8 ao dia 59;
  - `SUSPENDED` começa no dia 60.

  O dia conta no fuso do hotel 🟡.
- O job diário `billing-tick` (pg-boss, `15 3 * * *`):
  - aplica a função a todos os hotéis que não estão em `ACTIVE` com período válido;
  - grava a transição;
  - audita `subscription.status_changed` com `{ from, to }`;
  - expira os `SubscriptionPayment` `PENDING` vencidos.

  É idempotente: rodar duas vezes no mesmo dia não muda nada.
- `createSubscriptionCharge(headers, slug, { plan, billingCycle })`, permissão `billing.manage`:
  - recusa se já existe um `PENDING` válido e devolve o que existe;
  - calcula o valor;
  - cria o Pix na conta da plataforma, com validade de 24 h 🟡;
  - grava `PENDING`.

  O plano e o ciclo escolhidos valem quando o pagamento for aprovado.
- `approveSubscriptionPayment(tx, paymentId, now)` roda na mesma transação e é idempotente:
  - marca o pagamento como `APPROVED`;
  - define o período: `periodStart` = maior entre agora e `currentPeriodEnd`; `periodEnd` =
    `periodStart` + 1 mês ou + 1 ano;
  - grava `plan`, `billingCycle` e `currentPeriodEnd` na assinatura;
  - limpa `pastDueSince`;
  - põe o status do hotel em `ACTIVE`;
  - audita `subscription.paid`.

  Quem chama:
  - o webhook novo `/api/webhooks/mercadopago/plataforma`, que valida a assinatura com
    `MP_PLATFORM_WEBHOOK_SECRET` e reconsulta o pagamento;
  - a varredura (`paymentsSweep` ganha os `SubscriptionPayment` `PENDING`);
  - a confirmação manual do administrador.
- **Troca para um plano menor.** Se o hotel tem mais quartos que o limite + 2, a troca é recusada na
  geração da cobrança, com a mensagem de limite.

### 5.3 Modo restrito e suspenso

- **Um portão só.** `src/modules/billing/gates.ts`, com:
  - `canCreateReservations(status)`, falso em `RESTRICTED` e `SUSPENDED`;
  - `isPanelLocked(status)`, verdadeiro em `SUSPENDED`.
- **Criar reserva.** `createReservationCore` lê o status do hotel na transação e lança
  `SubscriptionRestrictedError` quando a criação não é permitida. Isso cobre o balcão e a vitrine.
- **Vitrine.**
  - `PUBLIC_STATUSES` passa a incluir `RESTRICTED`, para a vitrine continuar no ar;
  - a busca devolve `bookable: false`, e a página mostra "Reservas indisponíveis no momento. Fale com
    o hotel pelo WhatsApp ou telefone.";
  - `SUSPENDED` continua sumindo.
- **Painel em `SUSPENDED`.**
  - Todas as abas redirecionam para `/[slug]/assinatura`, menos `assinatura`, `reservas/[code]/dados`
    (exportação LGPD) e `equipe` (leitura).
  - **Exceção 🟡:** se existe reserva `CHECKED_IN`, ela continua acessível pela ficha da reserva, para
    o check-out e a conta.
  - O portão fica no layout de `[tenantSlug]`, acima dos `loading.tsx`, igual ao das permissões.
- **Faixa no painel.** Uma faixa no topo, com ícone e texto, nunca só cor:
  - em `PAST_DUE`: "Sua assinatura venceu em DD/MM. Pague até DD/MM para não restringir as reservas."
    e o botão "Pagar agora", só para o Dono;
  - em `RESTRICTED`, a frase muda para as reservas restritas;
  - no teste, faltando 7 dias ou menos, o selo atual ganha o link "Escolher plano".

### 5.4 Página "Assinatura" (`/[slug]/assinatura`)

Só o Dono (`billing.manage`). A página mostra:
- o status em palavras e a data de vencimento ou fim do teste;
- os três planos, com o limite de quartos e quantos quartos o hotel tem;
- o ciclo, mensal ou anual ("2 meses grátis");
- o botão "Gerar Pix", que mostra o QR e o copia e cola (o componente Pix da Fase 3B);
- a consulta do status a cada 5 s enquanto `PENDING`;
- o histórico de pagamentos.

Gerente e Recepção veem só o status, sem os botões 🟡. Sem MP da plataforma configurado e fora do
modo falso, a página mostra a chave Pix da Phzm (`PLATFORM_PIX_KEY`) e diz: "Depois de pagar, envie
o comprovante para <contato>; liberamos em até 1 dia útil."

### 5.5 Administrador da plataforma

- **Quem é.** A variável `PLATFORM_ADMIN_EMAILS` (lista) define quem é. Não há papel novo no banco 🟡.
- **Onde.** A tela `/admin/assinaturas` fica fora de qualquer hotel. Recusa com 404 quem não está na
  lista, para não revelar que a tela existe.
- **O que mostra.** Hotéis, status, fim do período, pagamentos pendentes.
- **Ações:**
  - "Confirmar pagamento manual": cria um `SubscriptionPayment` `MANUAL` já `APPROVED` e chama
    `approveSubscriptionPayment`;
  - "Preço de fundador" (liga e desliga);
  - "Estender teste" (+N dias).

  Tudo auditado no hotel com `actor` = admin.
- **Banco.** Roda como dono (`DATABASE_URL_OWNER`), só nessas ações e só lendo e gravando assinatura e
  status.

### 5.6 Onboarding "Primeiros passos"

`src/modules/onboarding/checklist.ts` faz uma consulta por hotel e devolve os itens com `done`:

| Item | Feito quando |
|---|---|
| Dados do hotel | o nome difere do padrão e o fuso e os horários foram salvos ao menos uma vez 🟡 |
| Tipos de quarto e quartos | existe ≥ 1 tipo e ≥ 1 quarto |
| Tarifas | todo tipo de quarto tem preço base > 0 |
| Recebimento | MP conectado ou chave Pix manual cadastrada |
| Calendários (opcional) | ≥ 1 feed iCal |
| Vitrine publicada | os itens obrigatórios estão feitos; o link abre a vitrine e dá para copiar |

O cartão fica em "Hoje", acima do resto, só para Dono e Gerente, e mostra "N de 5 obrigatórios". O
botão "Esconder" grava `onboardingDismissedAt`. Quando os obrigatórios estão completos, o cartão some
sozinho.

### 5.7 Landing, termos e privacidade

- **Landing** (`src/app/(public)/page.tsx`). Ganha as seções "Preços" e "Perguntas frequentes" (5–6
  perguntas):
  - Preços: três cartões, o alternador mensal/anual e a nota "Preço de fundador: 50% de desconto
    vitalício para os 10 primeiros hotéis";
  - perguntas sugeridas: preciso de cartão para testar? como recebo os Pix? funciona com Booking e
    Airbnb? meus dados ficam seguros? posso cancelar? quantos quartos?

  O rodapé ganha os links Termos e Privacidade. O tom é o mesmo da landing atual. Os valores vêm de
  `plans.ts`.
- **`/termos` e `/privacidade`.** Páginas estáticas em pt-BR, com a versão `TERMS_VERSION` no topo e a
  faixa "Versão para revisão jurídica". A privacidade descreve:
  - os dados tratados (hóspedes e equipe);
  - a base legal;
  - a retenção;
  - a exportação e a anonimização já existentes;
  - os operadores (Mercado Pago, Railway).
- **Cadastro.** O cadastro ganha a caixa obrigatória "Li e aceito os Termos de uso e a Política de
  privacidade", com os links. A versão aceita fica gravada em `Subscription.termsVersion` e
  `termsAcceptedAt`, e na auditoria `tenant.terms_accepted`.

### 5.8 Deploy preparado

- **`Dockerfile` multi-stage.** Usa `node:22-slim` e pnpm. Tem dois alvos:
  - `web`: roda `next start`;
  - `worker`: roda `node dist/worker.js`.

  O `prisma migrate deploy` fica num script `scripts/release.mjs`, para o pre-deploy.
- **Railway.** `railway.json` com o healthcheck `/api/health`.
- **`.env.example`.** Ganha as variáveis novas:
  - `MP_PLATFORM_ACCESS_TOKEN`, `MP_PLATFORM_WEBHOOK_SECRET`;
  - `PLATFORM_PIX_KEY`, `PLATFORM_CONTACT`;
  - `PLATFORM_ADMIN_EMAILS`.
- **README.** Ganha a seção "Deploy no Railway", passo a passo:
  1. criar o projeto;
  2. Postgres;
  3. os dois serviços a partir do Dockerfile;
  4. as variáveis;
  5. o domínio;
  6. o webhook MP da plataforma;
  7. o primeiro admin.
- **CI.** Ganha o passo `docker build --target web` sem push 🟡, para o Dockerfile não quebrar em
  silêncio.

## 6. Permissões

| Ação | Dono | Gerente | Recepção | Limpeza |
|---|---|---|---|---|
| Ver status da assinatura | ✅ | ✅ | ✅ (faixa) | — |
| Gerar cobrança, trocar plano | ✅ (`billing.manage`) | — | — | — |
| Ver e esconder Primeiros passos | ✅ | ✅ | — | — |

A administração da plataforma fica fora dos papéis do hotel (§5.5).

## 7. Riscos

- **Webhook da plataforma.** Ele não tem `tenantId` no caminho. O pagamento é achado por
  `providerPaymentId`, por uma função `SECURITY DEFINER` `subscription_payment_lookup(provider_id)`
  que devolve só `tenant_id` e `id`, no padrão do `precheckin_lookup`.
- **Relógio.** As transições usam o fuso do hotel. Os testes injetam `now`.
- **Hotéis já existentes.** Os hotéis de demo e o Líder continuam em `TRIAL`. O seed do Líder passa a
  criar a assinatura `ACTIVE` com período de 1 ano, para a demo não restringir 🟡.

## 8. Verificação

- **Unitários:**
  - `subscriptionState` com a tabela de dias;
  - preço com anual e fundador;
  - limite de quartos;
  - checklist.
- **Integração:**
  - cobrança → webhook → `ACTIVE` e período estendido;
  - pagamento duplicado é idempotente;
  - o job leva `TRIAL` vencido a `PAST_DUE`, depois a `RESTRICTED` no 8º dia e a `SUSPENDED` no 60º;
  - criar reserva em `RESTRICTED` é recusado (balcão e vitrine);
  - check-out em `RESTRICTED` funciona;
  - o admin fora da lista recebe 404;
  - cada `actions.ts` novo está registrado em `actions-auth.test.ts`, e a rota do admin e o webhook
    da plataforma têm testes de recusa.
- **E2E (`assinatura.spec.ts`).** O fluxo:
  1. cadastro com aceite dos termos;
  2. checklist em "Hoje";
  3. criar tipo, quarto e tarifa, e os itens marcam;
  4. o tempo é levado ao fim do teste por SQL e o job roda;
  5. a faixa de atraso aparece;
  6. a página "Assinatura" gera o Pix (falso) e o pagamento é aprovado pelo fake;
  7. o hotel volta a `ACTIVE`.

  Um segundo cenário verifica que a vitrine em `RESTRICTED` mostra "Reservas indisponíveis".
- **O gate de sempre:**
  - `format:check`, `lint`, `typecheck`, `test`;
  - `build`, `worker:build`;
  - `playwright`, `db:drift`;
  - `docker build --target web`, se o Docker estiver disponível no PC; se não, fica registrado.

## 9. O que fica para quem constrói

- Os textos finais dos termos e da privacidade, desde que cubram os pontos da §5.7.
- O layout da página "Assinatura" e dos cartões de preço, seguindo o painel atual.
- Detalhes do Dockerfile (cache do pnpm, `output: 'standalone'` se ajudar), desde que os dois alvos
  subam e o healthcheck responda.
