# Fase 5A: operação do hotel (folio, check-out com saldo, governança, dashboard, ficha e LGPD)

Status: aprovado por delegação (o dono do produto pediu, em 2026-12-02, que as decisões sejam
tomadas sem perguntar). Decisões tomadas sem pergunta estão marcadas com 🟡 e podem ser revistas.

## 1. Intenção e porquê

A spec geral (seção 16, item 5) junta na Fase 5 sete frentes: WhatsApp, pré-check-in com uploads,
FNRH, folio, governança, dashboard e LGPD. Três delas dependem de contas que só o dono do produto
pode criar: a Meta (WhatsApp Cloud API, verificação de semanas), o gov.br com Cadastur (chave da
FNRH, homologação) e o bucket R2 (documentos). As outras quatro só usam o que já existe.

**Divisão 🟡:**

- **5A (esta spec):** folio de consumos, check-out que exige saldo zero, quarto sujo depois do
  check-out, tela de governança para a Limpeza, dashboard, ficha do hóspede no formato FNRH com
  pré-check-in por link, e exportação e anonimização LGPD.
- **5B (spec própria, depois):** WhatsApp Cloud API (templates, webhook de status, lembretes),
  integração FNRH (envio por fila, domínios pela API, importação dos pré-check-ins do gov.br),
  upload de documentos para o R2 e os dados sensíveis (`GuestSensitive`).

Assim o hotel ganha a operação do dia a dia (receber, cobrar extras, fechar a conta, limpar,
acompanhar números) sem esperar as contas externas. Isso também é o que o dono do produto mostra
às pousadas (D18).

## 2. Objetivos, não objetivos e anti-objetivos

**Objetivos**

1. A recepção lança consumos (frigobar, lavanderia, café extra) na conta da estadia e o saldo da
   reserva passa a incluí-los.
2. O check-out só fecha com saldo zero. Com saldo devedor, só o Dono ou o Gerente liberam, como
   "pendência", com motivo. O check-out deixa os quartos sujos.
3. A Limpeza tem uma tela no celular com os quartos por status e muda o status com um toque.
   Cada mudança fica no histórico.
4. O Dono e o Gerente veem ocupação, ADR, RevPAR, faturamento (caixa e competência), reservas
   por canal e chegadas e saídas de hoje, num período escolhido.
5. A ficha do hóspede guarda os campos da FNRH. O hóspede pode preenchê-la antes de chegar por
   um link público. A recepção confere e completa no check-in.
6. O Dono e o Gerente exportam os dados de um hóspede (JSON e versão para imprimir) e o
   anonimizam quando ele pedir.

**Não objetivos (ficam para a 5B ou depois)**

- Enviar mensagens pela API do WhatsApp. Na 5A o link de pré-check-in é copiado ou aberto no
  WhatsApp do próprio aparelho (`wa.me`), sem API.
- Enviar a ficha para a FNRH ou ler domínios pela API dela.
- Fotos de documento, raça e deficiência.
- Ponto de venda, estoque e nota fiscal.

**Anti-objetivos (seria fracasso mesmo funcionando)**

- Saldo calculado em mais de um lugar. Continua havendo uma única regra de saldo.
- Check-out bloqueado sem saída. A recepção sempre tem um caminho: receber, ou pedir ao gerente
  a pendência.
- Dado pessoal aparecendo para a Limpeza.
- Anonimização que apaga valores financeiros ou quebra os relatórios.

## 3. Restrições

- Tudo passa por `withTenant` (RLS), Zod em toda fronteira e `recordAudit` nas escritas
  relevantes, como no resto do projeto.
- Dinheiro em centavos (`Int`), datas de estadia como data local no fuso do hotel.
- Permissões já existem em `src/server/auth/permissions.ts`: `frontdesk.operate`,
  `reservations.write`, `housekeeping.update`, `finance.view`, `guests.export_delete`,
  `refunds.approve`. Não criar papéis novos.
- Mobile primeiro, alvos de 44 px, sem rolagem lateral (o helper `expectMobileFriendly` dos E2E).
- Nada de migração destrutiva. Campos novos são opcionais ou têm default.

## 4. Abordagens consideradas

**A. Folio como tabela própria de itens, saldo = diárias + itens − pagamentos (escolhida).**
Uma tabela `FolioItem` por reserva. `reservationBalance` passa a somar os itens não estornados.
Simples, cabe na regra única de saldo, e o "pago" já trata `EXTRA`.

**B. Consumo como um `Payment` de valor negativo.** Evita tabela nova, mas mistura cobrança com
recebimento, confunde o dashboard (caixa) e o reembolso. Descartada.

