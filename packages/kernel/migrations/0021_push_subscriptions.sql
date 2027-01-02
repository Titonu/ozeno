-- Notifications on a person's devices (specs/phone.spec.md §6). ozeno_app reaches these tables only through
-- the functions below, like sessions.

-- One row for each company a person turned on, on one browser. The endpoint is the browser's address at its
-- push service, and is the same for all of them.
CREATE TABLE ozeno_auth.push_subscriptions (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  user_id text NOT NULL,
  tenant_id text NOT NULL,
  company_id text NOT NULL,
  endpoint text NOT NULL CHECK (endpoint ~ '^https://[\x21-\x7E]+$' AND length(endpoint) <= 2048),
  -- The browser's public key, a point on P-256, and its shared secret (RFC 8291).
  p256dh bytea NOT NULL CHECK (length(p256dh) = 65 AND get_byte(p256dh, 0) = 4),
  auth_secret bytea NOT NULL CHECK (length(auth_secret) = 16),
  name text NOT NULL CHECK (name = btrim(name) AND length(name) BETWEEN 1 AND 80),
  added_at timestamptz NOT NULL DEFAULT now(),
  -- It ends 30 days after this.
  confirmed_at timestamptz NOT NULL DEFAULT now(),
  -- Sends that failed in a row.
  failures integer NOT NULL DEFAULT 0 CHECK (failures BETWEEN 0 AND 4),
  UNIQUE (endpoint, tenant_id, company_id),
  -- Leaving the company takes the rows along, also one that is being added at that moment.
  FOREIGN KEY (user_id, tenant_id, company_id) REFERENCES ozeno_auth.memberships ON DELETE CASCADE
);
CREATE INDEX push_subscriptions_person ON ozeno_auth.push_subscriptions (user_id, tenant_id, company_id);
CREATE INDEX push_subscriptions_company ON ozeno_auth.push_subscriptions (tenant_id, company_id);
CREATE INDEX push_subscriptions_confirmed ON ozeno_auth.push_subscriptions (confirmed_at);

