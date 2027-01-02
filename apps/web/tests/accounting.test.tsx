import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  ApiError,
  type AuditLogRowDto,
  type EntryAboutDto,
  type EntryRecordDto,
  type InvoiceRecordDto,
  type InvoicesQuery,
  type ListedEntryDto,
  type ListedInvoiceDto,
  type AuditCheckDto,
  type TrialBalanceDto,
  type WorkspaceDto,
} from "../src/api";
import { checkAt, createAuditCheck, type AuditCheck, type HeldCheck } from "../src/auditCheck";
import { aboutWords } from "../src/documents";
import { emptyList, type ListState, type Loaded } from "../src/loading";
import { WORKSPACES } from "../src/Menu";
import { Accounting, AuditLogView, InvoicesView, JournalView, TrialBalanceSection, invoicesQuery } from "../src/screens/Accounting";
import { RecordView } from "../src/screens/LoadedRecord";
import { BillForm, EntryPage, InvoicePage, JournalForm } from "../src/screens/AccountingForms";
import { needsDashboard, openingRecord } from "../src/shell";

const none = () => undefined;
const saved = async () => undefined;
const html = (element: ReactElement) => renderToStaticMarkup(element);
const words = (shown: string) => shown.replaceAll(/<[^>]*>/g, " ").replaceAll(/\s+/g, " ");

const money = { minorUnits: "123456", currency: "USD", scale: 2 };
const workspace: WorkspaceDto = { tenantId: "t", companyId: "c", role: "owner", currency: "USD", scale: 2, needsSetup: false, accounts: [{ id: "id-rent", code: "6000", name: "Rent", type: "expense", isActive: true, isCash: false }], tooLong: [] };
const { accounts: _accounts, ...withoutAccounts } = workspace;
const tooLong: WorkspaceDto = { ...withoutAccounts, tooLong: ["accounts"] };

const ready = <T,>(value: T): Loaded<T> => ({ status: "ready", value, reloading: false });
const listOf = <Row, Query>(query: Query, rows: readonly Row[], more: Partial<ListState<Row, Query>> = {}): ListState<Row, Query> => ({ ...emptyList<Row, Query>(query, false), rows, loaded: true, ...more });
const error = new ApiError("The server did not answer", 500);
const failedFirst = <Row, Query>(query: Query): ListState<Row, Query> => listOf<Row, Query>(query, [], { loaded: false, failed: { during: "load", error } });
const failedMore = <Row, Query>(query: Query, rows: readonly Row[]): ListState<Row, Query> => listOf(query, rows, { hasMore: true, failed: { during: "more", error } });

const invoice: ListedInvoiceDto = { id: "id-inv", number: "12", direction: "customer_invoice", partyId: "id-party", contact: "Acme", issueDate: "2026-07-01", status: "posted", total: money, unpaid: money };
const entry: ListedEntryDto = { id: "id-entry", number: "7", entryDate: "2026-07-02", about: { kind: "memo", text: "Bank fee" }, amount: money };
const event: AuditLogRowDto = { seq: 3, entity: "invoice", recordId: "id-inv", name: "Invoice 12", action: "post", actorId: "owner@example.test", hash: "sha256:abcdef", prevHash: "", createdAt: "2026-07-02T00:00:00Z" };

const invoices = (state: ListState<ListedInvoiceDto, InvoicesQuery>) => (
  <InvoicesView state={state} search="" direction="all" status="" currency="USD" mayAdd onSearch={none} onDirection={none} onStatus={none} onNew={none} onOpen={none} onMore={none} onRetry={none} />
);
const journal = (state: ListState<ListedEntryDto, { readonly search?: string }>) => <JournalView state={state} search="" currency="USD" mayAdd onSearch={none} onNew={none} onOpen={none} onMore={none} onRetry={none} />;
const auditLog = (state: ListState<AuditLogRowDto, Readonly<Record<string, never>>>, check: AuditCheck = { status: "unchecked" }) => <AuditLogView state={state} check={check} onCheck={none} onMore={none} onRetry={none} />;

