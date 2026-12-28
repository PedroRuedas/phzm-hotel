# Runbook do piloto (https://phzm.com.br)

Guia de operação da VM Oracle que roda o piloto. Vale para o dono e para o Mantovani. Os comandos
supõem `ssh -i ~/.ssh/phzm_oracle ubuntu@<ip>` e a pasta `/opt/phzm`. Desenho e motivos na spec
`docs/superpowers/specs/2026-12-22-fase-6b-cobranca-recorrente-producao-design.md` (§5.7 e §10).

Atalho para os comandos abaixo:

```bash
compose="docker compose -f /opt/phzm/deploy/oracle/docker-compose.yml"
```

## 1. Onde está cada coisa

| O quê | Onde |
| --- | --- |
| VM | Oracle Cloud Always Free, Ampere (ARM), Ubuntu 24.04, usuário `ubuntu` |
| Código | `/opt/phzm`, clone da `main` (`PedroRuedas/phzm-hotel`) |
| Stack | `deploy/oracle/docker-compose.yml`: `postgres`, `release`, `worker`, `web`, `caddy` |
| Segredos | `/opt/phzm/deploy/oracle/.env` (modo 600, fora do git). Modelo: `.env.example` da raiz e `deploy/oracle/.env.example` |
| Trocar segredo | `deploy/oracle/set-secret.sh NOME` (grava no `.env` e reinicia web e worker) |
| Backups locais | `/opt/phzm/backups`: `phzm-*.dump.age` (14 dias), `pre-deploy-phzm-*.dump` (3 dias), `phzm-*.sql.gz` antigos |
| Backups remotos | R2, bucket `phzm-backups`: `daily/` (30 dias) e `monthly/` (12 meses) |
| Credencial do R2 | `/opt/phzm/rclone.conf` (fora do git). Token R2 com **Object Read & Write restrito ao bucket `phzm-backups`**: a retenção usa `rclone delete` (lista e apaga) e a restauração do R2 (§10) lê com ele. O R2 não tem token só de escrita |
| Cron | `deploy/oracle/crontab` (backup 03:30 e deploy a cada 5 min) |
| Logs | `/opt/phzm/deploy.log`, `/opt/phzm/backup.log`, `$compose logs <serviço>` |
| Deploy travado | `/opt/phzm/deploy-failed` (commit que falhou e não é tentado de novo) |
| DNS | Cloudflare, registros em "DNS only" (o Caddy tira o certificado) |
| Contas | Oracle Cloud, Cloudflare, GitHub, Resend, Sentry, UptimeRobot, Healthchecks.io, Cloudflare R2, Mercado Pago da plataforma |

## 2. Cofre

Duas coisas ficam fora da VM, no gerenciador de senhas do dono **e** do Mantovani:

1. **A chave privada do `age`** (`AGE-SECRET-KEY-...`). A VM só tem a pública
   (`BACKUP_AGE_RECIPIENT`). Sem a privada, nenhum backup remoto abre.
2. **A cópia do `.env` de produção** (tem `PAYMENTS_ENCRYPTION_KEY`, `BETTER_AUTH_SECRET` e afins).
   Sem ela o dump restaura, mas CPF e tokens cifrados não decifram.

Regra: **a cada `set-secret.sh`, atualize a cópia do `.env` no cofre.** O teste mensal (§10)
confere que as duas ainda servem.

Gerar o par do `age` (no seu PC, uma vez):

```bash
age-keygen -o phzm-backup.key   # imprime a chave pública (age1...)
```

Guarde o conteúdo de `phzm-backup.key` no cofre, apague o arquivo e grave a pública na VM com
`set-secret.sh BACKUP_AGE_RECIPIENT`.

## 3. UptimeRobot (monitor externo)

Configurado à mão, plano grátis, alertas por e-mail para o dono e para o Mantovani.

- **Keyword** em `https://phzm.com.br/api/health`, a cada 5 min, alerta quando o corpo **não**
  contém `"worker":"up"`. Pega banco fora (503), site fora e worker parado (o heartbeat vira
  `stale` depois de 3 min).
- **HTTP** em `https://phzm.com.br/`, a cada 5 min (vitrine e landing).

Depois de criar, derrube o worker uma vez (`$compose stop worker`), espere o alerta chegar, e
suba de novo (`$compose start worker`). Anote a data em §15.

