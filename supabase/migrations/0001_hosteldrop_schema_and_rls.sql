-- HostelDrop Production Schema, Constraints, RLS, Realtime & Storage
-- Safe to run on Supabase Postgres (PostgreSQL 15+)

-- 1. Core Tables

CREATE TABLE IF NOT EXISTS public.products (
  id text PRIMARY KEY,
  name text NOT NULL,
  category text NOT NULL CHECK (category IN ('noodles', 'snacks', 'drinks', 'stationery')),
  uniform_price_inr integer NOT NULL CHECK (uniform_price_inr > 0),
  image_url text NOT NULL DEFAULT '',
  icon_key text NOT NULL DEFAULT 'snacks',
  is_active boolean NOT NULL DEFAULT false,
  needs_admin_audit boolean NOT NULL DEFAULT true
);

CREATE TABLE IF NOT EXISTS public.retailers (
  room_number text PRIMARY KEY,
  seller_name text NOT NULL,
  upi_id text NOT NULL,
  is_open boolean NOT NULL DEFAULT false,
  offers_delivery boolean NOT NULL DEFAULT false,
  unpaid_dues_inr integer NOT NULL DEFAULT 0 CHECK (unpaid_dues_inr >= 0),
  credit_balance_inr integer NOT NULL DEFAULT 0 CHECK (credit_balance_inr >= 0),
  closed_until timestamptz NULL,
  last_seen timestamptz NOT NULL DEFAULT now(),
  last_login_at timestamptz NULL,
  last_assigned_at timestamptz NULL,
  completed_orders_count integer NOT NULL DEFAULT 0 CHECK (completed_orders_count >= 0)
);

-- Isolated credentials table: zero anon/public RLS access.
CREATE TABLE IF NOT EXISTS public.retailer_credentials (
  room_number text PRIMARY KEY REFERENCES public.retailers(room_number) ON DELETE CASCADE,
  pin_hash text NOT NULL
);

CREATE TABLE IF NOT EXISTS public.retailer_stock (
  retailer_room text NOT NULL REFERENCES public.retailers(room_number) ON DELETE CASCADE,
  product_id text NOT NULL REFERENCES public.products(id) ON DELETE CASCADE,
  quantity integer NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  PRIMARY KEY (retailer_room, product_id)
);

CREATE TABLE IF NOT EXISTS public.consumer_devices (
  device_id text PRIMARY KEY,
  current_streak integer NOT NULL DEFAULT 0 CHECK (current_streak >= 0),
  strikes_count integer NOT NULL DEFAULT 0 CHECK (strikes_count >= 0),
  last_strike_at timestamptz NULL,
  frozen_until timestamptz NULL,
  recent_seller_rooms text[] NOT NULL DEFAULT '{}'::text[],
  refusal_timestamps timestamptz[] NOT NULL DEFAULT '{}'::timestamptz[]
);

CREATE TABLE IF NOT EXISTS public.orders (
  id text PRIMARY KEY,
  device_id text NOT NULL REFERENCES public.consumer_devices(device_id) ON DELETE RESTRICT,
  retailer_room text NOT NULL REFERENCES public.retailers(room_number) ON DELETE RESTRICT,
  delivery_type text NOT NULL CHECK (delivery_type IN ('pickup', 'delivery')),
  delivery_fee_inr integer NOT NULL CHECK (delivery_fee_inr IN (0, 5)),
  consumer_room text NULL,
  subtotal_inr integer NOT NULL CHECK (subtotal_inr >= 0),
  total_payable_inr integer NOT NULL CHECK (total_payable_inr >= 0),
  commission_inr integer NOT NULL DEFAULT 1 CHECK (commission_inr = 1),
  status text NOT NULL CHECK (status IN ('active', 'completed', 'cancelled_buyer', 'refused_seller', 'expired')),
  rerouted_from_order_id text NULL REFERENCES public.orders(id),
  wrong_attempts integer NOT NULL DEFAULT 0 CHECK (wrong_attempts >= 0),
  is_flagged boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  completed_at timestamptz NULL
);

CREATE TABLE IF NOT EXISTS public.order_items (
  id text PRIMARY KEY,
  order_id text NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  product_id text NOT NULL REFERENCES public.products(id),
  product_name text NOT NULL,
  unit_price_inr integer NOT NULL CHECK (unit_price_inr > 0),
  quantity integer NOT NULL CHECK (quantity > 0),
  line_total_inr integer NOT NULL CHECK (line_total_inr >= 0)
);

-- Isolated handover secret table: zero anon/public RLS access so sellers cannot inspect it.
CREATE TABLE IF NOT EXISTS public.order_secrets (
  order_id text PRIMARY KEY REFERENCES public.orders(id) ON DELETE CASCADE,
  letter text NOT NULL CHECK (letter IN ('A', 'K', 'P', 'T'))
);

