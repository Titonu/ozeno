-- Accounts, memberships and sessions (specs/identity.spec.md). ozeno_app gets no table access
-- here: it can only call the functions below, and password digests never leave the database.

CREATE SCHEMA ozeno_auth;

CREATE TABLE ozeno_auth.settings (
  only_row boolean PRIMARY KEY DEFAULT true CHECK (only_row),
  decoy_secret text NOT NULL
);
INSERT INTO ozeno_auth.settings (decoy_secret) VALUES (gen_random_uuid()::text || gen_random_uuid()::text);

CREATE TABLE ozeno_auth.users (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  email text NOT NULL UNIQUE CHECK (email = lower(btrim(email)) AND length(email) BETWEEN 3 AND 254),
  password_salt bytea NOT NULL CHECK (length(password_salt) >= 16),
  password_params text NOT NULL,
  -- sha256 of the scrypt key, so a copied row cannot be replayed to ozeno_auth.login.
  password_digest bytea NOT NULL CHECK (length(password_digest) = 32),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ozeno_auth.memberships (
  user_id text NOT NULL REFERENCES ozeno_auth.users,
  tenant_id text NOT NULL,
  company_id text NOT NULL,
  role text NOT NULL CHECK (role IN ('owner', 'accountant', 'sales', 'warehouse', 'viewer')),
  PRIMARY KEY (user_id, tenant_id, company_id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES ozeno.companies
);

CREATE TABLE ozeno_auth.sessions (
  token_hash bytea PRIMARY KEY CHECK (length(token_hash) = 32),
  user_id text NOT NULL REFERENCES ozeno_auth.users,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ozeno_auth.login_failures (
  email text PRIMARY KEY,
  failures integer NOT NULL,
  locked_until timestamptz
);

-- One-time links. Only the SHA-256 of a token is stored. Nobody sets another person's password.
CREATE TABLE ozeno_auth.invitations (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  token_hash bytea NOT NULL UNIQUE CHECK (length(token_hash) = 32),
  tenant_id text NOT NULL,
  company_id text NOT NULL,
  email text NOT NULL CHECK (email = lower(btrim(email)) AND length(email) BETWEEN 3 AND 254),
  role text NOT NULL CHECK (role IN ('owner', 'accountant', 'sales', 'warehouse', 'viewer')),
  invited_by text NOT NULL REFERENCES ozeno_auth.users,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '72 hours',
  accepted_at timestamptz,
  revoked_at timestamptz,
  FOREIGN KEY (tenant_id, company_id) REFERENCES ozeno.companies
);

CREATE TABLE ozeno_auth.password_resets (
  token_hash bytea PRIMARY KEY CHECK (length(token_hash) = 32),
  user_id text NOT NULL REFERENCES ozeno_auth.users,
  tenant_id text NOT NULL,
  company_id text NOT NULL,
  created_by text NOT NULL REFERENCES ozeno_auth.users,
  expires_at timestamptz NOT NULL DEFAULT now() + interval '1 hour'
);

CREATE TABLE ozeno_auth.auth_events (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  action text NOT NULL,
  email text NOT NULL,
  actor_user_id text,
  tenant_id text,
  company_id text
);

-- Salt and parameters for an email; unknown emails get a stable decoy so they look the same.
CREATE FUNCTION ozeno_auth.login_challenge(p_email text, OUT salt bytea, OUT params text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  SELECT password_salt, password_params INTO salt, params FROM ozeno_auth.users WHERE email = lower(btrim(p_email));
  IF salt IS NULL THEN
    SELECT substring(sha256(convert_to(decoy_secret || lower(btrim(p_email)), 'UTF8')) FROM 1 FOR 16),
           'scrypt:32768:8:3' INTO salt, params FROM ozeno_auth.settings;
  END IF;
END
$$;

-- Returns the user id and opens a session, or NULL. Never raises for bad credentials,
-- so the failure counter survives the transaction.
CREATE FUNCTION ozeno_auth.login(p_email text, p_key bytea, p_token_hash bytea) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  address text := lower(btrim(p_email));
  account ozeno_auth.users%ROWTYPE;
  attempt ozeno_auth.login_failures%ROWTYPE;
BEGIN
  IF address IS NULL OR length(address) > 254 OR p_key IS NULL THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('ozeno_auth:' || address, 0));
  SELECT * INTO attempt FROM ozeno_auth.login_failures WHERE email = address;
  IF attempt.locked_until > now() THEN RETURN NULL; END IF;

  SELECT * INTO account FROM ozeno_auth.users WHERE email = address;
  IF account.id IS NULL OR account.password_digest <> sha256(p_key) THEN
    INSERT INTO ozeno_auth.login_failures AS f (email, failures) VALUES (address, 1)
    ON CONFLICT (email) DO UPDATE SET
      failures = CASE WHEN f.locked_until <= now() THEN 1 ELSE f.failures + 1 END,
      locked_until = NULL;
    UPDATE ozeno_auth.login_failures SET locked_until = now() + interval '15 minutes'
     WHERE email = address AND failures >= 5;
    INSERT INTO ozeno_auth.auth_events (action, email) VALUES ('login_failed', address);
    RETURN NULL;
  END IF;

  DELETE FROM ozeno_auth.login_failures WHERE email = address;
  INSERT INTO ozeno_auth.sessions (token_hash, user_id) VALUES (p_token_hash, account.id);
  INSERT INTO ozeno_auth.auth_events (action, email, actor_user_id) VALUES ('login', address, account.id);
  RETURN account.id;
END
$$;

CREATE FUNCTION ozeno_auth.session_user_id(p_token_hash bytea) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE found text;
BEGIN
  UPDATE ozeno_auth.sessions SET last_seen_at = now()
   WHERE token_hash = p_token_hash
     AND last_seen_at > now() - interval '12 hours'
     AND created_at > now() - interval '7 days'
  RETURNING user_id INTO found;
  RETURN found;
END
$$;

CREATE FUNCTION ozeno_auth.session_info(p_token_hash bytea)
RETURNS TABLE (user_id text, email text, tenant_id text, company_id text, role text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE who text := ozeno_auth.session_user_id(p_token_hash);
BEGIN
  -- A valid user with no membership still returns one row, with null company columns.
  RETURN QUERY
    SELECT u.id, u.email, m.tenant_id, m.company_id, m.role
      FROM ozeno_auth.users u LEFT JOIN ozeno_auth.memberships m ON m.user_id = u.id
     WHERE u.id = who
     ORDER BY m.tenant_id, m.company_id;
END
$$;

CREATE FUNCTION ozeno_auth.logout(p_token_hash bytea) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  DELETE FROM ozeno_auth.sessions WHERE token_hash = p_token_hash
$$;

CREATE FUNCTION ozeno_auth.change_password(
  p_token_hash bytea, p_current_key bytea, p_salt bytea, p_params text, p_new_key bytea
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE who text := ozeno_auth.session_user_id(p_token_hash); account ozeno_auth.users%ROWTYPE;
BEGIN
  SELECT * INTO account FROM ozeno_auth.users WHERE id = who FOR UPDATE;
  IF account.id IS NULL OR account.password_digest IS DISTINCT FROM sha256(p_current_key) THEN RETURN false; END IF;
  UPDATE ozeno_auth.users SET password_salt = p_salt, password_params = p_params, password_digest = sha256(p_new_key)
   WHERE id = who;
  DELETE FROM ozeno_auth.sessions WHERE user_id = who AND token_hash <> p_token_hash;
  DELETE FROM ozeno_auth.password_resets WHERE user_id = who;
  INSERT INTO ozeno_auth.auth_events (action, email, actor_user_id) VALUES ('password_changed', account.email, who);
  RETURN true;
END
$$;

-- Every member function authorises inside the database: the session user must own the company.
CREATE FUNCTION ozeno_auth.require_owner(p_token_hash bytea, p_tenant text, p_company text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE who text := ozeno_auth.session_user_id(p_token_hash);
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('ozeno_members:' || p_tenant || chr(31) || p_company, 0));
  IF NOT EXISTS (SELECT 1 FROM ozeno_auth.memberships
                  WHERE user_id = who AND tenant_id = p_tenant AND company_id = p_company AND role = 'owner') THEN
    RAISE EXCEPTION 'Only an owner can manage members' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN who;
END
$$;

CREATE FUNCTION ozeno_auth.list_members(p_token_hash bytea, p_tenant text, p_company text)
RETURNS TABLE (user_id text, email text, role text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM ozeno_auth.require_owner(p_token_hash, p_tenant, p_company);
  RETURN QUERY SELECT u.id, u.email, m.role FROM ozeno_auth.memberships m JOIN ozeno_auth.users u ON u.id = m.user_id
    WHERE m.tenant_id = p_tenant AND m.company_id = p_company ORDER BY u.email;
END
$$;

CREATE FUNCTION ozeno_auth.is_owner(p_user text, p_tenant text, p_company text) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM ozeno_auth.memberships
                  WHERE user_id = p_user AND tenant_id = p_tenant AND company_id = p_company AND role = 'owner')
$$;

-- A new invite replaces the earlier unused one for the same email. Answers the same whether or not
-- an account exists for that email.
CREATE FUNCTION ozeno_auth.create_invitation(
  p_token_hash bytea, p_tenant text, p_company text, p_email text, p_role text, p_invite_hash bytea
) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE actor text := ozeno_auth.require_owner(p_token_hash, p_tenant, p_company);
        address text := lower(btrim(p_email)); created text;
BEGIN
  IF EXISTS (SELECT 1 FROM ozeno_auth.memberships m JOIN ozeno_auth.users u ON u.id = m.user_id
              WHERE u.email = address AND m.tenant_id = p_tenant AND m.company_id = p_company) THEN
    RAISE EXCEPTION 'Already a member of this company' USING ERRCODE = 'unique_violation';
  END IF;
  UPDATE ozeno_auth.invitations SET revoked_at = now()
   WHERE tenant_id = p_tenant AND company_id = p_company AND email = address
     AND accepted_at IS NULL AND revoked_at IS NULL;
  INSERT INTO ozeno_auth.invitations (token_hash, tenant_id, company_id, email, role, invited_by)
  VALUES (p_invite_hash, p_tenant, p_company, address, p_role, actor) RETURNING id INTO created;
  INSERT INTO ozeno_auth.auth_events (action, email, actor_user_id, tenant_id, company_id)
  VALUES ('invited:' || p_role, address, actor, p_tenant, p_company);
  RETURN created;
END
$$;

CREATE FUNCTION ozeno_auth.list_invitations(p_token_hash bytea, p_tenant text, p_company text)
RETURNS TABLE (id text, email text, role text, expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM ozeno_auth.require_owner(p_token_hash, p_tenant, p_company);
  RETURN QUERY SELECT i.id, i.email, i.role, i.expires_at FROM ozeno_auth.invitations i
    WHERE i.tenant_id = p_tenant AND i.company_id = p_company AND i.accepted_at IS NULL
      AND i.revoked_at IS NULL AND i.expires_at > now()
      AND ozeno_auth.is_owner(i.invited_by, i.tenant_id, i.company_id) ORDER BY i.email;
END
$$;

CREATE FUNCTION ozeno_auth.revoke_invitation(p_token_hash bytea, p_tenant text, p_company text, p_id text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE actor text := ozeno_auth.require_owner(p_token_hash, p_tenant, p_company); address text;
BEGIN
  UPDATE ozeno_auth.invitations SET revoked_at = now()
   WHERE id = p_id AND tenant_id = p_tenant AND company_id = p_company
     AND accepted_at IS NULL AND revoked_at IS NULL
  RETURNING email INTO address;
  IF address IS NULL THEN RETURN false; END IF;
  INSERT INTO ozeno_auth.auth_events (action, email, actor_user_id, tenant_id, company_id)
  VALUES ('invite_revoked', address, actor, p_tenant, p_company);
  RETURN true;
END
$$;

-- The invitation behind a token, only while it is usable. Locks the row.
CREATE FUNCTION ozeno_auth.open_invitation(p_invite_hash bytea) RETURNS SETOF ozeno_auth.invitations
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT * FROM ozeno_auth.invitations i
   WHERE i.token_hash = p_invite_hash AND i.accepted_at IS NULL AND i.revoked_at IS NULL
     AND i.expires_at > now() AND ozeno_auth.is_owner(i.invited_by, i.tenant_id, i.company_id)
     FOR UPDATE
$$;

CREATE FUNCTION ozeno_auth.invitation_info(p_invite_hash bytea)
RETURNS TABLE (email text, role text, company_name text, has_account boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE inv ozeno_auth.invitations%ROWTYPE;
BEGIN
  SELECT * INTO inv FROM ozeno_auth.open_invitation(p_invite_hash);
  IF inv.id IS NULL THEN RETURN; END IF;
  PERFORM set_config('app.tenant_id', inv.tenant_id, true), set_config('app.company_id', inv.company_id, true);
  RETURN QUERY SELECT inv.email, inv.role, c.name,
      EXISTS (SELECT 1 FROM ozeno_auth.users u WHERE u.email = inv.email)
    FROM ozeno.companies c WHERE c.tenant_id = inv.tenant_id AND c.company_id = inv.company_id;
END
$$;

CREATE FUNCTION ozeno_auth.join_company(p_invitation text, p_user text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE inv ozeno_auth.invitations%ROWTYPE;
BEGIN
  UPDATE ozeno_auth.invitations SET accepted_at = now() WHERE id = p_invitation RETURNING * INTO inv;
  INSERT INTO ozeno_auth.memberships (user_id, tenant_id, company_id, role)
  VALUES (p_user, inv.tenant_id, inv.company_id, inv.role) ON CONFLICT DO NOTHING;
  INSERT INTO ozeno_auth.auth_events (action, email, actor_user_id, tenant_id, company_id)
  VALUES ('invite_accepted:' || inv.role, inv.email, p_user, inv.tenant_id, inv.company_id);
END
$$;

-- New account: the invitee chooses the password and is signed in. NULL when the link is unusable
-- or an account already exists, so this can never change an existing password.
CREATE FUNCTION ozeno_auth.accept_invitation_new(
  p_invite_hash bytea, p_salt bytea, p_params text, p_key bytea, p_session_hash bytea
) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE inv ozeno_auth.invitations%ROWTYPE; created text;
BEGIN
  SELECT * INTO inv FROM ozeno_auth.open_invitation(p_invite_hash);
  IF inv.id IS NULL OR EXISTS (SELECT 1 FROM ozeno_auth.users WHERE email = inv.email) THEN RETURN NULL; END IF;
  INSERT INTO ozeno_auth.users (email, password_salt, password_params, password_digest)
  VALUES (inv.email, p_salt, p_params, sha256(p_key)) RETURNING id INTO created;
  PERFORM ozeno_auth.join_company(inv.id, created);
  INSERT INTO ozeno_auth.sessions (token_hash, user_id) VALUES (p_session_hash, created);
  RETURN created;
END
$$;

-- Existing account: needs a session of exactly the invited email.
CREATE FUNCTION ozeno_auth.accept_invitation(p_session_hash bytea, p_invite_hash bytea) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE who text := ozeno_auth.session_user_id(p_session_hash); inv ozeno_auth.invitations%ROWTYPE;
BEGIN
  SELECT * INTO inv FROM ozeno_auth.open_invitation(p_invite_hash);
  IF inv.id IS NULL OR NOT EXISTS (SELECT 1 FROM ozeno_auth.users WHERE id = who AND email = inv.email) THEN
    RETURN false;
  END IF;
  PERFORM ozeno_auth.join_company(inv.id, who);
  RETURN true;
END
$$;

CREATE FUNCTION ozeno_auth.belongs_only_to(p_user text, p_tenant text, p_company text) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM ozeno_auth.memberships
                  WHERE user_id = p_user AND tenant_id = p_tenant AND company_id = p_company)
     AND NOT EXISTS (SELECT 1 FROM ozeno_auth.memberships
                  WHERE user_id = p_user AND (tenant_id, company_id) <> (p_tenant, p_company))
$$;

CREATE FUNCTION ozeno_auth.create_password_reset(
  p_token_hash bytea, p_tenant text, p_company text, p_user text, p_reset_hash bytea
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE actor text := ozeno_auth.require_owner(p_token_hash, p_tenant, p_company); address text;
BEGIN
  IF NOT ozeno_auth.belongs_only_to(p_user, p_tenant, p_company) THEN RETURN false; END IF;
  SELECT email INTO address FROM ozeno_auth.users WHERE id = p_user;
  DELETE FROM ozeno_auth.password_resets WHERE user_id = p_user;
  INSERT INTO ozeno_auth.password_resets (token_hash, user_id, tenant_id, company_id, created_by)
  VALUES (p_reset_hash, p_user, p_tenant, p_company, actor);
  INSERT INTO ozeno_auth.auth_events (action, email, actor_user_id, tenant_id, company_id)
  VALUES ('reset_link_created', address, actor, p_tenant, p_company);
  RETURN true;
END
$$;

CREATE FUNCTION ozeno_auth.reset_is_open(p_reset_hash bytea) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM ozeno_auth.password_resets r
                  WHERE r.token_hash = p_reset_hash AND r.expires_at > now()
                    AND ozeno_auth.is_owner(r.created_by, r.tenant_id, r.company_id)
                    AND ozeno_auth.belongs_only_to(r.user_id, r.tenant_id, r.company_id))
$$;

CREATE FUNCTION ozeno_auth.redeem_password_reset(p_reset_hash bytea, p_salt bytea, p_params text, p_key bytea)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE reset ozeno_auth.password_resets%ROWTYPE; address text;
BEGIN
  SELECT * INTO reset FROM ozeno_auth.password_resets WHERE token_hash = p_reset_hash FOR UPDATE;
  IF reset.user_id IS NULL OR NOT ozeno_auth.reset_is_open(p_reset_hash) THEN RETURN false; END IF;
  UPDATE ozeno_auth.users SET password_salt = p_salt, password_params = p_params, password_digest = sha256(p_key)
   WHERE id = reset.user_id RETURNING email INTO address;
  DELETE FROM ozeno_auth.password_resets WHERE user_id = reset.user_id;
  DELETE FROM ozeno_auth.sessions WHERE user_id = reset.user_id;
  DELETE FROM ozeno_auth.login_failures WHERE email = address;
  INSERT INTO ozeno_auth.auth_events (action, email, actor_user_id, tenant_id, company_id)
  VALUES ('password_reset', address, reset.user_id, reset.tenant_id, reset.company_id);
  RETURN true;
END
$$;

-- Lets the API (which cannot read ozeno.schema_migrations) refuse to start on an old schema.
CREATE FUNCTION ozeno_auth.applied_migrations() RETURNS SETOF text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT name FROM ozeno.schema_migrations
$$;

-- p_role NULL removes the member.
CREATE FUNCTION ozeno_auth.set_member_role(p_token_hash bytea, p_tenant text, p_company text, p_user text, p_role text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE actor text := ozeno_auth.require_owner(p_token_hash, p_tenant, p_company); address text;
BEGIN
  SELECT u.email INTO address FROM ozeno_auth.memberships m JOIN ozeno_auth.users u ON u.id = m.user_id
   WHERE m.user_id = p_user AND m.tenant_id = p_tenant AND m.company_id = p_company;
  IF address IS NULL THEN RETURN false; END IF;
  IF p_role IS NULL THEN
    DELETE FROM ozeno_auth.memberships WHERE user_id = p_user AND tenant_id = p_tenant AND company_id = p_company;
  ELSE
    UPDATE ozeno_auth.memberships SET role = p_role
     WHERE user_id = p_user AND tenant_id = p_tenant AND company_id = p_company;
  END IF;
  INSERT INTO ozeno_auth.auth_events (action, email, actor_user_id, tenant_id, company_id)
  VALUES ('member_role:' || COALESCE(p_role, 'removed'), address, actor, p_tenant, p_company);
  RETURN true;
END
$$;

-- Deferred to commit, where it would run as ozeno_app without table access: hence SECURITY DEFINER.
CREATE FUNCTION ozeno_auth.keep_an_owner() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.role = 'owner' AND NOT EXISTS (
    SELECT 1 FROM ozeno_auth.memberships
     WHERE tenant_id = OLD.tenant_id AND company_id = OLD.company_id AND role = 'owner'
  ) THEN
    RAISE EXCEPTION 'A company must keep at least one owner' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER keep_an_owner AFTER UPDATE OR DELETE ON ozeno_auth.memberships
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ozeno_auth.keep_an_owner();

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ozeno_auth FROM PUBLIC;
GRANT USAGE ON SCHEMA ozeno_auth TO ozeno_app;
GRANT EXECUTE ON FUNCTION
  ozeno_auth.login_challenge(text),
  ozeno_auth.login(text, bytea, bytea),
  ozeno_auth.session_info(bytea),
  ozeno_auth.logout(bytea),
  ozeno_auth.change_password(bytea, bytea, bytea, text, bytea),
  ozeno_auth.list_members(bytea, text, text),
  ozeno_auth.create_invitation(bytea, text, text, text, text, bytea),
  ozeno_auth.list_invitations(bytea, text, text),
  ozeno_auth.revoke_invitation(bytea, text, text, text),
  ozeno_auth.invitation_info(bytea),
  ozeno_auth.accept_invitation_new(bytea, bytea, text, bytea, bytea),
  ozeno_auth.accept_invitation(bytea, bytea),
  ozeno_auth.create_password_reset(bytea, text, text, text, bytea),
  ozeno_auth.reset_is_open(bytea),
  ozeno_auth.redeem_password_reset(bytea, bytea, text, bytea),
  ozeno_auth.applied_migrations(),
  ozeno_auth.set_member_role(bytea, text, text, text, text)
TO ozeno_app;
