-- Checking the audit chain from the command line (specs/assurance.spec.md §8).
--
-- ozeno.companies shows a login only the company it works in, and that holds for the owner login too unless it is a
-- superuser. So the list of companies is kept beside it: which companies exist, and nothing else about them.

CREATE TABLE ozeno_auth.company_list (
  tenant_id text NOT NULL,
  company_id text NOT NULL,
  PRIMARY KEY (tenant_id, company_id)
);

CREATE FUNCTION ozeno_auth.list_company() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO ozeno_auth.company_list (tenant_id, company_id) VALUES (NEW.tenant_id, NEW.company_id) ON CONFLICT DO NOTHING;
  RETURN NULL;
END
$$;
CREATE TRIGGER list_company AFTER INSERT ON ozeno.companies
  FOR EACH ROW EXECUTE FUNCTION ozeno_auth.list_company();

-- Companies from before this migration. Unforced for this one read, so that an owner who is no superuser sees them too.
ALTER TABLE ozeno.companies NO FORCE ROW LEVEL SECURITY;
INSERT INTO ozeno_auth.company_list (tenant_id, company_id) SELECT tenant_id, company_id FROM ozeno.companies;
ALTER TABLE ozeno.companies FORCE ROW LEVEL SECURITY;

-- Owner login only.
CREATE FUNCTION ozeno_auth.all_companies() RETURNS TABLE (tenant_id text, company_id text)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT c.tenant_id, c.company_id FROM ozeno_auth.company_list c ORDER BY c.tenant_id, c.company_id
$$;

REVOKE ALL ON TABLE ozeno_auth.company_list FROM PUBLIC;
REVOKE ALL ON FUNCTION ozeno_auth.list_company(), ozeno_auth.all_companies() FROM PUBLIC;
