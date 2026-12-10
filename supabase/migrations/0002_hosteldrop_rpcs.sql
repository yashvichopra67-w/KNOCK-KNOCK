-- HostelDrop Atomic Server-Side SECURITY DEFINER RPCs
-- All multi-step state transitions use FOR UPDATE row locks inside a single Postgres transaction.

-- Helper: resolve authenticated retailer room from JWT claim or trusted service_role parameter.
CREATE OR REPLACE FUNCTION public._resolve_retailer_room(p_retailer_room text DEFAULT NULL)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_claims jsonb;
  v_jwt_room text;
  v_role text;
  v_param_room text;
BEGIN
  v_claims := NULLIF(current_setting('request.jwt.claims', true), '')::jsonb;
  v_jwt_room := NULLIF(btrim(COALESCE(v_claims ->> 'room_number', '')), '');
  v_role := COALESCE(v_claims ->> 'role', '');
  v_param_room := NULLIF(btrim(COALESCE(p_retailer_room, '')), '');

  IF v_jwt_room IS NOT NULL THEN
    IF v_param_room IS NOT NULL AND v_param_room <> v_jwt_room THEN
      RAISE EXCEPTION 'FORBIDDEN: Token room_number does not match requested room.'
        USING ERRCODE = 'P0001';
    END IF;
    RETURN v_jwt_room;
  END IF;

  IF (v_role = 'service_role' OR current_user IN ('postgres', 'supabase_admin'))
     AND v_param_room IS NOT NULL THEN
    RETURN v_param_room;
  END IF;

  RAISE EXCEPTION 'FORBIDDEN: Retailer authentication token required.'
    USING ERRCODE = 'P0001';
END;
$$;

-- Helper: format retailer row as PublicRetailerView (adds derived is_frozen).
CREATE OR REPLACE FUNCTION public._to_public_retailer(p_r public.retailers)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
  SELECT to_jsonb(p_r) || jsonb_build_object('is_frozen', p_r.unpaid_dues_inr >= 20);
$$;

-- Helper: ensure consumer_devices row exists and return it locked FOR UPDATE.
CREATE OR REPLACE FUNCTION public._ensure_consumer_device_for_update(p_device_id text)
RETURNS public.consumer_devices
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_device_id text;
  v_row public.consumer_devices;
BEGIN
  v_device_id := btrim(COALESCE(p_device_id, ''));
  IF v_device_id = '' THEN
    RAISE EXCEPTION 'INVALID_INPUT: device_id is required.'
      USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO public.consumer_devices (device_id)
  VALUES (v_device_id)
  ON CONFLICT (device_id) DO NOTHING;

  SELECT *
  INTO v_row
  FROM public.consumer_devices
  WHERE device_id = v_device_id
  FOR UPDATE;

  RETURN v_row;
END;
$$;

-- 1. expire_stale_orders()
CREATE OR REPLACE FUNCTION public.expire_stale_orders()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_order public.orders;
  v_item record;
  v_expired jsonb := '[]'::jsonb;
BEGIN
  FOR v_order IN
    SELECT *
    FROM public.orders
    WHERE status = 'active'
      AND expires_at <= now()
    ORDER BY id ASC
    FOR UPDATE SKIP LOCKED
  LOOP
    UPDATE public.orders
    SET status = 'expired'
    WHERE id = v_order.id;

    v_order.status := 'expired';

    FOR v_item IN
      SELECT product_id, quantity
      FROM public.order_items
      WHERE order_id = v_order.id
      ORDER BY product_id ASC
    LOOP
      INSERT INTO public.retailer_stock (retailer_room, product_id, quantity)
      VALUES (v_order.retailer_room, v_item.product_id, v_item.quantity)
      ON CONFLICT (retailer_room, product_id)
      DO UPDATE SET quantity = public.retailer_stock.quantity + EXCLUDED.quantity;
    END LOOP;

    v_expired := v_expired || jsonb_build_array(to_jsonb(v_order));
  END LOOP;

  RETURN v_expired;
END;
$$;

