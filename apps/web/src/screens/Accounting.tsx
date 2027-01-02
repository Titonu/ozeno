import { useEffect, useRef, useState, type ReactNode } from "react";
import { formatAmount, formatMinorUnits } from "@ozeno/zenui";
import {
  ApiError,
  checkAuditLog,
  fetchAuditLog,
  fetchEntry,
  fetchInvoice,
  fetchInvoices,
  fetchJournal,
  fetchTrialBalance,
  type AuditLogRowDto,
  type InvoiceDto,
  type InvoicesQuery,
  type ListedEntryDto,
  type ListedInvoiceDto,
  type MoneyDto,
  type TrialBalanceDto,
  type WorkspaceDto,
} from "../api";
import { checkAt, createAuditCheck, type AuditCheck, type HeldCheck } from "../auditCheck";
import { aboutWords, entryName, invoiceName } from "../documents";
import { errorText, UNREACHABLE } from "../errors";
import type { ListState, Loaded } from "../loading";
import type { RecordTarget } from "../records";
import { inWords, statusOf } from "../status";
import { useList, useLoaded } from "../useLoading";
import { Button } from "../ui/Button";
import { Choice } from "../ui/Choice";
import { Field } from "../ui/Field";
import { LedgerTable } from "../ui/LedgerTable";
import { Notice } from "../ui/Notice";
import { StateMark } from "../ui/StateMark";
import { BillForm, EntryPage, InvoicePage, JournalForm } from "./AccountingForms";
import type { MovedProps, RecordLinks } from "./shared";
import { TrialBalance } from "./TrialBalance";

type Page = "new-bill" | "new-entry" | { readonly invoice: string } | { readonly entry: string };

const pageFor = (target: RecordTarget | undefined): Page | null =>
  target?.kind === "invoice" ? { invoice: target.id } : target?.kind === "journal_entry" ? { entry: target.id } : null;

const DIRECTIONS = { all: "All", customer_invoice: "Invoices", vendor_bill: "Bills" } as const;
type Direction = keyof typeof DIRECTIONS;

/** What the invoices list is asked for, from its fields. A field left as it was is not sent. */
export function invoicesQuery(search: string, direction: Direction, status: string): InvoicesQuery {
  const typed = search.trim();
  return { ...(typed === "" ? {} : { search: typed }), ...(direction === "all" ? {} : { direction }), ...(status === "" ? {} : { status }) };
}

const STATUSES: readonly string[] = ["draft", "posted", "partially_paid", "paid", "voided"];

type AccountingProps = MovedProps & RecordLinks;

export function Accounting({ workspace, version, can, onSaved, openRecord, mayOpenRecord, target, onRecordShown }: AccountingProps) {
  const [page, setPage] = useState<Page | null>(() => pageFor(target));
  // A link on a record opens another one here, without starting the page again.
  const [seenTarget, setSeenTarget] = useState(target);
  if (target !== seenTarget) {
    setSeenTarget(target);
    const next = pageFor(target);
    if (next !== null) {
      setPage(next);
    }
  }
  const [search, setSearch] = useState("");
  const [direction, setDirection] = useState<Direction>("all");
  const [status, setStatus] = useState("");
  const [journalSearch, setJournalSearch] = useState("");
  // A check is asked for by a person, so its result is kept while a record or a form is on screen.
  const check = useAuditCheck(version);

  const close = () => setPage(null);
  if (page === "new-bill") {
    return <BillForm workspace={workspace} onSaved={onSaved} onClose={close} />;
  }
  if (page === "new-entry") {
    return <JournalForm workspace={workspace} onSaved={onSaved} onClose={close} />;
  }
  if (page !== null && "invoice" in page) {
    return (
      <LoadedRecord key={page.invoice} id={page.invoice} read={fetchInvoice} version={version} onClose={close} onShown={onRecordShown}>
        {(invoice) => <InvoicePage invoice={invoice} workspace={workspace} version={version} can={can} onSaved={onSaved} onClose={close} openRecord={openRecord} mayOpenRecord={mayOpenRecord} />}
      </LoadedRecord>
    );
  }
  if (page !== null) {
    return (
      <LoadedRecord key={page.entry} id={page.entry} read={fetchEntry} version={version} onClose={close} onShown={onRecordShown}>
        {(entry) => <EntryPage entry={entry} onClose={close} />}
      </LoadedRecord>
    );
  }

  return (
    <Sections
      workspace={workspace}
      version={version}
      mayAdd={can("accounting:write") && !workspace.needsSetup}
      search={search}
      direction={direction}
      status={status}
      journalSearch={journalSearch}
      check={check.state}
      onSearch={setSearch}
      onDirection={setDirection}
      onStatus={setStatus}
      onJournalSearch={setJournalSearch}
      onCheck={check.run}
      onPage={setPage}
    />
  );
}