describe("the sections of Accounting", () => {
  const sections = [
    { name: "invoices and bills", draw: (state: ListState<never, object>) => invoices(state), empty: "No invoices or bills yet.", narrowed: "No invoices or bills match.", row: invoice },
    { name: "journal", draw: (state: ListState<never, object>) => journal(state), empty: "Nothing is posted yet.", narrowed: "No entries match.", row: entry },
    { name: "audit log", draw: (state: ListState<never, object>) => auditLog(state as never), empty: "Nothing is recorded yet.", narrowed: null, row: event },
  ];

  it.each(sections)("$name: loading, empty, rows and Show more", ({ draw, empty, narrowed, row }) => {
    const rows = [row as never];
    const loading = html(draw(emptyList<never, object>({}, true)));
    expect(loading).toContain("Loading…");
    expect(loading).not.toMatch(/<table|Show more|Try again/);
    expect(html(draw(listOf({}, [])))).toContain(empty);
    if (narrowed !== null) {
      expect(html(draw(listOf({ search: "q" }, [])))).toContain(narrowed);
    }
    const shown = html(draw(listOf({}, rows)));
    expect(shown).toContain("<table");
    expect(shown).not.toMatch(/Show more|Loading…|Try again/);
    expect(html(draw(listOf({}, rows, { hasMore: true })))).toContain("Show more");
    expect(html(draw(listOf({}, rows, { hasMore: true, loadingMore: true })))).toMatch(/disabled=""[^>]*>Loading…/);
  });

  it.each(sections)("I-LOAD-12: $name offers Try again after a failure", ({ draw, row }) => {
    const first = html(draw(failedFirst({})));
    expect(first).toMatch(/could not be loaded.*The server did not answer.*Try again/s);
    expect(first).not.toMatch(/<table|Loading|Show more/);
    const more = html(draw(failedMore({}, [row as never])));
    expect(more).toMatch(/<table.*could not be loaded.*Try again/s);
    expect(more).not.toContain("Show more");
  });

  it("I-LOAD-12: one that fails leaves the others with their rows", () => {
    const page = html(
      <>
        <TrialBalanceSection balance={{ status: "failed", error }} workspace={workspace} onRetry={none} />
        {invoices(listOf({}, [invoice]))}
        {journal(listOf({}, [entry]))}
      </>,
    );
    expect(page.match(/Try again/g)).toHaveLength(1);
    expect(page).toContain("Invoice 12");
    expect(page).toContain("Bank fee");
  });

  it("asks for all four at once, and claims nothing before they answer", () => {
    const page = html(<Accounting workspace={workspace} version={0} can={() => true} onSaved={saved} openRecord={none} mayOpenRecord={() => true} />);
    expect(page.match(/Loading…/g)).toHaveLength(4);
    expect(page).toContain("Not checked yet");
    expect(page).not.toMatch(/Verified|--posted|Balanced/);
  });

  it("offers no new bill or entry before setup", () => {
    const page = html(<Accounting workspace={{ ...workspace, needsSetup: true }} version={0} can={() => true} onSaved={saved} openRecord={none} mayOpenRecord={() => true} />);
    expect(page).not.toMatch(/New bill|New entry/);
  });
});

describe("the trial balance section", () => {
  const balance: TrialBalanceDto = { totalDebits: "500000", totalCredits: "500000", isBalanced: true, accounts: [{ accountId: "id-rent", debitTotal: "500000", creditTotal: "0", netDebitMinusCredit: "500000" }] };
  const section = (loaded: Loaded<TrialBalanceDto>, given: WorkspaceDto = workspace) => html(<TrialBalanceSection balance={loaded} workspace={given} onRetry={none} />);

  it("loads, fails and shows the accounts by name", () => {
    expect(section({ status: "loading" })).toContain("Loading…");
    expect(section({ status: "failed", error })).toMatch(/The trial balance could not be loaded.*Try again/s);
    expect(section(ready(balance))).toMatch(/Balanced at 5,000\.00.*6000 Rent/s);
  });

  it("shows the totals only, and says why, when there are too many accounts to list", () => {
    const shown = section(ready(balance), tooLong);
    expect(shown).toContain("There are more than 2,000 accounts, so they cannot be listed here.");
    expect(words(shown)).toContain("Debit, USD 5,000.00");
    expect(shown).not.toMatch(/<table|id-rent|Unknown account/);
  });
});

