# Pacote para revisão jurídica — Phzm Hotel, dezembro de 2026

Este documento reúne o que o advogado precisa para revisar os textos jurídicos do Phzm Hotel e
responder às perguntas abertas. Ele segue a spec da Fase 6B
(`docs/superpowers/specs/2026-12-22-fase-6b-cobranca-recorrente-producao-design.md`, §5.9).

O Phzm Hotel é um sistema online (SaaS) de gestão para pousadas e pequenos hotéis: mapa de
reservas, tarifas, vitrine de reserva direta, ficha de hóspede (FNRH), conta da estadia e cobrança
por Pix. Cada hotel paga uma assinatura mensal ou anual à Phzm.

## 1. Quem é quem

| Dados | Controlador | Operador |
| --- | --- | --- |
| Hóspedes do hotel (reserva, ficha FNRH, documentos, consumo, pagamentos) | o hotel | Phzm Hotel |
| Equipe do hotel (nome, e-mail, papel, ações registradas) | em aberto (pergunta 1) | em aberto (pergunta 1) |
| Conta do hotel na plataforma (Dono, dados de cobrança da assinatura, aceites dos termos) | Phzm Hotel | — |

- **Equipe do hotel: duas leituras.** A spec da Fase 6B trata a Phzm como controladora dos dados
  dos hotéis e da equipe. A privacidade `2026-12-22` (seção 1) trata o hotel como controlador dos
  dados da equipe e a Phzm como operadora. O texto publicado não foi alterado; a pergunta 1 pede
  a decisão, e a versão que sair da revisão corrige o texto.
- O contrato (Termos de uso) é entre a Phzm e o hotel. Quem cadastra o hotel vira o **Dono** e
  declara ter poder para contratar em nome dele.
- Os hóspedes não aceitam os Termos de uso. Eles dão dois consentimentos próprios, ao hotel (anexo
  B): na reserva direta e no pré-check-in.
- Operadores da Phzm (subprocessadores): Oracle Cloud, Cloudflare, Resend, Sentry e Mercado Pago; a
  partir da ativação pelo hotel, Meta (WhatsApp) e a API da FNRH (gov.br). Detalhe no item 4.

## 2. Textos para revisar

Os textos estão no ar e cada versão fica publicada para sempre:

| Texto | Vigente | Versão anterior | Versão nova (aviso de 15 dias) |
| --- | --- | --- | --- |
| Termos de uso | https://phzm.com.br/termos | https://phzm.com.br/termos/2026-12-18 | https://phzm.com.br/termos/2026-12-22 |
| Política de privacidade | https://phzm.com.br/privacidade | https://phzm.com.br/privacidade/2026-12-18 | https://phzm.com.br/privacidade/2026-12-22 |

- Termos e privacidade têm **uma versão só**: um aceite cobre os dois.
- A versão `2026-12-22` corrige a privacidade (operadores reais, transferência internacional,
  contato do encarregado) e mantém os termos iguais. As datas de publicação e de vigência ficam
  em `src/modules/billing/terms.ts` (vigência 15 dias depois da publicação).
- No código, os textos ficam em `src/content/legal/termos/{versao}.tsx` e
  `src/content/legal/privacidade/{versao}.tsx`.
- Os textos dos consentimentos de hóspede estão no **anexo B**, copiados do código sem mudança.

## 3. O que mudou desde a Fase 6A

A Fase 6A (dezembro de 2026) colocou no ar a assinatura por Pix e os primeiros termos
(`2026-12-18`). A Fase 6B acrescenta:

- **Cartão recorrente.** O hotel pode pagar a assinatura no cartão, com renovação automática pelo
  Mercado Pago (assinatura `preapproval`). A Phzm não vê nem guarda nenhum dado do cartão (número,
  final, bandeira, validade): o cartão é digitado na página do Mercado Pago. O Pix continua. O
  cartão fica desligado até a revisão jurídica e o teste em produção. **Os Termos de uso ainda
  falam só em Pix** (seções 3 e 4): o texto do cartão depende da resposta à pergunta 7.
- **E-mails de cobrança ao Dono.** Vencimento próximo (7, 3 e 1 dia antes), atraso, restrição,
  suspensão, pagamento confirmado, falha e cancelamento do cartão, e aviso de termos novos. Vão só
  para o e-mail de login dos Donos do hotel, pela Resend.
