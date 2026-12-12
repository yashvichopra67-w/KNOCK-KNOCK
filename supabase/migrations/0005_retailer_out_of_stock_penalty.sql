-- HostelDrop V2.1: ₹10 Retailer Out-of-Stock Penalty After Order Confirmation & ₹20 Freeze Cap

ALTER TABLE public.seller_refusal_logs
  ADD COLUMN IF NOT EXISTS penalty_inr integer NOT NULL DEFAULT 0 CHECK (penalty_inr >= 0),
  ADD COLUMN IF NOT EXISTS reason text NOT NULL DEFAULT 'out_of_stock';

CREATE OR REPLACE FUNCTION public._is_retailer_frozen(
  p_r public.retailers,
  p_now timestamptz DEFAULT now()
)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
  SELECT p_r.is_blocked
      OR p_r.unpaid_dues_inr >= 20
      OR (
        p_r.unpaid_dues_inr > 0
        AND p_now >= p_r.billing_cycle_started_at + interval '7 days'
      );
$$;

DROP FUNCTION IF EXISTS public._refuse_and_reroute_core(public.orders);
CREATE OR REPLACE FUNCTION public._refuse_and_reroute_core(
  p_order public.orders,
  p_apply_penalty boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_refused public.orders;
  v_item record;
  v_items_json jsonb := '[]'::jsonb;
  v_excluded text[] := ARRAY[p_order.retailer_room];
  v_cursor_id text := p_order.rerouted_from_order_id;
  v_prev_room text;
  v_prev_next text;
  v_guard integer := 0;
  v_consumer public.consumer_devices;
  v_retailer public.retailers;
  v_retailer_view jsonb := NULL;
  v_penalty integer := 0;
  v_deduct integer := 0;
  v_added_dues integer := 0;
  v_next_credit integer;
  v_next_dues integer;
  v_cycle_start timestamptz;
  v_now timestamptz := now();
  v_rerouted jsonb := NULL;
  v_diag jsonb := NULL;
  v_err_msg text;
  v_err_detail text;
BEGIN
  UPDATE public.orders
  SET status = 'refused_seller'
  WHERE id = p_order.id
  RETURNING * INTO v_refused;

  FOR v_item IN
    SELECT product_id, quantity
    FROM public.order_items
    WHERE order_id = p_order.id
    ORDER BY product_id ASC
  LOOP
    INSERT INTO public.retailer_stock (retailer_room, product_id, quantity)
    VALUES (p_order.retailer_room, v_item.product_id, 0)
    ON CONFLICT (retailer_room, product_id)
    DO UPDATE SET quantity = 0;

    v_items_json := v_items_json || jsonb_build_array(
      jsonb_build_object('product_id', v_item.product_id, 'quantity', v_item.quantity)
    );
  END LOOP;

  IF p_apply_penalty THEN
    SELECT * INTO v_retailer
    FROM public.retailers
    WHERE room_number = p_order.retailer_room
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'RETAILER_NOT_FOUND: Retailer room % not found.', p_order.retailer_room
        USING ERRCODE = 'P0001';
    END IF;

    v_penalty := 10;
    v_deduct := least(v_retailer.credit_balance_inr, v_penalty);
    v_added_dues := v_penalty - v_deduct;
    v_next_credit := v_retailer.credit_balance_inr - v_deduct;
    v_next_dues := v_retailer.unpaid_dues_inr + v_added_dues;
    v_cycle_start := v_retailer.billing_cycle_started_at;
    IF v_retailer.unpaid_dues_inr = 0 AND v_next_dues > 0 AND v_now >= v_cycle_start + interval '7 days' THEN
      v_cycle_start := v_now;
    END IF;

    UPDATE public.retailers
    SET credit_balance_inr = v_next_credit,
        unpaid_dues_inr = v_next_dues,
        billing_cycle_started_at = v_cycle_start
    WHERE room_number = v_retailer.room_number
    RETURNING * INTO v_retailer;

    v_retailer_view := public._to_public_retailer(v_retailer);
  END IF;

  INSERT INTO public.seller_refusal_logs (id, retailer_room, order_id, penalty_inr, reason, created_at)
  VALUES (
    'ref_' || gen_random_uuid()::text,
    p_order.retailer_room,
    p_order.id,
    v_penalty,
    CASE WHEN p_apply_penalty THEN 'out_of_stock' ELSE 'not_responding' END,
    v_now
  );

  WHILE v_cursor_id IS NOT NULL AND v_guard < 20 LOOP
    SELECT retailer_room, rerouted_from_order_id
    INTO v_prev_room, v_prev_next
    FROM public.orders
    WHERE id = v_cursor_id;

    EXIT WHEN NOT FOUND;
    IF NOT (v_prev_room = ANY(v_excluded)) THEN
      v_excluded := array_append(v_excluded, v_prev_room);
    END IF;
    v_cursor_id := v_prev_next;
    v_guard := v_guard + 1;
  END LOOP;

  v_consumer := public._ensure_consumer_device_for_update(p_order.device_id);

  BEGIN
    v_rerouted := public._place_order_core(
      v_consumer,
      v_items_json,
      p_order.delivery_type,
      p_order.consumer_room,
      v_excluded,
      p_order.id,
      NULL
    );
  EXCEPTION
    WHEN SQLSTATE 'P0001' THEN
      GET STACKED DIAGNOSTICS
        v_err_msg = MESSAGE_TEXT,
        v_err_detail = PG_EXCEPTION_DETAIL;
      IF v_err_msg LIKE 'NO_ELIGIBLE_RETAILER:%' THEN
        v_rerouted := NULL;
        BEGIN
          v_diag := v_err_detail::jsonb;
        EXCEPTION WHEN OTHERS THEN
          v_diag := jsonb_build_object(
            'eligible_rooms_without_stock_count', 0,
            'blocking_items', '[]'::jsonb,
            'message', regexp_replace(v_err_msg, '^NO_ELIGIBLE_RETAILER:\s*', '')
          );
        END;
      ELSE
        RAISE;
      END IF;
  END;

  RETURN jsonb_build_object(
    'refused_order', to_jsonb(v_refused),
    'rerouted_order', v_rerouted,
    'routing_diagnostics', v_diag,
    'penalty_applied_inr', v_penalty,
    'retailer', v_retailer_view
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.reroute_or_refuse_order(
  p_order_id text,
  p_actor text,
  p_actor_id text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_order public.orders;
  v_actor text;
  v_actor_id text;
  v_room text;
  v_elapsed_sec numeric;
  v_remaining_sec integer;
  v_ref_time timestamptz;
  v_consumer public.consumer_devices;
  v_recent_refusals timestamptz[];
  v_cancelled jsonb;
  v_reroute jsonb;
  v_refused public.orders;
  v_item record;
BEGIN
  v_actor := lower(btrim(COALESCE(p_actor, '')));
  v_actor_id := btrim(COALESCE(p_actor_id, ''));

  IF v_actor NOT IN ('seller', 'buyer') THEN
    RAISE EXCEPTION 'INVALID_INPUT: p_actor must be seller or buyer.'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_actor = 'seller' THEN
    v_room := public._resolve_retailer_room(v_actor_id);
  END IF;

  PERFORM public.expire_stale_orders();

  SELECT * INTO v_order
  FROM public.orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND: Order not found.'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_actor = 'seller' THEN
    IF v_order.retailer_room <> v_room THEN
      RAISE EXCEPTION 'FORBIDDEN: Order does not belong to this retailer room.'
        USING ERRCODE = 'P0001';
    END IF;
  ELSE
    IF v_order.device_id <> v_actor_id THEN
      RAISE EXCEPTION 'FORBIDDEN: Order does not belong to this device.'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  IF v_order.status = 'expired' THEN
    RAISE EXCEPTION 'ORDER_EXPIRED: Order has expired.'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_order.status NOT IN ('pending_acceptance', 'active') THEN
    RAISE EXCEPTION 'ORDER_NOT_ACTIVE: Order is not active (status: %).', v_order.status
      USING ERRCODE = 'P0001';
  END IF;

  IF v_actor = 'seller' THEN
    IF v_order.status = 'pending_acceptance' THEN
      UPDATE public.orders
      SET status = 'refused_seller'
      WHERE id = v_order.id
      RETURNING * INTO v_refused;

      FOR v_item IN
        SELECT product_id, quantity
        FROM public.order_items
        WHERE order_id = v_order.id
      LOOP
        INSERT INTO public.retailer_stock (retailer_room, product_id, quantity)
        VALUES (v_order.retailer_room, v_item.product_id, v_item.quantity)
        ON CONFLICT (retailer_room, product_id)
        DO UPDATE SET quantity = public.retailer_stock.quantity + EXCLUDED.quantity;
      END LOOP;

      RETURN jsonb_build_object(
        'refused_order', to_jsonb(v_refused),
        'rerouted_order', NULL,
        'routing_diagnostics', NULL,
        'penalty_applied_inr', 0
      );
    END IF;

    RETURN public._refuse_and_reroute_core(v_order, true);
  END IF;

  v_ref_time := COALESCE(v_order.accepted_at, v_order.created_at);
  v_elapsed_sec := extract(epoch FROM (now() - v_ref_time));
  IF v_elapsed_sec < 300 THEN
    v_remaining_sec := ceil(300 - v_elapsed_sec)::integer;
    RAISE EXCEPTION 'TOO_EARLY: "Seller not responding" unlocks after 5 minutes (%s remaining).', v_remaining_sec
      USING ERRCODE = 'P0001',
            DETAIL = jsonb_build_object('retryAfterSeconds', v_remaining_sec)::text;
  END IF;

  v_consumer := public._ensure_consumer_device_for_update(v_actor_id);

  SELECT COALESCE(array_agg(ts ORDER BY ts ASC), '{}'::timestamptz[])
  INTO v_recent_refusals
  FROM unnest(COALESCE(v_consumer.refusal_timestamps, '{}'::timestamptz[])) AS ts
  WHERE now() - ts <= interval '24 hours';

  IF COALESCE(array_length(v_recent_refusals, 1), 0) >= 1 THEN
    UPDATE public.consumer_devices
    SET refusal_timestamps = array_append(v_recent_refusals, now())
    WHERE device_id = v_consumer.device_id;

    v_cancelled := public._cancel_order_core(v_order);
    RETURN jsonb_build_object(
      'treated_as_cancellation', true,
      'order', v_cancelled -> 'order',
      'rerouted_order', NULL,
      'routing_diagnostics', NULL,
      'consumer', v_cancelled -> 'consumer'
    );
  END IF;

  UPDATE public.consumer_devices
  SET refusal_timestamps = array_append(v_recent_refusals, now())
  WHERE device_id = v_consumer.device_id
  RETURNING * INTO v_consumer;

  v_reroute := public._refuse_and_reroute_core(v_order, false);
  RETURN jsonb_build_object(
    'treated_as_cancellation', false,
    'order', v_reroute -> 'refused_order',
    'rerouted_order', v_reroute -> 'rerouted_order',
    'routing_diagnostics', v_reroute -> 'routing_diagnostics',
    'consumer', to_jsonb(v_consumer)
  );
END;
$$;

REVOKE ALL ON FUNCTION public._refuse_and_reroute_core(public.orders, boolean) FROM PUBLIC, anon, authenticated;
