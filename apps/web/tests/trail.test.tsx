import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ChainStepDto, TrailDto, TrailLineDto, TrailNoteDto, TrailProposalDto, TrailRunDto } from "../src/api";
import { sentenceOf, Trail, TrailLines, TrailView, whoOf } from "../src/screens/Trail";
import { Strip } from "../src/screens/WhereItStands";

/** specs/record-page.spec.md §4: the Trail's words, what it links to, and what it never holds. */

const none = () => undefined;
const owner = { type: "person", email: "owner@example.com" } as const;
const run = (what: TrailRunDto["what"], rest: Partial<TrailRunDto> = {}): TrailRunDto => ({ kind: "run", seq: 10, at: "2026-07-16T09:14:00.000Z", by: owner, what, record: "sales_order", posted: false, ...rest });
const note = (rest: Partial<TrailNoteDto> = {}): TrailNoteDto => ({ kind: "note", seq: 11, at: "2026-07-16T10:00:00.000Z", by: owner, id: "n1", body: "Call on Friday", removed: false, mayRemove: false, ...rest });
const proposal = (rest: Partial<TrailProposalDto> = {}): TrailProposalDto => ({ kind: "proposal", seq: 12, at: "2026-07-17T08:00:00.000Z", id: "p1", title: "Record a payment", subject: "Invoice 3, Acme", agent: "Sales agent", reason: "The bank shows it", status: "pending", ...rest });

const lines = (shown: readonly TrailLineDto[], may: (kind: string) => boolean = () => true, asking: string | null = null) =>
  renderToStaticMarkup(<TrailLines lines={shown} asking={asking} busy={false} onAsk={none} onRemove={none} openRecord={none} mayOpenRecord={may} />);
