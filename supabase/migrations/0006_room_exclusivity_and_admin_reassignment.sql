-- HostelDrop Room Exclusivity, Cascade Foreign Keys & Admin Room Reassignment RPCs

-- 1. Ensure retailer room updates cascade across referencing tables cleanly
ALTER TABLE public.retailer_credentials
  DROP CONSTRAINT IF EXISTS retailer_credentials_room_number_fkey,
  ADD CONSTRAINT retailer_credentials_room_number_fkey
    FOREIGN KEY (room_number) REFERENCES public.retailers(room_number)
    ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE public.retailer_stock
  DROP CONSTRAINT IF EXISTS retailer_stock_retailer_room_fkey,
  ADD CONSTRAINT retailer_stock_retailer_room_fkey
    FOREIGN KEY (retailer_room) REFERENCES public.retailers(room_number)
    ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE public.orders
  DROP CONSTRAINT IF EXISTS orders_retailer_room_fkey,
  ADD CONSTRAINT orders_retailer_room_fkey
    FOREIGN KEY (retailer_room) REFERENCES public.retailers(room_number)
    ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE public.seller_refusal_logs
  DROP CONSTRAINT IF EXISTS seller_refusal_logs_retailer_room_fkey,
  ADD CONSTRAINT seller_refusal_logs_retailer_room_fkey
    FOREIGN KEY (retailer_room) REFERENCES public.retailers(room_number)
    ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE public.reward_claims
  DROP CONSTRAINT IF EXISTS reward_claims_assigned_retailer_room_fkey,
  ADD CONSTRAINT reward_claims_assigned_retailer_room_fkey
    FOREIGN KEY (assigned_retailer_room) REFERENCES public.retailers(room_number)
    ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE public.products
  DROP CONSTRAINT IF EXISTS products_created_by_room_fkey,
  ADD CONSTRAINT products_created_by_room_fkey
    FOREIGN KEY (created_by_room) REFERENCES public.retailers(room_number)
    ON UPDATE CASCADE ON DELETE SET NULL;

