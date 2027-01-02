# Hardening — Controls, Audit and Load Limits — Technical Specification

> **Status:** Frozen (Human Gate #1 — 2027-01-02) • **Packages:** `packages/kernel`, `modules/*`, `apps/server`, `apps/web` (`AGPLv3`)
> **Depends On:** [foundation](./foundation.spec.md), [identity](./identity.spec.md). **Blocks:** [proposals](./proposals.spec.md)
> **Amended by [assurance](./assurance.spec.md) sections 7 and 11 (2027-01-02):** a refused permission adds a security event.

## 1. Problem (tested against PostgreSQL)

- The caller of a bill chooses its own matching limits. With 1 of 10 items received at 120.00, a bill for 5 at 240.00 was posted.
- The audit log keeps only a hash of what happened and does not say whether a person or an agent acted. Creating a party and opening or closing a fiscal period leave no event.
- An action reloads the whole ledger and audit chain for anyone with `accounting:read`. At 20,000 entries, advancing one opportunity takes about 0.5 s instead of 8 ms, while the company's other writes wait.
- Ten waiting writes in one company hold all ten database connections, so every other company waits too.
- The web app posts fixed April 2026 dates and labels a person's action as an AI prediction.

## 2. Matching limits belong to the company

- New table `ozeno.purchase_settings`: `max_price_variance_bps` and `allow_unreceived_billing`, with forced RLS. No row means the strictest setting: 0% and no billing before receipt.
- `purchase.order.bill_and_post` reads the limits from there. `maxPriceVarianceBps` and `allowOverReceiptBilling` leave its input, and a request that still sends them gets `400`.
- New permission `company:configure`, held by **owner** only. The person who posts bills must not be able to loosen the check on them.
- New command `purchase.settings.save`, with `GET` and `POST /api/v1/settings/purchasing`. Reading needs `purchase:read`. The settings screen comes with the company setup slice.

## 3. Audit log

- `audit_events` gains `format`, `actor_type` (`person`, `agent`, `system`), `agent_id` (empty until the proposal slice) and `payload`. The seed and admin tools act as `system`.
- `payload` is stored as canonical JSON text. The database refuses a row whose `payload_hash` does not match it.
- The event hash covers the new fields. Existing events keep `format` 1 and still verify under the old rule; new events must be `format` 2.
- `executeCommand` writes one event per command, holding the command name and its validated input, in the same transaction. A command therefore cannot commit without one. The existing events for individual records stay.
- The functions that run outside a command today also add an event: company, account, party, fiscal period open and close, and default pipeline.
- Payloads are readable with `accounting:read` only, and the dashboard does not include them.
- The log can never be edited, so contact details must stay out of it. No current command takes any. The slice that adds customer entry must leave those values out.

## 4. Work that does not grow with history

- Action responses no longer contain `trialBalance` or `auditChainValid`. The dashboard still has both, and the web app already reloads it after an action.
- Reading one journal entry loads that entry, not every entry of its day.
- Receiving goods loads the stock history of the product received, not of every product. The default location is found without loading stock at all.

## 5. Load limits

- Writes wait in a queue per company **before** taking a database connection. One write per company runs at a time in each server process, as the company lock already requires.
- At most 20 writes wait per company, for at most 10 seconds. Beyond that the answer is `503` with `Retry-After`, and nothing was written.
- Writes use at most 6 of the 10 connections, so reads always have some left.
- Database limits: 5 s to get a connection, 10 s to wait for a lock, 30 s for a statement. The one-shot migration is exempt.
- Request bodies over 1 MB are refused with `413` before they are read in full.

## 6. Failures

- A dropped idle database connection is logged and no longer stops the server.
- Every `500` logs one line: request id, route, error name, SQLSTATE and stack. Request bodies, cookies, tokens and PostgreSQL's row details are never logged. The response carries the request id.
- A refused permission (`403`) writes no log line. It adds one security event with the person or agent, the permission and the route or tool, at most once a minute for the same three in one company, and never the input.
- A NUL character in any text input gets `400`.

## 7. Web

- Invoicing, receiving and billing ask for the date and default to today in the user's time zone. No date or probability is fixed in the code.
- The demo-only controls go: the "Test Overpriced Bill" button and the "AI 80%" label on a person's own action, which also wrongly uses Zenith Indigo.
- `probabilitySource` leaves the input of `crm.opportunity.advance`. The server sets it: `stage_default` when no probability is sent, `manual` when a person sends one, `ai_predicted` when an agent does.
- The demo seed opens fiscal years 2026 and 2027, so a date of today can be posted.

## 8. Upgrades, checks and clean-up

- Zod 3 → 4.6.7 or later, which clears a high-severity advisory. `@hono/node-server` 1 → 2, which clears a moderate one in a function Ozeno does not use.
- `pnpm lint` runs a real linter (`typescript-eslint`) that refuses `any` and unhandled promises. CI also builds the web app and the Docker image. The web app gets its first tests, for the dates and action inputs it sends.
- Removed, with their tests, because nothing enforces or uses them:
  - the old permission model: `grantedPermissions`, `deriveAgentContext`, `hasPermission`, `invokeMcpTool`;
  - the in-memory proposal code: `runInSavepointSandbox`, `approveProposal` and the five module `stage…Proposal` functions, whose `autopilot` mode marks a change as committed without writing anything.
- `specs/server.spec.md` is marked superseded. The lines in the kernel, accounting, CRM, inventory and purchase specs that describe removed code are marked as replaced.

## 9. Delivery (each PR keeps CI green)

| PR | Content |
|---|---|
| A | Sections 2 to 7, migration `0006` |
| B | Section 8 |

## 10. Invariants (real PostgreSQL)

- `I-HRD-01` No request can post a bill beyond the company's limits, and only an owner can change them.
- `I-HRD-02` Every command that commits adds an event with its name and input. A failed command adds none. *Amended by [record-page](./record-page.spec.md) section 4:* the event also holds `firstSeq`, the number of the first event the run wrote, and `proposalId` when the run carried out an approved proposal.
- `I-HRD-03` Changing any stored audit field, old format or new, makes the chain check fail.
- `I-HRD-04` No action reads the full ledger, the full audit chain or another product's stock history, checked by counting the rows loaded as history grows.
- `I-HRD-05` With one company's queue full, another company's read and write still succeed.
- `I-HRD-06` A write refused with `503` has changed nothing.
- `I-HRD-07` The server keeps serving after PostgreSQL drops its connections.
- `I-HRD-08` No log line contains a password, token, cookie or request body.

## 11. Out of Scope

Company setup and everyday actions, products on sales lines and deliveries, paged reads, a screen for audit details, background jobs, rate limits per user, and agent logins (next slice).
