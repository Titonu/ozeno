-- Sign-in limits and security events (specs/assurance.spec.md §6 and §7).
--
-- The server says who is calling with two transaction-local settings, app.caller_address and
-- app.caller_agent. Every event written in that transaction takes them from the column defaults, so the
-- functions that already write events need no new arguments.

CREATE FUNCTION ozeno_auth.caller_address() RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT left(COALESCE(NULLIF(current_setting('app.caller_address', true), ''), 'unknown'), 64)
$$;

-- ---- Sessions ----------------------------------------------------------------------------------

ALTER TABLE ozeno_auth.sessions
  -- Names the session in events. It is neither the token nor its hash, and opens nothing.
  ADD COLUMN ref text NOT NULL DEFAULT gen_random_uuid()::text,
  ADD COLUMN wrong_passwords integer NOT NULL DEFAULT 0;

-- The newest reset the person has confirmed having seen.
ALTER TABLE ozeno_auth.users ADD COLUMN resets_seen bigint NOT NULL DEFAULT 0;

-- ---- Events ------------------------------------------------------------------------------------

ALTER TABLE ozeno_auth.auth_events
  ADD COLUMN address text DEFAULT left(NULLIF(current_setting('app.caller_address', true), ''), 64),
  ADD COLUMN user_agent text DEFAULT left(NULLIF(current_setting('app.caller_agent', true), ''), 200),
  ADD COLUMN session_ref text DEFAULT NULLIF(current_setting('app.session_ref', true), ''),
  ADD COLUMN agent_id text,
  -- On password_reset: the owner whose link was used.
  ADD COLUMN link_by text,
  -- On permission_refused: what was asked for, and the route pattern or tool name. Never any input.
  ADD COLUMN permission text CHECK (length(permission) <= 200),
  ADD COLUMN route text CHECK (length(route) <= 200);

-- Resets from before this migration: the link used is the newest one made for that email before it.
UPDATE ozeno_auth.auth_events e SET link_by = (
  SELECT c.actor_user_id FROM ozeno_auth.auth_events c
   WHERE c.action = 'reset_link_created' AND c.email = e.email AND c.seq < e.seq ORDER BY c.seq DESC LIMIT 1)
 WHERE e.action = 'password_reset';

CREATE INDEX auth_events_company ON ozeno_auth.auth_events (tenant_id, company_id, seq);
CREATE INDEX auth_events_person ON ozeno_auth.auth_events (actor_user_id, at);
CREATE INDEX auth_events_agent ON ozeno_auth.auth_events (agent_id, at) WHERE agent_id IS NOT NULL;

CREATE FUNCTION ozeno_auth.keep_events() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.at <= now() - interval '400 days' THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'A security event is kept for 400 days' USING ERRCODE = 'check_violation';
  END IF;
  RAISE EXCEPTION 'Security events cannot be changed' USING ERRCODE = 'check_violation';
END
$$;
CREATE TRIGGER keep_events BEFORE UPDATE OR DELETE ON ozeno_auth.auth_events
  FOR EACH ROW EXECUTE FUNCTION ozeno_auth.keep_events();
CREATE TRIGGER keep_all_events BEFORE TRUNCATE ON ozeno_auth.auth_events
  FOR EACH STATEMENT EXECUTE FUNCTION ozeno_auth.keep_events();

-- An event about one account. It carries the tenant when all of the account's companies are in one, and the
-- company when there is only one, so that no tenant learns what a member does in another. p_by_them is false
-- when it is not known who acted.
CREATE FUNCTION ozeno_auth.log_account_event(p_action text, p_user text, p_by_them boolean) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  INSERT INTO ozeno_auth.auth_events (action, email, actor_user_id, tenant_id, company_id)
  SELECT p_action, u.email, CASE WHEN p_by_them THEN u.id END,
         CASE WHEN m.tenants = 1 THEN m.tenant END, CASE WHEN m.companies = 1 THEN m.company END
    FROM ozeno_auth.users u
    CROSS JOIN LATERAL (
      SELECT count(DISTINCT n.tenant_id) AS tenants, count(*) AS companies, min(n.tenant_id) AS tenant, min(n.company_id) AS company
        FROM ozeno_auth.memberships n WHERE n.user_id = u.id) m
   WHERE u.id = p_user
