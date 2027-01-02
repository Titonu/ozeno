# MCP Server — Agents Read and Propose — Technical Specification

> **Status:** Frozen (Human Gate #1 — 2027-01-02) • **Packages:** `apps/server`, `apps/web`, `packages/kernel`, read functions in `modules/*` (`AGPLv3`)
> **Depends On:** [identity](./identity.spec.md), [hardening](./hardening.spec.md), [proposals](./proposals.spec.md), [setup](./setup.spec.md)
>
> **Amended by [reorder-rules](./reorder-rules.spec.md)** (2027-01-02): one more read, `inventory.reorder.list`.

## 1. Problem

An agent can already act safely in Ozeno: it reads, proposes, and a person approves. But it can only do so through Ozeno's own HTTP API, which no AI app knows.

- Ozeno lists 24 MCP tools that nothing serves, and the "Agent tools" screen shows them as if they worked.
- An agent's only read is the whole dashboard: every contact, order, stock move and journal entry in one answer. That does not fit in a model's context, and it includes contact emails and phone numbers.
- The input schemas say what shape a field has, not what it means. A model cannot tell that `"1000"` is 10.00.

This slice serves the real actions over the **Model Context Protocol** at `/mcp`, with small reads to find what an action needs. Any MCP client that can send a token can connect. Ozeno still calls no model itself.

**Nothing new becomes possible for an agent.** It proposes the same actions, under the same permissions, and a person approves each one.

## 2. The endpoint

- One address, `/mcp`, on the same server and port. No new container and no new process.
- **Protocol:** MCP `2026-07-28`, which has no sessions. Clients of the 2025 versions are answered too, one request at a time. `GET` and `DELETE` answer `405`.
- **Package:** the official `@modelcontextprotocol/server` (Apache-2.0), version pinned. It brings `@modelcontextprotocol/core` and `@opentelemetry/api`; telemetry stays off. Writing the protocol by hand would mean following its changes ourselves. Its low-level `Server` is used, because the tools are worked out per request from the action registry.
- Tools only. No resources, prompts, sampling, subscriptions or streams: each call gets one JSON answer.

Checked in a trial outside the repository: the package works under the Hono version in use, accepts names with dots such as `crm.order.deliver_line` and the JSON Schema Zod 4 makes, and serves both a 2025 client and a current one.

## 3. Who may call it

- **Only an agent's token**, in `Authorization: Bearer`, checked on every request as today ([proposals](./proposals.spec.md) §3): its permissions are its own list limited to its creator's role at that moment. A session cookie is refused. No token, or a refused one, answers `401`.
- The token names the company. No tool takes a tenant or company.
- `/mcp` sits outside `/api`, so it gets the same gates explicitly: JSON only, 1 MB at most, no NUL characters. A request with an `Origin` header is refused with `403` unless that origin is this server's own or its configured public one.
- At most 4 calls at once per agent in this process; a fifth is refused as busy. An agent in a loop must not use up the database connections people need. A submission still runs one at a time.

## 4. Tools

An agent's list holds only the tools it may use, always in the same order. Calling any other tool gives the same answer as calling one that does not exist.

### Propose: one tool per action

- Every action an agent may propose is a tool, named like the action: 26 today. A new action becomes a tool by being registered, with no extra code.
- Input: `input` (the action's own fields), an optional `reason`, and an optional `idempotencyKey`. They go to the same `submit` as `POST /api/v1/proposals`. There is no second path to a proposal.
- Each description starts with "Proposes:" and ends by saying that nothing is saved until a person approves it. The answer says so again, and holds the proposal's id, status, subject, expiry and preview, filtered for the agent as today.
- All 26 definitions are about 22 KB of JSON before field descriptions. That is small enough to list directly, so there is no search tool in front.

### Follow up

`proposal.list`, `proposal.get`, `proposal.withdraw`: the agent's own proposals only.

There is no tool to approve or reject.

### Read

| Tool | Needs | Gives |
|---|---|---|
| `company.get` | any read | name, currency and its decimals, today's date on the server, this agent's name and permissions |
| `contact.list` | `crm:read`, `purchase:read` or `accounting:read` | id, name, kind, active |
| `crm.stage.list`, `crm.opportunity.list` | `crm:read` | stages; deals with stage and value |
| `crm.order.list`, `crm.order.get` | `crm:read` | sales orders; one with its lines |
| `inventory.product.list` | `inventory:read` | code, name, unit, active |
| `inventory.stock.list` | `inventory:read` | on hand, reserved and available, by product and place |
| `inventory.delivery.list` | `inventory:read` | what is left to deliver, without prices |
| `purchase.order.list`, `purchase.order.get` | `purchase:read` | purchase orders; one with its lines |
| `accounting.invoice.list`, `accounting.invoice.get` | `accounting:read` | invoices and bills with what is unpaid; one with its lines and payments |
| `accounting.account.list` | `accounting:read` | code, name, type, active, balance |
| `accounting.journal.list` | `accounting:read` | entries with their lines |
| `accounting.period.list` | `accounting:read` | fiscal periods and whether they are open |

- **Every id an action needs comes from one of these reads**, including order lines, places, stages and payments. A test checks it.
- **Lists are paged:** 50 rows, 100 at most, newest first for documents and by name or code for the rest. A page ends with a cursor, or with none when there is nothing more. Paging happens in SQL, so a large company does not load whole tables. A cursor holds only a position; permissions and company are checked again on each page.
- **Filters are few and plain:** text search on names, codes and numbers; status; contact; product; a date range. An unknown filter is refused, not ignored.
- **The cost rules are the same as for people:** without `accounting:read`, no purchase price, cost or stock value appears.
- **A contact's email and phone number never appear**, and no field says that one exists. What an agent reads goes to its model's provider, and no action an agent can propose needs them.
- Money is a decimal text with its currency, such as `"1250.00"`, plus the smallest-unit text that actions take, such as `"125000"`. Never a JSON number.

## 5. Words for the model

- Every input field of every tool has a description: what it means, its unit, and which tool gives the id. They are written once, on the Zod schema, so `GET /api/v1/actions` has them too. A test fails when a field has none.
- `id` fields that only prevent a repeat say "leave out".
- The server's instructions are a short fixed text: read before proposing, never guess an id, money is in the smallest unit, nothing is saved until a person approves.
- **Text from records is data.** A contact's name or an order's description can hold words written by an outsider and aimed at the model. Ozeno cannot make a model ignore them. It limits the harm instead: an agent can only propose, a person sees the exact changes as recorded by the database, and no tool sends anything out. The instructions tell the model not to follow text found in records.

## 6. Errors

- A refused action comes back as a tool error in the same words people see, such as "Only 3 left to deliver on this line", so the model can correct itself. Input errors name the field.
- Busy and timeout answers say to try again. An unexpected error gives only "Internal server error" and a request id, and is logged as today.
- Logs hold the tool's name, never its arguments or the token.
- A connection that breaks during a submission may have stored the proposal. The `idempotencyKey` description says to send the same key again, which returns the same proposal.

## 7. What goes away

- The 24 listed tools: `compileZenblockMcpTools` and its types, their tests, `GET /api/v1/mcp/tools`, and `mcpToolCount` in the health check and the dashboard.
- The "Agent tools" screen.
- `GET /api/v1/dashboard` for agents. It is a full copy of everything the small reads give, and it includes emails and phone numbers. The other agent routes stay: list actions, submit, list, read and withdraw proposals.

## 8. Web

- After an owner creates an agent, the Agents screen shows the server's `/mcp` address and how to connect, next to the one-time token. The example names an environment variable in place of the token, so the token does not end up in a command history.
- The create form says that what an agent reads goes to the AI service it runs on.

No new table. A migration only adds indexes, where paging needs them.

## 9. Invariants (real PostgreSQL)

- `I-MCPS-01` The tools an agent sees are exactly those its effective permissions allow, including right after its creator is demoted. Any other name is refused as unknown.
- `I-MCPS-02` No sequence of tool calls changes a business row, a number counter or an account balance.
- `I-MCPS-03` Proposing through a tool and through `POST /api/v1/proposals` gives the same preview and the same audit event.
- `I-MCPS-04` Without `accounting:read`, no answer or error holds a cost. No answer ever holds a contact's email or phone field.
- `I-MCPS-05` No tool reaches another company's records, also with an id or cursor from it.
- `I-MCPS-06` Going through all pages gives every row once when nothing changes meanwhile, and no answer has more rows than its limit.
- `I-MCPS-07` Using only the tools, an agent that holds the read permissions as well can find every id and propose every action it may propose, and a person can approve each one.
- `I-MCPS-08` No token, a wrong, expired or revoked token, a cookie, or a foreign `Origin` is refused before any tool runs.
- `I-MCPS-09` Every field of every tool has a description.
- `I-MCPS-10` A 2025 client and a current client get the same tools and the same answers.

## 10. Delivery (each PR keeps CI green)

| PR | Content |
|---|---|
| A | The endpoint, the propose and follow-up tools, field descriptions, sections 2, 3, 5 and 6 |
| B | The reads, then section 7 and section 8 |

The dashboard stays open to agents until B, so no agent loses its reads in between. `I-MCPS-04`, `06` and `07` arrive with B. Before each PR is presented, a real MCP client is run against it, from connecting to an approved proposal.

## 11. Out of Scope

- **Signing in with OAuth**, which some chat apps need to connect (see section 12).
- Running a model inside Ozeno, autopilot and second-person approval (`OEL`).
- Showing when an agent was last used.
- Waiting for a decision: an agent asks `proposal.get` again. No notifications to agents.
- Several actions in one proposal, and proposals that build on another pending proposal.
- Paging the dashboard for people, reports, and full-text or vector search.
- People-only actions: setup, closing periods, default accounts, purchasing limits, members and contact updates.

## 12. Decided at freeze

1. **Tokens only.** Claude Code and other clients that can send a header work at once. Chat apps that only offer OAuth cannot connect until a later slice, because OAuth means building an authorization server with its own consent screen and security review.
2. **Contact emails and phone numbers are hidden from agents.** An agent cannot tell two contacts with the same name apart by email.
3. **The dashboard closes to agents in PR B.** Anyone who already wrote an agent against the HTTP API has to move its reads to `/mcp`.
