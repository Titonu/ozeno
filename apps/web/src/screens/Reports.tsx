import { formatAmount, formatMinorUnits } from "@ozeno/zenui";
import { useEffect, useRef, useState } from "react";
import { fetchReport, type ReportDto, type ReportQuestion, type ReportValuesDto } from "../api";
import type { Option } from "../choices";
import { monthName } from "../dates";
import { errorText, UNREACHABLE } from "../errors";
import { inWords, statusOf } from "../status";
import { Button } from "../ui/Button";
import { Field } from "../ui/Field";
import { DateInput } from "../ui/inputs";
import { LedgerTable, type Column } from "../ui/LedgerTable";
import { Notice } from "../ui/Notice";
import type { MovedProps, ScreenProps } from "./shared";

/** One question at a time, from fixed lists (specs/pulse-slice2.spec.md §5, §7). The server adds everything up. */

type About = ReportQuestion["dataset"];
type Grain = NonNullable<ReportQuestion["timeGrain"]>;

interface Limit {
  readonly label: string;
  readonly all: string;
  /** What a choice stands for, by the word shown for it. */
  readonly choices: Readonly<Record<string, readonly string[]>>;
}

interface Subject {
  readonly label: string;
  readonly needs: readonly string[];
  /** The field that holds its date, and what that date is. */
  readonly date: { readonly field: string; readonly label: string };
  readonly groups: Readonly<Record<string, string>>;
  readonly money: Readonly<Record<string, string>>;
  readonly counts: Readonly<Record<string, string>>;
  readonly limits?: Readonly<Record<string, Limit>>;
  /** What a reader has to know to read its figures. */
  readonly note?: string;
}

const each = (values: readonly string[], word: (value: string) => string) => Object.fromEntries(values.map((value) => [word(value), [value]]));
const invoiceWord = (status: string) => statusOf("invoice", status).word;
const orderWord = (status: string) => statusOf("purchaseOrder", status).word;

const SUBJECTS: Readonly<Record<About, Subject>> = {
  invoices: {
    label: "Invoices and bills",
    needs: ["accounting:read"],
    date: { field: "issueDate", label: "Issue date" },
    groups: { partyId: "Contact", direction: "Invoice or bill", status: "Status" },
    money: { grand_total: "Total with tax", amount_paid: "Paid", open_amount: "Unpaid" },
    counts: { count: "Number" },
    limits: {
      direction: { label: "Which", all: "Invoices and bills", choices: { "Invoices to customers": ["customer_invoice"], "Bills from suppliers": ["vendor_bill"] } },
      status: { label: "Status", all: "All but drafts and void", choices: { "Not fully paid": ["posted", "partially_paid"], ...each(["paid", "draft", "voided"], invoiceWord) } },
    },
  },
  ledger_lines: {
    label: "Ledger",
    needs: ["accounting:read"],
    date: { field: "entryDate", label: "Entry date" },
    groups: { accountId: "Account", accountType: "Account type" },
    money: { debit: "Debit", credit: "Credit", net: "Debit less credit" },
    counts: { line_count: "Lines" },
    limits: { accountType: { label: "Account type", all: "All accounts", choices: each(["asset", "liability", "equity", "revenue", "expense"], inWords) } },
  },
  opportunities: {
    label: "Deals",
    needs: ["crm:read"],
    date: { field: "expectedCloseDate", label: "Expected close" },
    groups: { stageId: "Stage", stageCategory: "Open, won or lost", partyId: "Contact" },
    money: { expected_revenue: "Value", weighted_revenue: "Weighted by chance" },
    counts: { count: "Number" },
    limits: { stageCategory: { label: "Open, won or lost", all: "All deals", choices: each(["open", "won", "lost"], inWords) } },
  },
  purchase_orders: {
    label: "Purchase orders",
    needs: ["purchase:read", "accounting:read"],
    date: { field: "orderDate", label: "Order date" },
    groups: { vendorPartyId: "Supplier", status: "Status" },
    money: { grand_total: "Total with tax" },
    counts: { count: "Number" },
    limits: { status: { label: "Status", all: "All but cancelled", choices: each(["rfq", "sent", "confirmed", "partially_received", "received", "billed", "cancelled"], orderWord) } },
  },
  inventory_valuation: {
    label: "Stock value",
    needs: ["accounting:read", "inventory:read"],
    date: { field: "receivedDate", label: "Received" },
    groups: { productId: "Product" },
    money: { value: "Value" },
    counts: { layer_count: "Cost layers" },
    note: "First-in-first-out products have a cost layer for each receipt still in stock. Products at average or standard cost have one in all, dated at their last receipt.",
  },
};

