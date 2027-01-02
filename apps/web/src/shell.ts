import type { ProposalsResponse } from "./api";
import type { WorkspaceId } from "./Menu";
import { RECORD_WORKSPACE, type RecordKind } from "./records";

/** What opening a record does: which page it is on, which loads the record itself, and whether that page starts again. */
export function openingRecord(kind: RecordKind, active: WorkspaceId): { readonly page: WorkspaceId; readonly startsAgain: boolean } {
  const page = RECORD_WORKSPACE[kind];
  // A page that is already on screen stays as it is, so its lists keep their search and rows for the way back.
  return { page, startsAgain: page !== active };
}

/** The proposals as the shell holds them. They load apart from the pages, and can fail apart from them. */
export interface ProposalsState {
  /** The list from the last load that worked. Null when none did. */
  readonly list: ProposalsResponse | null;
  /** Set while the latest load did not work, and cleared by one that does. */
  readonly failure: { readonly error: unknown } | null;
}

export const NO_PROPOSALS: ProposalsState = { list: null, failure: null };

/** How many wait, as the menu says it: "2", or "50+" when there may be more. Empty for none, and when it is not known. */
export function waitingCount(list: ProposalsResponse | null): string {
  const waiting = list?.proposals.filter((proposal) => proposal.status === "pending").length ?? 0;
  return waiting === 0 ? "" : `${waiting}${list?.more === true && waiting === list.proposals.length ? "+" : ""}`;
}
