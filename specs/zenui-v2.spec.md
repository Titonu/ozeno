# ZenUI v2 — Pencil and Ink — Technical Specification

> **Status:** Frozen (Human Gate #1 — 2027-01-02) • **Packages:** `packages/zenui` (`MIT`), `apps/web` (`AGPLv3`)
> **Depends On:** [web](./web.spec.md), which it amends (section 9). **Related:** [proposals](./proposals.spec.md), section 8

> **Amended by:** [zenui-v2-1](./zenui-v2-1.spec.md) (2027-01-02), which replaces the `Button` row of section 6 and the "Menu" and "Small screens" lines of section 7.

## 1. Problem (checked in the code)

- **Jade does not mean "posted".** It is also the main button, the sign-in button and every success message, including "Invitation created". Every invoice status has a Jade pill, even `draft` and `voided`.
- **The app icons** use Jade and Indigo as module colours.
- **Contrast is too low.** Muted text in the dark theme is 3.82:1 on cards, and the minimum is 4.5:1. Input borders in the light theme are 1.6:1, and the minimum is 3:1.
- **State depends on colour alone.** In greyscale, Jade and Amber look the same.
- **The choice of theme and row height is lost on every reload.**
- **Every page view calls Google Fonts**, also on a self-hosted server without internet access.
- **Internal words reach users:** "P1 Zero-State Wedge", "Zero-Drift Invoice Bridge", "emitted StageTransitionEvent".

## 2. Rules

1. **Dashed means proposed.** A value an agent suggests has a dashed Indigo edge until the database commits it.
2. **Posted is quiet.** Posted data is plain ink. The Ozeno mark in Jade is the seal that confirms it.
3. **Buttons are ink.** The only coloured button is a destructive one.
4. **Every state has a shape and a word.** Colour is the third signal.

The contract in `AGENTS.md` stays: Ozeno Jade is committed ledger truth, Zenith Indigo is an agent's proposal. This spec makes it stricter: neither colour is used for anything else in the product.

## 3. Tokens

### Colour

| Token | Light | Dark | Use |
|---|---|---|---|
| `--oz-canvas` | `#ECEFEC` | `#121815` | Page |
| `--oz-surface` | `#FFFFFF` | `#1B2320` | Tables and sheets |
| `--oz-sunken` | `#F5F7F5` | `#232D28` | Hovered and selected rows |
| `--oz-line` | `#D3DAD5` | `#36423C` | Dividers, never the edge of a control |
| `--oz-edge` | `#7C8982` | `#7B8A82` | Borders of inputs and buttons |
| `--oz-muted` | `#55615A` | `#A3B0A9` | Secondary text |
| `--oz-ink` | `#16201B` | `#EDF2EF` | Text, main buttons, focus |
| `--oz-on-ink` | `#FFFFFF` | `#1B2320` | Text on ink |
| `--oz-truth` / `--oz-truth-tint` | `#08795A` / `#DDF3EA` | `#4FD9AE` / `#153A2F` | Confirmed by the ledger |
| `--oz-agent` / `--oz-agent-tint` | `#3D3FA3` / `#EAEAF9` | `#B4B6F8` / `#2A2B50` | Proposed by an agent |
| `--oz-attention` / `--oz-attention-tint` | `#7A5200` / `#FBEFD2` | `#F2C35B` / `#3D3013` | Needs a look |
| `--oz-stop` / `--oz-stop-tint` | `#A82A22` / `#FBE6E3` | `#FF9E93` / `#4A201C` | Stopped by a rule, errors, destructive |
| `--oz-chart-1` | `#0974A6` | `#3B95CA` | First series, cash in, Money apps |
| `--oz-chart-2` | `#C16739` | `#C67630` | Second series, cash out, Goods apps |
| `--oz-chart-3` | `#7F3471` | `#B0508F` | Third series, Selling apps |
| `--oz-chart-4` | `#5F943F` | `#7FA04A` | Fourth series, Work apps |
| `--oz-on-chart` | `#FFFFFF` | `#121815` | Icon shapes on a tile |

Chart colours are for marks, never for text or state. The ordered chart scale is added with the first chart that needs it.

### Type, shape and space

- **Plus Jakarta Sans** for page sentences, titles and section headings: 40, 28 and 20px, weight 600.
- **Hanken Grotesk** for everything else, numbers included: 16, 14 and 13px. Nothing is smaller than 13px. `.tabular-nums` keeps figures in columns without a mono font. A system mono font is used only for code, hashes and links.
- Radius: 4px for marks, 6px for controls, 10px for sheets. No pills.
- One shadow, for things that float. Sheets have a `line` border.
- Row heights stay 32, 40 and 48px, and the 4px spacing scale stays.
- The focus ring is 2px of ink, 3px away from the control.

### Files

- `ozeno-tokens.dtcg.json` and `ozeno-tokens.css` are both rewritten with these tokens only. The 12-step ramps, the sky colour, `--oz-viz-*` and `--oz-app-*` go. Only `apps/web` uses this package, so no old names are kept.
- **This replaces the three token tiers with one.** Each token is named by its use and holds its value in each theme. To rebrand, change the values in the token file. The price: there is no ready-made ramp to pick extra shades from.
- Both font families come from npm (`@fontsource-variable/*`, OFL-1.1) and are bundled into the app. The links to Google Fonts are removed.

## 4. `@ozeno/zenui`

It stays free of React: tokens and helpers only. Components live in `apps/web/src/ui/` until a second app needs them.

- `formatMinorUnits` writes the currency code for every currency: `USD 1,250.00`, `IDR 1,250,000`. The `$` special case goes, because several currencies use that sign.
- New `formatAmount(minorUnits, scale)` gives the number alone, for columns whose heading names the currency. It is exact, like `formatMinorUnits`: no JS `number` for money.
- Negative amounts keep the plain `-` character, so a copied amount still works in a spreadsheet.
- `getEpistemicTokenSpec` and `EpistemicState` are removed. Invariants `I-UI-06` and `I-UI-07` enforce the contract on what users actually see.

## 5. Theme and row height

- Light is the default. Dark is an equal choice, in the same place as now.
- Theme and row height are remembered in `localStorage` and applied before the first paint, also on the sign-in page. An unknown stored value, or blocked storage, gives the default.

## 6. Components (`apps/web/src/ui/`)

| Component | Rule |
|---|---|
| `StateMark` | Dashed ring "Proposed", Ozeno mark "Posted", triangle "Needs a look", crossed square "Stopped". In tables the word may be for screen readers only. |
| `Button` | Main (ink, at most one per form or view), plain, danger. The label says what happens. |
| `Field` | A visible label, then help or one error. A placeholder is never the label. |
| `Notice` | What happened, then what to do. It has the mark of its state. |
| `LedgerTable` | Numbers right, state first, currency in the column heading, totals under an ink line. |

`ProposedValue` and the change list are built with the Approvals screen, which is the first to use them.

### When the Posted seal is shown

- Invoices and bills: `posted`, `partially_paid` and `paid`. Not `draft` or `voided`.
- Sales orders: `invoiced`. Purchase orders: `billed`.
- The trial balance when it balances, and the audit chain when it verifies. If either check fails, it shows "Stopped". Both stay hidden from a role that may not read them.
- A message after an action that posted to the ledger: receive goods, post a bill, post an invoice.

Everything else is a plain word in ink. Moving a deal, inviting a member and signing in post nothing, so they get no seal. Every status is written as a word a user knows, never as a raw code such as `partially_received` or `ai_predicted`. An unknown status is shown as text without a seal.

## 7. Screens

- **Menu:** text only, selected page on `surface`, logo in one ink colour. Names: Today, Accounting, Sales, Inventory, Purchasing, Agent tools, Members. The section headings go. The menu is still built from the workspace registry.
- **Today** (was Home): one sentence and the trial balance with its proof, for roles that may read it. The metric cards go. The pipeline total moves to Sales. The audit log moves to Accounting. Stock interim is already in Purchasing and in the trial balance. Until the Approvals screen exists, Today does not mention decisions.
- **All other screens** keep their data, actions and permissions, in the new components and words.
- **Words:** sentence case, no capitals for labels, no internal names. Errors say what is wrong and what to do. Messages from the server are shown as they are.
- **Small screens:** the current breakpoint stays. Tables scroll inside their own frame, never the page.

The words are in English. Nothing in this slice changes the API, the database or permissions.

## 8. App icons

- All 48 files in `apps/web/public/brand/app-icons/` are replaced under the same names: 16 apps in light, dark and glyph.
- Each icon is one flat shape on a tile. The tile colour shows the kind of work: Money, Goods, Selling or Work in `chart-1` to `chart-4`, Platform in ink. No Jade, Indigo, ticks or gradients.
- The menu stops using them. They wait for the app launcher, which is a later slice.

## 9. Documents that change with the code

- `web.spec.md`: a note at the top that this spec replaces its theme, icon, badge and workspace descriptions and `I-UI-02`, and changes `I-UI-01`.
- `AGENTS.md` section 2, `docs/ARCHITECTURE.md` section 4 and the README table: fonts, token names and icon families. The colour contract keeps its wording.

## 10. Invariants

- `I-UI-01` (changed) Formatting money is exact for any integer and scale 0 to 6, with the currency code for every currency. `formatAmount` gives the same digits without the code.
- `I-UI-05` In both themes, every text colour is at least 4.5:1 on each background it may sit on, and `edge` and the chart colours at least 3:1. Computed from the token file.
- `I-UI-06` The stylesheet uses `--oz-truth*` only in the Posted styles and `--oz-agent*` only in the Proposed styles, and has no colour outside the tokens.
- `I-UI-07` For every invoice, sales order and purchase order status, the seal appears exactly as section 6 says. An unknown status gets none.
- `I-UI-08` The CSS and JSON token files hold the same values.
- `I-UI-09` The built app requests nothing from another host.
- `I-UI-10` A missing, unknown or unreadable stored preference gives light and 40px.

`I-UI-03` and `I-UI-04` stay. Before "ship", every screen is also viewed in both themes, in all three row heights, at 375px wide, in greyscale and by keyboard alone.

## 11. Delivery (each PR keeps CI green)

| PR | Content |
|---|---|
| A | Sections 3 to 7 and 9, all invariants |
| B | Section 8 |

**Order:** after proposals PR A, which changes some of the same documents, and before proposals PR B, so the Approvals screen is built once, in this design.

## 12. Out of Scope

- The Approvals and Agents screens (proposals PR B), and decisions on Today.
- Charts, the app launcher, and Watch, Suggest and Act controls.
- Indonesian. That slice adds the language setting, `Rp1.250.000`, amounts in words, and wording checked by an Indonesian accountant.
- Names instead of ids for customers, suppliers and products.