-- The key this install signs its messages with (VAPID, RFC 8292).
CREATE TABLE ozeno_auth.push_keys (
  only_row boolean PRIMARY KEY DEFAULT true CHECK (only_row),
  public_key bytea NOT NULL CHECK (length(public_key) = 65 AND get_byte(public_key, 0) = 4),
  private_key bytea NOT NULL CHECK (length(private_key) = 32),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ---- Internal ----------------------------------------------------------------------------------

-- One event about a person's device. Its company's owner learns nothing of somebody who is not in that company:
-- no name, session, address or browser. Two people can share a tablet and no company.
CREATE FUNCTION ozeno_auth.log_push_event(p_action text, p_user text, p_actor text, p_tenant text, p_company text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  INSERT INTO ozeno_auth.auth_events (action, email, actor_user_id, tenant_id, company_id, session_ref, address, user_agent)
  SELECT p_action, u.email, CASE WHEN known.here THEN p_actor END, p_tenant, p_company,
         CASE WHEN known.here THEN NULLIF(current_setting('app.session_ref', true), '') END,
         CASE WHEN known.here THEN NULLIF(current_setting('app.caller_address', true), '') END,
         CASE WHEN known.here THEN NULLIF(current_setting('app.caller_agent', true), '') END
    FROM ozeno_auth.users u
    CROSS JOIN LATERAL (SELECT EXISTS (
      SELECT 1 FROM ozeno_auth.memberships m
       WHERE m.user_id = p_actor AND m.tenant_id = p_tenant AND m.company_id = p_company) AS here) known
   WHERE u.id = p_user
$$;

-- The signed-in person, or an error.
CREATE FUNCTION ozeno_auth.push_person(p_token_hash bytea) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE who text := ozeno_auth.session_user_id(p_token_hash);
BEGIN
  IF who IS NULL THEN RAISE EXCEPTION 'Sign in required' USING ERRCODE = 'insufficient_privilege'; END IF;
  RETURN who;
END
$$;

CREATE FUNCTION ozeno_auth.push_member(p_token_hash bytea, p_tenant text, p_company text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE who text := ozeno_auth.push_person(p_token_hash);
BEGIN
  IF NOT EXISTS (SELECT 1 FROM ozeno_auth.memberships
                  WHERE user_id = who AND tenant_id = p_tenant AND company_id = p_company) THEN
    RAISE EXCEPTION 'Not a member of this company' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN who;
END
$$;

-- The browser is now this person's: rows of its endpoint under anybody else end.
CREATE FUNCTION ozeno_auth.push_take_over(p_who text, p_endpoint text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE gone record;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('ozeno_auth:push:' || p_endpoint, 0));
  FOR gone IN DELETE FROM ozeno_auth.push_subscriptions s WHERE s.endpoint = p_endpoint AND s.user_id <> p_who
              RETURNING s.user_id, s.tenant_id, s.company_id LOOP
    PERFORM ozeno_auth.log_push_event('push_taken_over', gone.user_id, p_who, gone.tenant_id, gone.company_id);
  END LOOP;
END
$$;

-- ---- For a signed-in person --------------------------------------------------------------------

-- Turns a browser on for one company, or renews it. Answers 'on', or 'full' at 10 devices.
CREATE FUNCTION ozeno_auth.push_subscribe(
  p_token_hash bytea, p_tenant text, p_company text, p_endpoint text, p_p256dh bytea, p_auth bytea, p_name text
) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE who text := ozeno_auth.push_member(p_token_hash, p_tenant, p_company);
BEGIN
  PERFORM ozeno_auth.push_take_over(who, p_endpoint);
  -- One new device at a time, so that the limit is exact.
  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws(chr(31), 'ozeno_auth:push_devices', who, p_tenant, p_company), 0));
  DELETE FROM ozeno_auth.push_subscriptions
   WHERE user_id = who AND tenant_id = p_tenant AND company_id = p_company AND confirmed_at <= now() - interval '30 days';
  UPDATE ozeno_auth.push_subscriptions
     SET p256dh = p_p256dh, auth_secret = p_auth, name = p_name, confirmed_at = now(), failures = 0
   WHERE endpoint = p_endpoint AND user_id = who AND tenant_id = p_tenant AND company_id = p_company;
  IF FOUND THEN RETURN 'on'; END IF;
  IF (SELECT count(*) FROM ozeno_auth.push_subscriptions
       WHERE user_id = who AND tenant_id = p_tenant AND company_id = p_company) >= 10 THEN
    RETURN 'full';
  END IF;
  INSERT INTO ozeno_auth.push_subscriptions (user_id, tenant_id, company_id, endpoint, p256dh, auth_secret, name)
  VALUES (who, p_tenant, p_company, p_endpoint, p_p256dh, p_auth, p_name);
  PERFORM ozeno_auth.log_push_event('push_on', who, who, p_tenant, p_company);
  RETURN 'on';
END
$$;

-- The app opened in this browser. Its rows under another person end, those of the caller are confirmed, and
-- the caller's are answered, by company.
CREATE FUNCTION ozeno_auth.push_confirm(p_token_hash bytea, p_endpoint text)
RETURNS TABLE (id text, tenant_id text, company_id text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE who text := ozeno_auth.push_person(p_token_hash);
BEGIN
  PERFORM ozeno_auth.push_take_over(who, p_endpoint);
  -- What nobody confirmed for 30 days has ended, this browser's rows among them.
  DELETE FROM ozeno_auth.push_subscriptions s WHERE s.endpoint = p_endpoint AND s.confirmed_at <= now() - interval '30 days';
  DELETE FROM ozeno_auth.push_subscriptions s WHERE s.id IN (
    SELECT o.id FROM ozeno_auth.push_subscriptions o
     WHERE o.confirmed_at <= now() - interval '30 days' LIMIT 1000 FOR UPDATE SKIP LOCKED);
  RETURN QUERY UPDATE ozeno_auth.push_subscriptions s SET confirmed_at = now()
    WHERE s.endpoint = p_endpoint AND s.user_id = who RETURNING s.id, s.tenant_id, s.company_id;
END
$$;

-- The caller's own devices for one company. No endpoint and no key.
CREATE FUNCTION ozeno_auth.push_devices(p_token_hash bytea, p_tenant text, p_company text)
RETURNS TABLE (id text, name text, added_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE who text := ozeno_auth.push_member(p_token_hash, p_tenant, p_company);
BEGIN
  RETURN QUERY SELECT s.id, s.name, s.added_at FROM ozeno_auth.push_subscriptions s
    WHERE s.user_id = who AND s.tenant_id = p_tenant AND s.company_id = p_company
      AND s.confirmed_at > now() - interval '30 days' ORDER BY s.added_at, s.id;
END
$$;

CREATE FUNCTION ozeno_auth.push_unsubscribe(p_token_hash bytea, p_id text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE who text := ozeno_auth.push_person(p_token_hash); gone ozeno_auth.push_subscriptions%ROWTYPE;
BEGIN
  DELETE FROM ozeno_auth.push_subscriptions WHERE id = p_id AND user_id = who RETURNING * INTO gone;
  IF gone.id IS NULL THEN RETURN false; END IF;
  PERFORM ozeno_auth.log_push_event('push_off', who, who, gone.tenant_id, gone.company_id);
  RETURN true;
END
$$;

-- Signing out on this browser: every row of its endpoint ends.
CREATE FUNCTION ozeno_auth.push_sign_out(p_token_hash bytea, p_endpoint text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE who text := ozeno_auth.push_person(p_token_hash); gone record;
BEGIN
  PERFORM ozeno_auth.push_take_over(who, p_endpoint);
  FOR gone IN DELETE FROM ozeno_auth.push_subscriptions s WHERE s.endpoint = p_endpoint
              RETURNING s.tenant_id, s.company_id LOOP
    PERFORM ozeno_auth.log_push_event('push_off', who, who, gone.tenant_id, gone.company_id);
  END LOOP;
END
$$;

-- ---- For the sender ----------------------------------------------------------------------------

-- Where to send, for the holder of a live agent token: current members of that agent's company with one of
-- the roles. It says nothing about who they are.
CREATE FUNCTION ozeno_auth.push_targets(p_agent_hash bytea, p_roles text[])
RETURNS TABLE (id text, endpoint text, p256dh bytea, auth_secret bytea)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT s.id, s.endpoint, s.p256dh, s.auth_secret
    FROM ozeno_auth.agent_info(p_agent_hash) a
    JOIN ozeno_auth.memberships m ON m.tenant_id = a.tenant_id AND m.company_id = a.company_id AND m.role = ANY (p_roles)
    JOIN ozeno_auth.push_subscriptions s
      ON s.user_id = m.user_id AND s.tenant_id = m.tenant_id AND s.company_id = m.company_id
   WHERE s.confirmed_at > now() - interval '30 days'
$$;

-- What became of one send: 'sent', 'failed', or 'gone' when the push service no longer knows the device.
CREATE FUNCTION ozeno_auth.push_result(p_id text, p_outcome text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF p_outcome = 'sent' THEN
    UPDATE ozeno_auth.push_subscriptions SET failures = 0 WHERE id = p_id AND failures > 0;
  ELSIF p_outcome = 'gone' THEN
    DELETE FROM ozeno_auth.push_subscriptions WHERE id = p_id;
  ELSIF p_outcome = 'failed' THEN
    DELETE FROM ozeno_auth.push_subscriptions WHERE id = p_id AND failures >= 4;
    UPDATE ozeno_auth.push_subscriptions SET failures = failures + 1 WHERE id = p_id;
  ELSE
    RAISE EXCEPTION 'Unknown outcome' USING ERRCODE = 'check_violation';
  END IF;
END
$$;

-- The install's key pair. PostgreSQL cannot make one, so the server offers a new pair when there is none.
-- The first one offered stays, and everybody gets that one. Without an offer it only reads.
CREATE FUNCTION ozeno_auth.push_key(p_public bytea, p_private bytea) RETURNS TABLE (public_key bytea, private_key bytea)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
BEGIN
  IF p_public IS NOT NULL AND p_private IS NOT NULL THEN
    INSERT INTO ozeno_auth.push_keys (public_key, private_key) VALUES (p_public, p_private) ON CONFLICT (only_row) DO NOTHING;
  END IF;
  RETURN QUERY SELECT k.public_key, k.private_key FROM ozeno_auth.push_keys k;
END
$$;

-- ---- Passwords ---------------------------------------------------------------------------------

-- As before, and the person's devices end too, except the browser the password was changed on. The devices
-- come after the sessions: a session that is adding one at this moment is waited for, and then loses it.
DROP FUNCTION ozeno_auth.change_password(bytea, bytea, bytea, text, bytea);
CREATE FUNCTION ozeno_auth.change_password(
  p_token_hash bytea, p_current_key bytea, p_salt bytea, p_params text, p_new_key bytea, p_keep_endpoint text
) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  who text := ozeno_auth.session_user_id(p_token_hash);
  account ozeno_auth.users%ROWTYPE;
  wrong integer;
BEGIN
  SELECT * INTO account FROM ozeno_auth.users WHERE id = who FOR UPDATE;
  IF account.id IS NULL THEN RETURN 'signed_out'; END IF;
  IF account.password_digest IS DISTINCT FROM sha256(p_current_key) THEN
    UPDATE ozeno_auth.sessions SET wrong_passwords = wrong_passwords + 1
     WHERE token_hash = p_token_hash RETURNING wrong_passwords INTO wrong;
    IF wrong < 5 THEN RETURN 'wrong'; END IF;
    DELETE FROM ozeno_auth.sessions WHERE token_hash = p_token_hash;
    PERFORM ozeno_auth.log_account_event('session_ended:wrong_passwords', who, true);
    RETURN 'signed_out';
  END IF;
  UPDATE ozeno_auth.users SET password_salt = p_salt, password_params = p_params, password_digest = sha256(p_new_key)
   WHERE id = who;
  UPDATE ozeno_auth.sessions SET wrong_passwords = 0 WHERE token_hash = p_token_hash;
  DELETE FROM ozeno_auth.sessions WHERE user_id = who AND token_hash <> p_token_hash;
  DELETE FROM ozeno_auth.password_resets WHERE user_id = who;
  DELETE FROM ozeno_auth.push_subscriptions WHERE user_id = who AND endpoint IS DISTINCT FROM p_keep_endpoint;
  PERFORM ozeno_auth.log_account_event('password_changed', who, true);
  RETURN 'changed';
END
$$;

-- As before, and all of the person's devices end too.
CREATE OR REPLACE FUNCTION ozeno_auth.redeem_password_reset(p_reset_hash bytea, p_salt bytea, p_params text, p_key bytea)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE reset ozeno_auth.password_resets%ROWTYPE; typed text;
BEGIN
  SELECT * INTO reset FROM ozeno_auth.password_resets WHERE token_hash = p_reset_hash FOR UPDATE;
  IF reset.user_id IS NULL OR NOT ozeno_auth.reset_is_open(p_reset_hash) THEN RETURN false; END IF;
  UPDATE ozeno_auth.users SET password_salt = p_salt, password_params = p_params, password_digest = sha256(p_key)
   WHERE id = reset.user_id RETURNING email INTO typed;
  DELETE FROM ozeno_auth.password_resets WHERE user_id = reset.user_id;
  DELETE FROM ozeno_auth.sessions WHERE user_id = reset.user_id;
  DELETE FROM ozeno_auth.push_subscriptions WHERE user_id = reset.user_id;
  DELETE FROM ozeno_auth.login_failures WHERE email_hash = ozeno_auth.wait_key(typed);
  INSERT INTO ozeno_auth.auth_events (action, email, actor_user_id, tenant_id, company_id, link_by)
  VALUES ('password_reset', typed, reset.user_id, reset.tenant_id, reset.company_id, reset.created_by);
  RETURN true;
END
$$;

REVOKE ALL ON TABLE ozeno_auth.push_subscriptions, ozeno_auth.push_keys FROM PUBLIC;
REVOKE ALL ON FUNCTION
  ozeno_auth.log_push_event(text, text, text, text, text),
  ozeno_auth.push_person(bytea),
  ozeno_auth.push_member(bytea, text, text),
  ozeno_auth.push_take_over(text, text),
  ozeno_auth.push_subscribe(bytea, text, text, text, bytea, bytea, text),
  ozeno_auth.push_confirm(bytea, text),
  ozeno_auth.push_devices(bytea, text, text),
  ozeno_auth.push_unsubscribe(bytea, text),
  ozeno_auth.push_sign_out(bytea, text),
  ozeno_auth.push_targets(bytea, text[]),
  ozeno_auth.push_result(text, text),
  ozeno_auth.push_key(bytea, bytea),
  ozeno_auth.change_password(bytea, bytea, bytea, text, bytea, text)
FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  ozeno_auth.push_subscribe(bytea, text, text, text, bytea, bytea, text),
  ozeno_auth.push_confirm(bytea, text),
  ozeno_auth.push_devices(bytea, text, text),
  ozeno_auth.push_unsubscribe(bytea, text),
  ozeno_auth.push_sign_out(bytea, text),
  ozeno_auth.push_targets(bytea, text[]),
  ozeno_auth.push_result(text, text),
  ozeno_auth.push_key(bytea, bytea),
  ozeno_auth.change_password(bytea, bytea, bytea, text, bytea, text)
TO ozeno_app;
