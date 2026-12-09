# Fase 3B — Mercado Pago no fluxo de reserva (design)

**Data:** 2026-12-08 · **Status:** aprovado por delegação. O usuário pediu "começe a fase 3b" e, desde 2026-12-02, que eu prossiga sem perguntar. As decisões marcadas 🟡 são minhas, e o usuário pode corrigi-las.
**Base:**
- o spec principal `2026-12-01-phzm-hotel-design.md`: D2 (OAuth por hotel, o Phzm nunca custodia dinheiro), §9.1 passos 4, 5 e 7, §9.2 (link de pagamento), §9.4 (estorno por API), §12 (segurança) e §17 (riscos do token);
- a Fase 3A, `2026-12-07-fase-3a-reserva-direta-design.md`, que já entrega o motor completo com Pix manual.

## Por quê

Com a 3A, o hotel recebe reservas pelo site, mas a recepção precisa **conferir o Pix na mão** e confirmar o sinal. A 3B fecha o ciclo:
- o hóspede paga um **Pix do Mercado Pago na própria tela da reserva**;
- a reserva confirma **sozinha** em segundos;
- o reembolso de um Pix do MP sai **pela API**, sem ninguém fazer uma transferência manual;
- a recepção ganha um **link de pagamento** para mandar pelo WhatsApp às reservas de balcão.

O dinheiro cai direto na conta MP do hotel (D2).

## Objetivos

1. **Conectar o Mercado Pago (OAuth com PKCE)** em Configurações → "Pagamentos". Só o Dono conecta e desconecta, com a permissão nova `payments.connect` 🟡.
   - A tela mostra: o status, a conta conectada (o `user_id` e o apelido do MP), a validade do token, "Reconectar" e "Desconectar".
   - Desconectar volta o hotel para o Pix manual, se houver chave cadastrada. Sem chave, a reserva pelo site fica indisponível, como já acontece hoje.
2. **Pix automático no site.** Com o MP conectado, a reserva pública cria um pagamento Pix no MP com o token do hotel. A tela do token (`/reservar/<slug>/r/<token>`) mostra:
   - o **QR Code e o copia-e-cola**, no lugar da chave manual;
   - a mesma contagem regressiva;
   - o polling, que já existe.
   O formulário passa a pedir o **CPF**, só quando o hotel usa o MP, porque o Pix do MP exige o pagador (LGPD: coletar só quando precisa).
3. **Confirmação automática.**
   - O webhook `POST /api/webhooks/mercadopago/<tenantId>` valida a `x-signature` (HMAC-SHA256 com o manifesto `id:<data.id>;request-id:<x-request-id>;ts:<ts>;` e uma janela de 5 min 🟡), grava um `WebhookEvent` único e enfileira o job `payments.sync`.
   - O worker **busca o pagamento na API do MP**, porque nunca confia no corpo do webhook.
   - Se o pagamento estiver `approved` e o valor bater, o `Payment` passa a APPROVED e a reserva vai de PENDING para CONFIRMED, na mesma transação, com a reserva travada.
   - O audit registra `payment.approved`.
4. **Reconciliação sem webhook** 🟡. O job `payments.reconcile` roda a cada minuto e consulta no MP os `Payment` PIX_MP ainda PENDING, criados há menos de 24 h. Ele faz duas coisas:
   - deixa o sistema correto mesmo se um webhook se perder;
   - permite **desenvolver localmente sem túnel público**, já que o MP não alcança `localhost`.
5. **Pagamento tardio** (§9.1 passo 7). Quando o MP aprova um Pix de uma reserva já EXPIRED, o sistema **reaproveita a regra de confirmação tardia da 3A**: reocupa os mesmos quartos e a reserva vira CONFIRMED.
   - Se a reocupação falhar (quarto tomado, quarto inativo ou check-in no passado), o pagamento fica APPROVED, a reserva continua EXPIRED e o pagamento vira **"Pix sem quarto"**.
   - O painel mostra um alerta, "Pix recebido sem quarto disponível — estorne ou realoque", e um botão **"Estornar Pix"**, que exige `refunds.approve`. Nunca sobrescreve outra reserva.