const texts = (html: string) => [...html.matchAll(/<li[^>]*>(.*?)<\/li>/g)].map(([, line]) => line!.replace(/<svg.*?<\/svg>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());

describe("the Trail's sentences", () => {
  it("has the words of the spec for every kind of run", () => {
    expect(sentenceOf(run("order_created"))).toBe("Order created");
    expect(sentenceOf(run("order_status", { status: "confirmed" }))).toBe("Order confirmed");
    expect(sentenceOf(run("order_status", { status: "cancelled", record: "purchase_order" }))).toBe("Order cancelled");
    expect(sentenceOf(run("delivered", { line: 2 }))).toBe("Line 2 delivered");
    expect(sentenceOf(run("received", { line: 1, record: "purchase_order" }))).toBe("Line 1 received");
    expect(sentenceOf(run("order_invoiced"))).toBe("Order invoiced");
    expect(sentenceOf(run("bill_matched", { record: "purchase_order" }))).toBe("Bill matched to the order");
    for (const [document, word] of [["invoice", "Invoice"], ["bill", "Bill"]] as const) {
      expect(sentenceOf(run("document_created", { record: "invoice", document }))).toBe(`${word} created`);
      expect(sentenceOf(run("document_posted", { record: "invoice", document }))).toBe(`${word} posted`);
      expect(sentenceOf(run("document_voided", { record: "invoice", document }))).toBe(`${word} voided`);
    }
    expect(sentenceOf(run("payment", { record: "invoice", document: "invoice" }))).toBe("Payment received");
    expect(sentenceOf(run("payment", { record: "invoice", document: "bill" }))).toBe("Payment paid");
    expect(sentenceOf(run("payment_reversed", { record: "invoice", document: "bill" }))).toBe("Payment reversed");
    expect(sentenceOf(run("changed"))).toBe("Changed");
  });

  it("names a person by email, a person who left, and the system", () => {
    expect(whoOf(owner)).toBe("owner@example.com");
    expect(whoOf({ type: "former" })).toBe("A former member");
    expect(whoOf({ type: "system" })).toBe("Ozeno");
  });
});

describe("a run", () => {
  it("carries the seal only when the server says an entry is in the ledger", () => {
    const shown = lines([run("document_posted", { record: "invoice", document: "invoice", number: "3", posted: true, amount: { minorUnits: "199800", currency: "USD", scale: 2 }, entryId: "e1" }), run("order_status", { seq: 9, status: "confirmed" })]);
    const [posted, plain] = [...shown.matchAll(/<li[^>]*>.*?<\/li>/g)].map(([line]) => line);
    expect(posted).toContain("oz-state--posted");
    expect(plain).not.toContain("oz-state");
    expect(texts(shown)[0]).toMatch(/^Invoice posted Posted Invoice 3, USD 1,998\.00 owner@example\.com, .* Open entry$/);
    expect(texts(shown)[1]).toMatch(/^Order confirmed owner@example\.com, /);
    // The seal is the only use of the truth colour's mark here, and a run never carries the agent's.
    expect(shown).not.toContain("oz-state--proposed");
    expect(shown).not.toContain("oz-trail-proposal");
  });

  it("links to its journal entry and its proposal only where this person may open them", () => {
    const carried = run("payment", { record: "invoice", document: "invoice", posted: true, entryId: "e1", proposal: { id: "p1", agent: "Sales agent" } });
    const all = lines([carried]);
    expect(texts(all)[0]).toMatch(/Proposed by Sales agent, approved by owner@example\.com, .* Open entry Open proposal$/);
    expect(all.match(/<button/g)).toHaveLength(2);
    expect(lines([carried], (kind) => kind !== "journal_entry")).not.toContain("Open entry");
    expect(lines([carried], (kind) => kind !== "proposal")).not.toContain("Open proposal");
    expect(lines([carried], () => false)).not.toContain("<button");
    // Without the proposal's words the line is an ordinary one.
    expect(texts(lines([{ ...carried, proposal: undefined }]))[0]).not.toContain("Proposed by");
  });
});

describe("a proposal", () => {
  it("that waits has the agent's edge, the Proposed mark, the agent's words marked as such, and one Review button", () => {
    const shown = lines([proposal()]);
    expect(shown).toContain('class="oz-proposed oz-trail-proposal"');
    expect(shown).toContain("oz-state--proposed");
    expect(shown).not.toContain("oz-state--posted");
    expect(texts(shown)[0]).toMatch(/^Proposed Record a payment Invoice 3, Acme The bank shows it Written by Sales agent\. Not checked by Ozeno\. Sales agent, .* Review$/);
    expect(shown.match(/<button/g)).toHaveLength(1);
    expect(shown).toContain('aria-label="Review the proposal: Record a payment" type="button" class="oz-btn oz-btn--plain"');
  });

  it("that was rejected, withdrawn or expired is a plain line", () => {
    for (const [status, words] of [["rejected", "Proposal rejected"], ["withdrawn", "Proposal withdrawn"], ["expired", "Proposal expired"]] as const) {
      const shown = lines([proposal({ status })]);
      expect(texts(shown)[0]).toMatch(new RegExp(`^${words} Record a payment Sales agent, `));
      expect(shown).not.toMatch(/oz-trail-proposal|oz-state|<button/);
    }
  });
});

describe("a note", () => {
  it("shows its text as text, and Remove only to those who may", () => {
    const shown = lines([note({ body: "<b>Call</b>\nFriday" })]);
    expect(shown).toContain("&lt;b&gt;Call&lt;/b&gt;\nFriday");
    expect(shown).not.toContain("<button");
    expect(lines([note({ mayRemove: true })])).toMatch(/<button[^>]*aria-label="Remove the note of owner@example\.com, [^"]+: Call on Friday"[^>]*class="oz-act oz-act--stop"[^>]*>Remove<\/button>/);
  });

  it("asks before it removes, in the note's own line", () => {
    const shown = lines([note({ mayRemove: true }), note({ id: "n2", seq: 9, mayRemove: true })], () => true, "n1");
    expect(texts(shown)[0]).toMatch(/Remove this note for good\? Its text is deleted\. Remove note Keep it$/);
    expect(texts(shown)[1]).toMatch(/ Remove$/);
  });

  it("that was removed says so and has no text", () => {
    const shown = lines([note({ removed: true, body: undefined })]);
    expect(texts(shown)[0]).toMatch(/^Note removed owner@example\.com, /);
    expect(shown).not.toContain("<button");
  });
});

const view = (trail: TrailDto | null, rest: Partial<Parameters<typeof TrailView>[0]> = {}) =>
  renderToStaticMarkup(
    <TrailView noun="order" show="all" trail={trail} failed={false} draft="" error={undefined} said="" busy={false} asking={null} onShow={none} onDraft={none} onWrite={none} onAsk={none} onRemove={none} onOlder={none} onAgain={none} openRecord={none} mayOpenRecord={() => true} {...rest} />,
  );

describe("the section", () => {
  it("has the note field, who can read a note, and a plain Add note button, for those who may write", () => {
    const shown = view({ lines: [note()], older: false, mayWrite: true });
    expect(shown).toMatch(/<label for="([^"]+)">Write a note<\/label><textarea id="\1" aria-describedby="\1-note" rows="3" maxLength="2000"><\/textarea><small id="\1-note">Everyone who can open this order can read it\.<\/small>/);
    expect(shown).toContain('<button type="submit" class="oz-btn oz-btn--plain">Add note</button>');
    expect(view({ lines: [], older: false, mayWrite: true }, { noun: "bill" })).toContain("Everyone who can open this bill can read it.");
    // The field is before the lines, and the filter between them.
    expect(shown.indexOf("Write a note")).toBeLessThan(shown.indexOf("oz-choice"));
    expect(shown.indexOf("oz-choice")).toBeLessThan(shown.indexOf("oz-trail-lines"));
  });

  it("has no note field for a reader who may not write", () => {
    const shown = view({ lines: [note()], older: false, mayWrite: false });
    expect(shown).not.toMatch(/Write a note|Add note|<textarea|<form/);
    expect(shown).toContain("Call on Friday");
  });

  it("offers older lines only when there are some", () => {
    expect(view({ lines: [note()], older: true, mayWrite: false })).toContain('<button type="button" class="oz-btn oz-btn--plain">Show older</button>');
    expect(view({ lines: [note()], older: false, mayWrite: false })).not.toContain("Show older");
  });

  it("says so when nothing happened, nothing matches, it is loading or it failed", () => {
    expect(view({ lines: [], older: false, mayWrite: false })).toContain("Nothing has happened yet.");
    expect(view({ lines: [], older: false, mayWrite: false }, { show: "ledger" })).toContain("Nothing under Ledger.");
    expect(view(null)).toContain("Loading…");
    expect(view(null, { failed: true })).toMatch(/The trail could not be loaded\. <button[^>]*>Try again<\/button>/);
    expect(view({ lines: [], older: false, mayWrite: true }, { error: "Write a note first." })).toMatch(/aria-invalid="true".*<small[^>]*>Write a note first\.<\/small>/);
  });

  it("holds no main button and nothing that approves or rejects, with everything shown", () => {
    const shown = view({ lines: [proposal(), run("payment", { record: "invoice", document: "invoice", posted: true, entryId: "e1", proposal: { id: "p1", agent: "A" } }), note({ mayRemove: true })], older: true, mayWrite: true }, { asking: "n1" });
    expect(shown).not.toContain("oz-btn--main");
    expect([...shown.matchAll(/<button[^>]*>(.*?)<\/button>/g)].map(([, label]) => label)).toEqual(["Add note", "Review", "Open entry", "Open proposal", "Remove note", "Keep it", "Show older"]);
  });
});

