-- Agents propose, people approve (specs/proposals.spec.md)

-- ---- Change recorder ---------------------------------------------------------------------------
-- While app.record_changes is 'on', every changed row is kept in transaction-local settings, one per
-- change. PostgreSQL drops those at commit and at ROLLBACK TO SAVEPOINT, so a recorded row can never
-- outlive its transaction, and no table exists for two companies' dry runs to conflict on.
-- Values are kept as text: JSON numbers would lose digits of a NUMERIC(20,6) in JavaScript.

CREATE FUNCTION ozeno.record_change() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  old_row jsonb;
  new_row jsonb;
  position integer;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    SELECT jsonb_object_agg(key, value) INTO old_row FROM jsonb_each_text(to_jsonb(OLD));
  END IF;
  IF TG_OP <> 'DELETE' THEN
    SELECT jsonb_object_agg(key, value) INTO new_row FROM jsonb_each_text(to_jsonb(NEW));
  END IF;
  IF old_row IS NOT DISTINCT FROM new_row THEN
    RETURN NULL;
  END IF;
  position := COALESCE(NULLIF(current_setting('app.change_count', true), ''), '0')::integer + 1;
  PERFORM set_config('app.change_' || position,
                     jsonb_build_object('table', TG_TABLE_NAME, 'before', old_row, 'after', new_row)::text, true),
          set_config('app.change_count', position::text, true);
  RETURN NULL;
END
$$;

-- Every table that exists now. A later migration adds this trigger to each business table it creates;
-- a test fails if one is missing.
DO $$
DECLARE name text;
BEGIN
  FOR name IN SELECT tablename FROM pg_tables WHERE schemaname = 'ozeno' AND tablename <> 'schema_migrations' LOOP
    EXECUTE format(
      'CREATE TRIGGER record_change AFTER INSERT OR UPDATE OR DELETE ON ozeno.%I FOR EACH ROW
         WHEN (current_setting(''app.record_changes'', true) = ''on'') EXECUTE FUNCTION ozeno.record_change()', name);
  END LOOP;
END
$$;

-- ---- Proposals ---------------------------------------------------------------------------------

CREATE TABLE ozeno.proposals (
  tenant_id text NOT NULL,
  company_id text NOT NULL,
  id text NOT NULL CHECK (btrim(id) <> ''),
  agent_id text NOT NULL,
  agent_name text NOT NULL,
  action text NOT NULL,
  -- The validated input as JSON text. Never SQL, and never rows to write.
  input text NOT NULL,
  reason text CHECK (length(reason) BETWEEN 1 AND 2000),
  idempotency_key text CHECK (length(idempotency_key) BETWEEN 1 AND 128),
  -- 'expired' is not stored: a pending proposal past expires_at reads as expired.
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'withdrawn')),
  decided_by text,
  decided_at timestamptz,
  decision_reason text CHECK (length(decision_reason) BETWEEN 1 AND 2000),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '7 days',
  PRIMARY KEY (tenant_id, company_id, id),
  UNIQUE (tenant_id, company_id, agent_id, idempotency_key),
  FOREIGN KEY (tenant_id, company_id) REFERENCES ozeno.companies,
  CHECK (CASE WHEN status = 'pending'
              THEN decided_by IS NULL AND decided_at IS NULL AND decision_reason IS NULL
              ELSE decided_by IS NOT NULL AND decided_at IS NOT NULL END)
);
CREATE INDEX proposals_pending ON ozeno.proposals (tenant_id, company_id, agent_id) WHERE status = 'pending';

CREATE TABLE ozeno.proposal_previews (
  tenant_id text NOT NULL,
  company_id text NOT NULL,
  proposal_id text NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  changes jsonb NOT NULL CHECK (jsonb_typeof(changes) = 'array'),
  hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, company_id, proposal_id, version),
  FOREIGN KEY (tenant_id, company_id, proposal_id) REFERENCES ozeno.proposals
);

