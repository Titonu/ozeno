-- The pre-foundation snapshot store and unenforced ledger (specs/foundation.spec.md §1). No data is migrated.
DROP TABLE IF EXISTS
  public.kernel_journal_lines,
  public.kernel_journal_entries,
  public.kernel_agent_proposals,
  public.kernel_records,
  public.workspace_snapshots;
