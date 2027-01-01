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
