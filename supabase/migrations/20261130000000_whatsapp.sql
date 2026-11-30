-- Conversaciones y mensajes de WhatsApp (WAHA + n8n).
-- Un mensaje recibido se guarda una sola vez por su id; los envíos llevan una clave de
-- idempotencia para que un reintento de n8n no mande dos veces el mismo mensaje.
-- No aplicar remotamente sin autorización.

CREATE TABLE public.whatsapp_conversations (
  "waId" text PRIMARY KEY CHECK ("waId" ~ '^[0-9]{8,15}$'),
  name text NOT NULL DEFAULT '' CHECK (length(name) <= 60),
  "lastInboundAt" timestamptz,
  handoff boolean NOT NULL DEFAULT false,
  "orderId" text,
  "updatedAt" timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.whatsapp_messages (
  id text PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 200),
  direction text NOT NULL CHECK (direction IN ('in', 'out')),
  wa_id text NOT NULL CHECK (wa_id ~ '^[0-9]{8,15}$'),
  order_id text,
  kind text NOT NULL,
  text text CHECK (text IS NULL OR length(text) <= 1000),
  status text NOT NULL CHECK (status IN ('received', 'sent', 'delivered', 'read', 'failed')),
  "idempotencyKey" text UNIQUE,
  "createdAt" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX whatsapp_messages_wa_idx ON public.whatsapp_messages (wa_id, "createdAt" DESC);

ALTER TABLE public.whatsapp_conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.whatsapp_messages ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.whatsapp_conversations, public.whatsapp_messages FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.whatsapp_conversations, public.whatsapp_messages TO service_role;

CREATE OR REPLACE FUNCTION public.rtq_repository(p_operation text, p_payload jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE v_result jsonb; v_count integer;
BEGIN
  CASE p_operation
    WHEN 'products.list' THEN
      SELECT COALESCE(jsonb_agg(to_jsonb(p) - 'sort_order' ORDER BY p.sort_order DESC), '[]'::jsonb) INTO v_result FROM public.products p;
    WHEN 'products.find' THEN
      SELECT to_jsonb(p) - 'sort_order' INTO v_result FROM public.products p WHERE id = p_payload->>'id';
    WHEN 'products.save' THEN
      INSERT INTO public.products ("id", "name", "icon", "cat", "qty", "price", "promo", "sauces", "badge", "desc", "stock", "options")
  SELECT r."id", r."name", r."icon", r."cat", r."qty", r."price", r."promo", r."sauces", r."badge", r."desc", r."stock", r."options" FROM jsonb_populate_record(NULL::public.products, p_payload->'product') r
  ON CONFLICT ("id") DO UPDATE SET "name" = EXCLUDED."name", "icon" = EXCLUDED."icon", "cat" = EXCLUDED."cat", "qty" = EXCLUDED."qty", "price" = EXCLUDED."price", "promo" = EXCLUDED."promo", "sauces" = EXCLUDED."sauces", "badge" = EXCLUDED."badge", "desc" = EXCLUDED."desc", "stock" = EXCLUDED."stock", "options" = EXCLUDED."options";
      SELECT to_jsonb(p) - 'sort_order' INTO v_result FROM public.products p WHERE id = p_payload->'product'->>'id';
    WHEN 'products.stock' THEN
      UPDATE public.products p SET stock = (p_payload->>'stock')::boolean WHERE id = p_payload->>'id'
        RETURNING to_jsonb(p) - 'sort_order' INTO v_result;
    WHEN 'products.delete' THEN
      DELETE FROM public.products WHERE id = p_payload->>'id';
      GET DIAGNOSTICS v_count = ROW_COUNT; v_result := to_jsonb(v_count > 0);
    WHEN 'config.get' THEN
      SELECT data INTO v_result FROM public.store_config WHERE id;
      v_result := COALESCE(v_result, '{}'::jsonb);
    WHEN 'config.update' THEN
      INSERT INTO public.store_config(id,data) VALUES(true,p_payload->'patch')
      ON CONFLICT(id) DO UPDATE SET data = store_config.data || EXCLUDED.data RETURNING data INTO v_result;
    WHEN 'orders.list' THEN
      SELECT COALESCE(jsonb_agg(public.rtq_order_json(o) ORDER BY o.sort_order DESC),'[]'::jsonb) INTO v_result FROM public.orders o;
    WHEN 'orders.find' THEN
      SELECT public.rtq_order_json(o) INTO v_result FROM public.orders o WHERE id = p_payload->>'id';
    WHEN 'orders.insert' THEN
      v_result := public.rtq_write_order(p_payload->'order');
    WHEN 'orders.patch' THEN
      -- UPDATE parcial evita perder cambios concurrentes entre estado y pago.
      UPDATE public.orders SET
        status = COALESCE(p_payload->'patch'->>'status', status),
        time = COALESCE(p_payload->'patch'->>'time', time),
        "elapsedMinutes" = COALESCE((p_payload->'patch'->>'elapsedMinutes')::integer, "elapsedMinutes"),
        "payVerified" = COALESCE((p_payload->'patch'->>'payVerified')::boolean, "payVerified"),
        -- statusAt se completa (no se reemplaza): guarda la hora de cada cambio de estado
        "statusAt" = COALESCE("statusAt", '{}'::jsonb) || COALESCE(p_payload->'patch'->'statusAt', '{}'::jsonb),
        receipt = CASE WHEN p_payload->'patch' ? 'receipt' THEN NULLIF(p_payload->'patch'->'receipt', 'null'::jsonb) ELSE receipt END,
        dispatch = CASE WHEN p_payload->'patch' ? 'dispatch' THEN NULLIF(p_payload->'patch'->'dispatch', 'null'::jsonb) ELSE dispatch END
      WHERE id = p_payload->>'id';
      SELECT public.rtq_order_json(o) INTO v_result FROM public.orders o WHERE id = p_payload->>'id';
    WHEN 'users.list' THEN
      SELECT COALESCE(jsonb_agg(to_jsonb(u) - 'sort_order' ORDER BY u.sort_order), '[]'::jsonb) INTO v_result FROM public.staff_users u;
    WHEN 'users.find' THEN
      SELECT to_jsonb(u) - 'sort_order' INTO v_result FROM public.staff_users u WHERE username = p_payload->>'username';
    WHEN 'users.add' THEN
      INSERT INTO public.staff_users ("username", "name", "role", "active", "salt", "passwordHash", "createdAt")
  SELECT r."username", r."name", r."role", r."active", r."salt", r."passwordHash", r."createdAt" FROM jsonb_populate_record(NULL::public.staff_users, p_payload->'user') r;
      SELECT to_jsonb(u) - 'sort_order' INTO v_result FROM public.staff_users u WHERE username = p_payload->'user'->>'username';
    WHEN 'users.active' THEN
      UPDATE public.staff_users u SET active = (p_payload->>'active')::boolean
      WHERE username = p_payload->>'username' AND role = 'cashier' RETURNING to_jsonb(u) - 'sort_order' INTO v_result;
    WHEN 'users.update' THEN
      -- Nombre y contraseña; el backend ya calculó salt y hash. Rol y estado no cambian aquí.
      UPDATE public.staff_users u SET
        name = COALESCE(p_payload->'patch'->>'name', name),
        salt = COALESCE(p_payload->'patch'->>'salt', salt),
        "passwordHash" = COALESCE(p_payload->'patch'->>'passwordHash', "passwordHash")
      WHERE username = p_payload->>'username' RETURNING to_jsonb(u) - 'sort_order' INTO v_result;
    WHEN 'customers.find' THEN
      SELECT to_jsonb(c) - 'sort_order' INTO v_result FROM public.customers c WHERE id = p_payload->>'id';
    WHEN 'customers.byEmail' THEN
      SELECT to_jsonb(c) - 'sort_order' INTO v_result FROM public.customers c WHERE email = lower(p_payload->>'email');
    WHEN 'customers.insert' THEN
      INSERT INTO public.customers ("id", "email", "name", "phone", "addresses", "salt", "passwordHash", "createdAt")
      SELECT r."id", lower(r."email"), r."name", r."phone", COALESCE(r."addresses", '[]'::jsonb), r."salt", r."passwordHash", r."createdAt"
      FROM jsonb_populate_record(NULL::public.customers, p_payload->'customer') r;
      SELECT to_jsonb(c) - 'sort_order' INTO v_result FROM public.customers c WHERE id = p_payload->'customer'->>'id';
    WHEN 'customers.update' THEN
      UPDATE public.customers c SET
        name = COALESCE(p_payload->'patch'->>'name', name),
        phone = COALESCE(p_payload->'patch'->>'phone', phone),
        addresses = COALESCE(p_payload->'patch'->'addresses', addresses)
      WHERE id = p_payload->>'id' RETURNING to_jsonb(c) - 'sort_order' INTO v_result;
    WHEN 'receipts.save' THEN
      -- La imagen llega en base64 y se guarda en binario; reemplaza la anterior del mismo pedido
      INSERT INTO public.order_receipts (order_id, type, data, "uploadedAt")
      VALUES (p_payload->>'orderId', p_payload->>'type', decode(p_payload->>'data', 'base64'), COALESCE((p_payload->>'uploadedAt')::timestamptz, now()))
      ON CONFLICT (order_id) DO UPDATE SET type = EXCLUDED.type, data = EXCLUDED.data, "uploadedAt" = EXCLUDED."uploadedAt";
      v_result := 'true'::jsonb;
    WHEN 'receipts.get' THEN
      SELECT jsonb_build_object('type', r.type, 'data', encode(r.data, 'base64')) INTO v_result
      FROM public.order_receipts r WHERE order_id = p_payload->>'orderId';
    WHEN 'wa.inbound' THEN
      -- WAHA reintenta avisos: el mismo id de mensaje se guarda una sola vez
      INSERT INTO public.whatsapp_messages (id, direction, wa_id, kind, text, status, "createdAt")
      VALUES (p_payload->>'messageId', 'in', p_payload->>'waId', p_payload->>'kind', p_payload->>'text', 'received', (p_payload->>'at')::timestamptz)
      ON CONFLICT (id) DO NOTHING;
      GET DIAGNOSTICS v_count = ROW_COUNT; v_result := to_jsonb(v_count > 0);
    WHEN 'wa.inbound.forget' THEN
      -- Si n8n no recibió el mensaje se olvida, para que la reentrega de WAHA se procese de nuevo
      DELETE FROM public.whatsapp_messages WHERE id = p_payload->>'messageId' AND direction = 'in';
      GET DIAGNOSTICS v_count = ROW_COUNT; v_result := to_jsonb(v_count > 0);
    WHEN 'wa.conversation.get' THEN
      SELECT to_jsonb(c) INTO v_result FROM public.whatsapp_conversations c WHERE "waId" = p_payload->>'waId';
    WHEN 'wa.conversation.save' THEN
      INSERT INTO public.whatsapp_conversations ("waId", name, "lastInboundAt", handoff, "orderId", "updatedAt")
      VALUES (p_payload->>'waId', COALESCE(p_payload->'patch'->>'name', ''), (p_payload->'patch'->>'lastInboundAt')::timestamptz,
        COALESCE((p_payload->'patch'->>'handoff')::boolean, false), p_payload->'patch'->>'orderId', now())
      ON CONFLICT ("waId") DO UPDATE SET
        name = COALESCE(p_payload->'patch'->>'name', whatsapp_conversations.name),
        "lastInboundAt" = COALESCE((p_payload->'patch'->>'lastInboundAt')::timestamptz, whatsapp_conversations."lastInboundAt"),
        handoff = COALESCE((p_payload->'patch'->>'handoff')::boolean, whatsapp_conversations.handoff),
        "orderId" = COALESCE(p_payload->'patch'->>'orderId', whatsapp_conversations."orderId"),
        "updatedAt" = now();
      SELECT to_jsonb(c) INTO v_result FROM public.whatsapp_conversations c WHERE "waId" = p_payload->>'waId';
    WHEN 'wa.outbound.find' THEN
      SELECT to_jsonb(m) INTO v_result FROM public.whatsapp_messages m WHERE "idempotencyKey" = p_payload->>'idempotencyKey';
    WHEN 'wa.outbound.insert' THEN
      INSERT INTO public.whatsapp_messages (id, direction, wa_id, order_id, kind, text, status, "idempotencyKey", "createdAt")
      VALUES (p_payload->>'messageId', 'out', p_payload->>'waId', p_payload->>'orderId', p_payload->>'kind', p_payload->>'text', 'sent',
        p_payload->>'idempotencyKey', (p_payload->>'at')::timestamptz)
      ON CONFLICT DO NOTHING;
      v_result := 'true'::jsonb;
    WHEN 'wa.status' THEN
      UPDATE public.whatsapp_messages SET status = p_payload->>'status' WHERE id = p_payload->>'messageId';
      GET DIAGNOSTICS v_count = ROW_COUNT; v_result := to_jsonb(v_count > 0);
    ELSE RAISE EXCEPTION USING MESSAGE = 'Operación desconocida', ERRCODE = '22023';
  END CASE;
  RETURN COALESCE(v_result, 'null'::jsonb);
END;
$$;
