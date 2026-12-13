-- Store AES-256-GCM encrypted PIN preview inside isolated retailer_credentials
-- (table access remains strictly revoked from PUBLIC, anon, and authenticated).

ALTER TABLE public.retailer_credentials
  ADD COLUMN IF NOT EXISTS pin_encrypted text NULL;
