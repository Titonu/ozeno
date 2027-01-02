-- The invoices list goes by date, then by number, newest first (specs/page-loading.spec.md §3). A draft has
-- no number yet and comes after the numbered documents of its day. This index replaces the one by date and id.

CREATE INDEX invoices_order ON ozeno.invoices (tenant_id, company_id, issue_date, (COALESCE(number, 0)), id);
DROP INDEX ozeno.invoices_date;
