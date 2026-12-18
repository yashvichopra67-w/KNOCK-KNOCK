-- Enforce strict 4-character room numbers: 3 digits (101–930) + uppercase block letter (A, B, C, or D), e.g., 714D.
-- Replaces legacy 0009 regex ('^[0-9]{3}[ABC]$') and normalizes/validates across retailers, consumers, requests, and orders.

-- 1. Normalize existing lowercase/untrimmed room numbers safely
UPDATE public.retailers
SET room_number = upper(btrim(room_number))
WHERE room_number <> upper(btrim(room_number));

UPDATE public.consumer_devices
SET room_number = upper(btrim(room_number))
WHERE room_number IS NOT NULL
  AND room_number <> upper(btrim(room_number));

UPDATE public.retailer_verification_requests
SET room_number = upper(btrim(room_number))
WHERE room_number <> upper(btrim(room_number));

UPDATE public.orders
SET consumer_room = upper(btrim(consumer_room))
WHERE consumer_room IS NOT NULL
  AND consumer_room <> upper(btrim(consumer_room));

-- 2. Shared room-number validation helper (101–930 + A/B/C/D)
CREATE OR REPLACE FUNCTION public._is_valid_room_number(p_room text)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_clean text;
  v_num integer;
BEGIN
  v_clean := upper(btrim(COALESCE(p_room, '')));
  IF v_clean !~ '^[1-9][0-9]{2}[ABCD]$' THEN
    RETURN false;
  END IF;
  v_num := substring(v_clean FROM 1 FOR 3)::integer;
  RETURN v_num >= 101 AND v_num <= 930;
END;
$$;

-- 3. Add strict CHECK constraints (NOT VALID so any legacy historical rows do not fail migration, enforced on all new inserts/updates)
ALTER TABLE public.retailers
  DROP CONSTRAINT IF EXISTS retailers_room_number_check,
  ADD CONSTRAINT retailers_room_number_check
    CHECK (room_number ~ '^(10[1-9]|1[1-9][0-9]|[2-8][0-9]{2}|9[0-2][0-9]|930)[ABCD]$') NOT VALID;

ALTER TABLE public.consumer_devices
  DROP CONSTRAINT IF EXISTS consumer_devices_room_number_check,
  ADD CONSTRAINT consumer_devices_room_number_check
    CHECK (
      room_number IS NULL
      OR room_number ~ '^(10[1-9]|1[1-9][0-9]|[2-8][0-9]{2}|9[0-2][0-9]|930)[ABCD]$'
    ) NOT VALID;

ALTER TABLE public.retailer_verification_requests
  DROP CONSTRAINT IF EXISTS retailer_verification_requests_room_number_check,
  ADD CONSTRAINT retailer_verification_requests_room_number_check
    CHECK (room_number ~ '^(10[1-9]|1[1-9][0-9]|[2-8][0-9]{2}|9[0-2][0-9]|930)[ABCD]$') NOT VALID;

ALTER TABLE public.orders
  DROP CONSTRAINT IF EXISTS orders_consumer_room_check,
  ADD CONSTRAINT orders_consumer_room_check
    CHECK (
      consumer_room IS NULL
      OR consumer_room ~ '^(10[1-9]|1[1-9][0-9]|[2-8][0-9]{2}|9[0-2][0-9]|930)[ABCD]$'
    ) NOT VALID;

ALTER TABLE public.orders
  DROP CONSTRAINT IF EXISTS orders_retailer_room_check,
  ADD CONSTRAINT orders_retailer_room_check
    CHECK (retailer_room ~ '^(10[1-9]|1[1-9][0-9]|[2-8][0-9]{2}|9[0-2][0-9]|930)[ABCD]$') NOT VALID;