6. **Estorno pela API** (§9.4). Quando um reembolso aprovado (no cancelamento direto ou na aprovação de uma `RefundRequest`) tem como origem um pagamento `PIX_MP`, o sistema chama `POST /v1/payments/{id}/refunds` com o valor, usando o token do hotel e `X-Idempotency-Key` igual ao id do `Payment` REFUND.
   - Na transação, o REFUND nasce **PENDING**. Ao fim, o job `payments.refund` o executa e o marca APPROVED (com o `providerRefundId`) ou REJECTED, com alerta.
   - A ficha mostra "Estorno em processamento", "Estornado" ou "Falhou — tente de novo".
   - Os outros métodos continuam só registrados, como na 3A.
7. **Link de pagamento no balcão** (§9.2). Na ficha de uma reserva PENDING, o botão **"Gerar link de pagamento"**:
   - cria o `publicToken`, se não houver;
   - cria o Pix MP do sinal, com vencimento no `holdExpiresAt`;
   - mostra o link `/reservar/<slug>/r/<token>` com botões "Copiar" e "Enviar pelo WhatsApp" (`wa.me`, com o telefone do hóspede).
   Com o hotel sem MP, o mesmo link mostra a chave Pix manual, como já acontece hoje.
8. **Renovação do token.** O job diário `payments.refresh-tokens` renova, pelo `refresh_token`, os tokens que vencem em menos de 30 dias. Se a renovação falhar, o status vira "Reconectar necessário" e um alerta aparece no painel do Dono.
   - Um token inválido (401 do MP) no meio de uma operação tem o mesmo efeito.
   - Nesse caso a reserva pública **cai para o Pix manual**, se houver chave, em vez de quebrar 🟡.

## Não-objetivos

- **Cobrança do SaaS** (D12, o MP do próprio Phzm): fica para a Fase 6.
- **Cartão de crédito, boleto e Checkout Pro:** só Pix, porque é o que a pousada brasileira usa no sinal.
- **WhatsApp e e-mail de confirmação:** Fase 5. A tela do token continua sendo o comprovante.
- **Split ou taxa da plataforma** (`marketplace_fee`): o Phzm não cobra por transação.
- **Estorno parcial de vários pagamentos MP de uma reserva:** veja Design, Estorno, abaixo.

## Anti-objetivos

- **Confiar no corpo do webhook ou no valor vindo do cliente.** A fonte da verdade é sempre `GET /v1/payments/{id}` com o token do hotel, e o valor e o `external_reference` precisam bater.
- **Confirmar duas vezes, ou estornar duas vezes.** Isso é garantido por:
  - idempotência pelo `WebhookEvent` único, pelo `X-Idempotency-Key` e pela trava da reserva;
  - o `providerPaymentId` único por hotel, que já existe.
- **Vazar o token do hotel.** O `access_token` e o `refresh_token` ficam **cifrados em repouso** (AES-256-GCM, com a chave em `PAYMENTS_ENCRYPTION_KEY`). Eles nunca aparecem em log, em audit ou no cliente.
- **Um webhook de um hotel mexer em outro.** O tenant vem da URL, e o pagamento é buscado com o token **desse** hotel. Um id de outro hotel não é encontrado.
- **Overbooking:** o pagamento tardio nunca sobrescreve uma ocupação, e o EXCLUDE continua sendo o guarda.

## Abordagens consideradas

1. **Cliente HTTP próprio, fino, com `fetch`** (escolhida 🟡). São uns 5 endpoints: oauth/token, criar pagamento, buscar pagamento, refund e users/me.
   - A interface `MpClient` é injetável, e os testes usam um **MP falso em memória**: determinístico, sem rede e sem depender do sandbox no CI.
   - Um script manual `pnpm mp:smoke` exercita o sandbox real com `MP_TEST_ACCESS_TOKEN`.