## 4. Healthchecks.io (heartbeats)

Dois checks, só do backup e do deploy:

- **backup**: período de 1 dia, folga de 2 h. URL em `HC_BACKUP_URL`. O `backup.sh` das 03:30 pinga
  no sucesso e soma `/fail` em qualquer erro (dump, `age`, R2 ou configuração faltando).
- **deploy**: só falha importa. Use o maior período que o Healthchecks aceitar, para não alertar
  por falta de ping. URL em `HC_DEPLOY_URL`. O `auto-deploy.sh` pinga quando o deploy termina
  saudável e manda `/fail` quando o backup do deploy falha, no rollback ou com o site fora depois de
  voltar.

Grave as duas URLs com `set-secret.sh HC_BACKUP_URL` e `set-secret.sh HC_DEPLOY_URL`. Sem elas os
scripts seguem sem pingar. **Confira que o primeiro ping chegou** no painel do Healthchecks (para o
backup, rode `bash /opt/phzm/deploy/oracle/backup.sh` uma vez à mão).

## 5. Sentry

- O ambiente vem de `APP_ENV` (`production` no `.env` da VM). O `release` é o commit, gravado na
  imagem pelo `auto-deploy.sh` (`GIT_SHA`); sobrevive a `set-secret.sh` e a `compose up -d` manual.
- Regra de alerta (à mão, no projeto do Sentry): **problema novo** ou **mais de 10 eventos em 1 h**
  no worker, por e-mail para os dois.
- Para conferir: force um erro no worker, veja o evento com `release` igual ao commit da `main`, e
  repita depois de um `set-secret.sh`.

## 6. E-mail de produção

Conferir uma vez e anotar em §15:

1. Domínio `phzm.com.br` verificado no Resend.
2. Na Cloudflare: SPF e DKIM que o Resend mostrar.
3. DMARC começa em `p=none`; depois de uma semana sem problema nos relatórios, troque para
   `p=quarantine`.
4. `EMAIL_FROM` com o domínio verificado e `EMAIL_REPLY_TO` (chega com os e-mails de cobrança da 6B)
   apontando para uma caixa de suporte que alguém lê.

## 7. Site fora

Na ordem:

1. `curl -s https://phzm.com.br/api/health`. `db: down` → passo 4. `worker: stale` → passo 5.
   Sem resposta → passo 2.
2. A VM responde ao `ssh`? Se não, olhe o console da Oracle (instância parada ou recuperada, §12).
3. `$compose ps`: algum serviço parado ou reiniciando? `$compose logs --tail 100 web caddy`.
   Certificado: `$compose logs caddy` (o DNS precisa estar "DNS only").
4. Banco: `$compose logs --tail 100 postgres` e `df -h` (disco cheio para o Postgres).
5. Worker: `$compose logs --tail 100 worker`; `$compose restart worker`.
6. Ainda fora? Veja se foi um deploy recente (`tail -50 /opt/phzm/deploy.log`) e siga §8.

## 8. Deploy falhou

- Leia `tail -100 /opt/phzm/deploy.log`. Linhas `FALHOU` dizem se foi o backup do deploy, o
  `up --build` ou o health depois de subir.
- No rollback, o commit ruim vai para `/opt/phzm/deploy-failed` e não é tentado de novo: o deploy
  espera o próximo commit da `main`.
- Corrija na `main` (PR normal). O próximo commit verde entra sozinho em até 5 min.
- Para tentar **o mesmo** commit de novo (ex.: falha passageira): `rm /opt/phzm/deploy-failed` e
  `bash /opt/phzm/deploy/oracle/auto-deploy.sh`.
- `ATENÇÃO: site fora do ar após voltar` no log: o rollback também não subiu. Siga §7.

## 9. Rollback e a regra das migrações

- O rollback automático volta **o código**, não o schema. Migração aplicada fica aplicada.
- Por isso toda migração é **expand/contract**: só acrescenta (tabela, coluna anulável, índice).
  Apagar ou renomear coluna só num deploy posterior, quando nenhum código em produção a usa.
