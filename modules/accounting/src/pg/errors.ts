/** Domain error for subledger commands; module errors from pure functions pass through unchanged. */
export class SubledgerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SubledgerError";
  }
}

/** Functional-currency postings only: foreign invoices must use the foreign-currency commands. */
export class FunctionalCurrencyOnlyError extends SubledgerError {
  constructor(message: string) {
    super(message);
    this.name = "FunctionalCurrencyOnlyError";
  }
}

export class ControlAccountLockedError extends SubledgerError {
  constructor(message = "Receivable and payable control accounts cannot be changed once set") {
    super(message);
    this.name = "ControlAccountLockedError";
  }
}
