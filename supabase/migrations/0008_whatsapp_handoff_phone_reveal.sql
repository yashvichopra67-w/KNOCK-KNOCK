-- Knock Knock Post-Acceptance Room-to-Room WhatsApp Handoff Phone Reveal

CREATE OR REPLACE FUNCTION public.get_my_active_order(p_device_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_order public.orders;
  v_retailer public.retailers;
  v_secret_letter text;
  v_items jsonb;
  v_is_pending boolean;
  v_is_delivery boolean;
BEGIN
  PERFORM public.expire_stale_orders();

  SELECT * INTO v_order
  FROM public.orders
  WHERE device_id = p_device_id
    AND status IN ('pending_acceptance', 'active')
  ORDER BY created_at DESC
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT * INTO v_retailer
  FROM public.retailers
  WHERE room_number = v_order.retailer_room;

  v_is_pending := v_order.status = 'pending_acceptance';
  v_is_delivery := v_order.delivery_type = 'delivery';

  IF v_order.status = 'active' THEN
    SELECT s.letter INTO v_secret_letter
    FROM public.order_secrets s
    WHERE s.order_id = v_order.id;
  ELSE
    v_secret_letter := NULL;
  END IF;

  SELECT COALESCE(jsonb_agg(to_jsonb(oi) ORDER BY oi.id), '[]'::jsonb)
  INTO v_items
  FROM public.order_items oi
  WHERE oi.order_id = v_order.id;

  RETURN jsonb_build_object(
    'order', jsonb_set(
      to_jsonb(v_order),
      '{retailer_room}',
      to_jsonb(
        CASE
          WHEN v_is_pending OR v_is_delivery THEN ''::text
          ELSE v_order.retailer_room
        END
      )
    ),
    'items', v_items,
    'secret_letter', CASE WHEN v_order.status = 'active' THEN COALESCE(v_secret_letter, 'A') ELSE NULL END,
    'retailer_name', CASE WHEN v_is_pending THEN '' ELSE COALESCE(v_retailer.seller_name, 'Seller') END,
    'retailer_upi_id', CASE WHEN v_order.status = 'active' THEN COALESCE(v_retailer.upi_id, '') ELSE '' END,
    'retailer_phone', CASE WHEN v_order.status = 'active' AND v_is_delivery THEN v_retailer.phone_number ELSE NULL END
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_my_active_order(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_my_active_order(text) TO service_role;

CREATE OR REPLACE FUNCTION public.get_buyer_dashboard(p_device_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_consumer public.consumer_devices;
  v_active jsonb;
  v_recent jsonb := '[]'::jsonb;
  v_claims jsonb := '[]'::jsonb;
BEGIN
  PERFORM public.expire_stale_orders();
  v_consumer := public._ensure_consumer_device_for_update(p_device_id);
  v_active := public.get_my_active_order(v_consumer.device_id);

  WITH recent_ords AS (
    SELECT o.*
    FROM public.orders o
    WHERE o.device_id = v_consumer.device_id
    ORDER BY o.created_at DESC
    LIMIT 10
  ),
  hydrated AS (
    SELECT jsonb_build_object(
      'order', jsonb_set(
        to_jsonb(ro),
        '{retailer_room}',
        to_jsonb(
          CASE
            WHEN ro.status = 'pending_acceptance' OR ro.delivery_type = 'delivery' THEN ''::text
            ELSE ro.retailer_room
          END
        )
      ),
      'items', COALESCE((
        SELECT jsonb_agg(to_jsonb(oi) ORDER BY oi.id)
        FROM public.order_items oi
        WHERE oi.order_id = ro.id
      ), '[]'::jsonb),
      'secret_letter', CASE
        WHEN ro.status = 'pending_acceptance' THEN NULL
        ELSE COALESCE((
          SELECT os.letter FROM public.order_secrets os WHERE os.order_id = ro.id
        ), 'A')
      END,
      'retailer_name', CASE
        WHEN ro.status = 'pending_acceptance' THEN ''
        ELSE COALESCE((
          SELECT r.seller_name FROM public.retailers r WHERE r.room_number = ro.retailer_room
        ), 'Seller')
      END,
      'retailer_upi_id', CASE
        WHEN ro.status = 'pending_acceptance' THEN ''
        ELSE COALESCE((
          SELECT r.upi_id FROM public.retailers r WHERE r.room_number = ro.retailer_room
        ), '')
      END,
      'retailer_phone', CASE
        WHEN ro.status <> 'pending_acceptance' AND ro.delivery_type = 'delivery' THEN (
          SELECT r.phone_number FROM public.retailers r WHERE r.room_number = ro.retailer_room
        )
        ELSE NULL
      END
    ) AS view_json,
    ro.created_at
    FROM recent_ords ro
  )
  SELECT COALESCE(jsonb_agg(h.view_json ORDER BY h.created_at DESC), '[]'::jsonb)
  INTO v_recent
  FROM hydrated h;

  SELECT COALESCE(jsonb_agg(to_jsonb(rc) ORDER BY rc.created_at DESC), '[]'::jsonb)
  INTO v_claims
  FROM public.reward_claims rc
  WHERE rc.device_id = v_consumer.device_id;

  RETURN jsonb_build_object(
    'consumer', to_jsonb(v_consumer),
    'active_order', v_active,
    'recent_orders', v_recent,
    'reward_claims', v_claims
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_buyer_dashboard(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_buyer_dashboard(text) TO service_role;