describe("the invoices list", () => {
  it("offers All, Invoices or Bills, and each status in its word", () => {
    const shown = html(invoices(listOf({}, [invoice])));
    expect(words(shown)).toMatch(/All Invoices Bills/);
    expect([...shown.matchAll(/<option value="([^"]*)"[^>]*>([^<]*)<\/option>/g)].map(([, value, word]) => [value, word])).toEqual([
      ["", "All"],
      ["draft", "Draft"],
      ["posted", "Posted"],
      ["partially_paid", "Partly paid"],
      ["paid", "Paid"],
      ["voided", "Void"],
    ]);
  });

  it("shows the name from the row, marks what is posted, keeps the server's order and shows no id", () => {
    const older: ListedInvoiceDto = { ...invoice, id: "id-old", number: "13", contact: "Zed", issueDate: "2026-08-01", status: "voided" };
    const shown = html(invoices(listOf({}, [invoice, older])));
    expect(shown.indexOf("Acme")).toBeLessThan(shown.indexOf("Zed"));
    expect(shown.match(/oz-state--posted/g)).toHaveLength(1);
    expect(words(shown)).not.toMatch(/id-inv|id-old|id-party/);
  });
});

describe("the invoices list's amounts", () => {
  it("are headed with the company's currency, also when there is no row", () => {
    for (const rows of [[], [invoice]]) {
      const shown = html(invoices(listOf({}, rows)));
      expect(shown).toMatch(/>Total, USD<\/th>.*>Left to pay, USD<\/th>/);
    }
  });

  it("carry their own code when it differs", () => {
    const euro = { ...money, currency: "EUR" };
    const shown = html(invoices(listOf({}, [{ ...invoice, total: euro, unpaid: euro }])));
    expect(shown.match(/>EUR 1,234\.56<\/td>/g)).toHaveLength(2);
    expect(shown).toContain(">Total, USD</th>");
    expect(html(invoices(listOf({}, [invoice])))).toContain(">1,234.56</td>");
  });

  it("are asked for with the search, the direction and the status of the fields", () => {
    expect(invoicesQuery("", "all", "")).toEqual({});
    expect(invoicesQuery("  ", "all", "")).toEqual({});
    expect(invoicesQuery(" acme ", "vendor_bill", "partially_paid")).toEqual({ search: "acme", direction: "vendor_bill", status: "partially_paid" });
    expect(invoicesQuery("", "customer_invoice", "")).toEqual({ direction: "customer_invoice" });
    expect(invoicesQuery("", "all", "voided")).toEqual({ status: "voided" });
  });
});

describe("the journal list", () => {
  it("shows the amount the server added up, with its own currency when it differs", () => {
    expect(html(journal(listOf({}, [entry])))).toContain(">1,234.56</td>");
    expect(html(journal(listOf({}, [{ ...entry, amount: { ...money, currency: "EUR" } }])))).toContain("EUR 1,234.56");
  });

  it.each<[EntryAboutDto, string]>([
    [{ kind: "reverses", number: "4" }, "Reverses entry 4"],
    [{ kind: "memo", text: "Bank fee" }, "Bank fee"],
    [{ kind: "invoice", direction: "customer_invoice", number: "12" }, "Invoice 12"],
    [{ kind: "payment", direction: "customer_invoice", number: "12" }, "Payment of invoice 12"],
    [{ kind: "payment", direction: "vendor_bill" }, "Payment of bill draft"],
    [{ kind: "source", sourceType: "journal" }, "Journal entry"],
    [{ kind: "source", sourceType: "stock_move" }, "Stock movement"],
    [{ kind: "source", sourceType: "opening_stock" }, "Opening stock"],
    [{ kind: "source", sourceType: "bank_import" }, "Bank import"],
  ])("words %o as %s", (about, expected) => {
    expect(aboutWords(about)).toBe(expected);
    expect(html(journal(listOf({}, [{ ...entry, about }])))).toContain(`>${expected}</td>`);
  });
});

