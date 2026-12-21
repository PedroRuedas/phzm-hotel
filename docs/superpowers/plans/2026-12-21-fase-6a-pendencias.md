# Fase 6A: decisões tomadas na execução e pendências menores

A Fase 6A entrou na `main` em `bec8887` (2026-12-21). Este arquivo guarda o que a execução decidiu
fora do plano e o que as revisões deixaram para depois. Nada aqui bloqueia o lançamento. Os itens
servem de ponto de partida para quem pegar a 6B ou uma rodada de limpeza.

## Decisões que mudaram o plano

1. **Seed do Líder `ACTIVE` foi para a Tarefa 4.** Ele precisava existir junto com o job diário,
   senão o piloto ficaria `SUSPENDED` já na primeira execução.
2. **O job diário só expira uma cobrança `PENDING` 24 h depois do vencimento.** O plano mandava
   expirar no vencimento. Nessas 24 h, quem confere o pagamento no Mercado Pago é a varredura.
   Assim, um Pix pago cujo webhook se perdeu não derruba o hotel para restrito.
3. **O administrador da plataforma é identificado pelo id do usuário.** A variável é
   `PLATFORM_ADMIN_USER_IDS`, e o id sai de `pnpm admin:id <email>`. Ela substituiu
   `PLATFORM_ADMIN_EMAILS`, porque o app não verifica e-mails e o cadastro é público
   (spec §10, D14).
4. **A landing não promete o que ainda não existe:** WhatsApp aparece como "em breve", o iCal é
   descrito como sincronização a cada 15 minutos com aviso de conflito, e a FAQ traz as 6 perguntas
   da spec §5.7.
5. **O build do Docker não é feito no PC de desenvolvimento.** Quem o verifica é o job `docker` do
   CI, que roda em PR para a `main`. O `migrate deploy` dentro da imagem só se prova no primeiro
   deploy.
6. **As migrações rodam no pre-deploy do worker** (`railway.worker.json`). O serviço web nunca
   recebe `DATABASE_URL_OWNER` (D9). Faça o deploy do worker primeiro e mantenha as migrações
   aditivas.
7. **A cobrança recusa um plano com limite de quartos menor que os quartos ativos, inclusive
   durante o teste.** O limite HOTEL+2 do teste vale só para cadastrar quartos.

## Pendência de segurança (anterior à 6A)

- Os endpoints de organização do Better Auth em `/api/auth/[...all]` (convite, remoção e papel)
  não passam por `requireMembership` e, portanto, também não passam pelo portão de `SUSPENDED`. O
  impacto é baixo, porque a D4 já permite `members.manage` com o hotel suspenso. Ainda assim,
  convém fechar.

## Pendências menores

**Cobrança e assinatura**
- `env.ts`:
  - declarar `MP_PLATFORM_ACCESS_TOKEN` e `MP_PLATFORM_WEBHOOK_SECRET` como opcionais;
  - exigir `PAYMENTS_ENCRYPTION_KEY` quando o token da plataforma existir;
  - avisar quando o token vier sem o segredo do webhook.
- `addCalendarMonths` calcula em UTC e as renovações escorregam no fim do mês.
- Quando falta o usuário dono, o erro lançado é `BillingDocumentMissingError`, que confunde.
- Um teste ("Pix antigo pago antes do novo") não exercita a guarda `newer`.
- A confirmação manual do admin não é idempotente: um clique duplo credita dois períodos.
- Ligar o preço de fundador não reprecifica um `PENDING` ainda válido.
- O admin mostra as datas no fuso de São Paulo, não no fuso do hotel.
- O cron `billing.tick` roda em UTC: hotéis em UTC−4 ou UTC−5 mudam de status um dia depois.
- Os alertas `late_payment` e de divergência de valor não aparecem em nenhuma tela do admin.
- `extendTrial` responde sucesso para um hotel que já pagou.
- A mensagem de `RoomLimitError` na cobrança diz "para cadastrar mais".

**Portões (restrito e suspenso)**
- `getRoomCalendars` grava os links de exportação do iCal, mas está liberada como leitura com o
  hotel suspenso.
- O callback do OAuth do MP grava a conexão sem passar pelo portão.
- No suspenso, as escritas liberadas não se limitam a reservas `CHECKED_IN`.
- Há uma transação a mais por escrita protegida, em `requireMembership`.

**Testes que faltam**
- No suspenso: `voidFolioItem`, `refundCredit`, o Dono gerando Pix e o 403 da página Assinatura
  para a Limpeza.
- No restrito: `moveStay` e o Pix tardio.
- "Pagar agora" escondido para Gerente e Recepção.
- Renderização da vitrine com `bookable: false`.
- Primeiros passos: o Gerente vê o cartão e o "Esconder" persiste.
- O teste do seed-pilot depende da ordem de execução.
- O `delete from ical_feed` do onboarding.test fica fora do `finally`.

**Interface e código**
- `PixQr` importa `CopyButton` de dentro da rota da vitrine; o lugar certo é
  `components/payments`.
- `aria-disabled` redundante, código morto em `subscription-view.ts` e um alias sem uso em
  `tenant-context.ts`.
- O cartão de Primeiros passos nunca mostra `result.message`, e o aviso "Link copiado." não some.
- O item "Calendários" leva a `/quartos`.
- A etapa de pagamento conta a chave Pix sem conferir o tipo.
- A FAQ de quartos não cita a folga de +2.
- A página de privacidade não cita o Resend como operador.

**Deploy**
- O caminho `create_failed` deixa uma linha `CANCELLED` sem `providerPaymentId`. O runbook
  (README) manda buscar no MP por `external_reference`.
- `railway run` não alcança o host interno do banco a partir de uma máquina local. O README traz a
  alternativa pela URL pública.
- Falta um smoke test com `docker run` no CI.
- `/app` pertence ao root.
- Os logs do `migrate deploy` mostram o host e a porta do banco.
