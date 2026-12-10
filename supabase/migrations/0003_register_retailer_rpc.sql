-- Atomic New Seller Registration RPC
-- Creates retailer profile, stores bcrypt-hashed PIN in isolated retailer_credentials,
-- and initializes retailer_stock = 0 for all active master catalog products.

CREATE OR REPLACE FUNCTION public.register_retailer(
  p_room_number text,
  p_seller_name text,
  p_upi_id text,
  p_pin_hash text,
  p_offers_delivery boolean DEFAULT false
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
  v_retailer public.retailers;
BEGIN
  v_room := btrim(COALESCE(p_room_number, ''));
  v_name := btrim(COALESCE(p_seller_name, ''));
  v_upi := btrim(COALESCE(p_upi_id, ''));
  v_hash := btrim(COALESCE(p_pin_hash, ''));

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

  BEGIN
    INSERT INTO public.retailers (
      room_number,
      seller_name,
      upi_id,
      is_open,
      offers_delivery,
      unpaid_dues_inr,
      credit_balance_inr,
      closed_until,
      last_seen,
      last_assigned_at,
      completed_orders_count
    )
    VALUES (
      v_room,
      v_name,
      v_upi,
      true,
      COALESCE(p_offers_delivery, false),
      0,
      0,
      NULL,
      now(),
      NULL,
      0
    )
    RETURNING * INTO v_retailer;
  EXCEPTION
    WHEN unique_violation THEN
      RAISE EXCEPTION 'INVALID_INPUT: Room % already has a seller account. Use Sign In instead.', v_room
        USING ERRCODE = 'P0001';
  END;

  INSERT INTO public.retailer_credentials (room_number, pin_hash)
  VALUES (v_room, v_hash);

  INSERT INTO public.retailer_stock (retailer_room, product_id, quantity)
  SELECT v_room, p.id, 0
  FROM public.products p
  WHERE p.is_active = true
  ON CONFLICT (retailer_room, product_id) DO NOTHING;

  RETURN public._to_public_retailer(v_retailer);
END;
$$;

REVOKE ALL ON FUNCTION public.register_retailer(text, text, text, text, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.register_retailer(text, text, text, text, boolean) TO service_role;
