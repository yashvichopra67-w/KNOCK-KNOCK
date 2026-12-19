-- Reveal customer's submitted phone number to the matched retailer
-- immediately upon pending order arrival as well as after acceptance.
-- Public storefront endpoints and other consumers/retailers still never see it.

CREATE OR REPLACE FUNCTION public.get_seller_dashboard(p_retailer_room text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_room text;
  v_retailer public.retailers;
  v_products jsonb := '[]'::jsonb;
  v_recent_orders jsonb := '[]'::jsonb;
  v_active_orders jsonb := '[]'::jsonb;
  v_active_order jsonb := NULL;
  v_claims jsonb := '[]'::jsonb;
BEGIN
  v_room := public._resolve_retailer_room(p_retailer_room);
  PERFORM public.expire_stale_orders();

  SELECT * INTO v_retailer
  FROM public.retailers
  WHERE room_number = v_room;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RETAILER_NOT_FOUND: Retailer room % not found.', v_room
      USING ERRCODE = 'P0001';
  END IF;

  SELECT COALESCE(jsonb_agg(
    to_jsonb(p) || jsonb_build_object(
      'quantity', COALESCE(rs.quantity, 0),
      'price_inr', rs.price_inr,
      'effective_price_inr', COALESCE(rs.price_inr, p.uniform_price_inr),
      'effective_image_url', COALESCE(NULLIF(rs.image_url, ''), p.image_url)
    )
    ORDER BY p.category ASC, p.name ASC
  ), '[]'::jsonb)
  INTO v_products
  FROM public.products p
  LEFT JOIN public.retailer_stock rs
    ON rs.retailer_room = v_room
   AND rs.product_id = p.id
  WHERE p.is_removed = false
    AND (p.created_by_room IS NULL OR p.created_by_room = v_room);

  WITH seller_ords AS (
    SELECT o.*
    FROM public.orders o
    WHERE o.retailer_room = v_room
    ORDER BY o.created_at DESC
    LIMIT 25
  ),
  hydrated_recent AS (
    SELECT jsonb_build_object(
      'order', to_jsonb(so),
      'items', COALESCE((
        SELECT jsonb_agg(to_jsonb(oi) ORDER BY oi.id)
        FROM public.order_items oi
        WHERE oi.order_id = so.id
      ), '[]'::jsonb),
      'keypad_locked', (so.is_flagged OR so.wrong_attempts >= 2)
    ) AS view_json,
    so.created_at
    FROM seller_ords so
  ),
  open_ords AS (
    SELECT o.*
    FROM public.orders o
    WHERE o.retailer_room = v_room
      AND o.status IN ('pending_acceptance', 'pending_confirmation', 'active')
    ORDER BY o.created_at ASC
  ),
  hydrated_open AS (
    SELECT jsonb_build_object(
      'order', to_jsonb(oo),
      'items', COALESCE((
        SELECT jsonb_agg(to_jsonb(oi) ORDER BY oi.id)
        FROM public.order_items oi
        WHERE oi.order_id = oo.id
      ), '[]'::jsonb),
      'keypad_locked', (oo.is_flagged OR oo.wrong_attempts >= 2)
    ) AS view_json,
    oo.created_at
    FROM open_ords oo
  )
  SELECT
    COALESCE((SELECT jsonb_agg(hr.view_json ORDER BY hr.created_at DESC) FROM hydrated_recent hr), '[]'::jsonb),
    COALESCE((SELECT jsonb_agg(ho.view_json ORDER BY ho.created_at ASC) FROM hydrated_open ho), '[]'::jsonb),
    (SELECT ho2.view_json FROM hydrated_open ho2 ORDER BY ho2.created_at ASC LIMIT 1)
  INTO v_recent_orders, v_active_orders, v_active_order;

  SELECT COALESCE(jsonb_agg(to_jsonb(rc) ORDER BY rc.created_at DESC), '[]'::jsonb)
  INTO v_claims
  FROM public.reward_claims rc
  WHERE rc.assigned_retailer_room = v_room;

  RETURN jsonb_build_object(
    'retailer', public._to_public_retailer(v_retailer),
    'products', v_products,
    'active_order', v_active_order,
    'active_orders', v_active_orders,
    'recent_orders', v_recent_orders,
    'reward_claims', v_claims
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_seller_dashboard(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_seller_dashboard(text) TO authenticated, service_role;
