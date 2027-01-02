-- Which accounts hold money (specs/pulse-slice2.spec.md §3). Nothing is guessed for existing companies:
-- until somebody marks an account, Ozeno says that it does not know the cash balance.
ALTER TABLE ozeno.accounts ADD COLUMN is_cash boolean NOT NULL DEFAULT false;
ALTER TABLE ozeno.accounts ADD CONSTRAINT accounts_cash_is_asset CHECK (NOT is_cash OR type = 'asset');
GRANT UPDATE (is_cash) ON ozeno.accounts TO ozeno_app;
