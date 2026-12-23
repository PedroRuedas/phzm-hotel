# Phzm Hotel

## O que é

PMS (sistema de gestão hoteleira) multi-tenant para hotéis e pousadas: reservas, tarifas, mapa de
quartos, motor de reservas direto com Pix, check-in/out e governança. Cada hotel é um tenant isolado
no mesmo banco. Stack: Next.js 16, TypeScript, Postgres 17, Prisma 7, Better Auth e pg-boss.

A especificação completa está em `docs/superpowers/specs/2026-12-01-phzm-hotel-design.md`.

## Requisitos

- Node 24
- pnpm 12 (versão fixada no campo `packageManager`; use `corepack enable`)
- `psql` (cliente do Postgres) para criar o banco `phzm` no passo 3 do setup; o resto do setup
  (`pnpm db:setup`) não o usa.
- Docker **não é necessário**: o Postgres de desenvolvimento roda embutido (`pnpm db:dev`).
  Se preferir, `docker compose up -d db` sobe um Postgres 17 na mesma porta (54320) e com as
  mesmas credenciais.

## Setup local

1. Instale as dependências (também gera o client do Prisma):

   ```bash
   pnpm install
   ```

2. Terminal 1: suba o Postgres de desenvolvimento (porta 54320) e deixe rodando:

   ```bash
   pnpm db:dev
   ```

3. Terminal 2: crie o banco `phzm` (uma vez) e o arquivo de ambiente:

   ```bash
   psql "postgresql://postgres:postgres@localhost:54320/postgres" -c "CREATE DATABASE phzm"
   cp .env.example .env
   ```

   Edite o `.env`: troque `BETTER_AUTH_SECRET` (mínimo de 32 caracteres) e defina a mesma senha em
   `APP_DB_PASSWORD` e dentro de `DATABASE_URL`.

4. Crie o login da aplicação (`phzm_web`, sem superuser e sem `BYPASSRLS`). Ele lê
   `DATABASE_URL_OWNER` e `APP_DB_PASSWORD` do `.env`:

   ```bash
   pnpm db:setup
   ```

   Alternativa manual, equivalente:
   `psql "$DATABASE_URL_OWNER" -v app_password='SENHA' -f scripts/db-setup.sql`.

5. Aplique as migrations:

   ```bash
   pnpm db:migrate
   ```

6. Rode a aplicação e o worker (cada um em seu terminal):

   ```bash
   pnpm dev
   pnpm worker:dev
   ```

   A aplicação sobe em <http://localhost:3000>. `GET /api/health` mostra o estado do banco e do worker.

## Testes

| Comando                     | O que roda                       | O que precisa                                                                                                                        |
| --------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `pnpm test:unit`            | Testes unitários (Vitest)        | Nada.                                                                                                                                |
| `pnpm test:int`             | Integração (Vitest), RLS e banco | Um Postgres. Sem `TEST_DATABASE_URL`, sobe um embutido na porta 54329. Com ela, usa esse servidor (superuser) e recria `phzm_test`.  |
| `pnpm test`                 | Unitários e integração           | O mesmo de `test:int`.                                                                                                               |
| `pnpm exec playwright test` | E2E (Playwright, Chromium)       | Um Postgres (embutido na porta 54330, ou `TEST_DATABASE_URL`; recria `phzm_e2e`), `pnpm exec playwright install chromium` e o build. |

O E2E faz `pnpm build` e sobe a aplicação na porta 3100 sozinho. Antes de abrir um PR rode também
`pnpm format:check`, `pnpm lint` e `pnpm typecheck`. A CI (`.github/workflows/ci.yml`) roda tudo isso,
mais `pnpm build` e `pnpm worker:build`, num Postgres 17 de serviço.

## Arquitetura

Monólito com dois processos que compartilham o mesmo código e o mesmo Postgres:

- **web**: Next.js (`pnpm start`);
- **worker**: pg-boss (`pnpm worker:build` gera `dist/worker.js`; `pnpm worker:start` o executa).
  Grava um heartbeat por minuto em `worker_heartbeat`, que o `/api/health` consulta.

Regras que sustentam o isolamento e a consistência:

- **Dados de tenant só via `withTenant` (`src/server/db/tenant.ts`).** Ele abre uma transação,
  define `app.tenant_id` e o Postgres filtra cada consulta por RLS forçado (`FORCE ROW LEVEL SECURITY`).
  Importar `@/server/db/client` só é permitido em `src/server/**`, `src/modules/**` e `tests/**`
  (regra ESLint `no-restricted-imports`). Toda tabela nova com `tenant_id` precisa de `ENABLE` +
  `FORCE ROW LEVEL SECURITY`, da policy `tenant_isolation` e de teste de isolamento.
- **Dois papéis no banco.** `DATABASE_URL` usa `phzm_web` (sem superuser, sem `BYPASSRLS`, não é dono
  de tabela): é o que a aplicação usa. `DATABASE_URL_OWNER` usa o dono do schema: migrations e pg-boss.
  **As migrations devem rodar sempre com esse único papel owner.** Rodar migrations com outro papel
  cria objetos com donos diferentes e quebra os `GRANT`s e o RLS forçado.
