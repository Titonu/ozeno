-- Void date after payment reversal (specs/void-date.spec.md §3)

-- guard_invoice already refuses a void while a payment is active. This one compares the dates.
CREATE FUNCTION ozeno.void_after_reversals() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM ozeno.settlements
              WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND invoice_id = NEW.id
                AND reversed_on > NEW.voided_on) THEN
    RAISE EXCEPTION 'Invoice % cannot be voided before its payment was reversed', NEW.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER void_after_reversals BEFORE UPDATE OF status ON ozeno.invoices
  FOR EACH ROW WHEN (NEW.status = 'voided') EXECUTE FUNCTION ozeno.void_after_reversals();
