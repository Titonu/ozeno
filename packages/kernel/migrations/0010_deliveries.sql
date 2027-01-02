-- Selling stock (specs/setup.spec.md §4, §8)

-- A line that names a product is delivered from stock. Older lines name none and need no delivery.
ALTER TABLE ozeno.sales_order_lines
  ADD COLUMN product_id text,
  ADD COLUMN delivered_qty numeric(20,6) NOT NULL DEFAULT 0,
  ADD CHECK (delivered_qty BETWEEN 0 AND quantity),
  ADD CHECK (product_id IS NOT NULL OR delivered_qty = 0),
  ADD FOREIGN KEY (tenant_id, company_id, product_id) REFERENCES ozeno.products;

ALTER TABLE ozeno.stock_moves
  ADD COLUMN sales_order_id text,
  ADD COLUMN sales_line_no integer,
  ADD CHECK ((sales_order_id IS NULL) = (sales_line_no IS NULL)),
  ADD CHECK (sales_order_id IS NULL OR purchase_order_id IS NULL),
  ADD FOREIGN KEY (tenant_id, company_id, sales_order_id, sales_line_no) REFERENCES ozeno.sales_order_lines;
CREATE INDEX stock_moves_sale ON ozeno.stock_moves (tenant_id, company_id, sales_order_id, sales_line_no)
  WHERE sales_order_id IS NOT NULL;

-- Lines stay as they were entered. Only the delivered quantity moves, and only up.
DROP TRIGGER immutable ON ozeno.sales_order_lines;
CREATE TRIGGER immutable BEFORE DELETE ON ozeno.sales_order_lines
  FOR EACH ROW EXECUTE FUNCTION ozeno.reject_change();
CREATE FUNCTION ozeno.guard_delivery() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF to_jsonb(NEW) - 'delivered_qty' <> to_jsonb(OLD) - 'delivered_qty' THEN
    RAISE EXCEPTION 'Only the delivered quantity of a sales line can change' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.delivered_qty < OLD.delivered_qty THEN
    RAISE EXCEPTION 'The delivered quantity cannot decrease' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM ozeno.sales_orders WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id
                    AND id = NEW.order_id AND status IN ('confirmed', 'invoiced')) THEN
    RAISE EXCEPTION 'Only a confirmed order can be delivered' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER guard_delivery BEFORE UPDATE ON ozeno.sales_order_lines
  FOR EACH ROW EXECUTE FUNCTION ozeno.guard_delivery();
GRANT UPDATE (delivered_qty) ON ozeno.sales_order_lines TO ozeno_app;

-- At commit: the delivered quantity equals the moves behind it, each of this product and to a customer.
CREATE FUNCTION ozeno.check_deliveries() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE o text; l integer; bad boolean;
BEGIN
  IF TG_TABLE_NAME = 'stock_moves' THEN
    o := to_jsonb(NEW)->>'sales_order_id'; l := to_jsonb(NEW)->>'sales_line_no';
  ELSE
    o := to_jsonb(NEW)->>'order_id'; l := to_jsonb(NEW)->>'line_no';
  END IF;
  SELECT s.delivered_qty <> COALESCE(sum(m.quantity), 0)
      OR COALESCE(bool_or(m.product_id <> s.product_id OR d.type <> 'customer'), false)
    INTO bad
    FROM ozeno.sales_order_lines s
    LEFT JOIN ozeno.stock_moves m ON m.tenant_id = s.tenant_id AND m.company_id = s.company_id
                                 AND m.sales_order_id = s.order_id AND m.sales_line_no = s.line_no
    LEFT JOIN ozeno.locations d ON d.tenant_id = m.tenant_id AND d.company_id = m.company_id AND d.id = m.dest_location_id
   WHERE s.tenant_id = NEW.tenant_id AND s.company_id = NEW.company_id AND s.order_id = o AND s.line_no = l
   GROUP BY s.delivered_qty;
  IF bad IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'SO % line %: the delivered quantity does not match its stock moves', o, l USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER deliveries_match AFTER INSERT ON ozeno.stock_moves
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.sales_order_id IS NOT NULL) EXECUTE FUNCTION ozeno.check_deliveries();
CREATE CONSTRAINT TRIGGER delivered_matches AFTER INSERT OR UPDATE ON ozeno.sales_order_lines
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ozeno.check_deliveries();

CREATE FUNCTION ozeno.keep_delivered_order() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM ozeno.sales_order_lines
              WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND order_id = NEW.id AND delivered_qty > 0) THEN
    RAISE EXCEPTION 'Order % has deliveries and cannot be cancelled', NEW.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER keep_delivered_order BEFORE UPDATE OF status ON ozeno.sales_orders
  FOR EACH ROW WHEN (NEW.status = 'cancelled') EXECUTE FUNCTION ozeno.keep_delivered_order();
