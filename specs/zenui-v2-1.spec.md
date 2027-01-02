# ZenUI v2.1 — Actions and the Menu — Technical Specification

> **Status:** Frozen (Human Gate #1 — 2027-01-02) • **Packages:** `apps/web` (`AGPLv3`)
> **Depends On:** [zenui-v2](./zenui-v2.spec.md) and [setup](./setup.spec.md), both of which it amends (section 7)
> **Amended by:** [record-page](./record-page.spec.md) section 5. The account panel has a third preference, where the menu is. "The top bar is removed" (section 4) holds for the menu at the side; the menu at the top is a bar of its own. Section 4 of that spec adds one exception to section 3 here: the Trail's `plain` "Add note" button may be in view together with the `main` button of an open form.
> **Amended by [phone](./phone.spec.md) section 3:** below 900px every control is at least 44px high and text fields use 16px text, whatever the row height. Tables still scroll inside their own frame, except on a proposal, where changes and new lines become blocks, and for the figures on Today that have two numbers. A table row that holds a link or a control grows to 44px.

## 1. Problem (checked in the running app, `daaf78a`)

- **The one-main-button rule does not hold.** Settings shows three ink buttons at once: "New account", "Open next year" and "Change limits". `setup.spec.md` section 7 asks for one main button per list, so a page with three lists gets three.
- **Row actions are boxed buttons.** Settings has ten outlined "Edit" buttons in one column, 15 buttons in view.
- **On a phone the menu fills the screen.** At 375px the 11 menu items wrap to three rows, followed by the account, company, sign out, row height and theme. The page title starts about 380px down.
- **Row height and theme have a bar of their own** on every page, though a person sets them once.
- **The menu is a flat list of 11.** Daily work, setup and administration look the same. "Agent tools" is a reference list of 24 tool names with its own menu entry.

## 2. Rules

1. **Ink saves or decides.** The main button is the one that sends a form or confirms a decision. A button that only opens a form is never ink.
2. **A row action is a word, not a box.**
3. **The menu shows kinds of work,** and on a small screen it stays closed until asked for.

## 3. Actions

`Button` gets a fourth kind, `link`. The four kinds:

| Kind | Look | Used for | Examples |
|---|---|---|---|
| `main` | Ink, filled | Sending a form or confirming a decision. At most one in view. | "Add product", "Approve", "Sign in" |
| `plain` | Outlined | Opening a form from a section heading, and secondary buttons in a form or notice. At most one per section heading. | "New account", "Cancel", "Dismiss" |
| `link` | Underlined ink text, no box | An action on one row of a table. | "Edit", "Move", an invoice number that opens the invoice |
| `danger` | Outlined in `stop` | Sending a form that takes something away. | "Close period", "Reject" |

- A destructive action on a row that asks for confirmation is a `link` in the `stop` colour. Only "Close" a period is one today, because it opens a confirmation page. "Revoke" and "Remove" act at once, so they stay boxed `danger` buttons (section 9).
- A `link` is still a `<button>`. A table row is the same height with or without one, and its click area is as high as the row: 32, 40 or 48px.
- A `link` has an underline at rest. Colour alone never marks it as an action.
- Buttons that change: the three section buttons on Settings and those on Inventory and Contacts become `plain`, as do the ones setup PR B adds to its lists. "Try again" after a failed load becomes `plain`. Every button inside a table cell becomes `link`.
- The focus ring, disabled state and labels follow `zenui-v2.spec.md`.

## 4. Menu

### Groups

The workspace registry gets a `group` for every entry. The menu shows the groups in this order with a `line` divider between them. There are no group headings on screen; each group has a name for screen readers.

| Group | Screen reader name | Pages |
|---|---|---|
| `work` | Work | Today, Approvals, Accounting, Sales, Inventory, Purchasing, Contacts |
| `setup` | Setup | Settings |
| `people` | People | Agents, Members |

A group with no page the person may open is not shown, and neither is its divider. Pages that later slices add join a group in the registry.

### Agent tools

"Agent tools" leaves the menu. Its table becomes the last section of the Agents page, under the heading "What agents can do". The `agent-tools` entry leaves the registry.

This changes who sees it: today every member can open Agent tools, and only a role with `members:manage` can open Agents. The list describes what an agent may be allowed to do, which only matters to the person who creates agents. No API or permission changes.

### Account and preferences

- The top bar is removed. Page content starts at the top of the main area.
- The menu's foot shows the company choice and one `plain` button labelled with the person's email.
- That button opens the account panel: row height, theme, "Sign out" and the licence line. The panel floats above the page with `--oz-shadow-float`, which so far nothing uses.
- The panel is a disclosure: the button has `aria-expanded`, Escape or a click outside closes it, and focus returns to the button.
- Stored preferences keep their keys and values (`I-UI-10` stays).

### Small screens (below 900px, the current breakpoint)

```
+--------------------------------+
| ozeno              [ Menu  2 ] |
+--------------------------------+
| Sales                          |
| ...                            |
```

- The side menu becomes one bar: the logo and a `plain` "Menu" button at least 44px high.
- While proposals wait, the button also shows their count, read out as "Menu, 2 waiting".
- "Menu" opens the groups as a single column under the bar, followed by the company choice and the account controls in line, without a second panel. The page moves down; nothing covers it.
- Choosing a page closes the menu and moves focus to the page's `h1`. Escape closes it and returns focus to the button.
- With the menu closed, the bar is at most 64px high.

## 5. Out of Scope

- Table length and width, line length of text, date formats and names instead of ids (findings 4 and 5 of the review).
- Touch sizes of checkboxes and of the row-height choice, and the unused `--oz-text-reading` token.
- New tokens. This slice adds none.
- Any change to the API, the database, permissions or the words of existing buttons.

## 6. Invariants

- `I-UI-11` For every screen and every form page, rendered for each role: at most one `main` button is in the document, and none is inside a table or a section heading.
- `I-UI-12` Every button inside a table cell is a `link`, except a `danger` button that acts without confirmation (section 9). No section heading holds more than one button.
- `I-UI-13` The menu shows each page a role may open exactly once, in the group order of section 4. Dividers number one fewer than the groups shown.
- `I-UI-14` No page named "Agent tools" exists. A role with `members:manage` sees the tool list on Agents; a role without it sees neither.
- `I-UI-15` The stylesheet gives `link` an underline at rest and no border or background.

`I-UI-05` to `I-UI-10` stay. Before "ship", every screen is also viewed at 375px with the menu closed and open, in both themes, and by keyboard alone: open the menu, choose a page, open the account panel, change the theme, close with Escape.

## 7. Documents that change with the code

- `zenui-v2.spec.md`: a note at the top that this spec replaces the `Button` row of section 6 and the "Menu" and "Small screens" lines of section 7.
- `setup.spec.md`: a note that "Each list gets one main button" in section 7 now reads "one button in its heading", in the `plain` kind.
- `docs/ARCHITECTURE.md` section 4 and the README: the button kinds and the menu groups.

## 8. Delivery

One PR. It changes `App.tsx`, `styles.css` and most screens, which setup PRs B and C also change. **Order:** after setup PR B is merged, so its new lists are converted once; setup PR C then follows these rules from the start.

## 9. Decided at freeze

1. **Agent tools moves behind `members:manage`,** as a section of the Agents page.
2. **The small-screen menu pushes the page down.** No panel over the page.
3. **Destructive row actions stay boxed.** "Remove" a member and "Revoke" an agent or invitation act on one click, with no confirmation, so they stay `danger` buttons until a slice gives them one. "Close" a period opens a confirmation page, so it becomes a `stop` link.
