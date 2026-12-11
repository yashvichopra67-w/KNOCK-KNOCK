-- HostelDrop V2 Updates:
-- 1. One-Time Phone & OTP Login (buyers & retailers)
-- 2. Seller Approval & Pending Acceptance Order State
-- 3. Weekly Khata Freeze (7-day cycle replacing ₹20 cap)
-- 4. Per-Item Commission (₹1 per individual unit sold)
-- 5. Individual Retailer Listings & Self-Serve Pricing/Images/Products
-- 6. Admin Moderation Controls (hide/remove products, freeze/block buyers & retailers)

-- ==========================================
-- 1. Schema Alterations
-- ==========================================

ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS created_by_room text NULL REFERENCES public.retailers(room_number) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS is_removed boolean NOT NULL DEFAULT false;

ALTER TABLE public.products
  ALTER COLUMN is_active SET DEFAULT true,
  ALTER COLUMN needs_admin_audit SET DEFAULT false;

ALTER TABLE public.retailers
  ADD COLUMN IF NOT EXISTS phone_number text NULL,
  ADD COLUMN IF NOT EXISTS phone_verified_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS billing_cycle_started_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS is_blocked boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS blocked_reason text NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_retailers_phone_number
  ON public.retailers (phone_number)
  WHERE phone_number IS NOT NULL;

ALTER TABLE public.retailer_stock
  ADD COLUMN IF NOT EXISTS price_inr integer NULL CHECK (price_inr IS NULL OR price_inr > 0),
  ADD COLUMN IF NOT EXISTS image_url text NULL;

ALTER TABLE public.consumer_devices
  ADD COLUMN IF NOT EXISTS phone_number text NULL,
  ADD COLUMN IF NOT EXISTS phone_verified_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS is_blocked boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS blocked_reason text NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_consumer_devices_phone_number
  ON public.consumer_devices (phone_number)
  WHERE phone_number IS NOT NULL;

-- Drop legacy CHECK constraints on orders and replace with V2 rules
ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_commission_inr_check;
ALTER TABLE public.orders
  ADD CONSTRAINT orders_commission_inr_check CHECK (commission_inr >= 0);

ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_status_check;
ALTER TABLE public.orders
  ADD CONSTRAINT orders_status_check CHECK (
    status IN ('pending_acceptance', 'active', 'completed', 'cancelled_buyer', 'refused_seller', 'expired')
  );

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS accepted_at timestamptz NULL;

-- Recreate dual-lock indexes to cover both pending_acceptance and active orders
DROP INDEX IF EXISTS public.idx_orders_one_active_per_retailer;
CREATE UNIQUE INDEX idx_orders_one_active_per_retailer
  ON public.orders (retailer_room)
  WHERE status IN ('pending_acceptance', 'active');

DROP INDEX IF EXISTS public.idx_orders_one_active_per_device;
CREATE UNIQUE INDEX idx_orders_one_active_per_device
  ON public.orders (device_id)
  WHERE status IN ('pending_acceptance', 'active');

DROP INDEX IF EXISTS public.idx_orders_active_expires;
CREATE INDEX idx_orders_active_expires
  ON public.orders (expires_at)
  WHERE status IN ('pending_acceptance', 'active');