2. **SDK oficial `mercadopago` (Node).** Ele dá tipos prontos e um `WebhookSignatureValidator`. Em troca, adiciona uma dependência grande para poucos endpoints, além de controle menor sobre timeout e idempotência. Fica fácil de trocar depois, porque o `MpClient` isola essa escolha.
3. **Checkout Pro** (redirecionar para o MP). É mais simples, mas o hóspede sai da página do hotel, perde a contagem regressiva e o fluxo de reserva. Isso contraria a §9.1, que define QR na tela.

O **webhook e a reconciliação juntos**, em vez de só webhook, são 🟡: o polling de 1 minuto custa pouco e cobre webhook perdido, MP fora do ar e o desenvolvimento local.

## Design

### Dados (migração nova, sem reset)

**`mp_connection`** (1:1 com o tenant, RLS, FK composta):
- `mp_user_id`, `nickname?`, `public_key?`, `live_mode bool`;
- `access_token_enc`, `refresh_token_enc` (bytea ou base64, cifrados com AES-256-GCM, com IV e tag por valor);
- `expires_at`;
- `status`: CONNECTED, NEEDS_RECONNECT ou DISCONNECTED;
- `connected_by_user_id`, `connected_at`, `last_error?`.

**`oauth_state`** (curta duração):
- `state` aleatório, `code_verifier`, `tenant_id`, `user_id`, `expires_at` (10 min);
- uso único.

**`webhook_event`**:
- `provider`, `event_id`, `tenant_id`, `topic`, `data_id`, `received_at`, `processed_at?`;
- unique `(provider, event_id)`, ou `(tenant_id, data_id, x-request-id)` quando não houver id.

**`payment`** ganha:
- `qr_code text?`, `qr_code_base64 text?`, `expires_at`;
- `provider_status?`, `provider_refund_id?`;
- `orphan bool default false`, para o "Pix sem quarto";
- `refund_of_payment_id?`, a FK composta para o pagamento estornado.
O `providerPaymentId` já existe.

**`guest`** guarda o CPF no campo de documento que já existe (tipo CPF). A validação de dígitos é feita no servidor.

### Fluxos

- **OAuth:**
  - `GET /api/mp/connect` exige `payments.connect`. Ele gera o `state` e o PKCE S256 e redireciona para `auth.mercadopago.com/authorization` com o `client_id` e a `redirect_uri` fixa `${APP_URL}/api/mp/callback`.
  - O callback valida e consome o `state`, troca o code em `/oauth/token`, busca `users/me`, grava a conexão cifrada e audita `payments.connected`.
- **Criar o Pix** (site e link do balcão):
  - Fora da transação da reserva (chamada HTTP), mas depois do commit:
    - cria o `Payment` PIX_MP PENDING;
    - chama `POST /v1/payments` com `transaction_amount` igual ao sinal em reais, `payment_method_id=pix`, o `payer` (email, nome e CPF), `date_of_expiration` no `holdExpiresAt`, `external_reference` igual a `payment.id`, `notification_url` e `X-Idempotency-Key` igual a `payment.id`;
    - grava o `providerPaymentId`, o QR e o copia-e-cola.
  - Se o MP falhar:
    - a reserva **continua** PENDING;
    - a tela do token mostra "Não conseguimos gerar o Pix agora", com botão "Tentar de novo", que regera com idempotência;
    - a chave manual aparece se existir 🟡.
- **Sincronizar** (`payments.sync`, chamado pelo webhook e pela reconciliação):
  - busca o pagamento no MP;
  - acha o `Payment` local por `(tenant, providerPaymentId)` e confere o `external_reference`;
  - aplica a transição numa transação com `lockReservation`:
    - `approved` com valor igual: APPROVED, mais a confirmação ou a regra tardia;
    - `rejected`, `cancelled` ou `expired`: o status correspondente;
    - `refunded`, `charged_back`: registra e gera alerta 🟡.
  - É idempotente, porque um estado já aplicado não faz nada.