describe("I-UI-17: the Trail decides nothing", () => {
  it("holds no main button and no button that approves or rejects", () => {
    const everything = lines([proposal(), proposal({ seq: 13, status: "rejected" }), run("payment", { record: "invoice", document: "bill", posted: true, entryId: "e1", proposal: { id: "p1", agent: "A" } }), note({ mayRemove: true }), note({ id: "n2", seq: 8, mayRemove: true })], () => true, "n2");
    const section = renderToStaticMarkup(<Trail kind="sales_order" id="so1" noun="order" version={0} openRecord={none} mayOpenRecord={() => true} />);
    for (const shown of [everything, section]) {
      expect(shown).not.toContain("oz-btn--main");
      expect([...shown.matchAll(/<button[^>]*>(.*?)<\/button>/g)].map(([, label]) => label).filter((label) => /approve|reject/i.test(label!))).toEqual([]);
    }
    const source = readFileSync(new URL("../src/screens/Trail.tsx", import.meta.url), "utf8");
    expect(source).not.toMatch(/kind="main"|approveProposal|rejectProposal/);
  });

  it("is a section with its heading and the four filters, before anything is loaded", () => {
    const section = renderToStaticMarkup(<Trail kind="invoice" id="i1" noun="bill" version={0} openRecord={none} mayOpenRecord={() => true} />);
    expect(section).toContain('<section class="oz-trail" aria-labelledby="oz-trail-title"><h2 id="oz-trail-title" class="oz-section">Trail</h2>');
    expect([...section.matchAll(/<label><input type="radio"[^>]*\/>(.*?)<\/label>/g)].map(([, word]) => word)).toEqual(["All", "People", "Agents", "Ledger"]);
    // The note field is shown once the server has said this person may write.
    expect(section).not.toContain("Write a note");
  });
});

describe("the strip's Proposed chip", () => {
  const strip = (steps: readonly ChainStepDto[]) => renderToStaticMarkup(<Strip chain={{ kind: "sales_order", id: "r1", currency: "USD", steps }} openRecord={none} mayOpenRecord={() => true} />);
  const delivery: ChainStepDto = { step: "delivery", state: "none", done: 0, of: 2 };

  it("is on the step a pending proposal would change, and changes none of its words or numbers", () => {
    const plain = strip([delivery, { step: "payment", state: "not_due" }]);
    const marked = strip([{ ...delivery, proposed: true }, { step: "payment", state: "not_due" }]);
    expect(plain).not.toContain("oz-proposed");
    expect(marked.match(/oz-proposed/g)).toHaveLength(1);
    expect(marked).toMatch(/<span class="oz-strip-name">Delivery<span class="oz-proposed"><span class="oz-state oz-state--proposed">.*?<span>Proposed<\/span><\/span><\/span><\/span>/);
    expect(marked.replace(/<span class="oz-proposed">.*?<\/span><\/span><\/span>/, "")).toBe(plain);
    // Also on a step this role may not read: the chip tells only that a proposal the person may see is waiting.
    expect(strip([{ step: "payment", restricted: true, proposed: true }])).toContain("oz-proposed");
  });
});
