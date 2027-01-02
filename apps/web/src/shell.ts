import type { WorkspaceId } from "./Menu";
import { RECORD_WORKSPACE, type RecordKind } from "./records";

/** Which pages still read the whole dashboard (specs/page-loading.spec.md section 7). The others load their own sections. */
const NEEDS_DASHBOARD: Readonly<Record<WorkspaceId, boolean>> = {
  today: false,
  approvals: true,
  accounting: false,
  sales: false,
  inventory: false,
  purchasing: false,
  contacts: false,
  reports: false,
  settings: false,
  agents: false,
  members: false,
};

export const needsDashboard = (page: WorkspaceId): boolean => NEEDS_DASHBOARD[page];

/**
 * What opening a record does. Its page loads the record itself, so no dashboard load is started for it:
 * `readsDashboard` says that the page it is on reads the dashboard anyway, as Approvals does.
 */
export function openingRecord(kind: RecordKind, active: WorkspaceId): { readonly page: WorkspaceId; readonly startsAgain: boolean; readonly readsDashboard: boolean } {
  const page = RECORD_WORKSPACE[kind];
  // A page that is already on screen stays as it is, so its lists keep their search and rows for the way back.
  return { page, startsAgain: page !== active, readsDashboard: needsDashboard(page) };
}
