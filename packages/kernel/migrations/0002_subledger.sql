-- Invoices, settlements, exchange rates, bank lines (specs/foundation.spec.md §5)

CREATE TABLE ozeno.posting_settings (
  tenant_id text NOT NULL,
  company_id text NOT NULL,
  ar_account_id text NOT NULL,
  ap_account_id text NOT NULL,
  tax_payable_account_id text NOT NULL,
  tax_receivable_account_id text NOT NULL,
  fx_gain_account_id text,
  fx_loss_account_id text,
  PRIMARY KEY (tenant_id, company_id),
  CHECK (ar_account_id <> ap_account_id),
  FOREIGN KEY (tenant_id, company_id, ar_account_id) REFERENCES ozeno.accounts,
  FOREIGN KEY (tenant_id, company_id, ap_account_id) REFERENCES ozeno.accounts,
  FOREIGN KEY (tenant_id, company_id, tax_payable_account_id) REFERENCES ozeno.accounts,
  FOREIGN KEY (tenant_id, company_id, tax_receivable_account_id) REFERENCES ozeno.accounts,
  FOREIGN KEY (tenant_id, company_id, fx_gain_account_id) REFERENCES ozeno.accounts,
  FOREIGN KEY (tenant_id, company_id, fx_loss_account_id) REFERENCES ozeno.accounts
);

CREATE TABLE ozeno.exchange_rates (
  tenant_id text NOT NULL,
  company_id text NOT NULL,
  id text NOT NULL CHECK (btrim(id) <> ''),
  base_currency text NOT NULL CHECK (base_currency ~ '^[A-Z]{3}$'),
  quote_currency text NOT NULL CHECK (quote_currency ~ '^[A-Z]{3}$'),
  rate numeric(30,12) NOT NULL CHECK (rate > 0),
  effective_date date NOT NULL,
  source text NOT NULL CHECK (btrim(source) <> ''),
  PRIMARY KEY (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES ozeno.companies
);

-- Stored lifecycle is draft/posted/voided; partially_paid and paid are derived from settlements.
CREATE TABLE ozeno.invoices (
  tenant_id text NOT NULL,
  company_id text NOT NULL,
  id text NOT NULL CHECK (btrim(id) <> ''),
  number bigint,
  direction text NOT NULL CHECK (direction IN ('customer_invoice', 'vendor_bill')),
  party_id text NOT NULL,
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  scale smallint NOT NULL CHECK (scale BETWEEN 0 AND 6),
  issue_date date NOT NULL,
  due_date date CHECK (due_date >= issue_date),
  status text NOT NULL CHECK (status IN ('draft', 'posted', 'voided')),
  grand_total numeric(20,6) CHECK (grand_total >= 0),
  functional_total numeric(20,6) CHECK (functional_total >= 0),
  booking_rate numeric(30,12) CHECK (booking_rate > 0),
  booking_rate_id text,
  posted_entry_id text,
  posted_on date,
  reversal_entry_id text,
  voided_on date,
  PRIMARY KEY (tenant_id, company_id, id),
  UNIQUE (tenant_id, company_id, direction, number),
  FOREIGN KEY (tenant_id, company_id) REFERENCES ozeno.companies,
  FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES ozeno.parties,
  FOREIGN KEY (tenant_id, company_id, booking_rate_id) REFERENCES ozeno.exchange_rates,
  FOREIGN KEY (tenant_id, company_id, posted_entry_id) REFERENCES ozeno.journal_entries,
  FOREIGN KEY (tenant_id, company_id, reversal_entry_id) REFERENCES ozeno.journal_entries,
  CHECK ((status = 'draft') = (posted_entry_id IS NULL)),
  CHECK ((status = 'draft') = (posted_on IS NULL)),
  CHECK ((status = 'draft') = (grand_total IS NULL)),
  CHECK ((status = 'voided') = (voided_on IS NOT NULL)),
  CHECK ((status = 'voided') = (reversal_entry_id IS NOT NULL))
);

CREATE TABLE ozeno.invoice_lines (
  tenant_id text NOT NULL,
  company_id text NOT NULL,
  invoice_id text NOT NULL,
  line_no integer NOT NULL CHECK (line_no > 0),
  description text NOT NULL,
  quantity numeric(20,6) NOT NULL CHECK (quantity > 0),
  unit_price numeric(20,6) NOT NULL CHECK (unit_price >= 0),
  tax_rate_bps integer NOT NULL CHECK (tax_rate_bps BETWEEN 0 AND 10000),
  account_id text NOT NULL,
  PRIMARY KEY (tenant_id, company_id, invoice_id, line_no),
  FOREIGN KEY (tenant_id, company_id, invoice_id) REFERENCES ozeno.invoices ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, company_id, account_id) REFERENCES ozeno.accounts
);

