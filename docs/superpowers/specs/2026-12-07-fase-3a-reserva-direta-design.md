# Fase 3A: reserva direta, Pix manual e ciclo da reserva (design)

**Data:** 2026-12-07 · **Status:** aprovado por delegação. Em 2026-12-02 o usuário pediu para prosseguir sem perguntar. As decisões marcadas 🟡 são minhas, e o usuário pode corrigir.
**Base:** spec principal `2026-12-01-phzm-hotel-design.md`, seções 6, 9.1, 9.2, 9.4, 12 e 16 (Fase 3), e a marca por hotel `2026-12-04-marca-por-hotel-design.md`.

## Por que dividir a Fase 3

A Fase 3 do spec junta duas coisas. A primeira é o **motor de reserva direta** (página pública, carrinho, sinal, prazo, cancelamento e no-show), que não depende de ninguém de fora. A segunda é o **Pix do Mercado Pago**, que precisa de uma aplicação no MP Developers com OAuth e credenciais de teste, e essa conta só o dono do produto pode criar (spec, seção 17, item 1).

Por isso, 🟡:
- **3A (este documento)** entrega o motor direto completo com **Pix manual** (D3). O seu amigo já consegue receber reservas pelo site e confirmar o Pix na mão.
- **3B** pluga o Mercado Pago no mesmo fluxo: OAuth do hotel, Pix automático, webhook, pagamento tardio, estorno pela API e link de pagamento no balcão. Começa quando as credenciais de teste existirem.

## Objetivos (3A)

1. **Configurações do hotel**, que hoje aparecem como "em breve":
   - política de sinal (percentual, valor fixo ou integral; padrão **30%**);
   - prazo de segurar o quarto no site (**30 min**) e no balcão (**24 h**);
   - horário de corte do no-show (padrão **18:00**);
   - chave Pix manual e nome do favorecido;
   - WhatsApp de contato, endereço curto e descrição;
   - liga/desliga da reserva pelo site.

   Só o Dono e o Gerente editam (`settings.manage`). Toda alteração fica no audit.
2. **Página pública** `/reservar/<slug>`, com a marca do hotel (D16, endereço ajustado abaixo):
   - o hóspede escolhe datas e quantas pessoas;
   - vê os tipos de quarto disponíveis com o preço total dos planos públicos (`publicVisible`), as fotos e a política de cancelamento;
   - monta um **carrinho de vários quartos**;
   - informa nome, WhatsApp e e-mail, e aceita a política e a privacidade (consentimento versionado);
   - recebe uma **reserva PENDING que segura os quartos** pelo prazo do site, com tudo ou nada.
3. **Tela de pagamento do hóspede** `/reservar/<slug>/r/<token>`:
   - mostra o código da reserva, o resumo, o valor do sinal, a chave Pix do hotel com botão de copiar e uma contagem regressiva;
   - deixa claro que a recepção confirma o recebimento;
   - se a reserva for confirmada ou expirar, a página mostra isso na próxima atualização (polling leve).
4. **Pix manual na recepção:**
   - "Confirmar recebimento do sinal" na ficha: grava o pagamento `PIX_MANUAL` APPROVED com quem confirmou, e a reserva passa de PENDING para CONFIRMED;
   - a lista de reservas ganha o filtro **"Aguardando sinal"**.
5. **Balcão com prazo** (9.2): a reserva de balcão pode nascer **PENDING, aguardando sinal**, com prazo de `deskHoldHours`, em vez de CONFIRMED.
6. **Expiração:** o job `reservations.expire` roda **a cada minuto** no worker. Toda reserva PENDING com prazo vencido vira EXPIRED, libera as ocupações e ganha audit, sem relógio do sistema escondido (usa o `Clock`).
   - **Confirmação tardia:** se a recepção confirmar o sinal de uma reserva já EXPIRED, o sistema tenta reocupar os mesmos quartos.
     - Se der certo, a reserva vira CONFIRMED.
     - Se não der, a confirmação é recusada com a explicação "quarto ocupado; devolva o Pix ou faça uma nova reserva". Nunca sobrescreve outra reserva.
7. **Cancelamento com reembolso calculado** (9.4):
   - O reembolso sai do `policySnapshot` e da data do cancelamento no fuso do hotel.
     - Até `freeUntilDays` antes do check-in: 100% do pago.
     - Depois disso: `refundPctAfter`.
   - Quando o **hotel** cancela, devolve 100%.
   - A **Recepção** só pode **solicitar** (`RefundRequest`); o Gerente ou o Dono aprovam ou cancelam direto.
   - Na 3A o estorno é **registrado** (pagamento `REFUND` APPROVED, com o método usado). A devolução do dinheiro é manual. A 3B chama a API do MP quando o pagamento foi `PIX_MP`.
8. **Check-in, check-out e no-show mínimos:**
   - Botões na ficha: **Fazer check-in** (CONFIRMED → CHECKED_IN, a partir do dia da chegada) e **Fazer check-out** (CHECKED_IN → CHECKED_OUT).
     - O check-out antecipado encurta a ocupação e libera as noites futuras.
     - A Fase 5 enriquece isso com a FNRH e o pré-check-in.
   - **Marcar no-show:** só depois do horário de corte do dia da chegada e sem check-in. O sinal fica retido e as noites são liberadas. A sugestão automática por job fica na Fase 4 (spec, seção 16).
9. **Botão "Reservar" para colar** no site, no Instagram ou no Google: a página de configurações mostra o link e um trecho HTML de botão. O widget em iframe fica para a 3B ou depois.

## Não-objetivos (3A)

