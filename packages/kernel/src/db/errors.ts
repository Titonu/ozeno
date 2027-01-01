/** A row that does not exist in the caller's (tenant, company) scope. Mapped to HTTP 404. */
export class RecordNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RecordNotFoundError";
  }
}

/** The (tenant, company) scope has no provisioned company. Mapped to HTTP 403. */
export class WorkspaceNotFoundError extends Error {
  constructor(message = "Company is not provisioned for this scope") {
    super(message);
    this.name = "WorkspaceNotFoundError";
  }
}

/** Drizzle adds one wrapper; the small bound keeps a cyclic cause chain from looping. */
const MAX_CAUSE_DEPTH = 5;
const SQLSTATE_REGEX = /^[0-9A-Z]{5}$/;

/** PostgreSQL SQLSTATE of a driver error, also when Drizzle has wrapped it and put it on `cause`. */
export function sqlstateOf(error: unknown): string | undefined {
  let current = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && typeof current === "object" && current !== null; depth++) {
    if ("code" in current && typeof current.code === "string" && SQLSTATE_REGEX.test(current.code)) {
      return current.code;
    }
    current = "cause" in current ? current.cause : undefined;
  }
  return undefined;
}
