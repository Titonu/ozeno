-- Indexes for the lists agents page through (specs/mcp-server.spec.md §4, §8). Documents, products and
-- accounts already have one, on their number or code.

CREATE INDEX parties_name ON ozeno.parties (tenant_id, company_id, name, id);
CREATE INDEX opportunities_title ON ozeno.opportunities (tenant_id, company_id, title, id);
CREATE INDEX invoices_date ON ozeno.invoices (tenant_id, company_id, issue_date, id);
-- What is reserved is added up for each product and place on the page.
CREATE INDEX stock_reservations_active ON ozeno.stock_reservations (tenant_id, company_id, product_id) WHERE status = 'active';
