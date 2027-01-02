import { formatAmount, formatMinorUnits } from "@ozeno/zenui";
import type { AmountsDto, BriefDto, FindingDto, MarginDto, MoneyDto, UnknownDto } from "../api";
import type { WorkspaceId } from "../Menu";
import { formatRatio } from "../percent";
import { Button } from "../ui/Button";
import { LedgerTable, type Column } from "../ui/LedgerTable";
import { StateMark } from "../ui/StateMark";

/** The daily brief in words (specs/pulse-slice2.spec.md §7). The server sends figures and findings, not sentences. */

const amount = ({ minorUnits, currency, scale }: MoneyDto) => formatMinorUnits(minorUnits, currency, scale);
const days = (count: number) => (count === 1 ? "1 day" : `${count} days`);

interface Wording {
  readonly title: string;
  readonly detail: string;
  /** Where it can be handled. */
  readonly page: WorkspaceId;
}

function lowStock({ low, late, first }: Extract<FindingDto, { check: "stock_low" }>): Pick<Wording, "title" | "detail"> {
  const products = (count: number) => (count === 1 ? "1 product" : `${count} products`);
  const verb = (count: number) => (count === 1 ? "is" : "are");
  const waits = `${verb(late)} waiting for a late order`;
  const title = low === 0 ? `${products(late)} ${waits}` : `${products(low)} ${verb(low)} low${late === 0 ? "" : ` and ${late} ${waits}`}`;
  const more = low + late - first.length;
  // Each state is named once, before its products.
  const named = (["low", "late"] as const)
    .flatMap((state) => {
      const products = first.filter((product) => product.state === state).map(({ code, name }) => `${code} ${name}`);
      return products.length === 0 ? [] : [`${state === "low" ? "Low" : "Late"}: ${products.join(", ")}.`];
    })
    .join(" ");
  return { title, detail: more > 0 ? `${named} ${more} more not named.` : named };
}

function wording(finding: FindingDto): Wording {
  switch (finding.check) {
    case "ledger_unbalanced":
      return { title: "The ledger does not balance", detail: `Debits are ${amount(finding.debits)} and credits are ${amount(finding.credits)}. Do not rely on the figures below.`, page: "accounting" };
    case "customers_late":
      return { title: `Customers are late with ${amount(finding.amount)}`, detail: `The oldest invoice is ${days(finding.oldestDays)} past its due date.`, page: "accounting" };
    case "suppliers_late":
      return { title: `You are late paying ${amount(finding.amount)}`, detail: `The oldest bill is ${days(finding.oldestDays)} past its due date.`, page: "accounting" };
    case "one_customer_owes_most":
      return { title: `${finding.contact.name} owes ${formatRatio(finding.shareBps)} of what customers owe`, detail: `That is ${amount(finding.amount)}.`, page: "accounting" };
    case "margin_fell":
      return { title: `Gross margin fell from ${formatRatio(finding.beforeBps)} to ${formatRatio(finding.nowBps)}`, detail: "The last 30 days against the 30 days before.", page: "accounting" };
    case "purchase_prices_drifted":
      return { title: `Purchase prices differ from standard cost by ${amount(finding.variance)}`, detail: `Goods sold in the last 30 days cost ${amount(finding.costOfGoodsSold)}.`, page: "purchasing" };
    case "payment_account_unmarked":
      return { title: `A payment used ${finding.account.name}, which is not marked as bank or cash`, detail: "The cash figure leaves that account out. Mark it in Settings if it holds money.", page: "settings" };
    case "stock_low":
      return { ...lowStock(finding), page: "inventory" };
  }
}

const NOT_CHECKED: Readonly<Record<FindingDto["check"], string>> = {
  ledger_unbalanced: "Whether the ledger balances",
  customers_late: "Late customers",
  suppliers_late: "Late bills",
  one_customer_owes_most: "Customers who owe a large share",
  margin_fell: "Change in gross margin",
  purchase_prices_drifted: "Purchase prices",
  payment_account_unmarked: "Accounts used for payments",
  stock_low: "Low stock",
};

/** Says "nothing" only to someone for whom something was checked. */
export function briefTitle(brief: BriefDto, isChecked: boolean): string {
  const count = brief.findings.length;
  return !isChecked ? "Today" : count === 0 ? "Nothing needs a look" : count === 1 ? "1 thing needs a look" : `${count} things need a look`;
}

interface Row {
  readonly name: string;
  readonly cells: readonly string[];
}

interface BriefProps {
  readonly brief: BriefDto;
  readonly currency: string;
  /** The label of a page the reader may open, or undefined. */
  readonly pageName: (id: WorkspaceId) => string | undefined;
  readonly onOpen: (id: WorkspaceId) => void;
}

