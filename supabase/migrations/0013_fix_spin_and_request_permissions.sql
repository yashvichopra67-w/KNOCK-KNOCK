-- Knock Knock: Fix service_role table permissions, add SECURITY DEFINER RPCs for Spin Wheel
-- & Retailer Request Status, preserve declined verification requests for audit, and update copy.

-- 1. Explicitly grant privileges to service_role so PostgREST direct queries never fail with
--    "permission denied for table ..." on tables with strict REVOKE ALL rules.
GRANT USAGE ON SCHEMA public TO service_role;
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO service_role;
GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public TO service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role;

ALTER TABLE public.retailers
  ADD COLUMN IF NOT EXISTS last_login_at timestamptz NULL;

ALTER TABLE public.consumer_devices
  ADD COLUMN IF NOT EXISTS last_login_at timestamptz NULL;

ALTER TABLE public.retailer_credentials
  ADD COLUMN IF NOT EXISTS pin_encrypted text NULL;

GRANT ALL ON TABLE public.spin_reward_settings TO service_role;
GRANT ALL ON TABLE public.spin_reward_claims TO service_role;
GRANT ALL ON TABLE public.retailer_verification_requests TO service_role;

NOTIFY pgrst, 'reload schema';

-- 2. Replace legacy HostelDrop text in default Spin Wheel reward description
UPDATE public.spin_reward_settings
SET reward_description = 'Admin-fulfilled Knock Knock 20-order streak spin reward.',
    updated_at = now()
WHERE id = 'default'
  AND reward_description ILIKE '%HostelDrop%';

