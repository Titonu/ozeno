-- Company setup and everyday actions, part B (specs/setup.spec.md §4, §8)

-- Orders get a number that people can say, unique per company. Existing ones are numbered in date order.
-- FORCE is lifted for the update: an owner that is not a superuser would otherwise see no rows. The
-- guard refuses any change but the status, so it rests until the numbers are in.
ALTER TABLE ozeno.sales_orders ADD COLUMN number bigint;
ALTER TABLE ozeno.purchase_orders ADD COLUMN number bigint;
DO $$
DECLARE name text;
BEGIN
  ALTER TABLE ozeno.number_counters NO FORCE ROW LEVEL SECURITY;
  FOREACH name IN ARRAY ARRAY['sales_order', 'purchase_order'] LOOP
    EXECUTE format('ALTER TABLE ozeno.%I NO FORCE ROW LEVEL SECURITY', name || 's');
    EXECUTE format('ALTER TABLE ozeno.%I DISABLE TRIGGER %I', name || 's', 'guard_' || name);
    EXECUTE format(
      'UPDATE ozeno.%1$I o SET number = n.number FROM (
         SELECT tenant_id, company_id, id,
                row_number() OVER (PARTITION BY tenant_id, company_id ORDER BY order_date, id) AS number
           FROM ozeno.%1$I) n
        WHERE (o.tenant_id, o.company_id, o.id) = (n.tenant_id, n.company_id, n.id)', name || 's');
    EXECUTE format(
      'INSERT INTO ozeno.number_counters (tenant_id, company_id, series, last_value)
       SELECT tenant_id, company_id, %L, max(number) FROM ozeno.%I GROUP BY tenant_id, company_id', name, name || 's');
    EXECUTE format('ALTER TABLE ozeno.%I ALTER COLUMN number SET NOT NULL, ADD UNIQUE (tenant_id, company_id, number)', name || 's');
    EXECUTE format('ALTER TABLE ozeno.%I ENABLE TRIGGER %I', name || 's', 'guard_' || name);
    EXECUTE format('ALTER TABLE ozeno.%I FORCE ROW LEVEL SECURITY', name || 's');
  END LOOP;
  ALTER TABLE ozeno.number_counters FORCE ROW LEVEL SECURITY;
END
$$;

-- SECURITY DEFINER so the app role needs no EXECUTE on next_number and cannot burn numbers.
CREATE FUNCTION ozeno.number_order() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  NEW.number := ozeno.next_number(TG_ARGV[0]);
  RETURN NEW;
END
$$;
CREATE TRIGGER number_sales_order BEFORE INSERT ON ozeno.sales_orders
  FOR EACH ROW EXECUTE FUNCTION ozeno.number_order('sales_order');
CREATE TRIGGER number_purchase_order BEFORE INSERT ON ozeno.purchase_orders
  FOR EACH ROW EXECUTE FUNCTION ozeno.number_order('purchase_order');

-- As in 0003, and a confirmed order can also be cancelled while nothing came of it. A sales order that
-- was invoiced, and a purchase order with receipts, has moved on from `confirmed`.
CREATE OR REPLACE FUNCTION ozeno.guard_order() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE allowed text[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> TG_ARGV[0] THEN
      RAISE EXCEPTION 'Orders start as %', TG_ARGV[0] USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF to_jsonb(NEW) - ARRAY['status', 'invoice_id'] <> to_jsonb(OLD) - ARRAY['status', 'invoice_id'] THEN
    RAISE EXCEPTION 'Only the status of an order can change' USING ERRCODE = 'restrict_violation';
  END IF;
  allowed := CASE
    WHEN TG_TABLE_NAME = 'sales_orders' THEN CASE OLD.status
      WHEN 'draft' THEN ARRAY['sent', 'confirmed', 'cancelled']
      WHEN 'sent' THEN ARRAY['confirmed', 'cancelled']
      WHEN 'confirmed' THEN ARRAY['invoiced', 'cancelled']
      ELSE ARRAY[]::text[] END
    ELSE CASE OLD.status
      WHEN 'rfq' THEN ARRAY['sent', 'confirmed', 'cancelled']
      WHEN 'sent' THEN ARRAY['confirmed', 'cancelled']
      WHEN 'confirmed' THEN ARRAY['partially_received', 'received', 'billed', 'cancelled']
      WHEN 'partially_received' THEN ARRAY['partially_received', 'received', 'billed']
      WHEN 'received' THEN ARRAY['received', 'billed']
      ELSE ARRAY[]::text[] END
    END;
  IF NOT NEW.status = ANY (allowed) THEN
    RAISE EXCEPTION 'Order % cannot move from % to %', OLD.id, OLD.status, NEW.status USING ERRCODE = 'check_violation';
  END IF;
  IF TG_TABLE_NAME = 'purchase_orders' AND NEW.status = 'cancelled' AND EXISTS (
    SELECT 1 FROM ozeno.purchase_order_lines
     WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND order_id = NEW.id
       AND (received_qty > 0 OR billed_qty > 0)
  ) THEN
    RAISE EXCEPTION 'Order % has receipts or bills', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  IF TG_TABLE_NAME = 'sales_orders' AND NEW.status = 'invoiced' AND NOT EXISTS (
    SELECT 1 FROM ozeno.invoices
     WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = to_jsonb(NEW)->>'invoice_id'
       AND direction = 'customer_invoice' AND party_id = to_jsonb(NEW)->>'party_id'
       AND currency = to_jsonb(NEW)->>'currency'
  ) THEN
    RAISE EXCEPTION 'Order % is invoiced to another customer or currency', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

-- The order would still count a voided bill as billed, and no new bill could be entered.
CREATE FUNCTION ozeno.keep_matched_bill() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM ozeno.purchase_bill_lines
              WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND invoice_id = NEW.id) THEN
    RAISE EXCEPTION 'Bill % is matched to a purchase order and cannot be voided', NEW.id USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER keep_matched_bill BEFORE UPDATE OF status ON ozeno.invoices
  FOR EACH ROW WHEN (NEW.status = 'voided') EXECUTE FUNCTION ozeno.keep_matched_bill();
