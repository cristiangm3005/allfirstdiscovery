#!/usr/bin/env bash
# Restaura un respaldo: bash deploy/restore.sh backups/afd-AAAA-MM-DD.sql.gz
set -euo pipefail
cd "$(dirname "$0")/.."
file="${1:?Indica el archivo de respaldo, por ejemplo backups/afd-2026-11-27.sql.gz}"
read -r -p "Esto reemplaza la base de datos actual por $file. ¿Continuar? (escribe SI) " ok
[ "$ok" = "SI" ] || { echo "Cancelado."; exit 1; }
docker compose -f docker-compose.prod.yml exec -T db psql -U afd -d postgres -c "drop database if exists afd with (force);" -c "create database afd;"
gunzip -c "$file" | docker compose -f docker-compose.prod.yml exec -T db psql -U afd -d afd -q
docker compose -f docker-compose.prod.yml restart app
echo "Base restaurada desde $file"