CREATE TABLE IF NOT EXISTS public.seller_refusal_logs (
  id text PRIMARY KEY,
  retailer_room text NOT NULL REFERENCES public.retailers(room_number) ON DELETE CASCADE,
  order_id text NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.reward_claims (
  id text PRIMARY KEY,
  device_id text NOT NULL REFERENCES public.consumer_devices(device_id) ON DELETE RESTRICT,
  gift_type text NOT NULL CHECK (gift_type IN ('Chocopie', 'Tedhe Medhe')),
  assigned_retailer_room text NOT NULL REFERENCES public.retailers(room_number) ON DELETE RESTRICT,
  status text NOT NULL CHECK (status IN ('pending', 'fulfilled')),
  fulfilled_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Server-only login rate-limit table (5 attempts per 15 minutes per room/IP).
CREATE TABLE IF NOT EXISTS public.retailer_login_attempts (
  attempt_key text PRIMARY KEY,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  window_started_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 2. Indexes & Dual-Lock Constraints

-- Enforce dual lock at the database constraint level:
-- At most 1 active order per retailer room AND at most 1 active order per buyer device.
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_one_active_per_retailer
  ON public.orders (retailer_room)
  WHERE status = 'active';

CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_one_active_per_device
  ON public.orders (device_id)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_orders_device_created
  ON public.orders (device_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_orders_retailer_created
  ON public.orders (retailer_room, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_orders_active_expires
  ON public.orders (expires_at)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_order_items_order_id
  ON public.order_items (order_id);

CREATE INDEX IF NOT EXISTS idx_seller_refusal_logs_room_created
  ON public.seller_refusal_logs (retailer_room, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_reward_claims_device
  ON public.reward_claims (device_id);

CREATE INDEX IF NOT EXISTS idx_reward_claims_retailer_status
  ON public.reward_claims (assigned_retailer_room, status);

-- 3. Row Level Security & Direct Client Write Blocking

ALTER TABLE public.products ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.retailers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.retailer_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.retailer_stock ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.consumer_devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_secrets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.seller_refusal_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reward_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.retailer_login_attempts ENABLE ROW LEVEL SECURITY;

-- Block all direct writes from client roles (anon & authenticated).
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON ALL TABLES IN SCHEMA public FROM PUBLIC, anon, authenticated;

-- Completely lock down sensitive tables from anon & authenticated SELECT as well.
REVOKE ALL ON TABLE public.retailer_credentials FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.order_secrets FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.consumer_devices FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.seller_refusal_logs FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.retailer_login_attempts FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.order_items FROM PUBLIC, anon, authenticated;

-- Also prevent anon from reading raw retailers, stock, orders, or reward_claims directly.
-- Buyers read catalog & their own active order solely via SECURITY DEFINER RPCs.
REVOKE ALL ON TABLE public.retailers FROM PUBLIC, anon;
REVOKE ALL ON TABLE public.retailer_stock FROM PUBLIC, anon;
REVOKE ALL ON TABLE public.orders FROM PUBLIC, anon;
REVOKE ALL ON TABLE public.reward_claims FROM PUBLIC, anon;
REVOKE ALL ON TABLE public.products FROM PUBLIC, anon;

-- Grant SELECT ONLY to authenticated role for room-scoped Realtime subscriptions (enforced by RLS below).
GRANT SELECT ON TABLE public.retailers TO authenticated;
GRANT SELECT ON TABLE public.retailer_stock TO authenticated;
GRANT SELECT ON TABLE public.orders TO authenticated;
GRANT SELECT ON TABLE public.reward_claims TO authenticated;

-- Room-scoped SELECT policies for authenticated retailers (JWT carrying room_number claim).
DROP POLICY IF EXISTS "retailer_select_own_profile" ON public.retailers;
CREATE POLICY "retailer_select_own_profile"
  ON public.retailers
  FOR SELECT
  TO authenticated
  USING (room_number = COALESCE(auth.jwt() ->> 'room_number', ''));

DROP POLICY IF EXISTS "retailer_select_own_stock" ON public.retailer_stock;
CREATE POLICY "retailer_select_own_stock"
  ON public.retailer_stock
  FOR SELECT
  TO authenticated
  USING (retailer_room = COALESCE(auth.jwt() ->> 'room_number', ''));

DROP POLICY IF EXISTS "retailer_select_own_orders" ON public.orders;
CREATE POLICY "retailer_select_own_orders"
  ON public.orders
  FOR SELECT
  TO authenticated
  USING (retailer_room = COALESCE(auth.jwt() ->> 'room_number', ''));

DROP POLICY IF EXISTS "retailer_select_own_rewards" ON public.reward_claims;
CREATE POLICY "retailer_select_own_rewards"
  ON public.reward_claims
  FOR SELECT
  TO authenticated
  USING (assigned_retailer_room = COALESCE(auth.jwt() ->> 'room_number', ''));

-- 4. Supabase Realtime Publication & Scoped Channel Authorization

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    BEGIN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.orders;
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;
    BEGIN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.retailer_stock;
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;
    BEGIN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.retailers;
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;
    BEGIN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.reward_claims;
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;
  END IF;
END $$;

-- Scope private Realtime Broadcast/Presence channels strictly to the retailer's own room_number.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.tables
    WHERE table_schema = 'realtime' AND table_name = 'messages'
  ) THEN
    EXECUTE 'DROP POLICY IF EXISTS "retailer_realtime_topic_read" ON realtime.messages';
    EXECUTE '
      CREATE POLICY "retailer_realtime_topic_read"
      ON realtime.messages
      FOR SELECT
      TO authenticated
      USING (
        realtime.topic() = (''retailer:'' || COALESCE(auth.jwt() ->> ''room_number'', ''''))
      )
    ';
  END IF;
EXCEPTION
  WHEN insufficient_privilege OR undefined_function OR undefined_table THEN
    NULL;
END $$;

-- 5. Supabase Storage Bucket for Admin Product Images

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'product-images',
  'product-images',
  true,
  2097152,
  ARRAY['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/svg+xml']
)
ON CONFLICT (id) DO UPDATE SET
  public = EXCLUDED.public,
  file_size_limit = EXCLUDED.file_size_limit,
  allowed_mime_types = EXCLUDED.allowed_mime_types;

DO $$
BEGIN
  DROP POLICY IF EXISTS "public_read_product_images" ON storage.objects;
  CREATE POLICY "public_read_product_images"
    ON storage.objects
    FOR SELECT
    TO public
    USING (bucket_id = 'product-images');
EXCEPTION
  WHEN insufficient_privilege OR undefined_table THEN
    NULL;
END $$;
