-- 096: restoring a voided production run must not consume reserved raw materials.
-- RUN AS ONE BATCH: psql -1 -v ON_ERROR_STOP=1 -f <this file>. NEVER plain `psql -f`.
--
-- admin_restore_voided_production_run re-consumes the run's materials through
-- _hub_adjust_raw_material. That helper refused only a negative on-hand. A restore
-- could therefore drop the oldest hub row below reserved_quantity, leave
-- available_quantity negative, and put the finished goods back. Dispatch of the
-- pending supply order then fails because on-hand is below the reserved quantity.
--
-- Void still adds materials back. A reduction now stops when the oldest row
-- cannot cover it from unreserved stock. The restore transaction rolls back.

CREATE OR REPLACE FUNCTION public._hub_adjust_raw_material(p_raw_material_id uuid, p_delta numeric)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  hm_id uuid;
  hm_qoh numeric;
  hm_res numeric;
  new_qoh numeric;
BEGIN
  IF p_raw_material_id IS NULL OR COALESCE(p_delta, 0) = 0 THEN
    RETURN;
  END IF;

  SELECT hi.id, hi.quantity_on_hand, COALESCE(hi.reserved_quantity, 0)
  INTO hm_id, hm_qoh, hm_res
  FROM public.hub_inventory hi
  WHERE hi.raw_material_id = p_raw_material_id
  ORDER BY hi.created_at ASC NULLS LAST
  LIMIT 1
  FOR UPDATE;

  IF hm_id IS NULL THEN
    RAISE EXCEPTION 'Raw material hub row missing';
  END IF;

  new_qoh := COALESCE(hm_qoh, 0) + p_delta;
  IF new_qoh < 0 THEN
    RAISE EXCEPTION 'Insufficient raw material on hand (have %, need %)',
      COALESCE(hm_qoh, 0),
      abs(p_delta);
  END IF;
  IF new_qoh < hm_res THEN
    RAISE EXCEPTION 'Insufficient unreserved raw material (have %, reserved %, need %)',
      COALESCE(hm_qoh, 0),
      hm_res,
      abs(p_delta);
  END IF;

  UPDATE public.hub_inventory
  SET
    quantity_on_hand = new_qoh,
    available_quantity = new_qoh - hm_res,
    last_updated = now(),
    updated_at = now()
  WHERE id = hm_id;
END;
$$;

REVOKE ALL ON FUNCTION public._hub_adjust_raw_material(uuid, numeric) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._hub_adjust_raw_material(uuid, numeric) TO service_role;