interface SectionsProps {
  readonly workspace: WorkspaceDto;
  readonly version: number;
  readonly mayAdd: boolean;
  readonly search: string;
  readonly direction: Direction;
  readonly status: string;
  readonly journalSearch: string;
  readonly check: AuditCheck;
  readonly onSearch: (text: string) => void;
  readonly onDirection: (direction: Direction) => void;
  readonly onStatus: (status: string) => void;
  readonly onJournalSearch: (text: string) => void;
  readonly onCheck: () => void;
  readonly onPage: (page: Page) => void;
}

/**
 * The list page. The sections are read here, so only while they are on screen. What was typed and chosen
 * is held by the page above, so that coming back from a record finds it as it was.
 */
function Sections({ workspace, version, mayAdd, search, direction, status, journalSearch, check, onSearch, onDirection, onStatus, onJournalSearch, onCheck, onPage }: SectionsProps) {
  const balance = useLoaded(fetchTrialBalance, [], version);
  const invoices = useList(fetchInvoices, invoicesQuery(search, direction, status), version);
  const journalTyped = journalSearch.trim();
  const journal = useList(fetchJournal, journalTyped === "" ? {} : { search: journalTyped }, version);
  const log = useList(fetchAuditLog, {}, version);
  return (
    <>
      <h1 className="oz-title">Accounting</h1>
      <TrialBalanceSection balance={balance.state} workspace={workspace} onRetry={balance.reload} />
      <InvoicesView
        state={invoices.state}
        search={search}
        direction={direction}
        status={status}
        currency={workspace.currency}
        mayAdd={mayAdd}
        onSearch={onSearch}
        onDirection={onDirection}
        onStatus={onStatus}
        onNew={() => onPage("new-bill")}
        onOpen={(id) => onPage({ invoice: id })}
        onMore={invoices.more}
        onRetry={invoices.retry}
      />
      <JournalView
        state={journal.state}
        search={journalSearch}
        currency={workspace.currency}
        mayAdd={mayAdd}
        onSearch={onJournalSearch}
        onNew={() => onPage("new-entry")}
        onOpen={(id) => onPage({ entry: id })}
        onMore={journal.more}
        onRetry={journal.retry}
      />
      <AuditLogView state={log.state} check={check} onCheck={onCheck} onMore={log.more} onRetry={log.retry} />
    </>
  );
}

function Failed({ title, error, onRetry }: { readonly title: string; readonly error: unknown; readonly onRetry: () => void }) {
  return (
    <>
      <Notice state="stopped" title={title} detail={errorText(error, UNREACHABLE)} />
      <div className="oz-actions">
        <Button onClick={onRetry}>Try again</Button>
      </div>
    </>
  );
}