CREATE FUNCTION ozeno.guard_proposal() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE decision text[] := ARRAY['status', 'decided_by', 'decided_at', 'decision_reason'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Proposals are never deleted' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status <> 'pending' OR OLD.expires_at <= now() THEN
    RAISE EXCEPTION 'Proposal % is no longer pending', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  IF to_jsonb(NEW) - decision <> to_jsonb(OLD) - decision THEN
    RAISE EXCEPTION 'Only the decision of a proposal can change' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER guard_proposal BEFORE UPDATE OR DELETE ON ozeno.proposals
  FOR EACH ROW EXECUTE FUNCTION ozeno.guard_proposal();

CREATE FUNCTION ozeno.guard_preview() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM ozeno.proposals p
                  WHERE p.tenant_id = NEW.tenant_id AND p.company_id = NEW.company_id AND p.id = NEW.proposal_id
                    AND p.status = 'pending' AND p.expires_at > now()) THEN
    RAISE EXCEPTION 'Only a pending proposal gets a preview' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.version <> 1 + (SELECT COALESCE(max(version), 0) FROM ozeno.proposal_previews v
                          WHERE v.tenant_id = NEW.tenant_id AND v.company_id = NEW.company_id
                            AND v.proposal_id = NEW.proposal_id) THEN
    RAISE EXCEPTION 'Preview version % is out of order', NEW.version USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER guard_preview BEFORE INSERT ON ozeno.proposal_previews
  FOR EACH ROW EXECUTE FUNCTION ozeno.guard_preview();
CREATE TRIGGER immutable BEFORE UPDATE OR DELETE ON ozeno.proposal_previews
  FOR EACH ROW EXECUTE FUNCTION ozeno.reject_change();

DO $$
DECLARE name text;
BEGIN
  FOREACH name IN ARRAY ARRAY['proposals', 'proposal_previews'] LOOP
    EXECUTE format('CREATE TRIGGER no_truncate BEFORE TRUNCATE ON ozeno.%I FOR EACH STATEMENT EXECUTE FUNCTION ozeno.reject_change()', name);
    EXECUTE format('ALTER TABLE ozeno.%I ENABLE ROW LEVEL SECURITY', name);
    EXECUTE format('ALTER TABLE ozeno.%I FORCE ROW LEVEL SECURITY', name);
    EXECUTE format('CREATE POLICY scope ON ozeno.%I USING (ozeno.in_scope(tenant_id, company_id)) WITH CHECK (ozeno.in_scope(tenant_id, company_id))', name);
  END LOOP;
END
$$;
-- The status, the decision and both dates are not insertable: they start at their defaults.
GRANT SELECT,
      INSERT (tenant_id, company_id, id, agent_id, agent_name, action, input, reason, idempotency_key),
      UPDATE (status, decided_by, decided_at, decision_reason)
  ON ozeno.proposals TO ozeno_app;
GRANT SELECT, INSERT (tenant_id, company_id, proposal_id, version, changes, hash)
  ON ozeno.proposal_previews TO ozeno_app;

-- ---- Agents ------------------------------------------------------------------------------------
-- Reached only through the functions below, like sessions.

CREATE TABLE ozeno_auth.agents (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id text NOT NULL,
  company_id text NOT NULL,
  name text NOT NULL CHECK (name = btrim(name) AND length(name) BETWEEN 1 AND 80),
  -- The agent acts for this person and never has more access than they have now.
  created_by text NOT NULL REFERENCES ozeno_auth.users,
  -- A fixed list. A permission added to the product later is refused until it is added here.
  permissions text[] NOT NULL CHECK (
    cardinality(permissions) > 0
    AND permissions <@ ARRAY['crm:read', 'crm:write', 'crm:invoice', 'accounting:read', 'accounting:write',
                             'purchase:read', 'purchase:write', 'purchase:receive', 'inventory:read', 'inventory:write']),
  token_hash bytea NOT NULL UNIQUE CHECK (length(token_hash) = 32),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '90 days',
  revoked_at timestamptz,
  FOREIGN KEY (tenant_id, company_id) REFERENCES ozeno.companies
);

