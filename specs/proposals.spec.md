# Proposals — Agents Propose, People Approve — Technical Specification

> **Status:** Frozen (Human Gate #1 — 2027-01-02) • **Packages:** `packages/kernel`, `apps/server`, `apps/web` (`AGPLv3`)
> **Amended by [setup](./setup.spec.md):** people run every action through `POST /api/v1/actions/:name`, more actions can be proposed than the four named here, and each proposal records what it is about (`subject`).
> **Amended by [record-page](./record-page.spec.md) section 4:** an action states the existing orders, invoices and bills it is about, each with the step it would change. Submitting writes them to `proposal_subjects`, so `I-PROP-01` allows those rows too.
> **Amended by [phone](./phone.spec.md) sections 3 and 4:** below 900px the list and the proposal are two steps, and Approve and Reject come after the changes and do not stay in view. A proposal has an address, `/#proposal=<tenantId>/<companyId>/<proposalId>`.
> **Amended by [phone](./phone.spec.md) section 6:** people who may decide a new proposal can be told on their devices, so "notifications" in section 10 no longer covers that one case.
> **Depends On:** [foundation](./foundation.spec.md), [identity](./identity.spec.md), [hardening](./hardening.spec.md)

## 1. Problem

An AI agent has no safe way to act in Ozeno. There is no agent login, and the API lists 24 MCP tools that cannot be called. The earlier proposal demo was removed because it approved JSON sent by the client and changed nothing.

This slice adds the real path: an agent submits an **action**, the server **runs it and rolls it back** to get the exact changes, a person **approves what they saw**, and the server **runs the same action again** and commits it.

Ozeno does not call a model here. Any external agent connects with a token (`BYOK`).

## 2. Actions

- An action is an existing command plus a title and a module. The registry is the only list of what an agent may propose. A command that is not registered cannot be proposed.
- This slice registers four of the five existing commands: `crm.opportunity.advance`, `crm.order.invoice_and_post`, `purchase.order.receive_line`, `purchase.order.bill_and_post`. `purchase.settings.save` is not registered, so an agent cannot propose looser bill limits.
- A proposal stores the action name and its validated input. It never stores SQL, rows to write, or an "after" state to apply.

## 3. Agents

- An owner creates an agent with a name and a list of permissions, for one company. The token is shown once: random 256-bit, stored only as SHA-256, expires after 90 days, revocable. `ozeno_app` reaches agents only through narrow `SECURITY DEFINER` functions, like sessions.
- **An agent acts for the owner who created it.** Its effective permissions are the agent's list ∩ that person's current role, worked out on every request. If that person is removed or demoted, the agent loses the same access at once.
- The permissions an agent may hold are a fixed list. `members:manage`, `company:configure` and `accounting:close_period` are not on it, and a permission added later is refused until someone adds it to the list.
- The token goes in `Authorization: Bearer`. A request that carries both a token and a session cookie is refused. Token requests need a JSON content type but no `Origin`, because a browser never adds the token by itself; the `Origin` rule for cookies is unchanged.
- A token works only on: list actions, read the dashboard, submit a proposal, list and read its own proposals, withdraw its own proposal. Every other route returns `403`, including the four direct action routes. **An agent can never approve or write business data.**
- Cost rules apply to agents exactly as to people.

## 4. Life of a proposal

`pending` → `approved`, `rejected`, `withdrawn` or `expired`. Nothing leaves a final state.

### Submit

1. Check the agent holds every permission of the action, then validate the input.
2. In one company transaction: `SAVEPOINT`, switch on the change recorder, run the command, `SET CONSTRAINTS ALL IMMEDIATE` so the rules normally checked at commit run now, read the recorded changes, `ROLLBACK TO SAVEPOINT`.
3. Store the proposal and its first **preview**. If the command fails, nothing is stored and the agent gets the command's normal error.

A database conflict re-runs the whole transaction, as for any command. A full queue or a timeout answers `503` and stores nothing. Neither counts as the command failing, here or on approval.

- The agent may add a reason (plain text, 2,000 characters at most). It is shown as the agent's words and never treated as an instruction or as verified.
- An optional idempotency key makes a retry return the same proposal. The same key with different input is refused with `409`.
- An agent runs one submission at a time; a second gets `429`. Dry runs wait in the same company queue as other writes, with its limits of 20 waiting and 10 seconds.
- At most 50 pending proposals per agent. Pending proposals expire after 7 days, judged when read; there is no background job.

### Approve

1. The approver must be a signed-in person who holds every permission of the action. They send the preview version they are looking at; if a newer one exists, the answer is `409`.
2. In one company transaction: `SAVEPOINT`, run the command again as the approver, check the commit-time rules as on submit, and compare its changes with the preview. Both runs carry the agent's id, so a value that depends on who proposed it, such as `ai_predicted`, is the same in both.
3. **Same changes:** commit the command, the `approved` status and the audit event together.
4. **Different changes:** roll the command back, store the new preview, answer `409` with it. The proposal stays pending and the person decides again.
5. **The command now fails:** roll back and answer with its error. The proposal stays pending, so it can be rejected, or approved later if the cause goes away.

- The person who created the agent may approve its proposals. Requiring a second person is maker-checker, which stays in `OEL`.
- Once an agent is revoked or expired, its pending proposals cannot be approved.
- Rejecting needs the same permissions as approving, and takes an optional reason.

## 5. The preview

- **Recorded by the database, not described by the command.** A trigger on every business table writes each inserted, updated or deleted row, before and after, when a transaction-local setting is on. A command cannot leave a change out. Recorder rows never survive a transaction. With the setting off, a normal write does no extra work beyond checking it.
- A migration test fails if a business table has no recorder.
- **Comparison** ignores only a literal list kept in one place: generated ids (replaced by their order of appearance, also inside text such as memos), timestamps, database sequences and journal or invoice numbers, the acting user, and audit-chain rows. Every other column counts, so a new column is compared by default.
- A preview is insert-only. An action that changes nothing is refused with `422`.
- Numbers show as "assigned on approval", because another posting can take the next one first.

### Who sees what

- People see proposals whose action they could run themselves. Agents see only their own.
- Each table maps to the permission needed to read it. Rows and cost fields the reader may not see are removed, and the preview says how many changes are hidden. They are still compared on approval.
- A warehouse user can therefore approve a receipt and be told "4 accounting changes hidden". They can already post that receipt directly.

## 6. Storage and audit

- `ozeno.proposals`: agent, action, input, reason, idempotency key, status, decided by, decided at, decision reason, expires at. `ozeno.proposal_previews`: proposal, version, changes. Both have forced RLS and no `DELETE` grant.
- A trigger allows only the status and decision fields to change, and only from `pending`.
- Submitted, approved, rejected and withdrawn each add one event to the company's audit chain. The approval event holds the proposal id and the version and hash of the approved preview. The command's own event, written in the same transaction, already holds its name and input. A dry run's event is rolled back with it.
- Submit and withdraw events have actor type `agent`. Reasons stay in the proposal and are never copied to the audit chain, which cannot be edited.
- **Business records name the person who approved as the actor.** Every audit event of an approved action names that person as the actor and the agent in `agent_id`.

## 7. API

| Route | Who |
|---|---|
| `GET /api/v1/actions` | agent, person |
| `POST /api/v1/proposals` | agent |
| `GET /api/v1/proposals`, `GET /api/v1/proposals/:id` | agent (own), person |
| `POST /api/v1/proposals/:id/withdraw` | agent (own) |
| `POST /api/v1/proposals/:id/approve`, `/reject` | person |
| `GET /api/v1/agents`, `POST /api/v1/agents`, `POST /api/v1/agents/:id/revoke` | owner |

`GET /api/v1/actions` returns each action's name, title, permissions and input as JSON Schema, limited to what the caller may propose. The schema comes from the real validation rules through Zod 4's own JSON Schema output, so no new package is needed. Checked on all four actions: required fields, patterns and limits are kept.

## 8. Web

- **Approvals** screen with a pending count: agent, action, reason, then the changes grouped by module as Before → After. Everything pending is Zenith Indigo. Ozeno Jade appears only after the commit.
- Approve and Reject are buttons. There is no keyboard shortcut for approve in this slice.
- When the changes differ on approval, the screen says so, shows the new preview and asks again.
- **Agents** section for owners: create, choose permissions, copy the token once, revoke.

## 9. Invariants (real PostgreSQL)

- `I-PROP-01` Submitting leaves every business table and number counter exactly as it was, also when the command fails. Only the proposal, the rows that say which records it is about (`proposal_subjects`) and its own audit event are added. Internal row sequences may skip values; journal and invoice numbers may not.
- `I-PROP-02` What is committed on approval equals the preview the person approved, apart from the ignored list. If it would differ, nothing is committed.
- `I-PROP-03` A rule checked only at commit, such as an unbalanced entry or negative stock, is caught at submit.
- `I-PROP-04` Two approvals at the same time commit the action once.
- `I-PROP-05` For every route, an agent token gets exactly the access in section 7. No agent request writes a business row.
- `I-PROP-06` An agent never has a permission its creator lacks, including right after that person is demoted or removed.
- `I-PROP-07` No preview shows a cost or a hidden row to a reader without the permission for it.
- `I-PROP-08` Agents and proposals of one company cannot be reached from another.
- `I-PROP-09` A revoked or expired agent is refused, and its pending proposals cannot be approved.
- `I-PROP-10` Every business table has a change recorder.

## 10. Delivery (each PR keeps CI green)

| PR | Content |
|---|---|
| A | Sections 2 to 7, migration `0007`, all invariants |
| B | Section 8 |

## 11. Out of Scope

- **Next slice:** a real MCP server that exposes these same actions, replacing the 24 listed tools, with small paged reads so an agent does not have to load the whole dashboard.
- Autopilot and second-person approval (`OEL`), editing a proposal before approving it, several actions in one proposal, new actions beyond the four, notifications, rate limits beyond the pending cap, and agents run by Ozeno itself.
