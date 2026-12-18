-- Require and store normalized 10-digit consumer mobile number on orders (orders.consumer_phone).
-- Enforces server/RPC validation, propagates consumer_phone on reroutes, and masks consumer_phone on pending seller dashboard views.

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS consumer_phone text NULL;

ALTER TABLE public.orders
  DROP CONSTRAINT IF EXISTS orders_consumer_phone_check;

ALTER TABLE public.orders
  ADD CONSTRAINT orders_consumer_phone_check
  CHECK (consumer_phone IS NULL OR consumer_phone ~ '^[6-9][0-9]{9}$') NOT VALID;

CREATE OR REPLACE FUNCTION public._normalize_indian_mobile_10(p_raw text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_digits text;
BEGIN
  v_digits := regexp_replace(COALESCE(p_raw, ''), '\D', '', 'g');
  IF length(v_digits) = 12 AND left(v_digits, 2) = '91' THEN
    v_digits := substring(v_digits FROM 3);
  ELSIF length(v_digits) = 11 AND left(v_digits, 1) = '0' THEN
    v_digits := substring(v_digits FROM 2);
  END IF;
  RETURN NULLIF(v_digits, '');
END;
$$;

REVOKE ALL ON FUNCTION public._normalize_indian_mobile_10(text) FROM PUBLIC, anon, authenticated;

DROP FUNCTION IF EXISTS public._place_order_core(public.consumer_devices, jsonb, text, text, text[], text, text);

CREATE OR REPLACE FUNCTION public._place_order_core(
  p_consumer public.consumer_devices,
  p_items jsonb,
  p_delivery_type text,
  p_consumer_room text DEFAULT NULL,
  p_excluded_rooms text[] DEFAULT '{}'::text[],
  p_rerouted_from_order_id text DEFAULT NULL,
  p_target_retailer_room text DEFAULT NULL,
  p_consumer_phone text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_norm_room text;
  v_target_room text;
  v_clean_phone text;
  v_excluded text[];
  v_line record;
  v_product public.products;
  v_bag_products jsonb := '[]'::jsonb;
  v_bag_product_ids text[] := '{}';
  v_subtotal integer := 0;
  v_total_units integer := 0;
  v_delivery_fee integer := 0;
  v_total_payable integer := 0;
  v_retailer public.retailers;
  v_eligible_rooms public.retailers[] := '{}';
  v_stocked_rooms public.retailers[] := '{}';
  v_chosen public.retailers;
  v_chosen_found boolean := false;
  v_r public.retailers;
  v_has_all boolean;
  v_qty integer;
  v_unit_price integer;
  v_req_qty integer;
  v_pid text;
  v_pname text;
  v_pprice integer;
  v_order_id text;
  v_secret_letter text;
  v_letters text[] := ARRAY['A', 'K', 'P', 'T'];
  v_now timestamptz := now();
  v_expires timestamptz := v_now + interval '5 minutes';
  v_order public.orders;
  v_order_items jsonb := '[]'::jsonb;
  v_item_row public.order_items;
  v_blocking jsonb := '[]'::jsonb;
  v_insufficient jsonb := '[]'::jsonb;
  v_max_avail integer;
  v_best_room text := NULL;
  v_best_matched_count integer := -1;
  v_best_matched_qty integer := -1;
  v_matched_count integer;
  v_matched_qty integer;
  v_blocking_names text;
  v_zero_names text;
  v_partial_names text;
  v_partial_count integer := 0;
  v_first_partial_name text;
  v_first_partial_qty integer;
  v_diag_msg text;
  v_diag jsonb;
  v_recent text[];
BEGIN
  IF p_delivery_type NOT IN ('pickup', 'delivery') THEN
    RAISE EXCEPTION 'INVALID_INPUT: delivery_type must be pickup or delivery.'
      USING ERRCODE = 'P0001';
  END IF;

  v_norm_room := NULLIF(upper(btrim(COALESCE(p_consumer_room, ''))), '');
  IF p_delivery_type = 'delivery' AND v_norm_room IS NULL THEN
    RAISE EXCEPTION 'INVALID_INPUT: consumer_room is required when delivery_type is delivery.'
      USING ERRCODE = 'P0001';
  END IF;

  v_clean_phone := public._normalize_indian_mobile_10(p_consumer_phone);
  IF v_clean_phone IS NULL AND p_rerouted_from_order_id IS NOT NULL THEN
    SELECT o.consumer_phone
    INTO v_clean_phone
    FROM public.orders o
    WHERE o.id = p_rerouted_from_order_id;
  END IF;
  IF v_clean_phone IS NULL OR v_clean_phone !~ '^[6-9][0-9]{9}$' THEN
    RAISE EXCEPTION 'INVALID_INPUT: Enter a valid 10-digit mobile number'
      USING ERRCODE = 'P0001';
  END IF;

  v_target_room := NULLIF(upper(btrim(COALESCE(p_target_retailer_room, ''))), '');

  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'INVALID_INPUT: Bag must contain at least one item.'
      USING ERRCODE = 'P0001';
  END IF;

  FOR v_line IN
    SELECT
      btrim(elem ->> 'product_id') AS product_id,
      min((elem ->> 'quantity')::integer)::integer AS min_quantity,
      sum((elem ->> 'quantity')::integer)::integer AS quantity
    FROM jsonb_array_elements(p_items) AS elem
    GROUP BY btrim(elem ->> 'product_id')
    ORDER BY btrim(elem ->> 'product_id') ASC
  LOOP
    IF v_line.product_id IS NULL OR v_line.product_id = '' OR v_line.min_quantity IS NULL OR v_line.min_quantity <= 0 OR v_line.quantity IS NULL OR v_line.quantity <= 0 THEN
      RAISE EXCEPTION 'INVALID_INPUT: Each bag item must have a valid product_id and positive integer quantity.'
        USING ERRCODE = 'P0001';
    END IF;

    SELECT * INTO v_product
    FROM public.products
    WHERE id = v_line.product_id;

    IF NOT FOUND OR v_product.is_removed THEN
      RAISE EXCEPTION 'PRODUCT_NOT_FOUND: Product ''%'' does not exist.', v_line.product_id
        USING ERRCODE = 'P0001';
    END IF;

    IF NOT v_product.is_active THEN
      RAISE EXCEPTION 'PRODUCT_INACTIVE: Product ''%'' is currently inactive.', v_product.name
        USING ERRCODE = 'P0001';
    END IF;

    v_bag_products := v_bag_products || jsonb_build_array(
      jsonb_build_object(
        'product_id', v_product.id,
        'product_name', v_product.name,
        'uniform_price_inr', v_product.uniform_price_inr,
        'quantity', v_line.quantity
      )
    );
    v_bag_product_ids := array_append(v_bag_product_ids, v_product.id);
    v_total_units := v_total_units + v_line.quantity;
  END LOOP;

  v_excluded := COALESCE(p_excluded_rooms, '{}'::text[]);

  -- Keep all open, non-frozen retailers eligible 24/7 regardless of last_seen heartbeat timestamp.
  FOR v_retailer IN
    SELECT *
    FROM public.retailers
    ORDER BY room_number ASC
  LOOP
    IF (v_target_room IS NULL OR upper(btrim(v_retailer.room_number)) = v_target_room)
       AND v_retailer.is_open
       AND NOT public._is_retailer_frozen(v_retailer, v_now)
       AND (v_retailer.closed_until IS NULL OR v_retailer.closed_until <= v_now)
       AND NOT (v_retailer.room_number = ANY(v_excluded))
       AND (v_norm_room IS NULL OR upper(btrim(v_retailer.room_number)) <> v_norm_room)
       AND (p_delivery_type <> 'delivery' OR v_retailer.offers_delivery)
    THEN
      v_eligible_rooms := array_append(v_eligible_rooms, v_retailer);
    END IF;
  END LOOP;

  IF array_length(v_eligible_rooms, 1) > 0 THEN
    PERFORM 1
    FROM public.retailer_stock rs
    WHERE rs.retailer_room IN (SELECT r.room_number FROM unnest(v_eligible_rooms) r)
      AND rs.product_id = ANY(v_bag_product_ids)
    ORDER BY rs.retailer_room ASC, rs.product_id ASC
    FOR UPDATE;

    FOREACH v_r IN ARRAY v_eligible_rooms LOOP
      v_has_all := true;
      FOR v_line IN
        SELECT
          (x ->> 'product_id') AS product_id,
          (x ->> 'quantity')::integer AS quantity
        FROM jsonb_array_elements(v_bag_products) x
      LOOP
        SELECT COALESCE(rs.quantity, 0)
        INTO v_qty
        FROM public.retailer_stock rs
        WHERE rs.retailer_room = v_r.room_number
          AND rs.product_id = v_line.product_id;

        IF COALESCE(v_qty, 0) < v_line.quantity THEN
          v_has_all := false;
          EXIT;
        END IF;
      END LOOP;

      IF v_has_all THEN
        v_stocked_rooms := array_append(v_stocked_rooms, v_r);
      END IF;
    END LOOP;
  END IF;

  IF COALESCE(array_length(v_stocked_rooms, 1), 0) > 0 THEN
    v_recent := COALESCE(p_consumer.recent_seller_rooms, '{}'::text[]);

    SELECT *
    INTO v_chosen
    FROM unnest(v_stocked_rooms) sr
    WHERE NOT (sr.room_number = ANY(v_recent))
    ORDER BY sr.last_assigned_at ASC NULLS FIRST, sr.room_number ASC
    LIMIT 1;

    IF FOUND THEN
      v_chosen_found := true;
    ELSE
      SELECT *
      INTO v_chosen
      FROM unnest(v_stocked_rooms) sr
      ORDER BY sr.last_assigned_at ASC NULLS FIRST, sr.room_number ASC
      LIMIT 1;
      v_chosen_found := FOUND;
    END IF;
  END IF;

  IF NOT v_chosen_found THEN
    FOR v_line IN
      SELECT
        (x ->> 'product_id') AS product_id,
        (x ->> 'product_name') AS product_name,
        (x ->> 'quantity')::integer AS quantity
      FROM jsonb_array_elements(v_bag_products) x
    LOOP
      v_max_avail := 0;
      IF COALESCE(array_length(v_eligible_rooms, 1), 0) > 0 THEN
        SELECT COALESCE(max(rs.quantity), 0)
        INTO v_max_avail
        FROM public.retailer_stock rs
        WHERE rs.product_id = v_line.product_id
          AND rs.retailer_room IN (SELECT r.room_number FROM unnest(v_eligible_rooms) r);
      END IF;

      IF COALESCE(v_max_avail, 0) < v_line.quantity THEN
        v_insufficient := v_insufficient || jsonb_build_array(
          jsonb_build_object(
            'product_id', v_line.product_id,
            'product_name', v_line.product_name,
            'requested_quantity', v_line.quantity,
            'max_available_in_any_eligible_room', COALESCE(v_max_avail, 0),
            'reason', 'insufficient_stock'
          )
        );
      END IF;
    END LOOP;

    v_blocking := v_insufficient;

    IF jsonb_array_length(v_blocking) = 0 AND COALESCE(array_length(v_eligible_rooms, 1), 0) > 0 THEN
      FOREACH v_r IN ARRAY v_eligible_rooms LOOP
        v_matched_count := 0;
        v_matched_qty := 0;
        FOR v_line IN
          SELECT
            (x ->> 'product_id') AS product_id,
            (x ->> 'quantity')::integer AS quantity
          FROM jsonb_array_elements(v_bag_products) x
        LOOP
          SELECT COALESCE(rs.quantity, 0)
          INTO v_qty
          FROM public.retailer_stock rs
          WHERE rs.retailer_room = v_r.room_number
            AND rs.product_id = v_line.product_id;
          IF COALESCE(v_qty, 0) >= v_line.quantity THEN
            v_matched_count := v_matched_count + 1;
            v_matched_qty := v_matched_qty + v_line.quantity;
          END IF;
        END LOOP;

        IF v_matched_count > v_best_matched_count
           OR (v_matched_count = v_best_matched_count AND v_matched_qty > v_best_matched_qty) THEN
          v_best_matched_count := v_matched_count;
          v_best_matched_qty := v_matched_qty;
          v_best_room := v_r.room_number;
        END IF;
      END LOOP;

      FOR v_line IN
        SELECT
          (x ->> 'product_id') AS product_id,
          (x ->> 'product_name') AS product_name,
          (x ->> 'quantity')::integer AS quantity
        FROM jsonb_array_elements(v_bag_products) x
      LOOP
        SELECT COALESCE(rs.quantity, 0)
        INTO v_qty
        FROM public.retailer_stock rs
        WHERE rs.retailer_room = v_best_room
          AND rs.product_id = v_line.product_id;

        IF COALESCE(v_qty, 0) < v_line.quantity THEN
          SELECT COALESCE(max(rs.quantity), 0)
          INTO v_max_avail
          FROM public.retailer_stock rs
          WHERE rs.product_id = v_line.product_id
            AND rs.retailer_room IN (SELECT r.room_number FROM unnest(v_eligible_rooms) r);

          v_blocking := v_blocking || jsonb_build_array(
            jsonb_build_object(
              'product_id', v_line.product_id,
              'product_name', v_line.product_name,
              'requested_quantity', v_line.quantity,
              'max_available_in_any_eligible_room', COALESCE(v_max_avail, 0),
              'reason', 'split_across_rooms'
            )
          );
        END IF;
      END LOOP;
    END IF;

    SELECT COALESCE(string_agg(b ->> 'product_name', ', '), '')
    INTO v_blocking_names
    FROM jsonb_array_elements(v_blocking) b;

    SELECT COALESCE(string_agg(b ->> 'product_name', ', '), '')
    INTO v_zero_names
    FROM jsonb_array_elements(v_insufficient) b
    WHERE (b ->> 'max_available_in_any_eligible_room')::integer = 0;

    SELECT
      count(*)::integer,
      min(b ->> 'product_name'),
      min((b ->> 'max_available_in_any_eligible_room')::integer),
      COALESCE(
        string_agg(
          format('%s (only %s left in stock)', b ->> 'product_name', b ->> 'max_available_in_any_eligible_room'),
          ', '
        ),
        ''
      )
    INTO v_partial_count, v_first_partial_name, v_first_partial_qty, v_partial_names
    FROM jsonb_array_elements(v_insufficient) b
    WHERE (b ->> 'max_available_in_any_eligible_room')::integer > 0;

    IF v_target_room IS NOT NULL AND COALESCE(array_length(v_eligible_rooms, 1), 0) = 0 THEN
      v_diag_msg := format(
        'Room %s is currently offline or unavailable for your bag (%s).',
        v_target_room,
        v_blocking_names
      );
    ELSIF COALESCE(array_length(v_eligible_rooms, 1), 0) = 0 THEN
      v_diag_msg := format(
        'No eligible seller room is currently available for your bag (%s). Please check item availability or try again shortly.',
        v_blocking_names
      );
    ELSIF jsonb_array_length(v_insufficient) > 0 THEN
      IF v_zero_names <> '' AND v_partial_names <> '' THEN
        v_diag_msg := format(
          'Out of stock / reserved by another order: %s. Only limited stock remaining for: %s.',
          v_zero_names,
          v_partial_names
        );
      ELSIF v_zero_names <> '' THEN
        v_diag_msg := format(
          'Out of stock / reserved by another order: %s. Remove or try again once pending orders finish.',
          v_zero_names
        );
      ELSIF v_partial_count = 1 THEN
        v_diag_msg := format(
          'Only %s left in stock for %s. Adjust quantities to place your order.',
          v_first_partial_qty,
          v_first_partial_name
        );
      ELSE
        v_diag_msg := format(
          'Only limited stock remaining: %s. Adjust quantities to place your order.',
          v_partial_names
        );
      END IF;
    ELSE
      v_diag_msg := format(
        'No single seller room currently holds all requested quantities together. Item(s) preventing single-room fulfillment: %s. Remove or adjust these item(s) now — you can place a second order once the first completes.',
        v_blocking_names
      );
    END IF;

    v_diag := jsonb_build_object(
      'eligible_rooms_without_stock_count', COALESCE(array_length(v_eligible_rooms, 1), 0),
      'blocking_items', v_blocking,
      'message', v_diag_msg
    );

    RAISE EXCEPTION 'NO_ELIGIBLE_RETAILER: %', v_diag_msg
      USING ERRCODE = 'P0001',
            DETAIL = v_diag::text;
  END IF;

  v_subtotal := 0;
  FOR v_line IN
    SELECT
      (x ->> 'product_id') AS product_id,
      (x ->> 'product_name') AS product_name,
      (x ->> 'uniform_price_inr')::integer AS uniform_price_inr,
      (x ->> 'quantity')::integer AS quantity
    FROM jsonb_array_elements(v_bag_products) x
    ORDER BY (x ->> 'product_id') ASC
  LOOP
    UPDATE public.retailer_stock
    SET quantity = quantity - v_line.quantity
    WHERE retailer_room = v_chosen.room_number
      AND product_id = v_line.product_id
      AND quantity >= v_line.quantity
    RETURNING COALESCE(price_inr, v_line.uniform_price_inr) INTO v_unit_price;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'INVALID_INPUT: Insufficient stock for product % in room %.', v_line.product_id, v_chosen.room_number
        USING ERRCODE = 'P0001';
    END IF;

    v_subtotal := v_subtotal + (v_unit_price * v_line.quantity);
  END LOOP;

  v_delivery_fee := CASE WHEN p_delivery_type = 'delivery' THEN 5 ELSE 0 END;
  v_total_payable := v_subtotal + v_delivery_fee;
  v_order_id := 'ord_' || gen_random_uuid()::text;
  v_secret_letter := v_letters[1 + floor(random() * 4)::integer];
  IF v_secret_letter IS NULL THEN
    v_secret_letter := 'A';
  END IF;

  INSERT INTO public.orders (
    id,
    device_id,
    retailer_room,
    delivery_type,
    delivery_fee_inr,
    consumer_room,
    consumer_phone,
    subtotal_inr,
    total_payable_inr,
    commission_inr,
    status,
    rerouted_from_order_id,
    wrong_attempts,
    is_flagged,
    created_at,
    expires_at,
    accepted_at,
    completed_at
  )
  VALUES (
    v_order_id,
    p_consumer.device_id,
    v_chosen.room_number,
    p_delivery_type,
    v_delivery_fee,
    v_norm_room,
    v_clean_phone,
    v_subtotal,
    v_total_payable,
    v_total_units,
    'pending_acceptance',
    p_rerouted_from_order_id,
    0,
    false,
    v_now,
    v_expires,
    NULL,
    NULL
  )
  RETURNING * INTO v_order;

  FOR v_line IN
    SELECT
      (x ->> 'product_id') AS product_id,
      (x ->> 'product_name') AS product_name,
      (x ->> 'uniform_price_inr')::integer AS uniform_price_inr,
      (x ->> 'quantity')::integer AS quantity
    FROM jsonb_array_elements(v_bag_products) x
  LOOP
    v_pid := v_line.product_id;
    v_pname := v_line.product_name;
    v_req_qty := v_line.quantity;

    SELECT COALESCE(rs.price_inr, v_line.uniform_price_inr)
    INTO v_pprice
    FROM public.retailer_stock rs
    WHERE rs.retailer_room = v_chosen.room_number
      AND rs.product_id = v_pid;

    INSERT INTO public.order_items (
      id,
      order_id,
      product_id,
      product_name,
      unit_price_inr,
      quantity,
      line_total_inr
    )
    VALUES (
      'item_' || gen_random_uuid()::text,
      v_order_id,
      v_pid,
      v_pname,
      v_pprice,
      v_req_qty,
      v_pprice * v_req_qty
    )
    RETURNING * INTO v_item_row;

    v_order_items := v_order_items || jsonb_build_array(to_jsonb(v_item_row));
  END LOOP;

  INSERT INTO public.order_secrets (order_id, letter)
  VALUES (v_order_id, v_secret_letter);

  UPDATE public.retailers
  SET last_assigned_at = v_now
  WHERE room_number = v_chosen.room_number;

  RETURN jsonb_build_object(
    'order', to_jsonb(v_order),
    'items', v_order_items,
    'secret_letter', NULL,
    'retailer_name', v_chosen.seller_name,
    'retailer_upi_id', ''
  );
END;
$$;

REVOKE ALL ON FUNCTION public._place_order_core(public.consumer_devices, jsonb, text, text, text[], text, text, text) FROM PUBLIC, anon, authenticated;

DROP FUNCTION IF EXISTS public.place_order(text, jsonb, text, text, text[], text, text);

CREATE OR REPLACE FUNCTION public.place_order(
  p_device_id text,
  p_items jsonb,
  p_delivery_type text,
  p_consumer_room text DEFAULT NULL,
  p_excluded_rooms text[] DEFAULT '{}'::text[],
  p_rerouted_from_order_id text DEFAULT NULL,
  p_target_retailer_room text DEFAULT NULL,
  p_consumer_phone text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_consumer public.consumer_devices;
  v_clean_consumer_room text;
  v_clean_target_room text;
  v_clean_phone text;
  v_result jsonb;
  v_order_id text;
  v_updated_order public.orders;
BEGIN
  v_clean_consumer_room := NULLIF(upper(btrim(COALESCE(p_consumer_room, ''))), '');
  IF v_clean_consumer_room IS NOT NULL AND NOT public._is_valid_room_number(v_clean_consumer_room) THEN
    RAISE EXCEPTION 'INVALID_INPUT: Enter a valid 4-character room number: 101–930 followed by A, B, C, or D (e.g., 714D).'
      USING ERRCODE = 'P0001';
  END IF;

  v_clean_target_room := NULLIF(upper(btrim(COALESCE(p_target_retailer_room, ''))), '');
  IF v_clean_target_room IS NOT NULL AND NOT public._is_valid_room_number(v_clean_target_room) THEN
    RAISE EXCEPTION 'INVALID_INPUT: Enter a valid 4-character room number: 101–930 followed by A, B, C, or D (e.g., 714D).'
      USING ERRCODE = 'P0001';
  END IF;

  v_clean_phone := public._normalize_indian_mobile_10(p_consumer_phone);
  IF v_clean_phone IS NULL OR v_clean_phone !~ '^[6-9][0-9]{9}$' THEN
    RAISE EXCEPTION 'INVALID_INPUT: Enter a valid 10-digit mobile number'
      USING ERRCODE = 'P0001';
  END IF;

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
      AND status IN ('pending_acceptance', 'pending_confirmation', 'active')
  ) THEN
    RAISE EXCEPTION 'ACTIVE_ORDER_EXISTS: You already have an active order in progress. Complete or cancel it before placing another.'
      USING ERRCODE = 'P0001';
  END IF;

  v_result := public._place_order_core(
    v_consumer,
    p_items,
    p_delivery_type,
    v_clean_consumer_room,
    p_excluded_rooms,
    p_rerouted_from_order_id,
    v_clean_target_room,
    v_clean_phone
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

REVOKE ALL ON FUNCTION public.place_order(text, jsonb, text, text, text[], text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.place_order(text, jsonb, text, text, text[], text, text, text) TO service_role;

CREATE OR REPLACE FUNCTION public.get_seller_dashboard(p_retailer_room text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_room text;
  v_retailer public.retailers;
  v_products jsonb := '[]'::jsonb;
  v_recent_orders jsonb := '[]'::jsonb;
  v_active_orders jsonb := '[]'::jsonb;
  v_active_order jsonb := NULL;
  v_claims jsonb := '[]'::jsonb;
BEGIN
  v_room := public._resolve_retailer_room(p_retailer_room);
  PERFORM public.expire_stale_orders();

  SELECT * INTO v_retailer
  FROM public.retailers
  WHERE room_number = v_room;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RETAILER_NOT_FOUND: Retailer room % not found.', v_room
      USING ERRCODE = 'P0001';
  END IF;

  SELECT COALESCE(jsonb_agg(
    to_jsonb(p) || jsonb_build_object(
      'quantity', COALESCE(rs.quantity, 0),
      'price_inr', rs.price_inr,
      'effective_price_inr', COALESCE(rs.price_inr, p.uniform_price_inr),
      'effective_image_url', COALESCE(NULLIF(rs.image_url, ''), p.image_url)
    )
    ORDER BY p.category ASC, p.name ASC
  ), '[]'::jsonb)
  INTO v_products
  FROM public.products p
  LEFT JOIN public.retailer_stock rs
    ON rs.retailer_room = v_room
   AND rs.product_id = p.id
  WHERE p.is_removed = false
    AND (p.created_by_room IS NULL OR p.created_by_room = v_room);

  WITH seller_ords AS (
    SELECT o.*
    FROM public.orders o
    WHERE o.retailer_room = v_room
    ORDER BY o.created_at DESC
    LIMIT 25
  ),
  hydrated_recent AS (
    SELECT jsonb_build_object(
      'order', CASE
        WHEN so.status IN ('pending_acceptance', 'pending_confirmation')
          THEN to_jsonb(so) || jsonb_build_object('consumer_phone', NULL)
        ELSE to_jsonb(so)
      END,
      'items', COALESCE((
        SELECT jsonb_agg(to_jsonb(oi) ORDER BY oi.id)
        FROM public.order_items oi
        WHERE oi.order_id = so.id
      ), '[]'::jsonb),
      'keypad_locked', (so.is_flagged OR so.wrong_attempts >= 2)
    ) AS view_json,
    so.created_at
    FROM seller_ords so
  ),
  open_ords AS (
    SELECT o.*
    FROM public.orders o
    WHERE o.retailer_room = v_room
      AND o.status IN ('pending_acceptance', 'pending_confirmation', 'active')
    ORDER BY o.created_at ASC
  ),
  hydrated_open AS (
    SELECT jsonb_build_object(
      'order', CASE
        WHEN oo.status IN ('pending_acceptance', 'pending_confirmation')
          THEN to_jsonb(oo) || jsonb_build_object('consumer_phone', NULL)
        ELSE to_jsonb(oo)
      END,
      'items', COALESCE((
        SELECT jsonb_agg(to_jsonb(oi) ORDER BY oi.id)
        FROM public.order_items oi
        WHERE oi.order_id = oo.id
      ), '[]'::jsonb),
      'keypad_locked', (oo.is_flagged OR oo.wrong_attempts >= 2)
    ) AS view_json,
    oo.created_at
    FROM open_ords oo
  )
  SELECT
    COALESCE((SELECT jsonb_agg(hr.view_json ORDER BY hr.created_at DESC) FROM hydrated_recent hr), '[]'::jsonb),
    COALESCE((SELECT jsonb_agg(ho.view_json ORDER BY ho.created_at ASC) FROM hydrated_open ho), '[]'::jsonb),
    (SELECT ho2.view_json FROM hydrated_open ho2 ORDER BY ho2.created_at ASC LIMIT 1)
  INTO v_recent_orders, v_active_orders, v_active_order;

  SELECT COALESCE(jsonb_agg(to_jsonb(rc) ORDER BY rc.created_at DESC), '[]'::jsonb)
  INTO v_claims
  FROM public.reward_claims rc
  WHERE rc.assigned_retailer_room = v_room;

  RETURN jsonb_build_object(
    'retailer', public._to_public_retailer(v_retailer),
    'products', v_products,
    'active_order', v_active_order,
    'active_orders', v_active_orders,
    'recent_orders', v_recent_orders,
    'reward_claims', v_claims
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_seller_dashboard(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_seller_dashboard(text) TO authenticated, service_role;
