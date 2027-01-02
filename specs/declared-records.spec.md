# Declared Records and Custom Fields — Technical Specification

> **Status:** Frozen (Human Gate #1 — 2027-01-02), amended 2027-01-02 with the founder's approval after a review of the frozen text • **Packages:** `packages/kernel`, `modules/inventory`, `apps/server`, `apps/web` (`AGPLv3`)
> **Depends On:** [setup](./setup.spec.md), [proposals](./proposals.spec.md), [mcp-server](./mcp-server.spec.md), [page-loading](./page-loading.spec.md), [assurance](./assurance.spec.md)
> **Amends:** [setup](./setup.spec.md), [mcp-server](./mcp-server.spec.md), [proposals](./proposals.spec.md), [page-loading](./page-loading.spec.md), [kernel](./kernel.spec.md), [server](./server.spec.md), [web](./web.spec.md) and six module specs, as listed in section 10

## 1. Problem

A company cannot add a field of its own to anything in Ozeno. A distributor that needs a delivery zone on a customer, or a shelf life on a product, has nowhere to put it.

The code makes this hard to add, because nothing says in one place what a record is:

- The fields of a contact are written four times by hand: the input of its actions, the fields an agent may send, the fields kept out of the audit log, and the form on the screen.
- Each screen writes its own form. A field added on the server shows nowhere until a screen is changed.
- `ZenblockDefinition` was meant to be that one place. The server uses it only for a list of names in the health check, and three module test files check its schemas.

This slice does two things, for contacts and products only:

1. **A record kind is declared once.** Its action inputs, what an agent may send, what the audit log leaves out and its form all come from the declaration.
2. **A company adds its own fields to a kind.** They appear in the form and in a proposal's preview, with no code and no restart. An owner can open a product field to agents.

A field is seen one record at a time in this slice. The slice after it declares the lists of these two kinds, so that a field can be a column and a filter (section 13). Orders, invoices and their lines come after that.

## 2. A declared kind

A kind is a plain object of type `RecordKind`, defined in `packages/kernel/src/db/kinds.ts`.

| Part | Meaning |
|---|---|
| `key`, `label`, `plural` | `contact`, "Contact", "Contacts" |
| `entity` | Its name in the audit log and in the names a preview carries. For a contact that is `party`, and it never changes |
| `module` | Where it belongs in the menu and in previews |
| `table`, `values` | The table its records are in, and the table its custom values are in, once it has one |
| `actions` | Its create and update actions, each with its permissions. A contact has two pairs, one for sales and one for purchasing |
| `readable` | Any one of these permissions lets a caller read it |
| `id` | The name of its id in an update's input (`contactId`), and the read an agent gets ids from (`contact.list`) |
| `title` | The field that names one record, for "Edit Apex Industrial Supply" |
| `intro` | The line a new form starts with, where it has one |
| `fields` | The built-in fields, in the order a form shows them |
| `unset` | The columns of its table that no action sets, such as `parent_party_id` |

A built-in field declares:

| Part | Meaning |
|---|---|
| `key`, `column` | The name in an input and the column it is stored in |
| `label`, `hint` | What a person reads on the form |
| `describe` | What an agent reads in the tool's schema, for create and, where it differs, for update |
| `type` | `text`, `choice`, `yes_no`, `number`, `date`, `email` or `phone` |
| `max`, `options`, `words` | Length for text. For a choice, each value with the word a person sees. For yes or no, the two words, such as "In use" and "Not in use" |
| `onCreate` | `required`, `optional` or `never`, and the value a new form starts with |
| `onUpdate` | `optional` or `never`, and whether null clears it |
| `personal` | The audit log records that it was set, never its value |
| `agentMaySend` | Whether an agent's proposal may hold it |

- The contact kind is declared in the kernel, beside `parties`. The product kind is declared in `modules/inventory`.
- `apps/server/src/kinds.ts` lists the kinds. A kind has no effect until it is listed there.
- The permission to write stays on the action. Contacts keep one action for sales and one for purchasing.
- What a command does when it runs stays hand-written. Only its input is derived.
- What an agent reads of a record stays hand-written in `reads.ts`. The declaration does not say it. "Declared once" covers the inputs and the form.
- Whether a field holds text typed by a person follows from its type: `text`, `email` and `phone` do, the others do not.

**Derived from the declaration, and no longer written by hand:**

1. The `Zod` input of the kind's create and update actions, with every description.
2. The smaller input an agent may send (`agentInput`).
3. The action's `privateFields`.
4. The kind's **description**: what the server sends about it (section 5), from which one component draws the form.

The words people read and the words agents read are separate parts, because they differ today: the form says "Code" where the schema says "The product code, unique in the company." Neither changes in this slice.

**A test of the shape.** PR A also holds the declaration of a sales order with its lines, as a fixture that compiles and that nothing uses. An order needs what the two simple kinds do not: a field that points to another record, money, a quantity, a percentage, lines with a two-part key, and fields that are fixed once the order is confirmed. The fixture file holds a named list of what `RecordKind` could not say about it. A test reads that list, and the founder sees it before PR B starts. So the gaps are found before companies have rows.

## 3. Custom fields

A custom field belongs to one company and one kind.

| Part | Rule |
|---|---|
| Key | Lower-case letters, digits and `_`, 2 to 30 characters, starting with a letter. Unique in the company and kind, also against retired fields. Never changes |
| Label | 1 to 60 characters. Can change |
| Type | `text`, `number`, `date`, `yes_no` or `choice`. Never changes |
| Choices | For a choice: 1 to 50, retired ones counted. Each has a key, under the same rule as a field's key, that never changes, and a label that can. A choice can be retired and restored, not removed |
| Agents | `none`, `read` or `propose`. Always `none` for a contact field. A product field starts as `none` and can be changed once PR D is in (section 11) |
| Position | Where it stands in the form, after the built-in fields. Ties are ordered by key |

**Keys that are refused:** the keys of the kind's built-in fields, `id`, `custom`, `constructor` and `prototype`; any key that starts with `oz_`; and any key that holds `__`. The last two are kept for fields that a pack may bring later, named `<pack>__<key>`, so that a pack's field can never meet a company's.

**Values.**

| Type | Sent and answered as | Rule |
|---|---|---|
| `text` | Text | 1 to 500 characters after trimming. Half of a cut-off character is refused |
| `number` | Decimal text | `-?` then 1 to 14 digits, then optionally `.` and 1 to 6 digits. No exponent. Stored as `NUMERIC(20, 6)`. Answered without trailing zeros: `180`, `1.5` |
| `date` | `YYYY-MM-DD` | A real day from `0001-01-01` to `9999-12-31` |
| `yes_no` | `true` or `false` | |
| `choice` | The choice's key | A choice of this field that is in use |

- A number is never a JavaScript number, in the input, in storage or in an answer.
- Every custom field is optional. A record without a value has no row for it.
- A company has at most 30 fields in use for each kind, and at most 100 in all, in use or retired. Beyond that, adding one is refused.
- **Retiring** a field hides it from forms and reads. Its values stay. Restoring it brings them back. Nothing is deleted.
- A retired choice stays on the records that hold it and can no longer be chosen.

**Known limit.** Everyone who may read a product reads all of its custom fields. A field such as "Supplier price" is therefore seen by sales and warehouse staff, who may not read costs. Fields for some roles only are out of scope (section 12). The form that adds a field says so.

## 4. Actions

| Action | Permission | Agent | Does |
|---|---|---|---|
| `company.custom_field.add` | `company:configure` | no | Adds a field to a kind |
| `company.custom_field.change` | `company:configure` | no | Changes the label, the position, or adds, renames or retires choices. From PR D, also the agents setting of a product field |
| `company.custom_field.retire` | `company:configure` | no | Takes the field out of use |
| `company.custom_field.restore` | `company:configure` | no | Brings it back. Refused when 30 are in use |

Agents cannot hold `company:configure`, so no agent defines, changes or retires a field.

**Values** are written by the kind's existing actions. Each create and update action gains one optional input, `custom`: an object from field key to text, `true`, `false` or null.

- The schema of `custom` is the same for every company. It names no field. Its description says that the fields are a company's own and, from PR D, which read gives them.
- A key that is left out stays as it is. Null clears the value. An empty `custom` counts as left out.
- The command checks `custom` against the company's fields inside its own transaction.
- **One kernel function checks and writes custom values**, for every kind. No command writes a values table itself, so a later rule about values has one place to run.
- An unknown key, a retired field, a value of the wrong type or outside its rule, or a retired or unknown choice is refused. The answer names it as `custom.<key>`.
- **A person may send null for a retired field**, so that a value can always be cleared. Any other value for a retired field is refused.
- For a person an update that repeats the values a record has is saved, as an unchanged name is today.
- **An update that sends only `custom`** first checks that the record exists, and answers 404 if it does not. It sends no empty update to the record's table. The record's own audit event lists each key as `custom.<key>`.

**When an agent is behind the call** (`agentId` is set, which is also true when a person approves its proposal). These rules are in force from PR C, while every field is still `none`:

- On a product it may send only the keys of fields set to `propose`.
- A key that is unknown, retired, `none` or `read` is refused with one and the same answer, so an agent cannot learn that a field exists.
- If the field was `propose` when the agent proposed and is not when a person approves, nothing is saved and the proposal stays pending. The approver, who is a person, is told that the field is closed to agents.
- On a contact an agent sends no `custom` at all. An agent still cannot propose a contact update ([setup](./setup.spec.md) §5).
- Until PR D the input an agent may send for a product leaves `custom` out, so no tool shows an input that cannot be used. PR D adds it. The rules above stay in the kernel as a second check.

**The audit log.** A command can declare all of `custom` private. Its event then lists each key that was sent, as `custom.<key>`, a cleared one included, and holds no value. The contact actions and the product actions declare it. So the audit log, which can never be edited, holds the names of a company's fields and never a value.

## 5. Reading

**A kind's description.** `GET /api/v1/kinds/{kind}`, under any one of the kind's read permissions.

- It holds the kind's words and **one ordered list of fields**. A built-in field and a company's field have the same shape, and each says where it comes from: `ozeno` or `company`.
- A retired field is in it only for a caller with `company:configure`.
- The web asks for it when a form or the Fields section opens. The workspace answer does not change.

**One record.** `GET /api/v1/records/{kind}/{id}` gains the kinds `contact` and `product`, under any one of the kind's read permissions.

- It answers the whole record with `custom`, an object from key to value, so a form opens from the record as it is now and not from a row of a list.
- For a caller who may change the record, it also names each retired field that still holds a value here, with its label, so that it can be cleared.
- The rows of the contacts and products lists do not change. A custom field is not a list column in this slice.

**A proposal's preview.**

- People see a custom value by its field's label and a choice by its label, one line for each value. The names a signed-in person gets with a preview gain them, by kind and field key.
- A number is recorded as PostgreSQL prints it, with six decimals. The web shows it in the form of section 3.
- This is built in PR D, where a proposal can first hold a custom value.

**Agents, from PR D.**

- `custom_field.list`, with a kind: the key, label, type and choices of each field of that kind set to `read` or `propose`.
- `record.custom.get`, with a kind and an id: the values of those fields for one record, as a list of key, type and value. A field's key and a choice's key are declared as typed by a person, as the `custom` a proposal was saved with is.
- Both take the kind as an input, so a later kind adds no tool. Both need one of the kind's read permissions. For a contact they answer as for a kind with no open field.
- Both select only the fields open to agents in SQL. A closed field's value is not read and then left out.
- `contact.list`, `inventory.product.list` and every other existing answer stay as they are.
- In a preview an agent sees a custom value by its key, as it sees ids in place of names today.
- An agent's own earlier proposal keeps the input and preview it was saved with, also after the field is closed.

Filtering, sorting and searching on a custom field are not in this slice.

## 6. Web

**One form component.** `RecordForm` in `apps/web/src/ui` draws a form from a kind's description: one control for each field type, in the order of the description. The contact form and the product form use it. Their hand-written forms are removed.

- It holds no rule and no layout of its own. What is required, how long a text may be, which choices exist and in what order the fields stand come from the description.
- Every label, hint, option word, starting value, title and intro line reads as it does today, and a phone number keeps its own keyboard.
- A field the server refuses is marked by its key, built-in or `custom.<key>`.
- It sends only the fields a person changed, built-in and custom. Two people who change different fields of one record do not undo each other.
- **Someone who may read and not change** gets "View" where others get "Edit". It opens the same form with every field read-only and no button to save. This is the one new word on these screens in PR B, and it is how a viewer sees custom values.
- A number field takes decimal text and shows it with `.tabular-nums`.
- A retired field that still holds a value is shown to people who may change the record, with its value and "Clear".

**Settings gets a section "Fields"**, for people with `company:configure`.

- One table for each kind: label, type, and "In use" or "Retired". From PR D the products table also shows what agents may do.
- "Add field" is a `plain` button in the heading. Its form asks for the kind, the label, the type and the choices. The key is suggested from the label and can be changed before saving, not after.
- Under the product kind the form says: "Everyone who can see products sees this field, also people who cannot see costs."
- From PR D, "Agents may read this field" says under it that values then go to the provider of the agent's model.
- A row has "Edit" as a `link` and "Retire" as a `danger` button. A retired row has "Restore".
- Empty: "No fields of your own yet. Add one to keep what your company needs on a contact or a product."

Colours follow the contract. A custom value in a proposal's preview is Indigo, as every proposed value is.

## 7. Database

One migration in PR C, with the next free number at build time. PR D needs none.

| Table | Holds |
|---|---|
| `ozeno.custom_fields` | One row for each field: kind, key, label, type, agents setting, position, in use or retired |
| `ozeno.custom_field_choices` | The choices of a choice field: kind, field key, choice key, label, position, in use or retired |
| `ozeno.party_custom_values` | One row for each contact and field that has a value |
| `ozeno.product_custom_values` | The same for products |

- `custom_fields` has the primary key `(tenant_id, company_id, kind, key)` and is unique, for references, on `(tenant_id, company_id, kind, key, type)`. The choices table has the primary key `(tenant_id, company_id, kind, field_key, choice_key)`. A check keeps a contact field's agents setting at `none`.
- A choice row carries `type`, fixed to `choice` by a check, and references `custom_fields` by kind, key and type together. So only a choice field has choices.
- A value row's primary key is `(tenant_id, company_id, record id, field_key)`. It has no id and no timestamp of its own, so a preview and its approval compare the same rows.
- A value row carries `kind`, fixed by a check to its table's kind, and `type`. It references `custom_fields` by kind, key and type together. So a value cannot belong to a field of another kind or type, and no trigger is needed.
- It has one column for each type: `value_text`, `value_number NUMERIC(20, 6)`, `value_date`, `value_bool`, `choice_key`. A check allows exactly the column of its `type`.
- `choice_key` references `custom_field_choices` by kind, field key and choice key together, so a choice of another field is refused.
- A value row references its record.
- All four tables have forced row-level security with the company scope, and the `record_change` trigger.
- A test lists every numeric column whose name holds "value", "price" or "cost" in a table that people without `accounting:read` can read. PR C adds the two `value_number` columns to what that test allows. They are a company's own numbers, not costs Ozeno knows of, and section 3 names the limit.
- The app may insert and delete value rows and update their value columns. On `custom_fields` it may update the label, position, agents setting and the in-use flag. On choices it may update the label, position and the in-use flag. It may delete no field and no choice.
- `apps/server/src/tables.ts` gets a rule for each table. A values table is keyed by record and field key, and is readable by exactly those who may read its kind, which is why each built-in kind has its own. The two definition tables are readable with `company:configure`; no action an agent may propose writes them.

## 8. Threats and controls

**What this slice adds that can be abused.**

| Threat | By whom | Control |
|---|---|---|
| A label or choice written to instruct a model | An owner, or someone using an owner's session | No label is placed in a tool's schema: `custom` is described in fixed words. Labels reach an agent only in the answer of `custom_field.list`, declared and cleaned as text typed by a person ([assurance](./assurance.spec.md) §9) |
| A value written to instruct a model | Anyone who may write a product, and outsiders whose words are typed in | Custom text is declared as typed by a person and cleaned. No agent reads a custom field before that cleaning is built (PR D) |
| An agent writing or probing fields before they are opened | An agent with `inventory:write`, as soon as `custom` exists in the product actions | The agent rules of section 4 are in force from PR C. Until PR D every key an agent sends is refused with the one answer |
| Personal details of a contact reaching a model's provider | An agent that may read contacts, with `crm:read`, `purchase:read` or `accounting:read` | Contact fields are closed to agents in this slice, by a check in the database. This keeps the decision that a contact's email and phone never reach an agent ([mcp-server](./mcp-server.spec.md) §12) |
| Personal details kept for ever | An agent proposing contact values, since proposals are never deleted | An agent sends no `custom` on a contact. The audit log holds no custom value |
| Personal details that cannot be cleared | A retired field while 30 are in use | A person may always send null for a retired field, and the record's answer names it |
| An agent's value landing in a field closed after it proposed | An agent, with an approver who does not know | The agent rule is judged on approval too |
| Costs shown to people who may not read costs | An owner who makes a product field for a price | Not prevented. Named on the form and as a known limit (section 3) |
| A field used to hold prices, limits or terms that no rule checks | A person with write access | Custom fields feed no calculation, posting, limit or permission. Nothing in Ozeno reads one to decide anything |
| Reading another company's fields or values | Any caller | Forced row-level security on all four tables |
| Many fields or long values used to slow the company's writes or swell an answer | An owner, an agent | 30 fields in use and 100 in all for a kind, 50 choices, 500 characters. Values are read for one record at a time, and a description for one kind at a time, never with a list or the workspace |

**Register rows** (`docs/assurance.md`): in PR C, the new tables under forced row-level security, personal data in the audit log, and `AGT-04` gains the custom fields of a contact; in PR D, agent tools and their text fields. Each changes in the same PR as the code.

**Logged.** Every field action adds an audit event with the whole input: a field's definition is not personal. Contact and product actions log which custom keys were sent, never a value. An agent's calls are logged as every other call ([assurance](./assurance.spec.md) §9).

**Personal data stored.** Whatever a company types into a contact's custom fields. It is stored in `party_custom_values` only, can be cleared there by anyone who may change the contact, also for a retired field, and is in no audit event, no proposal and no agent's answer. A product's custom values are not treated as personal. They are in no audit event either, and can be in a proposal once an owner opens a field to agents.

## 9. Invariants (real PostgreSQL, unless marked)

- `I-DREC-01` (pure) The hand-written inputs of the contact and product actions are kept as a test fixture. For random inputs, each derived input accepts and refuses the same ones and gives the same parsed value, apart from `custom`. Every description is equal. The same holds for `agentInput` and `privateFields`.
- `I-DREC-02` For every listed kind, each column of its table, read from `information_schema`, is a declared field's column, a scope or id column, or named in `unset`; and each declared column exists.
- `I-DREC-03` For random fields and values, a value read back is the same text for text, dates and choices, the same boolean, and for a number the same amount. A record's answer and, from PR D, an agent's read give a number in the form of section 3; a preview, from PR D, gives the same amount as PostgreSQL prints it. No answer holds a JSON number for a `number` field.
- `I-DREC-04` Every wrong input of sections 3 and 4 is refused before anything is written, and the answer names `custom.<key>`. This includes a date PostgreSQL would refuse, a number with too many digits, text with half of a cut-off character and each refused kind of key. An update with only `custom` for a record that does not exist answers 404.
- `I-DREC-05` Any sequence of add, change, retire and restore, also two at once, leaves at most one field for a company, kind and key, never more than 30 in use and never more than 100 in all.
- `I-DREC-06` For every role and agent permission list: only `company:configure` runs a field action, a value is written only with the kind's write permission, and read only with one of the kind's read permissions.
- `I-DREC-07` From PR C, apart from an agent's own earlier proposals: no agent answer or preview holds a contact's custom field, or a product field set to `none`, by key, label or value. An agent's input naming a field that is unknown, retired, `none` or `read` gets the same answer in each case.
- `I-DREC-08` No audit event holds a custom value of any kind, and no stored proposal holds a contact's. A test fails for a command that writes a values table without declaring `custom` private.
- `I-DREC-09` Under another tenant or company, no field, choice or value is read or changed, also with its key.
- `I-DREC-10` (PR D) Approving a proposed product change with custom values commits exactly the preview. If in between the field or its choice was retired, or the field is no longer `propose`, nothing is saved and the proposal stays pending. A label changed in between changes nothing but the words the approver reads.
- `I-DREC-11` No list answer and no workspace answer holds a custom field or value. A record with 30 fields of 500 characters answers in under 100 KB, and a kind's description with 100 fields, 30 of them choice fields of 50 choices, in under 300 KB.
- `I-DREC-12` (PR D) Instructions planted in a label, a choice and a text value reach an agent cleaned, and only in fields declared as typed by a person. No tool's schema holds a word a company typed.
- `I-DREC-13` No write of a field or a value changes the ledger, stock, an order or a number counter.
- `I-DREC-14` (web) A field added to a kind's description appears in that kind's form with no other change. `RecordForm` draws every field type, to edit and read-only, and shows a label and never a key or an id. It sends only the fields that were changed.
- `I-DREC-15` A person can clear the value of a retired field while 30 fields are in use, and can set no other value for it.
- `I-DREC-16` (pure) The description of a kind is one list in one shape: a test that reorders a built-in and a company field in it gets a form in that order.
- `I-DREC-17` (pure, PR A) The sales order fixture compiles against `RecordKind` and exports the list of what it could not say. A test reads the list, and nothing else imports the fixture.
- `I-DREC-18` As the application's login: deleting a field or a choice is refused, and so is changing a field's kind, key or type, a choice's keys, or a value row's kind, type or field key.
- `I-DREC-19` A retired field is in a kind's description only for a caller with `company:configure`, and a retired field's value is in a record's answer only for a caller who may change that record.

## 10. What changes in frozen specs

1. [setup](./setup.spec.md) §4: the contact and product actions take `custom`. Their other inputs are unchanged. §5: a command can declare all of `custom` private, and the test of the private list expects those entries.
2. [mcp-server](./mcp-server.spec.md) §4: two more reads, in PR D. No existing read changes.
3. [proposals](./proposals.spec.md) §5: a preview shows a custom value by its field's label to people and by its key to agents.
4. [page-loading](./page-loading.spec.md) §3: the route for one record also answers a contact and a product, and needs any one of the kind's read permissions for them. There is one more route, for a kind's description. The workspace and the lists are unchanged, and rule 3 holds: no existing agent answer gains a field.
5. [kernel](./kernel.spec.md) §2.5: the Zenblock registry is replaced by declared kinds, and `ZenblockDefinition` is removed. `I-MCP-02` covers the fixed shape of `custom`; its keys and values are checked inside the transaction. [server](./server.spec.md): the health check no longer lists `zenblocks`.
6. Only the Zenblock clause is removed from `I-CRM-06`, `I-PUR-06`, `I-INV-06`, `I-FX-06`, `I-REC-06` and [accounting](./accounting.spec.md) §2.6. What those invariants say about period locks, currency safety and stock staging stays. A test that is the only one for a rule, such as the bounds of an exchange rate, is kept against the schema that rule lives in.
7. The other words about Zenblock definitions and the tools compiled from them go in PR E too: [pulse](./pulse.spec.md) (`PULSE_ZENBLOCK`, which the code no longer has), [kernel](./kernel.spec.md) §1, [server](./server.spec.md) and [web](./web.spec.md).
8. The hand-written inputs kept for `I-DREC-01` are deleted in PR E, and that invariant with them. Until then a built-in field is changed in two places.

## 11. Delivery (each PR keeps CI green)

| PR | Content | Starts after |
|---|---|---|
| A | Section 2 on the server: the two declarations, the derived inputs, the description route for built-in fields, and the sales order fixture. Nothing a user or an agent can see changes | Assurance PR B |
| B | `RecordForm`, to edit and read-only, and the two kinds in the record route. The only new word is "View" | A |
| C | Custom fields for people: the tables, the field actions, `custom` in actions, the Fields section. The agent rules of section 4 are in force, every field is `none`, and the product agent input leaves `custom` out | B |
| D | Agents on product fields: the agents setting, `custom` in the product agent input, the two reads, and a custom value shown by its label in a preview | C and assurance PR D |
| E | The removal of `ZenblockDefinition`, its constants, the tests of their schemas, the health check's list and the fixture of `I-DREC-01` (section 10, items 5 to 8) | A, at any time |

- Not built beside a PR that changes `app.ts`, `mcp.ts`, `masters.ts`, `actions.ts`, `tables.ts`, `pages.ts`, `command.ts`, `Settings.tsx`, `preview.ts` or `ProposalView.tsx`. That covers assurance PR D and phone PR B.
- Assurance PR D declares every column a preview may show. Whichever of it and PR C merges second declares the value columns, and its session is told when the other merges.

The README, the architecture page and `docs/assurance.md` are updated with each.

## 12. Out of scope

- Fields on orders, invoices, bills, their lines, accounts and journal entries.
- Showing a custom field as a list column, and filtering, sorting or searching on one. They are the next slice (section 13).
- Agents reading or proposing a contact's custom field.
- Required fields, default values, unique values, and fields worked out from other fields.
- Fields that point to another record, hold a file, or hold several values.
- Fields only some roles may read or write.
- New kinds of record made by a company, and changing, moving or hiding a built-in field.
- Moving fields into sections, and any layout a company designs.
- Labels in more than one language. The app has no language setting yet.
- Fields brought by a pack, and carrying a company's fields to another installation.
- Bringing values in from a file, and changing many records at once.
- Deleting a field and its values for good.

## 13. Decided at freeze (2027-01-02)

Each has what was chosen, and what else was weighed.

1. **Custom fields are in the open core (`AGPLv3`).** A company can add fields to any kind that supports them, free. The enterprise Studio then means what goes beyond fields: layouts, a company's own kinds of record, and generated screens. The other choice was to keep all custom fields for the enterprise licence, with this slice ending at PR B.
2. **Contacts and products first, forms before lists.** Declaring the lists first would remove more hand-written code: eleven lists and the agent reads, against two forms. But lists touch paging, hidden costs and each role's fields on every screen, which has just shipped. Two small forms risk less and prove the write path: derived inputs, previews and what the audit log may hold.
3. **The next slice declares the lists of these two kinds**, with a custom field as a column, a filter and in search, before any further kind gets fields. Until then a field is seen one record at a time.
4. **A sales order is declared as an unused fixture in PR A.** It costs about a day and shows whether the shape holds for documents before it is relied on.
5. **Values in one table for each built-in kind, with a typed column for each type.** Real types, real references, indexes for later filters, and the right readers for a preview without new rules. The other choice is one `jsonb` column on each record: one migration for all kinds, but types checked only by a trigger, and no plain index for a filter.
6. **A contact's custom fields are closed to agents.** The likeliest ones are a second phone number, a billing email or a tax number, and the frozen rule is that such details never reach an agent. Opening them field by field is the other choice; it reverses that rule and needs its own decision.
7. **A product field is closed to agents until an owner opens it, and not before assurance PR D.** Until then nothing cleans text on its way to a model. The other choice is to build D's cleaning here, which puts two slices in the same files.
8. **A tool's schema names no custom field, and the agent reads take the kind as an input.** Putting each field in the schema would read better to a model, but the server keeps no session, builds one schema for all companies, and would place a company's words where a model reads them as the server's own.
9. **No required custom fields.** A required field would make every existing action and every connected agent fail until it is sent. It can follow with defaults.
10. **Fields are retired, never deleted**, and a retired field's values can still be cleared. Removing a field for good needs its own decision about the audit log.
11. **Choices are in PR C.** They are one of the four tables and bring retiring and labels with them. They could be their own PR after C, at the price of shipping fields without the type companies ask for first.
12. **Keys with `__` or starting with `oz_` are kept back** for fields a pack may bring. Keys never change, so a clash found later has no way out.
13. **`ZenblockDefinition` is removed**, not revived. It describes a module. What screens, tools and fields need is the description of a record.

## 14. What this slice leaves open, and what it does not

Fields on two kinds are the first of many steps toward a system a company shapes to its work without code. This section says plainly which later steps this slice prepares and which it does not.

| Later step | Prepared here | Not prepared |
|---|---|---|
| Lists, filters and saved views drawn from the declaration | The description holds each field's type and words, in one ordered list | The orders and filters a kind supports, and an index for each |
| Layouts: sections, order, hiding or renaming a built-in field | Built-in and company fields are one list in one shape, and the form holds no layout | The rows that hold a company's changes to that list |
| Fields on orders, invoices and lines | The field tables and the one function that writes values are not tied to a kind. PR A's fixture tests the declaration on an order | Lines have two-part keys and some rows never change once posted. Whether a posted document's field may change, and carrying a value from order to delivery to invoice, need their own spec |
| Required fields and defaults | They are parts of a field: columns on `custom_fields` | The rule for records that exist before a field is required |
| Fields that point to a record | One more value column and check | A reference cannot be a real foreign key to several kinds |
| Fields worked out from others, and rules that check a value | Values are written in one place, inside the company's transaction | An expression language and where it runs |
| Rules that act when a record changes | A command's audit event names the record and the keys that were sent | A job runner, and the value before and after a change. The audit log holds neither value, and the change recorder runs only for previews |
| A company's own kinds of record | The field tables and the served description carry over | A general store for such records, their commands and their permissions. A values table for each kind is the model for built-in kinds only |
| Fields only some roles read or write | The description is sent for each caller | A preview hides by table and by cost column. Hiding one field there needs a change in the kernel |
| Printed documents and reports with a company's fields | Values have real types and are read with plain joins | Templates and a report builder |
| Carrying a company's setup to another installation, and packs that bring fields | Fields, choices and values are named by keys, never by generated ids, and a namespace is kept back for packs | An export format and the pack layer itself |
| An agent proposing a field, for a person to approve | Adding a field is an ordinary action with a preview | A permission agents may hold for it, and how a label written by a model is treated |
| Upgrades that never break what a company added | A company's keys live under `custom` and can never meet a built-in name. No table is altered and no screen is patched to add a field | |

**Layers, kept apart.** What Ozeno declares in code, what a pack brings, what a company adds as rows, and what one person prefers in their browser. A higher layer adds to a lower one and never rewrites it. This slice builds the first and the third for fields, and keeps names back for the second.