export function TrialBalanceSection({ balance, workspace, onRetry }: { readonly balance: Loaded<TrialBalanceDto>; readonly workspace: WorkspaceDto; readonly onRetry: () => void }) {
  if (balance.status === "ready") {
    const { currency, scale, tooLong } = workspace;
    const accounts = tooLong.includes("accounts") ? undefined : (workspace.accounts ?? []);
    return <TrialBalance data={{ trialBalance: balance.value, currency, scale, accounts }} withNet />;
  }
  return (
    <section>
      <h2 className="oz-section">Trial balance</h2>
      {balance.status === "failed" ? <Failed title="The trial balance could not be loaded" error={balance.error} onRetry={onRetry} /> : <p className="oz-muted">Loading…</p>}
    </section>
  );
}

/** Under and around a long list: loading, what failed, and "Show more". */
function ListRows<Row, Query>({
  state,
  failedTitle,
  moreTitle,
  onMore,
  onRetry,
  children,
}: {
  readonly state: ListState<Row, Query>;
  readonly failedTitle: string;
  readonly moreTitle: string;
  readonly onMore: () => void;
  readonly onRetry: () => void;
  /** The table, shown once an answer has arrived. */
  readonly children: ReactNode;
}) {
  const { loaded, loading, loadingMore, hasMore, failed } = state;
  return (
    <>
      {loaded && children}
      {!loaded && failed === undefined && <p className="oz-muted">Loading…</p>}
      {failed !== undefined && <Failed title={failed.during === "more" ? moreTitle : failedTitle} error={failed.error} onRetry={onRetry} />}
      {hasMore && failed === undefined && (
        <div className="oz-actions">
          <Button disabled={loading || loadingMore} onClick={onMore}>
            {loadingMore ? "Loading…" : "Show more"}
          </Button>
        </div>
      )}
    </>
  );
}

/** An amount under a heading that names the company's currency. One in another currency shows its own. */
const under = (currency: string, amount: MoneyDto): string =>
  amount.currency === currency ? formatAmount(amount.minorUnits, amount.scale) : formatMinorUnits(amount.minorUnits, amount.currency, amount.scale);

const isNarrowed = (query: object | undefined): boolean => query !== undefined && Object.keys(query).length > 0;

interface InvoicesViewProps {
  readonly state: ListState<ListedInvoiceDto, InvoicesQuery>;
  readonly search: string;
  readonly direction: "all" | InvoiceDto["direction"];
  /** Empty for every status. */
  readonly status: string;
  /** The company's. A row in another one shows its own. */
  readonly currency: string;
  readonly mayAdd: boolean;
  readonly onSearch: (text: string) => void;
  readonly onDirection: (direction: Direction) => void;
  readonly onStatus: (status: string) => void;
  readonly onNew: () => void;
  readonly onOpen: (id: string) => void;
  readonly onMore: () => void;
  readonly onRetry: () => void;
}