CREATE FUNCTION ozeno_auth.create_agent(
  p_token_hash bytea, p_tenant text, p_company text, p_name text, p_permissions text[], p_agent_hash bytea
) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE actor text := ozeno_auth.require_owner(p_token_hash, p_tenant, p_company); created text;
BEGIN
  INSERT INTO ozeno_auth.agents (tenant_id, company_id, name, created_by, permissions, token_hash)
  VALUES (p_tenant, p_company, p_name, actor, p_permissions, p_agent_hash) RETURNING id INTO created;
  INSERT INTO ozeno_auth.auth_events (action, email, actor_user_id, tenant_id, company_id)
  SELECT 'agent_created:' || created, u.email, actor, p_tenant, p_company FROM ozeno_auth.users u WHERE u.id = actor;
  RETURN created;
END
$$;

CREATE FUNCTION ozeno_auth.list_agents(p_token_hash bytea, p_tenant text, p_company text)
RETURNS TABLE (id text, name text, permissions text[], created_by_email text,
               created_at timestamptz, expires_at timestamptz, revoked_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM ozeno_auth.require_owner(p_token_hash, p_tenant, p_company);
  RETURN QUERY SELECT a.id, a.name, a.permissions, u.email, a.created_at, a.expires_at, a.revoked_at
    FROM ozeno_auth.agents a JOIN ozeno_auth.users u ON u.id = a.created_by
   WHERE a.tenant_id = p_tenant AND a.company_id = p_company ORDER BY a.created_at DESC, a.id;
END
$$;

CREATE FUNCTION ozeno_auth.revoke_agent(p_token_hash bytea, p_tenant text, p_company text, p_id text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE actor text := ozeno_auth.require_owner(p_token_hash, p_tenant, p_company);
BEGIN
  UPDATE ozeno_auth.agents SET revoked_at = now()
   WHERE id = p_id AND tenant_id = p_tenant AND company_id = p_company AND revoked_at IS NULL;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO ozeno_auth.auth_events (action, email, actor_user_id, tenant_id, company_id)
  SELECT 'agent_revoked:' || p_id, u.email, actor, p_tenant, p_company FROM ozeno_auth.users u WHERE u.id = actor;
  RETURN true;
END
$$;

-- The agent behind a token with its creator's role right now. No row once the agent is revoked or
-- expired, or its creator is no longer a member.
CREATE FUNCTION ozeno_auth.agent_info(p_agent_hash bytea)
RETURNS TABLE (id text, name text, tenant_id text, company_id text, permissions text[], creator_role text)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT a.id, a.name, a.tenant_id, a.company_id, a.permissions, m.role
    FROM ozeno_auth.agents a
    JOIN ozeno_auth.memberships m
      ON m.user_id = a.created_by AND m.tenant_id = a.tenant_id AND m.company_id = a.company_id
   WHERE a.token_hash = p_agent_hash AND a.revoked_at IS NULL AND a.expires_at > now()
$$;

CREATE FUNCTION ozeno_auth.agent_is_active(p_id text, p_tenant text, p_company text) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM ozeno_auth.agents
                  WHERE id = p_id AND tenant_id = p_tenant AND company_id = p_company
                    AND revoked_at IS NULL AND expires_at > now())
$$;

REVOKE ALL ON FUNCTION
  ozeno_auth.create_agent(bytea, text, text, text, text[], bytea),
  ozeno_auth.list_agents(bytea, text, text),
  ozeno_auth.revoke_agent(bytea, text, text, text),
  ozeno_auth.agent_info(bytea),
  ozeno_auth.agent_is_active(text, text, text)
FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  ozeno_auth.create_agent(bytea, text, text, text, text[], bytea),
  ozeno_auth.list_agents(bytea, text, text),
  ozeno_auth.revoke_agent(bytea, text, text, text),
  ozeno_auth.agent_info(bytea),
  ozeno_auth.agent_is_active(text, text, text)
TO ozeno_app;
