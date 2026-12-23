#!/usr/bin/env bash
# Uso: ./set-secret.sh NOME_DA_VARIAVEL  — pede o valor escondido, grava no .env e reinicia o site.
set -euo pipefail
umask 077
cd "$(dirname "$0")"
name="${1:?informe o nome, ex.: RESEND_API_KEY}"
[[ "$name" =~ ^[A-Z_][A-Z0-9_]*$ ]] || { echo "Nome de variável inválido."; exit 1; }
read -rsp "Cole o valor de $name e aperte Enter (não aparece na tela): " value; echo
value=$(printf %s "$value" | tr -d "\r\n\t \357\273\277")
[ -n "$value" ] || { echo "Valor vazio, nada alterado."; exit 1; }
tmp=$(mktemp ./.env.tmp.XXXXXX)
trap 'rm -f "$tmp"' EXIT
awk -v name="$name" 'index($0, name "=") != 1' .env > "$tmp"
printf "%s=%s\n" "$name" "$value" >> "$tmp"
mv -f "$tmp" .env
sg docker -c "docker compose up -d web worker" >/dev/null 2>&1
echo "$name gravada e site reiniciado."
