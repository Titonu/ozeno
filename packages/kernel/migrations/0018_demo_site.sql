-- The public demo site (specs/demo-site.spec.md §5). One row for each demo company built for a visitor.
-- The table is empty in every installation but the demo site. ozeno_app gets no table access: it can
-- only claim a spare. Knowing a company's id opens nothing, because no password is stored anywhere.

CREATE TABLE ozeno_auth.demo_sandboxes (
  company_id text PRIMARY KEY CHECK (company_id ~ '^kr-[a-z0-9]{16}$'),
  -- Written before anything is built, so a build that fails still counts toward the hour.
  started_at timestamptz NOT NULL DEFAULT now(),
  -- Set after the last chapter. A row that never gets here is never given out.
  ready_at timestamptz,
  claimed_at timestamptz
);
CREATE INDEX demo_sandboxes_started ON ozeno_auth.demo_sandboxes (started_at);

-- Owner login. Answers the UTC day the row was begun on, which the build uses as its today.
-- Refuses when p_per_hour rows were begun in the last hour. One caller at a time, so the count is exact.
CREATE FUNCTION ozeno_auth.demo_begin(p_company text, p_per_hour integer) RETURNS date
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE begun timestamptz;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('ozeno_auth:demo_begin', 0));
  IF (SELECT count(*) FROM ozeno_auth.demo_sandboxes WHERE started_at > now() - interval '1 hour') >= p_per_hour THEN
    RAISE EXCEPTION 'No more demo companies may be built this hour' USING ERRCODE = 'configuration_limit_exceeded';
  END IF;
  INSERT INTO ozeno_auth.demo_sandboxes (company_id) VALUES (p_company) RETURNING started_at INTO begun;
  RETURN (begun AT TIME ZONE 'UTC')::date;
END
$$;

-- Owner login. True when the row was begun and not yet ready.
CREATE FUNCTION ozeno_auth.demo_ready(p_company text) RETURNS boolean
LANGUAGE sql SET search_path = pg_catalog, pg_temp AS $$
  WITH marked AS (
    UPDATE ozeno_auth.demo_sandboxes SET ready_at = now() WHERE company_id = p_company AND ready_at IS NULL RETURNING 1
  )
  SELECT EXISTS (SELECT 1 FROM marked)
$$;

-- Owner login. How many could be claimed at this moment.
CREATE FUNCTION ozeno_auth.demo_spares() RETURNS integer
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT count(*)::integer FROM ozeno_auth.demo_sandboxes
   WHERE ready_at IS NOT NULL AND claimed_at IS NULL
     AND (started_at AT TIME ZONE 'UTC')::date = (now() AT TIME ZONE 'UTC')::date
$$;

-- Application login. Gives the oldest spare that is ready and was begun on today's UTC day, and marks
-- it claimed, or gives nothing. Two callers at once never get the same one.
CREATE FUNCTION ozeno_auth.demo_claim() RETURNS text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  UPDATE ozeno_auth.demo_sandboxes SET claimed_at = now()
   WHERE company_id = (
     SELECT company_id FROM ozeno_auth.demo_sandboxes
      WHERE ready_at IS NOT NULL AND claimed_at IS NULL
        AND (started_at AT TIME ZONE 'UTC')::date = (now() AT TIME ZONE 'UTC')::date
      ORDER BY started_at, company_id
      LIMIT 1
      FOR UPDATE SKIP LOCKED
   )
  RETURNING company_id
$$;

REVOKE ALL ON TABLE ozeno_auth.demo_sandboxes FROM PUBLIC;
REVOKE ALL ON FUNCTION
  ozeno_auth.demo_begin(text, integer),
  ozeno_auth.demo_ready(text),
  ozeno_auth.demo_spares(),
  ozeno_auth.demo_claim()
FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ozeno_auth.demo_claim() TO ozeno_app;