- Mercado Pago de qualquer forma: OAuth, Pix automático, webhook, estorno por API e link de pagamento. Tudo isso é a 3B.
- CPF do hóspede: só o Pix do MP exige. Pela LGPD não coletamos antes de precisar; a 3B pede o CPF.
- Sugestão automática de no-show e alertas: Fase 4.
- E-mail ou WhatsApp de confirmação: a Fase 5 cuida do WhatsApp. Na 3A, o e-mail ao hóspede é 🟡 **não**; a tela do token serve de comprovante.
- Domínio próprio do hotel.

## Anti-objetivos

- Overbooking: toda ocupação continua passando pelo `occupy` com a constraint EXCLUDE. A página pública nunca confia no cliente para preço ou disponibilidade, e recalcula tudo no servidor.
- Vazar dados entre hotéis ou expor dados de outros hóspedes pela página pública. Isso inclui o token: um token adivinhável seria uma falha.
- Spam de reservas falsas segurando quartos. Para isso há limite por IP e por hotel, teto de quartos por reserva e prazo curto.

## Abordagens consideradas

**1. Endereço da página pública.**
- O D16 prevê `/<slug>`, mas o **painel já usa `/<slug>`** (Fases 1 e 2, com 74 links em 25 arquivos).
- Alternativas:
  - (a) mover o painel para `/painel/<slug>`: grande, mexe em tudo o que já foi testado;
  - (b) `/<slug>` decidir pela sessão: confuso, porque o dono não conseguiria ver a própria página pública, e ainda atrapalha o cache;
  - (c) **página pública em `/reservar/<slug>`** (escolhida 🟡).
- O link continua curto e claro em português ("phzm.com.br/reservar/hotel-lider"), e o domínio próprio do hotel, no futuro, aponta direto para essa página. `reservar` entra nos slugs reservados.

**2. Como o hóspede volta à reserva.**
- (a) Código + e-mail: dá para adivinhar e é chato.
- (b) **Token aleatório de 32 bytes na URL** (escolhida): sem login, como um link de pedido. A tela mostra só dados da própria reserva, mascarados onde der (e-mail parcial).

**3. Quem roda a expiração.**
- (a) Verificar o prazo a cada leitura: deixa quartos presos se ninguém abrir.
- (b) **Job a cada minuto no worker** (escolhida): é o spec. O worker usa o papel owner e itera pelos hotéis com `withTenant`, porque o RLS continua valendo dentro de cada um.

## Design

- **Dados:**
  - `tenant_settings` em uma tabela 1:1 com o tenant, com RLS:
    - `depositType` PCT/FIXED/FULL, `depositValue`, `siteHoldMinutes`, `deskHoldHours`, `noShowCutoffTime`;
    - `pixKey?`, `pixKeyType?`, `pixHolderName?`;
    - `whatsappContact?`, `addressLine?`, `publicDescription?`;
    - `publicBookingEnabled` (padrão false).
  - `reservation`: `depositAmount int`, `publicToken` unique (só reservas do site), `consentVersion?`, `consentAt?`. O `holdExpiresAt` já existe.
  - `guest`: `consentAt` e `consentVersion`.
  - `refund_request`: com RLS.
  - Tudo com FK composta por tenant (o padrão das Fases 1 e 2).
- **Sinal:** a função pura `depositFor(total, policy)` arredonda para cima, em centavos inteiros, e nunca passa do total.
- **Reembolso:** a função pura `refundFor({ policySnapshot, paid, checkIn, cancelledAt, timezone, byHotel })` devolve `{ amount, pct, reason }`. É testada com tabela: no limite do dia, fuso, não reembolsável, cancelamento feito pelo hotel e nada pago.
- **Busca pública:**
  - Faz a disponibilidade por tipo, contando quartos ativos livres, e aplica a estadia mínima, a ocupação máxima e o preço pelo `quoteStay`, só com os planos `publicVisible`.
  - Tipos com `guestPicksUnit` listam as unidades livres para o hóspede escolher.
  - A atribuição da unidade é automática: o primeiro quarto livre por ordem.
- **Criar reserva do site:**
  - Usa a mesma transação tudo ou nada da reserva de balcão (reaproveita `desk.ts` e extrai o núcleo comum), com canal DIRECT, PENDING e `holdExpiresAt` = agora + `siteHoldMinutes`.
  - O servidor recalcula tudo e grava o token e o consentimento.
  - Limite: 5 criações por IP por hora e 30 por hotel por hora, além de 60 buscas por IP por minuto. No máximo 5 quartos por reserva.
- **Página pública:** recebe a marca pelo mesmo registro (`getPublicBrand` estendido com as configurações públicas) e mostra "Reservas por Phzm Hotel" discreto no rodapé. Usa tela cheia no celular, porque é ali que o hóspede vai estar.
- **Permissões:**
  - Confirmar sinal, check-in, check-out e solicitar reembolso usam `reservations.write`.
  - Aprovar o reembolso e o cancelamento com reembolso direto exigem um papel novo de permissão, `refunds.approve` (Dono e Gerente).
  - O no-show usa `reservations.write`.
- **Auditoria:**
  - `reservation.deposit_confirmed`, `reservation.expired`, `reservation.checked_in`, `reservation.checked_out`, `reservation.no_show`;
  - `refund.requested`, `refund.approved`, `refund.rejected`;
  - `settings.updated`.

## O que fica para o construtor

Os textos exatos das telas (em pt-BR, no tom acolhedor do design), o layout da página pública dentro do design system e a ordem das tarefas.

## O que o dono do produto precisa fazer para a 3B

Criar uma aplicação no **Mercado Pago Developers** com OAuth habilitado e passar o `Client ID`, o `Client Secret` e o segredo do webhook (modo de teste), além de uma conta de teste de comprador.