-- Server-only OTP challenge table
CREATE TABLE IF NOT EXISTS public.phone_otp_challenges (
  id text PRIMARY KEY,
  role text NOT NULL CHECK (role IN ('buyer', 'retailer')),
  phone_number text NOT NULL,
  otp_hash text NOT NULL,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  expires_at timestamptz NOT NULL,
  verified_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_phone_otp_challenges_phone_role
  ON public.phone_otp_challenges (role, phone_number, created_at DESC);

ALTER TABLE public.phone_otp_challenges ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.phone_otp_challenges FROM PUBLIC, anon, authenticated;

-- ==========================================
-- 2. Helper Functions
-- ==========================================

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
      OR (
        p_r.unpaid_dues_inr > 0
        AND p_now >= p_r.billing_cycle_started_at + interval '7 days'
      );
$$;

CREATE OR REPLACE FUNCTION public._to_public_retailer(p_r public.retailers)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
  SELECT to_jsonb(p_r) || jsonb_build_object(
    'is_frozen', public._is_retailer_frozen(p_r, now()),
    'weekly_cycle_ends_at', p_r.billing_cycle_started_at + interval '7 days'
  );
$$;

-- ==========================================
-- 3. Updated Core RPCs
-- ==========================================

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
    WHERE status IN ('pending_acceptance', 'active')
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
  ),
  active_rooms AS (
    SELECT DISTINCT o.retailer_room
    FROM public.orders o
    WHERE o.status IN ('pending_acceptance', 'active')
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
      AND NOT public._is_retailer_frozen(r, now())
      AND (r.closed_until IS NULL OR r.closed_until <= now())
      AND r.last_seen >= now() - interval '3 minutes'
      AND NOT EXISTS (
        SELECT 1 FROM public.orders o
        WHERE o.retailer_room = r.room_number
          AND o.status IN ('pending_acceptance', 'active')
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
      p.created_by_room,
      p.is_removed,
      COALESCE(count(er.room_number) FILTER (WHERE COALESCE(rs.quantity, 0) > 0), 0)::integer AS available_in_eligible_rooms,
      COALESCE(max(rs.quantity) FILTER (WHERE er.room_number IS NOT NULL), 0)::integer AS max_single_room_quantity,
      COALESCE(bool_or(er.offers_delivery AND COALESCE(rs.quantity, 0) > 0), false) AS delivery_available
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
      EXISTS (
        SELECT 1 FROM public.orders o
        WHERE o.retailer_room = r.room_number
          AND o.status IN ('pending_acceptance', 'active')
      ) AS is_busy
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
    AND status IN ('pending_acceptance', 'active')
  ORDER BY created_at DESC
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT * INTO v_retailer
  FROM public.retailers
  WHERE room_number = v_order.retailer_room;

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
    'order', to_jsonb(v_order),
    'items', v_items,
    'secret_letter', CASE WHEN v_order.status = 'active' THEN COALESCE(v_secret_letter, 'A') ELSE NULL END,
    'retailer_name', COALESCE(v_retailer.seller_name, 'Seller'),
    'retailer_upi_id', CASE WHEN v_order.status = 'active' THEN COALESCE(v_retailer.upi_id, '') ELSE '' END
  );
END;
$$;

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
      'secret_letter', CASE
        WHEN ro.status = 'pending_acceptance' THEN NULL
        ELSE COALESCE((
          SELECT os.letter FROM public.order_secrets os WHERE os.order_id = ro.id
        ), 'A')
      END,
      'retailer_name', COALESCE((
        SELECT r.seller_name FROM public.retailers r WHERE r.room_number = ro.retailer_room
      ), 'Seller'),
      'retailer_upi_id', CASE
        WHEN ro.status = 'pending_acceptance' THEN ''
        ELSE COALESCE((
          SELECT r.upi_id FROM public.retailers r WHERE r.room_number = ro.retailer_room
        ), '')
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

-- Updated _place_order_core supporting optional p_target_retailer_room, per-retailer pricing,
-- per-unit commission_inr, weekly khata freeze, and pending_acceptance initial state.
DROP FUNCTION IF EXISTS public._place_order_core(public.consumer_devices, jsonb, text, text, text[], text);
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

DROP FUNCTION IF EXISTS public.place_order(text, jsonb, text, text, text[], text);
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

  RETURN public._place_order_core(
    v_consumer,
    p_items,
    p_delivery_type,
    p_consumer_room,
    p_excluded_rooms,
    p_rerouted_from_order_id,
    p_target_retailer_room
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.accept_order_seller(
  p_order_id text,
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
  v_updated public.orders;
  v_now timestamptz := now();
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

  IF v_order.status <> 'pending_acceptance' THEN
    RAISE EXCEPTION 'ORDER_NOT_ACTIVE: Order is not awaiting acceptance (status: %).', v_order.status
      USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.orders
  SET status = 'active',
      accepted_at = v_now,
      expires_at = v_now + interval '20 minutes'
  WHERE id = v_order.id
  RETURNING * INTO v_updated;

  UPDATE public.retailers
  SET last_seen = v_now
  WHERE room_number = v_room;

  RETURN jsonb_build_object('order', to_jsonb(v_updated));
END;
$$;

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
  v_commission integer;
  v_deduct integer;
  v_credit integer;
  v_dues integer;
  v_cycle_start timestamptz;
  v_rooms text[];
  v_now timestamptz := now();
BEGIN
  UPDATE public.orders
  SET status = 'completed',
      completed_at = v_now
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

  v_commission := GREATEST(0, COALESCE(p_order.commission_inr, 1));
  v_credit := v_retailer.credit_balance_inr;
  v_dues := v_retailer.unpaid_dues_inr;
  IF v_credit > 0 THEN
    v_deduct := least(v_credit, v_commission);
    v_credit := v_credit - v_deduct;
    v_dues := v_dues + (v_commission - v_deduct);
  ELSE
    v_dues := v_dues + v_commission;
  END IF;

  v_cycle_start := v_retailer.billing_cycle_started_at;
  IF v_retailer.unpaid_dues_inr = 0 AND v_dues > 0 AND v_now >= v_cycle_start + interval '7 days' THEN
    v_cycle_start := v_now;
  END IF;

  UPDATE public.retailers
  SET completed_orders_count = completed_orders_count + 1,
      credit_balance_inr = v_credit,
      unpaid_dues_inr = v_dues,
      billing_cycle_started_at = v_cycle_start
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
  v_ref_time timestamptz;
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

  v_ref_time := COALESCE(v_order.accepted_at, v_order.created_at);
  v_elapsed_sec := extract(epoch FROM (now() - v_ref_time));
  IF v_elapsed_sec < 180 THEN
    v_remaining_sec := ceil(180 - v_elapsed_sec)::integer;
    RAISE EXCEPTION 'TOO_EARLY: "I received it" unlocks after 3 minutes (%s remaining).', v_remaining_sec
      USING ERRCODE = 'P0001',
            DETAIL = jsonb_build_object('retryAfterSeconds', v_remaining_sec)::text;
  END IF;

  RETURN public._complete_order_core(v_order);
END;
$$;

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

  -- Only apply strike + streak reset if seller had already accepted the order.
  IF p_order.status = 'active' THEN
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
  END IF;

  RETURN jsonb_build_object(
    'order', to_jsonb(v_cancelled),
    'consumer', to_jsonb(v_consumer)
  );
END;
$$;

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

  IF v_order.status NOT IN ('pending_acceptance', 'active') THEN
    RAISE EXCEPTION 'ORDER_NOT_ACTIVE: Order is not active (status: %).', v_order.status
      USING ERRCODE = 'P0001';
  END IF;

  RETURN public._cancel_order_core(v_order);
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
    -- Declining while still pending_acceptance restores stock without auto-rerouting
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
        'routing_diagnostics', NULL
      );
    END IF;

    RETURN public._refuse_and_reroute_core(v_order);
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

  IF v_consumer.is_blocked THEN
    RAISE EXCEPTION 'CONSUMER_FROZEN: Your buyer account has been blocked by Admin.'
      USING ERRCODE = 'P0001';
  END IF;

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
    AND NOT public._is_retailer_frozen(r, now())
    AND (r.closed_until IS NULL OR r.closed_until <= now())
    AND r.last_seen >= now() - interval '3 minutes'
  ORDER BY
    (CASE WHEN COALESCE(rs.quantity, 0) > 0 THEN 1 ELSE 0 END) DESC,
    (CASE WHEN EXISTS (
      SELECT 1 FROM public.orders o
      WHERE o.retailer_room = r.room_number AND o.status IN ('pending_acceptance', 'active')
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
    (SELECT h2.view_json FROM hydrated h2 WHERE h2.status IN ('pending_acceptance', 'active') LIMIT 1)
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

DROP FUNCTION IF EXISTS public.retailer_set_stock(text, integer, text);
CREATE OR REPLACE FUNCTION public.retailer_set_stock(
  p_product_id text,
  p_quantity integer,
  p_retailer_room text DEFAULT NULL,
  p_price_inr integer DEFAULT NULL,
  p_image_url text DEFAULT NULL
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

  IF p_price_inr IS NOT NULL AND p_price_inr <= 0 THEN
    RAISE EXCEPTION 'INVALID_INPUT: Price must be a positive integer.'
      USING ERRCODE = 'P0001';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.retailers WHERE room_number = v_room) THEN
    RAISE EXCEPTION 'RETAILER_NOT_FOUND: Retailer room % not found.', v_room
      USING ERRCODE = 'P0001';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.products WHERE id = p_product_id AND is_removed = false) THEN
    RAISE EXCEPTION 'PRODUCT_NOT_FOUND: Product ''%'' not found.', p_product_id
      USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO public.retailer_stock (retailer_room, product_id, quantity, price_inr, image_url)
  VALUES (v_room, p_product_id, p_quantity, p_price_inr, NULLIF(btrim(COALESCE(p_image_url, '')), ''))
  ON CONFLICT (retailer_room, product_id)
  DO UPDATE SET
    quantity = EXCLUDED.quantity,
    price_inr = COALESCE(EXCLUDED.price_inr, public.retailer_stock.price_inr),
    image_url = CASE
      WHEN p_image_url IS NULL THEN public.retailer_stock.image_url
      ELSE NULLIF(btrim(p_image_url), '')
    END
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
  v_next_dues integer;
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
  v_next_dues := v_retailer.unpaid_dues_inr - v_dues_reduction;

  UPDATE public.retailers
  SET unpaid_dues_inr = v_next_dues,
      credit_balance_inr = credit_balance_inr + v_surplus,
      billing_cycle_started_at = CASE WHEN v_next_dues = 0 THEN now() ELSE billing_cycle_started_at END
  WHERE room_number = p_room_number
  RETURNING * INTO v_retailer;

  RETURN public._to_public_retailer(v_retailer);
END;
$$;

DROP FUNCTION IF EXISTS public.register_retailer(text, text, text, text, boolean);
CREATE OR REPLACE FUNCTION public.register_retailer(
  p_room_number text,
  p_seller_name text,
  p_upi_id text,
  p_pin_hash text,
  p_offers_delivery boolean DEFAULT false,
  p_phone_number text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_room text;
  v_name text;
  v_upi text;
  v_hash text;
  v_phone text;
  v_retailer public.retailers;
BEGIN
  v_room := btrim(COALESCE(p_room_number, ''));
  v_name := btrim(COALESCE(p_seller_name, ''));
  v_upi := btrim(COALESCE(p_upi_id, ''));
  v_hash := btrim(COALESCE(p_pin_hash, ''));
  v_phone := NULLIF(btrim(COALESCE(p_phone_number, '')), '');

  IF v_room = '' THEN
    RAISE EXCEPTION 'INVALID_INPUT: Room number is required.'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_name = '' THEN
    RAISE EXCEPTION 'INVALID_INPUT: Seller name is required.'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_upi = '' OR position('@' IN v_upi) <= 1 THEN
    RAISE EXCEPTION 'INVALID_INPUT: A valid UPI ID (e.g. name@upi) is required.'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_hash !~ '^\$2[aby]\$' THEN
    RAISE EXCEPTION 'INVALID_INPUT: PIN hash must be a valid bcrypt hash.'
      USING ERRCODE = 'P0001';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.retailers
    WHERE room_number = v_room
    FOR UPDATE
  ) THEN
    RAISE EXCEPTION 'INVALID_INPUT: Room % already has a seller account. Use Sign In instead.', v_room
      USING ERRCODE = 'P0001';
  END IF;

  IF v_phone IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.retailers WHERE phone_number = v_phone
  ) THEN
    RAISE EXCEPTION 'INVALID_INPUT: Phone number % is already registered to another seller room.', v_phone
      USING ERRCODE = 'P0001';
  END IF;

  BEGIN
    INSERT INTO public.retailers (
      room_number,
      seller_name,
      upi_id,
      phone_number,
      phone_verified_at,
      is_open,
      offers_delivery,
      unpaid_dues_inr,
      credit_balance_inr,
      billing_cycle_started_at,
      is_blocked,
      closed_until,
      last_seen,
      last_assigned_at,
      completed_orders_count
    )
    VALUES (
      v_room,
      v_name,
      v_upi,
      v_phone,
      CASE WHEN v_phone IS NOT NULL THEN now() ELSE NULL END,
      true,
      COALESCE(p_offers_delivery, false),
      0,
      0,
      now(),
      false,
      NULL,
      now(),
      NULL,
      0
    )
    RETURNING * INTO v_retailer;
  EXCEPTION
    WHEN unique_violation THEN
      RAISE EXCEPTION 'INVALID_INPUT: Room % or phone number already has a seller account.', v_room
        USING ERRCODE = 'P0001';
  END;

  INSERT INTO public.retailer_credentials (room_number, pin_hash)
  VALUES (v_room, v_hash);

  INSERT INTO public.retailer_stock (retailer_room, product_id, quantity)
  SELECT v_room, p.id, 0
  FROM public.products p
  WHERE p.is_active = true
    AND p.is_removed = false
    AND p.created_by_room IS NULL
  ON CONFLICT (retailer_room, product_id) DO NOTHING;

  RETURN public._to_public_retailer(v_retailer);
END;
$$;

-- ==========================================
-- 4. Permissions
-- ==========================================

REVOKE ALL ON FUNCTION public._is_retailer_frozen(public.retailers, timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._to_public_retailer(public.retailers) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._place_order_core(public.consumer_devices, jsonb, text, text, text[], text, text) FROM PUBLIC, anon, authenticated;

REVOKE ALL ON FUNCTION public.place_order(text, jsonb, text, text, text[], text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.place_order(text, jsonb, text, text, text[], text, text) TO service_role;

REVOKE ALL ON FUNCTION public.accept_order_seller(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.accept_order_seller(text, text) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.retailer_set_stock(text, integer, text, integer, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.retailer_set_stock(text, integer, text, integer, text) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.register_retailer(text, text, text, text, boolean, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.register_retailer(text, text, text, text, boolean, text) TO service_role;
