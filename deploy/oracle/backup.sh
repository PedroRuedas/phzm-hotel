#!/usr/bin/env bash
# Backup do banco do piloto. Dois modos:
#   backup.sh --pre-deploy   chamado pelo auto-deploy.sh: só o dump local `pre-deploy-phzm-*.dump`,
#                            guardado 3 dias, sem envio e sem ping.
#   backup.sh                cron das 03:30: dump → cifra com `age` (chave pública) → cópia no R2
#                            (`daily/`, e `monthly/` no dia 1) → ping no Healthchecks.
# Só a falha do pg_dump sai com erro. Falha do age ou do rclone (ou falta de configuração) fica no
# log, pinga `/fail` e sai 0: o dump local existe e uma instabilidade do R2 não trava o deploy.
# Os campos cifrados do banco (CPF, tokens) só se leem com a PAYMENTS_ENCRYPTION_KEY do .env: a
# cópia do .env fica no cofre, junto com a chave privada do age (que nunca fica na VM).
set -euo pipefail
umask 077
# Diretórios novos nascem com 700; protege também os backups de instalações anteriores.
[ ! -d /opt/phzm/backups ] || chmod 700 /opt/phzm/backups

dir=/opt/phzm/backups
env_file=/opt/phzm/deploy/oracle/.env
rclone_conf=/opt/phzm/rclone.conf
compose="docker compose -f /opt/phzm/deploy/oracle/docker-compose.yml"
stamp=$(date +%F-%H%M)

log() { echo "$(date '+%F %T') backup: $*"; }
# Lê uma chave do .env sem carregar (nem exportar) os outros segredos. Ausente → vazio.
env_get() { grep -m1 "^$1=" "$env_file" 2>/dev/null | cut -d= -f2- || true; }

mkdir -p "$dir"

if [ "${1:-}" = "--pre-deploy" ]; then
  file="$dir/pre-deploy-phzm-$stamp.dump"
  if ! $compose exec -T postgres pg_dump -U postgres -d phzm -Fc > "$file.tmp"; then
    rm -f "$file.tmp"
    log "FALHOU o pg_dump do pre-deploy"
    exit 1
  fi
  mv "$file.tmp" "$file"
  find "$dir" -name 'pre-deploy-phzm-*.dump' -mtime +3 -delete
  log "ok pre-deploy: $file ($(du -h "$file" | cut -f1))"
  exit 0
fi

hc=$(env_get HC_BACKUP_URL)
recipient=$(env_get BACKUP_AGE_RECIPIENT)
problems=()

ping_hc() {
  [ -n "$hc" ] || return 0
  curl -fsS -m 10 --retry 3 "$hc$1" > /dev/null || log "aviso: o ping do Healthchecks falhou"
}

raw="$dir/phzm-$stamp.dump"
if ! $compose exec -T postgres pg_dump -U postgres -d phzm -Fc > "$raw.tmp"; then
  rm -f "$raw.tmp"
  log "FALHOU o pg_dump"
  ping_hc /fail
  exit 1
fi
mv "$raw.tmp" "$raw"
file="$raw"

# Cifra com a chave pública. Sem recipient ou sem age, o dump fica local e sem cifra (como antes).
if [ -z "$recipient" ]; then
  problems+=("sem BACKUP_AGE_RECIPIENT no .env: dump local sem cifra e sem envio ao R2")
elif ! command -v age > /dev/null; then
  problems+=("age não instalado: dump local sem cifra e sem envio ao R2")
elif age -r "$recipient" -o "$raw.age.tmp" "$raw"; then
  mv "$raw.age.tmp" "$raw.age"
  rm -f "$raw"
  file="$raw.age"
else
  rm -f "$raw.age.tmp"
  problems+=("o age falhou: dump local sem cifra e sem envio ao R2")
fi

# Só o arquivo cifrado sai da VM.
if [ "$file" = "$raw.age" ]; then
  if ! command -v rclone > /dev/null || [ ! -f "$rclone_conf" ]; then
    problems+=("rclone não configurado ($rclone_conf): backup só local")
  else
    rc="rclone --config $rclone_conf"
    $rc copy "$file" r2:phzm-backups/daily/ || problems+=("o envio ao R2 (daily) falhou")
    if [ "$(date +%d)" = "01" ]; then
      $rc copy "$file" r2:phzm-backups/monthly/ || problems+=("o envio ao R2 (monthly) falhou")
    fi
    # Retenção remota: 30 diários e 12 mensais.
    $rc delete --min-age 30d r2:phzm-backups/daily/ || problems+=("a limpeza do R2 (daily) falhou")
    $rc delete --min-age 365d r2:phzm-backups/monthly/ ||
      problems+=("a limpeza do R2 (monthly) falhou")
  fi
fi

# Retenção local: 14 dias para os diários (antigos .sql.gz, .dump sem cifra e .dump.age), 3 para
# os do deploy.
find "$dir" \( -name 'phzm-*.sql.gz' -o -name 'phzm-*.dump' -o -name 'phzm-*.dump.age' \) \
  -mtime +14 -delete
find "$dir" -name 'pre-deploy-phzm-*.dump' -mtime +3 -delete

if [ ${#problems[@]} -eq 0 ]; then
  log "ok: $file ($(du -h "$file" | cut -f1)), enviado ao R2"
  ping_hc ""
else
  for problem in "${problems[@]}"; do log "ATENÇÃO: $problem"; done
  log "dump local: $file ($(du -h "$file" | cut -f1))"
  ping_hc /fail
fi
exit 0
