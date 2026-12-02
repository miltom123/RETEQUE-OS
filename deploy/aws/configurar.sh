#!/usr/bin/env bash
# Cambia una variable de deploy/aws/.env sin mostrarla y vuelve a levantar los servicios.
#   bash configurar.sh WAHA_DASHBOARD_PASSWORD
set -euo pipefail
cd "$(dirname "$0")"
NAME="${1:-}"
[[ "$NAME" =~ ^[A-Z][A-Z0-9_]{2,40}$ ]] || { echo "Uso: bash configurar.sh NOMBRE_DE_VARIABLE"; exit 1; }
[ -f .env ] || { echo "No existe .env: ejecuta primero instalar.sh"; exit 1; }
read -rsp "Nuevo valor para $NAME (no se muestra): " VALUE; echo
umask 077
grep -v "^$NAME=" .env > .env.tmp || true
printf '%s=%s\n' "$NAME" "$VALUE" >> .env.tmp
mv .env.tmp .env && chmod 600 .env
# Docker solo recrea los servicios cuyo valor cambió
sudo docker compose --env-file .env up -d
echo "$NAME actualizado."
