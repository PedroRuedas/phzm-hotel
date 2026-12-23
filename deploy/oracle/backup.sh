#!/usr/bin/env bash
# Backup diário do banco do piloto (cron às 03:30). Guarda 14 dias em /opt/phzm/backups.
# O dump é do schema inteiro, com os dados cifrados como estão (CPF, tokens): sem a
# PAYMENTS_ENCRYPTION_KEY do .env eles não se leem. Guarde uma cópia do .env fora do servidor.
set -euo pipefail
umask 077
# Diretórios novos nascem com 700; protege também os backups de instalações anteriores.
[ ! -d /opt/phzm/backups ] || chmod 700 /opt/phzm/backups

dir=/opt/phzm/backups
mkdir -p "$dir"
file="$dir/phzm-$(date +%F-%H%M).sql.gz"

docker compose -f /opt/phzm/deploy/oracle/docker-compose.yml exec -T postgres \
  pg_dump -U postgres -d phzm --no-owner | gzip -9 > "$file.tmp"
mv "$file.tmp" "$file"

find "$dir" -name 'phzm-*.sql.gz' -mtime +14 -delete
echo "backup ok: $file ($(du -h "$file" | cut -f1))"
