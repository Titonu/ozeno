/** Raised by CRM PG loaders for rows that are missing from the caller's scope. */
export class CrmStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CrmStoreError";
  }
}
