#!/usr/bin/env bash
# Instalación completa de AllFirstDiscovery en un servidor Ubuntu (Oracle Cloud Always Free, ARM o x86).
# Uso, desde la carpeta del proyecto:  bash deploy/oracle/setup.sh
set -euo pipefail

cd "$(dirname "$0")/../.."
ROOT="$(pwd)"
COMPOSE="sudo docker compose -f docker-compose.prod.yml"

say() { printf '\n\033[1;32m==> %s\033[0m\n' "$1"; }
warn() { printf '\033[1;33m%s\033[0m\n' "$1"; }

say "1/7 · Actualizando el sistema e instalando herramientas"
sudo apt-get update -y >/dev/null
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y curl ca-certificates openssl unzip iptables-persistent >/dev/null

say "2/7 · Instalando Docker"
if ! command -v docker >/dev/null 2>&1; then
  curl -fsSL https://get.docker.com | sudo sh
  sudo usermod -aG docker "$USER" || true
else
  echo "Docker ya está instalado."
fi
sudo systemctl enable --now docker >/dev/null

say "3/7 · Abriendo los puertos 80 y 443 en el firewall interno de Ubuntu"
# Las imágenes Ubuntu de Oracle traen una regla REJECT en iptables; hay que permitir 80/443 antes de ella.
for port in 80 443; do
  if ! sudo iptables -C INPUT -p tcp -m state --state NEW --dport "$port" -j ACCEPT 2>/dev/null; then
    line="$(sudo iptables -L INPUT --line-numbers | awk '/REJECT/ {print $1; exit}')"
    if [ -n "$line" ]; then
      sudo iptables -I INPUT "$line" -p tcp -m state --state NEW --dport "$port" -j ACCEPT
    else
      sudo iptables -A INPUT -p tcp -m state --state NEW --dport "$port" -j ACCEPT
    fi
  fi
done
sudo netfilter-persistent save >/dev/null
echo "Puertos 80 y 443 abiertos (recuerda abrirlos también en la Security List de Oracle)."

say "4/7 · Configurando el archivo .env"
if [ ! -f .env ]; then
  cp .env.example .env
  read -r -p "Pega tu API key de OpenAlex (https://openalex.org/settings/api): " OAKEY
  read -r -p "Tu correo (para Crossref): " MAIL
  read -r -p "Dominio (ej. allfirstdiscovery.duckdns.org). Déjalo vacío para usar solo la IP: " DOM
  set_env() { # set_env CLAVE valor
    if grep -q "^$1=" .env; then sed -i "s|^$1=.*|$1=$2|" .env; else echo "$1=$2" >> .env; fi
  }
  set_env OPENALEX_API_KEY "$OAKEY"
  set_env CROSSREF_MAILTO "$MAIL"
  set_env DOMAIN "$DOM"
  set_env POSTGRES_PASSWORD "$(openssl rand -hex 16)"
  set_env ADMIN_TOKEN "$(openssl rand -hex 24)"
  set_env CORS_ORIGIN "*"
  chmod 600 .env
  echo ".env creado. Puedes editarlo después con: nano .env"
else
  echo "Ya existe .env; se mantiene."
  grep -q '^POSTGRES_PASSWORD=.\+' .env || echo "POSTGRES_PASSWORD=$(openssl rand -hex 16)" >> .env
fi
if ! grep -q '^OPENALEX_API_KEY=.\+' .env; then
  warn "Aviso: OPENALEX_API_KEY está vacía. La ingesta no funcionará hasta que la agregues en .env y ejecutes: $COMPOSE up -d"
fi

say "5/7 · Construyendo y levantando los servicios (puede tardar unos minutos la primera vez)"
$COMPOSE up -d --build
echo -n "Esperando a que la app responda"
for i in $(seq 1 60); do
  if $COMPOSE exec -T app wget -qO- http://localhost:3000/api/health >/dev/null 2>&1; then echo " ✓"; break; fi
  echo -n "."; sleep 3
  if [ "$i" = 60 ]; then echo; warn "La app no respondió. Revisa: $COMPOSE logs app"; exit 1; fi
done

say "6/7 · Programando respaldos diarios de la base de datos (03:30 UTC, se guardan 7)"
echo "30 3 * * * root cd $ROOT && bash deploy/backup.sh >> $ROOT/backups.log 2>&1" | sudo tee /etc/cron.d/allfirstdiscovery-backup >/dev/null
sudo chmod 644 /etc/cron.d/allfirstdiscovery-backup

say "7/7 · Primera carga de papers (últimos 3 días)"
if grep -q '^OPENALEX_API_KEY=.\+' .env; then
  $COMPOSE exec -T app node src/cli.js ingest --days 3 || warn "La primera carga falló; revisa la API key y vuelve a ejecutar: $COMPOSE exec app node src/cli.js ingest --days 3"
else
  warn "Se omite la primera carga porque falta la API key."
fi

IP="$(curl -fsS https://api.ipify.org 2>/dev/null || hostname -I | awk '{print $1}')"
DOM="$(grep '^DOMAIN=' .env | cut -d= -f2-)"
say "Listo"
if [ -n "$DOM" ]; then
  echo "Abre: https://$DOM   (el certificado HTTPS puede tardar un minuto la primera vez)"
else
  echo "Abre: http://$IP"
fi
echo "La ingesta diaria corre sola a las 06:15 UTC (03:15 en Chile)."
echo "Comandos útiles: ver logs → $COMPOSE logs -f app · gasto OpenAlex → $COMPOSE exec app node src/cli.js usage"
