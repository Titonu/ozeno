-- Ozeno foundation: tenancy, masters, database-enforced ledger, audit (specs/foundation.spec.md)

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ozeno_app') THEN
    CREATE ROLE ozeno_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END
$$;

CREATE EXTENSION IF NOT EXISTS btree_gist;

-- Scope check used by every policy. Fails closed when the settings are unset or blank.
CREATE FUNCTION ozeno.in_scope(tenant text, company text) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(
    tenant = NULLIF(current_setting('app.tenant_id', true), '')
    AND company = NULLIF(current_setting('app.company_id', true), ''),
    false)
$$;

CREATE TABLE ozeno.companies (
  tenant_id text NOT NULL CHECK (btrim(tenant_id) <> ''),
  company_id text NOT NULL CHECK (btrim(company_id) <> ''),
  name text NOT NULL CHECK (btrim(name) <> ''),
  functional_currency text NOT NULL CHECK (functional_currency ~ '^[A-Z]{3}$'),
  scale smallint NOT NULL CHECK (scale BETWEEN 0 AND 6),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, company_id)
);

CREATE TABLE ozeno.parties (
  tenant_id text NOT NULL,
  company_id text NOT NULL,
  id text NOT NULL CHECK (btrim(id) <> ''),
  kind text NOT NULL CHECK (kind IN ('person', 'organization')),
  name text NOT NULL CHECK (btrim(name) <> ''),
  email text,
  phone text,
  parent_party_id text CHECK (parent_party_id <> id),
  is_active boolean NOT NULL DEFAULT true,
  PRIMARY KEY (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES ozeno.companies,
  FOREIGN KEY (tenant_id, company_id, parent_party_id) REFERENCES ozeno.parties
);

CREATE TABLE ozeno.accounts (
  tenant_id text NOT NULL,
  company_id text NOT NULL,
  id text NOT NULL CHECK (btrim(id) <> ''),
  code text NOT NULL CHECK (btrim(code) <> ''),
  name text NOT NULL CHECK (btrim(name) <> ''),
  type text NOT NULL CHECK (type IN ('asset', 'liability', 'equity', 'revenue', 'expense')),
  is_active boolean NOT NULL DEFAULT true,
  PRIMARY KEY (tenant_id, company_id, id),
  UNIQUE (tenant_id, company_id, code),
  FOREIGN KEY (tenant_id, company_id) REFERENCES ozeno.companies
);

CREATE TABLE ozeno.fiscal_periods (
  tenant_id text NOT NULL,
  company_id text NOT NULL,
  id text NOT NULL CHECK (btrim(id) <> ''),
  start_date date NOT NULL,
  end_date date NOT NULL,
  status text NOT NULL CHECK (status IN ('open', 'closed')),
  PRIMARY KEY (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES ozeno.companies,
  CHECK (start_date <= end_date),
  EXCLUDE USING gist (
    tenant_id WITH =, company_id WITH =, daterange(start_date, end_date, '[]') WITH &&
  )
);

CREATE TABLE ozeno.number_counters (
  tenant_id text NOT NULL,
  company_id text NOT NULL,
  series text NOT NULL,
  last_value bigint NOT NULL,
  PRIMARY KEY (tenant_id, company_id, series),
  FOREIGN KEY (tenant_id, company_id) REFERENCES ozeno.companies
);

-- Gapless per-company numbering: a rolled-back transaction also rolls back the counter.
CREATE FUNCTION ozeno.next_number(series_name text) RETURNS bigint
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  INSERT INTO ozeno.number_counters AS c (tenant_id, company_id, series, last_value)
  VALUES (current_setting('app.tenant_id'), current_setting('app.company_id'), series_name, 1)
  ON CONFLICT (tenant_id, company_id, series) DO UPDATE SET last_value = c.last_value + 1
  RETURNING last_value
$$;

CREATE TABLE ozeno.journal_entries (
  tenant_id text NOT NULL,
  company_id text NOT NULL,
  id text NOT NULL CHECK (btrim(id) <> ''),
  number bigint NOT NULL,
  entry_date date NOT NULL,
  posted_at timestamptz NOT NULL,
  posted_by text NOT NULL CHECK (btrim(posted_by) <> ''),
  source_type text NOT NULL CHECK (btrim(source_type) <> ''),
  source_id text NOT NULL CHECK (btrim(source_id) <> ''),
  reversal_of_id text,
  memo text,
  created_xid xid8 NOT NULL,
  PRIMARY KEY (tenant_id, company_id, id),
  UNIQUE (tenant_id, company_id, number),
  UNIQUE (tenant_id, company_id, reversal_of_id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES ozeno.companies,
  FOREIGN KEY (tenant_id, company_id, reversal_of_id) REFERENCES ozeno.journal_entries
);
CREATE INDEX journal_entries_date ON ozeno.journal_entries (tenant_id, company_id, entry_date);

CREATE TABLE ozeno.journal_lines (
  tenant_id text NOT NULL,
  company_id text NOT NULL,
  entry_id text NOT NULL,
  line_no integer NOT NULL CHECK (line_no > 0),
  account_id text NOT NULL,
  party_id text,
  debit numeric(20,6) NOT NULL CHECK (debit >= 0),
  credit numeric(20,6) NOT NULL CHECK (credit >= 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  amount_currency numeric(20,6) NOT NULL,
  fx_rate numeric(30,12) NOT NULL CHECK (fx_rate > 0),
  memo text,
  PRIMARY KEY (tenant_id, company_id, entry_id, line_no),
  FOREIGN KEY (tenant_id, company_id, entry_id) REFERENCES ozeno.journal_entries,
  FOREIGN KEY (tenant_id, company_id, account_id) REFERENCES ozeno.accounts,
  FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES ozeno.parties,
  CHECK ((debit > 0 AND credit = 0) OR (credit > 0 AND debit = 0))
);
CREATE INDEX journal_lines_account ON ozeno.journal_lines (tenant_id, company_id, account_id);
CREATE INDEX journal_lines_party ON ozeno.journal_lines (tenant_id, company_id, party_id);

CREATE TABLE ozeno.audit_events (
  tenant_id text NOT NULL,
  company_id text NOT NULL,
  seq bigint NOT NULL,
  entity text NOT NULL,
  record_id text NOT NULL,
  actor_id text NOT NULL,
  action text NOT NULL,
  payload_hash text NOT NULL,
  prev_hash text NOT NULL,
  hash text NOT NULL,
  created_at text NOT NULL,
  PRIMARY KEY (tenant_id, company_id, seq),
  FOREIGN KEY (tenant_id, company_id) REFERENCES ozeno.companies
);

CREATE FUNCTION ozeno.reject_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% on %.% is not allowed: rows are immutable', TG_OP, TG_TABLE_SCHEMA, TG_TABLE_NAME
    USING ERRCODE = 'restrict_violation';
END
$$;

-- SECURITY DEFINER so the app role needs no EXECUTE on next_number and cannot burn numbers.
CREATE FUNCTION ozeno.prepare_entry() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE original ozeno.journal_entries%ROWTYPE;
BEGIN
  NEW.created_xid := pg_current_xact_id();
  NEW.posted_at := now();
  NEW.number := ozeno.next_number('journal');

  -- FOR SHARE blocks a concurrent period close until this transaction ends.
  PERFORM 1 FROM ozeno.fiscal_periods
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id
     AND status = 'open' AND NEW.entry_date BETWEEN start_date AND end_date
     FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'No open fiscal period contains %', NEW.entry_date USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.reversal_of_id IS NOT NULL THEN
    SELECT * INTO original FROM ozeno.journal_entries
     WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.reversal_of_id;
    IF NOT FOUND OR original.reversal_of_id IS NOT NULL OR NEW.entry_date < original.entry_date THEN
      RAISE EXCEPTION 'Invalid reversal of entry %', NEW.reversal_of_id USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$$;

CREATE FUNCTION ozeno.check_line() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE company ozeno.companies%ROWTYPE;
BEGIN
  PERFORM 1 FROM ozeno.journal_entries
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.entry_id
     AND created_xid = pg_current_xact_id();
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Lines can only be added by the transaction that created entry %', NEW.entry_id
      USING ERRCODE = 'restrict_violation';
  END IF;

  SELECT * INTO company FROM ozeno.companies
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id;
  IF NEW.debit <> round(NEW.debit, company.scale) OR NEW.credit <> round(NEW.credit, company.scale) THEN
    RAISE EXCEPTION 'Amount exceeds the functional currency scale %', company.scale
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.currency = company.functional_currency THEN
    IF NEW.amount_currency <> NEW.debit - NEW.credit OR NEW.fx_rate <> 1 THEN
      RAISE EXCEPTION 'Functional currency line must have amount_currency = debit - credit and fx_rate 1'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW.amount_currency * (NEW.debit - NEW.credit) < 0 THEN
    RAISE EXCEPTION 'amount_currency sign contradicts debit/credit' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

-- Runs at commit, for the entry and for every line, so forcing constraints
-- immediate part-way through cannot skip the check for lines added afterwards.
CREATE FUNCTION ozeno.check_entry_balance() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  target text := CASE TG_TABLE_NAME WHEN 'journal_entries' THEN to_jsonb(NEW)->>'id' ELSE to_jsonb(NEW)->>'entry_id' END;
  line_count bigint;
  difference numeric;
  original_id text;
BEGIN
  SELECT count(*), COALESCE(sum(debit) - sum(credit), 0) INTO line_count, difference
    FROM ozeno.journal_lines
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND entry_id = target;
  IF line_count < 2 OR difference <> 0 THEN
    RAISE EXCEPTION 'Entry % is unbalanced: % line(s), difference %', target, line_count, difference
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT reversal_of_id INTO original_id FROM ozeno.journal_entries
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = target;
  IF original_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM (
      SELECT account_id, party_id, currency, debit, credit, amount_currency, fx_rate, 1 AS side
        FROM ozeno.journal_lines
       WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND entry_id = target
      UNION ALL
      SELECT account_id, party_id, currency, credit, debit, -amount_currency, fx_rate, -1
        FROM ozeno.journal_lines
       WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND entry_id = original_id
    ) both_sides
    GROUP BY account_id, party_id, currency, debit, credit, amount_currency, fx_rate
    HAVING sum(side) <> 0
  ) THEN
    RAISE EXCEPTION 'Reversal % does not mirror entry %', target, original_id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;

CREATE FUNCTION ozeno.check_audit_link() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE last ozeno.audit_events%ROWTYPE;
BEGIN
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

CREATE FUNCTION ozeno.keep_period_closed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'closed' AND NEW.status <> 'closed' THEN
    RAISE EXCEPTION 'Fiscal period % is closed and cannot be reopened', OLD.id USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE FUNCTION ozeno.reject_party_cycle() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    WITH RECURSIVE ancestors(id, parent_party_id) AS (
      SELECT id, parent_party_id FROM ozeno.parties
       WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.parent_party_id
      UNION
      SELECT p.id, p.parent_party_id FROM ozeno.parties p JOIN ancestors a ON p.id = a.parent_party_id
       WHERE p.tenant_id = NEW.tenant_id AND p.company_id = NEW.company_id
    )
    SELECT 1 FROM ancestors WHERE id = NEW.id
  ) THEN
    RAISE EXCEPTION 'Party % cannot descend from itself', NEW.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER keep_period_closed BEFORE UPDATE ON ozeno.fiscal_periods
  FOR EACH ROW EXECUTE FUNCTION ozeno.keep_period_closed();
CREATE TRIGGER reject_party_cycle BEFORE UPDATE OF parent_party_id ON ozeno.parties
  FOR EACH ROW EXECUTE FUNCTION ozeno.reject_party_cycle();
CREATE TRIGGER prepare_entry BEFORE INSERT ON ozeno.journal_entries
  FOR EACH ROW EXECUTE FUNCTION ozeno.prepare_entry();
CREATE TRIGGER check_line BEFORE INSERT ON ozeno.journal_lines
  FOR EACH ROW EXECUTE FUNCTION ozeno.check_line();
CREATE CONSTRAINT TRIGGER entry_balance AFTER INSERT ON ozeno.journal_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ozeno.check_entry_balance();
CREATE CONSTRAINT TRIGGER line_balance AFTER INSERT ON ozeno.journal_lines
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ozeno.check_entry_balance();
CREATE TRIGGER check_audit_link BEFORE INSERT ON ozeno.audit_events
  FOR EACH ROW EXECUTE FUNCTION ozeno.check_audit_link();

DO $$
DECLARE name text;
BEGIN
  FOREACH name IN ARRAY ARRAY['journal_entries', 'journal_lines', 'audit_events'] LOOP
    EXECUTE format('CREATE TRIGGER immutable BEFORE UPDATE OR DELETE ON ozeno.%I FOR EACH ROW EXECUTE FUNCTION ozeno.reject_change()', name);
    EXECUTE format('CREATE TRIGGER no_truncate BEFORE TRUNCATE ON ozeno.%I FOR EACH STATEMENT EXECUTE FUNCTION ozeno.reject_change()', name);
  END LOOP;
  FOREACH name IN ARRAY ARRAY['companies', 'parties', 'accounts', 'fiscal_periods', 'number_counters',
                              'journal_entries', 'journal_lines', 'audit_events'] LOOP
    EXECUTE format('ALTER TABLE ozeno.%I ENABLE ROW LEVEL SECURITY', name);
    EXECUTE format('ALTER TABLE ozeno.%I FORCE ROW LEVEL SECURITY', name);
    -- No TO clause: the policy also binds the owner inside SECURITY DEFINER functions.
    EXECUTE format('CREATE POLICY scope ON ozeno.%I USING (ozeno.in_scope(tenant_id, company_id)) WITH CHECK (ozeno.in_scope(tenant_id, company_id))', name);
  END LOOP;
END
$$;

GRANT USAGE ON SCHEMA ozeno TO ozeno_app;
GRANT SELECT, INSERT ON ozeno.companies, ozeno.parties, ozeno.accounts, ozeno.fiscal_periods,
  ozeno.journal_entries, ozeno.journal_lines, ozeno.audit_events TO ozeno_app;
-- Only these columns may change after creation.
GRANT UPDATE (name) ON ozeno.companies TO ozeno_app;
GRANT UPDATE (name, email, phone, parent_party_id, is_active) ON ozeno.parties TO ozeno_app;
GRANT UPDATE (code, name, is_active) ON ozeno.accounts TO ozeno_app;
GRANT UPDATE (status) ON ozeno.fiscal_periods TO ozeno_app;
REVOKE ALL ON FUNCTION ozeno.next_number(text) FROM PUBLIC;