-- 2. Admin RPC to release a consumer's claimed room_number (customer service)
CREATE OR REPLACE FUNCTION public.admin_release_consumer_room(p_device_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_consumer public.consumer_devices;
BEGIN
  UPDATE public.consumer_devices
  SET room_number = NULL
  WHERE device_id = btrim(COALESCE(p_device_id, ''))
  RETURNING * INTO v_consumer;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'INVALID_INPUT: Buyer ''%'' not found.', p_device_id
      USING ERRCODE = 'P0001';
  END IF;

  RETURN to_jsonb(v_consumer);
END;
$$;

REVOKE ALL ON FUNCTION public.admin_release_consumer_room(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_release_consumer_room(text) TO service_role;

-- 3. Admin RPC to reassign or transfer room_number for a retailer or consumer
CREATE OR REPLACE FUNCTION public.admin_reassign_room(
  p_target_type text,
  p_target_id text,
  p_new_room_number text,
  p_release_conflicting_consumer boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_target_type text;
  v_target_id text;
  v_new_room text;
  v_retailer public.retailers;
  v_consumer public.consumer_devices;
  v_conflict_retailer public.retailers;
  v_conflict_consumer public.consumer_devices;
  v_prev_room text;
  v_released_consumer_id text := NULL;
BEGIN
  v_target_type := btrim(COALESCE(p_target_type, ''));
  v_target_id := btrim(COALESCE(p_target_id, ''));
  v_new_room := upper(regexp_replace(btrim(COALESCE(p_new_room_number, '')), '\s+', ' ', 'g'));

  IF v_target_id = '' THEN
    RAISE EXCEPTION 'INVALID_INPUT: target_id is required.'
      USING ERRCODE = 'P0001';
  END IF;
  IF v_new_room = '' THEN
    RAISE EXCEPTION 'INVALID_INPUT: Room number is required.'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_target_type = 'retailer' THEN
    SELECT * INTO v_retailer
    FROM public.retailers
    WHERE lower(btrim(room_number)) = lower(v_target_id)
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'RETAILER_NOT_FOUND: Retailer room % not found.', v_target_id
        USING ERRCODE = 'P0001';
    END IF;

    IF EXISTS (
      SELECT 1 FROM public.orders
      WHERE retailer_room = v_retailer.room_number
        AND status IN ('pending_acceptance', 'active')
    ) THEN
      RAISE EXCEPTION 'ACTIVE_ORDER_EXISTS: Room % has an open order. Complete or cancel it before reassigning the room.', v_retailer.room_number
        USING ERRCODE = 'P0001';
    END IF;

    SELECT * INTO v_conflict_retailer
    FROM public.retailers
    WHERE lower(btrim(room_number)) = lower(v_new_room)
      AND room_number <> v_retailer.room_number;

    IF FOUND THEN
      RAISE EXCEPTION 'INVALID_INPUT: Room % is already registered to Retailer %. Reassign that retailer first.', v_new_room, v_conflict_retailer.seller_name
        USING ERRCODE = 'P0001';
    END IF;

    SELECT * INTO v_conflict_consumer
    FROM public.consumer_devices
    WHERE room_number IS NOT NULL
      AND lower(btrim(room_number)) = lower(v_new_room)
    FOR UPDATE;

    IF FOUND THEN
      IF COALESCE(p_release_conflicting_consumer, false) THEN
        UPDATE public.consumer_devices
        SET room_number = NULL
        WHERE device_id = v_conflict_consumer.device_id;
        v_released_consumer_id := v_conflict_consumer.device_id;
      ELSE
        RAISE EXCEPTION 'INVALID_INPUT: Room % is currently claimed by Consumer %. Release or transfer that consumer room first.', v_new_room, COALESCE(v_conflict_consumer.phone_number, v_conflict_consumer.device_id)
          USING ERRCODE = 'P0001';
      END IF;
    END IF;

    v_prev_room := v_retailer.room_number;

    IF v_prev_room <> v_new_room THEN
      UPDATE public.retailers
      SET room_number = v_new_room
      WHERE room_number = v_prev_room
      RETURNING * INTO v_retailer;

      UPDATE public.consumer_devices
      SET recent_seller_rooms = array_replace(recent_seller_rooms, v_prev_room, v_new_room)
      WHERE v_prev_room = ANY(recent_seller_rooms);
    END IF;

    RETURN jsonb_build_object(
      'target_type', 'retailer',
      'previous_room_number', v_prev_room,
      'new_room_number', v_new_room,
      'released_consumer_device_id', v_released_consumer_id,
      'retailer', public._to_public_retailer(v_retailer)
    );
  ELSIF v_target_type = 'consumer' THEN
    SELECT * INTO v_consumer
    FROM public.consumer_devices
    WHERE device_id = v_target_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'INVALID_INPUT: Consumer ''%'' not found.', v_target_id
        USING ERRCODE = 'P0001';
    END IF;

    SELECT * INTO v_conflict_retailer
    FROM public.retailers
    WHERE lower(btrim(room_number)) = lower(v_new_room);

    IF FOUND THEN
      RAISE EXCEPTION 'INVALID_INPUT: Room % is already registered to Retailer %. Reassign that retailer first.', v_new_room, v_conflict_retailer.seller_name
        USING ERRCODE = 'P0001';
    END IF;

    SELECT * INTO v_conflict_consumer
    FROM public.consumer_devices
    WHERE room_number IS NOT NULL
      AND lower(btrim(room_number)) = lower(v_new_room)
      AND device_id <> v_consumer.device_id
    FOR UPDATE;

    IF FOUND THEN
      IF COALESCE(p_release_conflicting_consumer, false) THEN
        UPDATE public.consumer_devices
        SET room_number = NULL
        WHERE device_id = v_conflict_consumer.device_id;
        v_released_consumer_id := v_conflict_consumer.device_id;
      ELSE
        RAISE EXCEPTION 'INVALID_INPUT: Room % is already claimed by Consumer %.', v_new_room, COALESCE(v_conflict_consumer.phone_number, v_conflict_consumer.device_id)
          USING ERRCODE = 'P0001';
      END IF;
    END IF;

    v_prev_room := v_consumer.room_number;

    UPDATE public.consumer_devices
    SET room_number = v_new_room
    WHERE device_id = v_consumer.device_id
    RETURNING * INTO v_consumer;

    RETURN jsonb_build_object(
      'target_type', 'consumer',
      'previous_room_number', v_prev_room,
      'new_room_number', v_new_room,
      'released_consumer_device_id', v_released_consumer_id,
      'consumer', to_jsonb(v_consumer)
    );
  ELSE
    RAISE EXCEPTION 'INVALID_INPUT: target_type must be retailer or consumer.'
      USING ERRCODE = 'P0001';
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_reassign_room(text, text, text, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_reassign_room(text, text, text, boolean) TO service_role;