CREATE TABLE ozeno.settlements (
  tenant_id text NOT NULL,
  company_id text NOT NULL,
  invoice_id text NOT NULL,
  entry_id text NOT NULL,
  settled_on date NOT NULL,
  amount numeric(20,6) NOT NULL CHECK (amount > 0),
  rate numeric(30,12) CHECK (rate > 0),
  carrying_value numeric(20,6),
  cash_functional numeric(20,6),
  realized_fx numeric(20,6),
  reversal_entry_id text,
  reversed_on date,
  PRIMARY KEY (tenant_id, company_id, invoice_id, entry_id),
  FOREIGN KEY (tenant_id, company_id, invoice_id) REFERENCES ozeno.invoices,
  FOREIGN KEY (tenant_id, company_id, entry_id) REFERENCES ozeno.journal_entries,
  FOREIGN KEY (tenant_id, company_id, reversal_entry_id) REFERENCES ozeno.journal_entries,
  CHECK ((reversal_entry_id IS NULL) = (reversed_on IS NULL))
);
CREATE INDEX settlements_entry ON ozeno.settlements (tenant_id, company_id, entry_id);

CREATE TABLE ozeno.bank_statement_lines (
  tenant_id text NOT NULL,
  company_id text NOT NULL,
  id text NOT NULL CHECK (btrim(id) <> ''),
  bank_account_id text NOT NULL,
  tx_date date NOT NULL,
  amount numeric(20,6) NOT NULL CHECK (amount <> 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  scale smallint NOT NULL CHECK (scale BETWEEN 0 AND 6),
  reference text NOT NULL,
  counterparty text NOT NULL,
  external_tx_id text,
  fingerprint text NOT NULL,
  reconciled_entry_id text,
  PRIMARY KEY (tenant_id, company_id, id),
  UNIQUE (tenant_id, company_id, bank_account_id, fingerprint),
  UNIQUE (tenant_id, company_id, reconciled_entry_id),
  FOREIGN KEY (tenant_id, company_id, bank_account_id) REFERENCES ozeno.accounts,
  FOREIGN KEY (tenant_id, company_id, reconciled_entry_id) REFERENCES ozeno.journal_entries
);

-- Receivable and payable lines always name the customer or vendor.
CREATE FUNCTION ozeno.require_control_party() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.party_id IS NULL AND EXISTS (
    SELECT 1 FROM ozeno.posting_settings
     WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id
       AND NEW.account_id IN (ar_account_id, ap_account_id)
  ) THEN
    RAISE EXCEPTION 'Receivable/payable line requires a party' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER require_control_party BEFORE INSERT ON ozeno.journal_lines
  FOR EACH ROW EXECUTE FUNCTION ozeno.require_control_party();

CREATE FUNCTION ozeno.entry_reverses(t text, c text, reversal text, original text, on_date date) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM ozeno.journal_entries
     WHERE tenant_id = t AND company_id = c AND id = reversal
       AND reversal_of_id = original AND entry_date = on_date)
$$;

