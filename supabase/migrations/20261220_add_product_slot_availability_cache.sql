BEGIN;

ALTER TABLE public.product_posts
  ADD COLUMN IF NOT EXISTS manual_over boolean;

COMMENT ON COLUMN public.product_posts.manual_over IS
  'TRUE means an admin-confirmed manual closure; FALSE means automatic availability management; NULL on a legacy OVER row requires admin review.';

CREATE TABLE IF NOT EXISTS public.product_slot_availability_cache (
  url_hash text PRIMARY KEY
    CHECK (url_hash ~ '^[0-9a-f]{64}$'),
  product_id uuid REFERENCES public.product_posts(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'unknown'
    CHECK (status IN ('live', 'over', 'unknown')),
  slots jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(slots) = 'array'),
  availability_complete boolean NOT NULL DEFAULT false,
  availability_exhausted boolean NOT NULL DEFAULT false,
  last_successful_check_at timestamptz,
  last_attempted_check_at timestamptz,
  next_eligible_check_at timestamptz,
  last_error text,
  lease_token uuid,
  lease_expires_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS product_slot_availability_cache_product_id_idx
  ON public.product_slot_availability_cache (product_id);

CREATE INDEX IF NOT EXISTS product_slot_availability_cache_next_check_idx
  ON public.product_slot_availability_cache (next_eligible_check_at)
  WHERE status = 'unknown' OR next_eligible_check_at IS NOT NULL;

ALTER TABLE public.product_slot_availability_cache ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.product_slot_availability_cache FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.product_slot_availability_cache TO service_role;

CREATE OR REPLACE FUNCTION public.claim_product_slot_check(
  p_url_hash text,
  p_product_id uuid,
  p_lease_seconds integer,
  p_max_concurrency integer
)
RETURNS TABLE (
  status text,
  slots jsonb,
  availability_complete boolean,
  availability_exhausted boolean,
  last_successful_check_at timestamptz,
  last_attempted_check_at timestamptz,
  next_eligible_check_at timestamptz,
  last_error text,
  lease_expires_at timestamptz,
  should_fetch boolean,
  lease_token uuid
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  claimed_token uuid;
  active_leases integer;
BEGIN
  IF p_url_hash IS NULL OR p_url_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Invalid order-form cache key';
  END IF;

  INSERT INTO public.product_slot_availability_cache (url_hash, product_id)
  VALUES (p_url_hash, p_product_id)
  ON CONFLICT (url_hash) DO NOTHING;

  PERFORM pg_advisory_xact_lock(hashtext('product-slot-cache-global-limit'));
  SELECT count(*)::integer
    INTO active_leases
    FROM public.product_slot_availability_cache AS cache
   WHERE cache.lease_expires_at > clock_timestamp();

  IF active_leases < GREATEST(1, LEAST(COALESCE(p_max_concurrency, 3), 10)) THEN
    UPDATE public.product_slot_availability_cache AS cache
    SET product_id = COALESCE(p_product_id, cache.product_id),
        lease_token = gen_random_uuid(),
        lease_expires_at = clock_timestamp()
          + make_interval(secs => GREATEST(1, LEAST(COALESCE(p_lease_seconds, 30), 120))),
        last_attempted_check_at = clock_timestamp(),
        updated_at = clock_timestamp()
    WHERE cache.url_hash = p_url_hash
      AND (
        cache.next_eligible_check_at IS NULL
        OR cache.next_eligible_check_at <= clock_timestamp()
      )
      AND (
        cache.lease_expires_at IS NULL
        OR cache.lease_expires_at <= clock_timestamp()
      )
    RETURNING cache.lease_token INTO claimed_token;
  END IF;

  RETURN QUERY
  SELECT cache.status,
         cache.slots,
         cache.availability_complete,
         cache.availability_exhausted,
         cache.last_successful_check_at,
         cache.last_attempted_check_at,
         cache.next_eligible_check_at,
         cache.last_error,
         cache.lease_expires_at,
         claimed_token IS NOT NULL,
         claimed_token
  FROM public.product_slot_availability_cache AS cache
  WHERE cache.url_hash = p_url_hash;
END;
$$;

CREATE OR REPLACE FUNCTION public.complete_product_slot_check(
  p_url_hash text,
  p_lease_token uuid,
  p_success boolean,
  p_status text,
  p_slots jsonb,
  p_complete boolean,
  p_exhausted boolean,
  p_error text,
  p_success_ttl_seconds integer,
  p_failure_cooldown_seconds integer
)
RETURNS TABLE (
  status text,
  slots jsonb,
  availability_complete boolean,
  availability_exhausted boolean,
  last_successful_check_at timestamptz,
  last_attempted_check_at timestamptz,
  next_eligible_check_at timestamptz,
  last_error text,
  lease_expires_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_success THEN
    IF p_status IS NULL
      OR p_status NOT IN ('live', 'over')
      OR jsonb_typeof(p_slots) IS DISTINCT FROM 'array'
      OR p_complete IS NULL
      OR p_exhausted IS NULL
    THEN
      RAISE EXCEPTION 'Invalid successful availability result';
    END IF;

    IF EXISTS (
      SELECT 1
      FROM jsonb_array_elements(p_slots) AS entries(slot)
      WHERE jsonb_typeof(entries.slot) IS DISTINCT FROM 'object'
        OR jsonb_typeof(entries.slot->'dealType') IS DISTINCT FROM 'string'
        OR entries.slot->>'dealType' NOT IN ('Review', 'Rating', 'Order Only')
        OR jsonb_typeof(entries.slot->'availableSlots') IS DISTINCT FROM 'number'
        OR (entries.slot->>'availableSlots') !~ '^[0-9]+$'
        OR (entries.slot->>'availableSlots')::numeric > 9007199254740991
    ) THEN
      RAISE EXCEPTION 'Invalid slot category data';
    END IF;

    IF EXISTS (
      SELECT 1
      FROM jsonb_array_elements(p_slots) AS entries(slot)
      GROUP BY entries.slot->>'dealType'
      HAVING count(*) > 1
    ) THEN
      RAISE EXCEPTION 'Duplicate slot categories';
    END IF;

    IF p_exhausted AND (
      NOT p_complete
      OR jsonb_array_length(p_slots) <> 0
    ) THEN
      RAISE EXCEPTION 'Exhaustion metadata requires a complete empty response';
    END IF;

    IF p_status = 'live' AND NOT EXISTS (
      SELECT 1
      FROM jsonb_array_elements(p_slots) AS entries(slot)
      WHERE (entries.slot->>'availableSlots')::numeric > 0
    ) THEN
      RAISE EXCEPTION 'LIVE availability requires a positive category';
    END IF;

    IF p_status = 'over' AND (
      NOT p_complete
      OR EXISTS (
        SELECT 1
        FROM jsonb_array_elements(p_slots) AS entries(slot)
        WHERE (entries.slot->>'availableSlots')::numeric > 0
      )
      OR (jsonb_array_length(p_slots) = 0 AND NOT p_exhausted)
    ) THEN
      RAISE EXCEPTION 'OVER availability requires confirmed exhaustion';
    END IF;
  END IF;

  RETURN QUERY
  UPDATE public.product_slot_availability_cache AS cache
  SET status = CASE WHEN p_success THEN p_status ELSE cache.status END,
      slots = CASE WHEN p_success THEN p_slots ELSE cache.slots END,
  availability_complete = CASE
    WHEN p_success THEN p_complete
    ELSE cache.availability_complete
  END,
  availability_exhausted = CASE
    WHEN p_success THEN p_exhausted
    ELSE cache.availability_exhausted
  END,
      last_successful_check_at = CASE
        WHEN p_success THEN clock_timestamp()
        ELSE cache.last_successful_check_at
      END,
      next_eligible_check_at = clock_timestamp()
        + make_interval(secs => GREATEST(
          30,
          LEAST(
            CASE
              WHEN p_success THEN p_success_ttl_seconds
              ELSE p_failure_cooldown_seconds
            END,
            86400
          )
        )),
      last_error = CASE WHEN p_success THEN NULL ELSE p_error END,
      lease_token = NULL,
      lease_expires_at = NULL,
      updated_at = clock_timestamp()
  WHERE cache.url_hash = p_url_hash
    AND cache.lease_token = p_lease_token
  RETURNING cache.status,
            cache.slots,
            cache.availability_complete,
            cache.availability_exhausted,
            cache.last_successful_check_at,
            cache.last_attempted_check_at,
            cache.next_eligible_check_at,
            cache.last_error,
            cache.lease_expires_at;

  IF NOT FOUND THEN
    RETURN QUERY
    SELECT cache.status,
           cache.slots,
           cache.availability_complete,
           cache.availability_exhausted,
           cache.last_successful_check_at,
           cache.last_attempted_check_at,
           cache.next_eligible_check_at,
           cache.last_error,
           cache.lease_expires_at
    FROM public.product_slot_availability_cache AS cache
    WHERE cache.url_hash = p_url_hash;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_product_slot_check(text, uuid, integer, integer)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.complete_product_slot_check(
  text, uuid, boolean, text, jsonb, boolean, boolean, text, integer, integer
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_product_slot_check(text, uuid, integer, integer)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.complete_product_slot_check(
  text, uuid, boolean, text, jsonb, boolean, boolean, text, integer, integer
) TO service_role;

COMMIT;
