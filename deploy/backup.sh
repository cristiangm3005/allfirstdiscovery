#!/usr/bin/env bash
# Respaldo diario de la base de datos. Conserva los últimos 7.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p backups
file="backups/afd-$(date +%F).sql.gz"
docker compose -f docker-compose.prod.yml exec -T db pg_dump -U afd afd | gzip > "$file.tmp"
mv "$file.tmp" "$file"
ls -1t backups/afd-*.sql.gz | tail -n +8 | xargs -r rm --
echo "Respaldo listo: $file ($(du -h "$file" | cut -f1))"