-- 2. get_catalog_availability()
-- Returns active products and aggregate single-room stock availability without leaking retailer PINs, UPI IDs, or consumer device IDs.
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
BEGIN
  PERFORM public.expire_stale_orders();

  WITH online_rooms AS (
    SELECT r.room_number, r.offers_delivery
    FROM public.retailers r
    WHERE r.is_open = true
      AND r.unpaid_dues_inr < 20
      AND (r.closed_until IS NULL OR r.closed_until <= now())
      AND r.last_seen >= now() - interval '3 minutes'
  ),
  active_rooms AS (
    SELECT DISTINCT o.retailer_room
    FROM public.orders o
    WHERE o.status = 'active'
  ),
  eligible_rooms AS (
    SELECT o.room_number, o.offers_delivery
    FROM online_rooms o
    LEFT JOIN active_rooms a ON a.retailer_room = o.room_number
    WHERE a.retailer_room IS NULL
  )
  SELECT
    (SELECT count(*) FROM online_rooms)::integer,
    (SELECT count(*) FROM eligible_rooms)::integer,
    (SELECT count(*) FROM online_rooms WHERE offers_delivery = true)::integer
  INTO v_online_count, v_eligible_count, v_delivery_count;

  WITH eligible_rooms AS (
    SELECT r.room_number, r.offers_delivery
    FROM public.retailers r
    WHERE r.is_open = true
      AND r.unpaid_dues_inr < 20
      AND (r.closed_until IS NULL OR r.closed_until <= now())
      AND r.last_seen >= now() - interval '3 minutes'
      AND NOT EXISTS (
        SELECT 1 FROM public.orders o
        WHERE o.retailer_room = r.room_number
          AND o.status = 'active'
      )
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
      COALESCE(count(er.room_number) FILTER (WHERE COALESCE(rs.quantity, 0) > 0), 0)::integer AS available_in_eligible_rooms,
      COALESCE(max(rs.quantity) FILTER (WHERE er.room_number IS NOT NULL), 0)::integer AS max_single_room_quantity,
      COALESCE(bool_or(er.offers_delivery AND COALESCE(rs.quantity, 0) > 0), false) AS delivery_available
    FROM public.products p
    LEFT JOIN eligible_rooms er ON true
    LEFT JOIN public.retailer_stock rs
      ON rs.retailer_room = er.room_number
     AND rs.product_id = p.id
    WHERE p.is_active = true
    GROUP BY p.id
    ORDER BY p.category ASC, p.name ASC
  )
  SELECT COALESCE(jsonb_agg(to_jsonb(ps) ORDER BY ps.category ASC, ps.name ASC), '[]'::jsonb)
  INTO v_products
  FROM product_stats ps;

  RETURN jsonb_build_object(
    'products', v_products,
    'online_sellers_count', v_online_count,
    'eligible_sellers_count', v_eligible_count,
    'delivery_sellers_count', v_delivery_count
  );
END;
$$;

-- 3. get_my_active_order(p_device_id)
-- Returns only that device's active order, assigned room, seller UPI ID, and verification letter from order_secrets.
CREATE OR REPLACE FUNCTION public.get_my_active_order(p_device_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_device_id text;
  v_order public.orders;
  v_retailer public.retailers;
  v_secret_letter text;
  v_items jsonb;
BEGIN
  v_device_id := btrim(COALESCE(p_device_id, ''));
  IF v_device_id = '' THEN
    RAISE EXCEPTION 'INVALID_INPUT: device_id is required.'
      USING ERRCODE = 'P0001';
  END IF;

  PERFORM public.expire_stale_orders();

  SELECT *
  INTO v_order
  FROM public.orders
  WHERE device_id = v_device_id
    AND status = 'active'
  ORDER BY created_at DESC
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT * INTO v_retailer
  FROM public.retailers
  WHERE room_number = v_order.retailer_room;

  SELECT s.letter INTO v_secret_letter
  FROM public.order_secrets s
  WHERE s.order_id = v_order.id;

  SELECT COALESCE(jsonb_agg(to_jsonb(oi) ORDER BY oi.id), '[]'::jsonb)
  INTO v_items
  FROM public.order_items oi
  WHERE oi.order_id = v_order.id;

  RETURN jsonb_build_object(
    'order', to_jsonb(v_order),
    'items', v_items,
    'secret_letter', COALESCE(v_secret_letter, 'A'),
    'retailer_name', COALESCE(v_retailer.seller_name, 'Seller'),
    'retailer_upi_id', COALESCE(v_retailer.upi_id, '')
  );
END;
$$;

-- Buyer dashboard RPC (device-scoped): uses same strict device isolation + returns recent orders & reward claims.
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
      'order', to_jsonb(ro),
      'items', COALESCE((
        SELECT jsonb_agg(to_jsonb(oi) ORDER BY oi.id)
        FROM public.order_items oi
        WHERE oi.order_id = ro.id
      ), '[]'::jsonb),
      'secret_letter', COALESCE((
        SELECT os.letter FROM public.order_secrets os WHERE os.order_id = ro.id
      ), 'A'),
      'retailer_name', COALESCE((
        SELECT r.seller_name FROM public.retailers r WHERE r.room_number = ro.retailer_room
      ), 'Seller'),
      'retailer_upi_id', COALESCE((
        SELECT r.upi_id FROM public.retailers r WHERE r.room_number = ro.retailer_room
      ), '')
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

-- Internal helper: core atomic order placement (assumes caller already locked consumer_device & expired stale orders).
CREATE OR REPLACE FUNCTION public._place_order_core(
  p_consumer public.consumer_devices,
  p_items jsonb,
  p_delivery_type text,
  p_consumer_room text DEFAULT NULL,
  p_excluded_rooms text[] DEFAULT '{}'::text[],
  p_rerouted_from_order_id text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_norm_room text;
  v_excluded text[];
  v_line record;
  v_product public.products;
  v_bag_products jsonb := '[]'::jsonb;
  v_subtotal integer := 0;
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
  v_req_qty integer;
  v_pid text;
  v_pname text;
  v_pprice integer;
  v_order_id text;
  v_secret_letter text;
  v_letters text[] := ARRAY['A', 'K', 'P', 'T'];
  v_now timestamptz := now();
  v_expires timestamptz := v_now + interval '20 minutes';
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

  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'INVALID_INPUT: Bag must contain at least one item.'
      USING ERRCODE = 'P0001';
  END IF;

  -- Merge & validate bag lines deterministically.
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

    IF NOT FOUND THEN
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
        'unit_price_inr', v_product.uniform_price_inr,
        'quantity', v_line.quantity
      )
    );
    v_subtotal := v_subtotal + (v_product.uniform_price_inr * v_line.quantity);
  END LOOP;

  v_excluded := COALESCE(p_excluded_rooms, '{}'::text[]);

  -- Lock all retailers in canonical room_number order to serialize routing & prevent dual-lock races.
  FOR v_retailer IN
    SELECT *
    FROM public.retailers
    ORDER BY room_number ASC
    FOR UPDATE
  LOOP
    IF v_retailer.is_open
       AND v_retailer.unpaid_dues_inr < 20
       AND (v_retailer.closed_until IS NULL OR v_retailer.closed_until <= v_now)
       AND v_retailer.last_seen >= v_now - interval '3 minutes'
       AND NOT (v_retailer.room_number = ANY(v_excluded))
       AND (v_norm_room IS NULL OR lower(btrim(v_retailer.room_number)) <> lower(v_norm_room))
       AND (p_delivery_type <> 'delivery' OR v_retailer.offers_delivery)
       AND NOT EXISTS (
         SELECT 1 FROM public.orders o
         WHERE o.retailer_room = v_retailer.room_number
           AND o.status = 'active'
       )
    THEN
      v_eligible_rooms := array_append(v_eligible_rooms, v_retailer);
    END IF;
  END LOOP;

  -- Lock stock rows for eligible rooms & check single-room multi-item fulfillment.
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

  -- Sort stocked rooms by last_assigned_at ASC NULLS FIRST, room_number ASC; prefer rooms outside last-3 recent_seller_rooms.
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
    -- Build exact RoutingDiagnostics payload for UI & error response.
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

    IF COALESCE(array_length(v_eligible_rooms, 1), 0) = 0 THEN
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

  -- Atomically decrement retailer_stock for chosen room.
  FOR v_line IN
    SELECT
      (x ->> 'product_id') AS product_id,
      (x ->> 'quantity')::integer AS quantity
    FROM jsonb_array_elements(v_bag_products) x
    ORDER BY (x ->> 'product_id') ASC
  LOOP
    UPDATE public.retailer_stock
    SET quantity = quantity - v_line.quantity
    WHERE retailer_room = v_chosen.room_number
      AND product_id = v_line.product_id
      AND quantity >= v_line.quantity;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'INVALID_INPUT: Insufficient stock for product % in room %.', v_line.product_id, v_chosen.room_number
        USING ERRCODE = 'P0001';
    END IF;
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
    1,
    'active',
    p_rerouted_from_order_id,
    0,
    false,
    v_now,
    v_expires,
    NULL
  )
  RETURNING * INTO v_order;

  FOR v_line IN
    SELECT
      (x ->> 'product_id') AS product_id,
      (x ->> 'product_name') AS product_name,
      (x ->> 'unit_price_inr')::integer AS unit_price_inr,
      (x ->> 'quantity')::integer AS quantity
    FROM jsonb_array_elements(v_bag_products) x
  LOOP
    v_pid := v_line.product_id;
    v_pname := v_line.product_name;
    v_pprice := v_line.unit_price_inr;
    v_req_qty := v_line.quantity;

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
    'secret_letter', v_secret_letter,
    'retailer_name', v_chosen.seller_name,
    'retailer_upi_id', v_chosen.upi_id
  );