/** Rows keep the server's order, and nothing is added up: this is only a part of the list. */
export function InvoicesView({ state, search, direction, status, currency, mayAdd, onSearch, onDirection, onStatus, onNew, onOpen, onMore, onRetry }: InvoicesViewProps) {
  return (
    <section>
      <div className="oz-section-head">
        <h2 className="oz-section">Invoices and bills</h2>
        {mayAdd && <Button onClick={onNew}>New bill</Button>}
      </div>
      <Choice label="Show invoices or bills" options={DIRECTIONS} value={direction} onChange={onDirection} />
      <div className="oz-form">
        <Field label="Search invoices and bills">{(control) => <input {...control} type="search" maxLength={200} value={search} onChange={(e) => onSearch(e.target.value)} />}</Field>
        <Field label="Status">
          {(control) => (
            <select {...control} value={status} onChange={(e) => onStatus(e.target.value)}>
              <option value="">All</option>
              {STATUSES.map((value) => (
                <option key={value} value={value}>
                  {statusOf("invoice", value).word}
                </option>
              ))}
            </select>
          )}
        </Field>
      </div>
      <ListRows state={state} failedTitle="The invoices and bills could not be loaded" moreTitle="More invoices and bills could not be loaded" onMore={onMore} onRetry={onRetry}>
        <LedgerTable
          label="Invoices and bills"
          rows={state.rows}
          rowKey={(row) => row.id}
          mark={(row) => (statusOf("invoice", row.status).posted ? "posted" : null)}
          empty={isNarrowed(state.query) ? "No invoices or bills match." : "No invoices or bills yet."}
          columns={[
            {
              head: "Document",
              cell: (row) => (
                <Button kind="link" aria-label={`Open ${invoiceName(row)}`} onClick={() => onOpen(row.id)}>
                  {invoiceName(row)}
                </Button>
              ),
            },
            { head: "Customer or supplier", cell: (row) => row.contact },
            { head: "Date", cell: (row) => row.issueDate },
            { head: "Due on", cell: (row) => row.dueDate ?? "" },
            { head: "Status", cell: (row) => statusOf("invoice", row.status).word },
            { head: `Total, ${currency}`, num: true, cell: (row) => under(currency, row.total) },
            { head: `Left to pay, ${currency}`, num: true, cell: (row) => (row.status === "voided" ? "" : under(currency, row.unpaid)) },
          ]}
        />
      </ListRows>
    </section>
  );
}

interface JournalViewProps {
  readonly state: ListState<ListedEntryDto, { readonly search?: string }>;
  readonly search: string;
  /** The company's. A row in another one shows its own. */
  readonly currency: string;
  readonly mayAdd: boolean;
  readonly onSearch: (text: string) => void;
  readonly onNew: () => void;
  readonly onOpen: (id: string) => void;
  readonly onMore: () => void;
  readonly onRetry: () => void;
}

export function JournalView({ state, search, currency, mayAdd, onSearch, onNew, onOpen, onMore, onRetry }: JournalViewProps) {
  return (
    <section>
      <div className="oz-section-head">
        <h2 className="oz-section">Journal</h2>
        {mayAdd && <Button onClick={onNew}>New entry</Button>}
      </div>
      <div className="oz-form">
        <Field label="Search the journal">{(control) => <input {...control} type="search" maxLength={200} value={search} onChange={(e) => onSearch(e.target.value)} />}</Field>
      </div>
      <ListRows state={state} failedTitle="The journal could not be loaded" moreTitle="More entries could not be loaded" onMore={onMore} onRetry={onRetry}>
        <LedgerTable
          label="Journal"
          rows={state.rows}
          rowKey={(row) => row.id}
          empty={isNarrowed(state.query) ? "No entries match." : "Nothing is posted yet."}
          columns={[
            {
              head: "Entry",
              cell: (row) => (
                <Button kind="link" aria-label={`Open ${entryName(row)}`} onClick={() => onOpen(row.id)}>
                  {row.number}
                </Button>
              ),
            },
            { head: "Date", cell: (row) => row.entryDate },
            { head: "About", wrap: true, cell: (row) => aboutWords(row.about) },
            {
              head: `Amount, ${currency}`,
              num: true,
              cell: ({ amount }) => under(currency, amount),
            },
          ]}
        />
      </ListRows>
    </section>
  );
}

function useAuditCheck(version: number): { readonly state: AuditCheck; readonly run: () => void } {
  const [held, setHeld] = useState<HeldCheck | null>(null);
  const check = useRef<ReturnType<typeof createAuditCheck> | null>(null);
  useEffect(() => {
    const made = createAuditCheck(checkAuditLog, setHeld);
    check.current = made;
    return made.dispose;
  }, []);
  return { state: checkAt(held, version), run: () => check.current?.run(version) };
}

const entryNumber = (seq: number): string => seq.toLocaleString("en-US");
const timeOfDay = (at: Date): string => at.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