$$;

-- ---- Counts, for callers nobody knows ----------------------------------------------------------

CREATE TABLE ozeno_auth.refusal_counts (
  hour timestamptz NOT NULL,
  kind text NOT NULL CHECK (kind IN ('unknown_email', 'address_limited', 'agent_token')),
  -- '*' stands for every address past the first 1,000 of that kind and hour.
  address text NOT NULL CHECK (length(address) <= 64),
  count bigint NOT NULL,
  PRIMARY KEY (hour, kind, address)
);

CREATE FUNCTION ozeno_auth.count_refusal(p_kind text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE this_hour timestamptz := date_trunc('hour', now(), 'UTC'); slot text := ozeno_auth.caller_address();
BEGIN
  DELETE FROM ozeno_auth.refusal_counts WHERE (hour, kind, address) IN (
    SELECT hour, kind, address FROM ozeno_auth.refusal_counts
     WHERE hour < now() - interval '30 days' LIMIT 5000 FOR UPDATE SKIP LOCKED);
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

-- The one count the application may raise by itself. The others are raised by the sign-in functions.
CREATE FUNCTION ozeno_auth.count_refused_token() RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT ozeno_auth.count_refusal('agent_token')
$$;

-- ---- Sign-in limits ----------------------------------------------------------------------------

-- Failures of one address. At most 1,000 new addresses an hour; further ones share the row '*'.
CREATE TABLE ozeno_auth.login_addresses (
  address text PRIMARY KEY CHECK (length(address) <= 64),
  first_at timestamptz NOT NULL DEFAULT now(),
  last_at timestamptz NOT NULL DEFAULT now(),
  -- The last 50 failures, oldest first. The address is refused while all 50 are within 15 minutes.
  recent timestamptz[] NOT NULL CHECK (cardinality(recent) BETWEEN 1 AND 50)
);
CREATE INDEX login_addresses_first ON ozeno_auth.login_addresses (first_at);
CREATE INDEX login_addresses_last ON ozeno_auth.login_addresses (last_at);

-- The lockout becomes a growing wait, kept under a keyed hash: no typed email is stored.
DROP TABLE ozeno_auth.login_failures;
CREATE TABLE ozeno_auth.login_failures (
  email_hash bytea NOT NULL CHECK (length(email_hash) = 32),
  -- Empty when the address limit is off: the wait then belongs to the email alone.
  address text NOT NULL CHECK (length(address) <= 64),
  failures integer NOT NULL,
  last_at timestamptz NOT NULL DEFAULT now(),
  wait_until timestamptz NOT NULL DEFAULT now(),
  -- The first attempt inside this wait has been recorded.
  told boolean NOT NULL DEFAULT false,
  PRIMARY KEY (email_hash, address)
);
CREATE INDEX login_failures_last ON ozeno_auth.login_failures (last_at);

CREATE FUNCTION ozeno_auth.wait_key(p_email text) RETURNS bytea
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT sha256(convert_to('wait:' || decoy_secret || ':' || lower(btrim(p_email)), 'UTF8')) FROM ozeno_auth.settings
$$;

-- The row an address uses: its own when it has one or there is room for it, and the shared one otherwise.
CREATE FUNCTION ozeno_auth.address_slot(p_address text) RETURNS text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM ozeno_auth.login_addresses WHERE address = p_address) THEN p_address
    WHEN (SELECT count(*) FROM ozeno_auth.login_addresses
           WHERE first_at > now() - interval '1 hour' AND address <> '*') >= 1000 THEN '*'
    ELSE p_address END
$$;

-- Adds one failure to an address and answers the row it went to.
CREATE FUNCTION ozeno_auth.address_failed(p_slot text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE slot text := p_slot;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM ozeno_auth.login_addresses WHERE address = slot) THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('ozeno_auth:login_addresses', 0));
    slot := ozeno_auth.address_slot(slot);
  END IF;
  INSERT INTO ozeno_auth.login_addresses AS a (address, recent) VALUES (slot, ARRAY[now()])
  ON CONFLICT (address) DO UPDATE SET
    last_at = now(), recent = (a.recent || now())[GREATEST(1, cardinality(a.recent) - 48):];
  RETURN slot;
END
$$;

