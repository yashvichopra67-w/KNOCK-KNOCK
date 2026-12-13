-- Restrict product categories strictly to snacks, others, and desserts

ALTER TABLE public.products
  DROP CONSTRAINT IF EXISTS products_category_check;

UPDATE public.products
SET category = CASE
  WHEN id IN ('lotte-chocopie', 'cadbury-dairy-milk-10', 'oreo-biscuit-pack') THEN 'desserts'
  WHEN lower(name) LIKE '%chocopie%'
    OR lower(name) LIKE '%dairy milk%'
    OR lower(name) LIKE '%oreo%'
    OR lower(name) LIKE '%cake%'
    OR lower(name) LIKE '%dessert%'
    OR lower(name) LIKE '%sweet%' THEN 'desserts'
  WHEN category = 'desserts' THEN 'desserts'
  WHEN category IN ('noodles', 'snacks') THEN 'snacks'
  ELSE 'others'
END
WHERE category NOT IN ('snacks', 'others', 'desserts')
   OR id IN ('lotte-chocopie', 'cadbury-dairy-milk-10', 'oreo-biscuit-pack');

ALTER TABLE public.products
  ADD CONSTRAINT products_category_check
  CHECK (category IN ('snacks', 'others', 'desserts'));

ALTER TABLE public.products
  ALTER COLUMN category SET DEFAULT 'snacks';