- Rollback manual para um commit, nesta ordem:
  1. **Obrigatório, antes do reset:** trave o commit atual da `main` (SHA completo, que é o que o
     `auto-deploy.sh` compara):
     `git -C /opt/phzm fetch -q origin main && git -C /opt/phzm rev-parse origin/main > /opt/phzm/deploy-failed`
  2. `cd /opt/phzm && git reset --hard <commit>` e
     `GIT_SHA="$(git rev-parse HEAD)" $compose up -d --build`.

  Com o passo 1, o cron só volta a implantar quando entrar um commit **novo** na `main`. Sem ele,
  o HEAD fica diferente de `origin/main` e o `auto-deploy.sh` reimplanta o commit ruim em até 5 min.
- Se uma migração estragou dados: restaure em `phzm_restore` (§10) e copie o que faltar. Trocar o
  banco inteiro é a última opção (§10, "Trocar o banco de produção").

## 10. Restaurar backup

O `restore.sh` sempre restaura num banco novo, `phzm_restore`, e nunca toca no `phzm`. Ele recusa
se `phzm_restore` já existe (apague com `$compose exec -T postgres dropdb -U postgres phzm_restore`).

- **Local, formato novo:**
  `bash deploy/oracle/restore.sh /opt/phzm/backups/phzm-<data>.dump.age ~/phzm-backup.key`
- **Do R2:** `bash deploy/oracle/restore.sh r2:phzm-backups/daily/phzm-<data>.dump.age ~/phzm-backup.key`
  (liste com `rclone --config /opt/phzm/rclone.conf ls r2:phzm-backups/daily/`).
- **Dump do deploy:** `bash deploy/oracle/restore.sh /opt/phzm/backups/pre-deploy-phzm-<data>.dump`
- **Formato antigo:** `bash deploy/oracle/restore.sh /opt/phzm/backups/phzm-<data>.sql.gz`

A chave privada vem do cofre: cole num arquivo temporário (`chmod 600`) e **apague depois**.

O script imprime `tenants=<n> reservas=<n>` e `decifra=ok|falhou`. A decifração abre um campo
cifrado (CPF da cobrança ou token do Mercado Pago) com a `PAYMENTS_ENCRYPTION_KEY` do `.env`, sem
mostrar o valor. Para testar a **cópia do cofre**, rode com a variável no ambiente:
`PAYMENTS_ENCRYPTION_KEY='<do cofre>' bash deploy/oracle/restore.sh ...` (prefira ler de um arquivo
temporário a digitar, para não ficar no histórico do shell). `decifra=falhou` quer dizer chave
errada: o cofre está desatualizado.

**Trocar o banco de produção** (manual, só em desastre; procedimento ainda não ensaiado):

1. Desligue o cron (`crontab -r`), senão o `auto-deploy.sh` (a cada 5 min) religa web e worker com
   um commit novo e o `backup.sh` das 03:30 pode abrir conexão no meio da troca.
2. Pare web e worker (`$compose stop web worker`).
3. Confira que ninguém está conectado no `phzm`: no `psql` do contêiner, conectado ao banco
   `postgres`, `select pid, application_name from pg_stat_activity where datname = 'phzm';` deve
   voltar vazio (uma conexão aberta faz o `rename` falhar).
4. Renomeie, no mesmo `psql`: `alter database phzm rename to phzm_old;` e
   `alter database phzm_restore rename to phzm;`.
5. Suba com `$compose up -d` (o `release` refaz o login `phzm_web`) e confira o `/api/health`.
6. Reinstale o cron: `crontab /opt/phzm/deploy/oracle/crontab` e confira com `crontab -l`.

Apague o `phzm_old` só depois de uns dias.

**Teste mensal** (à mão): restaure o backup mais recente do R2 com a chave e o `.env` do cofre,
confira as contagens contra o banco de produção e `decifra=ok`, apague o `phzm_restore`, anote:

| Data | Quem | Arquivo | tenants / reservas | decifra | Observação |
| --- | --- | --- | --- | --- | --- |
| | | | | | |

## 11. Recriar a VM do zero

Tempo estimado de recuperação: **____** (anotar depois do primeiro ensaio).

1. Criar a instância (Ampere, Ubuntu 24.04) e liberar 80 e 443 na lista de segurança da VCN.
   A imagem Ubuntu da Oracle também traz regras de iptables que rejeitam tudo menos a 22; abra
   80 e 443 na instância, senão o Caddy não tira o certificado:
   `sudo iptables -I INPUT 6 -p tcp -m multiport --dports 80,443 -j ACCEPT && sudo netfilter-persistent save`.
