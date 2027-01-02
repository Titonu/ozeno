import { useEffect, useState, type ReactNode } from "react";
import { formatAmount } from "@ozeno/zenui";
import { fetchChain, type ChainDocumentsDto, type ChainDto, type ChainHiddenDto, type ChainKind, type ChainStepDto, type MoneyDto } from "../api";
import { invoiceName, purchaseName, saleName } from "../documents";
import type { RecordKind } from "../records";
import { statusOf } from "../status";
import { Button } from "../ui/Button";
import { StateMark } from "../ui/StateMark";
import type { ScreenProps } from "./shared";

/**
 * Where a record stands (specs/record-page.spec.md §3): its order, what moved, what was invoiced and
 * what was paid, one step each. Every word and number comes from the server; nothing is added up here.
 */

type Links = Pick<ScreenProps, "openRecord" | "mayOpenRecord">;

const NAMES: Readonly<Record<ChainStepDto["step"], string>> = { order: "Order", delivery: "Delivery", receipt: "Receipt", invoice: "Invoice", bill: "Bill", payment: "Payment" };

/** What an order's status says about a step this person's role may not read. */
const TOLD: Readonly<Record<NonNullable<ChainHiddenDto["told"]>, string>> = {
  invoiced: "Invoiced",
  not_invoiced: "Not invoiced yet",
  nothing_received: "Nothing received yet",
  part_received: "Partly received",
  received: "Received",
  billed: "Billed",
};
const HIDDEN = "Not shown for your role";

const amount = (money: MoneyDto): string => formatAmount(money.minorUnits, money.scale);

interface Shown {
  readonly words: ReactNode;
  /** The figures under the words, each with its name. */
  readonly figures?: readonly (readonly [name: string, value: string])[];
}

/** The seal only when the ledger holds the document. A void one gets none. */
function documentStatus(status: string): ReactNode {
  if (status === "voided") {
    return "Voided";
  }
  const shown = statusOf("invoice", status);
  return shown.posted ? <StateMark state="posted">{shown.word}</StateMark> : shown.word;
}

function link(kind: RecordKind, id: string, name: string, here: boolean, { openRecord, mayOpenRecord }: Links): ReactNode {
  return here || !mayOpenRecord(kind) ? (
    name
  ) : (
    <Button kind="link" aria-label={`Open ${name}`} onClick={() => openRecord(kind, id)}>
      {name}
    </Button>
  );
}

function documents(step: ChainDocumentsDto, links: Links): Shown {
  const [first, ...rest] = step.documents;
  if (first === undefined) {
    return { words: step.step === "bill" ? "Not billed yet" : "Not invoiced yet" };
  }
  if (rest.length === 0) {
    return {
      words: (
        <>
          {link("invoice", first.id, invoiceName(first), step.here, links)}
          <span>{documentStatus(first.status)}</span>
        </>
      ),
      figures: [["Total", amount(first.total)]],
    };
  }
  return {
    words: (
      <>
        <span>{step.documents.length} bills</span>
        <span className="oz-strip-list">
          {step.documents.map((document) => (
            <span key={document.id}>{link("invoice", document.id, invoiceName(document), false, links)}</span>
          ))}
        </span>
      </>
    ),
    ...(step.total === undefined ? {} : { figures: [["Total", amount(step.total)]] }),
  };
}