- **Confirmação:**
  - a reserva PENDING é confirmada pelo **mesmo núcleo do `confirmDeposit` da 3A** (extrair uma função interna sem sessão: `applyDepositApproved(tx, …)`), com o actor nulo (sistema);
  - a reserva EXPIRED tenta a reocupação. Se a reocupação falhar, o pagamento é marcado `orphan = true`, com audit e alerta.
- **Estorno:**
  - Na transação, `recordRefund` cria o REFUND **PENDING** quando a origem é PIX_MP e enfileira `payments.refund`.
  - Origem do estorno: o pagamento PIX_MP aprovado, mais recente, com saldo estornável. Se o valor passar do saldo de um pagamento, o sistema divide entre os pagamentos MP, do mais recente ao mais antigo 🟡. O resto (pagamentos em dinheiro e outros) fica registrado como hoje, com o método escolhido.
  - O job chama a API, marca APPROVED ou REJECTED e audita.
  - Para o saldo, só o REFUND **APPROVED** conta, o que já é a regra.
  - Um REFUND PENDING bloqueia outro cancelamento ou estorno do mesmo pagamento: o teto passa a considerar REFUND PENDING e APPROVED.

### Segurança e configuração

- **Env novas:**
  - `APP_URL`: a base pública, usada no callback e na `notification_url`;
  - `PAYMENTS_ENCRYPTION_KEY`: 32 bytes em base64.
  - As MP_* já existem.
- A validação de env falha cedo **só se o MP estiver habilitado** (`MP_CLIENT_ID` presente). Sem MP, o sistema roda como na 3A.
- A rota do webhook é pública, mas tem várias proteções:
  - valida a assinatura antes de tocar o banco;
  - responde 200 rápido, depois de enfileirar;
  - limita o tamanho do corpo;
  - aplica rate limit por tenant;
  - um tenant inexistente responde 200 sem efeito, para não ser usado como oráculo 🟡.
- **Desenvolvimento local:** "Conectar com conta de teste" fica disponível **só fora de produção** e com `MP_TEST_ACCESS_TOKEN`, porque o MP exige uma `redirect_uri` exata e pública 🟡. Ele grava a conexão com esse token, marcada `live_mode=false`. A reconciliação dispensa o webhook.

### Permissões e audit

- **Permissão nova:** `payments.connect`, só para o Dono 🟡.
- **Permissões existentes:**
  - estornar o Pix sem quarto usa `refunds.approve`;
  - gerar o link de pagamento usa `reservations.write`.
- **Audit:**
  - `payments.connected`, `payments.disconnected`, `payments.token_refresh_failed`;
  - `payment.approved`, `payment.rejected`, `payment.orphaned`;
  - `refund.sent`, `refund.failed`.

## Decisões depois do builder check 🟡

O revisor levantou oito pontos. Eu decidi todos pela delegação; eles prevalecem sobre o texto acima quando houver conflito.

1. **Aprovação do MP fora de PENDING e de EXPIRED.**
   - "Confirmar recebimento do sinal" manual continua permitido (o hóspede pode ter pago de outro jeito). Ele **cancela no MP** os Pix PIX_MP ainda abertos da reserva (`PUT /v1/payments/{id}` com `status=cancelled`, sem bloquear se falhar) e os marca EXPIRED localmente.
   - O cancelamento da reserva faz o mesmo.
   - Se mesmo assim chegar uma aprovação para uma reserva CONFIRMED, CANCELLED, CHECKED_IN, CHECKED_OUT ou NO_SHOW, o pagamento é gravado APPROVED com `orphan = true`, gera alerta e oferece o botão "Estornar Pix". **Nunca há estorno automático.**
2. **Vencimento do Pix.**
   - O vencimento é `max(holdExpiresAt, agora + 30 min)`. O mínimo real do MP deve ser confirmado na documentação pelo construtor. Um Pix pago depois do prazo segue a regra do pagamento tardio.
   - A reconciliação consulta todo PIX_MP PENDING até 24 h **depois do seu `expires_at`**, e não 24 h depois da criação.
