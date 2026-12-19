-- Backfill historical consumer & retailer phone numbers from orders and verification requests
-- without overwriting existing verified numbers or violating cross-role room/phone uniqueness.

-- 1. Backfill empty consumer_devices.phone_number from each device's latest order consumer_phone
WITH latest_device_phones AS (
  SELECT DISTINCT ON (o.device_id)
    o.device_id,
    public._normalize_indian_mobile_10(o.consumer_phone) AS phone_10,
    o.created_at
  FROM public.orders o
  WHERE o.consumer_phone IS NOT NULL
    AND btrim(o.consumer_phone) <> ''
    AND public._normalize_indian_mobile_10(o.consumer_phone) ~ '^[6-9][0-9]{9}$'
  ORDER BY o.device_id, o.created_at DESC
),
deduped_claims AS (
  SELECT DISTINCT ON (ldp.phone_10)
    ldp.device_id,
    ldp.phone_10
  FROM latest_device_phones ldp
  JOIN public.consumer_devices cd
    ON cd.device_id = ldp.device_id
  WHERE (cd.phone_number IS NULL OR btrim(cd.phone_number) = '')
    AND NOT EXISTS (
      SELECT 1
      FROM public.consumer_devices other
      WHERE other.phone_number IS NOT NULL
        AND btrim(other.phone_number) <> ''
        AND public._normalize_indian_mobile_10(other.phone_number) = ldp.phone_10
    )
  ORDER BY ldp.phone_10, ldp.created_at DESC
)
UPDATE public.consumer_devices cd
SET phone_number = dc.phone_10
FROM deduped_claims dc
WHERE cd.device_id = dc.device_id
  AND (cd.phone_number IS NULL OR btrim(cd.phone_number) = '');

-- 2. Backfill empty consumer_devices.room_number from latest delivery order consumer_room (only if unclaimed)
WITH latest_device_rooms AS (
  SELECT DISTINCT ON (o.device_id)
    o.device_id,
    upper(btrim(o.consumer_room)) AS room_upper,
    o.created_at
  FROM public.orders o
  WHERE o.consumer_room IS NOT NULL
    AND public._is_valid_room_number(upper(btrim(o.consumer_room)))
  ORDER BY o.device_id, o.created_at DESC
),
deduped_rooms AS (
  SELECT DISTINCT ON (ldr.room_upper)
    ldr.device_id,
    ldr.room_upper
  FROM latest_device_rooms ldr
  JOIN public.consumer_devices cd
    ON cd.device_id = ldr.device_id
  WHERE cd.room_number IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM public.retailers r
      WHERE upper(btrim(r.room_number)) = ldr.room_upper
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.consumer_devices other
      WHERE other.room_number IS NOT NULL
        AND upper(btrim(other.room_number)) = ldr.room_upper
    )
  ORDER BY ldr.room_upper, ldr.created_at DESC
)
UPDATE public.consumer_devices cd
SET room_number = dr.room_upper
FROM deduped_rooms dr
WHERE cd.device_id = dr.device_id
  AND cd.room_number IS NULL;

-- 3. Backfill empty retailers.phone_number from retailer_verification_requests
WITH ranked_requests AS (
  SELECT DISTINCT ON (upper(btrim(req.room_number)))
    upper(btrim(req.room_number)) AS room_upper,
    btrim(req.phone_number) AS req_phone,
    req.status,
    req.created_at
  FROM public.retailer_verification_requests req
  WHERE btrim(COALESCE(req.phone_number, '')) <> ''
  ORDER BY
    upper(btrim(req.room_number)),
    (CASE WHEN req.status = 'approved' THEN 0 WHEN req.status = 'pending' THEN 1 ELSE 2 END) ASC,
    req.created_at DESC
),
deduped_retailer_phones AS (
  SELECT DISTINCT ON (rr.req_phone)
    r.room_number,
    rr.req_phone
  FROM ranked_requests rr
  JOIN public.retailers r
    ON upper(btrim(r.room_number)) = rr.room_upper
  WHERE (r.phone_number IS NULL OR btrim(r.phone_number) = '')
    AND NOT EXISTS (
      SELECT 1 FROM public.retailers other
      WHERE other.phone_number IS NOT NULL
        AND (
          other.phone_number = rr.req_phone
          OR public._normalize_indian_mobile_10(other.phone_number) = public._normalize_indian_mobile_10(rr.req_phone)
        )
    )
  ORDER BY rr.req_phone, rr.created_at DESC
)
UPDATE public.retailers r
SET phone_number = drp.req_phone,
    phone_verified_at = COALESCE(r.phone_verified_at, now())
