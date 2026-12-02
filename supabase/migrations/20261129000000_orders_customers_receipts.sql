-- Pedidos, clientes y constancias completos en PostgreSQL.
-- Antes, con RTQ_STORAGE=postgres se descartaban campos del pedido (cliente, programación, hora de
-- cada estado, constancia y despacho) y las cuentas de clientes y las fotos de constancias seguían
-- en archivos del servidor, que se pierden al redesplegar.
-- No aplicar remotamente sin autorización.

-- RF-06 / RF-08 / RF-12: datos del cliente, programación y constancia en el pedido.
ALTER TABLE public.orders
  ADD COLUMN "customerId" text,
  ADD COLUMN "scheduledFor" timestamptz,
  ADD COLUMN "accessTokenHash" text CHECK ("accessTokenHash" IS NULL OR "accessTokenHash" ~ '^[a-f0-9]{64}$'),
  ADD COLUMN receipt jsonb CHECK (receipt IS NULL OR jsonb_typeof(receipt) = 'object'),
  ADD COLUMN dispatch jsonb CHECK (dispatch IS NULL OR jsonb_typeof(dispatch) = 'object'),
  ADD COLUMN "statusAt" jsonb CHECK ("statusAt" IS NULL OR jsonb_typeof("statusAt") = 'object');
CREATE INDEX orders_customer_idx ON public.orders ("customerId") WHERE "customerId" IS NOT NULL;

-- Lo elegido en cada línea (tamaño, extras, bebida): permite repetir un pedido
ALTER TABLE public.order_items ADD COLUMN spec jsonb CHECK (spec IS NULL OR jsonb_typeof(spec) = 'object');

-- RF-06: cuentas de clientes.
CREATE TABLE public.customers (
  id text PRIMARY KEY CHECK (id ~ '^cli_[a-f0-9]{16}$'),
  email text NOT NULL UNIQUE CHECK (email = lower(email) AND length(email) <= 120),
  name text NOT NULL CHECK (length(name) BETWEEN 3 AND 60),
  phone text NOT NULL,
  addresses jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(addresses) = 'array'),
  salt text NOT NULL,
  "passwordHash" text NOT NULL,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  sort_order bigint GENERATED ALWAYS AS IDENTITY UNIQUE
);

-- Foto de la constancia de pago; hasta 2 MB (el backend ya lo valida)
-- RF-12: constancias de pago.
CREATE TABLE public.order_receipts (
  order_id text PRIMARY KEY REFERENCES public.orders(id) ON DELETE CASCADE,
  type text NOT NULL CHECK (type IN ('image/jpeg', 'image/png', 'image/webp')),
  data bytea NOT NULL CHECK (octet_length(data) BETWEEN 1 AND 2097152),
  "uploadedAt" timestamptz NOT NULL DEFAULT now()
);

-- Mismo esquema de permisos que el resto: sin acceso público, solo el backend (service_role)
ALTER TABLE public.customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.customers, public.order_receipts FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.customers, public.order_receipts TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.customers_sort_order_seq TO service_role;

CREATE OR REPLACE FUNCTION public.rtq_item_json(p public.order_items) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT jsonb_build_object('productId', COALESCE(p.product_id, p.original_product_id),
    'name', p.name, 'qty', p.qty, 'price', p.price, 'sauces', p.sauces)
    || CASE WHEN p.spec IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('spec', p.spec) END;
$$;

CREATE OR REPLACE FUNCTION public.rtq_write_order(p_order jsonb, p_replace boolean DEFAULT false) RETURNS jsonb
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE v_item jsonb; v_position integer := 0; v_id text := p_order->>'id';
BEGIN
  IF p_replace THEN
    INSERT INTO public.orders ("id", "customer", "phone", "channel", "mode", "status", "priority", "payMethod", "payVerified", "address", "reference", "gps", "notes", "time", "elapsedMinutes", "createdAt", "createdBy", "subtotal", "deliveryFee", "discount", "total", "customerId", "scheduledFor", "accessTokenHash", "receipt", "dispatch", "statusAt")
  SELECT r."id", r."customer", r."phone", r."channel", r."mode", r."status", r."priority", r."payMethod", r."payVerified", r."address", r."reference", r."gps", r."notes", r."time", r."elapsedMinutes", r."createdAt", r."createdBy", r."subtotal", r."deliveryFee", r."discount", r."total", r."customerId", r."scheduledFor", r."accessTokenHash", r."receipt", r."dispatch", r."statusAt" FROM jsonb_populate_record(NULL::public.orders, p_order) r
  ON CONFLICT ("id") DO UPDATE SET "customer" = EXCLUDED."customer", "phone" = EXCLUDED."phone", "channel" = EXCLUDED."channel", "mode" = EXCLUDED."mode", "status" = EXCLUDED."status", "priority" = EXCLUDED."priority", "payMethod" = EXCLUDED."payMethod", "payVerified" = EXCLUDED."payVerified", "address" = EXCLUDED."address", "reference" = EXCLUDED."reference", "gps" = EXCLUDED."gps", "notes" = EXCLUDED."notes", "time" = EXCLUDED."time", "elapsedMinutes" = EXCLUDED."elapsedMinutes", "createdAt" = EXCLUDED."createdAt", "createdBy" = EXCLUDED."createdBy", "subtotal" = EXCLUDED."subtotal", "deliveryFee" = EXCLUDED."deliveryFee", "discount" = EXCLUDED."discount", "total" = EXCLUDED."total", "customerId" = EXCLUDED."customerId", "scheduledFor" = EXCLUDED."scheduledFor", "accessTokenHash" = EXCLUDED."accessTokenHash", "receipt" = EXCLUDED."receipt", "dispatch" = EXCLUDED."dispatch", "statusAt" = EXCLUDED."statusAt";
    DELETE FROM public.order_items WHERE order_id = v_id;
  ELSE
    INSERT INTO public.orders ("id", "customer", "phone", "channel", "mode", "status", "priority", "payMethod", "payVerified", "address", "reference", "gps", "notes", "time", "elapsedMinutes", "createdAt", "createdBy", "subtotal", "deliveryFee", "discount", "total", "customerId", "scheduledFor", "accessTokenHash", "receipt", "dispatch", "statusAt")
  SELECT r."id", r."customer", r."phone", r."channel", r."mode", r."status", r."priority", r."payMethod", r."payVerified", r."address", r."reference", r."gps", r."notes", r."time", r."elapsedMinutes", r."createdAt", r."createdBy", r."subtotal", r."deliveryFee", r."discount", r."total", r."customerId", r."scheduledFor", r."accessTokenHash", r."receipt", r."dispatch", r."statusAt" FROM jsonb_populate_record(NULL::public.orders, p_order) r;
  END IF;
  FOR v_item IN SELECT value FROM jsonb_array_elements(p_order->'items') LOOP
    INSERT INTO public.order_items(order_id, position, product_id, original_product_id, name, qty, price, sauces, spec)
    VALUES(v_id, v_position, (SELECT id FROM public.products WHERE id = v_item->>'productId'),
      v_item->>'productId', v_item->>'name', (v_item->>'qty')::integer, (v_item->>'price')::numeric, v_item->>'sauces',
      NULLIF(v_item->'spec', 'null'::jsonb));
    v_position := v_position + 1;
  END LOOP;
  RETURN (SELECT public.rtq_order_json(o) FROM public.orders o WHERE id = v_id);
END;
$$;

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
    ELSE RAISE EXCEPTION USING MESSAGE = 'Operación desconocida', ERRCODE = '22023';
  END CASE;
  RETURN COALESCE(v_result, 'null'::jsonb);
END;
$$;
