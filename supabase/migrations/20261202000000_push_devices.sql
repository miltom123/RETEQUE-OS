-- Notificaciones push a la app Android (Firebase Cloud Messaging).
-- push_devices: un token por celular con la app instalada. push_campaigns: registro de lo enviado desde el panel.
-- Las operaciones viven en una función aparte, rtq_push, para no volver a escribir rtq_repository entera.

CREATE TABLE public.push_devices (
  token text PRIMARY KEY CHECK (length(token) BETWEEN 20 AND 512),
  platform text NOT NULL DEFAULT 'android' CHECK (platform IN ('android')),
  "appVersion" text NOT NULL DEFAULT '' CHECK (length("appVersion") <= 20),
  "registeredAt" timestamptz NOT NULL DEFAULT now(),
  "lastSeenAt" timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.push_campaigns (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 80),
  body text NOT NULL CHECK (length(body) BETWEEN 1 AND 300),
  sent integer NOT NULL DEFAULT 0 CHECK (sent >= 0),
  failed integer NOT NULL DEFAULT 0 CHECK (failed >= 0),
  invalid integer NOT NULL DEFAULT 0 CHECK (invalid >= 0),
  "createdBy" text CHECK ("createdBy" IS NULL OR length("createdBy") <= 60),
  "createdAt" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX push_campaigns_date_idx ON public.push_campaigns ("createdAt" DESC);

-- Mismo esquema de permisos que el resto: sin acceso público, solo el backend (service_role)
ALTER TABLE public.push_devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.push_campaigns ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.push_devices, public.push_campaigns FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.push_devices, public.push_campaigns TO service_role;

CREATE OR REPLACE FUNCTION public.rtq_push(p_operation text, p_payload jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE v_result jsonb; v_count integer;
BEGIN
  CASE p_operation
    WHEN 'devices.register' THEN
      INSERT INTO public.push_devices (token, platform, "appVersion")
      VALUES (p_payload->>'token', COALESCE(p_payload->>'platform', 'android'), COALESCE(p_payload->>'appVersion', ''))
      ON CONFLICT (token) DO UPDATE SET platform = EXCLUDED.platform, "appVersion" = EXCLUDED."appVersion", "lastSeenAt" = now();
      v_result := jsonb_build_object('ok', true);
    WHEN 'devices.unregister' THEN
      DELETE FROM public.push_devices WHERE token = p_payload->>'token';
      GET DIAGNOSTICS v_count = ROW_COUNT; v_result := to_jsonb(v_count > 0);
    WHEN 'devices.tokens' THEN
      SELECT COALESCE(jsonb_agg(token ORDER BY "registeredAt"), '[]'::jsonb) INTO v_result FROM (SELECT token, "registeredAt" FROM public.push_devices ORDER BY "registeredAt" LIMIT 50000) d;
    WHEN 'devices.count' THEN
      SELECT to_jsonb(count(*)) INTO v_result FROM public.push_devices;
    WHEN 'devices.remove' THEN
      DELETE FROM public.push_devices WHERE token IN (SELECT jsonb_array_elements_text(COALESCE(p_payload->'tokens', '[]'::jsonb)));
      GET DIAGNOSTICS v_count = ROW_COUNT; v_result := to_jsonb(v_count);
    WHEN 'campaigns.log' THEN
      INSERT INTO public.push_campaigns (title, body, sent, failed, invalid, "createdBy", "createdAt")
      VALUES (p_payload->>'title', p_payload->>'body', COALESCE((p_payload->>'sent')::integer, 0), COALESCE((p_payload->>'failed')::integer, 0),
              COALESCE((p_payload->>'invalid')::integer, 0), p_payload->>'createdBy', COALESCE((p_payload->>'createdAt')::timestamptz, now()))
      RETURNING to_jsonb(public.push_campaigns.*) INTO v_result;
    WHEN 'campaigns.list' THEN
      SELECT COALESCE(jsonb_agg(to_jsonb(c) ORDER BY c."createdAt" DESC), '[]'::jsonb) INTO v_result
      FROM (SELECT * FROM public.push_campaigns ORDER BY "createdAt" DESC LIMIT LEAST(COALESCE((p_payload->>'limit')::integer, 20), 100)) c;
    ELSE RAISE EXCEPTION USING MESSAGE = 'Operación desconocida', ERRCODE = '22023';
  END CASE;
  RETURN COALESCE(v_result, 'null'::jsonb);
END;
$$;

-- Solo el backend puede llamarla (igual que rtq_repository)
REVOKE ALL ON FUNCTION public.rtq_push(text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rtq_push(text, jsonb) TO service_role;