FROM deduped_retailer_phones drp
WHERE r.room_number = drp.room_number
  AND (r.phone_number IS NULL OR btrim(r.phone_number) = '');

-- 4. Compare normalized 10-digit mobiles when matching consumer_devices vs verification requests
CREATE OR REPLACE FUNCTION public.submit_retailer_verification_request(
  p_id text,
  p_room_number text,
  p_phone_number text,
  p_reason text DEFAULT '',
  p_seller_name text DEFAULT ''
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
  v_seller_name text;
  v_phone_room text;
  v_row public.retailer_verification_requests;
BEGIN
  v_room := upper(regexp_replace(btrim(COALESCE(p_room_number, '')), '\s+', '', 'g'));
  v_phone := btrim(COALESCE(p_phone_number, ''));
  v_reason := btrim(COALESCE(p_reason, ''));
  v_seller_name := btrim(COALESCE(p_seller_name, ''));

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
      AND public._normalize_indian_mobile_10(phone_number) IS DISTINCT FROM public._normalize_indian_mobile_10(v_phone)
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
    seller_name,
    phone_number,
    reason,
    status,
    created_at,
    reviewed_at
  )
  VALUES (
    p_id,
    v_room,
    v_seller_name,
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

REVOKE ALL ON FUNCTION public.submit_retailer_verification_request(text, text, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_retailer_verification_request(text, text, text, text, text) TO service_role;

CREATE OR REPLACE FUNCTION public.approve_retailer_verification_request(p_request_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_req public.retailer_verification_requests;
  v_retailer public.retailers;
  v_phone_room text;
BEGIN
  SELECT * INTO v_req
  FROM public.retailer_verification_requests
  WHERE id = btrim(COALESCE(p_request_id, ''))
    AND status = 'pending'
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RETAILER_NOT_FOUND: Pending retailer verification request not found.'
      USING ERRCODE = 'P0001';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.retailers WHERE upper(btrim(room_number)) = upper(btrim(v_req.room_number))
  ) THEN
    RAISE EXCEPTION 'INVALID_INPUT: This ID already exists.'
      USING ERRCODE = 'P0001';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.consumer_devices
    WHERE room_number IS NOT NULL
      AND upper(btrim(room_number)) = upper(btrim(v_req.room_number))
      AND public._normalize_indian_mobile_10(phone_number) IS DISTINCT FROM public._normalize_indian_mobile_10(v_req.phone_number)
  ) THEN
    RAISE EXCEPTION 'INVALID_INPUT: This ID already exists.'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT room_number INTO v_phone_room
  FROM public.retailers
  WHERE phone_number = v_req.phone_number
  LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'INVALID_INPUT: Mobile number % is already registered to Room %.', v_req.phone_number, v_phone_room
      USING ERRCODE = 'P0001';
  END IF;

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
    blocked_reason,
    closed_until,
    last_seen,
    last_assigned_at,
    completed_orders_count,
    pin_setup_required
  )
  VALUES (
    upper(btrim(v_req.room_number)),
    COALESCE(NULLIF(btrim(v_req.seller_name), ''), 'Room ' || upper(btrim(v_req.room_number))),
    '',
    v_req.phone_number,
    now(),
    false,
    false,
    0,
    0,
    now(),
    false,
    NULL,
    NULL,
    now(),
    NULL,
    0,
    true
  )
  RETURNING * INTO v_retailer;

  INSERT INTO public.retailer_stock (retailer_room, product_id, quantity)
  SELECT upper(btrim(v_req.room_number)), p.id, 0
  FROM public.products p
  WHERE p.is_active = true
    AND p.is_removed = false
    AND p.created_by_room IS NULL
  ON CONFLICT (retailer_room, product_id) DO NOTHING;

  UPDATE public.retailer_verification_requests
  SET status = 'approved',
      reviewed_at = now()
  WHERE id = v_req.id
  RETURNING * INTO v_req;

  RETURN jsonb_build_object(
    'request', to_jsonb(v_req),
    'retailer', public._to_public_retailer(v_retailer)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.approve_retailer_verification_request(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.approve_retailer_verification_request(text) TO service_role;