**C. Folio por estadia (quarto) em vez de por reserva.** Mais fiel a hotéis grandes com contas
separadas por quarto, mas a reserva de grupo é uma só conta no MVP (decisão aprovada: "reserva de
grupo é uma reserva"). Descartada por ora; `FolioItem` guarda `stayId?` opcional para o futuro 🟡.

**Governança:** status no próprio `Room.housekeepingStatus` (já existe) mais uma tabela
`HousekeepingEvent` de histórico. Alternativa descartada: derivar o status de eventos, que
complica a leitura do mapa por nada.

**Dashboard:** cálculo sob demanda numa função pura sobre dados carregados do período, sem tabela
de agregados. Hotéis de até 50 quartos geram poucas linhas por mês. Agregados materializados
ficam para quando houver volume.

**Ficha FNRH sem a API:** os campos ficam em colunas de `Guest`. Os domínios (gênero, tipo de
documento, motivo da viagem, meio de transporte) vêm de um arquivo local versionado com os
valores do manual da API v2 🟡. Na 5B, um cache lido dos endpoints `/dominios/*` substitui o
arquivo, e os códigos gravados continuam valendo.

## 5. Design

### 5.1 Folio (conta da estadia)

- Modelo `FolioItem`: `tenantId`, `reservationId`, `stayId?`, `description` (1–80), `quantity`
  (1–99), `unitPrice` (centavos, > 0), `amount` (= qtd × preço, gravado), `createdBy`,
  `createdAt`, `voidedAt?`, `voidedBy?`, `voidReason?`. Itens nunca são apagados, só estornados.
- **Regra única de saldo:** hoje há três cálculos: `reservationBalance`, `reservationBalances`
  (mapa e lista, só `total − pago`) e o `overpaid` de `recordDeskPayment`. Os três passam a usar
  uma função só, que devolve `{ total, extras, paid, balance }` com
  `balance = total + extras − paid` (`extras` = soma dos itens não estornados), carregando os
  extras de várias reservas numa consulta. O teto de reembolso por cancelamento
  (`refundableCeiling`, tudo o que foi pago menos os reembolsos) não muda.
- **Nomes:** `src/modules/reservations/folio.ts` já existe e é a ficha da reserva
  (`ReservationFolio`). O módulo novo é `src/modules/reservations/charges.ts` e o modelo é
  `FolioItem` (tabela `folio_item`); na tela, a seção se chama "Conta".
- **Quem lança:** `frontdesk.operate`, só em reserva `CONFIRMED` ou `CHECKED_IN`. **Quem estorna
  um item:** `reservations.write`, com motivo. Ambos auditados (`folio.item_added`,
  `folio.item_voided`).
- **Tela:** na ficha da reserva, seção "Conta" com diárias (uma linha por estadia), consumos,
  pagamentos e o saldo. Botão "Lançar consumo" abre um formulário curto (descrição, quantidade,
  preço). Atalhos de descrição frequentes vêm dos últimos 10 itens do hotel 🟡.
- O pagamento do saldo usa o "Registrar pagamento" do balcão que já existe (`BALANCE`/`EXTRA`).

### 5.2 Check-out com saldo

- `checkOutBlocker` ganha a regra: com `balance > 0` o check-out é recusado com a mensagem
  "Falta receber R$ X. Registre o pagamento ou peça ao gerente para liberar como pendência."
- **Pendência:** a action de check-out aceita `{ pendingReason }`. Só quem tem
  `refunds.approve` (Dono e Gerente) pode usá-la 🟡 (é a permissão de "autorizar dinheiro" que
  já existe). Grava em `Reservation.pendingBalance` (centavos) e `pendingReason`, e audita
  `reservation.checked_out` com `pending`. Na lista de reservas, um filtro "Com pendência" mostra
  essas reservas. Um pagamento posterior que zere o saldo limpa a pendência.
- **Check-out antecipado:** hoje `checkOut` encurta as estadias, mas não mexe no total. O
  formulário de check-out antecipado mostra as noites não usadas e pergunta "Cobrar as noites não
  usadas?" (padrão: sim, nada muda no dinheiro, que é o comportamento atual) 🟡. Com "não", as
  noites cortadas saem do `priceBreakdown` da estadia e do `total` da reserva, antes de calcular o
  saldo, e o audit registra o valor retirado. Multa por saída antecipada fica fora da 5A.
- **Saldo negativo (pagou a mais):** não bloqueia. A tela avisa "Hóspede tem R$ X a receber de
  volta" e mostra a ação nova **Devolver crédito**, para reservas `CHECKED_IN` ou `CHECKED_OUT`,
  com `refunds.approve`. O teto é `max(0, pago − (total + extras))`. Reaproveita o caminho de
  reembolso do cancelamento (`recordRefund`): pela API do MP quando o pagamento de origem é Pix
  MP, senão manual com o método escolhido. Auditado (`reservation.credit_refunded`).
- **Quarto sujo:** no check-out (inclusive antecipado), cada quarto que a reserva ocupava na noite
  anterior vira `DIRTY`, com um `HousekeepingEvent` de origem `CHECKOUT`.

### 5.3 Governança

- Modelo `HousekeepingEvent`: `tenantId`, `roomId`, `from`, `to`, `reason?`, `source`
  (`MANUAL`/`CHECKOUT`), `actorUserId?`, `createdAt`.
- Página `/<hotel>/governanca` (nav já prevista, hoje `available: false`): lista no celular dos
  quartos ativos, agrupados por status (Sujo, Limpando, Limpo, Manutenção), com marcadores
  "sai hoje" e "chega hoje" calculados das estadias no fuso do hotel. Nenhum nome de hóspede
  aparece 🟡 (a Limpeza não precisa).
- Um toque avança: Sujo → Limpando → Limpo. "Manutenção" pede motivo; sair dela volta para Sujo.
  Também dá para voltar um passo (toque errado). Permissão `housekeeping.update`.
- Atualização ao vivo por polling de 15 s (`router.refresh` com a aba visível), como a spec geral
  prevê.
- Usuário com papel `housekeeping` cai direto na Governança ao entrar e só vê essa aba.
- O status "Manutenção" da governança é diferente do bloqueio de manutenção do mapa: não tira o
  quarto da venda. A tela avisa isso e oferece o atalho "Bloquear no mapa" para quem tem
  `reservations.write` 🟡.

### 5.4 Dashboard

- Página `/<hotel>/indicadores`, permissão `finance.view`, nova entrada na navegação.
- Período: Hoje, Últimos 7 dias, Este mês (padrão), Mês passado, ou datas escolhidas (máximo
  366 dias). Datas no fuso do hotel; noite = data de entrada da noite.
- Fórmulas (spec geral 9.9), numa função pura `computeKpis(dataset)` em
  `src/modules/dashboard/kpis.ts`, testada com um dataset fixo:
  - noites disponíveis = quartos ativos × dias − noites bloqueadas por manutenção;
  - noites vendidas = noites de estadias em `CONFIRMED`, `CHECKED_IN` ou `CHECKED_OUT`; noites de
    `NO_SHOW` contam como vendidas só se houve retenção (pagamento aprovado) 🟡;
  - noites de canal externo = noites de bloqueios iCal, mostradas à parte, sem receita;
  - ocupação = (vendidas + externas) ÷ disponíveis; ADR = receita de diárias ÷ vendidas (sem as
    externas); RevPAR = receita de diárias ÷ disponíveis;
  - receita de diárias (competência) = soma das noites de `Stay.priceBreakdown` (JSON; linhas
    antigas usam o formato curto `{price}`, já tratado em `folio.ts`) com data no período, mais itens
    de folio não estornados lançados no período, mostrados separados ("Diárias" e "Consumos");
  - faturamento de caixa = pagamentos `APPROVED` com `approvedAt` no período, menos reembolsos
    com `approvedAt` no período. **`Payment.approvedAt` é coluna nova:** preenchida em todo
    caminho que aprova (webhook e sincronização do MP, Pix órfão, `confirmDeposit`, pagamento de
    balcão, reembolso manual e pelo MP); as linhas antigas recebem `createdAt` na migração;
  - reservas por canal = contagem e receita por `channel`, das reservas com estadia no período.
- "Hoje": chegadas e saídas do dia, com link para a ficha.
- Visual: cartões de número no topo, uma barra de ocupação por dia no período e a tabela por
  canal. Sem biblioteca nova de gráficos: barras em CSS/SVG 🟡.

### 5.5 Ficha do hóspede e pré-check-in

- `Guest` ganha colunas opcionais no formato FNRH: `socialName`, `nationalityType`
  (BRASILEIRO/ESTRANGEIRO), `nationalityCountry`, `residenceCountry`, `gender`, `birthDate`,
  `documentType`, `documentNumberEnc` (cifrado como o CPF), `zipCode`, `street`, `number`,
  `complement`, `district`, `cityCode` (IBGE), `cityName`, `state`, `guardianDocumentEnc?`. Na
  reserva: `travelReason`, `transportMode`. O CPF continua em `cpfEnc`.
- Domínios em `src/modules/guests/fnrh-domains.ts`, versionados (`FNRH_DOMAINS_VERSION`), com os
  valores do manual v2 🟡. País por sigla, cidade por código IBGE com busca por nome numa lista
  local de municípios 🟡 (arquivo estático, carregado só na tela da ficha).
- **Ficha completa:** função `fichaStatus(guest, reservation)` diz quais campos obrigatórios
  faltam. A ficha da reserva mostra "Ficha completa" ou "Faltam N dados". No check-in, ficha
  incompleta **avisa, mas não bloqueia** 🟡 (sem o envio à FNRH, bloquear só atrapalharia).
- **Edição pela recepção:** formulário "Ficha do hóspede" na ficha da reserva
  (`frontdesk.operate`), com os mesmos campos e validação do pré-check-in. Auditado sem
  registrar os valores (só quais campos mudaram).
- **Pré-check-in:** cada reserva ganha um token aleatório (`PreCheckin`: `reservationId`,
  `tokenHash`, `expiresAt` = saída + 1 dia, `submittedAt?`). O link não tem o slug do hotel: a
  rota pública acha a reserva por uma função `SECURITY DEFINER` que recebe o hash do token e
  devolve só `tenant_id` e `reservation_id`, igual ao token de exportação do iCal
  (migração `20261214120000_ical`); daí em diante tudo roda em `withTenant`. A ficha da reserva mostra "Copiar
  link do pré-check-in" e "Abrir no WhatsApp" (`https://wa.me/<telefone>?text=...`, abre no
  aparelho de quem clicou, nenhuma API). O link público `/pre-checkin/<token>` mostra o nome do
  hotel e as datas, o formulário mobile da ficha e o consentimento versionado
  (`PRECHECKIN_CONSENT_VERSION`), com rate limit por IP e por token. Envio grava os dados, marca
  `submittedAt` e audita `guest.precheckin_submitted`. Depois de enviado, o link mostra
  "Recebido, obrigado" e não permite editar de novo (a recepção corrige no balcão) 🟡.
