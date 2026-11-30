#!/usr/bin/env bash
# Revisa la sesión de WhatsApp en WAHA y, solo si no existe, la crea. Nunca reinicia ni reemplaza una existente.
#   bash waha-sesion.sh
# Las llamadas a WAHA salen desde el contenedor de la API (ya tiene WAHA_URL y WAHA_API_KEY): no se imprime ninguna clave.
set -euo pipefail
cd "$(dirname "$0")"
[ -f .env ] || { echo "No existe .env: ejecuta primero instalar.sh"; exit 1; }
WAHA_HOST=$(grep '^WAHA_HOST=' .env | cut -d= -f2-)
# waha MÉTODO RUTA [CUERPO] -> imprime "CÓDIGO CUERPO"; código 0 si WAHA no responde
waha() {
  sudo docker compose --env-file .env exec -T api node -e '
    const [method, route, body] = process.argv.slice(1);
    fetch(process.env.WAHA_URL + route, { method, headers: { "X-Api-Key": process.env.WAHA_API_KEY, "Content-Type": "application/json" }, body: body || undefined, signal: AbortSignal.timeout(8000) })
      .then(async r => console.log(r.status + " " + await r.text()))
      .catch(() => console.log("0 "));
  ' "$@" 2>/dev/null || echo "0 "
}
echo "Esperando a WAHA..."
for _ in $(seq 1 30); do
  [ "$(waha GET '/api/sessions?all=true' | cut -d' ' -f1)" = "200" ] && break
  sleep 3
done
LIST=$(waha GET '/api/sessions?all=true')
[ "${LIST%% *}" = "200" ] || { echo "WAHA no responde. Revisa: sudo docker compose logs --tail=80 waha"; exit 1; }
if echo "$LIST" | grep -q '"name":"default"'; then
  echo "La sesión 'default' ya existe. No se crea ni se reinicia."
else
  echo "Creando la sesión 'default' (motor NOWEB, con store para resolver @lid)..."
  waha POST /api/sessions '{"name":"default","start":true,"config":{"noweb":{"store":{"enabled":true,"fullSync":false}}}}' >/dev/null
  sleep 5
fi
STATUS=$(waha GET /api/sessions/default | grep -o '"status":"[A-Z_]*"' | head -1 | cut -d'"' -f4 || true)
echo "Estado de la sesión: ${STATUS:-desconocido}"
case "${STATUS:-}" in
  WORKING) echo "El número ya está vinculado y WhatsApp está funcionando." ;;
  SCAN_QR_CODE|STARTING|STOPPED|"")
    cat <<MSG

Falta vincular el número (una sola vez):
  1. Abre https://$WAHA_HOST/dashboard  (usuario y contraseña: WAHA_DASHBOARD_USERNAME y WAHA_DASHBOARD_PASSWORD de .env).
  2. En la sesión 'default' pulsa Start si hace falta y escanea el QR desde WhatsApp en el celular del negocio:
     Ajustes > Dispositivos vinculados > Vincular un dispositivo.
  3. Vuelve a ejecutar este script: debe decir WORKING.
MSG
  ;;
  *) echo "Estado inesperado. Revisa: sudo docker compose logs --tail=80 waha" ;;
esac