-- 4. Update submit_retailer_verification_request (replaces 0009 regex)
CREATE OR REPLACE FUNCTION public.submit_retailer_verification_request(
  p_id text,
  p_room_number text,
  p_phone_number text,
  p_reason text DEFAULT ''
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_room text;
  v_phone text;
  v_reason text;
  v_phone_room text;
  v_row public.retailer_verification_requests;
BEGIN
  v_room := upper(btrim(COALESCE(p_room_number, '')));
  v_phone := btrim(COALESCE(p_phone_number, ''));
  v_reason := btrim(COALESCE(p_reason, ''));

  IF NOT public._is_valid_room_number(v_room) THEN
    RAISE EXCEPTION 'INVALID_INPUT: Enter a valid 4-character room number: 101–930 followed by A, B, C, or D (e.g., 714D).'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_phone = '' THEN
    RAISE EXCEPTION 'INVALID_INPUT: Mobile number is required.'
      USING ERRCODE = 'P0001';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.retailers WHERE upper(btrim(room_number)) = v_room
  ) THEN
    RAISE EXCEPTION 'INVALID_INPUT: This ID already exists.'
      USING ERRCODE = 'P0001';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.retailer_verification_requests
    WHERE upper(btrim(room_number)) = v_room
      AND status <> 'declined'
  ) THEN
    RAISE EXCEPTION 'INVALID_INPUT: This ID already exists.'
      USING ERRCODE = 'P0001';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.consumer_devices
    WHERE room_number IS NOT NULL
      AND upper(btrim(room_number)) = v_room
      AND phone_number IS DISTINCT FROM v_phone
  ) THEN
    RAISE EXCEPTION 'INVALID_INPUT: This ID already exists.'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT room_number INTO v_phone_room
  FROM public.retailers
  WHERE phone_number = v_phone
  LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'INVALID_INPUT: A retailer account already exists for mobile number % (Room %).', v_phone, v_phone_room
      USING ERRCODE = 'P0001';
  END IF;

  SELECT room_number INTO v_phone_room
  FROM public.retailer_verification_requests
  WHERE phone_number = v_phone
    AND status = 'pending'
  LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'INVALID_INPUT: A pending verification request already exists for mobile number % (Room %).', v_phone, v_phone_room
      USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO public.retailer_verification_requests (
    id,
    room_number,
    phone_number,
    reason,
    status,
    created_at,
    reviewed_at
  )
  VALUES (
    p_id,
    v_room,
    v_phone,
    v_reason,
    'pending',
    now(),
    NULL
  )
  RETURNING * INTO v_row;

  RETURN to_jsonb(v_row);
END;
$$;

REVOKE ALL ON FUNCTION public.submit_retailer_verification_request(text, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_retailer_verification_request(text, text, text, text) TO service_role;

-- 5. Update register_retailer to validate strict room format & enforce cross-role uppercase uniqueness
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
  v_room := upper(btrim(COALESCE(p_room_number, '')));
  IF v_room = '' THEN
    RAISE EXCEPTION 'INVALID_INPUT: Room number is required.'
      USING ERRCODE = 'P0001';
  END IF;
  IF NOT public._is_valid_room_number(v_room) THEN
    RAISE EXCEPTION 'INVALID_INPUT: Enter a valid 4-character room number: 101–930 followed by A, B, C, or D (e.g., 714D).'
      USING ERRCODE = 'P0001';
  END IF;

  v_name := COALESCE(NULLIF(btrim(COALESCE(p_seller_name, '')), ''), 'Room ' || v_room);
  v_upi := btrim(COALESCE(p_upi_id, ''));
  v_hash := btrim(COALESCE(p_pin_hash, ''));
  v_phone := NULLIF(btrim(COALESCE(p_phone_number, '')), '');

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
    WHERE upper(btrim(room_number)) = v_room
    FOR UPDATE
  ) THEN
    RAISE EXCEPTION 'INVALID_INPUT: Room number not available — this room number is already in use. Please coordinate with Admin (customer service).'
      USING ERRCODE = 'P0001';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.consumer_devices
    WHERE room_number IS NOT NULL
      AND upper(btrim(room_number)) = v_room
      AND (v_phone IS NULL OR phone_number IS DISTINCT FROM v_phone)
  ) THEN
    RAISE EXCEPTION 'INVALID_INPUT: Room number not available — this room number is already in use. Please coordinate with Admin (customer service).'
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
      RAISE EXCEPTION 'INVALID_INPUT: Room number not available — this room number is already in use. Please coordinate with Admin (customer service).'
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