const GRAINS: Readonly<Record<Grain, string>> = { day: "Day", month: "Month", quarter: "Quarter", year: "Year" };
const ROWS = 100;
const MOST_ROWS = 1000;

/** What the form holds. */
interface Choices {
  readonly about: About;
  readonly figures: readonly string[];
  /** The one or two fields to group by; empty text for none. */
  readonly groups: readonly [string, string];
  readonly grain: Grain | "";
  /** The word chosen for each limit, or nothing for all. */
  readonly limits: Readonly<Record<string, string>>;
  readonly from: string;
  readonly to: string;
  /** The figure to put the largest of first, or empty text for the usual order. */
  readonly largest: string;
}

const choices = (about: About, rest: Partial<Choices>): Choices => ({ about, figures: Object.keys(SUBJECTS[about].money).slice(0, 1), groups: ["", ""], grain: "", limits: {}, from: "", to: "", largest: "", ...rest });

/** Questions people ask most, ready to use and to change. */
const READY: readonly { readonly label: string; readonly choices: Choices }[] = [
  { label: "Sales by month", choices: choices("invoices", { figures: ["grand_total", "count"], grain: "month", limits: { direction: "Invoices to customers" } }) },
  { label: "Who owes you most", choices: choices("invoices", { figures: ["open_amount", "count"], groups: ["partyId", ""], limits: { direction: "Invoices to customers", status: "Not fully paid" }, largest: "open_amount" }) },
  { label: "Who you owe most", choices: choices("invoices", { figures: ["open_amount", "count"], groups: ["partyId", ""], limits: { direction: "Bills from suppliers", status: "Not fully paid" }, largest: "open_amount" }) },
  { label: "Costs by account", choices: choices("ledger_lines", { figures: ["net"], groups: ["accountId", ""], limits: { accountType: "Expense" }, largest: "net" }) },
  { label: "Deals by stage", choices: choices("opportunities", { figures: ["expected_revenue", "weighted_revenue", "count"], groups: ["stageId", ""] }) },
  { label: "Orders by supplier", choices: choices("purchase_orders", { figures: ["grand_total", "count"], groups: ["vendorPartyId", ""], largest: "grand_total" }) },
  { label: "Stock value by product", choices: choices("inventory_valuation", { figures: ["value"], groups: ["productId", ""], largest: "value" }) },
];

const maySee = (about: About, can: ScreenProps["can"]) => SUBJECTS[about].needs.every(can);
export const readyFor = (can: ScreenProps["can"]) => READY.filter((ready) => maySee(ready.choices.about, can));

export function toQuestion({ about, figures, groups, grain, limits, from, to, largest }: Choices, limit = ROWS): ReportQuestion {
  const subject = SUBJECTS[about];
  const chosen = Object.entries(limits).flatMap(([field, word]) => {
    const values = subject.limits?.[field]?.choices[word];
    return values === undefined ? [] : [{ field, op: "in" as const, values }];
  });
  const dates = from === "" && to === "" ? [] : [{ field: subject.date.field, op: "between" as const, ...(from === "" ? {} : { from }), ...(to === "" ? {} : { to }) }];
  return {
    dataset: about,
    dimensions: groups.filter((group) => group !== ""),
    measures: figures,
    filters: [...chosen, ...dates],
    ...(grain === "" ? {} : { timeGrain: grain }),
    ...(largest === "" ? {} : { orderBy: { field: largest, direction: "desc" } }),
    limit,
  };
}

const VALUES: Readonly<Record<string, string>> = { customer_invoice: "Invoice", vendor_bill: "Bill" };

