import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ChainDto, ChainStepDto, DashboardData } from "../src/api";
import { holdsRecord, RECORD_WORKSPACE, targetOf } from "../src/records";
import { Strip, WhereItStands } from "../src/screens/WhereItStands";
import { WORKSPACES } from "../src/Menu";

/** specs/record-page.spec.md §3: the strip's words, and what it links to. */

const usd = (minorUnits: string) => ({ minorUnits, currency: "USD", scale: 2 });
const none = () => undefined;
const strip = (steps: readonly ChainStepDto[], may: (kind: string) => boolean = () => true, kind: ChainDto["kind"] = "sales_order") =>
  renderToStaticMarkup(<Strip chain={{ kind, id: "r1", currency: "USD", steps }} openRecord={none} mayOpenRecord={may} />);
/** The text of each step, tags removed. */
const texts = (html: string) => [...html.matchAll(/<li[^>]*>(.*?)<\/li>/g)].map(([, step]) => step!.replace(/<svg.*?<\/svg>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());

const order: ChainStepDto = { step: "order", kind: "sales_order", here: true, id: "so1", number: "7", status: "confirmed", date: "2026-07-10" };
const invoice = (status: string): ChainStepDto => ({ step: "invoice", here: false, documents: [{ id: "i1", number: "3", direction: "customer_invoice", status, total: usd("1798200") }] });

describe("the strip's words", () => {
  it("for an order that is confirmed and nothing else", () => {
    const shown = strip([order, { step: "delivery", state: "none", done: 0, of: 2 }, { step: "invoice", here: false, documents: [] }, { step: "payment", state: "not_due" }]);
    expect(texts(shown)).toEqual(["Order , this page Confirmed Date 2026-07-10", "Delivery Nothing delivered yet In full 0 of 2 lines", "Invoice Not invoiced yet", "Payment Nothing due"]);
    // No amount is shown, so no currency is named.
    expect(shown).not.toContain("Amounts in");
  });

  it("for every state of a delivery and a receipt", () => {
    const moved = (step: "delivery" | "receipt", state: "not_needed" | "none" | "part" | "all", done: number, of: number) => texts(strip([{ step, state, done, of }]))[0];
    expect(moved("delivery", "not_needed", 0, 0)).toBe("Delivery Nothing to deliver");
    expect(moved("delivery", "part", 2, 3)).toBe("Delivery 2 of 3 lines delivered");
    expect(moved("delivery", "all", 1, 1)).toBe("Delivery All delivered In full 1 of 1 line");
    expect(moved("receipt", "none", 0, 3)).toBe("Receipt Nothing received yet In full 0 of 3 lines");
    expect(moved("receipt", "part", 0, 3)).toBe("Receipt 0 of 3 lines received");
    expect(moved("receipt", "all", 3, 3)).toBe("Receipt All received In full 3 of 3 lines");
  });

  it("for an invoice that is posted, part paid, and due", () => {
    const shown = strip([order, invoice("partially_paid"), { step: "payment", state: "part", received: usd("100000"), open: usd("1698200"), dueDate: "2026-08-15" }]);
    expect(texts(shown).slice(1)).toEqual(["Invoice Invoice 3 Partly paid Total 17,982.00", "Payment Part received Received 1,000.00 Open 16,982.00 Due on 2026-08-15"]);
    expect(shown).toContain('<p class="oz-muted oz-strip-caption">Amounts in USD</p>');
    expect(shown.match(/USD/g)).toHaveLength(1);
  });

  it("gives the seal to a posted document only, and says Voided for a void one", () => {
    expect(strip([invoice("posted")])).toContain('<span class="oz-state oz-state--posted">');
    expect(strip([invoice("paid")])).toContain("oz-state--posted");
    const voided = strip([invoice("voided"), { step: "payment", state: "not_due" }]);
    expect(voided).not.toContain("oz-state");
    expect(texts(voided)).toEqual(["Invoice Invoice 3 Voided Total 17,982.00", "Payment Nothing due"]);
    expect(strip([invoice("draft")])).not.toContain("oz-state");
  });

  it("turns the words around when buying, and counts several bills", () => {
    const bills: ChainStepDto = {
      step: "bill",
      here: false,
      documents: [
        { id: "b1", number: "4", direction: "vendor_bill", status: "posted", total: usd("1000") },
        { id: "b2", number: "5", direction: "vendor_bill", status: "paid", total: usd("2000") },
      ],
      total: usd("3000"),
    };
    const shown = strip([{ ...order, kind: "purchase_order", status: "partially_received" }, { step: "receipt", state: "part", done: 1, of: 2 }, bills, { step: "payment", state: "none", received: usd("0"), open: usd("3000") }], () => true, "purchase_order");
    expect(texts(shown)).toEqual(["Order , this page Partly received Date 2026-07-10", "Receipt 1 of 2 lines received", "Bill 2 bills Bill 4 Bill 5 Total 30.00", "Payment Nothing paid yet Paid 0.00 Open 30.00"]);
    expect(texts(strip([bills, { step: "payment", state: "paid", received: usd("3000"), open: usd("0") }]))[1]).toBe("Payment Paid Paid 30.00 Open 0.00");
    expect(texts(strip([{ step: "bill", here: false, documents: [] }]))).toEqual(["Bill Not billed yet"]);
  });
});

describe("I-CHAIN-2: a step the role may not read", () => {
  it("says only what the order's status tells, with no figure and no link", () => {
    const shown = strip([order, { step: "delivery", restricted: true }, { step: "invoice", here: false, restricted: true, told: "invoiced" }, { step: "payment", restricted: true }]);
    expect(texts(shown).slice(1)).toEqual(["Delivery Not shown for your role", "Invoice Invoiced", "Payment Not shown for your role"]);
    expect(shown.slice(shown.indexOf("</li>"))).not.toMatch(/<button|<dl|Amounts in|oz-state/);
    const bought = strip([{ step: "receipt", restricted: true, told: "part_received" }, { step: "bill", here: false, restricted: true, told: "billed" }, { step: "bill", here: false, restricted: true }]);
    expect(texts(bought)).toEqual(["Receipt Partly received", "Bill Billed", "Bill Not shown for your role"]);
  });
});

describe("the strip's links", () => {
  const steps: readonly ChainStepDto[] = [{ ...order, here: false }, { ...invoice("posted"), here: true } as ChainStepDto];

  it("never links the page itself, and marks it", () => {
    const shown = strip(steps, () => true, "invoice");
    expect(shown.match(/<button/g)).toHaveLength(1);
    expect(shown).toContain('<button aria-label="Open SO 7" type="button" class="oz-act">SO 7</button>');
    expect(shown).toMatch(/<li aria-current="page"><span class="oz-strip-name">Invoice<span class="oz-muted">, this page<\/span>/);
    expect(texts(shown)[1]).toBe("Invoice , this page Invoice 3 Posted Total 17,982.00");
  });

  it("offers a link only to a page the person may open", () => {
    expect(strip(steps, () => false, "invoice")).not.toContain("<button");
    const both = strip([order, invoice("posted")], (kind) => kind !== "invoice");
    expect(both).not.toContain("<button");
    expect(strip([order, invoice("posted")])).toContain('aria-label="Open Invoice 3"');
  });

  it("holds no main button", () => {
    expect(strip([order, invoice("posted")])).not.toContain("oz-btn--main");
  });
});

describe("the section around the strip", () => {
  it("has a heading and says it is loading until the answer is there", () => {
    const shown = renderToStaticMarkup(<WhereItStands kind="sales_order" id="so1" version={0} openRecord={none} mayOpenRecord={() => true} />);
    expect(shown).toBe('<section aria-labelledby="oz-strip-title"><h2 id="oz-strip-title" class="oz-section">Where it stands</h2><p class="oz-muted">Loading…</p></section>');
  });
});

describe("openRecord: which page a record is on", () => {
  it("is a page of the menu for every kind", () => {
    expect(RECORD_WORKSPACE).toEqual({ sales_order: "sales", purchase_order: "purchasing", invoice: "accounting", journal_entry: "accounting", proposal: "approvals" });
    for (const page of Object.values(RECORD_WORKSPACE)) {
      expect(WORKSPACES.map((workspace) => workspace.id)).toContain(page);
    }
  });

  it("knows whether the loaded data holds the record", () => {
    const data = { salesOrders: [{ id: "so1" }], purchaseOrders: [{ id: "po1" }], invoices: [{ id: "i1" }], journalEntries: [{ id: "e1" }] } as unknown as DashboardData;
    expect((["sales_order", "purchase_order", "invoice", "journal_entry"] as const).map((kind, index) => holdsRecord(data, { kind, id: ["so1", "po1", "i1", "e1"][index]! }))).toEqual([true, true, true, true]);
    expect(holdsRecord(data, { kind: "invoice", id: "so1" })).toBe(false);
    expect(holdsRecord(data, { kind: "sales_order", id: "gone" })).toBe(false);
    // Its own page loads a proposal, and says so when it is gone.
    expect(holdsRecord(data, { kind: "proposal", id: "p1" })).toBe(true);
  });

  it("gives a screen its record only for its own kind", () => {
    expect(targetOf({ kind: "invoice", id: "i1" }, "invoice")).toBe("i1");
    expect(targetOf({ kind: "invoice", id: "i1" }, "journal_entry")).toBeUndefined();
    expect(targetOf(undefined, "invoice")).toBeUndefined();
  });
});