-- Seconds this attempt has to wait, or NULL when it may go on. An attempt inside a wait counts toward the
-- address limit and does not lengthen the wait; one from a limited address is only counted.
CREATE FUNCTION ozeno_auth.sign_in_wait(p_email text, p_slot text) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE until timestamptz; waiting ozeno_auth.login_failures%ROWTYPE;
BEGIN
  IF p_slot <> '' THEN
    SELECT recent[1] + interval '15 minutes' INTO until FROM ozeno_auth.login_addresses
     WHERE address = p_slot AND cardinality(recent) = 50 AND recent[1] > now() - interval '15 minutes';
    IF until IS NOT NULL THEN
      PERFORM ozeno_auth.count_refusal('address_limited');
      RETURN GREATEST(1, ceil(extract(epoch FROM until - now())))::integer;
    END IF;
  END IF;
  SELECT * INTO waiting FROM ozeno_auth.login_failures
   WHERE email_hash = ozeno_auth.wait_key(p_email) AND address = p_slot AND wait_until > now();
  IF waiting.email_hash IS NULL THEN RETURN NULL; END IF;
  IF p_slot <> '' THEN PERFORM ozeno_auth.address_failed(p_slot); END IF;
  IF NOT waiting.told THEN
    UPDATE ozeno_auth.login_failures SET told = true
     WHERE email_hash = waiting.email_hash AND address = waiting.address;
    PERFORM ozeno_auth.log_account_event('login_waiting', u.id, false)
       FROM ozeno_auth.users u WHERE u.email = lower(btrim(p_email));
  END IF;
  RETURN GREATEST(1, ceil(extract(epoch FROM waiting.wait_until - now())))::integer;
END
$$;

-- Asked before any hash is computed: how long to wait, or else the salt and parameters.
CREATE FUNCTION ozeno_auth.login_open(
  p_email text, p_by_address boolean, OUT retry_after integer, OUT salt bytea, OUT params text
) LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('ozeno_auth:' || lower(btrim(p_email)), 0));
  retry_after := ozeno_auth.sign_in_wait(
    p_email, CASE WHEN p_by_address THEN ozeno_auth.address_slot(ozeno_auth.caller_address()) ELSE '' END);
  IF retry_after IS NULL THEN
    SELECT c.salt, c.params INTO salt, params FROM ozeno_auth.login_challenge(p_email) c;
  END IF;
END
$$;

