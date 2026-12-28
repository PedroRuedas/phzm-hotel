#!/usr/bin/env bash
# Deploy automático do piloto (cron a cada 5 minutos). Busca a `main` do GitHub e, se ela mudou
# e o CI daquele commit passou, faz backup do banco, atualiza o código e reconstrói a stack.
# Se o site não voltar saudável, volta para o commit anterior. Log: /opt/phzm/deploy.log.
# Heartbeat (HC_DEPLOY_URL no .env): ping quando o deploy termina saudável e `/fail` quando o
# backup do deploy falha, no rollback ou com o site fora depois de voltar. Sem a chave, não pinga.
# O commit vai para a imagem (GIT_SHA → `release` do Sentry) só no `up --build`.
# Nada de segredo aqui: o repositório é público e o .env (git-ignored) fica intocado.
set -euo pipefail

app=/opt/phzm
repo=PedroRuedas/phzm-hotel
compose="docker compose -f $app/deploy/oracle/docker-compose.yml"
log() { echo "$(date '+%F %T') $*"; }
# Lê uma chave do .env sem carregar (nem exportar) os outros segredos. Ausente → vazio.
env_get() { grep -m1 "^$1=" "$app/deploy/oracle/.env" 2>/dev/null | cut -d= -f2- || true; }
ping_hc() {
  local url
  url=$(env_get HC_DEPLOY_URL)
  [ -n "$url" ] || return 0
  curl -fsS -m 10 --retry 3 "$url$1" > /dev/null || log "aviso: o ping do Healthchecks falhou"
}

exec 9>"$app/.deploy.lock"
flock -n 9 || exit 0
cd "$app"

git fetch -q origin main
current=$(git rev-parse HEAD)
target=$(git rev-parse origin/main)
[ "$current" = "$target" ] && exit 0
# Um commit que já falhou não é tentado de novo: espera o próximo da main.
[ "$(cat "$app/deploy-failed" 2>/dev/null)" = "$target" ] && exit 0

# Só o CI do push na main vale (o de PR roda sobre outro commit de merge).
ci=$(curl -fsS "https://api.github.com/repos/$repo/actions/runs?head_sha=$target&event=push&per_page=20" |
  python3 -c 'import json,sys
runs=[r for r in json.load(sys.stdin)["workflow_runs"] if r["name"]=="CI"]
print(runs[0]["status"]+":"+str(runs[0]["conclusion"]) if runs else "none")')
case "$ci" in
  completed:success) ;;
  completed:*) log "pulando ${target:0:7}: CI $ci"; exit 0 ;;
  *) exit 0 ;; # CI ainda rodando (ou não começou): tenta no próximo ciclo
esac

log "deploy ${current:0:7} -> ${target:0:7}"
if ! bash "$app/deploy/oracle/backup.sh" --pre-deploy; then
  log "FALHOU o backup do deploy; ${target:0:7} fica para o próximo ciclo"
  ping_hc /fail
  exit 1
fi
git reset -q --hard "$target"

healthy() {
  local domain
  domain=$(awk '/^SITE_DOMAIN=/ { sub(/^SITE_DOMAIN=/, ""); value=$0 } END { print value }' "$app/deploy/oracle/.env" 2>/dev/null) || domain=
  domain=${domain:-phzm.com.br}
  for _ in $(seq 1 30); do
    curl -fsS "https://$domain/api/health" 2>/dev/null | grep -q '"db":"up"' && return 0
    sleep 10
  done
  return 1
}

if GIT_SHA="$(git rev-parse HEAD)" $compose up -d --build --remove-orphans && healthy; then
  log "ok ${target:0:7}"
  ping_hc ""
  docker image prune -f >/dev/null
  docker builder prune -f --filter until=72h >/dev/null
else
  log "FALHOU ${target:0:7}; voltando para ${current:0:7}"
  echo "$target" > "$app/deploy-failed"
  # Pinga antes de voltar: se o `up` do rollback também falhar, o set -e sai daqui sem avisar.
  ping_hc /fail
  git reset -q --hard "$current"
  GIT_SHA="$(git rev-parse HEAD)" $compose up -d --build --remove-orphans
  healthy && log "voltou para ${current:0:7}" || log "ATENÇÃO: site fora do ar após voltar"
  exit 1
fi
