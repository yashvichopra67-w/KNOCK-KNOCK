-- Web Push subscriptions for retailer new-order alerts.
CREATE TABLE IF NOT EXISTS public.push_subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL UNIQUE,
  subscription jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user_id
  ON public.push_subscriptions (user_id);

ALTER TABLE public.push_subscriptions ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.push_subscriptions FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.push_subscriptions TO authenticated;
GRANT ALL ON TABLE public.push_subscriptions TO service_role;

DROP POLICY IF EXISTS "retailer_manage_own_push_subscription" ON public.push_subscriptions;
CREATE POLICY "retailer_manage_own_push_subscription"
  ON public.push_subscriptions
  FOR ALL
  TO authenticated
  USING (user_id = COALESCE(auth.jwt() ->> 'room_number', auth.uid()::text, ''))
  WITH CHECK (user_id = COALESCE(auth.jwt() ->> 'room_number', auth.uid()::text, ''));