/** "2026-01" as "January 2026" and "2026-Q1" as "Q1 2026". Days and years stay as they are. */
export function periodWord(period: string): string {
  const [year = "", part = "", day] = period.split("-");
  if (period === "(none)") {
    return "No date";
  }
  return part === "" || day !== undefined ? period : part.startsWith("Q") ? `${part} ${year}` : `${monthName(part)} ${year}`;
}

/** The question in words, above its answer: the form may already hold the next one. */
export function titleOf({ dataset, dimensions, timeGrain, filters }: ReportQuestion): string {
  const subject = SUBJECTS[dataset];
  const said = filters.flatMap((filter) => {
    if (filter.op === "between") {
      return [[subject.date.label.toLowerCase(), ...(filter.from === undefined ? [] : [`from ${filter.from}`]), ...(filter.to === undefined ? [] : [`to ${filter.to}`])].join(" ")];
    }
    const word = Object.entries(subject.limits?.[filter.field]?.choices ?? {}).find(([, values]) => values.join() === filter.values.join())?.[0];
    return word === undefined ? [] : [word];
  });
  const by = [...(timeGrain === undefined ? [] : [GRAINS[timeGrain]]), ...dimensions.map((field) => subject.groups[field] ?? "")].map((word) => word.toLowerCase());
  // "Invoices to customers" says what it is about by itself.
  const [about, rest] = filters[0]?.field === "direction" ? [said[0] ?? subject.label, said.slice(1)] : [subject.label, said];
  return [about, ...rest.map((word) => word.toLowerCase()), ...(by.length === 0 ? [] : [`by ${by.join(" and ")}`])].join(", ");
}

function groupWord(about: About, field: string, row: ReportDto["rows"][number]): string {
  const value = row.keys[field] ?? "";
  if (SUBJECTS[about].groups[field] === undefined) {
    return periodWord(value);
  }
  if (field.endsWith("Id")) {
    return row.names[field] ?? "Unknown";
  }
  return field === "status" ? (about === "invoices" ? invoiceWord(value) : orderWord(value)) : (VALUES[value] ?? inWords(value));
}

/** An answer, with the question it belongs to: the form may have changed since. */
export interface Answered {
  readonly question: ReportQuestion;
  readonly report: ReportDto;
}

export function Answer({ question, report, currency, onMore }: Answered & { readonly currency: string; readonly onMore: () => void }) {
  const about = question.dataset;
  const subject = SUBJECTS[about];
  // With totals in more than one currency, each says which it is, counts too.
  const totalsOf = (figure: string) => report.totals.map((values) => (report.totals.length === 1 ? show(values, figure) : inCurrency(values, figure))).join("; ");
  const inCurrency = (values: ReportValuesDto, figure: string): string => {
    const value = values[figure];
    return typeof value === "object" ? formatMinorUnits(value.minorUnits, value.currency, value.scale) : `${currencyOf(values).split(":")[0]} ${show(values, figure)}`;
  };
  const show = (values: ReportValuesDto, figure: string): string => {
    const value = values[figure];
    if (value === undefined) {
      return "";
    }
    if (typeof value === "number") {
      return value.toLocaleString("en-US");
    }
    // The heading names the company's currency, so only an amount in another one carries its own.
    return value.currency === currency ? formatAmount(value.minorUnits, value.scale) : formatMinorUnits(value.minorUnits, value.currency, value.scale);
  };
  const fields = [...(question.timeGrain === undefined ? [] : ["period"]), ...question.dimensions];
  type Row = ReportDto["rows"][number];
  const columns: readonly Column<Row>[] = [
    ...(fields.length === 0 ? [{ head: "All", cell: () => subject.label }] : []),
    ...fields.map((field, index): Column<Row> => ({
      head: subject.groups[field] ?? GRAINS[question.timeGrain ?? "day"],
      cell: (row) => groupWord(about, field, row),
      ...(index === 0 ? { total: "Total" } : {}),
    })),
    ...question.measures.map((figure): Column<Row> => ({
      head: subject.money[figure] === undefined ? (subject.counts[figure] ?? "") : `${subject.money[figure]}, ${currency}`,
      num: true,
      cell: (row) => show(row.values, figure),
      // A total of its own for each currency.
      ...(fields.length === 0 ? {} : { total: totalsOf(figure) }),
    })),
  ];
  return (
    <section>
      <h2 className="oz-section">{titleOf(question)}</h2>
      <LedgerTable label="Report" rows={report.rows} rowKey={(row) => JSON.stringify([row.keys, currencyOf(row.values)])} empty="Nothing matches. Choose other dates or fewer limits." columns={columns} />
      {report.truncated && (
        <div className="oz-section-head">
          <p className="oz-muted">
            Showing {report.rows.length.toLocaleString("en-US")} of {report.matched.toLocaleString("en-US")} rows. The totals cover all of them.
          </p>
          {question.limit < MOST_ROWS && <Button onClick={onMore}>Show up to {MOST_ROWS.toLocaleString("en-US")}</Button>}
        </div>
      )}
    </section>
  );
}