describe("I-LOAD-12: the audit log claims only what a check showed", () => {
  const rows = listOf<AuditLogRowDto, Readonly<Record<string, never>>>({}, [event]);
  const at = new Date(2027, 0, 2, 9, 14);
  const shown = (check: AuditCheck) => html(auditLog(rows, check));

  it("says Not checked yet, then Checking", () => {
    expect(shown({ status: "unchecked" })).toContain("Not checked yet");
    expect(shown({ status: "checking" })).toMatch(/disabled=""[^>]*>Check the log.*Checking…/s);
    for (const check of [{ status: "unchecked" }, { status: "checking" }] as const) {
      expect(shown(check)).not.toMatch(/Verified|--posted|Posted/);
    }
  });

  it("shows the seal after a check that passed, with the entry and the time", () => {
    const passed = shown({ status: "answered", result: { valid: true, checkedUpTo: 1234 }, at });
    expect(passed).toContain("oz-state--posted");
    expect(words(passed)).toContain("Verified up to entry 1,234 at 09:14");
  });

  it("says that an entry was changed, and where the check stopped", () => {
    const failed = shown({ status: "answered", result: { valid: false, checkedUpTo: 1200 }, at });
    expect(failed).toContain("oz-state--stopped");
    expect(words(failed)).toContain("An entry was changed or removed The check stopped at entry 1,200.");
    expect(failed).not.toMatch(/Verified|--posted/);
  });

  it("offers Try again when the check itself fails", () => {
    const failed = shown({ status: "failed", error });
    expect(failed).toMatch(/The log could not be checked.*Try again/s);
    expect(failed).not.toMatch(/Verified|--posted/);
  });

  it("names the record, and falls back to what it has", () => {
    expect(shown({ status: "unchecked" })).toContain(">Invoice 12</td>");
    const { name: _name, ...unnamed } = event;
    expect(html(auditLog(listOf({}, [unnamed])))).toContain(">id-inv</td>");
  });
});

describe("I-LOAD-12: checking the log", () => {
  const rows = listOf<AuditLogRowDto, Readonly<Record<string, never>>>({}, [event]);
  const at = new Date(2027, 0, 2, 9, 14);

  /** Each check stays open until the test answers it. */
  function checking() {
    const asked: { readonly answer: (result: AuditCheckDto) => void; readonly fail: (error: unknown) => void }[] = [];
    let held: HeldCheck | null = null;
    const check = createAuditCheck(
      () => new Promise<AuditCheckDto>((answer, fail) => asked.push({ answer, fail })),
      (next) => (held = next),
      () => at,
    );
    return { check, asked, shown: (version: number) => html(auditLog(rows, checkAt(held, version))) };
  }
  const settled = () => new Promise((resolve) => setTimeout(resolve));

  it("says Verified only after a check that passed", async () => {
    const { check, asked, shown } = checking();
    expect(shown(0)).toContain("Not checked yet");
    check.run(0);
    expect(shown(0)).toContain("Checking…");
    expect(shown(0)).not.toContain("Verified");
    asked[0]!.answer({ valid: true, checkedUpTo: 12 });
    await settled();
    expect(words(shown(0))).toContain("Verified up to entry 12 at 09:14");
    // Checking again takes the earlier result away until the new one is there.
    check.run(0);
    expect(shown(0)).not.toContain("Verified");
    asked[1]!.answer({ valid: false, checkedUpTo: 9 });
    await settled();
    expect(shown(0)).toContain("An entry was changed or removed");
    expect(shown(0)).not.toContain("Verified");
    check.run(0);
    asked[2]!.fail(error);
    await settled();
    expect(shown(0)).toContain("The log could not be checked");
    expect(shown(0)).not.toContain("Verified");
  });

  it("does not show a result from before a save after it", async () => {
    const { check, asked, shown } = checking();
    check.run(0);
    asked[0]!.answer({ valid: true, checkedUpTo: 12 });
    await settled();
    expect(shown(1)).toContain("Not checked yet");
    expect(shown(1)).not.toContain("Verified");
    // Also when the answer arrives after the save.
    check.run(1);
    asked[1]!.answer({ valid: true, checkedUpTo: 13 });
    await settled();
    expect(shown(2)).toContain("Not checked yet");
    expect(shown(2)).not.toContain("Verified");
  });

  it("never lets a late answer replace a newer one", async () => {
    const { check, asked, shown } = checking();
    check.run(0);
    check.run(1);
    asked[1]!.answer({ valid: false, checkedUpTo: 20 });
    await settled();
    asked[0]!.answer({ valid: true, checkedUpTo: 12 });
    await settled();
    expect(shown(1)).toContain("An entry was changed or removed");
    expect(shown(1)).not.toContain("Verified");
    expect(shown(0)).not.toContain("Verified");
  });

  it("reports nothing once the page is left", async () => {
    const { check, asked, shown } = checking();
    check.run(0);
    check.dispose();
    asked[0]!.answer({ valid: true, checkedUpTo: 12 });
    await settled();
    expect(shown(0)).not.toContain("Verified");
  });
});

