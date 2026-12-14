-- Ensure multi-consumer concurrent orders per online retailer and clear item-level
-- out-of-stock / reserved-by-another-order diagnostics in Supabase.

DROP INDEX IF EXISTS public.idx_orders_one_active_per_retailer;

CREATE OR REPLACE FUNCTION public.get_catalog_availability()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_online_count integer := 0;
  v_eligible_count integer := 0;
  v_delivery_count integer := 0;
  v_products jsonb := '[]'::jsonb;
  v_listings jsonb := '[]'::jsonb;
BEGIN
  PERFORM public.expire_stale_orders();

  WITH online_rooms AS (
    SELECT r.room_number, r.seller_name, r.offers_delivery
    FROM public.retailers r
    WHERE r.is_open = true
      AND NOT public._is_retailer_frozen(r, now())
      AND (r.closed_until IS NULL OR r.closed_until <= now())
      AND r.last_seen >= now() - interval '3 minutes'
  )
  SELECT
    (SELECT count(*) FROM online_rooms)::integer,
    (SELECT count(*) FROM online_rooms)::integer,
    (SELECT count(*) FROM online_rooms WHERE offers_delivery = true)::integer
  INTO v_online_count, v_eligible_count, v_delivery_count;

  WITH eligible_rooms AS (
    SELECT r.room_number, r.offers_delivery
    FROM public.retailers r
    WHERE r.is_open = true
      AND NOT public._is_retailer_frozen(r, now())
      AND (r.closed_until IS NULL OR r.closed_until <= now())
      AND r.last_seen >= now() - interval '3 minutes'
  ),
  product_stats AS (
    SELECT
      p.id,
      p.name,
      p.category,
      p.uniform_price_inr,
      p.image_url,
      p.icon_key,
      p.is_active,
      p.needs_admin_audit,
      p.created_by_room,
      p.is_removed,
      COALESCE(
        count(er.room_number) FILTER (
          WHERE COALESCE(rs.quantity, 0) > 0
            AND (p.created_by_room IS NULL OR p.created_by_room = er.room_number)
        ),
        0
      )::integer AS available_in_eligible_rooms,
      COALESCE(
        max(rs.quantity) FILTER (
          WHERE er.room_number IS NOT NULL
            AND (p.created_by_room IS NULL OR p.created_by_room = er.room_number)
        ),
        0
      )::integer AS max_single_room_quantity,
      COALESCE(
        bool_or(
          er.offers_delivery
          AND COALESCE(rs.quantity, 0) > 0
          AND (p.created_by_room IS NULL OR p.created_by_room = er.room_number)
        ),
        false
      ) AS delivery_available
    FROM public.products p
    LEFT JOIN eligible_rooms er ON true
    LEFT JOIN public.retailer_stock rs
      ON rs.retailer_room = er.room_number
     AND rs.product_id = p.id
    WHERE p.is_active = true
      AND p.is_removed = false
    GROUP BY p.id
    ORDER BY p.category ASC, p.name ASC
  )
  SELECT COALESCE(jsonb_agg(to_jsonb(ps) ORDER BY ps.category ASC, ps.name ASC), '[]'::jsonb)
  INTO v_products
  FROM product_stats ps;

  WITH online_rooms AS (
    SELECT
      r.room_number,
      r.seller_name,
      r.offers_delivery,
      false AS is_busy
    FROM public.retailers r
    WHERE r.is_open = true
      AND NOT public._is_retailer_frozen(r, now())
      AND (r.closed_until IS NULL OR r.closed_until <= now())
      AND r.last_seen >= now() - interval '3 minutes'
  ),
  listing_rows AS (
    SELECT
      (o.room_number || '::' || p.id) AS listing_id,
      o.room_number AS retailer_room,
      o.seller_name,
      o.offers_delivery,
      o.is_busy,
      p.id AS product_id,
      p.name,
      p.category,
      COALESCE(rs.price_inr, p.uniform_price_inr) AS price_inr,
      COALESCE(NULLIF(rs.image_url, ''), p.image_url) AS image_url,
      p.icon_key,
      rs.quantity,
      p.created_by_room
    FROM online_rooms o
    JOIN public.retailer_stock rs ON rs.retailer_room = o.room_number
    JOIN public.products p ON p.id = rs.product_id
    WHERE rs.quantity > 0
      AND p.is_active = true
      AND p.is_removed = false
      AND (p.created_by_room IS NULL OR p.created_by_room = o.room_number)
    ORDER BY p.category ASC, p.name ASC, o.room_number ASC
  )
  SELECT COALESCE(jsonb_agg(to_jsonb(lr)), '[]'::jsonb)
  INTO v_listings
  FROM listing_rows lr;

  RETURN jsonb_build_object(
    'products', v_products,
    'listings', v_listings,
    'online_sellers_count', v_online_count,
    'eligible_sellers_count', v_eligible_count,
    'delivery_sellers_count', v_delivery_count
  );
END;
$$;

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
  v_zero_names text;
  v_partial_names text;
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

    SELECT COALESCE(string_agg(b ->> 'product_name', ', '), '')
    INTO v_zero_names
    FROM jsonb_array_elements(v_insufficient) b
    WHERE (b ->> 'max_available_in_any_eligible_room')::integer = 0;

    SELECT COALESCE(
      string_agg(
        format('%s (only %s left)', b ->> 'product_name', b ->> 'max_available_in_any_eligible_room'),
        ', '
      ),
      ''
    )
    INTO v_partial_names
    FROM jsonb_array_elements(v_insufficient) b
    WHERE (b ->> 'max_available_in_any_eligible_room')::integer > 0;

    IF v_target_room IS NOT NULL THEN
      v_diag_msg := format(
        'Room %s is currently offline or lacks unreserved stock for your bag (%s).',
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
          'Out of stock / reserved by another order: %s. Insufficient available stock for: %s.',
          v_zero_names,
          v_partial_names
        );
      ELSIF v_zero_names <> '' THEN
        v_diag_msg := format(
          'Out of stock / reserved by another order: %s. Remove or try again once pending orders finish.',
          v_zero_names
        );
      ELSE
        v_diag_msg := format(
          'Insufficient unreserved stock available: %s. Adjust quantities to place your order.',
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
  WHERE room_number = v_room
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RETAILER_NOT_FOUND: Retailer room % not found.', v_room
      USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.retailers
  SET last_seen = now()
  WHERE room_number = v_room
  RETURNING * INTO v_retailer;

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
    LIMIT 15
  ),
  hydrated_recent AS (
    SELECT jsonb_build_object(
      'order', to_jsonb(so),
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
      AND o.status IN ('pending_acceptance', 'active')
    ORDER BY o.created_at DESC
  ),
  hydrated_open AS (
    SELECT jsonb_build_object(
      'order', to_jsonb(oo),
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
    COALESCE((SELECT jsonb_agg(ho.view_json ORDER BY ho.created_at DESC) FROM hydrated_open ho), '[]'::jsonb),
    (SELECT ho2.view_json FROM hydrated_open ho2 ORDER BY ho2.created_at DESC LIMIT 1)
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
