-- Company bill limits and a self-describing audit log (specs/hardening.spec.md §2, §3)

CREATE TABLE ozeno.purchase_settings (
  tenant_id text NOT NULL,
  company_id text NOT NULL,
  max_price_variance_bps integer NOT NULL CHECK (max_price_variance_bps BETWEEN 0 AND 10000),
  allow_unreceived_billing boolean NOT NULL,
  PRIMARY KEY (tenant_id, company_id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES ozeno.companies
);
ALTER TABLE ozeno.purchase_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE ozeno.purchase_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY scope ON ozeno.purchase_settings
  USING (ozeno.in_scope(tenant_id, company_id)) WITH CHECK (ozeno.in_scope(tenant_id, company_id));
GRANT SELECT, INSERT ON ozeno.purchase_settings TO ozeno_app;
GRANT UPDATE (max_price_variance_bps, allow_unreceived_billing) ON ozeno.purchase_settings TO ozeno_app;

-- Existing events keep format 1 and their original hash rule.
ALTER TABLE ozeno.audit_events
  ADD COLUMN format smallint NOT NULL DEFAULT 1,
  ADD COLUMN actor_type text,
  ADD COLUMN agent_id text,
  ADD COLUMN payload text;
ALTER TABLE ozeno.audit_events ALTER COLUMN format DROP DEFAULT;
-- Every branch is non-null, so a missing value cannot pass as "unknown".
ALTER TABLE ozeno.audit_events ADD CONSTRAINT audit_format CHECK (
  (format = 1 AND actor_type IS NULL AND agent_id IS NULL AND payload IS NULL)
  OR (format = 2 AND actor_type IS NOT NULL AND actor_type IN ('person', 'agent', 'system')
      AND payload IS NOT NULL
      AND payload_hash = 'sha256:' || encode(sha256(convert_to(payload, 'UTF8')), 'hex'))
);

CREATE OR REPLACE FUNCTION ozeno.check_audit_link() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE last ozeno.audit_events%ROWTYPE;
BEGIN
  IF NEW.format <> 2 THEN
    RAISE EXCEPTION 'New audit events must use format 2' USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO last FROM ozeno.audit_events
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id
   ORDER BY seq DESC LIMIT 1;
  IF NEW.seq <> COALESCE(last.seq, 0) + 1
     OR NEW.prev_hash <> COALESCE(last.hash, 'sha256:' || repeat('0', 64)) THEN
    RAISE EXCEPTION 'Audit event % does not extend the chain', NEW.seq USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