describe("one record", () => {
  const view = (state: Loaded<string>) => html(<RecordView page="Accounting" state={state} onRetry={none} onClose={none}>{(value) => <p>{value}</p>}</RecordView>);

  it("loads, shows the record, and says when it is gone", () => {
    expect(view({ status: "loading" })).toMatch(/Back to accounting.*Loading…/s);
    expect(view(ready("the record"))).toBe("<p>the record</p>");
    const gone = view({ status: "failed", error: new ApiError("Not found", 404) });
    expect(gone).toMatch(/Back to accounting.*This record is no longer available\./s);
    expect(gone).not.toMatch(/Try again|Not found/);
  });

  it("offers Try again for any other failure", () => {
    const failed = view({ status: "failed", error });
    expect(failed).toMatch(/Back to accounting.*This record could not be loaded.*Try again/s);
    expect(failed).not.toContain("no longer available");
  });

  const record: InvoiceRecordDto = {
    id: "id-inv",
    number: "12",
    direction: "customer_invoice",
    partyId: "id-party",
    contact: "Acme",
    currency: "USD",
    scale: 2,
    issueDate: "2026-07-01",
    status: "partially_paid",
    lines: [{ description: "Work", quantity: "1", unitPrice: money, discountBps: 0, taxRateBps: 0, net: money, revenueOrExpenseAccountId: "id-sales", account: "4000 Sales" }],
    settlements: [{ entryId: "id-pay", date: "2026-07-03", amount: money, isRecorded: true }],
    amountPaid: money,
    total: money,
    unpaid: money,
    isMatched: false,
  };

  it("takes the contact and the line's account from the record", () => {
    const shown = html(<InvoicePage invoice={record} workspace={workspace} version={0} can={() => true} onSaved={saved} onClose={none} openRecord={none} mayOpenRecord={() => true} />);
    expect(shown).toMatch(/Invoice 12, Acme.*4000 Sales.*Reverse/s);
    expect(words(shown)).not.toMatch(/id-inv|id-party|id-sales|id-pay/);
  });

  it("names the entry that reversed one, and what it is about", () => {
    const line = { accountId: "id-rent", account: "6000 Rent", debit: money, credit: { ...money, minorUnits: "0" } };
    const posted: EntryRecordDto = { id: "id-entry", number: "7", sourceType: "journal", sourceId: "id-src", currency: "USD", entryDate: "2026-07-02", postedAt: "2026-07-02T00:00:00Z", status: "posted", about: { kind: "memo", text: "Bank fee" }, reversedBy: "9", lines: [line] };
    const shown = html(<EntryPage entry={posted} onClose={none} />);
    expect(words(shown)).toMatch(/Entry 7, Bank fee.*Reversed by Entry 9.*6000 Rent/);
    expect(words(shown)).not.toMatch(/id-entry|id-rent|id-src/);
  });
});

describe("the forms", () => {
  it("choose the supplier by typing, and list accounts from the workspace", () => {
    const shown = html(<BillForm workspace={workspace} onSaved={saved} onClose={none} />);
    expect(shown).toContain('role="combobox"');
    expect(shown).toContain("6000 Rent");
  });

  it("say that accounts cannot be listed, in place of an empty choice", () => {
    for (const form of [<BillForm workspace={tooLong} onSaved={saved} onClose={none} />, <JournalForm workspace={tooLong} onSaved={saved} onClose={none} />]) {
      const shown = html(form);
      expect(shown).toContain("There are more than 2,000 accounts");
      expect(shown).not.toMatch(/<select|<form|type="submit"/);
    }
  });
});

it("I-LOAD-11: Accounting asks for no dashboard, on its list or on a record", () => {
  expect(WORKSPACES.filter(({ id }) => needsDashboard(id)).map(({ id }) => id)).toEqual(["approvals"]);
  for (const kind of ["invoice", "journal_entry"] as const) {
    expect(openingRecord(kind, "today")).toEqual({ page: "accounting", startsAgain: true, readsDashboard: false });
    // From a record on the same page, the page is not started again.
    expect(openingRecord(kind, "accounting")).toEqual({ page: "accounting", startsAgain: false, readsDashboard: false });
  }
});
