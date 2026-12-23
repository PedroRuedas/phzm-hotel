#!/usr/bin/env bash
# Restaura um backup num banco NOVO (`phzm_restore`) e confere o resultado. Nunca toca no `phzm`.
#
#   restore.sh <arquivo|r2:caminho> [chave-age]
#
#   restore.sh /opt/phzm/backups/phzm-2026-12-01-0330.sql.gz              (formato antigo)
#   restore.sh r2:phzm-backups/daily/phzm-2026-12-22-0330.dump.age ~/age.key
#   restore.sh /opt/phzm/backups/pre-deploy-phzm-2026-12-22-1405.dump      (dump do deploy)
#
# A chave privada do age vem do cofre, num arquivo passado como argumento; apague-o depois.
# A checagem imprime `tenants=<n> reservas=<n>` e `decifra=ok|falhou`: abre um campo cifrado com a
# PAYMENTS_ENCRYPTION_KEY (a do ambiente, se definida; senão a do .env da VM) sem mostrar o valor.
# Trocar o banco de produção pelo restaurado é passo manual do runbook.
set -euo pipefail

src="${1:?informe o arquivo ou r2:caminho do backup}"
key="${2:-}"
env_file=/opt/phzm/deploy/oracle/.env
rclone_conf=/opt/phzm/rclone.conf
compose="docker compose -f /opt/phzm/deploy/oracle/docker-compose.yml"
db=phzm_restore

die() {
  echo "restore: $*" >&2
  exit 1
}
# Lê uma chave do .env sem carregar (nem exportar) os outros segredos. Ausente → vazio.
env_get() { grep -m1 "^$1=" "$env_file" 2>/dev/null | cut -d= -f2- || true; }
# psql e pg_restore rodam no contêiner do Postgres: o host não tem cliente garantido.
psql_in() { $compose exec -T postgres psql -U postgres -v ON_ERROR_STOP=1 "$@"; }

tmpdir=$(mktemp -d /tmp/phzm-restore.XXXXXX)
trap 'rm -rf "$tmpdir"' EXIT

if [[ "$src" == r2:* ]]; then
  [ -f "$rclone_conf" ] || die "sem $rclone_conf para baixar do R2"
  downloaded="$tmpdir/$(basename "$src")"
  rclone --config "$rclone_conf" copyto "$src" "$downloaded"
  src="$downloaded"
fi
[ -f "$src" ] || die "arquivo não encontrado: $src"

case "$src" in
  *.sql.gz) kind=sql ;;
  *.dump.age)
    kind=age
    [ -n "$key" ] && [ -f "$key" ] || die "informe o arquivo da chave privada do age (2º argumento)"
    command -v age > /dev/null || die "age não instalado (sudo apt install age)"
    ;;
  *.dump) kind=dump ;;
  *) die "formato desconhecido (esperado .sql.gz, .dump.age ou .dump): $src" ;;
esac

exists=$(psql_in -d postgres -tAc "select 1 from pg_database where datname = '$db'")
if [ -n "$exists" ]; then
  die "o banco $db já existe. Apague à mão antes: $compose exec -T postgres dropdb -U postgres $db"
fi
psql_in -d postgres -qc "create database $db"
echo "restore: restaurando $(basename "$src") em $db"

# Erros pontuais (ex.: comentário do schema public) não param a restauração: a checagem decide.
case "$kind" in
  sql)
    gunzip -c "$src" | $compose exec -T postgres psql -U postgres -d "$db" -q > /dev/null ||
      echo "restore: aviso: o psql terminou com erros (veja acima)"
    ;;
  age)
    age -d -i "$key" "$src" |
      $compose exec -T postgres pg_restore --no-owner -U postgres -d "$db" ||
      echo "restore: aviso: o pg_restore terminou com erros (veja acima)"
    ;;
  dump)
    $compose exec -T postgres pg_restore --no-owner -U postgres -d "$db" < "$src" ||
      echo "restore: aviso: o pg_restore terminou com erros (veja acima)"
    ;;
esac

tenants=$(psql_in -d "$db" -tAc "select count(*) from tenant")
reservas=$(psql_in -d "$db" -tAc "select count(*) from reservation")
echo "tenants=$tenants reservas=$reservas"

# Um valor cifrado qualquer (CPF da cobrança ou token do Mercado Pago). Fica só na variável.
sealed=$(psql_in -d "$db" -tAc "
  select v from (
    select billing_document_enc as v from subscription where billing_document_enc is not null
    union all
    select access_token_enc from mp_connection
  ) s limit 1")

# Mesmo formato de src/server/security/secrets.ts (a imagem runtime não leva src/):
# AES-256-GCM, base64 de iv(12) | tag(16) | corpo. Só imprime ok ou falhou.
decrypt_js='
const crypto = require("node:crypto");
let input = "";
process.stdin.on("data", (chunk) => (input += chunk));
process.stdin.on("end", () => {
  try {
    const key = Buffer.from((process.env.PAYMENTS_ENCRYPTION_KEY || "").trim(), "base64");
    if (key.length !== 32) throw new Error();
    const raw = Buffer.from(input.trim(), "base64");
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    decipher.update(raw.subarray(28));
    decipher.final();
    console.log("ok");
  } catch {
    console.log("falhou");
  }
});'

if [ -z "$sealed" ]; then
  echo "decifra=sem-dado (nenhum campo cifrado no backup para conferir)"
else
  # A chave vai por variável de ambiente (nunca no argv, que aparece no `ps`) e o valor por stdin.
  PAYMENTS_ENCRYPTION_KEY="${PAYMENTS_ENCRYPTION_KEY:-$(env_get PAYMENTS_ENCRYPTION_KEY)}"
  export PAYMENTS_ENCRYPTION_KEY
  result=$(printf %s "$sealed" |
    docker run --rm -i -e PAYMENTS_ENCRYPTION_KEY node:24-slim node -e "$decrypt_js") ||
    result=falhou
  [ "$result" = ok ] || result=falhou
  echo "decifra=$result"
fi

echo "restore: pronto. Para apagar: $compose exec -T postgres dropdb -U postgres $db"