3. **CPF.**
   - Nova coluna `guest.cpf_enc`, cifrada com a mesma chave. Ela é sobrescrita pela reserva mais recente. Só aparece mascarada (`***.456.789-**`).
   - Site: o CPF é pedido no formulário, e o Pix é gerado na hora.
   - **Link do balcão:** o botão da ficha cria o token e o link, mas **não gera o Pix**. A tela do token pede ao hóspede o CPF (e o e-mail, se faltar) e só então gera o QR. Assim a recepção não digita o CPF de ninguém.
4. **Desconectar e reconectar.**
   - Desconectar é permitido. Antes, o sistema cancela no MP os Pix ainda abertos, sem bloquear se falhar.
   - Um estorno de um PIX_MP antigo sem conexão, ou conectado a outro `mp_user_id`, falha com o alerta "Reconecte a conta do MP que recebeu este Pix ou registre a devolução manual".
   - A conexão guarda o `mp_user_id`, e cada pagamento guarda o `mp_user_id` que o recebeu (coluna nova `payment.provider_account_id`).
5. **Estorno que falha ou demora.**
   - Status do MP `in_process` ou pendente: o REFUND fica PENDING, e a varredura consulta de novo.
   - REJECTED: o REFUND vira REJECTED, com alerta. "Tentar de novo" cria uma **nova** linha REFUND, com nova chave de idempotência. "Registrar devolução manual" cria um REFUND APPROVED com um método de balcão.
   - O teto do estorno conta REFUND PENDING e APPROVED, e não conta REJECTED.
6. **Sem pg-boss no app web** (a fronteira de segurança não muda).
   - O webhook valida a assinatura, grava o `webhook_event` com o papel do app (RLS pelo tenant da URL) e **processa na hora**, com um limite de tempo de 5 s. O que falhar fica marcado como não processado.
   - O estorno é executado logo depois do commit, no mesmo pedido.
   - O worker tem um job de **varredura a cada minuto**, `payments.sweep`. Ele reprocessa os `webhook_event` não processados, os REFUND PENDING e os PIX_MP PENDING. Funciona como um outbox lido pelo worker.
   - **Bônus de UX:** a rota de status que a tela do token já consulta a cada 15 s também dispara a sincronização do Pix daquela reserva, com no máximo uma consulta ao MP a cada 10 s por pagamento. Assim a confirmação aparece em segundos, inclusive no ambiente local sem túnel.
7. **Token inválido com QR já emitido.** A tela continua mostrando o QR, que ainda pode ser pago no MP, e não troca para a chave manual (para evitar pagamento em dobro). A conferência volta quando o Dono reconectar. Só as reservas **novas** caem para o Pix manual.
8. **Ordem do estorno.** O método segue a escolha do diálogo, como na 3A.
   - A opção "Pix (Mercado Pago)" só aparece quando o saldo estornável dos pagamentos PIX_MP cobre o valor. Nesse caso o valor é distribuído entre eles, do mais recente para o mais antigo.
   - Fora isso, só aparecem métodos manuais.
   - O padrão é PIX_MP quando ele estiver disponível e for o maior pagamento.

## O que o dono do produto precisa fazer (físico)

1. No MP Developers, em **Redirect URL** da aplicação, cadastrar a URL de produção (`https://<domínio>/api/mp/callback`) quando houver domínio, na Fase 6. Até lá, o desenvolvimento usa a conta de teste.
2. Para testar o **webhook real** localmente, é opcional: um túnel (`cloudflared` ou `ngrok`) e a URL dele no painel de webhooks. Sem isso, a reconciliação confirma em até 1 minuto.
3. Para o teste de ponta a ponta no sandbox, uma **conta de teste compradora** do MP, para pagar o Pix de teste.

## O que fica para o construtor

- os textos exatos das telas (pt-BR, no tom do design);
- o layout do QR na tela do token, dentro do design system;
- a ordem das tarefas;
- confirmar contra a documentação atual do MP:
  - o mínimo e o máximo de `date_of_expiration` do Pix;
  - o formato do `payer.identification`;
  - os campos de `users/me`;
  - a resposta de `/refunds`.