- Só o hóspede principal tem ficha na 5A. Acompanhantes (`StayGuest`) ficam para a 5B, com a
  FNRH 🟡.

### 5.6 LGPD: exportar e anonimizar

- **Quem é o hóspede:** cada reserva cria seu próprio `Guest`, sem juntar pessoas. A ação parte do
  hóspede da reserva aberta e lista as outras reservas do hotel com o mesmo e-mail ou o mesmo
  telefone (normalizado) como "possivelmente da mesma pessoa", desmarcadas 🟡. Quem atende o
  pedido marca as que são da pessoa; exportar e anonimizar valem para os hóspedes marcados. O CPF
  cifrado não serve para procurar.
- Na ficha da reserva, para `guests.export_delete`, um menu "Dados do hóspede" com:
  - **Exportar (JSON):** baixa um JSON com os dados pessoais decifrados, reservas, estadias,
    consumos, pagamentos (sem dados de provedor) e consentimentos. Auditado
    (`guest.exported`).
  - **Versão para imprimir:** página HTML do mesmo conteúdo com estilo de impressão; o PDF sai
    pelo "Imprimir → Salvar como PDF" do navegador 🟡 (sem biblioteca de PDF no servidor).
  - **Anonimizar:** recusado se o hóspede tiver reserva `PENDING`, `CONFIRMED` ou `CHECKED_IN`.
    Confirmação digitando o nome. Troca o nome por "Hóspede anonimizado", limpa telefone,
    e-mail, CPF, notas e todos os campos FNRH, apaga o pré-check-in e grava
    `Guest.anonymizedAt`. Reservas, valores, pagamentos e auditoria ficam. Auditado
    (`guest.anonymized`) sem o dado apagado.
