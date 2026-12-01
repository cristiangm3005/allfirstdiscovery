#!/usr/bin/env bash
# Aplica una versión nueva del código (después de subir y descomprimir el nuevo zip encima).
set -euo pipefail
cd "$(dirname "$0")/.."
bash deploy/backup.sh || echo "Aviso: no se pudo respaldar antes de actualizar."
docker compose -f docker-compose.prod.yml up -d --build
docker image prune -f >/dev/null
echo "Actualización aplicada."
