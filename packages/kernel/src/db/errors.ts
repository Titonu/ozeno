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

/** True when a row with this id is already there: the same create was sent twice. */
export function isDuplicateId(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && typeof current === "object" && current !== null; depth++) {
    if ("constraint" in current && typeof current.constraint === "string") {
      return sqlstateOf(current) === "23505" && current.constraint.endsWith("_pkey");
    }
    current = "cause" in current ? current.cause : undefined;
  }
  return false;
}

/** One input field is the reason for a refusal, such as a code that is already taken. Mapped to HTTP 409. */
export class FieldConflictError extends Error {
  readonly field: string;

  constructor(field: string, message: string) {
    super(message);
    this.name = "FieldConflictError";
    this.field = field;
  }
}

/** A contact, account or product that was made inactive and cannot be used on anything new. Mapped to HTTP 409. */
export class InactiveRecordError extends Error {
  constructor(what: string, name: string) {
    super(`The ${what} "${name}" is inactive. Make it active again, or choose another`);
    this.name = "InactiveRecordError";
  }
}