const currencyOf = (values: ReportValuesDto): string => {
  const money = Object.values(values).find((value) => typeof value !== "number");
  return typeof money === "object" ? `${money.currency}:${money.scale}` : "";
};

/** A list whose first entry, when it has one, stands for no limit, so it is never "optional". */
function Pick({ label, all, options, value, onChange }: { readonly label: string; readonly all?: string; readonly options: readonly Option[]; readonly value: string; readonly onChange: (next: string) => void }) {
  return (
    <Field label={label}>
      {(control) => (
        <select {...control} value={value} onChange={(event) => onChange(event.target.value)}>
          {all !== undefined && <option value="">{all}</option>}
          {options.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      )}
    </Field>
  );
}

const optionsOf = (words: Readonly<Record<string, string>>) => Object.entries(words).map(([value, label]) => ({ value, label }));

interface FormProps {
  readonly can: ScreenProps["can"];
  readonly value: Choices;
  readonly busy: boolean;
  readonly onChange: (next: Choices) => void;
  readonly onAsk: () => void;
}

export function ReportForm({ can, value, busy, onChange, onAsk }: FormProps) {
  const subject = SUBJECTS[value.about];
  const figures = { ...subject.money, ...subject.counts };
  const set = (change: Partial<Choices>) => onChange({ ...value, ...change });
  const [first, second] = value.groups;
  const wrongDates = value.from !== "" && value.to !== "" && value.to < value.from;
  return (
    <form
      className="oz-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (!wrongDates && value.figures.length > 0) {
          onAsk();
        }
      }}
    >
      <div className="oz-report-choices">
        <Pick
          label="About"
          options={(Object.keys(SUBJECTS) as About[]).filter((about) => maySee(about, can)).map((about) => ({ value: about, label: SUBJECTS[about].label }))}
          value={value.about}
          // The other choices belong to the subject. Only the dates mean the same for the next one.
          onChange={(about) => onChange(choices(about as About, { from: value.from, to: value.to }))}
        />
        {Object.entries(subject.limits ?? {}).map(([field, limit]) => (
          <Pick
            key={field}
            label={limit.label}
            all={limit.all}
            options={Object.keys(limit.choices).map((word) => ({ value: word, label: word }))}
            value={value.limits[field] ?? ""}
            onChange={(word) => set({ limits: { ...value.limits, [field]: word } })}
          />
        ))}
        <Pick label="Group by" all="Nothing" options={optionsOf(subject.groups)} value={first} onChange={(group) => set({ groups: [group, group === "" || group === second ? "" : second] })} />
        {first !== "" && Object.keys(subject.groups).length > 1 && (
          <Pick label="Then by" all="Nothing" options={optionsOf(subject.groups).filter((option) => option.value !== first)} value={second} onChange={(group) => set({ groups: [first, group] })} />
        )}
        <Pick label="Period" all="No periods" options={optionsOf(GRAINS)} value={value.grain} onChange={(grain) => set({ grain: grain as Grain | "" })} />
        <DateInput optional label={`${subject.date.label} from`} value={value.from} onChange={(from) => set({ from })} />
        <DateInput optional label={`${subject.date.label} to`} value={value.to} onChange={(to) => set({ to })} {...(wrongDates ? { error: "This is before the first day" } : {})} />
        <Pick
          label="Order"
          all="By period and name"
          options={value.figures.map((figure) => ({ value: figure, label: `Largest first: ${(figures[figure] ?? "").toLowerCase()}` }))}
          value={value.largest}
          onChange={(largest) => set({ largest })}
        />
      </div>
      <fieldset className="oz-checks">
        <legend>Show</legend>
        {Object.entries(figures).map(([figure, label]) => (
          <label key={figure}>
            <input
              type="checkbox"
              checked={value.figures.includes(figure)}
              onChange={(event) => {
                // In the order of the list, whatever was ticked first.
                const next = Object.keys(figures).filter((other) => (other === figure ? event.target.checked : value.figures.includes(other)));
                set({ figures: next, largest: next.includes(value.largest) ? value.largest : "" });
              }}
            />
            {label}
          </label>
        ))}
      </fieldset>
      {subject.note !== undefined && <p className="oz-muted">{subject.note}</p>}
      {value.figures.length === 0 && <p className="oz-muted">Choose at least one figure to show.</p>}
      <div className="oz-actions">
        <Button kind="main" type="submit" disabled={busy || value.figures.length === 0}>
          Show report
        </Button>
      </div>
    </form>
  );
}

