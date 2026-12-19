-- Retailer Verification Requests: reason column + SECURITY DEFINER RPCs for Admin & Submission

ALTER TABLE public.retailer_verification_requests
  ADD COLUMN IF NOT EXISTS reason text NOT NULL DEFAULT '';

ALTER TABLE public.retailer_verification_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.retailer_verification_requests FROM PUBLIC, anon, authenticated;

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
  v_room := upper(regexp_replace(btrim(COALESCE(p_room_number, '')), '\s+', '', 'g'));
  v_phone := btrim(COALESCE(p_phone_number, ''));
  v_reason := btrim(COALESCE(p_reason, ''));

  IF v_room !~ '^[1-9][0-9]{2}[ABCD]$'
     OR substring(v_room FROM 1 FOR 3)::integer < 101
     OR substring(v_room FROM 1 FOR 3)::integer > 930 THEN
    RAISE EXCEPTION 'INVALID_INPUT: Enter a valid 4-character room number: 101–930 followed by A, B, C, or D (e.g., 714D).'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_phone = '' THEN
    RAISE EXCEPTION 'INVALID_INPUT: Mobile number is required.'
      USING ERRCODE = 'P0001';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.retailers WHERE lower(btrim(room_number)) = lower(v_room)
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
      AND lower(btrim(room_number)) = lower(v_room)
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

CREATE OR REPLACE FUNCTION public.list_retailer_verification_requests()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_rows jsonb;
BEGIN
  SELECT COALESCE(
    jsonb_agg(
      to_jsonb(r)
      ORDER BY (CASE WHEN r.status = 'pending' THEN 0 ELSE 1 END), r.created_at DESC
    ),
    '[]'::jsonb
  )
  INTO v_rows
  FROM public.retailer_verification_requests r;

  RETURN v_rows;
END;
$$;

REVOKE ALL ON FUNCTION public.list_retailer_verification_requests() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.list_retailer_verification_requests() TO service_role;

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
    SELECT 1 FROM public.retailers WHERE lower(btrim(room_number)) = lower(v_req.room_number)
  ) THEN
    RAISE EXCEPTION 'INVALID_INPUT: This ID already exists.'
      USING ERRCODE = 'P0001';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.consumer_devices
    WHERE room_number IS NOT NULL
      AND lower(btrim(room_number)) = lower(v_req.room_number)
      AND phone_number IS DISTINCT FROM v_req.phone_number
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
    v_req.room_number,
    'Room ' || v_req.room_number,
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
  SELECT v_req.room_number, p.id, 0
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

CREATE OR REPLACE FUNCTION public.decline_retailer_verification_request(p_request_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_req public.retailer_verification_requests;
BEGIN
  DELETE FROM public.retailer_verification_requests
  WHERE id = btrim(COALESCE(p_request_id, ''))
  RETURNING * INTO v_req;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RETAILER_NOT_FOUND: Retailer verification request not found.'
      USING ERRCODE = 'P0001';
  END IF;

  RETURN jsonb_build_object(
    'removed_id', v_req.id,
    'room_number', v_req.room_number
  );
END;
$$;

REVOKE ALL ON FUNCTION public.decline_retailer_verification_request(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.decline_retailer_verification_request(text) TO service_role;
