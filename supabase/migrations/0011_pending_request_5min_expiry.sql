-- 5-minute (300s) acceptance window for pending_acceptance requests (20-minute expiry still applies once accepted)

CREATE OR REPLACE FUNCTION public._place_order_core(
  p_consumer public.consumer_devices,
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
  v_norm_room text;
  v_target_room text;
  v_excluded text[];
  v_line record;
  v_product public.products;
  v_bag_products jsonb := '[]'::jsonb;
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
  v_diag_msg text;
  v_diag jsonb;
  v_recent text[];
BEGIN
  IF p_delivery_type NOT IN ('pickup', 'delivery') THEN
    RAISE EXCEPTION 'INVALID_INPUT: delivery_type must be pickup or delivery.'
      USING ERRCODE = 'P0001';
  END IF;

  v_norm_room := NULLIF(btrim(COALESCE(p_consumer_room, '')), '');
  IF p_delivery_type = 'delivery' AND v_norm_room IS NULL THEN
    RAISE EXCEPTION 'INVALID_INPUT: consumer_room is required when delivery_type is delivery.'
      USING ERRCODE = 'P0001';
  END IF;

  v_target_room := NULLIF(btrim(COALESCE(p_target_retailer_room, '')), '');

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
    v_total_units := v_total_units + v_line.quantity;
  END LOOP;

  v_excluded := COALESCE(p_excluded_rooms, '{}'::text[]);

  FOR v_retailer IN
    SELECT *
    FROM public.retailers
    ORDER BY room_number ASC
    FOR UPDATE
  LOOP
    IF (v_target_room IS NULL OR v_retailer.room_number = v_target_room)
       AND v_retailer.is_open
       AND NOT public._is_retailer_frozen(v_retailer, v_now)
       AND (v_retailer.closed_until IS NULL OR v_retailer.closed_until <= v_now)
       AND v_retailer.last_seen >= v_now - interval '3 minutes'
       AND NOT (v_retailer.room_number = ANY(v_excluded))
       AND (v_norm_room IS NULL OR lower(btrim(v_retailer.room_number)) <> lower(v_norm_room))
       AND (p_delivery_type <> 'delivery' OR v_retailer.offers_delivery)
       AND NOT EXISTS (
         SELECT 1 FROM public.orders o
         WHERE o.retailer_room = v_retailer.room_number
           AND o.status IN ('pending_acceptance', 'active')
       )
    THEN
      v_eligible_rooms := array_append(v_eligible_rooms, v_retailer);
    END IF;
  END LOOP;

  IF array_length(v_eligible_rooms, 1) > 0 THEN
    PERFORM 1
    FROM public.retailer_stock rs
    WHERE rs.retailer_room IN (SELECT r.room_number FROM unnest(v_eligible_rooms) r)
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

    IF v_target_room IS NOT NULL THEN
      v_diag_msg := format(
        'Room %s is currently unavailable or lacks sufficient stock for your bag (%s).',
        v_target_room,
        v_blocking_names
      );
    ELSIF COALESCE(array_length(v_eligible_rooms, 1), 0) = 0 THEN
      v_diag_msg := format(
        'No eligible seller room is currently available for your bag (%s). You can try again shortly or place a second order once an active order completes.',
        v_blocking_names
      );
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

  -- Resolve per-retailer prices & decrement retailer_stock atomically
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

  UPDATE public.retailers
  SET last_assigned_at = v_now
  WHERE room_number = v_chosen.room_number;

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

  RETURN jsonb_build_object(
    'order', to_jsonb(v_order),
    'items', v_order_items,
    'secret_letter', NULL,
    'retailer_name', v_chosen.seller_name,
    'retailer_upi_id', ''
  );
END;
$$;

REVOKE ALL ON FUNCTION public._place_order_core(public.consumer_devices, jsonb, text, text, text[], text, text) FROM PUBLIC, anon, authenticated;
