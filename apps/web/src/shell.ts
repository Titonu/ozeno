import type { WorkspaceId } from "./Menu";

/** Which pages still read the whole dashboard (specs/page-loading.spec.md section 7). The others load their own sections. */
const NEEDS_DASHBOARD: Readonly<Record<WorkspaceId, boolean>> = {
  today: false,
  approvals: true,
  accounting: false,
  sales: true,
  inventory: true,
  purchasing: true,
  contacts: false,
  reports: false,
  settings: false,
  agents: false,
  members: false,
};

export const needsDashboard = (page: WorkspaceId): boolean => NEEDS_DASHBOARD[page];