function CheckResult({ check, onCheck }: { readonly check: AuditCheck; readonly onCheck: () => void }) {
  switch (check.status) {
    case "unchecked":
      return <p className="oz-muted">Not checked yet</p>;
    case "checking":
      return <p className="oz-muted">Checking…</p>;
    case "failed":
      return <Failed title="The log could not be checked" error={check.error} onRetry={onCheck} />;
    case "answered":
      return (
        <p>
          {check.result.valid ? (
            <StateMark state="posted">
              Verified up to entry {entryNumber(check.result.checkedUpTo)} at {timeOfDay(check.at)}
            </StateMark>
          ) : (
            <>
              <StateMark state="stopped">An entry was changed or removed</StateMark> The check stopped at entry {entryNumber(check.result.checkedUpTo)}.
            </>
          )}
        </p>
      );
  }
}

interface AuditLogViewProps {
  readonly state: ListState<AuditLogRowDto, Readonly<Record<string, never>>>;
  readonly check: AuditCheck;
  readonly onCheck: () => void;
  readonly onMore: () => void;
  readonly onRetry: () => void;
}

export function AuditLogView({ state, check, onCheck, onMore, onRetry }: AuditLogViewProps) {
  return (
    <section>
      <div className="oz-section-head">
        <h2 className="oz-section">Audit log</h2>
        <Button disabled={check.status === "checking"} onClick={onCheck}>
          Check the log
        </Button>
      </div>
      <div role="status">
        <CheckResult check={check} onCheck={onCheck} />
      </div>
      <ListRows state={state} failedTitle="The audit log could not be loaded" moreTitle="More of the audit log could not be loaded" onMore={onMore} onRetry={onRetry}>
        <LedgerTable
          label="Audit log"
          rows={state.rows}
          rowKey={(event) => String(event.seq)}
          empty="Nothing is recorded yet."
          columns={[
            { head: "Entry", num: true, cell: (event) => event.seq },
            { head: "Record type", cell: (event) => inWords(event.entity) },
            { head: "Record", cell: (event) => event.name ?? event.recordId },
            { head: "What happened", cell: (event) => inWords(event.action) },
            { head: "Done by", cell: (event) => event.actorId },
            { head: "Fingerprint", cell: (event) => <code title={event.hash}>{event.hash.replace(/^sha256:/, "").slice(0, 12)}…</code> },
          ]}
        />
      </ListRows>
    </section>
  );
}

function LoadedRecord<T>({
  id,
  read,
  version,
  onClose,
  onShown,
  children,
}: {
  readonly id: string;
  readonly read: (id: string) => Promise<T>;
  readonly version: number;
  readonly onClose: () => void;
  readonly onShown: (() => void) | undefined;
  readonly children: (record: T) => ReactNode;
}) {
  const { state, reload } = useLoaded(() => read(id), [id], version);
  useEffect(() => {
    if (state.status !== "loading") {
      onShown?.();
    }
  }, [state.status]);
  return (
    <RecordView state={state} onRetry={reload} onClose={onClose}>
      {children}
    </RecordView>
  );
}

/** A record on its way, gone, or on screen. It stays on screen while it is read again after a save. */
export function RecordView<T>({ state, onRetry, onClose, children }: { readonly state: Loaded<T>; readonly onRetry: () => void; readonly onClose: () => void; readonly children: (record: T) => ReactNode }) {
  if (state.status === "ready") {
    return children(state.value);
  }
  const back = (
    <div>
      <Button onClick={onClose}>Back to accounting</Button>
    </div>
  );
  if (state.status === "loading") {
    return (
      <>
        {back}
        <p className="oz-muted">Loading…</p>
      </>
    );
  }
  return (
    <>
      {back}
      <h1 className="oz-title">Accounting</h1>
      {state.error instanceof ApiError && state.error.status === 404 ? (
        <Notice state="attention" title="This record is no longer available." />
      ) : (
        <Failed title="This record could not be loaded" error={state.error} onRetry={onRetry} />
      )}
    </>
  );
}
