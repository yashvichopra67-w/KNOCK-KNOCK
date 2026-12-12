-- HostelDrop Streak Spin Wheel Settings & Spin Claims Log

CREATE TABLE IF NOT EXISTS public.spin_reward_settings (
  id text PRIMARY KEY,
  reward_title text NOT NULL,
  reward_description text NOT NULL DEFAULT '',
  win_probability_pct integer NOT NULL CHECK (win_probability_pct >= 0 AND win_probability_pct <= 100),
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO public.spin_reward_settings (id, reward_title, reward_description, win_probability_pct)
VALUES (
  'default',
  'Special Surprise Voucher',
  'Admin-fulfilled HostelDrop 20-order streak spin reward.',
  10
)
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.spin_reward_claims (
  id text PRIMARY KEY,
  device_id text NOT NULL REFERENCES public.consumer_devices(device_id) ON DELETE RESTRICT,
  consumer_room text NULL,
  consumer_phone text NULL,
  outcome text NOT NULL CHECK (outcome IN ('win', 'no_reward')),
  reward_title text NOT NULL,
  reward_description text NOT NULL DEFAULT '',
  win_probability_pct integer NOT NULL CHECK (win_probability_pct >= 0 AND win_probability_pct <= 100),
  slice_index integer NOT NULL CHECK (slice_index >= 0 AND slice_index < 8),
  status text NOT NULL CHECK (status IN ('no_reward', 'pending', 'fulfilled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  fulfilled_at timestamptz NULL
);

CREATE INDEX IF NOT EXISTS idx_spin_reward_claims_device
  ON public.spin_reward_claims (device_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_spin_reward_claims_status
  ON public.spin_reward_claims (status, created_at DESC);

ALTER TABLE public.spin_reward_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.spin_reward_claims ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.spin_reward_settings FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.spin_reward_claims FROM PUBLIC, anon, authenticated;

-- Atomic server-side spin RPC: locks consumer row, verifies streak >= 20, resets streak to 0,
-- computes weighted roll against Admin win_probability_pct, and records spin_reward_claims.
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
      'Admin-fulfilled HostelDrop 20-order streak spin reward.',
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

CREATE OR REPLACE FUNCTION public.admin_fulfill_spin_reward(p_claim_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_claim public.spin_reward_claims;
BEGIN
  SELECT * INTO v_claim
  FROM public.spin_reward_claims
  WHERE id = btrim(COALESCE(p_claim_id, ''))
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'REWARD_CLAIM_NOT_FOUND: Spin reward claim not found.'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_claim.outcome <> 'win' THEN
    RAISE EXCEPTION 'INVALID_INPUT: Only winning spin rewards can be marked fulfilled.'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_claim.status = 'fulfilled' THEN
    RAISE EXCEPTION 'REWARD_ALREADY_FULFILLED: Spin reward has already been fulfilled.'
      USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.spin_reward_claims
  SET status = 'fulfilled',
      fulfilled_at = now()
  WHERE id = v_claim.id
  RETURNING * INTO v_claim;

  RETURN to_jsonb(v_claim);
END;
$$;

REVOKE ALL ON FUNCTION public.admin_fulfill_spin_reward(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_fulfill_spin_reward(text) TO service_role;
