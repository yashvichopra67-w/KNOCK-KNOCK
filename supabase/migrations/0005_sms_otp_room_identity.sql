-- HostelDrop SMS OTP, Unique Room Identity & Admin SMS Sender Numbers

-- 1. Room identity & optional display name on consumer_devices + OTP challenge room tracking
ALTER TABLE public.consumer_devices
  ADD COLUMN IF NOT EXISTS room_number text NULL,
  ADD COLUMN IF NOT EXISTS display_name text NULL;

ALTER TABLE public.phone_otp_challenges
  ADD COLUMN IF NOT EXISTS room_number text NULL;

-- Case-insensitive / trimmed room uniqueness
CREATE UNIQUE INDEX IF NOT EXISTS idx_retailers_room_number_ci
  ON public.retailers (lower(btrim(room_number)));

CREATE UNIQUE INDEX IF NOT EXISTS idx_consumer_devices_room_number_ci
  ON public.consumer_devices (lower(btrim(room_number)))
  WHERE room_number IS NOT NULL;

-- 2. Admin-managed SMS Sender Numbers table (server-only)
CREATE TABLE IF NOT EXISTS public.sms_sender_numbers (
  phone_number text PRIMARY KEY,
  label text NOT NULL DEFAULT '',
  is_active boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_sms_sender_one_active
  ON public.sms_sender_numbers (is_active)
  WHERE is_active = true;

ALTER TABLE public.sms_sender_numbers ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.sms_sender_numbers FROM PUBLIC, anon, authenticated;

INSERT INTO public.sms_sender_numbers (phone_number, label, is_active)
VALUES
  ('+15005550006', 'Primary OTP Gateway', true),
  ('+919800000001', 'HostelDrop Backup Line', false)
ON CONFLICT (phone_number) DO NOTHING;

-- 3. Atomic RPC to switch active admin SMS sender number
CREATE OR REPLACE FUNCTION public.admin_set_active_sms_sender(p_phone_number text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_phone text;
  v_row public.sms_sender_numbers;
BEGIN
  v_phone := btrim(COALESCE(p_phone_number, ''));
  IF NOT EXISTS (SELECT 1 FROM public.sms_sender_numbers WHERE phone_number = v_phone) THEN
    RAISE EXCEPTION 'INVALID_INPUT: Sender number ''%'' not found.', v_phone
      USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.sms_sender_numbers
  SET is_active = false
  WHERE is_active = true;

  UPDATE public.sms_sender_numbers
  SET is_active = true
  WHERE phone_number = v_phone
  RETURNING * INTO v_row;

  RETURN to_jsonb(v_row);
END;
$$;

REVOKE ALL ON FUNCTION public.admin_set_active_sms_sender(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_set_active_sms_sender(text) TO service_role;

-- 4. Update register_retailer RPC for normalized room identity, optional name, and "Room number not available"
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
  v_room := upper(regexp_replace(btrim(COALESCE(p_room_number, '')), '\s+', ' ', 'g'));
  IF v_room = '' THEN
    RAISE EXCEPTION 'INVALID_INPUT: Room number is required.'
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
    WHERE lower(btrim(room_number)) = lower(v_room)
    FOR UPDATE
  ) THEN
    RAISE EXCEPTION 'INVALID_INPUT: Room number not available'
      USING ERRCODE = 'P0001';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.consumer_devices
    WHERE room_number IS NOT NULL
      AND lower(btrim(room_number)) = lower(v_room)
      AND (v_phone IS NULL OR phone_number IS DISTINCT FROM v_phone)
  ) THEN
    RAISE EXCEPTION 'INVALID_INPUT: Room number not available'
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
      RAISE EXCEPTION 'INVALID_INPUT: Room number not available'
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