2. Instalar Docker (repositório oficial, com o plugin `compose`), `git`, `age` e `rclone`:
   `sudo apt install age rclone`. Pôr o `ubuntu` no grupo `docker`
   (`sudo usermod -aG docker ubuntu`) e **sair e entrar de novo no `ssh`** para o grupo valer.
3. `sudo mkdir -p /opt/phzm && sudo chown ubuntu: /opt/phzm` e
   `git clone https://github.com/PedroRuedas/phzm-hotel /opt/phzm`.
4. Restaurar o `.env` do cofre em `/opt/phzm/deploy/oracle/.env` (`chmod 600`).
5. Criar `/opt/phzm/rclone.conf` com a credencial do R2 (`rclone config --config
   /opt/phzm/rclone.conf`, remoto `r2`, tipo S3 Cloudflare).
6. Subir a stack **sem o Caddy**:
   `cd /opt/phzm/deploy/oracle && GIT_SHA="$(git rev-parse HEAD)" docker compose up -d --build postgres release worker web`.
   O Caddy fica parado até o DNS apontar para esta VM. Se subir antes, ele tenta tirar o
   certificado com o DNS ainda no IP antigo, falha e espera cada vez mais entre as tentativas
   (minutos, depois horas). O site fica sem HTTPS muito além do necessário.
7. Restaurar o último backup (§10) e trocar o banco (§10, "Trocar o banco de produção"). Aqui o
   cron ainda não existe: pule os passos de desligar e reinstalar o cron. No passo de subir de novo,
   use `$compose up -d postgres release worker web` em vez de `$compose up -d`, para o Caddy
   continuar parado. Sem o Caddy, confira a saúde pelo contêiner: `$compose ps web` deve mostrar
   `healthy` (o healthcheck dele chama o `/api/health`).
8. Apontar o DNS na Cloudflare para o novo IP ("DNS only") e conferir que já mudou:
   `dig +short phzm.com.br` deve devolver o IP novo (`curl -s ifconfig.me` na VM mostra qual é).
   Se o `dig` não existir, `sudo apt install bind9-dnsutils`. Enquanto devolver o IP antigo, espere
   e repita. Não suba o Caddy antes disso.
9. Só então subir o Caddy: `$compose up -d caddy`. Acompanhe com `$compose logs -f caddy` até
   aparecer o certificado de `phzm.com.br`. Se ele chegou a subir antes do DNS e está esperando
   para tentar de novo, `$compose restart caddy` força a tentativa na hora.
10. `crontab /opt/phzm/deploy/oracle/crontab` e conferir com `crontab -l`. O cron entra por último
    porque o `auto-deploy.sh` roda `up -d` em todos os serviços e confere a saúde em
    `https://phzm.com.br`. Antes do DNS e do certificado, ele subiria o Caddy e marcaria o deploy
    como falho.
11. Conferir `/api/health`, o UptimeRobot, o primeiro ping do Healthchecks e um evento no Sentry.

## 12. Risco da Always Free ociosa

A Oracle pode recuperar instâncias Always Free com CPU, rede e memória baixas por 7 dias, e um
piloto com pouco tráfego se encaixa nisso.

Decisão: converter a conta para **Pay As You Go**, que mantém os recursos Always Free sem custo e
não sofre essa recuperação, com **alerta de orçamento de R$ 1** no painel de custos da Oracle. Até a
conversão, o UptimeRobot avisa e o backup no R2 permite recriar a VM (§11).

| Data da conversão | Alerta de orçamento criado | Quem |
| --- | --- | --- |
| | | |

## 13. Girar segredos

1. Gere o valor novo e rode no PowerShell
   `Get-Clipboard | ssh -i ~/.ssh/phzm_oracle ubuntu@<ip> /opt/phzm/deploy/oracle/set-secret.sh NOME`.
2. Confira o `/api/health`.
3. **Atualize a cópia do `.env` no cofre.**

A `PAYMENTS_ENCRYPTION_KEY` **não gira**: os campos cifrados (CPF, tokens do Mercado Pago) foram
gravados com ela, e trocar exige migrar os dados. Se vazar, registre aqui e planeje a migração.

## 14. Cartão recorrente

