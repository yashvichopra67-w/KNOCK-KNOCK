-- Retailer Verification Requests Queue & First-Access PIN Setup
-- Supports minimal Room Number (101–930 + A, B, C, or D, e.g., 714D) + Mobile Number onboarding
-- with Admin live pop-up approval queue and first-access PIN + UPI setup.

ALTER TABLE public.retailers
  ADD COLUMN IF NOT EXISTS pin_setup_required boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS public.retailer_verification_requests (
  id text PRIMARY KEY,
  room_number text NOT NULL,
  phone_number text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'declined')),
  created_at timestamptz NOT NULL DEFAULT now(),
  reviewed_at timestamptz NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_retailer_requests_active_room
  ON public.retailer_verification_requests (upper(room_number))
  WHERE status IN ('pending', 'approved');

CREATE UNIQUE INDEX IF NOT EXISTS idx_retailer_requests_pending_phone
  ON public.retailer_verification_requests (phone_number)
  WHERE status = 'pending';

ALTER TABLE public.retailer_verification_requests ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.retailer_verification_requests FROM anon, authenticated;
