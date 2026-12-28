# Fase 6B: cobrança recorrente no cartão, e-mails de cobrança, produção e pacote jurídico

Status: aprovado por delegação. O dono do produto pediu em 2026-12-02 que as decisões fossem tomadas
sem perguntar, e repetiu em 2026-12-18 e 2026-12-22 ("quero o sistema sendo produzido a todo
vapor"). As decisões tomadas sem pergunta estão marcadas com 🟡 e podem ser revistas.

Base: spec da 6A (`2026-12-18-fase-6-assinatura-onboarding-design.md`, §1, §4 e §10). O §10 da 6A
continua valendo. Onde esta spec conflita com a 6A, esta prevalece.

## 1. Intenção e porquê

A 6A deixou para a 6B quatro frentes: ir ao ar, cartão recorrente, e-mails de cobrança e revisão
jurídica.

**Ir ao ar já aconteceu, de outro jeito.** O piloto roda em https://phzm.com.br:
- numa VM Oracle Always Free, com `docker compose` (Postgres 17, release, worker, web, Caddy);
- com backup diário e deploy automático quando a `main` muda e o CI passa (`deploy/oracle/`,
  README "Piloto no servidor próprio");
- com Resend e Sentry configurados.

O Railway existe como código (`.railway/railway.ts`, README "Deploy no Railway"), mas não foi
contratado por custo. Ele fica como plano B, sem mudança 🟡.

O que falta para produção é o que um piloto aguenta sem e quem paga não aguenta:
- ninguém é avisado quando o site ou o worker cai;
- o backup mora no mesmo disco da VM;
- não há procedimento escrito de restauração nem de incidente;
- o Sentry não sabe qual commit gerou o erro;
- quem esquece a senha fica trancado (não há "esqueci minha senha").

**Cartão.** O Pix mensal ou anual da 6A obriga o Dono a lembrar de pagar todo mês. O cartão
recorrente tira esse atrito. Ele precisa da aplicação Mercado Pago de produção para funcionar de
verdade, por isso entra desligado e testado só com o cliente falso.

**E-mails.** Hoje os avisos de vencimento, atraso, restrição e suspensão só aparecem no painel. O
Dono que não abre o painel descobre a suspensão quando a recepção liga. Os termos (§8) também
prometem aviso por e-mail antes de mudar.

**Jurídico.** O código não resolve. A 6B entrega um pacote para o advogado e o mecanismo para
trocar a versão dos termos com reaceite.

## 2. Objetivos, não objetivos e anti-objetivos

**Objetivos**

1. **Cartão recorrente.** O Dono pode ativar "Pagar no cartão automaticamente" na página
   "Assinatura". A cobrança é uma assinatura `/preapproval` da conta MP da plataforma. Cada cobrança
   aprovada estende o período como um Pix aprovado. Pix e confirmação manual continuam.
2. **Desligado por padrão.** A ativação de cartão novo só aparece com `MP_PLATFORM_CARD_ENABLED=1` e
   cliente da plataforma disponível. Sincronização e cancelamento de cartões já existentes não
   dependem da flag (§5.1). Em todos os testes ele roda com o `FakeMp`.
3. **E-mails de cobrança pelo Resend.** Para o(s) Dono(s):
   - vencimento chegando (7, 3 e 1 dia antes) 🟡;
   - atraso (`PAST_DUE`), restrição (`RESTRICTED`) e suspensão (`SUSPENDED`);
   - pagamento confirmado;
   - cobrança no cartão recusada e cartão cancelado;
   - termos novos (aviso prévio).
4. **Esqueci minha senha.** Link por e-mail, pelo Better Auth 🟡. É a mesma infraestrutura de e-mail
   e é bloqueador de produção.
5. **Produção.**
   - monitor externo de disponibilidade e de worker;
   - backup cifrado copiado para fora da VM, com teste de restauração;
   - crontab e limites de log versionados;
   - Sentry com ambiente e commit;
   - aviso quando o deploy automático falha;
   - runbook no repositório.
6. **Termos e privacidade.**
   - textos versionados, com as versões antigas ainda acessíveis;
   - histórico de aceites por usuário;
   - reaceite do Dono quando a versão muda;
   - política de privacidade corrigida (operadores reais);
   - pacote para o advogado.

**Não objetivos (6B)**

- Nota fiscal de serviço.
- Troca de plano com cobrança proporcional (pro rata). A troca continua valendo na próxima cobrança.
- Formulário de cartão no nosso site (MercadoPago.js, card token). Ver §4.
- Planos de assinatura do MP (`/preapproval_plan`).
- Implementar prazos de retenção e expurgo. O advogado fixa os prazos; o código vem numa fase
  seguinte 🟡.
- Migrar para o Railway ou para outro provedor.
- Status page pública.
- Qualquer item da 5B (WhatsApp, FNRH, R2 de documentos), que roda em paralelo. Só o bucket R2 pode
  ser compartilhado (§5.7).

**Anti-objetivos**

- Guardar qualquer dado do cartão: número, final, bandeira, validade ou token. O cartão só existe no
  Mercado Pago 🟡.
- Codificar o calendário de retentativas do MP. A doc oficial diverge e diz para não depender dele.
  O estado do hotel continua vindo das datas (D8 da 6A).
- Mudar a máquina de estados da assinatura por causa do cartão. Cartão recusado não é estado novo:
  o período simplesmente não é estendido.
- E-mail com dado de hóspede. E-mail de cobrança fala só do hotel e da assinatura.
- Bloquear a operação dos funcionários por falta de reaceite dos termos.
- Mandar o mesmo e-mail duas vezes pelo mesmo motivo.

## 3. Restrições

- Tudo o que já vale:
  - RLS ENABLE + FORCE e política `tenant_isolation` em toda tabela nova com `tenant_id`, com teste
    em `tests/integration/rls-structure.test.ts` e teste de isolamento;
  - Zod em toda fronteira (actions, webhook, respostas do MP no http-client);
  - `recordAudit` em toda mudança, sem dado pessoal;
  - dinheiro em centavos; reais só no `http-client.ts`;
  - `now` injetável;
  - mobile primeiro, alvos de 44 px, pt-BR;
  - migrações não destrutivas (expand/contract), porque o auto-deploy volta o código mas não volta
    o schema;
  - sem dado pessoal em log nem no Sentry (e-mail é dado pessoal);
  - o web não tem `DATABASE_URL_OWNER` e não usa pg-boss;
  - toda action nova registrada em `tests/integration/actions-auth.test.ts`;
  - testes nunca no Postgres de dev (54320).
- **Saída de e-mail.** O web nunca chama o Resend para e-mail de cobrança. Ele grava uma linha de
  notificação na mesma transação do evento, e o worker envia por varredura (outbox). Exceções: o
  convite (já existe) e o "esqueci minha senha", que o Better Auth dispara na requisição.
- **Cliente MP.** O cartão usa o `MpClient` da plataforma (`getPlatformMp()`), nunca o token OAuth do
  hotel. O `FakeMp` só responde com `MP_FAKE=1` e a trava de `APP_URL` local.
- **Leitura entre hotéis.** O worker usa o dono do banco só para listar ids. O trabalho em cada hotel
  roda em `withTenant`. O webhook acha o hotel por função `SECURITY DEFINER` (padrão D9 da 6A).
- **A spec da 5B** é escrita em paralelo (`2026-12-22-fase-5b-*`). As duas mexem em
  `prisma/schema.prisma` e no `.env.example`. Quem integrar depois resolve o conflito e refaz a
  migração com timestamp posterior ao da outra 🟡.

## 4. Abordagens consideradas

**Cartão**

1. **Preapproval sem plano, nascendo `pending`, com o Dono concluindo no `init_point` do MP
   (escolhida 🟡).** O app cria a assinatura pela API e redireciona para o checkout do MP. O Dono
   digita o cartão no site do MP. O app nunca toca no cartão, não carrega MercadoPago.js e o escopo
   PCI fica mínimo. O valor e o ciclo vêm do app. Funciona com o fake, que simula a autorização.
2. **Preapproval `authorized` com `card_token_id` gerado pelo CardForm no nosso site.** Experiência
   sem sair do app, mas traz MercadoPago.js, Public Key, iframe de cartão, CVV e mais superfície de
   segurança. Fica para depois, se o redirecionamento atrapalhar a conversão.
3. **Planos do MP (`/preapproval_plan`).** O valor do plano prevalece sobre o da assinatura, o que
   quebra o preço de fundador por hotel. Planos criados no painel não geram webhook. Descartada.

**E-mails**

1. **Outbox (`billing_notification`) gravada na transação do evento, drenada pelo worker
   (escolhida 🟡).** Um ponto só, idempotente por chave, com retentativa. Respeita "web sem pg-boss".
2. **Enviar direto no ponto do evento.** O evento acontece no web (webhook, polling, admin) e no
   worker. Duplicaria código, perderia e-mail em falha do Resend e travaria a requisição.
3. **Só no job diário, olhando transições.** Perde o "pagamento confirmado" na hora e mistura
   detecção com envio.

**Monitoramento e backup**

1. **UptimeRobot (keyword no `/api/health`, que já cobre o worker) + Healthchecks.io (heartbeats do
   backup e do deploy) + backup cifrado com `age` no Cloudflare R2 (escolhida 🟡).** Tudo no plano grátis. O R2
   fica fora da Oracle, então a perda da conta Oracle não leva o backup. É o mesmo provedor do bucket
   da 5B.
2. **Oracle Object Storage.** Grátis até 20 GB, mas na mesma conta: se a conta cair, cai junto.
3. **Better Stack.** Bom, mas 10 monitores e intervalo não confirmado. Fica como alternativa.

## 5. Desenho

### 5.1 Cartão recorrente (`src/modules/billing/card-subscription.ts`)

**Quando aparece.** `cardAvailable()` (em `platform-mp.ts`) devolve true quando:
- `MP_PLATFORM_CARD_ENABLED === '1'`; e
- `getPlatformMp()` não é nulo (fake ou HTTP).

A flag controla só a **ativação nova**: sem ela, a página não mostra o bloco "Pagar no cartão" e
`startCardSubscription` recusa com `CardSubscriptionUnavailableError` ("Pagamento no cartão ainda
não está disponível."). Webhook, `syncCardSubscription`, `syncAuthorizedPayment`, a varredura, a
troca de plano e o cancelamento rodam sempre que existir preapproval não encerrado (§6,
`card_preapproval`) e `getPlatformMp()` não for nulo 🟡. Assim, desligar a flag num incidente não
faz o MP cobrar sem o app creditar. O E2E e os testes ligam a variável com o fake.

**Contrato do cliente.** Toda chamada de preapproval usa `platform.accessToken` de `getPlatformMp()`
como primeiro argumento, como os métodos atuais do `MpClient` (§5.2). Nunca o token OAuth do hotel.

**Ativar (`startCardSubscription(headers, slug, input, deps)`).** Só o Dono (`billing.manage`). Input
Zod: `{ plan, cycle, payerEmail }`. `payerEmail` é o e-mail da conta Mercado Pago do Dono,
pré-preenchido com o de login. Vai só ao MP: não é gravado no banco nem no audit 🟡. Motivo: no
checkout de assinaturas do MP o pagador entra com a própria conta, e um `payer_email` diferente pode
impedir a conclusão (a confirmar no sandbox, §5.10). A tela diz: "Use o mesmo e-mail da sua conta
Mercado Pago."

Em três passos, como `createSubscriptionCharge`:

1. Transação curta, `select ... for update` no tenant:
   - exige o documento de cobrança (D1 da 6A), senão `BillingDocumentMissingError`;
   - aplica as regras de limite de quartos da 6A (D5) ao plano escolhido;
   - se já existe preapproval `AUTHORIZED` ou `PAUSED`, recusa com `CardAlreadyActiveError`;
   - calcula o `start_date` (abaixo);
   - reaproveita um `PENDING` só se plano, ciclo e valor são iguais, foi criado há menos de 24 h e o
     `start_date` gravado é igual ao calculado agora e ainda está no futuro. Nesse caso devolve o
     `init_point` guardado;
   - qualquer outro `PENDING` é marcado para cancelar no MP depois.
2. Fora da transação:
   - cancela o `PENDING` antigo, se houver (`updatePreapproval(token, id, { status: 'cancelled' })`);
   - `createPreapproval(token, …)` com:
     - `reason`: "Phzm Hotel – plano {Plano} {mensal|anual}" (≤ 60 caracteres);
     - `external_reference`: `sub:{tenantId}` (sem dado pessoal);
     - `payer_email`: o `payerEmail` do input;
     - `auto_recurring`: `frequency` 1 e `frequency_type` `months` (mensal) ou 12 `months`
       (anual) 🟡, `transaction_amount` = `chargeAmount(plan, cycle, founder)`, `currency_id` `BRL`;
     - `start_date`: ver abaixo;
     - `back_url` = `{APP_URL}/{slug}/assinatura?cartao=retorno`;
     - `notification_url` = `platformNotificationUrl(appUrl)`, se a API aceitar (a verificar no
       sandbox; sem ela, o webhook configurado no painel da aplicação cobre);
     - `status` `pending`.
3. Transação curta: insere a linha em `card_preapproval` (§6) com `status = PENDING`, plano, ciclo,
   valor, `start_date` e `init_point`, aponta `subscription.card_preapproval_id` para ela, audita
   `subscription.card_started {plan, cycle, amount}` e devolve o `init_point`.

O cliente redireciona para o `init_point`. Na volta (`?cartao=retorno`), um componente cliente da
página dispara `syncCardSubscriptionAction` (`billing.manage`) e depois atualiza a tela. A página em
si só lê; nada grava durante a renderização.

**`start_date` 🟡.** `paidUntil − 3 dias` (fim do teste ou do período pago), ou agora + 10 min se essa
data já passou. Motivo: `subscriptionState` conta o dia do vencimento como dia 1 de atraso. Cobrando
3 dias antes, o cartão passa (ou falha e o MP retenta) antes de o hotel virar `PAST_DUE`, e o Pix e
o e-mail de atraso não aparecem a cada renovação. O hotel não perde dias: o período de cada cobrança
começa em `later(now, currentPeriodEnd)` (D7 da 6A). Nas cobranças seguintes o MP repete o dia do
`start_date` (limitado ao tamanho do mês 🟡, a confirmar no sandbox: 31/01 → 28/02 → 31/03, sempre
contado do `start_date`). Regra do controlador para o fim do período pago por uma cobrança aprovada
do cartão (`cardPeriodEnd`), em datas civis no fuso do hotel (a hora em que o MP processa não conta):
- **base**: como no Pix, o maior entre agora e o vencimento (em atraso, conta de agora);
- **calendário**: base + 1 mês (ou + 1 ano no anual), como no Pix;
- **próxima recorrência**: a primeira data de cobrança do MP depois do dia seguinte ao da
  aprovação (um dia de tolerância, ver abaixo), calculada do `start_date` gravado; e o
  `next_payment_date` do MP (gravado em `card_preapproval.next_payment_at`), quando **plausível**;
  **ancorado** = a mais tarde das duas + 3 dias;
- **fim** = o mais tarde entre calendário e ancorado, na hora do vencimento.

**O MP é a fonte da data quando plausível 🟡.** Se o MP reancorar as recorrências no dia em que o
Dono autoriza um `PENDING` (criado em 10/03 com `start_date` 10/03 14:10, autorizado em 15/03: o MP
cobra em 15/03 e depois todo dia 15), a recorrência calculada do `start_date` (10/04) erra, e o
vencimento cairia no dia da cobrança (15/04) todo mês. Por isso todo sync, varredura ou webhook que lê
o preapproval (`syncCardSubscription`) grava o `next_payment_date` em `next_payment_at`, e o crédito
de uma cobrança aprovada lê o preapproval uma vez (se falhar, segue com o valor gravado, ou sem ele).
O dado do MP é plausível quando a data civil dele (no fuso do hotel) é estritamente maior que a da
aprovação (um valor velho, ainda o da cobrança que está sendo paga, não conta) e no máximo a data de
aprovação + 1 ciclo + 7 dias (`cardMpNextPlausible`). Ele só pode **aumentar** o fim, nunca diminuir,
e o presente fica limitado: como a base é sempre a aprovação ou depois, o calendário já dá pelo menos
aprovação + 1 ciclo, então o dado do MP soma no máximo 7 + 3 = **10 dias** além do calendário
(limite exato: hotel em atraso e MP dizendo aprovação + 1 ciclo + 7). No caso acima o fim vai a
18/04 (15/04 + 3) e a cobrança de 15/04 encontra o hotel `ACTIVE`.

**O MP pode atualizar o `next_payment_date` só depois da cobrança 🟡.** Aí o crédito ainda lê o valor
velho (o dia da própria cobrança, 15/03, ou o `start_date`, 10/03), descartado por não ser plausível,
e o fim fica no calendário (15/04, na hora do crédito), o dia da cobrança seguinte. Plano B: quando
um sync seguinte (webhook do preapproval, varredura de 30 min ou o painel) lê um `next_payment_date`
com o cartão `AUTHORIZED`, o fim da última cobrança `CARD_MP` aprovada é recalculado com ele
(`extendCardPeriod`): a mesma regra acima, com a base (`period_start`), a aprovação (`approved_at`) e
o `start_date` daquele crédito, como se o MP tivesse respondido a tempo. Só **aumenta**, e com o
mesmo teto (o fim nunca passa do que o crédito daria com esse dado, então o presente continua no
máximo 10 dias além do calendário). Vale só se o preapproval é o vigente, a cobrança não foi
estornada e é o último crédito (o vencimento atual é o fim dela; um Pix ou confirmação manual
depois já o levou além). Grava o fim na cobrança e na assinatura, recalcula o status (um hotel que
ficou em atraso no dia da cobrança volta a `ACTIVE`) e audita `subscription.card_period_extended`
`{from, to, nextPaymentAt}`. No caso acima, o sync de minutos depois leva o fim a 18/04, e o mês
seguinte segue com a mesma folga. O mesmo dado não estende de novo.

O dia da aprovação é o do relógio de quem credita (webhook, varredura), não o `debit_date` da
cobrança: ele nunca vem antes da cobrança real, enquanto o `debit_date` de uma cobrança retentada ou
processada perto da meia-noite pode cair dias antes. O dia de tolerância existe porque o MP pode
virar o dia antes do hotel: a recorrência de 28/05 processada às 00:30 de Brasília é 27/05 às 22:30
em Rio Branco (UTC-5). Sem a tolerância, a "próxima" seria a própria de 28/05 e a cobrança real de
28/06 cairia depois do vencimento (o hotel virava `PAST_DUE` entre duas cobranças aprovadas). O custo
é no máximo 1 dia a mais de presente, quando uma retentativa passa na véspera da recorrência seguinte.

O que o hotel ganha, em cada caso:
- **Em dia, cobrança no dia da recorrência**: um mês (ou um ano). A cobrança seguinte cai de 3 a 6
  dias antes do vencimento, para sempre; a folga não cresce.
- **Fevereiro encurta o dia** (vencimento 31/01, cobra dia 28): o calendário daria 28/02, que é o
  próprio dia da cobrança seguinte; o fim vai a 03/03 (28/02 + 3). O hotel ganha até 3 dias uma vez
  e o vencimento passa a ser dia 03. Nunca ganha mais que 7 dias além do calendário.
- **Pix pago antes da cobrança** (vencimento à frente da recorrência, por exemplo Pix pago dia 15 e
  cartão que cobra dia 28): cada cobrança paga um mês pelo calendário (15/05 → 15/06). A cobrança
  seguinte cai bem antes do vencimento (folga de ~18 dias, estável).
- **Anual com Pix anual pago no atraso** (cobra 28/03, Pix de 05/04 pagou até 05/04 do ano seguinte):
  a cobrança anual de 28/03 paga exatamente um ano (até 05/04 do outro ano), nunca dois.
- **Em atraso** (cobrança recusada e aprovada depois do vencimento numa retentativa, cartão
  cadastrado no atraso com "agora + 10 min", cobrança que passa no dia da recorrência às 06:00 depois
  de uma recusa): conta de agora, como o Pix; os dias de atraso não voltam. Se a próxima recorrência
  estiver perto, o fim vai a ela + 3 dias (até 7 dias além de um mês; até 10 se for a data do MP),
  para a cobrança seguinte não cair no vencimento.
- **MP processa na véspera local** (hotel em Manaus ou Rio Branco, cobrança logo depois da
  meia-noite de Brasília): conta como a cobrança do dia seguinte; a seguinte continua pelo menos 3
  dias antes do vencimento.

Garantias com teste de propriedade (`tests/unit/subscription-calendar.test.ts`, âncoras em todo dia,
mensal e anual, três fusos, aprovação a qualquer hora do dia da recorrência e até 6 h antes da
meia-noite local dele): nunca menos que um ciclo a partir da base; no máximo 7 dias além dele (3 de
folga, até 3 de fim de mês e 1 de tolerância) pela recorrência calculada, e no máximo 10 com a data
do MP (também com teste de propriedade, com a data do MP antes, dentro e além da faixa plausível); a
cobrança seguinte do MP pelo menos 3 dias antes do novo vencimento, contando as datas no calendário
do hotel. Se o MP contar o dia da recorrência em
outro fuso (Brasília ou UTC) e o `start_date` cair perto da meia-noite, o dia dele pode ser o
seguinte ao do hotel 🟡: a folga cai para 2 dias, mas a cobrança seguinte, a qualquer hora, ainda
vem antes do vencimento (também com teste). O Pix e a confirmação manual continuam pelo calendário.

**"Próxima cobrança" no painel** (`cardNextChargeAt`), nesta ordem: o `next_payment_at` do MP, se
a data civil dele é de hoje em diante e depois do dia seguinte ao da última cobrança aprovada (um
valor velho, ainda o da cobrança já paga, não conta); senão a recorrência seguinte à última
cobrança aprovada (a mesma que a regra acima usa), ou o `start_date` antes da primeira, se é de
hoje em diante; se ela já passou sem aprovação (recusa ou `recycling`), "O Mercado Pago está
tentando cobrar de novo." em vez de uma data do ciclo seguinte, até o dia da recorrência seguinte
(nesse dia, ela). Não é o fim do período − 3 dias: com Pix antecipado (folga de ~18 dias) ou mês
curto, o vencimento fica além da próxima cobrança.

**Pix e confirmação manual com cartão 🟡.**
- Com cartão `AUTHORIZED`, o botão "Gerar Pix" some e a página diz "Cobrança automática no cartão.
  Próxima cobrança em {data}." Em `PAST_DUE` ou pior, o Pix volta como saída, com o aviso "O cartão
  ainda pode ser cobrado pelo Mercado Pago. Se pagar por Pix, cancele a cobrança automática para não
  pagar duas vezes." A regra é uma só (`pixBlockedByCard`, em `card-rules.ts`): a página a usa para
  esconder o botão e `createSubscriptionCharge` para recusar no servidor com `PixBlockedByCardError`
  (uma aba velha ainda chama a action), antes de criar qualquer linha ou chamar o MP.
- Ativar o cartão com um Pix `PENDING` aberto cancela esse Pix (como D13 da 6A).
- Uma cobrança do cartão aprovada também encerra o Pix `PENDING` do hotel (gerado no atraso, por
  exemplo durante o `recycling`): `cancelPending(…, 'card_paid')` na transação do crédito e o
  cancelamento no MP depois do commit. Se o QR ainda for pago, entra como pagamento tardio, com o
  alerta `subscription.late_payment`.
- Um Pix (ou confirmação manual) aprovado com cartão `AUTHORIZED` estende o período normalmente.
  Se nesse momento o cartão tem cobrança em `recycling` ou o hotel está em atraso, a aprovação grava
  um audit de alerta `subscription.double_charge_possible` para o admin. O estorno, se o Dono pedir,
  é feito pelo admin no painel do MP da plataforma, seguindo o runbook. Sem código de estorno nesta
  fase 🟡.
- Um Pix (ou confirmação manual) aprovado com cartão `PENDING` deixa o `start_date` gravado velho.
  A varredura (§5.4) cancela no MP e marca `CANCELLED` todo `PENDING` cujo `start_date` difere do
  calculado agora. Assim o Dono não conclui um checkout antigo e paga um período que já tem.
- `extendTrial` (admin) com cartão `AUTHORIZED` sem nenhuma cobrança aprovada é recusado com
  "Cancele a cobrança automática antes de estender o teste." Com `PENDING`, a regra da varredura
  acima cancela o preapproval velho.

**Trocar plano com cartão ativo (`changeCardPlanAction`, em `assinatura/actions.ts`) 🟡.**
- `billing.manage`, Zod `{ plan }`, mesmo ciclo. Aplica a D5 (limite de quartos).
- Grava antes `card_amount_pending` na linha do preapproval (transação curta), chama
  `updatePreapproval(token, id, { auto_recurring: { transaction_amount } })` fora da transação e,
  com sucesso, grava `card_plan` e `card_amount` juntos, limpa `card_amount_pending` e audita
  `subscription.card_amount_changed {from, to, plan}`. Vale a partir da próxima cobrança, como diz
  a doc do MP.
- `Subscription.plan` não muda na hora. Muda quando a próxima cobrança do cartão é aprovada, porque
  a linha `CARD_MP` usa o `card_plan` lido no momento da cobrança (ou, se o valor cobrado é outro,
  o plano desse valor: passo 3 de "Sincronizar").
- Falha HTTP do MP: devolve `card_amount_pending` ao valor de antes (um pendente do desconto de
  fundador continua visível) e a action devolve "Não deu para atualizar o valor no Mercado Pago.
  Tente de novo." Nada mais muda.
- Se o processo cair entre o MP e a gravação, `syncCardSubscription` compara o valor do MP com
  `card_amount` (abaixo).
- Com `PAUSED`, o MP recusa a mudança: a action devolve "Reative o cartão no Mercado Pago antes de
  trocar de plano."
- Mudança de `founderDiscount` pelo admin: mesmo caminho (`updatePreapproval`). Se o MP recusar ou
  falhar, `setFounderDiscount` grava o desconto mesmo assim e audita
  `subscription.card_amount_pending {reason}`; o admin vê a divergência na lista.
- Troca de ciclo: cancela o preapproval atual e pede para ativar de novo. A página explica: "Para
  mudar para anual, ative o cartão de novo."

**Cancelar (`cancelCardSubscription`).** Dono (`billing.manage`) ou admin da plataforma.
- `updatePreapproval(token, id, { status: 'cancelled' })`, depois grava `status = CANCELLED`,
  `cancelled_at` e audita `subscription.card_cancelled {by: 'owner'|'admin'|'provider'}`.
- O período já pago continua. O hotel volta a pagar por Pix.
- Confirmação na tela: "Cancelar a cobrança automática? Você continua com acesso até {data}."

**Sincronizar.** `syncCardSubscription(tenantId, preapprovalId, deps)` e
`syncAuthorizedPayment(tenantId, authorizedPaymentId, deps)`, em `src/modules/billing/card-sync.ts`.
Ambas consultam o MP fora de transação e depois abrem transação curta. Ambas sem autenticação: só
o webhook, a varredura e as actions (que autenticam) as chamam.

- **NOT_FOUND do MP** em `getPreapproval` ou `getAuthorizedPayment` → `'IGNORED'`, sem mudar estado
  nem enfileirar e-mail (como `syncSubscriptionPayment`). Só a regra de tempo da varredura muda
  estado sem resposta do MP.
- `syncCardSubscription`: `getPreapproval(token, id)`, confere
  `external_reference === sub:{tenantId}`, mapeia o status (`pending`→`PENDING`,
  `authorized`→`AUTHORIZED`, `paused`→`PAUSED`, `cancelled`→`CANCELLED`) e grava na linha de
  `card_preapproval` se mudou, auditando `subscription.card_status_changed {from, to}`. Ao autorizar
  ou cancelar, apaga o `init_point`. Se virou `CANCELLED` sem ação nossa, enfileira
  `CARD_CANCELLED`. Se o valor do MP difere de `card_amount` (e não há `card_amount_pending` igual ao
  do MP, que então é confirmado), audita `subscription.card_amount_drift` com severidade alerta.
  Nunca troca o plano sozinho.
- `syncAuthorizedPayment`:
  1. `getAuthorizedPayment(token, id)`. Resolve a linha de `card_preapproval` pelo `preapproval_id`
     e confere que é do hotel. Vale também para preapproval antigo ou cancelado do mesmo hotel.
  2. Se `status` é `processed`, consulta o `payment` associado (`getPayment(token, paymentId)`). Só
     `approved` conta.
  3. Aprovado, numa transação:
     - `select ... for update` no tenant;
     - procura `subscription_payment` por `provider_authorized_payment_id`. Se existe, devolve
       `'ALREADY'`;
     - senão insere a linha `CARD_MP` com `status = APPROVED`, `providerPaymentId` = id do payment,
       `providerAuthorizedPaymentId` = id da cobrança, `amount` = valor cobrado em centavos, `plan`
       e `billingCycle` = `card_plan`/`card_cycle` da linha do preapproval, lidos agora. Se o valor
       cobrado difere do `card_amount` (cobrança agendada antes da troca de plano, desconto de
       fundador que ainda não chegou ao MP), o `plan` é o do ciclo que cobra esse valor, com o
       desconto atual ou o de antes; `card_plan` só se nenhum bate. O insert usa
       `on conflict (provider_authorized_payment_id) do nothing`; se nada entrou, `'ALREADY'`. Como a
       linha nasce `APPROVED`, não bate no índice parcial de um `PENDING` por hotel;
     - chama `creditSubscriptionPeriod(tx, tenantId, paymentRow, now)` (abaixo).
  4. Valor diferente do `card_amount` esperado: credita mesmo assim (o dinheiro entrou) e audita
     `subscription.card_amount_mismatch {expected, received, plan, cardPlan}` com severidade alerta.
  5. Cobrança de preapproval que não é o vigente (substituído ou cancelado): credita e audita
     `subscription.card_late_payment` com severidade alerta, como o `subscription.late_payment` do
     Pix.
  6. `recycling`, ou payment `rejected`: não estende nada. Enfileira `CARD_PAYMENT_FAILED` com chave
     `card_failed:{authorizedPaymentId}` e audita `subscription.card_payment_failed`.
  7. `scheduled` ou `cancelled`: nada além de registrar a leitura.
- **Estorno e contestação 🟡.** O webhook `payment` de um id que já existe como linha `CARD_MP` vai
  para `syncCardPaymentReversal`, não para o sync do Pix. Status `refunded`, `charged_back` ou
  `in_mediation`: grava `reversed_at` e `reversal_status` na linha e audita
  `subscription.card_payment_reversed {status}` com severidade alerta. O período não é recalculado:
  o admin decide. O histórico da página mostra "Estornado" ou "Contestado".

**Crédito de período (`creditSubscriptionPeriod`, em `subscription-sync.ts`).** O miolo de
`approveSubscriptionPayment` sai para essa função: cálculo do período (D7 da 6A), `periodStart` e
`periodEnd` na linha, upsert da `Subscription`, recálculo do status, audit `subscription.paid` e
`PAYMENT_CONFIRMED` na outbox. Ela recebe a linha já lida e travada e não olha o status dela.
`approveSubscriptionPayment` vira um invólucro: trava o tenant, lê a linha, devolve `'ALREADY'` se já
está `APPROVED` e, senão, marca `APPROVED` e chama `creditSubscriptionPeriod`. Pix, confirmação
manual e cartão passam pela mesma função. O teste de integração confere `currentPeriodEnd` depois da
cobrança do cartão.

`syncSubscriptionPayment` (Pix) não muda. Ele continua filtrando `PIX_MP`.

### 5.2 Cliente MP: métodos novos

`interface MpClient` (`src/modules/payments/mp/client.ts`) ganha, com tipos próprios e Zod nas
respostas no `http-client.ts`. Todos recebem `accessToken` primeiro, como os métodos atuais:

- `createPreapproval(accessToken, input): Promise<Preapproval>` — `POST /preapproval`;
- `getPreapproval(accessToken, id): Promise<Preapproval>` — `GET /preapproval/{id}`;
- `updatePreapproval(accessToken, id, patch): Promise<Preapproval>` — `PUT /preapproval/{id}`
  (`status`, `auto_recurring.transaction_amount`);
- `getAuthorizedPayment(accessToken, id): Promise<AuthorizedPayment>` —
  `GET /authorized_payments/{id}`;
- `searchAuthorizedPayments(accessToken, preapprovalId): Promise<AuthorizedPayment[]>` —
  `GET /authorized_payments/search?preapproval_id=`.

`Preapproval`: `{ id, status, externalReference, initPoint, nextPaymentDate, amountCents, frequency,
frequencyType }`. `AuthorizedPayment`: `{ id, preapprovalId, status, paymentId | null,
amountCents, debitDate }`. O http-client converte reais ↔ centavos. Nenhum campo do cartão entra nos
tipos. Os testes conferem que as chamadas de preapproval só usam `FAKE_PLATFORM_TOKEN`.

**`FakeMp`** (`fake-client.ts`) ganha:
- mapa `preapprovals` e `authorizedPayments`, com ids por `idBase` e registro em `calls` (com o
  token);
- falhas simuladas pelo `record()` existente;
- `createPreapproval` devolve `pending` e `initPoint` = o `back_url` recebido (a "volta" vai direto
  à página com `?cartao=retorno`) 🟡;
- **autorização no próprio processo:** com `MP_FAKE=1`, o primeiro `getPreapproval` depois do
  create devolve `authorized` (simula o Dono que concluiu o checkout). Isso permite o E2E, em que o
  Playwright roda em outro processo e não alcança o fake do servidor 🟡;
- helpers só de teste de integração (mesmo processo): `fakeAuthorizePreapproval(id)`,
  `fakeChargePreapproval(id, { outcome: 'approved' | 'rejected' | 'recycling' })` (cria cobrança e,
  se aprovada, o `payment` associado), `fakeRefundCardPayment(paymentId, status)` e
  `fakeCancelPreapproval(id)`;
- `updatePreapproval` recusa mudar valor de preapproval `paused` e qualquer mudança após
  `cancelled`, imitando o MP.

### 5.3 Webhook da plataforma

`handlePlatformWebhook` (`src/modules/billing/platform-webhook.ts`) continua exigindo segredo e
`verifyMpSignature` antes de tocar no banco, e continua respondendo 200 depois da assinatura
válida. Hoje o que barra outros tópicos é `topic !== 'payment'`. Passa a despachar por tópico
(`type` do corpo ou `topic` da query, Zod), reusando o `DATA_ID_RE` atual
(`/^[A-Za-z0-9_-]{1,64}$/`) para todos:

| Tópico | Busca | Ação |
|---|---|---|
| `payment` | `subscription_payment_lookup(id)` | Linha `PIX_MP`: `syncSubscriptionPayment` (como hoje). Linha `CARD_MP`: `syncCardPaymentReversal`. Não achou: 200 sem ação; a varredura do cartão cobre. |
| `subscription_preapproval` | `subscription_preapproval_lookup(id)` | `syncCardSubscription`. |
| `subscription_authorized_payment` | `getAuthorizedPayment(id)` → `preapproval_id` → `subscription_preapproval_lookup` | `syncAuthorizedPayment`. |
| outro | — | 200, sem ação. |

`subscription_preapproval_lookup` consulta a tabela `card_preapproval`, que guarda todos os
preapprovals do hotel (vigente, substituídos e cancelados). Por isso uma cobrança tardia de um
preapproval antigo ainda acha o hotel.

Os nomes dos tópicos e o formato do `x-signature` para assinaturas devem ser conferidos no teste
manual do sandbox (§5.10). O `verifyMpSignature` passa o `data.id` para minúsculas, como a doc pede
para ids alfanuméricos; o sandbox confirma que vale para o id de preapproval. Teste com id
alfanumérico em maiúsculas na query.

### 5.4 Varredura do cartão

Um webhook perdido no cartão é renovação perdida. Fila nova `billing.card-sweep` no worker, a cada
30 min 🟡. Roda sempre que `getPlatformMp()` não é nulo, com ou sem a flag:
- lista pela owner as linhas de `card_preapproval` com `status` em `PENDING`, `AUTHORIZED` ou
  `PAUSED`, mais as `CANCELLED` há menos de 45 dias;
- para cada uma, em `withTenant`: `syncCardSubscription` e, se não for `PENDING`,
  `searchAuthorizedPayments` e `syncAuthorizedPayment` para cada cobrança dos últimos 45 dias que
  ainda não tem linha;
- lotes de 100, erro de um hotel não para os outros (vai para o Sentry sem dado pessoal);
- `PENDING` há mais de 7 dias, ou com `start_date` diferente do calculado agora (§5.1), é cancelado
  no MP e marcado `CANCELLED` no app 🟡. Logo antes de cancelar, a varredura reconsulta o
  preapproval: só cancela se o MP ainda diz `pending`. Se o Dono concluiu o checkout nesse meio
  tempo, roda o sync de novo e não cancela.
- O sync que leva um `PENDING` a `AUTHORIZED` com o vencimento já mudado (`pendingBaseChanged`:
  Pix pago ou teste estendido antes de o Dono concluir o checkout) grava o alerta
  `subscription.double_charge_possible {reason: 'card_start_stale', startDate, paidUntil}` no
  preapproval. O MP cobra no `start_date` velho; o admin decide o estorno pelo runbook.

### 5.5 E-mails de cobrança

**Tabela `billing_notification` (outbox).** Ver §6. Uma linha por e-mail a enviar, sem endereço
gravado. Chave única `(tenant_id, dedupe_key)`.

**Quem grava (na mesma transação do evento):**

| `kind` | Onde | `dedupe_key` |
|---|---|---|
| `DUE_SOON` | passo próprio do `billing.tick` (abaixo), sem cartão `AUTHORIZED` | `due:{paidUntil ISO}:{7|3|1}` |
| `PAST_DUE`, `RESTRICTED`, `SUSPENDED` | todo ponto que audita `subscription.status_changed` para esses estados (`applyStatus`, `extendTrial`) | `status:{to}:{paidUntil ISO}` |
| `PAYMENT_CONFIRMED` | `creditSubscriptionPeriod` (Pix, manual, cartão) | `paid:{subscriptionPaymentId}` |
| `CARD_PAYMENT_FAILED` | `syncAuthorizedPayment` | `card_failed:{authorizedPaymentId}` |
| `CARD_CANCELLED` | `syncCardSubscription` quando o MP cancelou | `card_cancelled:{preapprovalId}` |
| `TERMS_UPDATED` | passo próprio do `billing.tick` enquanto houver versão próxima (§5.8) | `terms:{version}` |

**`DUE_SOON` 🟡.** É um passo separado do `billing.tick`, sobre todos os hotéis não suspensos, e não
só os que mudaram de status (o tick atual pula hotel cujo status não mudou). Os dias são de
calendário, no fuso do hotel (`todayIn`). Grava só o **menor** limiar aplicável: 1 se faltam ≤ 1
dia, senão 3 se ≤ 3, senão 7 se ≤ 7. As chaves dos limiares maiores que ainda não existem entram já
como `SKIPPED` (`on conflict do nothing`), e nenhum limiar maior é gravado se já existe chave de um
menor para o mesmo `paidUntil`. Assim um hotel avaliado pela primeira vez com 1 dia restante recebe
um e-mail só. Hotel com cartão `AUTHORIZED` não recebe `DUE_SOON`; recebe o `PAYMENT_CONFIRMED`
quando o cartão passa.

**`PAST_DUE` com cartão 🟡.** Com cartão `AUTHORIZED`, a notificação `PAST_DUE` entra com
`next_attempt_at = paidUntil + 48 h` (as retentativas do MP ainda podem passar). Na hora do envio,
a checagem de `SKIPPED` vale como sempre.

Para gravar a notificação em todos os pontos sem repetir código, uma função
`enqueueBillingNotification(tx, tenantId, kind, dedupeKey, data, opts?)` em
`src/modules/billing/notifications.ts` faz `insert ... on conflict do nothing`. `data` é JSON pequeno
e sem dado pessoal (ex.: `{ amount, periodEnd, plan }`).

**Quem envia.** Fila nova `billing.notify`, a cada minuto, no worker:
- **reserva** as linhas antes de enviar, pela owner:
  `update billing_notification set status = 'SENDING', locked_until = now() + interval '5 min'
  where id in (select id from billing_notification where status = 'PENDING' and next_attempt_at <=
  now() order by next_attempt_at for update skip locked limit 50) returning id`. Duas execuções
  sobrepostas (ou dois workers) nunca pegam a mesma linha;
- linhas `SENDING` com `locked_until` vencido voltam a `PENDING` no começo de cada execução;
- por linha, em `withTenant`: monta o e-mail com dados atuais do hotel, lê os destinatários na
  hora (`member` com `organization_id` = hotel e `role = 'owner'`, join `user`; o `phzm_app` já tem
  `SELECT` nessas tabelas, que não têm RLS) e envia pelo `getEmailSender()`;
- sucesso: `SENT`, `sent_at`; falha: `PENDING`, `attempts + 1`, `next_attempt_at` com espera de 1,
  5, 30 min, 2 h e 12 h; depois de 6 tentativas, `FAILED` e Sentry (só id e kind);
- notificação de status que ficou velha (o hotel já pagou antes do envio) é marcada `SKIPPED`: antes
  de enviar `PAST_DUE`/`RESTRICTED`/`SUSPENDED`/`DUE_SOON`, recalcula o status e só envia se ainda
  vale 🟡;
- auditoria `billing.notification_sent {kind}` sem e-mail.

**Textos.** `src/modules/billing/billing-emails.ts`, builders puros por `kind`, cada um devolve
`{ subject, text, html }` com `escapeHtml` compartilhado (extrair o de `invitation-email.ts` para
`src/server/email/escape.ts`). Os textos de prazo e estado reusam `status-text.ts` (`dueLabel`,
`payByLabel`, `statusText`) para o e-mail e a faixa não divergirem. Assuntos sugeridos:
- "Sua assinatura do Phzm Hotel vence em 3 dias";
- "Pagamento em atraso: {Hotel}";
- "Reservas novas bloqueadas: {Hotel}";
- "Painel suspenso: {Hotel}";
- "Pagamento confirmado: {Hotel} até {data}";
- "A cobrança no cartão não passou";
- "A cobrança automática no cartão foi cancelada";
- "Os Termos de uso do Phzm Hotel vão mudar em {data}".

Cada e-mail tem um botão para `{APP_URL}/{slug}/assinatura` (ou `/termos`) e, se houver, o reply-to
de suporte no rodapé.

**Com cartão.** `bannerFor` e o e-mail de atraso dizem "A cobrança no cartão não passou. Atualize
o cartão no Mercado Pago ou pague por Pix." quando o hotel tem cartão `AUTHORIZED`/`PAUSED`.

**Transporte (`src/server/email/email.ts`).**
- O console sender deixa de logar o destinatário. Loga só `assunto` e o domínio do destinatário 🟡.
- `EmailMessage` ganha `replyTo?`. Variável nova `EMAIL_REPLY_TO: z.email().optional()` em
  `src/env.ts`, sem derivar de `PLATFORM_CONTACT`. Sem ela, o e-mail sai sem reply-to.
- `EMAIL_CONSOLE=1` permite o console sender com `NODE_ENV=production` só com `APP_URL` local (mesma
  trava do `MP_FAKE`). É o que o Playwright usa, porque o E2E roda `pnpm build && pnpm start` sem
  `RESEND_API_KEY` 🟡.
- Envio com `idempotencyKey` = id da notificação, se o SDK do Resend aceitar (conferir no Context7).
  A proteção principal é a reserva `SENDING`, não essa chave.

### 5.6 Esqueci minha senha

O `/api/auth` só expõe `/ok`, `/get-session` e `/sign-out` (`src/server/auth/http-allowlist.ts`,
casamento exato). A allowlist **não** é aberta 🟡:
- O fluxo roda por Server Actions em `/(auth)/esqueci-senha` e `/(auth)/redefinir-senha`, que chamam
  `auth.api.requestPasswordReset` e `auth.api.resetPassword` no servidor (conferir os nomes na versão
  instalada).
- `emailAndPassword.sendResetPassword` monta o link a partir do **token**, não da `url` padrão do
  Better Auth: `{APP_URL}/redefinir-senha?token=...`. Envia com `getEmailSender()` e o builder
  `buildResetPasswordEmail` (mesmo molde do convite). Envio síncrono, como o convite 🟡.
- Teste de que `/api/auth/reset-password/*`, `/api/auth/request-password-reset` e
  `/api/auth/reset-password` continuam 404.
- `/esqueci-senha`: pede o e-mail; a resposta é sempre "Se houver conta com esse e-mail, enviamos um
  link." `/redefinir-senha`: token da URL, nova senha com mínimo 10. Link "Esqueci minha senha" em
  `/entrar`.
- Limite: 3 pedidos por e-mail por hora e 10 por IP por hora, pelo rate-limit existente.
- Ao redefinir, as outras sessões do usuário são revogadas (opção do Better Auth, se existir).
- Auditoria `auth.password_reset_requested` e `auth.password_reset_completed` sem e-mail (só
  userId quando conhecido).
- Verificação de e-mail no cadastro continua fora 🟡 (D14 da 6A já protege o admin).

### 5.7 Produção (Oracle)

Nada muda na arquitetura. Tudo em `deploy/oracle/` e no README.

1. **Monitor externo (UptimeRobot, grátis).**
   - Monitor "keyword" em `https://phzm.com.br/api/health`, a cada 5 min, alerta se o corpo não
     tiver `"worker":"up"` (pega banco fora, site fora e worker parado).
   - Monitor HTTP em `https://phzm.com.br/` (vitrine/landing).
   - Alerta por e-mail para o dono e para o Mantovani. Configurado à mão; o passo a passo vai no
     runbook.
2. **Heartbeats (Healthchecks.io, grátis).** Só do backup e do deploy; o worker fica com o
   `/api/health` e o UptimeRobot.
   - `backup.sh` (modo diário, do cron) faz `curl -fsS -m 10 --retry 3 "$HC_BACKUP_URL"` no fim com
     sucesso e `"$HC_BACKUP_URL/fail"` em erro. Prazo: 1 dia + 2 h de folga.
   - `auto-deploy.sh` chama `"$HC_DEPLOY_URL/fail"` quando faz rollback ou quando o site fica fora
     depois de voltar, e o ping normal quando um deploy termina bem. Prazo: sem expectativa de
     periodicidade (só alerta de falha) 🟡.
   - As variáveis ficam em `/opt/phzm/deploy/oracle/.env` (o `env_file` do compose, onde o
     `set-secret.sh` grava). Como o cron não carrega `.env`, cada script lê só as chaves de que
     precisa com um `grep` por chave (sem exportar os outros segredos). Sem elas, os scripts seguem
     sem pingar. O runbook manda conferir que o primeiro ping chegou ao Healthchecks.
   - Modelo das variáveis num `deploy/oracle/.env.example` novo (`HC_BACKUP_URL`, `HC_DEPLOY_URL`,
     `BACKUP_AGE_RECIPIENT`, `APP_ENV`), citado no runbook.
3. **Backup fora da VM.**
   - Dois modos 🟡:
     - `backup.sh --pre-deploy` (chamado pelo `auto-deploy.sh`): só o dump local, prefixo
       `pre-deploy-`, retenção local de 3 dias, sem envio e sem ping;
     - `backup.sh` (cron das 03:30): `pg_dump -Fc` → `age -r "$BACKUP_AGE_RECIPIENT"` → arquivo
       `.dump.age` local (14 dias, como hoje) → `rclone copy` para `r2:phzm-backups/daily/`.
   - Só falha do `pg_dump` sai com erro. Falha do `age` ou do `rclone` registra no log, pinga
     `/fail` e sai com 0 se o dump local deu certo. Uma instabilidade no R2 não trava o deploy.
   - Retenção remota: 30 diários e 12 mensais (o do dia 1 também vai para `monthly/`) 🟡, por regra
     de ciclo de vida do bucket ou por `rclone delete --min-age` no script. Só o cron alimenta o
     `daily/`, então a contagem não mistura dumps de deploy.
   - O `find` de limpeza cobre os dois padrões de nome (`phzm-*.sql.gz` antigos e `*.dump.age`).
   - A chave privada do `age` fica fora da VM (gerenciador de senhas do dono e do Mantovani). A VM
     só tem a chave pública, então quem invade a VM não lê backups antigos.
   - **A cópia do `.env` de produção** (com `PAYMENTS_ENCRYPTION_KEY`, `BETTER_AUTH_SECRET` e afins)
     fica no mesmo cofre da chave `age`. Sem ela o dump restaura, mas os campos cifrados (CPF,
     tokens) não decifram. O runbook exige atualizar a cópia a cada `set-secret.sh`.
   - Credenciais do R2 com permissão só de escrita no bucket de backup, em `/opt/phzm/rclone.conf`
     (fora do git). Bucket separado do bucket de documentos da 5B 🟡.
   - Sem `BACKUP_AGE_RECIPIENT` ou sem rclone configurado, o script faz o backup local como hoje,
     avisa no log e pinga `/fail`.
4. **Restauração.** `deploy/oracle/restore.sh <arquivo|r2:caminho>`:
   - aceita os dois formatos: `.sql.gz` antigo (`gunzip | psql`) e `.dump.age` novo
     (`age -d -i <chave> | pg_restore`, chave privada por arquivo passado como argumento);
   - restaura num banco novo `phzm_restore` e roda uma checagem: contagem de tenants e reservas, e a
     decifração de um campo cifrado com a `PAYMENTS_ENCRYPTION_KEY` guardada, sem imprimir o valor
     (só "ok" ou "falhou");
   - trocar o banco de produção é passo manual documentado;
   - teste de restauração mensal, à mão, registrado no runbook com data 🟡.
5. **Crontab versionado.** `deploy/oracle/crontab` com as linhas de backup (03:30) e auto-deploy
   (*/5), instalado por `crontab deploy/oracle/crontab` no runbook.
6. **Docker.** `logging: { driver: json-file, options: { max-size: "10m", max-file: "5" } }` em
   todos os serviços. Sem healthcheck Docker no worker 🟡: o `/api/health` (worker parado há mais
   de 3 min) e o UptimeRobot já cobrem.
7. **Sentry.**
   - `src/instrumentation.ts` e `src/worker/sentry.ts`: `environment = APP_ENV ??
     RAILWAY_ENVIRONMENT_NAME ?? NODE_ENV` e `release = SENTRY_RELEASE ?? RAILWAY_GIT_COMMIT_SHA`.
   - O commit vai **na imagem**: `ARG GIT_SHA` no Dockerfile vira `ENV SENTRY_RELEASE=$GIT_SHA`, e o
     compose passa `build.args.GIT_SHA: ${GIT_SHA:-unknown}`. O `auto-deploy.sh` exporta
     `GIT_SHA=$(git rev-parse HEAD)` só no `up --build`. Um restart pelo `set-secret.sh` ou um
     `compose up -d` manual não apaga o release. `APP_ENV=production` no `.env` da VM.
   - Regra de alerta no Sentry (configurada à mão): novo problema ou mais de 10 eventos em 1 h no
     worker. Fica no runbook.
8. **E-mail de produção.** Conferir no runbook: domínio `phzm.com.br` verificado no Resend, SPF,
   DKIM e DMARC (`p=quarantine` depois de uma semana em `none`) na Cloudflare. `EMAIL_REPLY_TO`
   apontando para uma caixa de suporte real.
9. **Runbook.** `docs/operacao/runbook.md`:
   - onde está cada coisa (VM, compose, `/opt/phzm/deploy/oracle/.env`, chaves, contas);
   - cofre: chave privada `age` e cópia do `.env` de produção, com dono e Mantovani;
   - site fora: o que olhar, em ordem;
   - deploy falhou: ler `deploy.log`, `deploy-failed`, como liberar;
   - rollback de código e a regra de que migração não volta (expand/contract);
   - restaurar backup (local e R2), incluindo a checagem de decifração, e testar mensalmente;
   - recriar a VM do zero (Docker, clone, `.env` do cofre, `rclone.conf`, crontab, DNS), com o tempo
     estimado de recuperação anotado depois do primeiro ensaio;
   - risco da Oracle recuperar instância Always Free ociosa e a decisão sobre Pay As You Go (§10);
   - girar segredos (`set-secret.sh`, depois atualizar a cópia no cofre; a
     `PAYMENTS_ENCRYPTION_KEY` não gira sem migração dos dados cifrados: só registrar);
   - estorno de cobrança em dobro pelo painel do MP da plataforma (§5.1);
   - ligar o cartão em produção (§5.10).

   O README "Piloto no servidor próprio" passa a apontar para o runbook. A linha do roadmap troca
   "6B: ir ao ar" por "6B: cobrança no cartão, e-mails, operação e jurídico".

### 5.8 Termos: versões, aceite e reaceite

**Textos versionados.**
- Os textos saem das páginas e vão para `src/content/legal/{termos,privacidade}/{versao}.tsx`
  (componentes puros com o corpo). `src/modules/billing/terms.ts` passa a ter:
  - `TERMS_VERSIONS`: lista ordenada `{ version, effectiveAt, summary }` (resumo do que mudou, em
    3–5 linhas, para a tela de reaceite e o e-mail);
  - `currentTermsVersion(now)`: a última com `effectiveAt <= now`;
  - `upcomingTermsVersion(now)`: a próxima, se houver.
  - São funções, não constantes: um servidor de pé quando chega o `effectiveAt` passa a usar a
    versão nova sem reiniciar, e os testes injetam `now`. `TERMS_VERSION` sai; `register-hotel` e
    `legal-page` passam a chamar `currentTermsVersion(clock())`.
- `/termos` e `/privacidade` mostram a vigente. `/termos/[versao]` e `/privacidade/[versao]` mostram
  as anteriores, com a faixa "Versão anterior, vigente de {data} a {data}".
- Versão única para termos e privacidade 🟡 (um aceite cobre os dois).
- Regra de publicação: `effectiveAt` ≥ data do deploy + 15 dias 🟡. Um teste unitário falha se a
  versão mais nova tem `effectiveAt` a menos de 15 dias da data do commit que a criou (anotada na
  própria entrada como `publishedAt`).

**Histórico de aceites.** Tabela `terms_acceptance` (§6), só inserção. Grava `tenant_id`,
`user_id`, `version`, `accepted_at` e `source` (`SIGNUP` | `REACCEPT`). Sem IP nem user agent 🟡: o
advogado decide se precisa (está no pacote). `Subscription.termsVersion/termsAcceptedAt` continuam
como "último aceite do hotel", gravados junto.
- O cadastro (`register-hotel.ts`) passa a gravar também a linha `SIGNUP`. Durante um aviso
  (existe versão próxima), o cadastro grava o aceite das duas versões, e `Subscription.termsVersion`
  fica com a próxima. Quem se cadastra no meio do aviso não é forçado ao reaceite logo depois 🟡.
  O aceite da próxima só é gravado se o formulário a mostrou: a caixa do cadastro traz os links
  para `/termos/{próxima}` e `/privacidade/{próxima}` com a data em que passa a valer, e manda a
  versão exibida num campo. O servidor grava as duas só se esse campo ainda for a versão anunciada
  no momento. Senão, grava só a vigente, e o reaceite cuida da próxima.
- Backfill na migração: uma linha por `Subscription` com `termsVersion` não nulo, usando o
  `actorUserId` da auditoria `tenant.terms_accepted` mais antiga do hotel, ou o Dono se não achar,
  `source = SIGNUP`.

**Reaceite.**
- Quem aceita é o Dono (o contrato é com o hotel). Funcionários não aceitam nada 🟡.
- **Aviso prévio sem passo manual 🟡.** Enquanto `upcomingTermsVersion(now)` existir, um passo do
  `billing.tick` grava `TERMS_UPDATED` (chave `terms:{version}`) para cada hotel não suspenso. A
  chave garante um envio só, e hotéis novos durante o aviso também recebem. Publicar a versão em
  `TERMS_VERSIONS` basta. Do anúncio até a vigência, o Dono vê uma faixa "Os termos vão mudar em
  {data}. Ver o que muda." com botão "Aceitar agora" (opcional).
- **Hotel sem aceite registrado 🟡.** Sem `Subscription` ou com `termsVersion` nulo (fábricas de
  teste, hotéis anteriores ao backfill), o hotel **não** é redirecionado: o Dono vê só a faixa. As
  fábricas de teste não mudam.
- A partir de `effectiveAt`, se o último aceite do hotel é anterior a `currentTermsVersion(now)`:
  - o Dono, ao abrir qualquer página do painel, é levado a `/{slug}/termos-atualizados`, que mostra
    o resumo, os links para os textos e o botão "Li e aceito". Não há outra saída além de "Sair" e
    da página "Assinatura" 🟡;
  - os outros papéis usam o painel normalmente e veem só uma faixa "O dono do hotel precisa aceitar
    os termos novos.";
  - as actions e as rotas continuam funcionando para todos, para não parar a recepção.
- **Mecanismo do redirecionamento: por página, não no layout 🟡.** No Next 16 o layout não roda de
  novo na navegação e não recebe o caminho (`node_modules/next/dist/docs/01-app/03-api-reference/
  03-file-conventions/layout.md`). Por isso:
  - helper `redirectIfTermsPending(ctx)` em `src/app/(app)/[tenantSlug]/_lib/`, chamado pelo
    carregamento de cada `page.tsx` do painel logo depois do `requireMembership` sem ação. Só age
    para `role = owner`;
  - não é chamado em `termos-atualizados` nem em `assinatura` (sem laço de redirecionamento);
  - um teste de estrutura varre os `page.tsx` sob `[tenantSlug]` e falha se algum, fora dessas duas
    exceções, não chama o helper (mesmo estilo do `actions-auth.test.ts`);
  - a faixa dos outros papéis pode ficar no layout: ela só informa.
- Action `acceptTermsAction` em `src/app/(app)/[tenantSlug]/termos-atualizados/actions.ts`, com
  `runMemberAction` e permissão nova `terms.accept` (só Dono). Input Zod `{ version }`; recusa versão
  diferente da vigente ou da próxima anunciada. Grava `terms_acceptance` (`REACCEPT`), atualiza
  `Subscription` e audita `tenant.terms_accepted {termsVersion, source}`. Idempotente.
- Em `SUSPENDED` a página continua acessível: `terms.accept` entra em `ALLOWED_WHEN_SUSPENDED`
  (`src/server/auth/session.ts`).
- Convidados: a página de aceitar convite ganha a linha "Ao entrar, você usa o sistema sob os Termos
  de uso e a Política de privacidade do Phzm Hotel" com os links. Sem caixa, sem gravação 🟡.

**Consentimentos de hóspede.** `CONSENT_VERSION` e `PRECHECKIN_CONSENT_VERSION` não mudam nesta fase.
Seus textos entram no pacote do advogado (§5.9).

### 5.9 Pacote para o advogado e privacidade corrigida

**Privacidade corrigida já na 6B (nova versão `2026-12-22`, com aviso de 15 dias).**
- Operadores: Oracle Cloud (hospedagem e banco; região a preencher pelo dono), Cloudflare (DNS e,
  com a 5B, armazenamento R2), Resend (e-mails), Sentry (erros, dados técnicos sem dado pessoal,
  fora do Brasil), Mercado Pago (pagamentos e assinatura), e "a partir da ativação": Meta/WhatsApp e
  a API da FNRH (gov.br). Railway sai.
- Transferência internacional: Sentry, Resend e Cloudflare ficam fora do Brasil (texto a revisar
  pelo advogado).
- Contato do encarregado: o e-mail de suporte, escrito fixo no componente da versão (não vem de
  variável de ambiente, para o texto jurídico não mudar sem mudar de versão).
- O resto do texto só muda se o advogado pedir.

**Pacote (`docs/legal/pacote-advogado-2026-12.md`).** Um documento para mandar ao advogado, com:
1. O que é o produto e quem é quem: a Phzm é operadora dos dados de hóspedes (o hotel é o
   controlador) e controladora dos dados dos hotéis e da equipe.
2. Links para as versões atuais de termos, privacidade e os dois consentimentos do hóspede (texto
   colado no anexo).
3. O que mudou desde a 6A (cartão, e-mails, operadores, histórico de aceites).
4. Perguntas objetivas:
   - LGPD: a divisão controlador/operador está certa? precisa de contrato de operador (DPA) com o
     hotel, anexo aos termos?
   - FNRH: o envio pela API em nome do hotel (5B) exige algo nos termos?
   - Retenção: prazos para FNRH, fiscal (5 anos?), auditoria, hóspede anonimizado, backups (30
     diários + 12 mensais);
   - Subprocessadores e transferência internacional (Oracle, Cloudflare, Resend, Sentry, Mercado
     Pago, Meta);
   - Aceite: aceite por clique do Dono com histórico (usuário, versão, data) basta? precisa de IP?
   - Reaceite: 15 dias de aviso e bloqueio do painel do Dono até aceitar é aceitável?
   - Cobrança: renovação automática no cartão, cancelamento a qualquer momento sem reembolso
     proporcional, suspensão após 60 dias de atraso; o CDC se aplica a pousada pessoa física?
   - Foro: domicílio do hotel contratante (texto atual) ou sede da Phzm?
   - Limitação de responsabilidade por overbooking vindo de OTA (iCal).
5. O que o advogado deve devolver: textos revisados, resposta às perguntas e prazos de retenção.
   Com isso, uma nova versão dos termos é publicada pelo mecanismo da §5.8.

### 5.10 Ligar o cartão em produção (passo manual, no runbook)

1. Na conta MP da plataforma: verificar os dados da conta, abrir a aplicação, "Ativar ambiente de
   produção" (setor, site https://phzm.com.br, aceites).
2. Em "Suas integrações → Webhooks": URL `https://phzm.com.br/api/webhooks/mercadopago/plataforma`,
   eventos "Pagamentos" e "Planos e assinaturas". O segredo é o mesmo `MP_PLATFORM_WEBHOOK_SECRET`.
3. Teste manual no sandbox (antes): duas contas de teste do Brasil (vendedora e compradora),
   aplicação criada na vendedora, credenciais de produção dela num ambiente de homologação, cartão
   de teste com titular `APRO`. Roteiro no runbook: ativar, conferir webhook de preapproval e de
   cobrança, conferir o período estendido, cancelar. Anotar no runbook:
   - os nomes reais dos tópicos e se o `notification_url` foi aceito;
   - se o `x-signature` de `subscription_preapproval` usa o id em minúsculas;
   - se o `payer_email` precisa ser o da conta MP do pagador e o que acontece quando difere (com um
     comprador de teste de e-mail diferente). Se precisar, a tela de ativação mantém o campo
     `payerEmail` com o aviso; se não precisar, o campo pode sair num PR seguinte;
   - um estorno de teste, para ver o webhook `payment` com `refunded` chegar à linha `CARD_MP`.
4. Em produção: `MP_PLATFORM_CARD_ENABLED=1` por `set-secret.sh`, reiniciar web e worker.
5. Primeiro cartão real: o próprio Líder (ou um hotel amigo) com o plano mais barato, cancelando
   depois.

## 6. Dados (uma migração, `2026xxxx_fase6b_cartao_emails_termos`)

Não destrutiva. `ALTER TYPE ... ADD VALUE` não pode ser usado na mesma transação em que foi criado;
o valor novo não é usado pela própria migração.

- `subscription_payment_method` ganha `CARD_MP`.
- Enum novo `CardSubscriptionStatus { PENDING, AUTHORIZED, PAUSED, CANCELLED }`.
- Tabela `card_preapproval` (todos os preapprovals do hotel, vigente e antigos):
  - `id uuid pk`, `tenant_id` (FK, RLS ENABLE + FORCE, `tenant_isolation`);
  - `preapproval_id text unique`;
  - `status CardSubscriptionStatus`;
  - `card_plan PlanKey`, `card_cycle BillingCycle`, `card_amount int` (centavos),
    `card_amount_pending int` (anulável, só durante a troca de plano);
  - `start_date timestamptz` (o enviado ao MP, para a regra de reaproveitar e de cancelar o
    `PENDING` velho);
  - `next_payment_at timestamptz` (anulável): o `next_payment_date` do MP na última leitura do
    preapproval (§5.1, fim do período e "Próxima cobrança");
  - `init_point text` (só enquanto `PENDING`; apagado ao autorizar ou cancelar);
  - `created_at`, `authorized_at`, `cancelled_at` (timestamptz);
  - índice `(status)` para a varredura.
- `subscription` ganha `card_preapproval_id uuid` anulável, FK para `card_preapproval(id)`: o
  vigente. Um novo substitui o anterior (o anterior já foi cancelado no MP) e o antigo continua na
  tabela, para a lookup e a varredura acharem cobranças tardias.
- `subscription_payment` ganha `provider_authorized_payment_id text unique` (anulável),
  `reversed_at timestamptz` e `reversal_status text` (anuláveis, §5.1 estorno).
- Tabela `billing_notification`:
  - `id uuid pk`, `tenant_id` (FK, RLS ENABLE + FORCE, `tenant_isolation`);
  - `kind` (enum `BillingNotificationKind`: `DUE_SOON`, `PAST_DUE`, `RESTRICTED`, `SUSPENDED`,
    `PAYMENT_CONFIRMED`, `CARD_PAYMENT_FAILED`, `CARD_CANCELLED`, `TERMS_UPDATED`);
  - `dedupe_key text`, `unique (tenant_id, dedupe_key)`;
  - `data jsonb` (sem dado pessoal);
  - `status` (enum `PENDING`, `SENDING`, `SENT`, `SKIPPED`, `FAILED`), `attempts int default 0`,
    `next_attempt_at timestamptz default now()`, `locked_until timestamptz`, `sent_at`,
    `last_error text` (só código/classe, sem endereço), `created_at`;
  - índice `(status, next_attempt_at)` onde `status = 'PENDING'`.
- Tabela `terms_acceptance`:
  - `id uuid pk`, `tenant_id` (FK, RLS ENABLE + FORCE, `tenant_isolation`), `user_id text` **sem
    FK** 🟡 (como o `actorUserId` do audit: o histórico não pode impedir nem sumir com a remoção ou
    anonimização de um usuário), `version text`, `source` (enum `SIGNUP`/`REACCEPT`),
    `accepted_at timestamptz`;
  - índice `(tenant_id, accepted_at desc)`;
  - só inserção 🟡: os `ALTER DEFAULT PRIVILEGES` dão tudo ao `phzm_app`, então a migração repete o
    padrão de `20261201160000_audit_append_only`:
    `REVOKE UPDATE, DELETE, TRUNCATE ON "terms_acceptance" FROM phzm_app;` e o mesmo `FROM PUBLIC`;
  - backfill como em §5.8.
- Funções `SECURITY DEFINER`, liberadas só para `phzm_app`:
  - `subscription_preapproval_lookup(p_preapproval_id text) returns table(tenant_id uuid)`, sobre
    `card_preapproval`;
  - `platform_subscription_overview()` recriada (`DROP` + `CREATE`, porque o retorno muda) com as
    colunas `card_status`, `card_amount` e `card_amount_pending` do vigente.
  - `platform_subscription_overview_v2()` (a que o admin lê) recriada com as mesmas colunas e o
    cartão, e com os alertas da 6B na contagem do bloco "Alertas de cobrança":
    `double_charge_possible` (todas as razões), `card_amount_mismatch`, `card_late_payment`,
    `card_amount_pending`, `card_amount_drift`, `card_payment_reversed`,
    `card_payment_reversal_resolved` e `card_foreign_preapproval` (todos com `metadata.alert`). A
    policy `owner_subscription_alerts` (da `20261223120000`, que não muda) é recriada aqui com a
    mesma lista, senão a função não enxerga as linhas. A lista e os rótulos ficam em
    `src/modules/billing/subscription-alerts.ts`, e o teste de schema confere que as três batem.
- Os destinatários dos e-mails vêm de `member` join `user` direto no `withTenant`: a migração init
  já concede `SELECT` ao `phzm_app` e essas tabelas não têm RLS. Sem função nova.
- `.env.example` ganha: `MP_PLATFORM_CARD_ENABLED`, `EMAIL_REPLY_TO`, `EMAIL_CONSOLE`, `APP_ENV`,
  `SENTRY_RELEASE`. Um `deploy/oracle/.env.example` novo traz `HC_BACKUP_URL`, `HC_DEPLOY_URL`,
  `BACKUP_AGE_RECIPIENT` e `APP_ENV`.

## 7. Telas e permissões

**Página "Assinatura"** (`subscription-panel.tsx`, mobile primeiro). `SubscriptionView` ganha
`card: { available: boolean; status: CardSubscriptionStatus | null; amount; cycle; plan;
nextChargeAt: Date | null; nextChargeRetrying: boolean; initPoint: string | null; canManage: boolean }
| null`, filtrado por
papel 🟡:
- Dono (`billing.manage`): tudo, com `initPoint` e ações;
- Gerente: estado, valor e data, `initPoint` nulo e `canManage` falso;
- Recepção: `card` nulo.

Blocos:
- sem cartão e disponível: cartão "Pagar no cartão automaticamente" com o valor e o ciclo
  escolhidos, o campo "E-mail da sua conta Mercado Pago" (pré-preenchido) e o botão "Ativar no
  Mercado Pago" (abre o `init_point` na mesma aba);
- `PENDING`: "Falta concluir no Mercado Pago." com "Continuar" (o `init_point` guardado) e
  "Desistir";
- `AUTHORIZED`: "Cobrança automática ativa. Próxima cobrança em {data}: R$ {valor}." (ou, com
  `nextChargeRetrying`, "Cobrança automática ativa. O Mercado Pago está tentando cobrar de novo.") e
  "Cancelar cobrança automática";
- `PAUSED`: "A cobrança no cartão está pausada no Mercado Pago." com link para o MP e o Pix;
- histórico: o método `CARD_MP` aparece como "Cartão" (ou "Estornado"/"Contestado").
- Actions novas em `assinatura/actions.ts`, todas `billing.manage`: `startCardSubscriptionAction`,
  `cancelCardSubscriptionAction`, `changeCardPlanAction` e `syncCardSubscriptionAction` (disparada
  pelo componente cliente na volta do MP). Cada uma ganha entrada em `actions-auth.test.ts`.

**Admin** (`/admin/assinaturas`): coluna "Cartão" (status e valor) e ação "Cancelar cobrança
automática" (`cancelCardSubscriptionAdminAction`, `requirePlatformAdmin`, 404 fora da lista).

**Termos atualizados:** página nova `/[slug]/termos-atualizados` com entrada nova em
`actions-auth.test.ts`.

**Auth:** `/esqueci-senha` e `/redefinir-senha` públicas, com rate-limit.

| Ação | Dono | Gerente | Recepção | Limpeza |
|---|---|---|---|---|
| Ativar, trocar plano e cancelar cartão | ✅ (`billing.manage`) | — | — | — |
| Ver estado do cartão | ✅ | ✅ | — | — |
| Aceitar termos novos | ✅ (`terms.accept`, nova) | — | — | — |
| Receber e-mail de cobrança | ✅ | — | — | — |
| Esqueci minha senha | todos | todos | todos | todos |

## 8. Verificação

- **Unitários:**
  - builders de e-mail (cada `kind`, escape de HTML, textos iguais aos de `status-text.ts`);
  - chaves de deduplicação; `DUE_SOON` no fuso do hotel, incluindo "primeira avaliação com 1 dia
    restante → um e-mail só" e "pulei os dias 7 e 3";
  - mapeamento de status do preapproval e da cobrança autorizada;
  - `start_date` do preapproval (teste, ativo, atrasado: `paidUntil − 3 dias` ou agora + 10 min) e
    a regra de reaproveitar o `PENDING`;
  - `currentTermsVersion(now)`/`upcomingTermsVersion(now)` com `now` injetado e a regra dos 15 dias;
  - conversão centavos ↔ reais e Zod das respostas no http-client (com respostas gravadas).
- **Integração (sempre com `FakeMp`, mesmo processo):**
  - ativar (flag ligada) → `PENDING` com `init_point` → `fakeAuthorizePreapproval` + webhook
    `subscription_preapproval` → `AUTHORIZED`; chamadas com `FAKE_PLATFORM_TOKEN`, nunca o token
    de um hotel;
  - `fakeChargePreapproval(approved)` + webhook `subscription_authorized_payment` → linha `CARD_MP`
    `APPROVED`, **`currentPeriodEnd` estendido**, status `ACTIVE`, `PAYMENT_CONFIRMED` na outbox;
  - mesma cobrança por webhook e varredura em paralelo (`Promise.all`) → uma linha e um período
    somado só;
  - cobrança recusada → período igual, `CARD_PAYMENT_FAILED` enfileirado uma vez;
  - webhook perdido → `billing.card-sweep` encontra e credita;
  - cobrança tardia de preapproval substituído ou cancelado → hotel achado pela lookup, período
    creditado, audit `subscription.card_late_payment`;
  - **flag desligada com preapproval `AUTHORIZED`** → bloco de ativação some e
    `startCardSubscription` recusa, mas a cobrança aprovada ainda estende o período e o cancelamento
    funciona;
  - ativar com Pix `PENDING` aberto → Pix cancelado;
  - Pix aprovado com cartão `PENDING` → varredura cancela o preapproval velho;
  - Pix aprovado com cartão `AUTHORIZED` e cobrança em `recycling` → audit
    `subscription.double_charge_possible`;
  - `changeCardPlanAction` → `updatePreapproval` com o novo valor, `card_plan`/`card_amount`
    gravados, e a cobrança seguinte grava o plano novo na `Subscription`; falha HTTP → nada muda;
    `PAUSED` → recusa tratada; valor do MP diferente de `card_amount` → `card_amount_drift`;
  - estorno e contestação (`fakeRefundCardPayment`) + webhook `payment` → `reversed_at` gravado,
    audit `subscription.card_payment_reversed`, período igual;
  - NOT_FOUND do MP em `getPreapproval`/`getAuthorizedPayment` → `IGNORED`, estado igual;
  - `extendTrial` com cartão `AUTHORIZED` sem cobrança → recusa;
  - cancelar (Dono e admin) → `CANCELLED` no fake e no banco, período mantido;
  - `SubscriptionView.card` por papel: Dono com `initPoint`, Gerente sem, Recepção nulo;
  - webhook: assinatura inválida → 401 antes do banco; tópicos novos com id malformado → 200 sem
    ação; id alfanumérico em maiúsculas; preapproval de outro hotel (`external_reference`
    diferente) → ignorado e auditado;
  - outbox: o passo `DUE_SOON` do tick grava só o menor limiar; transição para `PAST_DUE` grava uma
    notificação (com cartão `AUTHORIZED`, `next_attempt_at` + 48 h); `billing.notify` envia (array
    `sentEmails`), marca `SENT`, refaz com espera em falha, marca `SKIPPED` se o hotel pagou antes,
    não loga endereço; duas execuções de `billing.notify` em paralelo → cada e-mail sai uma vez;
    `SENDING` vencido volta a `PENDING`;
  - `TERMS_UPDATED` gravado pelo tick enquanto houver versão próxima, uma vez por hotel;
  - destinatários: só owners do hotel certo (dois hotéis no teste);
  - RLS: `billing_notification`, `card_preapproval` e `terms_acceptance` no
    `rls-structure.test.ts` e teste de isolamento entre dois hotéis; `terms_acceptance` recusa
    `UPDATE`/`DELETE` para `phzm_web` e `phzm_app`;
  - termos: versão nova vigente → Dono redirecionado, Recepção não; hotel sem `termsVersion` → só a
    faixa; cadastro durante o aviso grava as duas versões; `acceptTermsAction` grava histórico e
    audita; Recepção chamando a action → recusa; teste de estrutura dos `page.tsx` com o helper;
  - reset de senha: pedido para e-mail inexistente responde igual; token válido troca a senha;
    rate-limit; `/api/auth/reset-password/*` e afins continuam 404;
  - todas as actions novas em `actions-auth.test.ts`.
- **E2E** (o Playwright roda em outro processo e não alcança o `FakeMp` do servidor):
  - `assinatura-cartao.spec.ts`: Dono ativa o cartão; o `initPoint` do fake é o `back_url`, então a
    "volta" é imediata; o `syncCardSubscriptionAction` disparado na volta lê `authorized` do fake do
    servidor (§5.2) e a tela mostra "Cobrança automática ativa". A cobrança aprovada é simulada pelo
    helper do E2E direto no banco, com a conexão do E2E: grava a linha `CARD_MP` e chama
    `creditSubscriptionPeriod` (padrão D3 da 6A). Recarrega e vê o período novo; cancela e vê o Pix
    de volta. Sem `fakeAuthorize`/`fakeCharge` no E2E.
  - `termos-reaceite.spec.ts`: com uma versão nova vigente injetada no teste, o Dono cai na tela,
    aceita e volta ao painel; depois, numa segunda rodada com outra versão, navega entre duas abas
    pelo menu (navegação no cliente) e é levado à tela nas duas.
  - `esqueci-senha.spec.ts`: com `EMAIL_CONSOLE=1`, pede o link; o teste lê o token na tabela
    `verification` do Better Auth pela conexão do E2E (como `invitation.spec.ts` insere o convite
    direto), abre `/redefinir-senha?token=...`, redefine e entra.
- **Produção (manual, registrado no runbook com data):**
  - derrubar o worker na VM e ver o alerta do UptimeRobot;
  - rodar `backup.sh`, ver o arquivo no R2 e o ping do Healthchecks;
  - `restore.sh` num banco `phzm_restore`, conferir as contagens e a decifração;
  - forçar um erro no worker e ver o evento no Sentry com o `release` = commit, inclusive depois de
    um `set-secret.sh`;
  - teste do cartão no sandbox (§5.10).
- **O gate de sempre:** `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm test`,
  `pnpm build`, `pnpm worker:build`, `npx playwright test`, `pnpm db:drift`; `shellcheck` nos scripts
  de `deploy/oracle/` se estiver disponível.

## 9. O que fica para quem constrói

- Textos finais dos e-mails, da tela de reaceite e do resumo da versão, desde que cubram a §5.5 e a
  §5.8 e reusem `status-text.ts`.
- Layout dos blocos do cartão na página "Assinatura", seguindo o painel atual.
- Nomes exatos dos campos do MP, conferidos na doc oficial antes de escrever o http-client (o que
  não for confirmável fica atrás do fake e entra no roteiro do sandbox).
- A ordem das entregas. Sugestão 🟡, cada uma num PR verde:
  1. produção (§5.7) e Sentry, porque protege o que já está no ar;
  2. outbox e e-mails de cobrança, com o reset de senha;
  3. termos versionados, histórico, reaceite e privacidade corrigida, mais o pacote do advogado;
  4. cartão (cliente, fake, `creditSubscriptionPeriod`, `card_preapproval`, sync, webhook,
     varredura, troca de plano, telas).
- Se a API do Better Auth para reset não existir na versão instalada, implementar com a tabela
  `verification` dele seguindo a doc da versão, sem tabela nova.
- Se o SDK do Resend não aceitar chave de idempotência, a deduplicação da outbox basta.

## 10. Riscos

- **Tópicos e assinatura do webhook de assinaturas não confirmados.** O fake segue o que a doc diz;
  o sandbox confirma. A varredura de 30 min cobre qualquer webhook perdido ou mal entendido.
- **`payer_email` diferente da conta MP do Dono.** O checkout pode recusar. Mitigado pelo campo
  "E-mail da sua conta Mercado Pago" e conferido no sandbox (§5.10).
- **Cobrança em dobro (Pix + cartão).** Mitigada pelo `start_date` 3 dias antes do vencimento (o
  cartão passa antes do atraso), pelo Pix escondido com cartão `AUTHORIZED` antes do atraso e pelo
  aviso quando ele volta. Se acontecer, o período estende duas vezes (o hotel não perde), o admin
  recebe o audit `subscription.double_charge_possible` e estorna pelo painel do MP se o Dono pedir.
- **Estorno ou contestação do cartão.** O período não volta sozinho; o admin decide a partir do
  audit `subscription.card_payment_reversed`.
- **Retentativas do MP mudarem.** Não importa: o estado vem das datas.
- **E-mail em massa por bug.** A chave única por motivo e a reserva `SENDING` impedem repetição; o
  worker envia no máximo 50 por minuto.
- **Backup cifrado sem a chave, ou sem o `.env`.** Se a chave privada do `age` se perder, os
  backups remotos não servem. Se o `.env` se perder, os campos cifrados não decifram. O runbook
  exige os dois no cofre (dono e Mantovani), e o teste mensal confere a decifração.
- **Oracle recuperar a VM Always Free ociosa.** A Oracle pode recuperar instâncias Always Free com
  CPU, rede e memória baixas por 7 dias, e um piloto com pouco tráfego se encaixa nisso. Decisão 🟡:
  converter a conta para Pay As You Go, que mantém os recursos Always Free sem custo e não sofre essa
  recuperação, com alerta de orçamento em R$ 1. Até a conversão, o monitor avisa e o backup no R2
  permite recriar a VM pelo runbook.
- **Conflito com a 5B** no schema e no `.env.example`. Resolver no merge, com a migração da segunda a
  entrar refeita com timestamp posterior.

## 11. Decisões depois da revisão

Três revisões (construtor, dinheiro e segurança, aderência ao escopo) leram a primeira versão. O
que mudou:

- **Crédito do cartão.** A linha `CARD_MP` nascia `APPROVED` e `approveSubscriptionPayment`
  devolvia `ALREADY` sem estender nada. Agora o miolo vira `creditSubscriptionPeriod`, usado por
  Pix, manual e cartão. A transação trava o tenant antes, procura pelo
  `provider_authorized_payment_id` e insere com `on conflict do nothing` (§5.1).
- **E2E do cartão e do reset.** O `FakeMp` é por processo. O fake autoriza o preapproval no próprio
  servidor, a cobrança do E2E vai direto ao banco (padrão D3), e o reset lê o token na tabela
  `verification`. `EMAIL_CONSOLE=1` com trava de `APP_URL` local libera o console sender no
  `next start` do E2E (§5.2, §5.5, §8).
- **Reaceite.** Saiu do layout (o Next 16 não roda o layout de novo nem passa o caminho). Agora é um
  helper por página com teste de estrutura. Hotel sem `termsVersion` não é redirecionado (§5.8).
- **Reset de senha.** Server Actions com `auth.api`, link próprio `/redefinir-senha?token=`, a
  allowlist do `/api/auth` fica fechada e tem teste (§5.6).
- **Assinaturas do `MpClient`** com `accessToken` primeiro (§5.2).
- **Troca de plano com cartão.** Action nova `changeCardPlanAction`. `card_plan` e `card_amount`
  mudam juntos depois do MP; `Subscription.plan` muda na cobrança seguinte; `card_amount_pending` e
  o audit `card_amount_drift` cobrem a queda entre o MP e o app (§5.1).
- **A flag só controla ativação nova.** Sync, webhook, varredura, troca e cancelamento continuam
  (§5.1, §5.4).
- **Tabela `card_preapproval`** guarda todos os preapprovals do hotel. A lookup e a varredura acham
  cobranças tardias de preapproval antigo ou cancelado (45 dias) (§5.3, §5.4, §6).
- **Estorno e contestação** do cartão: despacho pelo método da linha, `reversed_at`, audit de
  alerta, período intocado (§5.1).
- **Cobrança em dobro.** `start_date` = `paidUntil − 3 dias`, `PAST_DUE` com cartão adiado 48 h,
  aviso no Pix, audit `double_charge_possible`, estorno manual pelo painel do MP (§5.1, §5.5).
- **`PENDING` velho.** Guarda `start_date`; reaproveita só se igual e futuro; a varredura cancela os
  que ficaram velhos depois de um Pix ou de `extendTrial` (§5.1, §5.4).
- **`payer_email`.** Campo na ativação, não gravado, e passo no sandbox (§5.1, §5.10, §10).
- **`DUE_SOON`.** Só o menor limiar, os maiores entram `SKIPPED`, fuso do hotel, passo próprio do
  tick (§5.5).
- **`billing.notify`** reserva as linhas (`SENDING`, `locked_until`, `skip locked`) (§5.5, §6).
- **Termos como funções** `currentTermsVersion(now)` e `upcomingTermsVersion(now)`; `TERMS_VERSION`
  sai (§5.8).
- **Aviso dos termos sem script.** O tick grava `TERMS_UPDATED` enquanto houver versão próxima; o
  cadastro no aviso grava as duas versões; teste dos 15 dias (§5.8).
- **Backup.** `--pre-deploy` só local; falha remota pinga `/fail` e sai 0; `restore.sh` aceita
  `.sql.gz` e `.dump.age`; cópia do `.env` no cofre e checagem de decifração (§5.7).
- **`.env` da VM** é `/opt/phzm/deploy/oracle/.env`, lido por chave pelos scripts; modelo em
  `deploy/oracle/.env.example` novo (§5.7, §6).
- **Sentry release na imagem** (`ARG GIT_SHA`), para sobreviver a `set-secret.sh` (§5.7).
- **Risco da Oracle Always Free ociosa** e decisão de Pay As You Go (§10, runbook).
- **`terms_acceptance`** com `REVOKE UPDATE, DELETE, TRUNCATE` e `user_id` sem FK (§6).
- Menores: destinatários lidos de `member`/`user` direto (sem `tenant_owner_emails`); `DATA_ID_RE`
  atual reusado; fallback do tópico `payment` cortado; uma só via de sync na volta do MP
  (componente cliente + action); `SubscriptionView.card` filtrado por papel; NOT_FOUND → `IGNORED`;
  `initPoint` do fake = `back_url`; heartbeat e healthcheck Docker do worker cortados;
  `terms.accept` em `ALLOWED_WHEN_SUSPENDED`; `EMAIL_REPLY_TO` sem derivar de `PLATFORM_CONTACT` e
  contato do encarregado fixo no texto versionado.

O que foi recusado ou ajustado:

- **Status novos `REFUNDED`/`CHARGED_BACK` no enum de pagamento** (proposta de uma revisão):
  recusado. Duas colunas anuláveis (`reversed_at`, `reversal_status`) marcam a linha sem mexer nos
  filtros e índices que usam o enum de status.
- **Estorno pela API (`POST /v1/payments/{id}/refunds`) com teste:** adiado. O caso é raro com o
  `start_date` antecipado e o Pix escondido; o admin estorna pelo painel do MP, com passo no
  runbook. Entra em código se acontecer mais de uma vez.
- **Mostrar o Pix só a partir do dia 3 de atraso:** trocado pelo aviso no Pix e pela cobrança 3
  dias antes. Esconder o Pix deixaria sem saída o Dono cujo cartão foi recusado de vez.
- **Trocar o índice parcial de um `PENDING` por hotel** (outra saída para o crédito do cartão):
  recusado em favor de `creditSubscriptionPeriod`, que não mexe em índice.
- **Recriar o preapproval no `extendTrial`:** trocado por recusar a extensão com cartão
  `AUTHORIZED` sem cobrança (o admin cancela antes) e cancelar o `PENDING` velho pela varredura.
- **`user_id` com `ON DELETE RESTRICT`:** trocado por coluna sem FK, para não travar remoção nem
  anonimização de usuário.
