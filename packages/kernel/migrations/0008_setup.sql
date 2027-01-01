-- Company setup and everyday actions, part A (specs/setup.spec.md)

-- Optional: companies that exist already have neither. An action that needs one says so.
ALTER TABLE ozeno.posting_settings
  ADD COLUMN sales_account_id text,
  ADD COLUMN opening_balance_account_id text,
  ADD FOREIGN KEY (tenant_id, company_id, sales_account_id) REFERENCES ozeno.accounts,
  ADD FOREIGN KEY (tenant_id, company_id, opening_balance_account_id) REFERENCES ozeno.accounts;
GRANT UPDATE (sales_account_id, opening_balance_account_id) ON ozeno.posting_settings TO ozeno_app;

-- What a proposal is about, in words: no prices, no costs. Earlier proposals have none. The guard from
-- 0007 already refuses any later change to it.
ALTER TABLE ozeno.proposals ADD COLUMN subject text CHECK (length(subject) BETWEEN 1 AND 200);
GRANT INSERT (subject) ON ozeno.proposals TO ozeno_app;
