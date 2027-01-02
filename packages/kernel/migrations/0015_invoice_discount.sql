-- Discounts on invoice lines (specs/invoice-discount.spec.md §4)

-- Lines from before this have no discount: theirs was already taken off the price.
ALTER TABLE ozeno.invoice_lines
  ADD COLUMN discount_bps integer NOT NULL DEFAULT 0 CHECK (discount_bps BETWEEN 0 AND 10000);

-- The function of 0002, except for the check of grand_total. It takes the discount off, and it multiplies by
-- 0.0001: a division keeps too few digits of an amount in the trillions, which is then rounded twice.
CREATE OR REPLACE FUNCTION ozeno.guard_invoice() RETURNS trigger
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
    -- Same per-line half-up rounding as computeInvoiceTotals: the gross, its discount, then the tax.
    SELECT sum(n.net + round(n.net * n.tax_rate_bps * 0.0001, NEW.scale)) INTO computed
      FROM (SELECT g.gross - round(g.gross * g.discount_bps * 0.0001, NEW.scale) AS net, g.tax_rate_bps
              FROM (SELECT round(quantity * unit_price, NEW.scale) AS gross, discount_bps, tax_rate_bps
                      FROM ozeno.invoice_lines
                     WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND invoice_id = NEW.id) g) n;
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
