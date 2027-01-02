import type { PreviewChangeDto, ProposalDetailDto, ProposalDto } from "../api";
import { blocksOf, byModule, changeCount, fieldName, fieldValue, inReadingOrder, isFigure, namesOf, recordName } from "../preview";
import { inWords } from "../status";
import { ChangeList, type ChangedRecord } from "../ui/ChangeList";
import { LedgerTable } from "../ui/LedgerTable";
import { Notice } from "../ui/Notice";
import { ProposedValue } from "../ui/ProposedValue";
import { StateMark } from "../ui/StateMark";
import { moment } from "./shared";

/** Actions that write to the ledger. Only these get the Posted seal once approved. */
const POSTING: ReadonlySet<string> = new Set([
  "crm.order.invoice_and_post",
  "crm.order.deliver_line",
  "purchase.order.receive_line",
  "purchase.order.bill_and_post",
  "accounting.bill.post",
  "accounting.payment.record",
  "accounting.payment.reverse",
  "accounting.invoice.void",
  "accounting.journal.post",
  "accounting.opening_invoice.post",
  "inventory.opening_stock.post",
  "inventory.stock.write_off",
]);

export function posts(proposal: ProposalDto): boolean {
  return POSTING.has(proposal.action);
}

/** Indigo while it waits, Jade only once the ledger holds it. Everything else is a plain word. */
export function ProposalState({ proposal, compact = false }: { readonly proposal: ProposalDto; readonly compact?: boolean }) {
  if (proposal.status === "pending") {
    return <StateMark state="proposed" compact={compact} />;
  }
  if (proposal.status === "approved" && posts(proposal)) {
    return <StateMark state="posted" compact={compact} />;
  }
  return compact ? null : <strong>{inWords(proposal.status)}</strong>;
}

const COLUMNS = { pending: ["Now", "If approved"], approved: ["Before", "After"] } as const;

const count = (n: number, one: string, many: string) => (n === 1 ? `1 ${one} is hidden` : `${n} ${many} are hidden`);

/** One proposal: who asks, why, and every change PostgreSQL recorded for it. */
export function ProposalView({ proposal, scale }: { readonly proposal: ProposalDetailDto; /** The decimals of the company's currency. */ readonly scale: number }) {
  const names = namesOf(proposal.names);
  const pending = proposal.status === "pending";
  const [before, after] = pending || proposal.status === "approved" ? COLUMNS[proposal.status] : (["Before", "Would have been"] as const);

  const hiddenCosts = (n: number) => `${count(n, "cost", "costs")} from your role.`;

  const toRecord = (change: PreviewChangeDto): ChangedRecord => {
    const show = (field: string, value: string | null) => fieldValue(change.table, field, value, names, scale);
    const created = change.operation === "insert";
    return {
      name: recordName(change, names),
      // A new record's key is already in its name.
      fields: inReadingOrder(change.fields, ({ field }) => field)
        .filter(({ field }) => !created || !(field in change.record))
        .map(({ field, ...value }) => ({
          key: field,
          name: fieldName(field),
          // "New" in the heading already says there was nothing before.
          before: created ? <span className="oz-sr">None</span> : show(field, value.before),
          created,
          after: pending ? <ProposedValue>{show(field, value.after)}</ProposedValue> : show(field, value.after),
        })),
      ...(change.hiddenFields === 0 ? {} : { note: hiddenCosts(change.hiddenFields) }),
    };
  };

  /** New lines of one document, a row each. The state mark stands for the whole row. */
  const linesTable = (lines: readonly PreviewChangeDto[]) => {
    const [first] = lines;
    if (first === undefined) {
      return null;
    }
    const name = recordName(first, names, true);
    const noDiscount = lines.every((line) => line.fields.every(({ field, after: value }) => field !== "discount_bps" || value === "0"));
    const fields = [...new Set(lines.flatMap((line) => line.fields.map(({ field }) => field)))].filter((field) => (field === "line_no" || !(field in first.record)) && !(field === "discount_bps" && noDiscount));
    const hidden = lines.reduce((sum, line) => sum + line.hiddenFields, 0);
    return (
      <div key={name}>
        <p className="oz-table-name">{name}</p>
        <LedgerTable
          label={name}
          rows={lines}
          rowKey={(line) => JSON.stringify(line.record)}
          empty="No lines."
          mark={() => (pending ? "proposed" : null)}
          stack="rows"
          columns={inReadingOrder(fields, (field) => field).map((field) => ({
            head: fieldName(field),
            num: isFigure(field),
            cell: (line: PreviewChangeDto) => {
              const found = line.fields.find((candidate) => candidate.field === field);
              return found === undefined ? "" : fieldValue(line.table, field, found.after, names, scale);
            },
          }))}
        />
        {hidden > 0 && <p className="oz-muted">{hiddenCosts(hidden)}</p>}
      </div>
    );
  };

  const groups = byModule(proposal.preview.changes);
  const howMuch = changeCount(groups);

  return (
    <>
      <div>
        <ProposalState proposal={proposal} />
        <h2 className="oz-title">{proposal.title}</h2>
        {proposal.subject !== null && <p>{proposal.subject}</p>}
        <p className="oz-muted">
          {proposal.agent.name}, {moment(proposal.createdAt)}.{" "}
          {pending ? `Expires ${moment(proposal.expiresAt)}.` : proposal.decidedAt !== null && `${inWords(proposal.status)} ${moment(proposal.decidedAt)}.`}
        </p>
      </div>
      {proposal.reason !== null && (
        <div>
          <blockquote className="oz-quote">“{proposal.reason}”</blockquote>
          <small className="oz-muted">Written by {proposal.agent.name}. Not checked by Ozeno.</small>
        </div>
      )}
      {proposal.decisionReason !== null && <p className="oz-quote">Reason for the decision: {proposal.decisionReason}</p>}
      {proposal.preview.hiddenChanges > 0 && (
        <Notice state="attention" title={`${count(proposal.preview.hiddenChanges, "change", "changes")} from your role`} detail={pending ? "They are part of this proposal and are saved with it if you approve." : "They are part of this proposal."} />
      )}
      {/* On a phone the buttons come after the last change, so this says first how far that is. */}
      {howMuch !== "" && <p className="oz-change-count tabular-nums">{howMuch}</p>}
      {groups.map((group) => (
        <section key={group.name}>
          <h3 className="oz-section">{group.name}</h3>
          {blocksOf(group.changes).map((block, index) =>
            block.lines ? linesTable(block.changes) : <ChangeList key={index} label={`${group.name} changes`} before={before} after={after} records={block.changes.map(toRecord)} />,
          )}
        </section>
      ))}
    </>
  );
}