export function Reports({ workspace, can }: Pick<MovedProps, "workspace" | "can">) {
  const ready = readyFor(can);
  const [value, setValue] = useState<Choices>(() => ready[0]?.choices ?? choices("invoices", {}));
  const [answer, setAnswer] = useState<Answered | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  /** Only the answer to the last question is shown. */
  const latest = useRef(0);
  const shown = useRef<HTMLDivElement>(null);
  const asked = useRef(false);

  // On a phone the answer is below the form, so a press would seem to do nothing. Not when the page opens.
  useEffect(() => {
    if (asked.current) {
      shown.current?.scrollIntoView({ block: "nearest" });
    }
  }, [answer, failed]);

  const ask = (question: ReportQuestion, byReader = true) => {
    asked.current = byReader;
    latest.current += 1;
    const mine = latest.current;
    setBusy(true);
    // The last answer must not be read as the answer to this question.
    setAnswer(null);
    setFailed(null);
    fetchReport(question)
      .then(
        (report) => {
          if (mine === latest.current) {
            setAnswer({ question, report });
          }
        },
        (err: unknown) => {
          if (mine === latest.current) {
            setFailed(errorText(err, UNREACHABLE));
          }
        },
      )
      .finally(() => {
        if (mine === latest.current) {
          setBusy(false);
        }
      });
  };
  useEffect(() => {
    ask(toQuestion(value), false);
    return () => {
      latest.current += 1;
    };
    // Once, with the question the page opens on.
  }, []);

  return (
    <>
      <h1 className="oz-title">Reports</h1>
      <div className="oz-actions oz-actions--wrap" role="group" aria-label="Ready questions">
        {ready.map((question) => (
          <Button
            key={question.label}
            kind="link"
            onClick={() => {
              setValue(question.choices);
              ask(toQuestion(question.choices));
            }}
          >
            {question.label}
          </Button>
        ))}
      </div>
      <ReportForm can={can} value={value} busy={busy} onChange={setValue} onAsk={() => ask(toQuestion(value))} />
      {/* One line for screen readers, which would read out every row of a table that announces itself. */}
      <p role="status" className={busy ? "oz-muted" : "oz-sr"}>
        {busy ? "Adding it up…" : answer === null ? "" : `${titleOf(answer.question)}: ${answer.report.matched.toLocaleString("en-US")} ${answer.report.matched === 1 ? "row" : "rows"}`}
      </p>
      <div ref={shown}>
        {failed !== null && <Notice state="stopped" title="The report could not be made" detail={failed} />}
        {answer !== null && <Answer {...answer} currency={workspace.currency} onMore={() => ask({ ...answer.question, limit: MOST_ROWS })} />}
      </div>
    </>
  );
}
