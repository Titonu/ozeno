import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { PreviewChangeDto, ProposalDetailDto, ProposalDto } from "../src/api";
import { PHONE_UP_TO } from "../src/preferences";
import { byModule, changeCount } from "../src/preview";
import { Approvals, CannotOpenProposal, isGone } from "../src/screens/Approvals";
import { ProposalView } from "../src/screens/ProposalView";
import { ApiError } from "../src/api";
import { LedgerTable } from "../src/ui/LedgerTable";
import { Notice } from "../src/ui/Notice";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const tokens = read("../../../packages/zenui/tokens/ozeno-tokens.css");
const css = read("../src/styles.css").replace(/\/\*[\s\S]*?\*\//g, "");

/** Both values of a token: the light block comes first in the file, the dark one second. */
function token(name: string): string[] {
  const values = [...tokens.matchAll(new RegExp(`--oz-${name}:\\s*(#[0-9A-F]{6});`, "gi"))].map((match) => match[1]!.toUpperCase());
  expect(values.length, name).toBeGreaterThan(0);
  return values;
}

/** Every rule of every block with this exact condition. The phone rules are a block of their own. */
function inside(condition: string): { selector: string; body: string }[] {
  const found: { selector: string; body: string }[] = [];
  const opening = `@media ${condition} {`;
  for (let start = css.indexOf(opening); start >= 0; start = css.indexOf(opening, start + 1)) {
    let depth = 0;
    let end = start;
    for (let at = css.indexOf("{", start); at < css.length; at += 1) {
      depth += css[at] === "{" ? 1 : css[at] === "}" ? -1 : 0;
      if (depth === 0) {
        end = at;
        break;
      }
    }
    const block = css.slice(css.indexOf("{", start) + 1, end);
    found.push(...[...block.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selector: m[1]!.trim().replace(/\s+/g, " "), body: m[2]!.trim().replace(/\s+/g, " ") })));
  }
  return found;
}
const phone = inside(`(max-width: ${PHONE_UP_TO}px)`);
const bodyOf = (selector: string) =>
  phone
    .filter((rule) => rule.selector.split(/,\s*/).includes(selector))
    .map((rule) => rule.body)
    .join(" ");

describe("I-PHONE-13: the colours around an installed app are not Jade or Indigo", () => {
  const manifest = JSON.parse(read("../public/manifest.webmanifest")) as { name: string; start_url: string; display: string; background_color: string; theme_color: string; icons: { src: string; sizes: string; purpose: string }[] };
  const page = read("../index.html");
  const forbidden = [...token("truth"), ...token("agent"), ...token("truth-tint"), ...token("agent-tint")];

  it("uses the surface token in the manifest", () => {
    expect(manifest.background_color.toUpperCase()).toBe(token("surface")[0]);
    expect(manifest.theme_color.toUpperCase()).toBe(token("surface")[0]);
    expect(forbidden).not.toContain(manifest.background_color.toUpperCase());
    expect(forbidden).not.toContain(manifest.theme_color.toUpperCase());
  });

  it("uses the surface token in the page, and reads the token for the theme on screen", () => {
    const colour = /<meta name="theme-color" content="(#[0-9A-F]{6})"/i.exec(page)?.[1]?.toUpperCase();
    expect(colour).toBe(token("surface")[0]);
    expect(forbidden).not.toContain(colour);
    const source = read("../src/preferences.ts");
    expect(source).toMatch(/getPropertyValue\("--oz-surface"\)/);
    expect(source).not.toMatch(/--oz-(truth|agent)/);
  });

  it("names the app, starts at the root without browser bars, and has the three icons", () => {
    expect(manifest.name).toBe("Ozeno");
    expect(manifest.start_url).toBe("/");
    expect(manifest.display).toBe("standalone");
    expect(manifest.icons.map((icon) => `${icon.sizes} ${icon.purpose}`)).toEqual(["192x192 any", "512x512 any", "512x512 maskable"]);
    for (const icon of manifest.icons) {
      const bytes = readFileSync(new URL(`../public${icon.src}`, import.meta.url));
      // A PNG says its width and height in its first chunk.
      expect(bytes.subarray(1, 4).toString("latin1"), icon.src).toBe("PNG");
      expect(`${bytes.readUInt32BE(16)}x${bytes.readUInt32BE(20)}`, icon.src).toBe(icon.sizes);
    }
  });

  it("links the manifest and an icon for an iPhone, and lets the page reach under the phone's bars", () => {
    expect(page).toContain('<link rel="manifest" href="/manifest.webmanifest" />');
    expect(page).toContain('<link rel="apple-touch-icon" href="/icons/ozeno-180.png" />');
    expect(page).toMatch(/<meta name="viewport" content="[^"]*viewport-fit=cover/);
    // Zooming stays allowed.
    expect(page).not.toMatch(/user-scalable|maximum-scale/);
  });
});