/** `buying` turns the words around: a bill is paid, an invoice is received. */
function shown(step: ChainStepDto, buying: boolean, links: Links): Shown {
  if (step.restricted) {
    return { words: step.told === undefined ? HIDDEN : TOLD[step.told] };
  }
  if (step.step === "order") {
    const sale = step.kind === "sales_order";
    const name = step.number === undefined ? "Order" : sale ? saleName({ number: step.number }) : purchaseName({ number: step.number });
    return {
      words: (
        <>
          {!step.here && link(step.kind, step.id, name, false, links)}
          <span>{statusOf(sale ? "salesOrder" : "purchaseOrder", step.status).word}</span>
        </>
      ),
      figures: [["Date", step.date]],
    };
  }
  switch (step.step) {
    case "invoice":
    case "bill":
      return documents(step, links);
    case "delivery":
    case "receipt": {
      const done = step.step === "delivery" ? "delivered" : "received";
      const lines = `${step.done} of ${step.of} ${step.of === 1 ? "line" : "lines"}`;
      const words = { not_needed: `Nothing to ${step.step === "delivery" ? "deliver" : "receive"}`, none: `Nothing ${done} yet`, part: `${lines} ${done}`, all: `All ${done}` }[step.state];
      return { words, ...(step.state === "none" || step.state === "all" ? { figures: [["In full", lines]] } : {}) };
    }
    case "payment": {
      if (step.state === "not_due") {
        return { words: "Nothing due" };
      }
      const got = buying ? "paid" : "received";
      return {
        words: { none: `Nothing ${got} yet`, part: `Part ${got}`, paid: "Paid" }[step.state],
        figures: [[buying ? "Paid" : "Received", amount(step.received)], ["Open", amount(step.open)], ...(step.dueDate === undefined ? [] : [["Due on", step.dueDate] as const])],
      };
    }
  }
}

/** The steps, given the answer. Drawn as one surface with a line between steps. */
export function Strip({ chain, ...links }: { readonly chain: ChainDto } & Links) {
  const buying = chain.steps.some((step) => step.step === "bill" || step.step === "receipt" || (step.step === "order" && step.kind === "purchase_order"));
  const here = (step: ChainStepDto) => "here" in step && step.here === true;
  const hasAmount = chain.steps.some((step) => !step.restricted && ((step.step === "payment" && step.state !== "not_due") || ((step.step === "invoice" || step.step === "bill") && step.documents.length > 0)));
  return (
    <>
      <ol className="oz-strip tabular-nums">
        {chain.steps.map((step) => {
          const { words, figures } = shown(step, buying, links);
          return (
            <li key={step.step} aria-current={here(step) ? "page" : undefined}>
              <span className="oz-strip-name">
                {NAMES[step.step]}
                {here(step) && <span className="oz-muted">, this page</span>}
                {step.proposed === true && (
                  <span className="oz-proposed">
                    <StateMark state="proposed" />
                  </span>
                )}
              </span>
              <span className="oz-strip-words">{words}</span>
              {figures !== undefined && (
                <dl>
                  {figures.map(([name, value]) => (
                    <div key={name}>
                      <dt>{name}</dt>
                      <dd>{value}</dd>
                    </div>
                  ))}
                </dl>
              )}
            </li>
          );
        })}
      </ol>
      {hasAmount && <p className="oz-muted oz-strip-caption">Amounts in {chain.currency}</p>}
    </>
  );
}

/**
 * Loads the steps for one record, and again whenever `version` changes: the page passes the loaded
 * company data, which is replaced after every save.
 */
export function WhereItStands({ kind, id, version, ...links }: { readonly kind: ChainKind; readonly id: string; readonly version: unknown } & Links) {
  const [chain, setChain] = useState<ChainDto | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let current = true;
    setFailed(false);
    fetchChain(kind, id).then(
      (loaded) => current && setChain(loaded),
      () => current && setFailed(true),
    );
    return () => {
      current = false;
    };
  }, [kind, id, version, attempt]);

  return (
    <section aria-labelledby="oz-strip-title">
      <h2 id="oz-strip-title" className="oz-section">
        Where it stands
      </h2>
      {chain !== null && !failed ? (
        <Strip chain={chain} {...links} />
      ) : failed ? (
        <p>
          This could not be loaded. <Button kind="link" onClick={() => setAttempt(attempt + 1)}>Try again</Button>
        </p>
      ) : (
        <p className="oz-muted">Loading…</p>
      )}
    </section>
  );
}
