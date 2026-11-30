#!/usr/bin/env bash
# Instala RETEQUE-OS en una VPS Ubuntu 24.04 (por ejemplo EC2 t3.small) y lo deja en marcha.
#   curl -fsSL https://raw.githubusercontent.com/miltom123/RETEQUE-OS/main/deploy/aws/instalar.sh -o instalar.sh
#   bash instalar.sh
# Pide las contraseñas y claves sin mostrarlas en pantalla y las guarda solo en deploy/aws/.env (permiso 600).
# Se puede volver a ejecutar: actualiza el código y conserva el .env y los datos.
set -euo pipefail

REPO_URL="https://github.com/miltom123/RETEQUE-OS.git"
BRANCH="${RTQ_BRANCH:-main}"
DIR="/opt/reteque-os"
ENV_FILE="$DIR/deploy/aws/.env"

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
ask_secret() { # nombre, pregunta, mínimo de caracteres (0 = opcional)
  local name="$1" question="$2" min="$3" value=""
  while true; do
    read -rsp "$question: " value; echo
    if [ "$min" -eq 0 ] || [ "${#value}" -ge "$min" ]; then break; fi
    echo "Debe tener al menos $min caracteres."
  done
  printf '%s=%s\n' "$name" "$value" >> "$ENV_FILE"
}
random() { openssl rand -hex "$1"; }

say "1/6 Memoria de intercambio (2 GB) para que n8n no se quede sin memoria"
if ! swapon --show | grep -q '/swapfile'; then
  sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile >/dev/null && sudo swapon /swapfile
  grep -q '/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
fi

say "2/6 Docker y git (paquetes oficiales de Ubuntu)"
sudo apt-get update -qq
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq docker.io docker-compose-v2 git openssl curl >/dev/null
sudo systemctl enable --now docker >/dev/null

say "3/6 Código de RETEQUE-OS en $DIR"
if [ -d "$DIR/.git" ]; then
  sudo git -C "$DIR" fetch --depth 1 origin "$BRANCH" && sudo git -C "$DIR" checkout -q -B "$BRANCH" FETCH_HEAD
else
  sudo git clone --depth 1 -b "$BRANCH" "$REPO_URL" "$DIR"
fi
sudo chown -R "$USER":"$USER" "$DIR"

say "4/6 Dirección pública"
TOKEN=$(curl -s -X PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' || true)
IP=$(curl -s -H "X-aws-ec2-metadata-token: $TOKEN" http://169.254.169.254/latest/meta-data/public-ipv4 || true)
[ -n "$IP" ] || IP=$(curl -s https://checkip.amazonaws.com | tr -d '[:space:]')
DASHED=${IP//./-}
echo "IP pública: $IP"

if [ ! -f "$ENV_FILE" ]; then
  say "5/6 Configuración (las claves no se muestran mientras las escribes)"
  umask 077
  : > "$ENV_FILE"
  read -rp "Dominio para la API [api.$DASHED.sslip.io]: " API_HOST; API_HOST=${API_HOST:-api.$DASHED.sslip.io}
  read -rp "Dominio para n8n [n8n.$DASHED.sslip.io]: " N8N_HOST; N8N_HOST=${N8N_HOST:-n8n.$DASHED.sslip.io}
  {
    echo "API_HOST=$API_HOST"
    echo "N8N_HOST=$N8N_HOST"
    echo "RTQ_N8N_TOKEN=$(random 24)"
    echo "RTQ_SECRET=$(random 32)"
    echo "N8N_ENCRYPTION_KEY=$(random 24)"
    echo "META_WEBHOOK_VERIFY_TOKEN=$(random 16)"
  } >> "$ENV_FILE"
  ask_secret RTQ_ADMIN_PASSWORD "Contraseña para el usuario administrador del panel (8+)" 8
  ask_secret RTQ_CAJA_PASSWORD "Contraseña para el usuario caja (8+)" 8
  echo "Meta (WhatsApp). Si aún no las tienes, deja vacío y luego usa configurar.sh."
  ask_secret META_APP_SECRET "App Secret de la app de Meta" 0
  ask_secret META_ACCESS_TOKEN "Token de acceso de Meta (temporal o permanente)" 0
  read -rp "Phone number ID de WhatsApp (no es el número): " PHONE_ID
  echo "META_PHONE_NUMBER_ID=$PHONE_ID" >> "$ENV_FILE"
  read -rp "¿Usar Supabase como base de datos? (s/N): " USE_PG
  if [[ "${USE_PG,,}" == s* ]]; then
    echo "RTQ_STORAGE=postgres" >> "$ENV_FILE"
    read -rp "URL del proyecto de Supabase: " SB_URL
    echo "SUPABASE_URL=$SB_URL" >> "$ENV_FILE"
    ask_secret SUPABASE_SECRET_KEY "Clave secreta de Supabase (sb_secret_...)" 20
  fi
  chmod 600 "$ENV_FILE"
else
  say "5/6 Se conserva la configuración existente ($ENV_FILE)"
fi

say "6/6 Levantando API, n8n y Caddy"
cd "$DIR/deploy/aws"
sudo docker compose --env-file .env up -d --build
# Los flujos se importan desactivados; se activan en el editor de n8n
sleep 8
for wf in /workflows/whatsapp-pedidos.workflow.json /workflows/despacho-motorizado.workflow.json; do
  sudo docker compose exec -T n8n n8n import:workflow --input="$wf" >/dev/null 2>&1 && echo "Flujo importado: $(basename "$wf")" || echo "Aviso: no se pudo importar $(basename "$wf") (se puede importar a mano en n8n)"
done

API_HOST=$(grep '^API_HOST=' .env | cut -d= -f2)
N8N_HOST=$(grep '^N8N_HOST=' .env | cut -d= -f2)
VERIFY=$(grep '^META_WEBHOOK_VERIFY_TOKEN=' .env | cut -d= -f2)
cat <<EOF

Listo. En unos segundos Caddy obtiene los certificados HTTPS.
  API:            https://$API_HOST   (panel en https://$API_HOST/admin)
  Webhook Meta:   https://$API_HOST/webhooks/whatsapp
  Verify token:   $VERIFY   (cópialo en Meta → WhatsApp → Configuration → Webhook)
  Editor n8n:     https://$N8N_HOST   (crea el usuario dueño en la primera visita y activa los flujos)

Para cambiar una clave después (por ejemplo el token de Meta de la mañana):
  bash $DIR/deploy/aws/configurar.sh META_ACCESS_TOKEN
EOF