describe("the rules for every page on a phone (specs/phone.spec.md §3)", () => {
  it("uses the width the app uses", () => {
    expect(PHONE_UP_TO).toBe(900);
    expect(phone.length).toBeGreaterThan(20);
  });

  it("makes every kind of control at least 44px high, whatever the row height", () => {
    for (const control of [".oz-btn", ".oz-act", ".oz-lines .oz-act", ".oz-choice label", ".oz-checks label", ".oz-search-popup li", 'input:not([type="checkbox"]):not([type="radio"])', "select", ".oz-nav", ".oz-side-bar .oz-menu-toggle"]) {
      expect(bodyOf(control), control).toMatch(/min-height:\s*44px/);
    }
    // Controls in a table lose the height that follows the row.
    for (const control of [".oz-act", ".oz-table .oz-btn", '.oz-table input:not([type="checkbox"]):not([type="radio"])', ".oz-table select"]) {
      expect(bodyOf(control), control).toMatch(/(^|[;\s])height:\s*auto/);
    }
    expect(phone.filter((rule) => /density/.test(rule.selector) && /(^|[;\s])(min-)?height:/.test(rule.body))).toEqual([]);
  });

  it("gives text fields 16px or more, in every row height", () => {
    const fields = phone.find((rule) => rule.selector.split(/,\s*/).includes("textarea") && /font-size/.test(rule.body));
    expect(fields?.body).toMatch(/font-size:\s*max\(16px, 1em\)/);
    expect(fields?.selector.split(/,\s*/)).toEqual(expect.arrayContaining(["input", "select", "textarea", '[data-density="compact"] .oz-table input', '[data-density="compact"] .oz-table select']));
  });

  it("is as high as the visible screen and keeps clear of the phone's own bars", () => {
    expect(bodyOf(".oz-app")).toMatch(/min-height:\s*100dvh/);
    expect(bodyOf(".oz-side")).toMatch(/env\(safe-area-inset-top\)/);
    expect(bodyOf(".oz-side")).toMatch(/env\(safe-area-inset-left\).*env\(safe-area-inset-right\)/);
    expect(bodyOf(".oz-content")).toMatch(/env\(safe-area-inset-left\).*env\(safe-area-inset-right\).*env\(safe-area-inset-bottom\)/);
  });

  it("lets Approve and Reject come after the changes, and keeps them in view only at a desk", () => {
    expect(bodyOf(".oz-bar")).toMatch(/position:\s*static/);
    const desk = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find((m) => m[1]!.trim() === ".oz-bar");
    expect(desk?.[2]).toMatch(/position:\s*sticky/);
  });

  it("turns a stacking table and the changes into blocks, and shows the count of changes", () => {
    expect(bodyOf(".oz-table--stack td")).toMatch(/display:\s*(block|flex)/);
    expect(bodyOf(".oz-table--stack td")).toMatch(/white-space:\s*normal/);
    expect(bodyOf(".oz-table--stack td::before")).toMatch(/content:\s*attr\(data-label\)/);
    expect(bodyOf(".oz-changes td")).toMatch(/display:\s*block/);
    expect(bodyOf(".oz-changes .oz-num::before")).toMatch(/content:\s*attr\(data-label\)/);
    expect(bodyOf(".oz-change-count")).toMatch(/display:\s*block/);
    expect(css).toMatch(/\.oz-change-count\s*\{\s*display:\s*none/);
  });
});

const line = (no: string): PreviewChangeDto => ({
  module: "purchase",
  table: "purchase_order_lines",
  operation: "insert",
  record: { order_id: "po-1", line_id: `line-${no}` },
  fields: [
    { field: "unit_price", before: null, after: "410000.000000" },
    { field: "ordered_qty", before: null, after: "9.000000" },
  ],
  hiddenFields: 0,
});
const order: PreviewChangeDto = { module: "purchase", table: "purchase_orders", operation: "insert", record: { id: "po-1" }, fields: [{ field: "status", before: null, after: "quote_requested" }], hiddenFields: 0 };
const entry: PreviewChangeDto = { module: "accounting", table: "invoices", operation: "update", record: { id: "inv-1" }, fields: [{ field: "status", before: "posted", after: "paid" }], hiddenFields: 0 };

const proposal = (changes: readonly PreviewChangeDto[], status: ProposalDto["status"] = "pending"): ProposalDetailDto => ({
  id: "0b8f6d0e-3c1a-4c55-9d7e-2f1a6b7c8d9e",
  action: "purchase.order.create",
  title: "Create a purchase order",
  module: "purchase",
  subject: "Toko Cat Warna Alam, 9 Teak oil",
  agent: { id: "a", name: "Kayu Raya assistant" },
  reason: null,
  status,
  createdAt: "2027-01-01T00:00:00.000Z",
  expiresAt: "2027-01-08T00:00:00.000Z",
  decidedBy: null,
  decidedAt: null,
  decisionReason: null,
  input: {},
  preview: { version: 1, createdAt: "2027-01-01T00:00:00.000Z", changes, hiddenChanges: 0 },
});

describe("a proposal on a phone (specs/phone.spec.md §3)", () => {
  it("says how much changes before the changes", () => {
    expect(changeCount([])).toBe("");
    expect(changeCount(byModule([order]))).toBe("1 change in Purchasing");
    expect(changeCount(byModule([order, line("1")]))).toBe("2 changes in Purchasing");
    expect(changeCount(byModule([entry, order, line("1"), line("2")]))).toBe("4 changes: 3 in Purchasing, 1 in Accounting");
    const shown = renderToStaticMarkup(<ProposalView proposal={proposal([entry, order, line("1"), line("2")])} scale={0} />);
    expect(shown).toMatch(/<p class="oz-change-count tabular-nums">4 changes: 3 in Purchasing, 1 in Accounting<\/p>.*<h3/);
    expect(renderToStaticMarkup(<ProposalView proposal={proposal([])} scale={0} />)).not.toContain("oz-change-count");
  });

  it("gives every value the word of its column, so a block can say Now and If approved", () => {
    const shown = renderToStaticMarkup(<ProposalView proposal={proposal([entry])} scale={0} />);
    expect(shown).toMatch(/<td class="oz-num oz-muted" data-label="Now">Posted<\/td>/);
    expect(shown).toMatch(/<td class="oz-num" data-label="If approved">.*Paid.*<\/td>/);
    const decided = renderToStaticMarkup(<ProposalView proposal={proposal([entry], "approved")} scale={0} />);
    expect(decided).toContain('data-label="Before"');
    expect(decided).toContain('data-label="After"');
  });

  it("leaves the empty Now of a new record out of its block, and keeps it for screen readers at a desk", () => {
    const shown = renderToStaticMarkup(<ProposalView proposal={proposal([order])} scale={0} />);
    expect(shown).toMatch(/<td class="oz-num oz-muted oz-none" data-label="Now"><span class="oz-sr">None<\/span><\/td>/);
  });

  it("makes each new line a block with every field named", () => {
    const shown = renderToStaticMarkup(<ProposalView proposal={proposal([order, line("1"), line("2")])} scale={0} />);
    expect(shown).toContain("oz-table--stack oz-table--rows");
    expect(shown).toMatch(/data-label="Unit price">410,000</);
    expect(shown).toMatch(/data-label="Ordered quantity">9</);
    expect(shown.match(/data-label="Unit price"/g)).toHaveLength(2);
  });

  it("breaks a long word in anything the proposal shows, so the page never scrolls sideways", () => {
    expect(bodyOf(".oz-decision--alone")).toMatch(/overflow-wrap:\s*anywhere/);
    // Nothing inside switches it off again, apart from the one-line reason in the list.
    const off = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((m) => /overflow-wrap:\s*normal|word-break:\s*keep-all/.test(m[2]!));
    expect(off).toEqual([]);
  });

  it("keeps a figure with one number on one line with its name, and lets the name break", () => {
    const one = renderToStaticMarkup(<LedgerTable label="Stock" rows={[{ id: "1" }]} rowKey={(row) => row.id} empty="" stack="fit" columns={[{ head: "Figure", cell: () => "Stock value" }, { head: "Now, IDR", num: true, cell: () => "91,115,000" }]} />);
    expect(one).toContain('<table class="oz-table oz-table--fit tabular-nums">');
    expect(one).not.toContain("data-label");
    expect(bodyOf(".oz-table--fit td")).toMatch(/white-space:\s*normal/);
    expect(bodyOf(".oz-table--fit .oz-num")).toMatch(/white-space:\s*nowrap/);
    const source = read("../src/screens/Brief.tsx");
    expect(source).toContain('stack={heads.length === 1 ? "fit" : "figures"}');
  });

  it("keeps a table that does not stack as it was", () => {
    const shown = renderToStaticMarkup(<LedgerTable label="Orders" rows={[{ id: "1" }]} rowKey={(row) => row.id} empty="" columns={[{ head: "Order", cell: (row) => row.id }]} />);
    expect(shown).toContain('<table class="oz-table tabular-nums">');
    expect(shown).not.toContain("data-label");
  });
});

describe("Approvals on a phone (specs/phone.spec.md §3)", () => {
  const workspace = { tenantId: "demo", companyId: "kayu-raya", role: "owner", currency: "IDR", scale: 0, needsSetup: false, tooLong: [] };
  const done = async () => undefined;
  const waiting = proposal([order]);
  const list = { proposals: [waiting], more: false };
  const page = (more: { chosen: string | null; phone: boolean; companyName?: string }) =>
    renderToStaticMarkup(<Approvals workspace={workspace} list={list} failure={null} {...more} onChoose={() => undefined} onClose={() => undefined} onCannotOpen={() => undefined} onMessage={() => undefined} onSaved={done} onStale={done} />);

  it("opens on the list with nothing chosen", () => {
    const shown = page({ chosen: null, phone: true });
    expect(shown).toContain("Waiting for you");
    expect(shown).toContain("Create a purchase order");
    expect(shown).not.toContain("aria-current");
    expect(shown).not.toContain("Back to approvals");
    expect(shown).toMatch(/<div class="oz-decision"><\/div>/);
  });

  it("shows a chosen proposal alone, under the way back and the company's name", () => {
    const shown = page({ chosen: waiting.id, phone: true, companyName: "PT Kayu Raya" });
    expect(shown).toMatch(/Back to approvals.*Company.*<strong>PT Kayu Raya<\/strong>.*Loading…/);
    expect(shown).not.toContain("Waiting for you");
    expect(shown).not.toContain("oz-inbox");
  });

  it("keeps the list beside the proposal at a desk, and has no company line there", () => {
    const shown = page({ chosen: waiting.id, phone: false, companyName: "PT Kayu Raya" });
    expect(shown).toContain("Waiting for you");
    expect(shown).toContain('aria-current="true"');
    expect(shown).not.toContain("Back to approvals");
    expect(shown).not.toContain("PT Kayu Raya");
  });
});

describe("an address that leads nowhere (specs/phone.spec.md §4)", () => {
  it("is one page that does not say why", () => {
    const shown = renderToStaticMarkup(<CannotOpenProposal onApprovals={() => undefined} />);
    expect(shown).toBe('<h1 class="oz-title">This proposal cannot be opened</h1><div class="oz-actions"><button type="button" class="oz-btn oz-btn--plain">Open Approvals</button></div>');
  });

  it("takes unknown and not allowed for the same thing, and nothing else", () => {
    expect(isGone(new ApiError("Proposal not found", 404))).toBe(true);
    expect(isGone(new ApiError("Forbidden", 403))).toBe(true);
    expect(isGone(new ApiError("The database is busy", 503))).toBe(false);
    expect(isGone(new ApiError("Unauthorized", 401))).toBe(false);
    expect(isGone(new TypeError("Failed to fetch"))).toBe(false);
  });
});

describe("the notice of waiting proposals leads to Approvals (specs/phone.spec.md §3)", () => {
  it("has a button for where it leads", () => {
    const shown = renderToStaticMarkup(<Notice state="proposed" title="3 proposals wait for your decision" action={{ label: "Open Approvals", onClick: () => undefined }} />);
    expect(shown).toMatch(/3 proposals wait for your decision.*<button type="button" class="oz-btn oz-btn--plain">Open Approvals<\/button>/);
    expect(renderToStaticMarkup(<Notice title="Saved" />)).not.toContain("<button");
  });
});
