-- Persist last_login_at on retailers and consumer_devices, and align
-- pending_acceptance order request expiration with the 5-minute retailer window.

ALTER TABLE public.retailers
  ADD COLUMN IF NOT EXISTS last_login_at timestamptz NULL;

ALTER TABLE public.consumer_devices
  ADD COLUMN IF NOT EXISTS last_login_at timestamptz NULL;

CREATE OR REPLACE FUNCTION public.place_order(
  p_device_id text,
  p_items jsonb,
  p_delivery_type text,
  p_consumer_room text DEFAULT NULL,
  p_excluded_rooms text[] DEFAULT '{}'::text[],
  p_rerouted_from_order_id text DEFAULT NULL,
  p_target_retailer_room text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_consumer public.consumer_devices;
  v_result jsonb;
  v_order_id text;
  v_updated_order public.orders;
BEGIN
  PERFORM public.expire_stale_orders();

  v_consumer := public._ensure_consumer_device_for_update(p_device_id);

  IF v_consumer.is_blocked THEN
    RAISE EXCEPTION 'CONSUMER_FROZEN: Your buyer account has been blocked by Admin.'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_consumer.frozen_until IS NOT NULL AND v_consumer.frozen_until > now() THEN
    RAISE EXCEPTION 'CONSUMER_FROZEN: Your device is temporarily frozen until % due to repeated cancellations.', v_consumer.frozen_until
      USING ERRCODE = 'P0001';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.orders
    WHERE device_id = v_consumer.device_id
      AND status IN ('pending_acceptance', 'active')
  ) THEN
    RAISE EXCEPTION 'ACTIVE_ORDER_EXISTS: You already have an active order in progress. Complete or cancel it before placing another.'
      USING ERRCODE = 'P0001';
  END IF;

  v_result := public._place_order_core(
    v_consumer,
    p_items,
    p_delivery_type,
    p_consumer_room,
    p_excluded_rooms,
    p_rerouted_from_order_id,
    p_target_retailer_room
  );

  v_order_id := v_result -> 'order' ->> 'id';
  IF v_order_id IS NOT NULL THEN
    UPDATE public.orders
    SET expires_at = created_at + interval '5 minutes'
    WHERE id = v_order_id
      AND status = 'pending_acceptance'
    RETURNING * INTO v_updated_order;

    IF FOUND THEN
      v_result := jsonb_set(v_result, '{order}', to_jsonb(v_updated_order));
    END IF;
  END IF;

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.place_order(text, jsonb, text, text, text[], text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.place_order(text, jsonb, text, text, text[], text, text) TO service_role;