CREATE FUNCTION ozeno.guard_invoice() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE computed numeric; control numeric; control_account text; functional text;
  control_functional numeric; control_rate_matches boolean;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'draft' THEN
      RAISE EXCEPTION 'Only draft invoices can be deleted' USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' OR NEW.number IS NOT NULL THEN
      RAISE EXCEPTION 'Invoices are created as unnumbered drafts' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF (NEW.tenant_id, NEW.company_id, NEW.id) <> (OLD.tenant_id, OLD.company_id, OLD.id) THEN
    RAISE EXCEPTION 'Invoice identity cannot change' USING ERRCODE = 'restrict_violation';
  END IF;

  IF OLD.status = 'draft' AND NEW.status = 'draft' THEN
    IF NEW.number IS NOT NULL THEN
      RAISE EXCEPTION 'Numbers are assigned at posting' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF OLD.status = 'draft' AND NEW.status = 'posted' THEN
    -- Same per-line half-up rounding as computeInvoiceTotals.
    SELECT sum(s.subtotal + round(s.subtotal * s.tax_rate_bps / 10000, NEW.scale)) INTO computed
      FROM (SELECT round(quantity * unit_price, NEW.scale) AS subtotal, tax_rate_bps
              FROM ozeno.invoice_lines
             WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND invoice_id = NEW.id) s;
    IF computed IS NULL OR computed <> NEW.grand_total THEN
      RAISE EXCEPTION 'grand_total % does not match invoice lines %', NEW.grand_total, computed
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT CASE NEW.direction WHEN 'customer_invoice' THEN ar_account_id ELSE ap_account_id END
      INTO control_account FROM ozeno.posting_settings
     WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id;
    SELECT COALESCE(sum(amount_currency), 0) * CASE NEW.direction WHEN 'customer_invoice' THEN 1 ELSE -1 END
      INTO control FROM ozeno.journal_lines
     WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND entry_id = NEW.posted_entry_id
       AND account_id = control_account AND party_id = NEW.party_id AND currency = NEW.currency;
    IF control_account IS NULL OR control <> NEW.grand_total OR NOT EXISTS (
      SELECT 1 FROM ozeno.journal_entries
       WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.posted_entry_id
         AND source_type = 'invoice' AND source_id = NEW.id AND entry_date = NEW.posted_on
    ) THEN
      RAISE EXCEPTION 'Posting entry does not match invoice % (control %, total %)', NEW.id, control, NEW.grand_total
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT functional_currency INTO functional FROM ozeno.companies
     WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id;
    IF NEW.currency = functional THEN
      IF num_nonnulls(NEW.booking_rate, NEW.booking_rate_id, NEW.functional_total) <> 0 THEN
        RAISE EXCEPTION 'Functional-currency invoice % carries booking data', NEW.id USING ERRCODE = 'check_violation';
      END IF;
    ELSE
      SELECT abs(COALESCE(sum(debit - credit), 0)), bool_and(fx_rate = NEW.booking_rate)
        INTO control_functional, control_rate_matches FROM ozeno.journal_lines
       WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND entry_id = NEW.posted_entry_id
         AND account_id = control_account AND party_id = NEW.party_id AND currency = NEW.currency;
      IF num_nulls(NEW.booking_rate, NEW.booking_rate_id, NEW.functional_total) <> 0
         OR NEW.functional_total <> control_functional
         OR control_rate_matches IS FALSE
         OR NOT EXISTS (SELECT 1 FROM ozeno.exchange_rates
                         WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.booking_rate_id
                           AND base_currency = NEW.currency AND quote_currency = functional
                           AND rate = NEW.booking_rate AND effective_date <= NEW.posted_on) THEN
        RAISE EXCEPTION 'Booking data of invoice % does not match its rate and entry', NEW.id
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    NEW.number := ozeno.next_number(NEW.direction);
  ELSIF OLD.status = 'posted' AND NEW.status = 'voided' THEN
    IF to_jsonb(NEW) - ARRAY['status', 'voided_on', 'reversal_entry_id']
       <> to_jsonb(OLD) - ARRAY['status', 'voided_on', 'reversal_entry_id']
       OR NOT ozeno.entry_reverses(NEW.tenant_id, NEW.company_id, NEW.reversal_entry_id, OLD.posted_entry_id, NEW.voided_on)
       OR EXISTS (SELECT 1 FROM ozeno.settlements
                   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id
                     AND invoice_id = NEW.id AND reversed_on IS NULL) THEN
      RAISE EXCEPTION 'Invalid void of invoice %', OLD.id USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    RAISE EXCEPTION 'Invoice % is % and cannot be changed', OLD.id, OLD.status USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER guard_invoice BEFORE INSERT OR UPDATE OR DELETE ON ozeno.invoices
  FOR EACH ROW EXECUTE FUNCTION ozeno.guard_invoice();