export function Findings({ brief, pageName, onOpen }: Omit<BriefProps, "currency">) {
  return (
    <>
      {brief.findings.length > 0 && (
        <ul className="oz-findings" aria-label="What needs a look">
          {brief.findings.map((finding, index) => {
            const { title, detail, page } = wording(finding);
            const label = pageName(page);
            return (
              <li key={index}>
                <StateMark state={finding.state} />
                <div>
                  <strong>{title}</strong>
                  <p className="oz-muted">{detail}</p>
                </div>
                {label !== undefined && (
                  <Button kind="link" aria-label={`Open ${label}: ${title}`} onClick={() => onOpen(page)}>
                    Open {label}
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {brief.notChecked.map(({ check, reason }) => (
        <p key={check} className="oz-muted">
          Not checked: {NOT_CHECKED[check].toLowerCase()}. {reason}.
        </p>
      ))}
    </>
  );
}

const isUnknown = (value: object): value is UnknownDto => "unknown" in value;

export function Figures({ brief: { figures, period, previous }, currency }: Pick<BriefProps, "brief" | "currency">) {
  // The heading names the company's currency, so only an amount in another one carries its own.
  const show = (amounts: AmountsDto) => amounts.map((one) => (one.currency === currency ? formatAmount(one.minorUnits, one.scale) : amount(one))).join(", ");
  const shown = (value: AmountsDto | UnknownDto) => (isUnknown(value) ? value.unknown : show(value));
  const ratio = (margins: readonly MarginDto[]) =>
    margins.length === 0 ? "No sales" : margins.map((one) => `${one.currency === currency ? "" : `${one.currency} `}${one.bps === null ? "No sales" : formatRatio(one.bps)}`).join(", ");
  const columns = (heads: readonly string[]): readonly Column<Row>[] => [
    { head: "Figure", cell: (row) => row.name },
    ...heads.map((head, index): Column<Row> => ({ head, num: true, cell: (row) => row.cells[index] ?? "" })),
  ];
  const table = (label: string, heads: readonly string[], rows: readonly Row[], note?: string) =>
    rows.length > 0 && (
      <section>
        <div className="oz-section-head">
          <h2 className="oz-section">{label}</h2>
          {note !== undefined && <span className="oz-muted tabular-nums">{note}</span>}
        </div>
        <LedgerTable label={label} rows={rows} rowKey={(row) => row.name} empty="" columns={columns(heads)} stack={heads.length === 1 ? "fit" : "figures"} />
      </section>
    );
  const { cash, customersOwe, suppliersAreOwed, cashAfterSettling, revenue, costOfGoodsSold, grossMargin, goodsNotBilled, stockValue, openDeals, openPurchaseOrders } = figures;
  const both = (value: { readonly now: AmountsDto; readonly before: AmountsDto } | UnknownDto) => (isUnknown(value) ? [value.unknown] : [show(value.now), show(value.before)]);

  return (
    <>
      {table("Money", [`Today, ${currency}`, `Of which late, ${currency}`], [
        ...(cash === undefined ? [] : [{ name: "Cash and bank", cells: [shown(cash)] }]),
        ...(customersOwe === undefined ? [] : [{ name: "Customers owe you", cells: [show(customersOwe.total), show(customersOwe.late)] }]),
        ...(suppliersAreOwed === undefined ? [] : [{ name: "You owe suppliers", cells: [show(suppliersAreOwed.total), show(suppliersAreOwed.late)] }]),
        ...(cashAfterSettling === undefined ? [] : [{ name: "Cash after both are settled", cells: [shown(cashAfterSettling)] }]),
      ])}
      {table(
        "Last 30 days",
        [`Last 30 days, ${currency}`, `30 days before, ${currency}`],
        [
          ...(revenue === undefined ? [] : [{ name: "Revenue", cells: both(revenue) }]),
          ...(costOfGoodsSold === undefined ? [] : [{ name: "Cost of goods sold", cells: both(costOfGoodsSold) }]),
          ...(grossMargin === undefined ? [] : [{ name: "Gross margin", cells: isUnknown(grossMargin) ? [grossMargin.unknown] : [ratio(grossMargin.now), ratio(grossMargin.before)] }]),
        ],
        `${period.from} to ${period.to}, against ${previous.from} to ${previous.to}`,
      )}
      {table("Stock and orders", [`Now, ${currency}`], [
        ...(stockValue === undefined ? [] : [{ name: "Stock value", cells: [show(stockValue)] }]),
        ...(goodsNotBilled === undefined ? [] : [{ name: "Goods received, not billed yet", cells: [shown(goodsNotBilled)] }]),
      ])}
      {openPurchaseOrders !== undefined && <p>{openPurchaseOrders === 1 ? "1 purchase order is open." : `${openPurchaseOrders} purchase orders are open.`}</p>}
      {table("Deals", [`Now, ${currency}`], openDeals === undefined ? [] : [{ name: "Open deals, weighted by their chance", cells: [show(openDeals)] }])}
    </>
  );
}
