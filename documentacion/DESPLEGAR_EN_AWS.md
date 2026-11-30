# Desplegar RETEQUE-OS en AWS (EC2)

Un solo servidor con Docker: la **API** (tienda, panel y webhook de WhatsApp), **n8n** y **Caddy**, que pone HTTPS automático. La tienda y el panel siguen en Vercel; solo cambia a dónde apunta `/api`.

```mermaid
flowchart LR
    V[Vercel: tienda y panel] -->|/api/*| C
    M[Meta WhatsApp] -->|/webhooks/whatsapp| C
    subgraph EC2[EC2 t3.small · Docker Compose]
      C[Caddy :443] --> A[API :3000]
      C --> N[n8n :5678]
      A <-->|red interna| N
    end
    A <--> S[(Supabase, opcional)]
```

Costo: un `t3.small` encendido consume los créditos del plan gratuito (US$ 100 al registrarse). Apagarlo cuando no se use ahorra créditos; los datos quedan en el disco.

## 1. Lanzar la instancia (consola de AWS)

EC2 → **Launch instance**:

| Campo | Valor |
|---|---|
| Nombre | `reteque-os` |
| Imagen | **Ubuntu Server 24.04 LTS** (64-bit x86) |
| Tipo | **t3.small** (2 vCPU, 2 GB) |
| Par de claves | "Proceed without a key pair" (se entra con EC2 Instance Connect desde el navegador) |
| Red | Crear grupo de seguridad que permita **SSH (22)**, **HTTP (80)** y **HTTPS (443)** desde cualquier lugar |
| Almacenamiento | 20 GB gp3 |

Después de lanzarla: Elastic IPs → **Allocate** → **Associate** a la instancia. Así la IP (y las direcciones `sslip.io`) no cambian si se reinicia.

## 2. Instalar

Instancia → **Connect** → **EC2 Instance Connect** → Connect. En la terminal del navegador:

```bash
curl -fsSL https://raw.githubusercontent.com/miltom123/RETEQUE-OS/main/deploy/aws/instalar.sh -o instalar.sh
bash instalar.sh
```

El script instala Docker, descarga el código, pregunta las contraseñas y claves (no se ven al escribirlas), levanta todo e importa los flujos de n8n. Si aún no tienes los datos de Meta, deja esas preguntas vacías.

Al final muestra:
- la dirección de la API (`https://api.<ip-con-guiones>.sslip.io`) y del panel (`/admin`);
- la URL del webhook y el **verify token** para Meta;
- la dirección del editor de n8n.

## 3. n8n

Abrir el editor de n8n, crear el usuario dueño y **activar** "RETEQUE-OS · Pedidos por WhatsApp" (y el de despacho si se usa).

## 4. Meta

En la app de Meta → WhatsApp → Configuration → Webhook: Callback URL `https://<api>/webhooks/whatsapp`, Verify token el que mostró el script, y suscribirse a **messages**. Los pasos de la app, el número y la plantilla están en `WHATSAPP_N8N_PUESTA_EN_MARCHA.md`.

Para una demo con el **número de prueba** de Meta: el token temporal dura menos de 24 horas y solo se puede escribir a los números agregados como destinatarios. Para cambiar el token:

```bash
bash /opt/reteque-os/deploy/aws/configurar.sh META_ACCESS_TOKEN
```

## 5. Apuntar la tienda y el panel a AWS

En `web/vercel.json` y `app/vercel.json`, cambiar el destino de `/api/:path*` de `https://reteque-os.onrender.com` a `https://<api>`. Al subirlo, Vercel redespliega.

## Mantenimiento

| Tarea | Comando (en el servidor) |
|---|---|
| Ver si todo corre | `cd /opt/reteque-os/deploy/aws && sudo docker compose ps` |
| Ver registros de la API | `sudo docker compose logs -f api` |
| Actualizar al último código | `bash ~/instalar.sh` (conserva `.env` y datos) |
| Cambiar una clave | `bash /opt/reteque-os/deploy/aws/configurar.sh NOMBRE` |

## Lo que hay que saber

- Con `RTQ_STORAGE` vacío los datos quedan en archivos dentro del volumen `api-data` del servidor: sobreviven a reinicios, pero no hay respaldo automático. Con Supabase quedan en la base.
- `sslip.io` convierte la IP en un nombre para que Let's Encrypt dé el certificado. Para producción conviene un dominio propio: basta con cambiar `API_HOST` y `N8N_HOST` en `.env` y volver a ejecutar `instalar.sh`.
- Detrás de Caddy todos los clientes llegan con la misma IP: los límites por IP (10 pedidos web cada 10 minutos) se comparten. En una demo con muchas pruebas seguidas puede aparecer "Hiciste varios pedidos seguidos"; esperar unos minutos.
- El plan gratuito de AWS dura 6 meses o hasta gastar los créditos.
