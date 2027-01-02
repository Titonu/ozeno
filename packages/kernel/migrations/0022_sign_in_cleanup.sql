-- The clean-up inside the sign-in functions looks for old rows once (specs/assurance.spec.md §6 and §7).
--
-- In 0019 it was "DELETE ... WHERE key IN (SELECT ... LIMIT ... FOR UPDATE SKIP LOCKED)". On refusal_counts
-- without statistics, PostgreSQL ran that inner SELECT again for every stored row, so under a flood of
-- refused attempts each one cost more than the last. An ARRAY(SELECT ...) runs once whatever the plan. The
-- two clean-ups in login were not seen to do this; they change too, so that they do not depend on the plan.
-- The rows are locked and then found by their place (ctid). Nothing else differs from 0019.

CREATE OR REPLACE FUNCTION ozeno_auth.count_refusal(p_kind text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE this_hour timestamptz := date_trunc('hour', now(), 'UTC'); slot text := ozeno_auth.caller_address();
BEGIN
  DELETE FROM ozeno_auth.refusal_counts WHERE ctid = ANY (ARRAY(
    SELECT ctid FROM ozeno_auth.refusal_counts
     WHERE hour < now() - interval '30 days' LIMIT 5000 FOR UPDATE SKIP LOCKED));
  UPDATE ozeno_auth.refusal_counts SET count = count + 1 WHERE hour = this_hour AND kind = p_kind AND address = slot;
  IF FOUND THEN RETURN; END IF;
  -- One new address at a time, so that the limit on addresses is exact.
  PERFORM pg_advisory_xact_lock(hashtextextended('ozeno_auth:refusal_counts:' || p_kind, 0));
  IF (SELECT count(*) FROM ozeno_auth.refusal_counts
       WHERE hour = this_hour AND kind = p_kind AND address <> '*') >= 1000
     AND NOT EXISTS (SELECT 1 FROM ozeno_auth.refusal_counts
                      WHERE hour = this_hour AND kind = p_kind AND address = slot) THEN
    slot := '*';
  END IF;
  INSERT INTO ozeno_auth.refusal_counts AS r (hour, kind, address, count) VALUES (this_hour, p_kind, slot, 1)
  ON CONFLICT (hour, kind, address) DO UPDATE SET count = r.count + 1;
END
$$;

CREATE OR REPLACE FUNCTION ozeno_auth.login(
  p_email text, p_key bytea, p_token_hash bytea, p_by_address boolean, OUT user_id text, OUT retry_after integer
) LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  typed text := lower(btrim(p_email));
  slot text := '';
  account ozeno_auth.users%ROWTYPE;
  failed integer;
  opened text;
BEGIN
  IF typed IS NULL OR length(typed) > 254 OR p_key IS NULL THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('ozeno_auth:' || typed, 0));
  IF p_by_address THEN slot := ozeno_auth.address_slot(ozeno_auth.caller_address()); END IF;
  retry_after := ozeno_auth.sign_in_wait(typed, slot);
  IF retry_after IS NOT NULL THEN RETURN; END IF;

  SELECT * INTO account FROM ozeno_auth.users u WHERE u.email = typed;
  IF account.id IS NULL OR account.password_digest <> sha256(p_key) THEN
    IF p_by_address THEN slot := ozeno_auth.address_failed(slot); END IF;
    INSERT INTO ozeno_auth.login_failures AS f (email_hash, address, failures)
    VALUES (ozeno_auth.wait_key(typed), slot, 1)
    ON CONFLICT (email_hash, address) DO UPDATE SET
      failures = CASE WHEN f.last_at < now() - interval '24 hours' THEN 1 ELSE LEAST(f.failures + 1, 11) END,
      last_at = now(), told = false
    RETURNING f.failures INTO failed;
    -- 1, 2, 4 ... seconds, at most 15 minutes.
    UPDATE ozeno_auth.login_failures
       SET wait_until = now() + make_interval(secs => LEAST(900, power(2, failed - 1)))
     WHERE email_hash = ozeno_auth.wait_key(typed) AND address = slot;
    DELETE FROM ozeno_auth.login_failures WHERE ctid = ANY (ARRAY(
      SELECT f.ctid FROM ozeno_auth.login_failures f
       WHERE f.last_at < now() - interval '24 hours' LIMIT 5000 FOR UPDATE SKIP LOCKED));
    DELETE FROM ozeno_auth.login_addresses WHERE ctid = ANY (ARRAY(
      SELECT a.ctid FROM ozeno_auth.login_addresses a
       WHERE a.last_at < now() - interval '24 hours' LIMIT 5000 FOR UPDATE SKIP LOCKED));
    IF account.id IS NULL THEN
      PERFORM ozeno_auth.count_refusal('unknown_email');
    ELSE
      PERFORM ozeno_auth.log_account_event('login_failed', account.id, false);
    END IF;
    RETURN;
  END IF;

  DELETE FROM ozeno_auth.login_failures WHERE email_hash = ozeno_auth.wait_key(typed) AND address = slot;
  INSERT INTO ozeno_auth.sessions (token_hash, user_id) VALUES (p_token_hash, account.id) RETURNING ref INTO opened;
  PERFORM set_config('app.session_ref', opened, true);
  PERFORM ozeno_auth.log_account_event('login', account.id, true);
  user_id := account.id;
END
$$;
