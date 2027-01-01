-- Inventory, CRM and purchasing (specs/foundation.spec.md §5)

CREATE TABLE ozeno.inventory_settings (
  tenant_id text NOT NULL, company_id text NOT NULL,
  inventory_asset_account_id text NOT NULL,
  stock_interim_account_id text NOT NULL,
  cogs_account_id text NOT NULL,
  inventory_loss_account_id text NOT NULL,
  purchase_price_variance_account_id text,
  PRIMARY KEY (tenant_id, company_id),
  FOREIGN KEY (tenant_id, company_id, inventory_asset_account_id) REFERENCES ozeno.accounts,
  FOREIGN KEY (tenant_id, company_id, stock_interim_account_id) REFERENCES ozeno.accounts,
  FOREIGN KEY (tenant_id, company_id, cogs_account_id) REFERENCES ozeno.accounts,
  FOREIGN KEY (tenant_id, company_id, inventory_loss_account_id) REFERENCES ozeno.accounts,
  FOREIGN KEY (tenant_id, company_id, purchase_price_variance_account_id) REFERENCES ozeno.accounts
);

CREATE TABLE ozeno.products (
  tenant_id text NOT NULL, company_id text NOT NULL, id text NOT NULL CHECK (btrim(id) <> ''),
  sku text NOT NULL, name text NOT NULL, uom text NOT NULL,
  tracking text NOT NULL CHECK (tracking IN ('none', 'lot', 'serial')),
  costing_method text NOT NULL CHECK (costing_method IN ('fifo', 'avco', 'standard')),
  standard_cost numeric(20,6) CHECK (standard_cost >= 0),
  barcode text,
  is_active boolean NOT NULL DEFAULT true,
  PRIMARY KEY (tenant_id, company_id, id),
  UNIQUE (tenant_id, company_id, sku),
  UNIQUE (tenant_id, company_id, barcode),
  FOREIGN KEY (tenant_id, company_id) REFERENCES ozeno.companies
);

CREATE TABLE ozeno.locations (
  tenant_id text NOT NULL, company_id text NOT NULL, id text NOT NULL CHECK (btrim(id) <> ''),
  code text NOT NULL, name text NOT NULL,
  type text NOT NULL CHECK (type IN ('internal', 'vendor', 'customer', 'inventory_loss', 'production', 'transit')),
  warehouse_id text,
  parent_location_id text CHECK (parent_location_id <> id),
  is_active boolean NOT NULL DEFAULT true,
  PRIMARY KEY (tenant_id, company_id, id),
  UNIQUE (tenant_id, company_id, code),
  FOREIGN KEY (tenant_id, company_id) REFERENCES ozeno.companies,
  FOREIGN KEY (tenant_id, company_id, parent_location_id) REFERENCES ozeno.locations
);

CREATE TABLE ozeno.warehouses (
  tenant_id text NOT NULL, company_id text NOT NULL, id text NOT NULL CHECK (btrim(id) <> ''),
  code text NOT NULL, name text NOT NULL,
  root_location_id text NOT NULL, stock_location_id text NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  PRIMARY KEY (tenant_id, company_id, id),
  UNIQUE (tenant_id, company_id, code),
  FOREIGN KEY (tenant_id, company_id, root_location_id) REFERENCES ozeno.locations,
  FOREIGN KEY (tenant_id, company_id, stock_location_id) REFERENCES ozeno.locations
);

CREATE TABLE ozeno.sales_orders (
  tenant_id text NOT NULL, company_id text NOT NULL, id text NOT NULL CHECK (btrim(id) <> ''),
  party_id text NOT NULL, opportunity_id text,
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'), scale smallint NOT NULL CHECK (scale BETWEEN 0 AND 6),
  order_date date NOT NULL, valid_until date,
  status text NOT NULL CHECK (status IN ('draft', 'sent', 'confirmed', 'invoiced', 'cancelled')),
  invoice_id text,
  PRIMARY KEY (tenant_id, company_id, id),
  UNIQUE (tenant_id, company_id, invoice_id),
  FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES ozeno.parties,
  FOREIGN KEY (tenant_id, company_id, invoice_id) REFERENCES ozeno.invoices,
  CHECK ((status = 'invoiced') = (invoice_id IS NOT NULL))
);