CREATE FUNCTION ozeno.guard_invoice_line() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r record;
BEGIN
  IF TG_OP = 'DELETE' THEN r := OLD; ELSE r := NEW; END IF;
  -- A cascading delete of a draft finds no parent row, which is allowed.
  IF EXISTS (SELECT 1 FROM ozeno.invoices
              WHERE tenant_id = r.tenant_id AND company_id = r.company_id AND id = r.invoice_id
                AND status <> 'draft')
     OR (TG_OP = 'UPDATE' AND NEW.invoice_id <> OLD.invoice_id) THEN
    RAISE EXCEPTION 'Lines of a posted invoice are immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN r;
END
$$;
CREATE TRIGGER guard_invoice_line BEFORE INSERT OR UPDATE OR DELETE ON ozeno.invoice_lines
  FOR EACH ROW EXECUTE FUNCTION ozeno.guard_invoice_line();

CREATE FUNCTION ozeno.guard_settlement() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Settlements cannot be deleted' USING ERRCODE = 'restrict_violation';
  ELSIF TG_OP = 'INSERT' THEN
    IF NEW.reversed_on IS NOT NULL
       OR NOT EXISTS (SELECT 1 FROM ozeno.invoices
                       WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.invoice_id
                         AND status = 'posted' AND posted_on <= NEW.settled_on)
       OR NOT EXISTS (SELECT 1 FROM ozeno.journal_entries
                       WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.entry_id
                         AND reversal_of_id IS NULL AND entry_date = NEW.settled_on) THEN
      RAISE EXCEPTION 'Invalid settlement of invoice %', NEW.invoice_id USING ERRCODE = 'check_violation';
    END IF;
  ELSIF OLD.reversed_on IS NOT NULL
     OR to_jsonb(NEW) - ARRAY['reversal_entry_id', 'reversed_on'] <> to_jsonb(OLD) - ARRAY['reversal_entry_id', 'reversed_on']
     OR NOT ozeno.entry_reverses(NEW.tenant_id, NEW.company_id, NEW.reversal_entry_id, NEW.entry_id, NEW.reversed_on) THEN
    RAISE EXCEPTION 'Settlements can only be marked reversed once, by a reversing entry' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER guard_settlement BEFORE INSERT OR UPDATE OR DELETE ON ozeno.settlements
  FOR EACH ROW EXECUTE FUNCTION ozeno.guard_settlement();

-- At commit: no over-payment, and the control account moved by exactly what the settlements say.
CREATE FUNCTION ozeno.check_settlement() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE inv ozeno.invoices%ROWTYPE; paid numeric; settled numeric; control numeric;
  functional text; control_functional numeric; carried numeric; realized numeric; booked_fx numeric;