-- 6. Update admin_reassign_room to normalize & enforce strict 101–930 + A/B/C/D rule
CREATE OR REPLACE FUNCTION public.admin_reassign_room(
  p_target_type text,
  p_target_id text,
  p_new_room_number text,
  p_release_conflicting_consumer boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_target_type text;
  v_target_id text;
  v_new_room text;
  v_retailer public.retailers;
  v_consumer public.consumer_devices;
  v_conflict_retailer public.retailers;
  v_conflict_consumer public.consumer_devices;
  v_prev_room text;
  v_released_consumer_id text := NULL;
BEGIN
  v_target_type := btrim(COALESCE(p_target_type, ''));
  v_target_id := btrim(COALESCE(p_target_id, ''));
  v_new_room := upper(btrim(COALESCE(p_new_room_number, '')));

  IF v_target_id = '' THEN
    RAISE EXCEPTION 'INVALID_INPUT: target_id is required.'
      USING ERRCODE = 'P0001';
  END IF;
  IF v_new_room = '' THEN
    RAISE EXCEPTION 'INVALID_INPUT: Room number is required.'
      USING ERRCODE = 'P0001';
  END IF;
  IF NOT public._is_valid_room_number(v_new_room) THEN
    RAISE EXCEPTION 'INVALID_INPUT: Enter a valid 4-character room number: 101–930 followed by A, B, C, or D (e.g., 714D).'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_target_type = 'retailer' THEN
    SELECT * INTO v_retailer
    FROM public.retailers
    WHERE upper(btrim(room_number)) = upper(v_target_id)
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'RETAILER_NOT_FOUND: Retailer room % not found.', v_target_id
        USING ERRCODE = 'P0001';
    END IF;

    IF EXISTS (
      SELECT 1 FROM public.orders
      WHERE retailer_room = v_retailer.room_number
        AND status IN ('pending_acceptance', 'pending_confirmation', 'active')
    ) THEN
      RAISE EXCEPTION 'ACTIVE_ORDER_EXISTS: Room % has an open order. Complete or cancel it before reassigning the room.', v_retailer.room_number
        USING ERRCODE = 'P0001';
    END IF;

    SELECT * INTO v_conflict_retailer
    FROM public.retailers
    WHERE upper(btrim(room_number)) = v_new_room
      AND room_number <> v_retailer.room_number;

    IF FOUND THEN
      RAISE EXCEPTION 'INVALID_INPUT: Room % is already registered to Retailer %. Reassign that retailer first.', v_new_room, v_conflict_retailer.seller_name
        USING ERRCODE = 'P0001';
    END IF;

    SELECT * INTO v_conflict_consumer
    FROM public.consumer_devices
    WHERE room_number IS NOT NULL
      AND upper(btrim(room_number)) = v_new_room
    FOR UPDATE;

    IF FOUND THEN
      IF COALESCE(p_release_conflicting_consumer, false) THEN
        UPDATE public.consumer_devices
        SET room_number = NULL
        WHERE device_id = v_conflict_consumer.device_id;
        v_released_consumer_id := v_conflict_consumer.device_id;
      ELSE
        RAISE EXCEPTION 'INVALID_INPUT: Room % is currently claimed by Consumer %. Release or transfer that consumer room first.', v_new_room, COALESCE(v_conflict_consumer.phone_number, v_conflict_consumer.device_id)
          USING ERRCODE = 'P0001';
      END IF;
    END IF;

    v_prev_room := v_retailer.room_number;

    IF v_prev_room <> v_new_room THEN
      UPDATE public.retailers
      SET room_number = v_new_room
      WHERE room_number = v_prev_room
      RETURNING * INTO v_retailer;

      UPDATE public.consumer_devices
      SET recent_seller_rooms = array_replace(recent_seller_rooms, v_prev_room, v_new_room)
      WHERE v_prev_room = ANY(recent_seller_rooms);
    END IF;

    RETURN jsonb_build_object(
      'target_type', 'retailer',
      'previous_room_number', v_prev_room,
      'new_room_number', v_new_room,
      'released_consumer_device_id', v_released_consumer_id,
      'retailer', public._to_public_retailer(v_retailer)
    );
  ELSIF v_target_type = 'consumer' THEN
    SELECT * INTO v_consumer
    FROM public.consumer_devices
    WHERE device_id = v_target_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'INVALID_INPUT: Consumer ''%'' not found.', v_target_id
        USING ERRCODE = 'P0001';
    END IF;

    SELECT * INTO v_conflict_retailer
    FROM public.retailers
    WHERE upper(btrim(room_number)) = v_new_room;

    IF FOUND THEN
      RAISE EXCEPTION 'INVALID_INPUT: Room % is already registered to Retailer %. Reassign that retailer first.', v_new_room, v_conflict_retailer.seller_name
        USING ERRCODE = 'P0001';
    END IF;

    SELECT * INTO v_conflict_consumer
    FROM public.consumer_devices
    WHERE room_number IS NOT NULL
      AND upper(btrim(room_number)) = v_new_room
      AND device_id <> v_consumer.device_id
    FOR UPDATE;

    IF FOUND THEN
      IF COALESCE(p_release_conflicting_consumer, false) THEN
        UPDATE public.consumer_devices
        SET room_number = NULL
        WHERE device_id = v_conflict_consumer.device_id;
        v_released_consumer_id := v_conflict_consumer.device_id;
      ELSE
        RAISE EXCEPTION 'INVALID_INPUT: Room % is already claimed by Consumer %.', v_new_room, COALESCE(v_conflict_consumer.phone_number, v_conflict_consumer.device_id)
          USING ERRCODE = 'P0001';
      END IF;
    END IF;

    v_prev_room := v_consumer.room_number;

    UPDATE public.consumer_devices
    SET room_number = v_new_room
    WHERE device_id = v_consumer.device_id
    RETURNING * INTO v_consumer;

    RETURN jsonb_build_object(
      'target_type', 'consumer',
      'previous_room_number', v_prev_room,
      'new_room_number', v_new_room,
      'released_consumer_device_id', v_released_consumer_id,
      'consumer', to_jsonb(v_consumer)
    );
  ELSE
    RAISE EXCEPTION 'INVALID_INPUT: target_type must be retailer or consumer.'
      USING ERRCODE = 'P0001';
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_reassign_room(text, text, text, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_reassign_room(text, text, text, boolean) TO service_role;

-- 7. Update place_order wrapper to normalize and strictly validate consumer_room / target_retailer_room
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
  v_clean_consumer_room text;
  v_clean_target_room text;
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
    v_clean_target_room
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