A assinatura pode ser paga no cartão pelo `/preapproval` do Mercado Pago **da plataforma** (nunca
pelo token do hotel). Desenho na spec da 6B, §5.1 a §5.4 e §5.10. A variável
`MP_PLATFORM_CARD_ENABLED=1` liga só a **ativação nova**: sync, webhook, varredura (a cada 30 min),
troca de plano e cancelamento rodam sempre que o MP da plataforma está configurado. Num incidente,
desligar a variável não faz o MP cobrar sem o app creditar.

Para consultar o banco nos passos abaixo:

```bash
$compose exec postgres psql -U postgres phzm
```

### 14.1 Estorno de cobrança em dobro

Quando acontece: o hotel pagou o mesmo período por Pix (ou confirmação manual) **e** no cartão. O
app estende o período duas vezes (o hotel não perde dias) e grava o alerta
`subscription.double_charge_possible`. Não há estorno por código: o admin faz pelo painel do MP.

1. **Achar o alerta e o hotel:**

   ```sql
   select created_at, tenant_id, action, entity_id, metadata
     from audit_log
    where action in ('subscription.double_charge_possible', 'subscription.card_late_payment',
                     'subscription.card_payment_reversed')
    order by created_at desc limit 20;
   ```

2. **Ver as cobranças do hotel** (o `provider_payment_id` é o id do pagamento no MP):

   ```sql
   select created_at, method, status, amount, period_start, period_end, provider_payment_id,
          reversal_status
     from subscription_payment
    where tenant_id = '<tenant_id>'
    order by created_at desc limit 10;
   ```

3. **Falar com o Dono.** Sem pedido de estorno, nada a fazer: os dias a mais ficam com o hotel.
   Anote na tabela abaixo.
4. **Estornar no painel do MP da plataforma** (conta da plataforma, não a do hotel): abrir o
   pagamento pelo `provider_payment_id` e devolver o valor inteiro. Prefira estornar a cobrança do
   cartão (`CARD_MP`): o webhook `payment` com `refunded` marca a linha, o histórico da página
   "Assinatura" mostra "Estornado" e fica o audit `subscription.card_payment_reversed`. O estorno
   de um Pix não muda nada no app.