- **Esqueci minha senha.** Link por e-mail, de uso único, com limite de pedidos.
- **Operadores reais na privacidade.** A hospedagem saiu da Railway e foi para a Oracle Cloud;
  entraram Cloudflare, Resend e Sentry; Meta e FNRH entram quando o hotel ativar.
- **Histórico de aceites.** Cada aceite grava hotel, usuário, versão, data e origem (cadastro ou
  reaceite). Não grava IP nem navegador (pergunta 5).
- **Reaceite.** Uma versão nova é anunciada com 15 dias de antecedência: o Dono recebe um e-mail e
  vê uma faixa no painel, e pode aceitar antes. Na data de vigência, se o Dono ainda não aceitou,
  ele é levado a uma tela com o resumo da mudança e o botão "Li e aceito" ao abrir o painel; só
  consegue sair dela para a página de Assinatura ou para "Sair". A equipe (Gerente, Recepção,
  Governança) continua trabalhando normalmente e vê só um aviso. Quem se cadastra durante o aviso
  aceita as duas versões de uma vez.
- **Backup fora do servidor.** Cópia diária cifrada do banco no armazenamento da Cloudflare (R2):
  30 cópias diárias e 12 mensais.

## 4. Perguntas

1. **LGPD, controlador e operador (DPA).** O hotel é controlador e a Phzm é operadora dos dados de
   hóspede. Para os dados da equipe do hotel há duas leituras (item 1): a spec da Fase 6B trata a
   Phzm como controladora dos dados dos hotéis e da equipe; a privacidade `2026-12-22` trata o
   hotel como controlador e a Phzm como operadora. Qual das duas vale? E precisamos de um acordo
   de tratamento de dados (DPA) separado, assinado pelo hotel, ou basta um anexo aos Termos de uso
   aceito no cadastro?
2. **FNRH.** Numa fase seguinte, o sistema vai enviar a ficha do hóspede à API da FNRH (gov.br) em
   nome do hotel, com o Cadastur dele. Os termos precisam de uma cláusula de mandato ou de
   autorização para esse envio?
3. **Retenção.** Quais prazos devemos adotar e escrever na privacidade para:
   - a ficha FNRH;
   - os registros fiscais e de pagamento (5 anos?);
   - o registro de auditoria (ações da equipe, sem dado de hóspede);
   - o hóspede anonimizado (hoje a estadia fica só como registro financeiro, sem identificar a
     pessoa);
   - os backups: hoje 30 cópias diárias e 12 mensais, cifradas. Um dado apagado no sistema continua
     nos backups até a cópia vencer (até 12 meses). Isso precisa constar no texto?
4. **Subprocessadores e transferência internacional.** Oracle Cloud, Cloudflare, Resend, Sentry,
   Mercado Pago e, quando ativados, Meta (WhatsApp) e a FNRH. Sentry, Resend e Cloudflare tratam
   dados fora do Brasil. O texto da seção 7 da privacidade `2026-12-22` basta, ou precisamos de
   cláusulas-padrão da ANPD, de uma lista de subprocessadores com país e de aviso prévio ao hotel
   quando a lista mudar? Observação: a privacidade `2026-12-22` diz que a Cloudflare armazena
   arquivos "quando o envio de documentos estiver ativo", mas os backups do banco já vão para o
   armazenamento da Cloudflare (R2). Sugerimos corrigir isso na versão que sair da revisão.
5. **Aceite.** O aceite por clique do Dono, com histórico (usuário, versão, data e origem), basta
   como prova? Precisa guardar IP e navegador?
6. **Reaceite.** O aviso de 15 dias por e-mail e faixa, e o bloqueio do painel do Dono (não da
   equipe) até ele aceitar, são aceitáveis? O prazo de 15 dias é suficiente? E se o Dono não
   aceitar: basta deixá-lo sem acesso ao painel, ou precisa haver um caminho de cancelamento com
   exportação dos dados?
7. **Cobrança e CDC.** Renovação automática no cartão, cancelamento a qualquer momento sem
   reembolso proporcional do período pago, restrição após 8 dias e suspensão após 60 dias de
   atraso. Que texto os termos precisam para a renovação automática no cartão? O Código de Defesa
   do Consumidor se aplica quando o contratante é uma pousada de pessoa física (ou MEI)? Se sim, o
   que muda (arrependimento em 7 dias, reembolso, aviso antes de cada cobrança)?