- A retenção configurável (apagar sozinho depois de N anos) fica para a 5B 🟡.

## 6. Dados (migração única)

Tabelas novas: `folio_item`, `housekeeping_event`, `pre_checkin`. Colunas novas, todas
opcionais: `guest.*` da seção 5.5, `guest.anonymized_at`, `reservation.travel_reason`,
`reservation.transport_mode`, `reservation.pending_balance`, `reservation.pending_reason` e
`payment.approved_at` (com backfill a partir de `created_at`). Função `SECURITY DEFINER` para o
token do pré-check-in. Todas as
tabelas novas com `tenant_id`, FK composta `(tenant_id, …)` e política RLS como as demais.

## 7. O que fica para quem constrói

- Layout fino das telas, desde que siga o painel atual, os skeletons por aba e o padrão mobile.
- Ordem exata das tarefas no plano, desde que cada uma termine verde.
- Mensagens de erro, em português, no tom das existentes.
- A lista de municípios: fonte pública do IBGE, gerada por script e commitada.

## 8. Verificação

- Unitários: `computeKpis` com dataset fixo (cada fórmula), `fichaStatus`, regra de saldo com
  itens estornados, `checkOutBlocker` com saldo, transições da governança.
- Integração: lançar e estornar item, check-out recusado com saldo e liberado com pendência por
  gerente (recusado para recepção), quarto `DIRTY` após check-out, anonimização recusada com
  reserva ativa, RLS das tabelas novas, todas as actions novas registradas em
  `actions-auth.test.ts`.
- E2E: consumo → saldo → pagamento → check-out → quarto sujo na Governança (celular) → limpo;
  pré-check-in pelo link público; dashboard mostra números do seed; exportar e anonimizar.
- Gate completo do AGENTS.md antes da `main`.