- **Sessão do Prisma em UTC.** `createPrismaClient` adiciona `options=-c TimeZone=UTC` à URL. O
  `@prisma/adapter-pg` envia `Date` como texto sem fuso e relê `timestamptz` ignorando o offset; só
  acerta o instante com a sessão em UTC ([prisma/prisma#28629](https://github.com/prisma/prisma/issues/28629)).
  Veja `src/server/db/utc-session.ts`.
- **Rotas HTTP do Better Auth bloqueadas de propósito** para convite e membro: essas operações só
  existem como server actions com verificação de permissão e auditoria; expô-las pelo handler HTTP
  genérico criaria um caminho sem essas checagens.
- **Auditoria append-only.** `audit_log` aceita só `INSERT` para o papel da aplicação (sem `UPDATE`
  nem `DELETE`).
- **IP do cliente e rate limiting.** O limite de tentativas de login e cadastro usa o **primeiro** item
  de `x-forwarded-for` (`src/server/auth/attempt-limits.ts`). Esse valor só é confiável se o proxy na
  frente da aplicação **sobrescrever** o cabeçalho; sem isso, o cliente forja o IP e escapa do limite.
  Em produção a aplicação deve ficar atrás de um proxy assim. Segundo respostas da equipe da Railway,
  a borda deles sobrescreve `X-Forwarded-For` e `X-Real-IP` recebidos do cliente (vale para domínios
  próprios e `*.up.railway.app`); porém isso não consta na documentação oficial e não vale para tráfego
  pela rede privada (`*.railway.internal`) nem para TCP proxy. A equipe também recomenda `X-Real-IP`
  como o valor a confiar para o IP do cliente. Fontes (verificadas em 2026-12-01):
  [Which header should I rely on for real client IP?](https://station.railway.com/questions/which-header-should-i-rely-on-for-real-c-d78a6f96),
  [Security-Critical Questions on Edge Proxy Header Handling](https://station.railway.com/questions/security-critical-questions-on-edge-prox-8fddd775)
  e [Public Networking: Specs & Limits](https://docs.railway.com/networking/public-networking/specs-and-limits).
  Reavalie antes da Fase 6 (considere migrar para `X-Real-IP`) e não exponha o serviço `web` por
  outro caminho.

## Fase 2: quartos, tarifas e mapa

O que existe: tipos de quarto e quartos, planos de tarifa e regras de preço (fim de semana,
temporada, feriado, data específica), feriados locais (os nacionais são calculados), o mapa de
ocupação, reserva de balcão, bloqueios de manutenção e pagamentos manuais (dinheiro, cartão no
balcão, Pix manual, transferência).

Rodando localmente, com o setup acima já feito:

```bash
pnpm db:dev      # terminal 1: Postgres de desenvolvimento
pnpm db:migrate  # aplica as migrations
pnpm db:setup    # cria o login phzm_web (uma vez)
pnpm db:seed     # hotel "Pousada Demo": 2 tipos, 6 quartos, regras, 5 reservas e 1 bloqueio
pnpm dev
```

Entre em `APP_URL/entrar` com `demo@phzm.local` e a senha de `SEED_DEMO_PASSWORD` (padrão do
`.env.example`: `demo-phzm-2026`); o hotel fica em `/pousada-demo`. As datas das reservas são
relativas a hoje, então o mapa nunca fica vazio. O seed é idempotente (chave: slug `pousada-demo`):
rodar de novo não cria nada, e ele recusa rodar com `NODE_ENV=production` sem `--force`. Se o
seed foi interrompido no meio, apague o hotel `pousada-demo` parcial (ou recrie o banco de
desenvolvimento) e rode de novo: ele não retoma uma execução pela metade.

Regras de consistência da fase:

- **Toda ocupação de quarto passa por `occupy`/`reshape`/`release`**
  (`src/modules/reservations/occupancy.ts`). A única escrita em `room_occupancy` fora delas é o
  `DELETE` sancionado de `removeBlock` (`src/modules/reservations/blocks.ts`), que apaga a
  ocupação do bloqueio antes do próprio bloqueio. Estadias e bloqueios compartilham a mesma trava
  e a mesma verificação.
- **FKs compostas por tenant.** As tabelas de negócio se referenciam por `(tenant_id, id)`, então
  uma linha nunca aponta para dados de outro hotel, mesmo com um bug na aplicação.
- **`EXCLUDE` em `room_occupancy`.** O Postgres recusa dois períodos ativos sobrepostos no mesmo
  quarto: a última defesa contra overbooking, mesmo sob concorrência.

Problemas comuns: `pnpm db:drift` exige `SHADOW_DATABASE_URL` apontando para um banco vazio e
descartável (ex.: `postgresql://postgres:postgres@localhost:54320/phzm_shadow`; crie-o com
`CREATE DATABASE phzm_shadow`). Sem a variável o comando para com uma mensagem explicando.

O `pg` fica em 8.x (override em `pnpm-workspace.yaml`): o adapter-pg do Prisma 7 faz leituras
aninhadas em paralelo na mesma conexão da transação, o que no pg 8 é só o aviso
`client.query() when already executing` e no pg 9 vira erro.

## Marca por hotel

Um hotel pode ter logo, favicon e cores próprias (white-label). A marca é uma pasta revisada em
`src/brands/<chave>/` com assets em `public/brands/<chave>/`; o hotel aponta para ela pela
coluna `tenant.brand_key`. Sem marca, vale o tema do Phzm. O passo a passo (o que muda, o que
nunca muda, receita de paleta e verificação) está na skill
[`.claude/skills/hotel-branding/SKILL.md`](.claude/skills/hotel-branding/SKILL.md).

```bash
pnpm brand:set <slugDoHotel> <chave>   # aplica a marca (grava audit tenant.brand_changed)
pnpm brand:set <slugDoHotel> padrao    # volta ao tema do Phzm
pnpm vitest run tests/unit/brands.test.ts  # contraste e distinção do vermelho de erro
```

Demonstração local, com o seed já rodado: `pnpm brand:set pousada-demo hotel-lider` e abra
`/pousada-demo` (marca Hotel Líder: preto, verde-esmeralda e vermelho do brasão).

Cada hotel com marca tem um login próprio em `/entrar/<slug>`, com a logo, as cores e o nome do
hotel ("por Phzm Hotel" embaixo). Slug sem marca ou inexistente cai em `/entrar`.

Hotel piloto, com dados de exemplo e a marca já aplicada (idempotente):

```bash
pnpm db:seed:pilot   # Hotel Líder: /entrar/hotel-lider, lider@phzm.local
```

`brand:set` e `db:seed:pilot` usam a conexão owner (`DATABASE_URL_OWNER`). O piloto é só para
demonstração e desenvolvimento; hotel real em produção segue a skill (seção "Em produção").

A senha é `SEED_PILOT_PASSWORD` (padrão `lider-phzm-2026`, só com banco local: localhost, 127.0.0.1 ou ::1). Se o slug
`hotel-lider` já for de outro dono, o comando recusa e não aplica a marca. O comando
imprime as URLs da vitrine (`/reservar/hotel-lider`), do login e do painel (`/hotel-lider`),
além das credenciais.

## Fase 3A: reserva direta pelo site

Cada hotel com a página pública ligada recebe reservas sem login em
`<APP_URL>/reservar/<slug>` (o acompanhamento do hóspede fica em `/reservar/<slug>/r/<token>`).
A página só aparece com **Aceitar reservas pelo site** ligado **e** uma chave Pix preenchida, em
`/<slug>/configuracoes`; lá também ficam o sinal (padrão 30%), os prazos de retenção (site 30
minutos, balcão 24 horas) e o horário de corte do não comparecimento (18:00). Nesta fase o Pix é
manual: o hóspede paga pela chave do hotel e a recepção confirma o sinal.

Como testar o fluxo inteiro, com `pnpm db:seed:pilot` rodado (Hotel Líder, chave Pix FICTÍCIA
`pix-teste@phzm.local`, uma reserva de exemplo PENDING pelo site, com prazo de 7 dias) ou com `pnpm db:seed`
(Pousada Demo, também com a página ligada):

1. Suba `pnpm dev` e, em outro terminal, `pnpm worker:dev` (o worker expira as retenções).
2. **Reservar como hóspede:** numa aba anônima abra `/reservar/hotel-lider`, escolha datas e
   quarto, preencha os dados, aceite a política e envie. A página da reserva mostra o código, o
   Pix e a contagem regressiva do prazo.
3. **Confirmar o sinal:** no painel (`/entrar/hotel-lider`, `lider@phzm.local`), abra a reserva
   em `Reservas` e use "Confirmar recebimento do sinal" (numa reserva aguardando o sinal, o
   dinheiro só entra por esse botão). A página do hóspede passa a "Confirmada".
4. **Deixar expirar:** faça outra reserva pelo site e não pague. Com o worker rodando, ao fim dos
   30 minutos ela vira `EXPIRED` e os quartos voltam ao mapa (para testar sem esperar, reduza o
   prazo do site em Configurações).
5. **Cancelar com reembolso:** cancele uma reserva com sinal confirmado. O painel mostra o
   reembolso calculado pela política (o valor é conferido antes de gravar). Quem só pode
   solicitar deixa a solicitação pendente; quem aprova (dono/gerente) a aprova ou rejeita em
   `Reservas`.
6. **Check-in e check-out:** a partir do dia da chegada, "Fazer check-in" na ficha; depois
   "Fazer check-out" (antes da data prevista a saída é antecipada e as noites restantes ficam
   livres). Reserva confirmada que não chegou pode ser marcada como não comparecimento depois
   do horário de corte; o que foi pago fica retido.

Check-in com FNRH, folio e governança são da Fase 5.

## Fase 3B: Mercado Pago

Cada hotel pode conectar sua conta do Mercado Pago por OAuth em `/<slug>/configuracoes/pagamentos`.
Com a conta conectada, a tela da reserva do hóspede mostra o QR dinâmico e o código Pix Copia e Cola.
O sistema confirma o sinal automaticamente por webhook, pela consulta periódica da tela ou pela
varredura do worker. A fase também trata pagamentos tardios e Pix recebido sem quarto disponível,
permite estornos pela API e gera um link de pagamento na reserva de balcão para enviar pelo WhatsApp.

Para conectar uma conta de teste localmente, configure o `.env`:

- `MP_TEST_ACCESS_TOKEN` com o token de acesso da conta vendedora de teste.
- `PAYMENTS_ENCRYPTION_KEY` com uma chave de 32 bytes em base64, gerada com `openssl rand -base64 32`.
- `APP_URL` com a URL da aplicação, normalmente `http://localhost:3000`.
- `MP_CLIENT_ID` e `MP_CLIENT_SECRET` com as credenciais da aplicação no MP Developers para usar
  o cliente real. Deixe `MP_FAKE` vazio para usar o sandbox.

Rode `pnpm dev` e `pnpm worker:dev` em terminais separados. Como dono do hotel, abra
`/<slug>/configuracoes/pagamentos` e clique em **Usar conta de teste**. Com as variáveis já definidas,
`pnpm db:seed:pilot` também pode conectar a conta de teste ao Hotel Líder (`hotel-lider`), fora de
produção. Rodar o seed de novo preserva uma conexão ativa. Com `MP_TEST_ACCESS_TOKEN` vazio, o
seed segue com o Pix manual de exemplo.

Para o smoke test no sandbox, rode `pnpm mp:smoke` com `MP_TEST_ACCESS_TOKEN` no `.env`. O comando
cria um Pix de R$ 1,00, informa se recebeu o QR e cancela a cobrança.

Sem túnel, a tela do hóspede consulta periodicamente a rota de status da reserva, que verifica o
pagamento no Mercado Pago. Com o worker rodando, o job `payments.sweep` faz a varredura a cada
minuto, inclusive com a tela fechada.

Passos do dono do produto no MP Developers:

1. Em produção, cadastre `https://<domínio>/api/mp/callback` como **Redirect URL** da aplicação
   OAuth e configure `APP_URL` com o domínio público.
2. Para testar o webhook real localmente, abra um túnel com `cloudflared tunnel --url http://localhost:3000`
   ou `ngrok http 3000`. Cadastre no painel de webhooks a URL HTTPS do túnel seguida de
   `/api/webhooks/mercadopago/<tenantId>`, usando o ID do hotel. A rota recebe `POST`. Defina
   `MP_WEBHOOK_SECRET` com o segredo de assinatura fornecido pelo painel. Para que novos Pix
   também enviem essa URL ao Mercado Pago, use a URL do túnel em `APP_URL` ao subir a aplicação.
3. Para testar o pagamento de ponta a ponta no sandbox, use uma conta de teste compradora do
   Mercado Pago para pagar o Pix.

## Fase 4: calendários iCal (Booking, Airbnb)

Cada quarto físico importa os calendários dos canais e publica o próprio. Em **Quartos**, abra o
quarto e clique em **Calendários do quarto**. A tela também abre pelos avisos de "Hoje". A Recepção
vê a tela. Só o dono e o gerente cadastram, sincronizam, removem e geram links.

- **Importar:** cole o link iCal do canal e escolha o canal. A tela mostra só o domínio do link,
  porque ele dá acesso ao calendário. O worker sincroniza a cada 15 minutos (job `ical.sync`), e
  **Sincronizar agora** baixa na hora, no máximo uma vez por minuto. Cada noite vendida no canal
  vira um bloqueio "Calendário externo" no mapa e some sozinha quando o canal a libera.
- **Conflito:** o sistema nunca mexe numa reserva local. Se o canal vender uma noite já ocupada
  aqui, aparece um aviso em "Hoje" com a reserva afetada. O aviso também aparece quando um
  calendário passa mais de 2 h sem sincronizar.
- **Exportar:** há um link por destino ("para o Booking", "para o Airbnb", "para outros canais").
  O link de um canal não inclui os bloqueios que vieram dele, para evitar eco, e não mostra nome
  nem dado de hóspede. **Gerar novo link** invalida o anterior na hora.

Onde achar e onde colar os links:

- **Booking.com (extranet):** acesse **Tarifas e disponibilidade → Sincronizar calendários**, escolha a
  acomodação e **Adicionar conexão de calendário**. Copie o link de exportação do Booking e cole aqui
  em "Importar". No mesmo lugar, cole o link "para o Booking" desta tela, que é o calendário que o
  Booking importa.
- **Airbnb:** acesse **Calendário → anúncio → Disponibilidade → Sincronizar calendários**. Em
  **Exportar calendário**, copie o link e cole aqui. Em **Importar calendário**, cole o link "para o
  Airbnb" desta tela.

O cadastro exige `PAYMENTS_ENCRYPTION_KEY`, a mesma chave da 3B, porque o link importado e o token de
exportação ficam cifrados. Sem ela, a tela avisa o que falta. Em desenvolvimento,
`ICAL_ALLOW_INSECURE=1` aceita links `http://` e `localhost`. Em produção, a opção só vale se
`APP_URL` for local.

## Fase 5A: operação do dia

O hotel fecha a conta, limpa os quartos e acompanha os números sem depender de conta externa.

- **Conta da estadia:** na ficha da reserva, a seção **Conta** mostra diárias, consumos,
  pagamentos e o saldo. A Recepção lança consumos (frigobar, lavanderia, refeições) enquanto a
  reserva está confirmada ou em hospedagem. Um lançamento errado é estornado com motivo e fica
  riscado na conta, fora do saldo.
- **Check-out:** só fecha com o saldo zerado. Se falta receber, a Recepção registra o pagamento ou
  chama o gerente: o Dono e o Gerente podem liberar a saída como pendência, com motivo, e a reserva
  fica no filtro **Com pendência** da lista até ser paga. Na saída antecipada, quem faz o check-out
  escolhe se as noites não usadas são cobradas. O check-out deixa os quartos sujos.
- **Governança:** a Limpeza entra direto nesta tela, feita para o celular. Os quartos aparecem em
  Sujo, Limpando, Limpo e Manutenção, com um botão por quarto para avançar ("Começar a limpar",
  "Marcar como limpo"). Cada mudança fica no histórico, e a Limpeza não vê nome de hóspede.
  Manutenção aqui só avisa a equipe; para tirar o quarto da venda, bloqueie no mapa.
- **Indicadores:** o Dono e o Gerente veem ocupação, diária média (ADR), RevPAR, receita de
  diárias, consumos, faturamento de caixa, noites e receita por canal e as chegadas e saídas de
  hoje. O período pode ser hoje, 7 dias, este mês, o mês passado ou datas escolhidas.
- **Ficha do hóspede (formato FNRH):** a seção Hóspede da reserva diz se a ficha está completa ou o
  que falta. Ficha incompleta só avisa: o check-in não depende dela. CPF e documentos ficam
  cifrados no banco e aparecem mascarados na tela.
- **Pré-check-in pelo link:** a Recepção gera um link e o manda pelo WhatsApp do próprio aparelho,
  ou copia. O hóspede preenche a ficha no celular, sem login, e autoriza o uso dos dados. O link
  vale até o fim do dia seguinte à saída, serve uma vez só e deixa de valer quando a reserva é
  encerrada ou cancelada. Gerar de novo troca o link.
- **Dados do hóspede (LGPD):** o Dono e o Gerente baixam os dados do hóspede em JSON ou numa versão
  para imprimir. Quando o hóspede pedir, anonimizam: nome, contatos, documentos, observações e a
  ficha são apagados; reservas, valores e pagamentos continuam no histórico. Só vale depois da
  saída ou do cancelamento.

A ficha e o pré-check-in usam `PAYMENTS_ENCRYPTION_KEY`, a mesma chave da 3B, para cifrar os
documentos. As opções da ficha (nacionalidade, documento, motivo da viagem, meio de transporte)
ainda usam códigos provisórios; a Fase 5B troca pelos da API da FNRH. O seed do piloto
(`pnpm db:seed:pilot`) cria no Hotel Líder seis hospedagens já encerradas, com consumos e
pagamentos, e deixa sujos os quartos de quem saiu hoje, para os Indicadores e a Governança terem o
que mostrar.

## Fase 6A: assinatura e onboarding

O hotel escolhe um plano, paga a assinatura por Pix da conta Mercado Pago da plataforma e fica
restrito ou suspenso se atrasar. Spec e plano em `docs/superpowers/` (2026-12-18).

- **Planos:** Essencial (até 10 quartos, R$ 99/mês), Pousada (até 25, R$ 199) e Hotel (até 50,
  R$ 349). O anual custa 10 vezes o mensal; o preço de fundador é 50% de desconto; há tolerância
  de 2 quartos acima do limite e teste de 30 dias.
- **Estados:** teste, ativa, vencida (1 a 7 dias de atraso, só aviso), restrita (8 a 59 dias: sem
  reserva nova no balcão nem na vitrine, mas check-out, pagamento e consumo seguem) e suspensa
  (60 dias ou mais: painel só para consulta; o dono ainda paga). O job horário `billing.tick`
  recalcula o estado das datas, no fuso do hotel.
- **Assinatura:** página do dono com o plano recomendado, CPF/CNPJ cifrado e Pix com QR code,
  confirmado pelo webhook da plataforma ou pela varredura do worker. Sem o token da plataforma, a
  página mostra o Pix manual. Faixa de atraso no painel e "Primeiros passos" para o hotel novo.
- **Administração:** `/admin/assinaturas` para a equipe da Phzm, lida pela função
  `platform_subscription_overview()` com o papel do app. Os administradores são identificados pelo
  id de usuário em `PLATFORM_ADMIN_USER_IDS`; descubra o id com `pnpm admin:id <e-mail>`.
- **Landing:** preços, perguntas frequentes, termos e privacidade. O cadastro exige o aceite.
- **Piloto:** o seed do Hotel Líder o deixa numa assinatura Hotel ativa por 1 ano.
- **Deploy:** Dockerfile e roteiro do Railway abaixo.

A 6B (abaixo) trouxe cobrança no cartão, e-mails, operação e jurídico.

## Fase 6B: cobrança no cartão, e-mails, operação e jurídico

Spec e plano em `docs/superpowers/` (2026-12-22).

- **Produção:** Sentry com ambiente (`APP_ENV`) e commit da imagem, limite de logs do Docker,
  backup diário cifrado com `age` e copiado para o R2, `restore.sh` com conferência da decifração,
  heartbeats no Healthchecks.io e crontab versionado. Tudo no runbook,
  [`docs/operacao/runbook.md`](docs/operacao/runbook.md).
- **E-mails de cobrança:** o evento grava a linha em `billing_notification` (outbox) na mesma
  transação e o worker envia pela fila `billing.notify` a cada minuto: vence em 7, 3 e 1 dia,
  venceu, restrita, suspensa, pagamento confirmado, cobrança do cartão recusada, cartão cancelado
  e termos atualizados. Só para o Dono; hotel sem Dono fica `SKIPPED`. `EMAIL_REPLY_TO` põe o
  endereço de suporte no reply-to.
- **Esqueci minha senha:** `/esqueci-senha` manda o link e `/redefinir-senha?token=` troca a senha
  (mínimo 10 caracteres), com limite por e-mail e por IP e auditoria.
- **Termos versionados:** cada versão dos termos e da privacidade tem página própria
  (`/termos/<versão>`, `/privacidade/<versão>`), o aceite fica no histórico e o Dono reaceita a
  versão nova antes de seguir no painel (Gerente e Recepção só veem a faixa). O pacote para o
  advogado está em `docs/legal/`.
- **Cartão recorrente:** a página "Assinatura" oferece "Pagar no cartão automaticamente" pelo
  `/preapproval` do Mercado Pago da plataforma (nunca o token do hotel). A primeira cobrança sai 3
  dias antes do vencimento; com o cartão ativo o Pix some até o hotel atrasar. Cada cobrança
  aprovada estende o período pela mesma função do Pix (`creditSubscriptionPeriod`). Webhook por
  tópico e varredura `billing.card-sweep` a cada 30 minutos; troca de plano, cancelamento pelo Dono
  ou pelo admin, estorno e contestação marcados no histórico. Nenhum dado do cartão passa pelo app.
- **Cartão desligado por padrão:** `MP_PLATFORM_CARD_ENABLED=1` liga só a ativação nova; o resto
  roda sempre que há MP da plataforma. Ligar em produção só depois da aplicação de produção e do
  roteiro do sandbox (runbook, "Ligar o cartão em produção"). Testado só com o `FakeMp`.

## Variáveis de ambiente

Todas estão documentadas, com exemplo e comentário, em [`.env.example`](.env.example); as de fases
futuras trazem o marcador `# Fase N`. A validação em tempo de execução fica em `src/env.ts` (Zod).
A tabela do deploy, com o que é obrigatório em produção, está no passo 5 de
[Deploy no Railway](#deploy-no-railway).

## Deploy no Railway

O `Dockerfile` da raiz gera uma imagem com os dois processos (Node 24, sem root). Ele tem dois
alvos: `web` (o padrão: `next start`, usa a `PORT` do Railway) e `worker` (`node dist/worker.js`).
O `scripts/release.mjs` roda no pre-deploy do `worker`: `prisma migrate deploy` com
`DATABASE_URL_OWNER` (o `web` nunca recebe a URL do dono do banco) e, depois, cria ou atualiza o
login `phzm_web` (sem `BYPASSRLS`) com a senha de `APP_DB_PASSWORD`, o mesmo código do
`pnpm db:setup`. Se qualquer passo falhar, o deploy é cancelado. Nunca roda `migrate reset`.
O CI constrói os dois alvos a cada PR (job `docker`), sem publicar.

A infraestrutura fica em [`.railway/railway.ts`](.railway/railway.ts) (Infrastructure as Code do
Railway): o Postgres, os serviços `web` e `worker`, os comandos, o health check e as variáveis.
O `railway.json` antigo (Config as Code) deixa de ser lido pelo Railway em 2027-01-01.

1. **Projeto.** Instale a CLI (`npm i -g @railway/cli`), entre (`railway login`) e crie um projeto
   por ambiente (`railway init -n phzm-hotel`). Na primeira vez, autorize o Railway a ler este
   repositório no GitHub.
2. **Aplicar.** Na raiz do repositório, `railway config plan` mostra o que vai ser criado e
   `railway config apply` cria o Postgres e os dois serviços. O arquivo descreve o projeto inteiro:
   um recurso que sair dele é apagado no próximo apply. Ative os backups do Postgres no painel.
3. **Segredos gerados.** `BETTER_AUTH_SECRET`, `PAYMENTS_ENCRYPTION_KEY` e `APP_DB_PASSWORD` são
   gerados pelo Railway no primeiro apply e mantidos depois. `DATABASE_URL`, `DATABASE_URL_OWNER`,
   `APP_URL` e `BETTER_AUTH_URL` são referências montadas no próprio arquivo. Guarde uma cópia da
   `PAYMENTS_ENCRYPTION_KEY` fora do Railway: sem ela, tokens, CPF/CNPJ e documentos cifrados
   ficam ilegíveis.
4. **Segredos colados.** As variáveis com `preserve()` no arquivo (`RESEND_API_KEY`,
   `PLATFORM_ADMIN_USER_IDS`, `SENTRY_DSN`) recebem o valor no painel, no serviço `web`; o `worker` as
   referencia. As do Mercado Pago entram da mesma forma, quando a conta de produção existir.

5. **Variáveis.** Referência de todas elas. As que o `.railway/railway.ts` não define entram no
   painel do serviço `web` e, quando o `worker` também precisar, como referência
   (`${{web.NOME}}`). A `DATABASE_URL_OWNER` fica só no `worker`; o `web` nunca a recebe. Nunca
   commite valores reais.

   | Variável                                                                                                                     | Serviço          | Produção                        | Para que serve                                                                                                                                             |
   | ---------------------------------------------------------------------------------------------------------------------------- | ---------------- | ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `DATABASE_URL`                                                                                                               | `web` e `worker` | Obrigatória                     | Conexão do app com o papel `phzm_web` (sujeito ao RLS).                                                                                                    |
   | `DATABASE_URL_OWNER`                                                                                                         | só `worker`      | Obrigatória                     | Papel dono do schema: migrations (pre-deploy do worker) e pg-boss. Nunca no `web`.                                                                         |
   | `BETTER_AUTH_SECRET`                                                                                                         | `web` e `worker` | Obrigatória                     | Segredo das sessões (mínimo 32 caracteres; `openssl rand -base64 32`).                                                                                     |
   | `BETTER_AUTH_URL`                                                                                                            | `web` e `worker` | Obrigatória                     | URL pública do Better Auth, a mesma do `APP_URL`.                                                                                                          |
   | `APP_URL`                                                                                                                    | `web` e `worker` | Obrigatória                     | URL pública: links de e-mail e de pagamento, callback OAuth e notificações do Mercado Pago.                                                                |
   | `RESEND_API_KEY`                                                                                                             | `web` e `worker` | Obrigatória                     | Envio de e-mails. Sem ela, vão para o console.                                                                                                             |
   | `EMAIL_FROM`                                                                                                                 | `web` e `worker` | Recomendada                     | Remetente dos e-mails (tem padrão).                                                                                                                        |
   | `NEXT_PUBLIC_APP_NAME`                                                                                                       | `web` e `worker` | Opcional                        | Nome do produto na interface. Entra no build: defina antes do deploy.                                                                                      |
   | `SIGNUP_LIMIT_PER_HOUR`                                                                                                      | `web` e `worker` | Opcional                        | Cadastros por IP por hora (padrão 5).                                                                                                                      |
   | `PAYMENTS_ENCRYPTION_KEY`                                                                                                    | `web` e `worker` | Obrigatória                     | Chave de 32 bytes em base64 que cifra tokens do Mercado Pago, CPF/CNPJ, iCal e documentos.                                                                 |
   | `MP_CLIENT_ID`, `MP_CLIENT_SECRET`                                                                                           | `web` e `worker` | Obrigatórias                    | Aplicação OAuth do Mercado Pago, para o hotel conectar a conta dele (Pix automático).                                                                      |
   | `MP_WEBHOOK_SECRET`                                                                                                          | `web` e `worker` | Obrigatória                     | Valida a assinatura das notificações dos hotéis.                                                                                                           |
   | `MP_PLATFORM_ACCESS_TOKEN`                                                                                                   | `web` e `worker` | Recomendada                     | Token da conta Mercado Pago da Phzm: cobra a assinatura por Pix. Sem ele, só o Pix manual.                                                                 |
   | `MP_PLATFORM_WEBHOOK_SECRET`                                                                                                 | `web` e `worker` | Com o token da Phzm             | Valida as notificações da conta da plataforma.                                                                                                             |
   | `PLATFORM_PIX_KEY`                                                                                                           | `web` e `worker` | Sem o token da Phzm             | Chave Pix da Phzm exibida no pagamento manual da assinatura.                                                                                               |
   | `PLATFORM_CONTACT`                                                                                                           | `web` e `worker` | Recomendada                     | Contato para o hotel enviar o comprovante do Pix manual.                                                                                                   |
   | `PLATFORM_ADMIN_USER_IDS`                                                                                                    | `web`            | Obrigatória (1º admin)          | Ids de usuário dos administradores, separados por vírgula. Vazio: `/admin` responde 404.                                                                   |
   | `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN`                          | `web` e `worker` | Futura (Fase 5B)                | WhatsApp Cloud API. Ainda não são lidas.                                                                                                                   |
   | `FNRH_BASE_URL`                                                                                                              | `web` e `worker` | Futura (Fase 5B)                | API da FNRH Digital. Ainda não é lida.                                                                                                                     |
   | `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`                                                       | `web` e `worker` | Futura (Fase 5B)                | Bucket dos documentos (R2). Ainda não são lidas.                                                                                                           |
   | `SENTRY_DSN`                                                                                                                 | `web` e `worker` | Recomendada                     | Erros do servidor e dos jobs no Sentry, sem dados pessoais (cabeçalhos, corpo, usuário e caminhos com token saem antes do envio). Sem ela, nada é enviado. |
   | `APP_DB_PASSWORD`                                                                                                            | só `worker`      | Gerada no `.railway/railway.ts` | Senha do login `phzm_web`, aplicada pelo pre-deploy; a `DATABASE_URL` a referencia.                                                                        |
   | `SHADOW_DATABASE_URL`, `SEED_DEMO_PASSWORD`, `SEED_PILOT_PASSWORD`, `MP_TEST_ACCESS_TOKEN`, `MP_FAKE`, `ICAL_ALLOW_INSECURE` | nenhum           | Não definir no servidor         | Só desenvolvimento, testes e comandos locais (`db:setup`, `db:drift`, seeds, `mp:smoke`).                                                                  |

   A porta vem da `PORT`, que o Railway define sozinho. Com `MP_CLIENT_ID`, a
   `PAYMENTS_ENCRYPTION_KEY` precisa ter 32 bytes em base64, senão o app recusa subir.

6. **Domínio.** Gere o domínio do Railway com `railway domain -s web` (o `APP_URL` já aponta para
   ele). Para o domínio próprio, adicione-o ao serviço `web`, crie o CNAME no DNS (na Cloudflare, em
   "DNS only") e troque o `APP_URL` no `.railway/railway.ts` pela URL final; o
   `BETTER_AUTH_URL` acompanha. Aplique e faça um novo deploy.
7. **Webhook do Mercado Pago da plataforma.** No painel de desenvolvedores da conta da Phzm,
   cadastre a notificação `https://<seu-domínio>/api/webhooks/mercadopago/plataforma` (evento de
   pagamentos) e copie o segredo para `MP_PLATFORM_WEBHOOK_SECRET`. O webhook dos hotéis é outro
   (`/api/webhooks/mercadopago/<id do hotel>`) e usa `MP_WEBHOOK_SECRET`.
8. **Primeiro administrador.** O administrador é identificado pelo **id do usuário**, não pelo
   e-mail: o e-mail não é verificado, e listar um e-mail deixaria quem o cadastrasse primeiro virar
   administrador. Por isso:
   1. crie a conta em `/cadastro`;
   2. descubra o id contra a produção, com a URL do dono do banco:

      ```bash
      railway run pnpm admin:id seu@email.com
      ```

      O comando lê `DATABASE_URL_OWNER`, então use o serviço `worker`, que a tem:
      `railway run -s worker pnpm admin:id seu@email.com`. Se a conexão falhar (o host interno do
      Railway não resolve fora dele), exporte `DATABASE_URL_OWNER` com a URL pública do Postgres e
      rode o comando sem o `railway run`.

   3. cole o id em `PLATFORM_ADMIN_USER_IDS` (vários, separados por vírgula);
   4. faça um novo deploy do `web`. `/admin/assinaturas` passa a abrir só para esse usuário.

**Migrações.** Rodam no deploy do `worker`, não no do `web`. Faça o deploy do `worker` primeiro, ou
deixe os dois subirem do mesmo commit. Como um dos dois pode ficar brevemente à frente ou atrás do
schema, as migrações precisam continuar aditivas (nada de remover ou renomear coluna em uso).

**Pix da assinatura sem id do MP.** A varredura do worker confere, até 24 h depois do vencimento,
os Pix da assinatura pendentes e os encerrados aqui que ainda têm o id do MP. Uma cobrança
`CANCELLED` com o motivo `create_failed` no audit não guardou esse id (o MP pode ter criado o Pix
e a resposta se perdido), então nada a confere sozinho. Se o dono disser que pagou, procure no
painel do Mercado Pago da Phzm o pagamento cujo `external_reference` é o id da cobrança e, se
estiver aprovado, confirme o pagamento manual em `/admin/assinaturas`.

Depois do primeiro deploy, confirme `https://<seu-domínio>/api/health`: responde 200 com o banco no
ar (mesmo com o worker `stale`, para o deploy não oscilar) e 503 com o banco fora.

## Piloto no servidor próprio (Oracle Cloud)

O piloto roda em https://phzm.com.br numa VM Always Free da Oracle (Ampere, Ubuntu 24.04), com os
arquivos de `deploy/oracle/`: `docker-compose.yml` (Postgres 17, `release` com as migrações e o
login `phzm_web`, worker, web e Caddy com HTTPS automático), `Caddyfile`, `backup.sh` (dump diário
às 03:30, cifrado com `age` e copiado para o R2), `restore.sh` e `crontab`. O DNS fica na Cloudflare
em "DNS only".

**Operação:** monitor, heartbeats, Sentry, cofre, backup e restauração, site fora, deploy falhou,
recriar a VM, estorno de cobrança em dobro e ligar o cartão estão no runbook,
[`docs/operacao/runbook.md`](docs/operacao/runbook.md).

- **Segredos:** `/opt/phzm/deploy/oracle/.env` (modo 600), gerado no próprio servidor e nunca no
  git. A cópia fica no cofre junto com a chave privada do `age` (runbook, §2): ele tem a
  `PAYMENTS_ENCRYPTION_KEY`.
- **Trocar um segredo** sem ele aparecer na tela: copie o valor e rode no PowerShell
  `Get-Clipboard | ssh -i ~/.ssh/phzm_oracle ubuntu@<ip> /opt/phzm/deploy/oracle/set-secret.sh NOME`.
  O script grava no `.env` e reinicia web e worker.
- **Atualizar o código é automático:** `/opt/phzm` é um clone da `main` e o cron roda
  `deploy/oracle/auto-deploy.sh` a cada 5 minutos. Quando a `main` muda e o CI do push passa,
  ele faz backup do banco, atualiza o código e roda `docker compose up -d --build` (o `release`
  aplica as migrações). Se o site não voltar saudável, volta para o commit anterior e não tenta
  aquele commit de novo. Histórico em `/opt/phzm/deploy.log`. Para forçar na hora:
  `ssh … /opt/phzm/deploy/oracle/auto-deploy.sh`.

## Fases do roadmap

A `main` é a versão oficial: todo trabalho parte dela e volta para ela. O fluxo está em `AGENTS.md`.

1. **Fundação**: repositório, auth, multi-tenant com RLS, convites, permissões, auditoria, worker, CI.
2. **Quartos, tarifas e mapa**: tipos de quarto, tarifas, reservas, mapa e reserva de balcão.
3. **Motor direto e Pix**: 3A pronta, com reserva direta, Pix manual, expiração, reembolso, check-in/out, vitrine pública 3D e painel redesenhado (PR #1). 3B pronta (PR #3), com OAuth, Pix automático, estorno pela API e link de pagamento de balcão.
4. **iCal e jobs**: pronta, com importação e exportação de calendários por quarto, sincronização
   a cada 15 minutos, conflitos só por aviso e alertas em "Hoje". O WhatsApp passou para a Fase 5.
5. **Check-in/out, governança e dashboard**: 5A pronta, com conta da estadia, check-out com
   saldo zerado, governança no celular, indicadores, ficha FNRH com pré-check-in por link e
   exportação e anonimização LGPD. A 5B depende de contas externas: WhatsApp Cloud API (Meta),
   envio da ficha à FNRH (gov.br com Cadastur) e documentos no R2.
6. **Assinatura, landing e onboarding**: 6A pronta, com planos, assinatura por Pix da plataforma,
   estados de atraso, administração, "Primeiros passos", landing com preços e preparo do deploy.
   6B pronta (spec e plano em `docs/superpowers/`, 2026-12-22): cobrança recorrente no cartão
   (desligada até a aplicação de produção do Mercado Pago e o roteiro do sandbox), e-mails de
   cobrança, esqueci minha senha, termos versionados com reaceite, backup cifrado fora da VM e
   runbook do piloto. Fica de fora: a revisão do advogado (pacote em `docs/legal/`).
