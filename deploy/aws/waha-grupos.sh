#!/usr/bin/env bash
# Grupos de WhatsApp de la cuenta vinculada en WAHA: sirve para encontrar el id (…@g.us) del grupo de motorizados
# y dejarlo como destino del despacho sin copiarlo a mano.
#   bash waha-grupos.sh                       lista nombre, id, miembros y quién puede enviar (* = destino actual)
#   bash waha-grupos.sh "Grupo de deliverys"  además guarda ese grupo en WAHA_GROUP_CHAT_ID y recrea la API
# Las llamadas salen desde el contenedor de la API: no se imprime ninguna clave.
set -euo pipefail
cd "$(dirname "$0")"
[ -f .env ] || { echo "No existe .env: ejecuta primero instalar.sh"; exit 1; }
LIST=$(sudo docker compose --env-file .env exec -T api node -e '
  const session = process.env.WAHA_SESSION || "default";
  fetch(process.env.WAHA_URL + "/api/" + session + "/groups", { headers: { "X-Api-Key": process.env.WAHA_API_KEY }, signal: AbortSignal.timeout(15000) })
    .then(r => r.json()).then(data => {
      for (const g of Array.isArray(data) ? data : Object.values(data || {})) {
        const id = (g.id && g.id._serialized) || g.id || g.JID || "";
        const name = String(g.subject || g.name || g.Name || "").replace(/[\t\n]/g, " ");
        const members = (g.participants || g.Participants || []).length;
        if (/@g\.us$/.test(id)) console.log([id, members, g.announce === true ? "solo administradores" : "todos", name].join("\t"));
      }
    }).catch(() => process.exit(1));
' 2>/dev/null) || { echo "WAHA no respondió. Revisa la sesión con: bash waha-sesion.sh"; exit 1; }
[ -n "$LIST" ] || { echo "La cuenta vinculada no está en ningún grupo."; exit 1; }
CURRENT=$(grep '^WAHA_GROUP_CHAT_ID=' .env | cut -d= -f2- || true)
echo "Grupos de la cuenta vinculada (* = destino actual del despacho):"
echo "$LIST" | while IFS=$'\t' read -r id members who name; do
  mark=" "; [ "$id" = "$CURRENT" ] && mark="*"
  echo " $mark $name | $id | $members miembros | envían: $who"
done
[ -n "${1:-}" ] || exit 0
MATCH=$(echo "$LIST" | awk -F'\t' -v name="$1" '$4 == name')
COUNT=$(echo "$MATCH" | grep -c . || true)
# Con cero o varios grupos de ese nombre no se adivina: el destino no cambia
[ "$COUNT" = "1" ] || { echo "Hay $COUNT grupos llamados \"$1\": el destino no cambia."; exit 1; }
ID=$(echo "$MATCH" | cut -f1)
printf '%s\n' "$ID" | bash configurar.sh WAHA_GROUP_CHAT_ID
echo "Destino del despacho: \"$1\" ($ID)"
