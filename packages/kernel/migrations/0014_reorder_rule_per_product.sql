-- One stock rule for a product at a location (specs/reorder-rules.spec.md §9). No route or screen could
-- write one before, so there is nothing to merge. If two exist, this stops and changes nothing.
ALTER TABLE ozeno.reorder_rules
  ADD CONSTRAINT reorder_rules_one_per_place UNIQUE (tenant_id, company_id, product_id, location_id);