BEGIN
  SELECT * INTO inv FROM ozeno.invoices
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.invoice_id;
  SELECT COALESCE(sum(amount), 0) INTO paid FROM ozeno.settlements
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND invoice_id = inv.id AND reversed_on IS NULL;
  IF paid > inv.grand_total THEN
    RAISE EXCEPTION 'Invoice % is over-paid (% of %)', inv.id, paid, inv.grand_total USING ERRCODE = 'check_violation';
  END IF;

  SELECT COALESCE(sum(s.amount), 0) INTO settled
    FROM ozeno.settlements s JOIN ozeno.invoices i
      ON i.tenant_id = s.tenant_id AND i.company_id = s.company_id AND i.id = s.invoice_id
   WHERE s.tenant_id = NEW.tenant_id AND s.company_id = NEW.company_id AND s.entry_id = NEW.entry_id
     AND i.party_id = inv.party_id AND i.currency = inv.currency AND i.direction = inv.direction;
  SELECT COALESCE(sum(l.amount_currency), 0) * CASE inv.direction WHEN 'customer_invoice' THEN -1 ELSE 1 END INTO control
    FROM ozeno.journal_lines l JOIN ozeno.posting_settings p
      ON p.tenant_id = l.tenant_id AND p.company_id = l.company_id
     AND l.account_id = CASE inv.direction WHEN 'customer_invoice' THEN p.ar_account_id ELSE p.ap_account_id END
   WHERE l.tenant_id = NEW.tenant_id AND l.company_id = NEW.company_id AND l.entry_id = NEW.entry_id
     AND l.party_id = inv.party_id AND l.currency = inv.currency;
  IF control <> settled THEN
    RAISE EXCEPTION 'Entry % moves % on the control account but settles %', NEW.entry_id, control, settled
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT functional_currency INTO functional FROM ozeno.companies
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id;
  IF inv.currency = functional THEN
    IF num_nonnulls(NEW.rate, NEW.carrying_value, NEW.cash_functional, NEW.realized_fx) <> 0 THEN
      RAISE EXCEPTION 'Functional-currency settlement carries FX data' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NULL;
  END IF;

  IF num_nulls(NEW.rate, NEW.carrying_value, NEW.cash_functional, NEW.realized_fx) <> 0
     OR NEW.realized_fx <> (NEW.cash_functional - NEW.carrying_value)
        * (CASE inv.direction WHEN 'customer_invoice' THEN 1 ELSE -1 END) THEN
    RAISE EXCEPTION 'Foreign settlement of invoice % has inconsistent FX figures', inv.id
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT COALESCE(sum(s.carrying_value), 0), COALESCE(sum(s.realized_fx), 0) INTO carried, realized
    FROM ozeno.settlements s JOIN ozeno.invoices i
      ON i.tenant_id = s.tenant_id AND i.company_id = s.company_id AND i.id = s.invoice_id
   WHERE s.tenant_id = NEW.tenant_id AND s.company_id = NEW.company_id AND s.entry_id = NEW.entry_id
     AND i.currency <> functional;
  SELECT COALESCE(sum(l.debit - l.credit), 0) * CASE inv.direction WHEN 'customer_invoice' THEN -1 ELSE 1 END
    INTO control_functional
    FROM ozeno.journal_lines l JOIN ozeno.posting_settings p
      ON p.tenant_id = l.tenant_id AND p.company_id = l.company_id
     AND l.account_id = CASE inv.direction WHEN 'customer_invoice' THEN p.ar_account_id ELSE p.ap_account_id END
   WHERE l.tenant_id = NEW.tenant_id AND l.company_id = NEW.company_id AND l.entry_id = NEW.entry_id
     AND l.currency <> functional;
  -- Net gain: credits less debits on the FX gain and loss accounts (which may be the same account).
  SELECT COALESCE(sum(l.credit - l.debit), 0) INTO booked_fx
    FROM ozeno.journal_lines l JOIN ozeno.posting_settings p
      ON p.tenant_id = l.tenant_id AND p.company_id = l.company_id
     AND l.account_id IN (p.fx_gain_account_id, p.fx_loss_account_id)
   WHERE l.tenant_id = NEW.tenant_id AND l.company_id = NEW.company_id AND l.entry_id = NEW.entry_id;
  IF control_functional <> carried OR booked_fx <> realized THEN
    RAISE EXCEPTION 'Entry % books carrying % and FX % but settlements say % and %',
      NEW.entry_id, control_functional, booked_fx, carried, realized USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER settlement_matches AFTER INSERT ON ozeno.settlements
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ozeno.check_settlement();