END;
$$;

-- 4. place_order(p_device_id, p_items jsonb, p_delivery_type, p_consumer_room)
CREATE OR REPLACE FUNCTION public.place_order(
  p_device_id text,
  p_items jsonb,
  p_delivery_type text,
  p_consumer_room text DEFAULT NULL,
  p_excluded_rooms text[] DEFAULT '{}'::text[],
  p_rerouted_from_order_id text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_consumer public.consumer_devices;
BEGIN
  PERFORM public.expire_stale_orders();

  v_consumer := public._ensure_consumer_device_for_update(p_device_id);

  IF v_consumer.frozen_until IS NOT NULL AND v_consumer.frozen_until > now() THEN
    RAISE EXCEPTION 'CONSUMER_FROZEN: Your device is temporarily frozen until % due to repeated cancellations.', v_consumer.frozen_until
      USING ERRCODE = 'P0001';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.orders
    WHERE device_id = v_consumer.device_id
      AND status = 'active'
  ) THEN
    RAISE EXCEPTION 'ACTIVE_ORDER_EXISTS: You already have an active order in progress. Complete or cancel it before placing another.'
      USING ERRCODE = 'P0001';
  END IF;

  RETURN public._place_order_core(
    v_consumer,
    p_items,
    p_delivery_type,
    p_consumer_room,
    p_excluded_rooms,
    p_rerouted_from_order_id
  );
END;
$$;

-- Internal helper: complete an active order (shared by verify_handover & complete_order_buyer).
CREATE OR REPLACE FUNCTION public._complete_order_core(p_order public.orders)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_completed public.orders;
  v_retailer public.retailers;
  v_consumer public.consumer_devices;
  v_deduct integer;
  v_credit integer;
  v_dues integer;
  v_rooms text[];
