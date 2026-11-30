#!/usr/bin/env bash
# Prueba la clave de DeepSeek desde el contenedor de la API (no imprime la clave).
#   bash ia-probar.sh
set -euo pipefail
cd "$(dirname "$0")"
sudo docker compose --env-file .env exec -T api node tools/ai-probar.js