-- At commit: reversing a ledger entry must also unwind whatever depended on it.
CREATE FUNCTION ozeno.check_reversal_unwound() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM ozeno.invoices
              WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id
                AND posted_entry_id = NEW.reversal_of_id AND status <> 'voided')
     OR EXISTS (SELECT 1 FROM ozeno.settlements
                 WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id
                   AND entry_id = NEW.reversal_of_id AND reversed_on IS NULL)
     OR EXISTS (SELECT 1 FROM ozeno.bank_statement_lines
                 WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id
                   AND reconciled_entry_id = NEW.reversal_of_id) THEN
    RAISE EXCEPTION 'Entry % was reversed but its invoice, settlement or bank line was not', NEW.reversal_of_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER reversal_unwound AFTER INSERT ON ozeno.journal_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.reversal_of_id IS NOT NULL)
  EXECUTE FUNCTION ozeno.check_reversal_unwound();

CREATE FUNCTION ozeno.guard_bank_line() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE moved numeric;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.reconciled_entry_id IS NOT NULL THEN
      RAISE EXCEPTION 'Bank lines are imported unmatched' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF to_jsonb(NEW) - 'reconciled_entry_id' <> to_jsonb(OLD) - 'reconciled_entry_id'
     OR (OLD.reconciled_entry_id IS NOT NULL AND NEW.reconciled_entry_id IS NOT NULL) THEN
    RAISE EXCEPTION 'Only the reconciliation link of a bank line can change' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.reconciled_entry_id IS NOT NULL THEN
    SELECT sum(debit - credit) INTO moved FROM ozeno.journal_lines
     WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id
       AND entry_id = NEW.reconciled_entry_id AND account_id = NEW.bank_account_id;
    IF moved IS DISTINCT FROM NEW.amount THEN
      RAISE EXCEPTION 'Entry moves % on the bank account, line is %', moved, NEW.amount USING ERRCODE = 'check_violation';
    END IF;
  ELSIF OLD.reconciled_entry_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM ozeno.journal_entries
     WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND reversal_of_id = OLD.reconciled_entry_id
  ) THEN
    RAISE EXCEPTION 'Unreconcile requires reversing the entry first' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER guard_bank_line BEFORE INSERT OR UPDATE ON ozeno.bank_statement_lines
  FOR EACH ROW EXECUTE FUNCTION ozeno.guard_bank_line();

DO $$
DECLARE name text;
BEGIN
  FOREACH name IN ARRAY ARRAY['posting_settings', 'exchange_rates', 'invoices', 'invoice_lines',
                              'settlements', 'bank_statement_lines'] LOOP
    EXECUTE format('ALTER TABLE ozeno.%I ENABLE ROW LEVEL SECURITY', name);
    EXECUTE format('ALTER TABLE ozeno.%I FORCE ROW LEVEL SECURITY', name);
    EXECUTE format('CREATE POLICY scope ON ozeno.%I USING (ozeno.in_scope(tenant_id, company_id)) WITH CHECK (ozeno.in_scope(tenant_id, company_id))', name);
  END LOOP;
END
$$;

GRANT SELECT, INSERT ON ozeno.posting_settings, ozeno.exchange_rates, ozeno.invoices, ozeno.invoice_lines,
  ozeno.settlements, ozeno.bank_statement_lines TO ozeno_app;
GRANT UPDATE, DELETE ON ozeno.invoices, ozeno.invoice_lines TO ozeno_app;
-- Receivable and payable accounts are fixed once set: the sub-ledger checks depend on them.
GRANT UPDATE (tax_payable_account_id, tax_receivable_account_id, fx_gain_account_id, fx_loss_account_id)
  ON ozeno.posting_settings TO ozeno_app;
GRANT UPDATE (reversal_entry_id, reversed_on) ON ozeno.settlements TO ozeno_app;
GRANT UPDATE (reconciled_entry_id) ON ozeno.bank_statement_lines TO ozeno_app;