CREATE TABLE ozeno.sales_order_lines (
  tenant_id text NOT NULL, company_id text NOT NULL, order_id text NOT NULL,
  line_no integer NOT NULL CHECK (line_no > 0),
  description text NOT NULL,
  quantity numeric(20,6) NOT NULL CHECK (quantity > 0),
  unit_price numeric(20,6) NOT NULL CHECK (unit_price >= 0),
  discount_bps integer NOT NULL CHECK (discount_bps BETWEEN 0 AND 10000),
  tax_rate_bps integer NOT NULL CHECK (tax_rate_bps BETWEEN 0 AND 10000),
  revenue_account_id text NOT NULL,
  PRIMARY KEY (tenant_id, company_id, order_id, line_no),
  FOREIGN KEY (tenant_id, company_id, order_id) REFERENCES ozeno.sales_orders,
  FOREIGN KEY (tenant_id, company_id, revenue_account_id) REFERENCES ozeno.accounts
);

CREATE TABLE ozeno.pipeline_stages (
  tenant_id text NOT NULL, company_id text NOT NULL, id text NOT NULL CHECK (btrim(id) <> ''),
  name text NOT NULL, sequence integer NOT NULL,
  category text NOT NULL CHECK (category IN ('open', 'won', 'lost')),
  default_probability_bps integer NOT NULL CHECK (default_probability_bps BETWEEN 0 AND 10000),
  PRIMARY KEY (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES ozeno.companies
);

CREATE TABLE ozeno.opportunities (
  tenant_id text NOT NULL, company_id text NOT NULL, id text NOT NULL CHECK (btrim(id) <> ''),
  party_id text NOT NULL, owner_id text NOT NULL, title text NOT NULL, stage_id text NOT NULL,
  expected_revenue numeric(20,6) NOT NULL CHECK (expected_revenue >= 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'), scale smallint NOT NULL CHECK (scale BETWEEN 0 AND 6),
  probability_bps integer NOT NULL CHECK (probability_bps BETWEEN 0 AND 10000),
  probability_source text NOT NULL CHECK (probability_source IN ('stage_default', 'manual', 'ai_predicted')),
  expected_close_date date, lost_reason text,
  PRIMARY KEY (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES ozeno.parties,
  FOREIGN KEY (tenant_id, company_id, stage_id) REFERENCES ozeno.pipeline_stages
);

CREATE TABLE ozeno.stage_events (
  tenant_id text NOT NULL, company_id text NOT NULL,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  opportunity_id text NOT NULL, party_id text NOT NULL,
  from_stage_id text NOT NULL, to_stage_id text NOT NULL,
  from_category text NOT NULL, to_category text NOT NULL,
  occurred_at text NOT NULL,
  PRIMARY KEY (tenant_id, company_id, seq),
  FOREIGN KEY (tenant_id, company_id, opportunity_id) REFERENCES ozeno.opportunities
);

CREATE TABLE ozeno.purchase_orders (
  tenant_id text NOT NULL, company_id text NOT NULL, id text NOT NULL CHECK (btrim(id) <> ''),
  vendor_party_id text NOT NULL,
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'), scale smallint NOT NULL CHECK (scale BETWEEN 0 AND 6),
  order_date date NOT NULL, expected_date date,
  status text NOT NULL CHECK (status IN ('rfq', 'sent', 'confirmed', 'partially_received', 'received', 'billed', 'cancelled')),
  PRIMARY KEY (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, vendor_party_id) REFERENCES ozeno.parties
);

CREATE TABLE ozeno.purchase_order_lines (
  tenant_id text NOT NULL, company_id text NOT NULL, order_id text NOT NULL, line_id text NOT NULL,
  line_no integer NOT NULL CHECK (line_no > 0),
  product_id text NOT NULL, description text NOT NULL,
  ordered_qty numeric(20,6) NOT NULL CHECK (ordered_qty > 0),
  received_qty numeric(20,6) NOT NULL DEFAULT 0 CHECK (received_qty >= 0),
  billed_qty numeric(20,6) NOT NULL DEFAULT 0 CHECK (billed_qty >= 0),
  unit_price numeric(20,6) NOT NULL CHECK (unit_price >= 0),
  tax_rate_bps integer NOT NULL CHECK (tax_rate_bps BETWEEN 0 AND 10000),
  account_id text NOT NULL,
  PRIMARY KEY (tenant_id, company_id, order_id, line_id),
  CHECK (received_qty <= ordered_qty),
  FOREIGN KEY (tenant_id, company_id, order_id) REFERENCES ozeno.purchase_orders,
  FOREIGN KEY (tenant_id, company_id, product_id) REFERENCES ozeno.products,
  FOREIGN KEY (tenant_id, company_id, account_id) REFERENCES ozeno.accounts
);

CREATE TABLE ozeno.purchase_bill_lines (
  tenant_id text NOT NULL, company_id text NOT NULL, order_id text NOT NULL, line_id text NOT NULL,
  invoice_id text NOT NULL,
  quantity numeric(20,6) NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (tenant_id, company_id, invoice_id, line_id),
  FOREIGN KEY (tenant_id, company_id, order_id, line_id) REFERENCES ozeno.purchase_order_lines,
  FOREIGN KEY (tenant_id, company_id, invoice_id) REFERENCES ozeno.invoices
);

CREATE TABLE ozeno.stock_moves (
  tenant_id text NOT NULL, company_id text NOT NULL, id text NOT NULL CHECK (btrim(id) <> ''),
  seq bigint GENERATED ALWAYS AS IDENTITY,
  product_id text NOT NULL, source_location_id text NOT NULL, dest_location_id text NOT NULL,
  quantity numeric(20,6) NOT NULL CHECK (quantity > 0),
  move_date date NOT NULL,
  lot_number text, reference text,
  entry_id text,
  purchase_order_id text, purchase_line_id text,
  PRIMARY KEY (tenant_id, company_id, id),
  UNIQUE (tenant_id, company_id, entry_id),
  CHECK (source_location_id <> dest_location_id),
  CHECK ((purchase_order_id IS NULL) = (purchase_line_id IS NULL)),
  FOREIGN KEY (tenant_id, company_id, product_id) REFERENCES ozeno.products,
  FOREIGN KEY (tenant_id, company_id, source_location_id) REFERENCES ozeno.locations,
  FOREIGN KEY (tenant_id, company_id, dest_location_id) REFERENCES ozeno.locations,
  FOREIGN KEY (tenant_id, company_id, entry_id) REFERENCES ozeno.journal_entries,
  FOREIGN KEY (tenant_id, company_id, purchase_order_id, purchase_line_id) REFERENCES ozeno.purchase_order_lines
);
CREATE INDEX stock_moves_product ON ozeno.stock_moves (tenant_id, company_id, product_id);

CREATE TABLE ozeno.stock_reservations (
  tenant_id text NOT NULL, company_id text NOT NULL, id text NOT NULL CHECK (btrim(id) <> ''),
  product_id text NOT NULL, location_id text NOT NULL,
  quantity numeric(20,6) NOT NULL CHECK (quantity > 0),
  reference_id text NOT NULL,
  status text NOT NULL CHECK (status IN ('active', 'released', 'consumed')),
  PRIMARY KEY (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, product_id) REFERENCES ozeno.products,
  FOREIGN KEY (tenant_id, company_id, location_id) REFERENCES ozeno.locations
);

-- move_id has no foreign key: a standard-cost revaluation of an empty pool reuses the layer id.
CREATE TABLE ozeno.valuation_layers (
  tenant_id text NOT NULL, company_id text NOT NULL, id text NOT NULL CHECK (btrim(id) <> ''),
  seq bigint GENERATED ALWAYS AS IDENTITY,
  product_id text NOT NULL, move_id text NOT NULL,
  remaining_qty numeric(20,6) NOT NULL CHECK (remaining_qty > 0),
  unit_cost numeric(20,6) NOT NULL CHECK (unit_cost >= 0),
  remaining_value numeric(20,6) NOT NULL CHECK (remaining_value >= 0),
  received_date date NOT NULL,
  PRIMARY KEY (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, product_id) REFERENCES ozeno.products
);
CREATE INDEX valuation_layers_product ON ozeno.valuation_layers (tenant_id, company_id, product_id);

CREATE TABLE ozeno.reorder_rules (
  tenant_id text NOT NULL, company_id text NOT NULL, id text NOT NULL CHECK (btrim(id) <> ''),
  product_id text NOT NULL, location_id text NOT NULL,
  min_qty numeric(20,6) NOT NULL CHECK (min_qty >= 0),
  max_qty numeric(20,6) NOT NULL,
  multiple_qty numeric(20,6) CHECK (multiple_qty > 0),
  preferred_vendor_party_id text,
  is_active boolean NOT NULL DEFAULT true,
  PRIMARY KEY (tenant_id, company_id, id),
  CHECK (max_qty >= min_qty),
  FOREIGN KEY (tenant_id, company_id, product_id) REFERENCES ozeno.products,
  FOREIGN KEY (tenant_id, company_id, location_id) REFERENCES ozeno.locations,
  FOREIGN KEY (tenant_id, company_id, preferred_vendor_party_id) REFERENCES ozeno.parties
);

CREATE FUNCTION ozeno.is_stocked(t text, c text, location text) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT type IN ('internal', 'transit') FROM ozeno.locations WHERE tenant_id = t AND company_id = c AND id = location
$$;

-- A move that crosses the stock boundary is valued and must carry its own journal entry.
CREATE FUNCTION ozeno.check_stock_move() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE valued boolean;
BEGIN
  valued := ozeno.is_stocked(NEW.tenant_id, NEW.company_id, NEW.source_location_id)
         <> ozeno.is_stocked(NEW.tenant_id, NEW.company_id, NEW.dest_location_id);
  IF valued <> (NEW.entry_id IS NOT NULL) THEN
    RAISE EXCEPTION 'Stock move % requires a journal entry exactly when it crosses the stock boundary', NEW.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF valued AND NOT EXISTS (
    SELECT 1 FROM ozeno.journal_entries
     WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.entry_id
       AND source_type = 'stock_move' AND source_id = NEW.id AND entry_date = NEW.move_date
  ) THEN
    RAISE EXCEPTION 'Journal entry does not belong to stock move %', NEW.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER check_stock_move BEFORE INSERT ON ozeno.stock_moves
  FOR EACH ROW EXECUTE FUNCTION ozeno.check_stock_move();

-- At commit: no negative stock, and layer quantity equals stock on hand.
CREATE FUNCTION ozeno.check_stock() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r record; on_hand numeric; layered numeric; short_location text;
BEGIN
  IF TG_OP = 'DELETE' THEN r := OLD; ELSE r := NEW; END IF;
  SELECT x.location INTO short_location FROM (
    SELECT dest_location_id AS location, quantity FROM ozeno.stock_moves
     WHERE tenant_id = r.tenant_id AND company_id = r.company_id AND product_id = r.product_id
    UNION ALL
    SELECT source_location_id, -quantity FROM ozeno.stock_moves
     WHERE tenant_id = r.tenant_id AND company_id = r.company_id AND product_id = r.product_id
  ) x
  WHERE ozeno.is_stocked(r.tenant_id, r.company_id, x.location)
  GROUP BY x.location HAVING sum(x.quantity) < 0 LIMIT 1;
  IF short_location IS NOT NULL THEN
    RAISE EXCEPTION 'Stock of % at % would be negative', r.product_id, short_location USING ERRCODE = 'check_violation';
  END IF;

  SELECT COALESCE(sum(
           quantity * (ozeno.is_stocked(tenant_id, company_id, dest_location_id)::int
                     - ozeno.is_stocked(tenant_id, company_id, source_location_id)::int)), 0)
    INTO on_hand FROM ozeno.stock_moves
   WHERE tenant_id = r.tenant_id AND company_id = r.company_id AND product_id = r.product_id;
  SELECT COALESCE(sum(remaining_qty), 0) INTO layered FROM ozeno.valuation_layers
   WHERE tenant_id = r.tenant_id AND company_id = r.company_id AND product_id = r.product_id;
  IF on_hand <> layered THEN
    RAISE EXCEPTION 'Product %: % on hand but % in valuation layers', r.product_id, on_hand, layered
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER stock_matches AFTER INSERT ON ozeno.stock_moves
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ozeno.check_stock();
CREATE CONSTRAINT TRIGGER layers_match_stock AFTER INSERT OR UPDATE OR DELETE ON ozeno.valuation_layers
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ozeno.check_stock();

-- At commit: the inventory asset account equals the value held in layers.
CREATE FUNCTION ozeno.check_inventory_value() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r record; asset text; booked numeric; layered numeric;
BEGIN
  IF TG_OP = 'DELETE' THEN r := OLD; ELSE r := NEW; END IF;
  SELECT inventory_asset_account_id INTO asset FROM ozeno.inventory_settings
   WHERE tenant_id = r.tenant_id AND company_id = r.company_id;
  IF asset IS NULL OR (TG_TABLE_NAME = 'journal_lines' AND to_jsonb(r)->>'account_id' <> asset) THEN
    RETURN NULL;
  END IF;
  SELECT COALESCE(sum(debit - credit), 0) INTO booked FROM ozeno.journal_lines
   WHERE tenant_id = r.tenant_id AND company_id = r.company_id AND account_id = asset;
  SELECT COALESCE(sum(remaining_value), 0) INTO layered FROM ozeno.valuation_layers
   WHERE tenant_id = r.tenant_id AND company_id = r.company_id;
  IF booked <> layered THEN
    RAISE EXCEPTION 'Inventory account holds % but valuation layers hold %', booked, layered
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER asset_matches_layers AFTER INSERT ON ozeno.journal_lines
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ozeno.check_inventory_value();
CREATE CONSTRAINT TRIGGER layers_match_asset AFTER INSERT OR UPDATE OR DELETE ON ozeno.valuation_layers
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ozeno.check_inventory_value();

-- At commit: received and billed quantities equal the receipts and bill lines behind them.
CREATE FUNCTION ozeno.check_purchase_progress() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE t text := NEW.tenant_id; c text := NEW.company_id; o text; l text; bad boolean;
BEGIN
  IF TG_TABLE_NAME = 'stock_moves' THEN
    o := to_jsonb(NEW)->>'purchase_order_id'; l := to_jsonb(NEW)->>'purchase_line_id';
    IF o IS NULL THEN RETURN NULL; END IF;
  ELSE
    o := to_jsonb(NEW)->>'order_id'; l := to_jsonb(NEW)->>'line_id';
  END IF;
  SELECT p.received_qty <> COALESCE((SELECT sum(m.quantity) FROM ozeno.stock_moves m
           WHERE m.tenant_id = t AND m.company_id = c AND m.purchase_order_id = o AND m.purchase_line_id = l
             AND m.product_id = p.product_id), 0)
      OR p.billed_qty <> COALESCE((SELECT sum(b.quantity) FROM ozeno.purchase_bill_lines b
           WHERE b.tenant_id = t AND b.company_id = c AND b.order_id = o AND b.line_id = l), 0)
    INTO bad FROM ozeno.purchase_order_lines p
   WHERE p.tenant_id = t AND p.company_id = c AND p.order_id = o AND p.line_id = l;
  IF bad IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'PO % line %: progress does not match receipts and bills', o, l USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER receipts_match AFTER INSERT ON ozeno.stock_moves
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ozeno.check_purchase_progress();
CREATE CONSTRAINT TRIGGER bills_match AFTER INSERT ON ozeno.purchase_bill_lines
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ozeno.check_purchase_progress();
CREATE CONSTRAINT TRIGGER progress_matches AFTER INSERT OR UPDATE ON ozeno.purchase_order_lines
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ozeno.check_purchase_progress();

CREATE FUNCTION ozeno.guard_bill_line() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM ozeno.invoices i JOIN ozeno.purchase_orders p
      ON p.tenant_id = i.tenant_id AND p.company_id = i.company_id AND p.vendor_party_id = i.party_id AND p.currency = i.currency
     WHERE i.tenant_id = NEW.tenant_id AND i.company_id = NEW.company_id AND i.id = NEW.invoice_id
       AND i.direction = 'vendor_bill' AND p.id = NEW.order_id
  ) THEN
    RAISE EXCEPTION 'Bill % does not belong to the vendor of PO %', NEW.invoice_id, NEW.order_id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER guard_bill_line BEFORE INSERT ON ozeno.purchase_bill_lines
  FOR EACH ROW EXECUTE FUNCTION ozeno.guard_bill_line();

-- Order status may only move forward, and only status (and the sales invoice link) changes after draft.
CREATE FUNCTION ozeno.guard_order() RETURNS trigger LANGUAGE plpgsql AS $$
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
      WHEN 'confirmed' THEN ARRAY['invoiced']
      ELSE ARRAY[]::text[] END
    ELSE CASE OLD.status
      WHEN 'rfq' THEN ARRAY['sent', 'confirmed', 'cancelled']
      WHEN 'sent' THEN ARRAY['confirmed', 'cancelled']
      WHEN 'confirmed' THEN ARRAY['partially_received', 'received', 'billed']
      WHEN 'partially_received' THEN ARRAY['partially_received', 'received', 'billed']
      WHEN 'received' THEN ARRAY['received', 'billed']
      ELSE ARRAY[]::text[] END
    END;
  IF NOT NEW.status = ANY (allowed) THEN
    RAISE EXCEPTION 'Order % cannot move from % to %', OLD.id, OLD.status, NEW.status USING ERRCODE = 'check_violation';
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
CREATE TRIGGER guard_sales_order BEFORE INSERT OR UPDATE ON ozeno.sales_orders
  FOR EACH ROW EXECUTE FUNCTION ozeno.guard_order('draft');
CREATE TRIGGER guard_purchase_order BEFORE INSERT OR UPDATE ON ozeno.purchase_orders
  FOR EACH ROW EXECUTE FUNCTION ozeno.guard_order('rfq');

CREATE FUNCTION ozeno.guard_order_line() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'sales_order_lines' THEN
    IF NOT EXISTS (SELECT 1 FROM ozeno.sales_orders WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id
                      AND id = to_jsonb(NEW)->>'order_id' AND status = 'draft') THEN
      RAISE EXCEPTION 'Lines can only be added to a draft order' USING ERRCODE = 'restrict_violation';
    END IF;
  ELSIF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (SELECT 1 FROM ozeno.purchase_orders WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id
                      AND id = to_jsonb(NEW)->>'order_id' AND status = 'rfq') THEN
      RAISE EXCEPTION 'Lines can only be added to an RFQ' USING ERRCODE = 'restrict_violation';
    END IF;
  ELSIF (to_jsonb(NEW)->>'received_qty')::numeric < (to_jsonb(OLD)->>'received_qty')::numeric
     OR (to_jsonb(NEW)->>'billed_qty')::numeric < (to_jsonb(OLD)->>'billed_qty')::numeric THEN
    RAISE EXCEPTION 'Received and billed quantities cannot decrease' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER guard_sales_line BEFORE INSERT ON ozeno.sales_order_lines
  FOR EACH ROW EXECUTE FUNCTION ozeno.guard_order_line();
CREATE TRIGGER guard_purchase_line BEFORE INSERT OR UPDATE ON ozeno.purchase_order_lines
  FOR EACH ROW EXECUTE FUNCTION ozeno.guard_order_line();

CREATE FUNCTION ozeno.guard_reservation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'active' THEN
    RAISE EXCEPTION 'Reservation % is already %', OLD.id, OLD.status USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER guard_reservation BEFORE UPDATE ON ozeno.stock_reservations
  FOR EACH ROW EXECUTE FUNCTION ozeno.guard_reservation();

-- A new reservation cannot exceed stock on hand less what is already reserved there.
-- Commands hold the company lock, so concurrent reservations are serialised.
CREATE FUNCTION ozeno.check_reservation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE on_hand numeric; reserved numeric;
BEGIN
  SELECT COALESCE(sum(CASE WHEN dest_location_id = NEW.location_id THEN quantity ELSE -quantity END), 0)
    INTO on_hand FROM ozeno.stock_moves
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND product_id = NEW.product_id
     AND NEW.location_id IN (source_location_id, dest_location_id);
  SELECT COALESCE(sum(quantity), 0) INTO reserved FROM ozeno.stock_reservations
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND product_id = NEW.product_id
     AND location_id = NEW.location_id AND status = 'active';
  IF NEW.status <> 'active' OR reserved + NEW.quantity > on_hand THEN
    RAISE EXCEPTION 'Cannot reserve % of % at % (on hand %, reserved %)',
      NEW.quantity, NEW.product_id, NEW.location_id, on_hand, reserved USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER check_reservation BEFORE INSERT ON ozeno.stock_reservations
  FOR EACH ROW EXECUTE FUNCTION ozeno.check_reservation();

CREATE FUNCTION ozeno.reject_location_cycle() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    WITH RECURSIVE ancestors(id, parent) AS (
      SELECT id, parent_location_id FROM ozeno.locations
       WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.parent_location_id
      UNION
      SELECT l.id, l.parent_location_id FROM ozeno.locations l JOIN ancestors a ON l.id = a.parent
       WHERE l.tenant_id = NEW.tenant_id AND l.company_id = NEW.company_id
    )
    SELECT 1 FROM ancestors WHERE id = NEW.id
  ) THEN
    RAISE EXCEPTION 'Location % cannot descend from itself', NEW.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER reject_location_cycle BEFORE UPDATE OF parent_location_id ON ozeno.locations
  FOR EACH ROW EXECUTE FUNCTION ozeno.reject_location_cycle();

DO $$
DECLARE name text;
BEGIN
  FOREACH name IN ARRAY ARRAY['stock_moves', 'stage_events', 'purchase_bill_lines', 'sales_order_lines'] LOOP
    EXECUTE format('CREATE TRIGGER immutable BEFORE UPDATE OR DELETE ON ozeno.%I FOR EACH ROW EXECUTE FUNCTION ozeno.reject_change()', name);
  END LOOP;
  FOREACH name IN ARRAY ARRAY['inventory_settings', 'products', 'locations', 'warehouses', 'sales_orders', 'sales_order_lines',
                              'pipeline_stages', 'opportunities', 'stage_events', 'purchase_orders', 'purchase_order_lines',
                              'purchase_bill_lines', 'stock_moves', 'stock_reservations', 'valuation_layers', 'reorder_rules'] LOOP
    EXECUTE format('ALTER TABLE ozeno.%I ENABLE ROW LEVEL SECURITY', name);
    EXECUTE format('ALTER TABLE ozeno.%I FORCE ROW LEVEL SECURITY', name);
    EXECUTE format('CREATE POLICY scope ON ozeno.%I USING (ozeno.in_scope(tenant_id, company_id)) WITH CHECK (ozeno.in_scope(tenant_id, company_id))', name);
    EXECUTE format('GRANT SELECT, INSERT ON ozeno.%I TO ozeno_app', name);
  END LOOP;
END
$$;

-- The inventory asset account is fixed once set: layer reconciliation depends on it.
GRANT UPDATE (stock_interim_account_id, cogs_account_id, inventory_loss_account_id, purchase_price_variance_account_id)
  ON ozeno.inventory_settings TO ozeno_app;
GRANT UPDATE (name, standard_cost, barcode, is_active) ON ozeno.products TO ozeno_app;
GRANT UPDATE (name, parent_location_id, is_active) ON ozeno.locations TO ozeno_app;
GRANT UPDATE (name, is_active) ON ozeno.warehouses TO ozeno_app;
GRANT UPDATE (status, invoice_id) ON ozeno.sales_orders TO ozeno_app;
GRANT UPDATE (name, sequence, default_probability_bps) ON ozeno.pipeline_stages TO ozeno_app;
GRANT UPDATE (party_id, owner_id, title, stage_id, expected_revenue, probability_bps, probability_source, expected_close_date, lost_reason)
  ON ozeno.opportunities TO ozeno_app;
GRANT UPDATE (status) ON ozeno.purchase_orders TO ozeno_app;
GRANT UPDATE (received_qty, billed_qty) ON ozeno.purchase_order_lines TO ozeno_app;
GRANT UPDATE (status) ON ozeno.stock_reservations TO ozeno_app;
GRANT UPDATE, DELETE ON ozeno.valuation_layers TO ozeno_app;
GRANT UPDATE (min_qty, max_qty, multiple_qty, preferred_vendor_party_id, is_active) ON ozeno.reorder_rules TO ozeno_app;