BEGIN
  UPDATE public.orders
  SET status = 'completed',
      completed_at = now()
  WHERE id = p_order.id
  RETURNING * INTO v_completed;

  SELECT * INTO v_retailer
  FROM public.retailers
  WHERE room_number = p_order.retailer_room
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RETAILER_NOT_FOUND: Retailer room % not found.', p_order.retailer_room
      USING ERRCODE = 'P0001';
  END IF;

  v_credit := v_retailer.credit_balance_inr;
  v_dues := v_retailer.unpaid_dues_inr;
  IF v_credit > 0 THEN
    v_deduct := least(v_credit, 1);
    v_credit := v_credit - v_deduct;
    v_dues := v_dues + (1 - v_deduct);
  ELSE
    v_dues := v_dues + 1;
  END IF;

  UPDATE public.retailers
  SET completed_orders_count = completed_orders_count + 1,
      credit_balance_inr = v_credit,
      unpaid_dues_inr = v_dues
  WHERE room_number = v_retailer.room_number;

  v_consumer := public._ensure_consumer_device_for_update(p_order.device_id);
  v_rooms := array_append(COALESCE(v_consumer.recent_seller_rooms, '{}'::text[]), p_order.retailer_room);
  IF array_length(v_rooms, 1) > 3 THEN
    v_rooms := v_rooms[(array_length(v_rooms, 1) - 2):array_length(v_rooms, 1)];
  END IF;

  UPDATE public.consumer_devices
  SET current_streak = current_streak + 1,
      recent_seller_rooms = v_rooms
  WHERE device_id = v_consumer.device_id
  RETURNING * INTO v_consumer;

  RETURN jsonb_build_object(
    'order', to_jsonb(v_completed),
    'consumer', to_jsonb(v_consumer)
  );
END;
$$;

