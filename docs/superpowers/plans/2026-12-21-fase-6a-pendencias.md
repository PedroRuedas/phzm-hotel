# Fase 6A: decisões tomadas na execução e pendências menores

A Fase 6A entrou na `main` em `bec8887` (2026-12-21). Este arquivo registra as decisões da execução e as pendências concluídas na rodada de limpeza.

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

## Pendências resolvidas na branch `fix/fase-6a-pendencias`

- Segurança: rotas HTTP de organização do Better Auth bloqueadas (`0cd1f20`).
- Cobrança e assinatura: configuração do ambiente, datas, idempotência, preço de fundador,
  alertas e mensagens corrigidos (`cd9c464`).
- Portões: escritas de iCal e OAuth protegidas, acertos limitados a estadias hospedadas no
  suspenso e autorização otimizada (`ee81f7f`).
- Interface e primeiros passos: componentes, navegação, etapa de pagamento, FAQ e privacidade
  revisados (`1be142c`).
- Deploy: smoke test de imagem no CI, permissões de arquivos e proteção dos logs (`c6fdc66`).

### Testes concluídos

- SUSPENDED: estorno de consumo e devolução de crédito permitidos em CHECKED_IN e recusados
  fora desse estado, Pix da assinatura pelo Dono e 403 da Assinatura para Limpeza.
- RESTRICTED: movimentação e remarcação de estadia existente e confirmação de Pix de reserva
  direta criada antes da restrição.
- Faixas de atraso: "Pagar agora" visível apenas para o Dono nos três estados de atraso.
- Vitrine restrita: aviso de indisponibilidade e ausência do fluxo de reserva.
- Primeiros passos: Gerente vê o cartão e "Esconder" persiste para o hotel.
- Seed do piloto: preparação e limpeza independentes da ordem dos testes.
- Onboarding: limpeza de `ical_feed` garantida em `finally`.

## Notas operacionais

- O caminho `create_failed` deixa uma linha `CANCELLED` sem `providerPaymentId`. O runbook
  do README orienta a busca no Mercado Pago por `external_reference`.
- `railway run` não alcança o host interno do banco a partir de uma máquina local. O README
  descreve a alternativa pela URL pública.