-- Opens a session and answers the user, or how long to wait, or neither for bad credentials. Never raises
-- for bad credentials, so the failure survives the transaction. The limits are checked again, because
-- attempts sent at the same moment all passed login_open.
DROP FUNCTION ozeno_auth.login(text, bytea, bytea);
CREATE FUNCTION ozeno_auth.login(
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
    DELETE FROM ozeno_auth.login_failures WHERE (email_hash, address) IN (
      SELECT f.email_hash, f.address FROM ozeno_auth.login_failures f
       WHERE f.last_at < now() - interval '24 hours' LIMIT 5000 FOR UPDATE SKIP LOCKED);
    DELETE FROM ozeno_auth.login_addresses WHERE address IN (
      SELECT a.address FROM ozeno_auth.login_addresses a
       WHERE a.last_at < now() - interval '24 hours' LIMIT 5000 FOR UPDATE SKIP LOCKED);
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

-- ---- Sessions: what they do is recorded under their reference ----------------------------------

CREATE OR REPLACE FUNCTION ozeno_auth.session_user_id(p_token_hash bytea) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE found text; named text;
BEGIN
  UPDATE ozeno_auth.sessions SET last_seen_at = now()
   WHERE token_hash = p_token_hash
     AND last_seen_at > now() - interval '12 hours'
     AND created_at > now() - interval '7 days'
  RETURNING user_id, ref INTO found, named;
  PERFORM set_config('app.session_ref', COALESCE(named, ''), true);
  RETURN found;
END
$$;

CREATE OR REPLACE FUNCTION ozeno_auth.logout(p_token_hash bytea) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE who text := ozeno_auth.session_user_id(p_token_hash);
BEGIN
  DELETE FROM ozeno_auth.sessions WHERE token_hash = p_token_hash;
  PERFORM ozeno_auth.log_account_event('logout', who, true);
END
$$;

-- Answers 'changed', 'wrong' or 'signed_out'. Five wrong current passwords in a row end the session. A wait
-- on the email never refuses this: the caller is signed in already.
DROP FUNCTION ozeno_auth.change_password(bytea, bytea, bytea, text, bytea);
CREATE FUNCTION ozeno_auth.change_password(
  p_token_hash bytea, p_current_key bytea, p_salt bytea, p_params text, p_new_key bytea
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
  PERFORM ozeno_auth.log_account_event('password_changed', who, true);
  RETURN 'changed';
END
$$;

-- ---- Resets a member can see -------------------------------------------------------------------

-- As before, and the event now says whose link it was.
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
  DELETE FROM ozeno_auth.login_failures WHERE email_hash = ozeno_auth.wait_key(typed);
  INSERT INTO ozeno_auth.auth_events (action, email, actor_user_id, tenant_id, company_id, link_by)
  VALUES ('password_reset', typed, reset.user_id, reset.tenant_id, reset.company_id, reset.created_by);
  RETURN true;
END
$$;

-- The resets of the last 400 days that the signed-in person did not make themselves, newest first.
CREATE FUNCTION ozeno_auth.my_password_resets(p_token_hash bytea)
RETURNS TABLE (id bigint, at timestamptz, command_line boolean, made_by text, confirmed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE who text := ozeno_auth.session_user_id(p_token_hash);
BEGIN
  RETURN QUERY
    SELECT e.seq, e.at, e.action = 'password_reset_admin', maker.email, e.seq <= me.resets_seen
      FROM ozeno_auth.users me
      JOIN ozeno_auth.auth_events e ON e.actor_user_id = me.id
      LEFT JOIN ozeno_auth.users maker ON maker.id = e.link_by
     WHERE me.id = who AND e.at > now() - interval '400 days'
       AND (e.action = 'password_reset_admin' OR (e.action = 'password_reset' AND e.link_by IS DISTINCT FROM who))
     ORDER BY e.seq DESC;
END
$$;

-- Confirms having seen the resets up to one the person was shown. They stay on the list.
CREATE FUNCTION ozeno_auth.confirm_password_resets(p_token_hash bytea, p_up_to bigint) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE who text := ozeno_auth.session_user_id(p_token_hash); newest bigint;
BEGIN
  SELECT max(r.id) INTO newest FROM ozeno_auth.my_password_resets(p_token_hash) r WHERE r.id <= p_up_to;
  UPDATE ozeno_auth.users SET resets_seen = GREATEST(resets_seen, newest) WHERE id = who AND newest IS NOT NULL;
END
$$;

-- ---- Refused permissions, and the owner's list -------------------------------------------------

-- For a person p_token_hash names the session; for an agent p_agent names it and the hash is NULL. The same
-- one, permission and route add at most one event a minute to a company.
CREATE FUNCTION ozeno_auth.log_refused_permission(
  p_token_hash bytea, p_agent text, p_tenant text, p_company text, p_permission text, p_route text
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE who text; about text; asked text := left(p_permission, 200); place text := left(p_route, 200);
BEGIN
  IF p_agent IS NULL THEN
    who := ozeno_auth.session_user_id(p_token_hash);
    SELECT u.email INTO about FROM ozeno_auth.users u JOIN ozeno_auth.memberships m ON m.user_id = u.id
     WHERE u.id = who AND m.tenant_id = p_tenant AND m.company_id = p_company;
  ELSE
    SELECT u.email INTO about FROM ozeno_auth.agents a JOIN ozeno_auth.users u ON u.id = a.created_by
     WHERE a.id = p_agent AND a.tenant_id = p_tenant AND a.company_id = p_company;
  END IF;
  IF about IS NULL THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(
    concat_ws(chr(31), 'ozeno_auth:refused', COALESCE(p_agent, who), p_tenant, p_company, asked, place), 0));
  IF EXISTS (SELECT 1 FROM ozeno_auth.auth_events e
              WHERE e.at > clock_timestamp() - interval '1 minute' AND e.action = 'permission_refused'
                AND ((p_agent IS NULL AND e.actor_user_id = who) OR e.agent_id = p_agent)
                AND e.tenant_id = p_tenant AND e.company_id = p_company
                AND e.permission IS NOT DISTINCT FROM asked AND e.route IS NOT DISTINCT FROM place) THEN
    RETURN;
  END IF;
  INSERT INTO ozeno_auth.auth_events (action, email, actor_user_id, agent_id, tenant_id, company_id, permission, route)
  VALUES ('permission_refused', about, who, p_agent, p_tenant, p_company, asked, place);
END
$$;

-- One page of a company's events for its owner, newest first: the company's own, and those of its members
-- that carry only its tenant.
CREATE FUNCTION ozeno_auth.company_events(p_token_hash bytea, p_tenant text, p_company text, p_before bigint, p_limit integer)
RETURNS TABLE (id bigint, at timestamptz, action text, email text, actor_email text, agent_name text, address text,
               user_agent text, session_ref text, permission text, route text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE most integer := LEAST(GREATEST(p_limit, 1), 101);
BEGIN
  PERFORM ozeno_auth.require_owner(p_token_hash, p_tenant, p_company);
  RETURN QUERY
    -- Two ordered reads of one index, in place of an OR that would sort every event of the company.
    WITH shown AS (
      (SELECT own.* FROM ozeno_auth.auth_events own
        WHERE own.tenant_id = p_tenant AND own.company_id = p_company AND (p_before IS NULL OR own.seq < p_before)
        ORDER BY own.seq DESC LIMIT most)
      UNION ALL
      (SELECT theirs.* FROM ozeno_auth.auth_events theirs
        WHERE theirs.tenant_id = p_tenant AND theirs.company_id IS NULL AND (p_before IS NULL OR theirs.seq < p_before)
          AND EXISTS (SELECT 1 FROM ozeno_auth.users member JOIN ozeno_auth.memberships m ON m.user_id = member.id
                       WHERE member.email = theirs.email AND m.tenant_id = p_tenant AND m.company_id = p_company)
        ORDER BY theirs.seq DESC LIMIT most)
    )
    -- The command line resets a password for the member, who is not the one that did it.
    SELECT e.seq, e.at, e.action, e.email, CASE WHEN e.action <> 'password_reset_admin' THEN u.email END, a.name, e.address, e.user_agent, e.session_ref, e.permission, e.route
      FROM shown e
      LEFT JOIN ozeno_auth.users u ON u.id = e.actor_user_id
      -- An agent's own events name it in agent_id. Those of its creation and end name it in the action.
      LEFT JOIN ozeno_auth.agents a ON a.tenant_id = p_tenant AND a.company_id = p_company
       AND a.id = COALESCE(e.agent_id, CASE WHEN e.action LIKE 'agent\_%:%' THEN split_part(e.action, ':', 2) END)
     ORDER BY e.seq DESC LIMIT most;
END
$$;

REVOKE ALL ON TABLE ozeno_auth.refusal_counts, ozeno_auth.login_addresses, ozeno_auth.login_failures FROM PUBLIC;
REVOKE ALL ON FUNCTION
  ozeno_auth.caller_address(),
  ozeno_auth.keep_events(),
  ozeno_auth.log_account_event(text, text, boolean),
  ozeno_auth.count_refusal(text),
  ozeno_auth.count_refused_token(),
  ozeno_auth.wait_key(text),
  ozeno_auth.address_slot(text),
  ozeno_auth.address_failed(text),
  ozeno_auth.sign_in_wait(text, text),
  ozeno_auth.login_open(text, boolean),
  ozeno_auth.login(text, bytea, bytea, boolean),
  ozeno_auth.change_password(bytea, bytea, bytea, text, bytea),
  ozeno_auth.my_password_resets(bytea),
  ozeno_auth.confirm_password_resets(bytea, bigint),
  ozeno_auth.log_refused_permission(bytea, text, text, text, text, text),
  ozeno_auth.company_events(bytea, text, text, bigint, integer)
FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  ozeno_auth.count_refused_token(),
  ozeno_auth.login_open(text, boolean),
  ozeno_auth.login(text, bytea, bytea, boolean),
  ozeno_auth.change_password(bytea, bytea, bytea, text, bytea),
  ozeno_auth.my_password_resets(bytea),
  ozeno_auth.confirm_password_resets(bytea, bigint),
  ozeno_auth.log_refused_permission(bytea, text, text, text, text, text),
  ozeno_auth.company_events(bytea, text, text, bigint, integer)
TO ozeno_app;
