# Pasar la API de producción a Supabase

Mientras la API en Render guarde en archivos JSON, cada redespliegue o reinicio puede borrar los datos: el disco del plan gratuito no es permanente. Con `RTQ_STORAGE=postgres` viven en Supabase y sobreviven a los reinicios: pedidos (con cliente, programación, hora de cada estado, constancia y despacho), carta, configuración (cupones y motorizados incluidos), personal, cuentas de clientes con sus direcciones y fotos de constancias de pago.

Ninguna clave se pega en el chat, en el código ni en un commit.

## 1. Crear el proyecto

En supabase.com, organización Miltom123, crear el proyecto RETEQUE-OS (plan Free, región Americas). Guardar la contraseña de la base en un gestor de contraseñas; la API no la usa.

## 2. Crear las tablas

El proyecto debe estar vacío. En el SQL Editor, pegar y ejecutar el contenido de cada archivo de `supabase/migrations/`, uno por uno y en este orden:

1. `20261030000000_transactional_storage.sql`
2. `20261030010000_catalog_config_import.sql`
3. `20261109000000_product_options.sql`
4. `20261109010000_order_statuses.sql`
5. `20261116000000_staff_user_update.sql`
6. `20261129000000_orders_customers_receipts.sql`
7. `20261130000000_whatsapp.sql` (conversaciones y mensajes de WhatsApp; si la base ya tenía las seis anteriores, basta con ejecutar esta)

Cada uno debe terminar con "Success. No rows returned". Si uno falla, no seguir con el siguiente.

Comprobación: en Table Editor deben aparecer 9 tablas: `products`, `store_config`, `orders`, `order_items`, `staff_users`, `customers`, `order_receipts`, `whatsapp_conversations` y `whatsapp_messages`.

## 3. Cargar la carta y la configuración

No hace falta la clave secreta: se genera una sentencia SQL y se ejecuta en el mismo SQL Editor.

```powershell
node tools/migrate-json-to-postgres.js data --catalog-config-only --dry-run
node tools/migrate-json-to-postgres.js data --catalog-config-only --sql > carga-carta.sql
```

Pegar el contenido de `carga-carta.sql` en una consulta nueva del SQL Editor y ejecutarla. Devuelve un objeto con `source` y `destination` iguales (53 productos y 1 configuración). Borrar `carga-carta.sql` al terminar.

Esto sube solo productos y configuración. No sube pedidos, clientes ni usuarios.

## 4. Configurar Render

En el servicio de la API, Environment, agregar:

| Variable | Valor |
|---|---|
| `RTQ_STORAGE` | `postgres` |
| `SUPABASE_URL` | URL del proyecto (Project Settings → API) |
| `SUPABASE_SECRET_KEY` | clave secreta `sb_secret_…` (Project Settings → API Keys) |
| `RTQ_ADMIN_PASSWORD` | contraseña del administrador, 8 caracteres o más |
| `RTQ_CAJA_PASSWORD` | contraseña de caja, 8 caracteres o más |
| `RTQ_SECRET` | texto aleatorio de 32 caracteres o más; firma las sesiones de clientes. Sin él se crea un archivo que se pierde al redesplegar y los clientes tendrían que volver a entrar |

Si se usa el despacho con n8n, también `RTQ_N8N_WEBHOOK_URL`, `RTQ_N8N_TOKEN` y `RTQ_PUBLIC_URL` (ver `.env.example`).

Guardar y dejar que Render redespliegue. Al arrancar con la base sin usuarios, la API crea `administrador` y `caja` con esas contraseñas. Si ya hay usuarios no crea ni cambia ninguno.

## 5. Comprobar

- El registro de Render muestra `Persistencia: PostgreSQL mediante Supabase` y `Cuentas iniciales creadas`.
- Entrar al panel con `administrador`.
- Hacer un pedido de prueba en la web, confirmarlo en el panel, pulsar "Manual Deploy" en Render y verificar que el pedido sigue ahí.

## Lo que hay que saber

- Los pedidos, clientes y constancias que hoy están en los archivos de Render no se copian. Hacer el cambio con la tienda cerrada y sin pedidos por confirmar.
- Para volver atrás basta quitar `RTQ_STORAGE`; lo creado en Supabase se queda en Supabase.
- Las sesiones del panel y la protección contra pedidos duplicados siguen en memoria: tras un reinicio hay que volver a iniciar sesión.
- Supabase Free pausa los proyectos sin actividad durante una semana. Con la tienda en uso no ocurre.
- `tools/test-postgres.js` prueba las siete migraciones y todas las suites (también la de requerimientos del equipo) contra un PostgreSQL 17 temporal.