-- 5. verify_handover(p_order_id, p_letter) (authenticated via retailer token)
CREATE OR REPLACE FUNCTION public.verify_handover(
  p_order_id text,
  p_letter text,
  p_retailer_room text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_room text;
  v_order public.orders;
  v_secret_letter text;
  v_completed jsonb;
  v_next_wrong integer;
  v_should_flag boolean;
  v_updated public.orders;
BEGIN
  v_room := public._resolve_retailer_room(p_retailer_room);
  PERFORM public.expire_stale_orders();

  SELECT * INTO v_order
  FROM public.orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND: Order not found.'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_order.retailer_room <> v_room THEN
    RAISE EXCEPTION 'FORBIDDEN: Order does not belong to this retailer room.'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_order.status = 'expired' THEN
    RAISE EXCEPTION 'ORDER_EXPIRED: Order has expired.'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_order.status <> 'active' THEN
    RAISE EXCEPTION 'ORDER_NOT_ACTIVE: Order is not active (status: %).', v_order.status
      USING ERRCODE = 'P0001';
  END IF;

  IF v_order.is_flagged OR v_order.wrong_attempts >= 2 THEN
    RAISE EXCEPTION 'KEYPAD_LOCKED: Verification keypad is locked after maximum wrong attempts. Admin review required.'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT letter INTO v_secret_letter
  FROM public.order_secrets
  WHERE order_id = v_order.id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND: Order secret missing.'
      USING ERRCODE = 'P0001';
  END IF;

  IF p_letter = v_secret_letter THEN
    v_completed := public._complete_order_core(v_order);
    RETURN jsonb_build_object(
      'verified', true,
      'order', v_completed -> 'order',
      'wrong_attempts', (v_completed -> 'order' ->> 'wrong_attempts')::integer,
      'is_flagged', (v_completed -> 'order' ->> 'is_flagged')::boolean,
      'remaining_attempts', 2 - (v_completed -> 'order' ->> 'wrong_attempts')::integer,
      'consumer', v_completed -> 'consumer'
    );
  END IF;

  v_next_wrong := v_order.wrong_attempts + 1;
  v_should_flag := v_next_wrong >= 2;

  UPDATE public.orders
  SET wrong_attempts = v_next_wrong,
      is_flagged = (is_flagged OR v_should_flag)
  WHERE id = v_order.id
  RETURNING * INTO v_updated;

  RETURN jsonb_build_object(
    'verified', false,
    'order', to_jsonb(v_updated),
    'wrong_attempts', v_next_wrong,
    'is_flagged', v_updated.is_flagged,
    'remaining_attempts', greatest(0, 2 - v_next_wrong)
  );
END;
$$;

-- 6. complete_order_buyer(p_order_id, p_device_id)
CREATE OR REPLACE FUNCTION public.complete_order_buyer(
  p_order_id text,
  p_device_id text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_order public.orders;
  v_elapsed_sec numeric;
  v_remaining_sec integer;
BEGIN
  PERFORM public.expire_stale_orders();

  SELECT * INTO v_order
  FROM public.orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND: Order not found.'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_order.device_id <> btrim(COALESCE(p_device_id, '')) THEN
    RAISE EXCEPTION 'FORBIDDEN: Order does not belong to this device.'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_order.status = 'expired' THEN
    RAISE EXCEPTION 'ORDER_EXPIRED: Order has expired.'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_order.status <> 'active' THEN
    RAISE EXCEPTION 'ORDER_NOT_ACTIVE: Order is not active (status: %).', v_order.status
      USING ERRCODE = 'P0001';
  END IF;

  v_elapsed_sec := extract(epoch FROM (now() - v_order.created_at));
  IF v_elapsed_sec < 180 THEN
    v_remaining_sec := ceil(180 - v_elapsed_sec)::integer;
    RAISE EXCEPTION 'TOO_EARLY: "I received it" unlocks after 3 minutes (%s remaining).', v_remaining_sec
      USING ERRCODE = 'P0001',
            DETAIL = jsonb_build_object('retryAfterSeconds', v_remaining_sec)::text;
  END IF;

  RETURN public._complete_order_core(v_order);
END;
$$;

-- Internal helper: cancel an active order & apply strike/freeze logic.
CREATE OR REPLACE FUNCTION public._cancel_order_core(p_order public.orders)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_cancelled public.orders;
  v_item record;
  v_consumer public.consumer_devices;
  v_prev_valid boolean;
  v_next_strikes integer;
  v_frozen_until timestamptz;
BEGIN
  UPDATE public.orders
  SET status = 'cancelled_buyer'
  WHERE id = p_order.id
  RETURNING * INTO v_cancelled;

  FOR v_item IN
    SELECT product_id, quantity
    FROM public.order_items
    WHERE order_id = p_order.id
    ORDER BY product_id ASC
  LOOP
    INSERT INTO public.retailer_stock (retailer_room, product_id, quantity)
    VALUES (p_order.retailer_room, v_item.product_id, v_item.quantity)
    ON CONFLICT (retailer_room, product_id)
    DO UPDATE SET quantity = public.retailer_stock.quantity + EXCLUDED.quantity;
  END LOOP;

  v_consumer := public._ensure_consumer_device_for_update(p_order.device_id);
  v_prev_valid := v_consumer.last_strike_at IS NOT NULL
    AND (now() - v_consumer.last_strike_at) <= interval '24 hours';

  v_next_strikes := CASE WHEN v_prev_valid THEN v_consumer.strikes_count + 1 ELSE 1 END;
  v_frozen_until := CASE WHEN v_next_strikes >= 2 THEN now() + interval '24 hours' ELSE NULL END;

  UPDATE public.consumer_devices
  SET current_streak = 0,
      strikes_count = v_next_strikes,
      last_strike_at = now(),
      frozen_until = v_frozen_until
  WHERE device_id = v_consumer.device_id
  RETURNING * INTO v_consumer;

  RETURN jsonb_build_object(
    'order', to_jsonb(v_cancelled),
    'consumer', to_jsonb(v_consumer)
  );
END;
$$;

-- 7. cancel_order_buyer(p_order_id, p_device_id)
CREATE OR REPLACE FUNCTION public.cancel_order_buyer(
  p_order_id text,
  p_device_id text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_order public.orders;
BEGIN
  PERFORM public.expire_stale_orders();

  SELECT * INTO v_order
  FROM public.orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND: Order not found.'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_order.device_id <> btrim(COALESCE(p_device_id, '')) THEN
    RAISE EXCEPTION 'FORBIDDEN: Order does not belong to this device.'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_order.status = 'expired' THEN
    RAISE EXCEPTION 'ORDER_EXPIRED: Order has expired.'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_order.status <> 'active' THEN
    RAISE EXCEPTION 'ORDER_NOT_ACTIVE: Order is not active (status: %).', v_order.status
      USING ERRCODE = 'P0001';
  END IF;

  RETURN public._cancel_order_core(v_order);
END;
$$;

-- Internal helper: refuse order, zero stock for ordered items, log refusal, and attempt reroute.
CREATE OR REPLACE FUNCTION public._refuse_and_reroute_core(p_order public.orders)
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

  INSERT INTO public.seller_refusal_logs (id, retailer_room, order_id, created_at)
  VALUES ('ref_' || gen_random_uuid()::text, p_order.retailer_room, p_order.id, now());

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
      p_order.id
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
    'routing_diagnostics', v_diag
  );
END;
$$;

-- 8. reroute_or_refuse_order(p_order_id, p_actor, p_actor_id)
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
  v_consumer public.consumer_devices;
  v_recent_refusals timestamptz[];
  v_cancelled jsonb;
  v_reroute jsonb;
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

  IF v_order.status <> 'active' THEN
    RAISE EXCEPTION 'ORDER_NOT_ACTIVE: Order is not active (status: %).', v_order.status
      USING ERRCODE = 'P0001';
  END IF;

  IF v_actor = 'seller' THEN
    RETURN public._refuse_and_reroute_core(v_order);
  END IF;

  -- Buyer "Seller not responding" unlocks after 5 minutes.
  v_elapsed_sec := extract(epoch FROM (now() - v_order.created_at));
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

  v_reroute := public._refuse_and_reroute_core(v_order);
  RETURN jsonb_build_object(
    'treated_as_cancellation', false,
    'order', v_reroute -> 'refused_order',
    'rerouted_order', v_reroute -> 'rerouted_order',
    'routing_diagnostics', v_reroute -> 'routing_diagnostics',
    'consumer', to_jsonb(v_consumer)
  );
END;
$$;

-- 9. claim_streak_reward(p_device_id, p_gift_type)
CREATE OR REPLACE FUNCTION public.claim_streak_reward(
  p_device_id text,
  p_gift_type text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_consumer public.consumer_devices;
  v_gift_product_id text;
  v_assigned_room text;
  v_claim public.reward_claims;
BEGIN
  IF p_gift_type NOT IN ('Chocopie', 'Tedhe Medhe') THEN
    RAISE EXCEPTION 'INVALID_INPUT: gift_type must be Chocopie or Tedhe Medhe.'
      USING ERRCODE = 'P0001';
  END IF;

  PERFORM public.expire_stale_orders();
  v_consumer := public._ensure_consumer_device_for_update(p_device_id);

  IF v_consumer.current_streak < 20 THEN
    RAISE EXCEPTION 'INSUFFICIENT_STREAK: You need a streak of 20 completed orders to claim a reward (current: %).', v_consumer.current_streak
      USING ERRCODE = 'P0001';
  END IF;

  v_gift_product_id := CASE WHEN p_gift_type = 'Chocopie' THEN 'lotte-chocopie' ELSE 'tedhe-medhe' END;

  SELECT r.room_number
  INTO v_assigned_room
  FROM public.retailers r
  LEFT JOIN public.retailer_stock rs
    ON rs.retailer_room = r.room_number
   AND rs.product_id = v_gift_product_id
  WHERE r.is_open = true
    AND r.unpaid_dues_inr < 20
    AND (r.closed_until IS NULL OR r.closed_until <= now())
    AND r.last_seen >= now() - interval '3 minutes'
  ORDER BY
    (CASE WHEN COALESCE(rs.quantity, 0) > 0 THEN 1 ELSE 0 END) DESC,
    (CASE WHEN EXISTS (
      SELECT 1 FROM public.orders o
      WHERE o.retailer_room = r.room_number AND o.status = 'active'
    ) THEN 0 ELSE 1 END) DESC,
    r.last_assigned_at ASC NULLS FIRST,
    r.room_number ASC
  LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NO_ELIGIBLE_RETAILER: No eligible open retailer room is currently online to fulfill your reward.'
      USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.consumer_devices
  SET current_streak = 0
  WHERE device_id = v_consumer.device_id
  RETURNING * INTO v_consumer;

  INSERT INTO public.reward_claims (
    id,
    device_id,
    gift_type,
    assigned_retailer_room,
    status,
    fulfilled_at
  )
  VALUES (
    'rew_' || gen_random_uuid()::text,
    v_consumer.device_id,
    p_gift_type,
    v_assigned_room,
    'pending',
    NULL
  )
  RETURNING * INTO v_claim;

  RETURN jsonb_build_object(
    'claim', to_jsonb(v_claim),
    'consumer', to_jsonb(v_consumer)
  );
END;
$$;

-- 10. fulfill_reward(p_claim_id) (authenticated via retailer token)
CREATE OR REPLACE FUNCTION public.fulfill_reward(
  p_claim_id text,
  p_retailer_room text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_room text;
  v_claim public.reward_claims;
  v_retailer public.retailers;
  v_dues_reduction integer;
  v_surplus integer;
BEGIN
  v_room := public._resolve_retailer_room(p_retailer_room);

  SELECT * INTO v_claim
  FROM public.reward_claims
  WHERE id = p_claim_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'REWARD_CLAIM_NOT_FOUND: Reward claim not found.'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_claim.assigned_retailer_room <> v_room THEN
    RAISE EXCEPTION 'FORBIDDEN: This reward claim is assigned to a different retailer room.'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_claim.status = 'fulfilled' THEN
    RAISE EXCEPTION 'REWARD_ALREADY_FULFILLED: Reward claim has already been fulfilled.'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_retailer
  FROM public.retailers
  WHERE room_number = v_room
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RETAILER_NOT_FOUND: Retailer room % not found.', v_room
      USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.reward_claims
  SET status = 'fulfilled',
      fulfilled_at = now()
  WHERE id = v_claim.id
  RETURNING * INTO v_claim;

  v_dues_reduction := least(v_retailer.unpaid_dues_inr, 10);
  v_surplus := 10 - v_dues_reduction;

  UPDATE public.retailers
  SET unpaid_dues_inr = unpaid_dues_inr - v_dues_reduction,
      credit_balance_inr = credit_balance_inr + v_surplus
  WHERE room_number = v_retailer.room_number
  RETURNING * INTO v_retailer;

  RETURN jsonb_build_object(
    'claim', to_jsonb(v_claim),
    'retailer', public._to_public_retailer(v_retailer)
  );
END;
$$;

-- Additional Retailer & Admin Server RPCs (omitting order_secrets and retailer_credentials)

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
    to_jsonb(p) || jsonb_build_object('quantity', COALESCE(rs.quantity, 0))
    ORDER BY p.category ASC, p.name ASC
  ), '[]'::jsonb)
  INTO v_products
  FROM public.products p
  LEFT JOIN public.retailer_stock rs
    ON rs.retailer_room = v_room
   AND rs.product_id = p.id;

  -- Strictly omit order_secrets from all SellerOrderView objects.
  WITH seller_ords AS (
    SELECT o.*
    FROM public.orders o
    WHERE o.retailer_room = v_room
    ORDER BY o.created_at DESC
    LIMIT 15
  ),
  hydrated AS (
    SELECT jsonb_build_object(
      'order', to_jsonb(so),
      'items', COALESCE((
        SELECT jsonb_agg(to_jsonb(oi) ORDER BY oi.id)
        FROM public.order_items oi
        WHERE oi.order_id = so.id
      ), '[]'::jsonb),
      'keypad_locked', (so.is_flagged OR so.wrong_attempts >= 2)
    ) AS view_json,
    so.status,
    so.created_at
    FROM seller_ords so
  )
  SELECT
    COALESCE(jsonb_agg(h.view_json ORDER BY h.created_at DESC), '[]'::jsonb),
    (SELECT h2.view_json FROM hydrated h2 WHERE h2.status = 'active' LIMIT 1)
  INTO v_recent_orders, v_active_order
  FROM hydrated h;

  SELECT COALESCE(jsonb_agg(to_jsonb(rc) ORDER BY rc.created_at DESC), '[]'::jsonb)
  INTO v_claims
  FROM public.reward_claims rc
  WHERE rc.assigned_retailer_room = v_room;

  RETURN jsonb_build_object(
    'retailer', public._to_public_retailer(v_retailer),
    'products', v_products,
    'active_order', v_active_order,
    'recent_orders', v_recent_orders,
    'reward_claims', v_claims
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.retailer_heartbeat(p_retailer_room text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_room text;
  v_retailer public.retailers;
BEGIN
  v_room := public._resolve_retailer_room(p_retailer_room);

  UPDATE public.retailers
  SET last_seen = now()
  WHERE room_number = v_room
  RETURNING * INTO v_retailer;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RETAILER_NOT_FOUND: Retailer room % not found.', v_room
      USING ERRCODE = 'P0001';
  END IF;

  RETURN public._to_public_retailer(v_retailer);
END;
$$;

CREATE OR REPLACE FUNCTION public.retailer_update_settings(
  p_is_open boolean DEFAULT NULL,
  p_offers_delivery boolean DEFAULT NULL,
  p_seller_name text DEFAULT NULL,
  p_upi_id text DEFAULT NULL,
  p_retailer_room text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_room text;
  v_retailer public.retailers;
BEGIN
  v_room := public._resolve_retailer_room(p_retailer_room);

  UPDATE public.retailers
  SET is_open = COALESCE(p_is_open, is_open),
      offers_delivery = COALESCE(p_offers_delivery, offers_delivery),
      seller_name = COALESCE(NULLIF(btrim(p_seller_name), ''), seller_name),
      upi_id = COALESCE(NULLIF(btrim(p_upi_id), ''), upi_id),
      last_seen = now()
  WHERE room_number = v_room
  RETURNING * INTO v_retailer;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RETAILER_NOT_FOUND: Retailer room % not found.', v_room
      USING ERRCODE = 'P0001';
  END IF;

  RETURN public._to_public_retailer(v_retailer);
END;
$$;

CREATE OR REPLACE FUNCTION public.retailer_set_stock(
  p_product_id text,
  p_quantity integer,
  p_retailer_room text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_room text;
  v_stock public.retailer_stock;
BEGIN
  v_room := public._resolve_retailer_room(p_retailer_room);

  IF p_quantity IS NULL OR p_quantity < 0 THEN
    RAISE EXCEPTION 'INVALID_INPUT: Stock quantity must be a non-negative integer.'
      USING ERRCODE = 'P0001';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.retailers WHERE room_number = v_room) THEN
    RAISE EXCEPTION 'RETAILER_NOT_FOUND: Retailer room % not found.', v_room
      USING ERRCODE = 'P0001';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.products WHERE id = p_product_id) THEN
    RAISE EXCEPTION 'PRODUCT_NOT_FOUND: Product ''%'' not found.', p_product_id
      USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO public.retailer_stock (retailer_room, product_id, quantity)
  VALUES (v_room, p_product_id, p_quantity)
  ON CONFLICT (retailer_room, product_id)
  DO UPDATE SET quantity = EXCLUDED.quantity
  RETURNING * INTO v_stock;

  RETURN to_jsonb(v_stock);
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_settle_dues(
  p_room_number text,
  p_amount_inr integer DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_retailer public.retailers;
  v_settle integer;
  v_dues_reduction integer;
  v_surplus integer;
BEGIN
  SELECT * INTO v_retailer
  FROM public.retailers
  WHERE room_number = p_room_number
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RETAILER_NOT_FOUND: Retailer room % not found.', p_room_number
      USING ERRCODE = 'P0001';
  END IF;

  v_settle := CASE
    WHEN p_amount_inr IS NULL THEN v_retailer.unpaid_dues_inr
    ELSE greatest(0, p_amount_inr)
  END;
  v_dues_reduction := least(v_retailer.unpaid_dues_inr, v_settle);
  v_surplus := greatest(0, v_settle - v_dues_reduction);

  UPDATE public.retailers
  SET unpaid_dues_inr = unpaid_dues_inr - v_dues_reduction,
      credit_balance_inr = credit_balance_inr + v_surplus
  WHERE room_number = p_room_number
  RETURNING * INTO v_retailer;

  RETURN public._to_public_retailer(v_retailer);
END;
$$;

-- Rate limit helpers for /api/retailer/login (5 attempts per 15 minutes per room/IP).
CREATE OR REPLACE FUNCTION public.check_retailer_login_rate_limit(
  p_keys text[],
  p_max_attempts integer DEFAULT 5,
  p_window_seconds integer DEFAULT 900
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_key text;
  v_row public.retailer_login_attempts;
  v_blocked boolean := false;
  v_retry_after integer := 0;
  v_remaining_sec integer;
BEGIN
  FOREACH v_key IN ARRAY p_keys LOOP
    SELECT * INTO v_row
    FROM public.retailer_login_attempts
    WHERE attempt_key = v_key
    FOR UPDATE;

    IF FOUND THEN
      IF extract(epoch FROM (now() - v_row.window_started_at)) >= p_window_seconds THEN
        UPDATE public.retailer_login_attempts
        SET attempts = 0,
            window_started_at = now(),
            updated_at = now()
        WHERE attempt_key = v_key;
      ELSIF v_row.attempts >= p_max_attempts THEN
        v_blocked := true;
        v_remaining_sec := ceil(p_window_seconds - extract(epoch FROM (now() - v_row.window_started_at)))::integer;
        IF v_remaining_sec > v_retry_after THEN
          v_retry_after := v_remaining_sec;
        END IF;
      END IF;
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'allowed', NOT v_blocked,
    'retry_after_seconds', greatest(0, v_retry_after)
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.record_retailer_login_failure(
  p_keys text[],
  p_window_seconds integer DEFAULT 900
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_key text;
  v_row public.retailer_login_attempts;
BEGIN
  FOREACH v_key IN ARRAY p_keys LOOP
    INSERT INTO public.retailer_login_attempts (attempt_key, attempts, window_started_at, updated_at)
    VALUES (v_key, 1, now(), now())
    ON CONFLICT (attempt_key) DO NOTHING;

    IF NOT FOUND THEN
      SELECT * INTO v_row
      FROM public.retailer_login_attempts
      WHERE attempt_key = v_key
      FOR UPDATE;

      IF extract(epoch FROM (now() - v_row.window_started_at)) >= p_window_seconds THEN
        UPDATE public.retailer_login_attempts
        SET attempts = 1,
            window_started_at = now(),
            updated_at = now()
        WHERE attempt_key = v_key;
      ELSE
        UPDATE public.retailer_login_attempts
        SET attempts = attempts + 1,
            updated_at = now()
        WHERE attempt_key = v_key;
      END IF;
    END IF;
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION public.clear_retailer_login_attempts(p_keys text[])
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  DELETE FROM public.retailer_login_attempts
  WHERE attempt_key = ANY(p_keys);
END;
$$;

-- 11. Function Execute Permissions (Principle of Least Privilege)

REVOKE ALL ON FUNCTION public._resolve_retailer_room(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._to_public_retailer(public.retailers) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._ensure_consumer_device_for_update(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._place_order_core(public.consumer_devices, jsonb, text, text, text[], text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._complete_order_core(public.orders) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._cancel_order_core(public.orders) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._refuse_and_reroute_core(public.orders) FROM PUBLIC, anon, authenticated;

REVOKE ALL ON FUNCTION public.expire_stale_orders() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.expire_stale_orders() TO service_role;

REVOKE ALL ON FUNCTION public.get_catalog_availability() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_catalog_availability() TO anon, authenticated, service_role;

-- Buyer & device-scoped RPCs: server-only (service_role) so anon/authenticated keys cannot probe other device_ids or order_secrets.
REVOKE ALL ON FUNCTION public.get_my_active_order(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_my_active_order(text) TO service_role;

REVOKE ALL ON FUNCTION public.get_buyer_dashboard(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_buyer_dashboard(text) TO service_role;

REVOKE ALL ON FUNCTION public.place_order(text, jsonb, text, text, text[], text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.place_order(text, jsonb, text, text, text[], text) TO service_role;

REVOKE ALL ON FUNCTION public.complete_order_buyer(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_order_buyer(text, text) TO service_role;

REVOKE ALL ON FUNCTION public.cancel_order_buyer(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cancel_order_buyer(text, text) TO service_role;

REVOKE ALL ON FUNCTION public.reroute_or_refuse_order(text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reroute_or_refuse_order(text, text, text) TO service_role;

REVOKE ALL ON FUNCTION public.claim_streak_reward(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_streak_reward(text, text) TO service_role;

-- Retailer-only RPCs: NEVER callable by anon!
REVOKE ALL ON FUNCTION public.verify_handover(text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.verify_handover(text, text, text) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.fulfill_reward(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fulfill_reward(text, text) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.get_seller_dashboard(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_seller_dashboard(text) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.retailer_heartbeat(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.retailer_heartbeat(text) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.retailer_update_settings(boolean, boolean, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.retailer_update_settings(boolean, boolean, text, text, text) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.retailer_set_stock(text, integer, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.retailer_set_stock(text, integer, text) TO authenticated, service_role;

-- Admin & Rate-limit RPCs: service_role only!
REVOKE ALL ON FUNCTION public.admin_settle_dues(text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_settle_dues(text, integer) TO service_role;

REVOKE ALL ON FUNCTION public.check_retailer_login_rate_limit(text[], integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_retailer_login_rate_limit(text[], integer, integer) TO service_role;

REVOKE ALL ON FUNCTION public.record_retailer_login_failure(text[], integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_retailer_login_failure(text[], integer) TO service_role;

REVOKE ALL ON FUNCTION public.clear_retailer_login_attempts(text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.clear_retailer_login_attempts(text[]) TO service_role;