8. **Foro.** Mantemos o domicílio do hotel contratante (texto atual, seção 9 dos termos) ou usamos
   a sede da Phzm?
9. **Overbooking vindo de OTA (iCal).** O hotel pode sincronizar a agenda com Booking, Airbnb e
   outros por iCal. Essa sincronização tem atraso (o sistema importa a cada 15 minutos) e o sistema
   só avisa o conflito, não o impede. Como limitar a responsabilidade da Phzm por overbooking
   causado por esse atraso ou por falha da OTA?

## 5. O que devolver e como a resposta vira versão nova

**Pedimos de volta:**

- os textos revisados dos Termos de uso e da Política de privacidade (e do DPA, se for o caso),
  com as mudanças marcadas;
- a resposta a cada uma das 9 perguntas, com a recomendação prática;
- os prazos de retenção da pergunta 3, em números;
- se for preciso, os textos novos dos consentimentos de hóspede (anexo B).

**Como entra no sistema.** Os textos revisados viram uma versão nova:

1. Textos novos em `src/content/legal/termos/{versao}.tsx` e
   `src/content/legal/privacidade/{versao}.tsx`, registrados em `src/content/legal/registry.ts`.
2. Uma entrada nova em `TERMS_VERSIONS` (`src/modules/billing/terms.ts`) com `publishedAt` no dia
   do deploy, `effectiveAt` pelo menos 15 dias depois e um resumo de 3 a 5 linhas do que mudou (é
   o texto do e-mail e da tela de reaceite).
3. Depois do deploy, o sistema avisa os Donos sozinho (e-mail e faixa) e pede o reaceite na data
   de vigência. As versões anteriores continuam públicas em `/termos/{versao}` e
   `/privacidade/{versao}`.

Se os consentimentos de hóspede mudarem, `CONSENT_VERSION` ou `PRECHECKIN_CONSENT_VERSION` mudam
junto, e o novo texto vale para as próximas reservas e fichas.

## Anexo A — Onde está cada coisa no código

| Assunto | Arquivo |
| --- | --- |
| Versões e datas dos termos | `src/modules/billing/terms.ts` |
| Textos por versão | `src/content/legal/` |
| Histórico de aceites (tabela `terms_acceptance`) | `prisma/schema.prisma` |
| Consentimento da reserva direta | `src/modules/booking/consent.ts`, `src/app/(public-booking)/reservar/[tenantSlug]/booking-flow.tsx` |
| Consentimento do pré-check-in | `src/modules/guests/precheckin.ts`, `src/app/pre-checkin/[token]/precheckin-form.tsx` |
| Backup e retenção | `deploy/oracle/backup.sh`, `docs/operacao/runbook.md` |

## Anexo B — Consentimentos de hóspede (copiados do código, sem mudança)

Os dois não mudam nesta fase.

### B.1 Reserva direta — `CONSENT_VERSION = '2026-12-07'`

Mostrado antes do botão "Reservar e pagar o sinal", em
`src/app/(public-booking)/reservar/[tenantSlug]/booking-flow.tsx`. O trecho entre colchetes aparece
só quando o hotel cobra o sinal pelo Mercado Pago (que pede o CPF).

> **Privacidade**
>
> Seu nome, WhatsApp e e-mail[, e o CPF (guardado protegido),] ficam com o hotel e são usados só
> para esta reserva e para falar com você sobre ela. Você pode pedir ao hotel para corrigir ou
> apagar seus dados.

Caixa de marcação, obrigatória:

> Li e aceito a política de cancelamento e a de privacidade.

A reserva grava a versão do consentimento e a data do aceite.

### B.2 Pré-check-in (ficha FNRH pelo link) — `PRECHECKIN_CONSENT_VERSION = '2026-12-16'`

Mostrado no fim da ficha, em `src/app/pre-checkin/[token]/precheckin-form.tsx`. `{hotelName}` é o
nome do hotel e `{consentVersion}` é a versão acima.

Caixa de marcação, obrigatória:

> Autorizo {hotelName} a usar estes dados para a minha hospedagem.

Texto de apoio, logo abaixo:

> Eles servem para o registro obrigatório de hóspedes (FNRH) e ficam guardados com segurança, com
> os documentos cifrados. Termo versão {consentVersion}.

O envio da ficha grava a versão do consentimento e a data.
