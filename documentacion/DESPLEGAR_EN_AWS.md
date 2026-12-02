# Desplegar RETEQUE-OS en AWS (EC2)

Un solo servidor con Docker: la **API** (tienda, panel y webhook de WhatsApp), **n8n**, **WAHA** (WhatsApp) y **Caddy**, que pone HTTPS automático. La tienda y el panel siguen en Vercel; solo cambia a dónde apunta `/api`.

```mermaid
flowchart LR
    V[Vercel: tienda y panel] -->|/api/*| C
    subgraph EC2[EC2 t3.small · Docker Compose]
      C[Caddy :443] --> A[API :3000]
      C --> N[n8n :5678]
      C --> W[WAHA :3000 · /dashboard]
      W -->|"/webhooks/waha (HMAC)"| A
      A -->|/api/sendText| W
      A <-->|red interna| N
    end
    W <--> WA[(WhatsApp)]
    A <--> S[(Supabase, opcional)]
```

Costo: un `t3.small` encendido consume unos US$ 20 al mes (servidor, disco de 20 GB y dirección IPv4 pública). Apagado cuesta unos US$ 5 al mes (disco y dirección). Los datos y la sesión de WhatsApp quedan en el disco.

## 1. Lanzar la instancia (consola de AWS)

EC2 → **Launch instance** (en la región asignada a la cuenta):

| Campo | Valor |
|---|---|
| Nombre | `reteque-os` |
| Imagen | **Ubuntu Server 24.04 LTS** (64-bit x86) |
| Tipo | **t3.small** (2 vCPU, 2 GB) |
| Par de claves | "Proceed without a key pair" (se entra con EC2 Instance Connect desde el navegador) |
| Red | Grupo de seguridad con **SSH (22)**, **HTTP (80)** y **HTTPS (443)** desde cualquier lugar |
| Almacenamiento | 20 GB gp3 |

Después de lanzarla: Elastic IPs → **Allocate** → **Associate** a la instancia. Así la IP (y las direcciones `sslip.io`) no cambian si se reinicia.

## 2. Instalar

Instancia → **Connect** → **EC2 Instance Connect** → Connect. En la terminal del navegador:

```bash
curl -fsSL https://raw.githubusercontent.com/miltom123/RETEQUE-OS/main/deploy/aws/instalar.sh -o instalar.sh
bash instalar.sh
```

(Mientras el kit de AWS no esté en `main`, usar la rama `despliegue-aws` en la URL y ejecutar `RTQ_BRANCH=despliegue-aws bash instalar.sh`.)

El script instala Docker, descarga el código, genera las claves internas, **pregunta tres contraseñas** (panel `administrador`, panel `caja` y panel de WAHA; no se ven al escribirlas), levanta todo, importa los flujos de n8n y crea la sesión de WhatsApp si no existe. Al final muestra la dirección de la API, de n8n y del panel de WAHA.

## 3. Vincular el número de WhatsApp

Una sola vez, con el celular del negocio. Los pasos están en `WHATSAPP_N8N_PUESTA_EN_MARCHA.md`, sección 2: abrir `https://<WAHA_HOST>/dashboard`, escanear el QR y comprobar con `bash /opt/reteque-os/deploy/aws/waha-sesion.sh` que el estado sea `WORKING`.

## 4. n8n

Abrir el editor de n8n, crear el usuario dueño y **activar** "RETEQUE-OS · Pedidos por WhatsApp" (y el de despacho si se usa).

## 5. Apuntar la tienda y el panel a AWS

En `web/vercel.json` y `app/vercel.json`, cambiar el destino de `/api/:path*` de `https://reteque-os.onrender.com` a `https://<api>`. Al subirlo, Vercel redespliega.

## Mantenimiento

| Tarea | Comando (en el servidor) |
|---|---|
| Ver si todo corre | `cd /opt/reteque-os/deploy/aws && sudo docker compose ps` |
| Estado de WhatsApp | `bash waha-sesion.sh` |
| Ver registros | `sudo docker compose logs -f api` (o `waha`, `n8n`) |
| Actualizar al último código | `bash ~/instalar.sh` (conserva `.env`, datos y la sesión de WhatsApp) |
| Cambiar una clave | `bash /opt/reteque-os/deploy/aws/configurar.sh NOMBRE` |

## Lo que hay que saber

- Con `RTQ_STORAGE` vacío los datos quedan en archivos dentro del volumen `api-data`: sobreviven a reinicios, pero no hay respaldo automático. Con Supabase quedan en la base.
- La sesión de WhatsApp vive en el volumen `waha-sessions`. Borrarlo obliga a escanear el QR de nuevo.
- `sslip.io` convierte la IP en un nombre para que Let's Encrypt dé el certificado. Para producción conviene un dominio propio: cambiar `API_HOST`, `N8N_HOST` y `WAHA_HOST` en `.env` y volver a ejecutar `instalar.sh`.
- WAHA usa el protocolo de WhatsApp Web, no la API oficial: el número puede bloquearse si se abusa. El sistema solo responde a quien escribe primero.