-- 3. SECURITY DEFINER RPCs for Spin Wheel settings & claims
CREATE OR REPLACE FUNCTION public.get_spin_reward_settings()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_settings public.spin_reward_settings;
BEGIN
  SELECT * INTO v_settings
  FROM public.spin_reward_settings
  WHERE id = 'default';

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'reward_title', 'Special Surprise Voucher',
      'reward_description', 'Admin-fulfilled Knock Knock 20-order streak spin reward.',
      'win_probability_pct', 10,
      'updated_at', now()
    );
  END IF;

  RETURN jsonb_build_object(
    'reward_title', v_settings.reward_title,
    'reward_description',
    CASE
      WHEN v_settings.reward_description = 'Admin-fulfilled HostelDrop 20-order streak spin reward.'
        THEN 'Admin-fulfilled Knock Knock 20-order streak spin reward.'
      ELSE v_settings.reward_description
    END,
    'win_probability_pct', v_settings.win_probability_pct,
    'updated_at', v_settings.updated_at
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_spin_reward_settings() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_spin_reward_settings() TO service_role;

CREATE OR REPLACE FUNCTION public.update_spin_reward_settings(
  p_reward_title text,
  p_reward_description text DEFAULT '',
  p_win_probability_pct integer DEFAULT 10
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_title text;
  v_desc text;
  v_pct integer;
  v_row public.spin_reward_settings;
BEGIN
  v_title := btrim(COALESCE(p_reward_title, ''));
  IF v_title = '' THEN
    RAISE EXCEPTION 'INVALID_INPUT: Reward title is required.'
      USING ERRCODE = 'P0001';
  END IF;

  v_desc := btrim(COALESCE(p_reward_description, ''));
  v_pct := COALESCE(p_win_probability_pct, 10);
  IF v_pct < 0 OR v_pct > 100 THEN
    RAISE EXCEPTION 'INVALID_INPUT: Win probability percentage must be between 0 and 100.'
      USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO public.spin_reward_settings (
    id,
    reward_title,
    reward_description,
    win_probability_pct,
    updated_at
  )
  VALUES ('default', v_title, v_desc, v_pct, now())
  ON CONFLICT (id) DO UPDATE SET
    reward_title = EXCLUDED.reward_title,
    reward_description = EXCLUDED.reward_description,
    win_probability_pct = EXCLUDED.win_probability_pct,
    updated_at = now()
  RETURNING * INTO v_row;

  RETURN jsonb_build_object(
    'reward_title', v_row.reward_title,
    'reward_description', v_row.reward_description,
    'win_probability_pct', v_row.win_probability_pct,
    'updated_at', v_row.updated_at
  );
END;
$$;

REVOKE ALL ON FUNCTION public.update_spin_reward_settings(text, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.update_spin_reward_settings(text, text, integer) TO service_role;

CREATE OR REPLACE FUNCTION public.list_spin_reward_claims(p_device_id text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_device text;
  v_rows jsonb;
BEGIN
  v_device := NULLIF(btrim(COALESCE(p_device_id, '')), '');

  SELECT COALESCE(jsonb_agg(to_jsonb(t)), '[]'::jsonb)
  INTO v_rows
  FROM (
    SELECT *
    FROM public.spin_reward_claims c
    WHERE v_device IS NULL OR c.device_id = v_device
    ORDER BY c.created_at DESC
    LIMIT 100
  ) t;

  RETURN v_rows;
END;
$$;

REVOKE ALL ON FUNCTION public.list_spin_reward_claims(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.list_spin_reward_claims(text) TO service_role;

CREATE OR REPLACE FUNCTION public.spin_streak_wheel(
  p_device_id text,
  p_roll_pct double precision DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_device_id text;
  v_consumer public.consumer_devices;
  v_settings public.spin_reward_settings;
  v_roll double precision;
  v_won boolean;
  v_outcome text;
  v_slice_index integer;
  v_status text;
  v_claim public.spin_reward_claims;
  v_claim_id text;
BEGIN
  v_device_id := btrim(COALESCE(p_device_id, ''));
  IF v_device_id = '' THEN
    RAISE EXCEPTION 'INVALID_INPUT: device_id is required.'
      USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO public.consumer_devices (device_id)
  VALUES (v_device_id)
  ON CONFLICT (device_id) DO NOTHING;

  SELECT * INTO v_consumer
  FROM public.consumer_devices
  WHERE device_id = v_device_id
  FOR UPDATE;

  IF v_consumer.is_blocked THEN
    RAISE EXCEPTION 'CONSUMER_FROZEN: Your buyer account has been blocked by Admin.'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_consumer.current_streak < 20 THEN
    RAISE EXCEPTION 'INSUFFICIENT_STREAK: You need a streak of 20 completed orders to spin the wheel (current: %).', v_consumer.current_streak
      USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_settings
  FROM public.spin_reward_settings
  WHERE id = 'default';

  IF NOT FOUND THEN
    INSERT INTO public.spin_reward_settings (id, reward_title, reward_description, win_probability_pct)
    VALUES (
      'default',
      'Special Surprise Voucher',
      'Admin-fulfilled Knock Knock 20-order streak spin reward.',
      10
    )
    ON CONFLICT (id) DO NOTHING;

    SELECT * INTO v_settings
    FROM public.spin_reward_settings
    WHERE id = 'default';
  END IF;

  UPDATE public.consumer_devices
  SET current_streak = 0
  WHERE device_id = v_device_id
  RETURNING * INTO v_consumer;

  v_roll := COALESCE(p_roll_pct, random() * 100.0);
  v_won := v_roll < v_settings.win_probability_pct;

  IF v_won THEN
    v_outcome := 'win';
    v_slice_index := 0;
    v_status := 'pending';
  ELSE
    v_outcome := 'no_reward';
    v_slice_index := 1 + floor(random() * 7)::integer;
    IF v_slice_index < 1 OR v_slice_index > 7 THEN
      v_slice_index := 1;
    END IF;
    v_status := 'no_reward';
  END IF;

  v_claim_id := 'spin_' || replace(gen_random_uuid()::text, '-', '');

  INSERT INTO public.spin_reward_claims (
    id,
    device_id,
    consumer_room,
    consumer_phone,
    outcome,
    reward_title,
    reward_description,
    win_probability_pct,
    slice_index,
    status
  )
  VALUES (
    v_claim_id,
    v_consumer.device_id,
    v_consumer.room_number,
    v_consumer.phone_number,
    v_outcome,
    v_settings.reward_title,
    v_settings.reward_description,
    v_settings.win_probability_pct,
    v_slice_index,
    v_status
  )
  RETURNING * INTO v_claim;

  RETURN jsonb_build_object(
    'outcome', v_outcome,
    'slice_index', v_slice_index,
    'reward_title', v_settings.reward_title,
    'reward_description', v_settings.reward_description,
    'win_probability_pct', v_settings.win_probability_pct,
    'spin_claim', to_jsonb(v_claim),
    'consumer', to_jsonb(v_consumer)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.spin_streak_wheel(text, double precision) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.spin_streak_wheel(text, double precision) TO service_role;

-- 4. SECURITY DEFINER status check + non-destructive Admin Reject for retailer verification requests
CREATE OR REPLACE FUNCTION public.get_retailer_verification_request_status(p_room_number text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_room text;
  v_retailer_room text;
  v_pin_setup_required boolean;
  v_req public.retailer_verification_requests;
BEGIN
  v_room := upper(regexp_replace(btrim(COALESCE(p_room_number, '')), '\s+', '', 'g'));
  IF v_room = '' THEN
    RAISE EXCEPTION 'INVALID_INPUT: room_number is required.'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT room_number, pin_setup_required
  INTO v_retailer_room, v_pin_setup_required
  FROM public.retailers
  WHERE lower(btrim(room_number)) = lower(v_room)
  LIMIT 1;

  IF FOUND THEN
    RETURN jsonb_build_object(
      'status', 'approved',
      'room_number', v_retailer_room,
      'pin_setup_required', COALESCE(v_pin_setup_required, false)
    );
  END IF;

  SELECT * INTO v_req
  FROM public.retailer_verification_requests
  WHERE upper(btrim(room_number)) = v_room
  ORDER BY
    CASE status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END,
    created_at DESC
  LIMIT 1;

  IF FOUND THEN
    RETURN jsonb_build_object(
      'status', v_req.status,
      'room_number', v_req.room_number,
      'pin_setup_required', (v_req.status = 'approved')
    );
  END IF;

  RETURN jsonb_build_object(
    'status', 'none',
    'room_number', v_room,
    'pin_setup_required', false
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_retailer_verification_request_status(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_retailer_verification_request_status(text) TO service_role;

CREATE OR REPLACE FUNCTION public.decline_retailer_verification_request(p_request_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_req public.retailer_verification_requests;
BEGIN
  SELECT * INTO v_req
  FROM public.retailer_verification_requests
  WHERE id = btrim(COALESCE(p_request_id, ''))
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RETAILER_NOT_FOUND: Retailer verification request not found.'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_req.status = 'approved' THEN
    RAISE EXCEPTION 'INVALID_INPUT: Approved retailer request cannot be rejected.'
      USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.retailer_verification_requests
  SET status = 'declined',
      reviewed_at = now()
  WHERE id = v_req.id
  RETURNING * INTO v_req;

  RETURN jsonb_build_object(
    'removed_id', v_req.id,
    'room_number', v_req.room_number,
    'request', to_jsonb(v_req)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.decline_retailer_verification_request(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.decline_retailer_verification_request(text) TO service_role;
