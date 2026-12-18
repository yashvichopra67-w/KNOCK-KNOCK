-- HostelDrop Demo Seed SQL (15 Master Catalog Products + 4 Demo Retailers with bcrypt PINs)
-- Note: On Supabase Cloud, pgcrypto is installed in the `extensions` schema.
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;

INSERT INTO public.products (id, name, category, uniform_price_inr, image_url, icon_key, is_active, needs_admin_audit)
VALUES
  ('maggi-2-min-masala', 'Maggi 2-Min Masala', 'snacks', 25, '/products/maggi.png', 'noodles', true, false),
  ('lays-classic-salted', 'Lays Classic Salted', 'snacks', 20, '/products/lays-classic.png', 'chips', true, false),
  ('lays-cream-and-onion', 'Lays American Style Cream & Onion', 'snacks', 20, '/products/lays-cream-onion.png', 'chips', true, false),
  ('sting-energy-250ml', 'Sting Energy 250ml', 'others', 20, '/products/sting.png', 'energy-drink', true, false),
  ('coca-cola-250ml', 'Coca-Cola 250ml', 'others', 20, '/products/coca-cola.png', 'soda', true, false),
  ('lotte-chocopie', 'Lotte Chocopie', 'desserts', 10, '/products/chocopie.png', 'cake', true, false),
  ('tedhe-medhe', 'Tedhe Medhe', 'snacks', 10, '/products/tedhe-medhe.png', 'snacks', true, false),
  ('kurkure-masala-munch', 'Kurkure Masala Munch', 'snacks', 20, '/products/kurkure.png', 'snacks', true, false),
  ('cadbury-dairy-milk-10', 'Cadbury Dairy Milk ₹10', 'desserts', 10, '/products/dairy-milk.png', 'chocolate', true, false),
  ('oreo-biscuit-pack', 'Oreo Biscuit Pack', 'desserts', 10, '/products/oreo.png', 'biscuit', true, false),
  ('red-bull-250ml', 'Red Bull 250ml', 'others', 125, '/products/red-bull.png', 'energy-drink', true, false),
  ('blue-ball-pen', 'Blue Ball Pen', 'others', 10, '/products/blue-pen.png', 'pen', true, false),
  ('single-line-notebook', 'Single-Line Notebook', 'others', 40, '/products/notebook.png', 'notebook', true, false),
  ('amul-kool-milk', 'Amul Kool Flavoured Milk', 'others', 25, '/products/amul-kool.png', 'milk', true, false),
  ('paper-boat-juice', 'Paper Boat Juice', 'others', 20, '/products/paper-boat.png', 'juice', true, false)
ON CONFLICT (id) DO UPDATE SET
  name = EXCLUDED.name,
  category = EXCLUDED.category,
  uniform_price_inr = EXCLUDED.uniform_price_inr,
  icon_key = EXCLUDED.icon_key,
  is_active = EXCLUDED.is_active,
  needs_admin_audit = EXCLUDED.needs_admin_audit;

INSERT INTO public.retailers (room_number, seller_name, upi_id, phone_number, phone_verified_at, is_open, offers_delivery, unpaid_dues_inr, credit_balance_inr, billing_cycle_started_at, is_blocked, closed_until, last_seen, last_assigned_at, completed_orders_count)
VALUES
  ('101A', 'Aarav', 'aarav101@upi', '+919800000101', now(), true, true, 0, 0, now(), false, NULL, now(), NULL, 0),
  ('204B', 'Kabir', 'kabir204@upi', '+919800000204', now(), true, false, 5, 0, now(), false, NULL, now(), NULL, 0),
  ('308C', 'Meera', 'meera308@upi', '+919800000308', now(), true, true, 0, 2, now(), false, NULL, now(), NULL, 0),
  ('412D', 'Rohan', 'rohan412@upi', '+919800000412', now(), false, true, 20, 0, now() - interval '8 days', false, NULL, now(), NULL, 0)
ON CONFLICT (room_number) DO UPDATE SET
  seller_name = EXCLUDED.seller_name,
  upi_id = EXCLUDED.upi_id,
  phone_number = EXCLUDED.phone_number,
  phone_verified_at = EXCLUDED.phone_verified_at,
  is_open = EXCLUDED.is_open,
  offers_delivery = EXCLUDED.offers_delivery,
  unpaid_dues_inr = EXCLUDED.unpaid_dues_inr,
  credit_balance_inr = EXCLUDED.credit_balance_inr,
  billing_cycle_started_at = EXCLUDED.billing_cycle_started_at,
  is_blocked = EXCLUDED.is_blocked,
  last_seen = now();

-- Store bcrypt-hashed PINs in isolated retailer_credentials table
INSERT INTO public.retailer_credentials (room_number, pin_hash)
VALUES
  ('101A', extensions.crypt('1111', extensions.gen_salt('bf', 10))),
  ('204B', extensions.crypt('2222', extensions.gen_salt('bf', 10))),
  ('308C', extensions.crypt('3333', extensions.gen_salt('bf', 10))),
  ('412D', extensions.crypt('4444', extensions.gen_salt('bf', 10)))
ON CONFLICT (room_number) DO UPDATE SET
  pin_hash = EXCLUDED.pin_hash;

-- Initialize stock = 0 for every (retailer, product) pair
INSERT INTO public.retailer_stock (retailer_room, product_id, quantity)
SELECT r.room_number, p.id, 0
FROM public.retailers r
CROSS JOIN public.products p
ON CONFLICT (retailer_room, product_id) DO NOTHING;

-- Apply demo stock counts
INSERT INTO public.retailer_stock (retailer_room, product_id, quantity)
VALUES
  ('101A', 'maggi-2-min-masala', 8),
  ('101A', 'lays-classic-salted', 6),
  ('101A', 'sting-energy-250ml', 5),
  ('101A', 'coca-cola-250ml', 4),
  ('101A', 'lotte-chocopie', 5),
  ('101A', 'tedhe-medhe', 6),
  ('101A', 'kurkure-masala-munch', 4),
  ('101A', 'cadbury-dairy-milk-10', 5),
  ('101A', 'oreo-biscuit-pack', 5),
  ('101A', 'amul-kool-milk', 3),
  ('101A', 'paper-boat-juice', 4),
  ('204B', 'maggi-2-min-masala', 4),
  ('204B', 'lays-cream-and-onion', 6),
  ('204B', 'coca-cola-250ml', 5),
  ('204B', 'tedhe-medhe', 5),
  ('204B', 'red-bull-250ml', 3),
  ('204B', 'blue-ball-pen', 10),
  ('204B', 'single-line-notebook', 4),
  ('308C', 'lays-classic-salted', 5),
  ('308C', 'lays-cream-and-onion', 5),
  ('308C', 'sting-energy-250ml', 6),
  ('308C', 'lotte-chocopie', 4),
  ('308C', 'kurkure-masala-munch', 5),
  ('308C', 'oreo-biscuit-pack', 4),
  ('308C', 'red-bull-250ml', 2),
  ('308C', 'blue-ball-pen', 8),
  ('308C', 'single-line-notebook', 5),
  ('308C', 'paper-boat-juice', 6),
  ('412D', 'maggi-2-min-masala', 3),
  ('412D', 'cadbury-dairy-milk-10', 6),
  ('412D', 'amul-kool-milk', 4)
ON CONFLICT (retailer_room, product_id) DO UPDATE SET
  quantity = EXCLUDED.quantity;