5. **Se o Dono quer ficar só no Pix:** ele cancela em "Assinatura" ("Cancelar cobrança
   automática"), ou o admin cancela em `/admin/assinaturas` (mesmo botão). O período já pago
   continua.
6. **O período não volta sozinho** (spec §5.1: o admin decide). O padrão é manter os dias como
   cortesia. Se for preciso tirar um ciclo, faça com o Mantovani, numa transação, e anote aqui:

   ```sql
   begin;
   update subscription set current_period_end = current_period_end - interval '1 month'
    where tenant_id = '<tenant_id>';  -- '1 year' no plano anual
   select current_period_end from subscription where tenant_id = '<tenant_id>';
   commit;  -- ou rollback, se a data não bater
   ```

   O status do hotel é recalculado das datas pelo `billing.tick` da hora seguinte (minuto 15).

| Data | Hotel (tenant_id) | Pagamento estornado | Valor | Período ajustado? | Quem |
| --- | --- | --- | --- | --- | --- |
| | | | | | |

### 14.2 Ligar o cartão em produção

Na ordem, sem pular. Até o passo 4 o cartão fica desligado e a página "Assinatura" só oferece Pix.

1. **Aplicação de produção.** Na conta MP da plataforma: verificar os dados da conta, abrir a
   aplicação e "Ativar ambiente de produção" (setor, site `https://phzm.com.br`, aceites).
2. **Webhooks.** Em "Suas integrações → Webhooks" da aplicação: URL
   `https://phzm.com.br/api/webhooks/mercadopago/plataforma`, eventos "Pagamentos" e "Planos e
   assinaturas". O segredo é o mesmo `MP_PLATFORM_WEBHOOK_SECRET` do Pix da assinatura.
3. **Teste no sandbox** (antes de ligar; roteiro abaixo). Anote os resultados na tabela.
4. **Ligar:** `set-secret.sh MP_PLATFORM_CARD_ENABLED` com o valor `1` (reinicia web e worker).
   Atualize a cópia do `.env` no cofre (§2). Confira que "Pagar no cartão automaticamente"
   aparece na página "Assinatura" do Dono.
5. **Primeiro cartão real:** o próprio dono da Phzm (ou um hotel amigo) no plano mais barato.
   Confira a cobrança aprovada, o período estendido e o e-mail de pagamento confirmado; depois
   cancele.

**Roteiro do sandbox:**

- Duas contas de teste do Brasil (vendedora e compradora), a aplicação criada na vendedora, as
  credenciais de produção **dela** num ambiente de homologação (não no `phzm.com.br`), e cartão de
  teste com titular `APRO`.
- Ativar o cartão pela página "Assinatura" com a compradora; concluir o checkout e voltar.
- Conferir que chegou o webhook do preapproval e, na data da cobrança, o da cobrança
  (`audit_log`: `subscription.card_status_changed` e `subscription.paid`).
- Conferir o período estendido (`subscription.current_period_end`) e a linha `CARD_MP`.
- Repetir a ativação com uma compradora de **e-mail diferente** do informado no campo "E-mail da
  sua conta Mercado Pago" e ver o que o checkout faz.
- Estornar uma cobrança de teste no painel e ver o webhook `payment` com `refunded` marcar a linha
  `CARD_MP` ("Estornado" no histórico).
- Cancelar pela página e conferir `CANCELLED` no MP e no app.
- **`next_payment_date`** (spec 6B §5.1, o fim do período usa a data do MP quando plausível):
  1. criar o cartão com `start_date` "agora + 10 min" (hotel de teste em atraso) e só concluir o
     checkout no dia seguinte ou depois: anotar quando e quanto o MP cobra, e o `next_payment_date`
     do `GET /preapproval/{id}` logo depois da autorização. O MP cobra no `start_date` já passado ou
     reancora no dia da autorização? A recorrência seguinte fica no dia do `start_date` ou no da
     autorização?
  2. depois de uma cobrança aprovada, consultar o preapproval em seguida e de novo 1 h depois:
     quando o MP passa o `next_payment_date` para a recorrência seguinte (antes do webhook da
     cobrança, junto ou mais tarde)? Conferir `card_preapproval.next_payment_at` e o fim do período
     (`subscription.current_period_end` ≥ `next_payment_at` + 3 dias). Se o MP atualizar só depois
     do crédito, o fim fica primeiro no dia da cobrança seguinte e o sync seguinte (webhook do
     preapproval ou varredura, até 30 min) o estende: conferir o audit
     `subscription.card_period_extended` `{from, to, nextPaymentAt}` e o `period_end` da linha
     `CARD_MP`. Anotar quanto tempo o fim ficou no dia da cobrança.
  3. numa cobrança recusada (titular `OTHE`), anotar o `next_payment_date` durante o `recycling` e o
     que a página mostra ("O Mercado Pago está tentando cobrar de novo.").

| Item do sandbox | Resultado |
| --- | --- |
| Nome real do tópico do preapproval (esperado `subscription_preapproval`) | |
| Nome real do tópico da cobrança (esperado `subscription_authorized_payment`) | |
| O `notification_url` do `/preapproval` foi aceito? | |
| O `x-signature` de `subscription_preapproval` usa o id em minúsculas? | |
| O `payer_email` precisa ser o da conta MP do pagador? O que acontece quando difere? | |
| O estorno de teste chegou como `payment` `refunded` na linha `CARD_MP`? | |
| Com `start_date` já passado na autorização, o MP cobra quando e reancora a recorrência? | |
| Quando o `next_payment_date` muda depois de uma cobrança aprovada (e durante o `recycling`)? | |
| Se mudou depois do crédito, o `card_period_extended` veio e em quanto tempo? | |
| Data do teste e quem fez | |

Se o `payer_email` não precisar bater com a conta, o campo da ativação pode sair num PR seguinte.
Se algum tópico tiver outro nome, corrija o despacho em `src/modules/billing/platform-webhook.ts`
antes do passo 4.

## 15. Verificações manuais de produção

| Verificação | Data | Quem |
| --- | --- | --- |
| Derrubar o worker e receber o alerta do UptimeRobot | | |
| Rodar `backup.sh`, ver o arquivo no R2 e o ping no Healthchecks | | |
| `restore.sh` em `phzm_restore`, contagens certas e `decifra=ok` | | |
| Erro forçado no worker aparece no Sentry com `release` = commit | | |
| O mesmo depois de um `set-secret.sh` | | |
| Domínio verificado no Resend, SPF, DKIM e DMARC `none` | | |
| DMARC trocado para `quarantine` | | |
| Teste do cartão no sandbox (spec §5.10) | | |
