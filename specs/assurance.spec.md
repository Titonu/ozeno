# Assurance — Controls Baseline, Security Events and Agent Limits — Technical Specification

> **Status:** Frozen (2027-01-02) • **Packages:** repository files, `apps/server`, `apps/web`, `packages/kernel` (three migrations) (`AGPLv3`)
> **Depends On:** [identity](./identity.spec.md), [hardening](./hardening.spec.md), [proposals](./proposals.spec.md), [mcp-server](./mcp-server.spec.md)

## 1. Problem (read from the code at `66dfa08`; `main` has moved to `f59bc03` since and the GitHub settings; nothing was attacked at runtime)

- **No stated standard.** Nothing says which controls Ozeno claims, where each is enforced or which test proves it. A buyer's security questionnaire cannot be answered from the repository.
- **No way to report a vulnerability in the repository.** There is no `SECURITY.md`, no `CODEOWNERS` and no dependency updates. Actions are pinned by tag and images by name. CI has three jobs and only one is required on `main`. No dependency audit, image scan or list of shipped components runs.
- **No security headers.** Static files send `nosniff` only. No content security policy, no frame rule, no HSTS, and API answers can be cached.
- **Sign-in can be abused.** The only limit is five failures per email, so anyone can lock any person out. Every attempt costs one `scrypt` run, even for a locked email, with no limit per address. Changing a password counts no failures, so a stolen session can guess the current password without end.
- **Security events are thin.** `auth_events` holds no address, browser or session, no sign-out and no refused attempt on a locked email, and the owner login can change its rows. A refused permission is not recorded anywhere.
- **Nobody can say what an agent read.** Nothing is recorded for a read, a refused call or a refused token. The Agents screen cannot show when a token was last used.
- **An agent cannot be stopped without destroying it.** Revoking is permanent and one by one. The limits are four calls at once, one submission at a time and 50 pending; nothing limits calls or submissions over time, and withdrawn proposals are kept for ever.
- **Text typed by outsiders reaches agents as it was typed.** The words of mcp-server §5 are the only defence against instructions hidden in a contact name or a memo. Nothing is removed and nothing tests it.
- **The audit chain is checked only when a person opens the log.** There is no command to check it and nothing to compare it with outside the database.
- **The Approvals list shows no amount.** A person sees the agent's reason before they see what would be posted.
- **No test proves that every table has forced row-level security.** The migrations do it in loops, and the check in `apps/server/src/tables.ts` is about the change recorder, not about policies.

## 2. Rules

- **The baseline is OWASP ASVS 5.0 level 2** for the application and the **OWASP Top 10 for LLM Applications (2025)** for agents. Process follows **NIST SSDF**. These are named so a reader can check them; Ozeno claims no certificate.
- **A control counts only with a test.** A rule without a test that fails when the rule is broken is a gap, and is written down as one.
- **Gaps are public.** The register in section 3 lists what is not met and which slice owns it.
- **Anyone without a session or a token can add only counts, never rows that stay.** Otherwise a loop of refused requests fills the disk.
- No new container and no new runtime dependency. Limits and logs live in PostgreSQL.
- Every new table has forced row-level security or sits in `ozeno_auth` behind `SECURITY DEFINER` functions.
- The open core gains one rule of separation: the creator of an agent need not be the one who approves its work (section 10). Approval rules by amount, chains of approvers and custom roles stay in `OEL`.

## 3. The control register (`docs/assurance.md`)

- One table. Each row: control id, the rule in one sentence, the ASVS or LLM item it answers, where it is enforced (file or migration), the invariant ids that prove it, and a status: `met`, `partly` or `gap`.
- A `gap` or `partly` row names the slice that owns it, or says "not planned".
- The first version covers what is already built (row-level security, password and token storage, sessions, permissions, the proposal path, the audit chain, load limits) and every gap named in sections 1, 12 and 15.
- `scripts/check-assurance.mjs` runs in CI and fails when a `met` row names no invariant id, or when an invariant id in the register appears in no test file.
- A database test fails when any table in the `ozeno` schema lacks forced row-level security or a policy, and when any table in `ozeno_auth` can be read or written by `ozeno_app` directly.
- `docs/threat-model.md`: what Ozeno protects (the ledger, tenant separation, credentials, the audit log), who may attack it (an outsider, a member of another tenant, a member beyond their role, an agent, text planted in a record, the operator of the database), and for each the controls in the register. It is two pages at most and is updated by the spec that changes it.

## 4. Repository and pipeline (no application code)

- `SECURITY.md`: how to report privately (GitHub's private reporting, already on), what is in scope, that pre-alpha versions get fixes on `main` only, and a promise to answer within five working days.
- `.github/CODEOWNERS` names the founder for `packages/kernel/`, every migration, `apps/server/src/auth.ts`, `password.ts`, `agents.ts`, `mcp.ts`, `.github/` and `.agents/hooks/`. With one maintainer and a ruleset that needs no approval, it only asks for a review and enforces nothing. The register lists that as a gap until there is a second maintainer.
- `.github/dependabot.yml`: weekly, for `pnpm`, GitHub Actions, the `Dockerfile` and the Compose files.
- Every action in `ci.yml` is pinned to a commit, and the images in `Dockerfile` and both Compose files by digest. A pin that Dependabot cannot keep current (the service image inside `ci.yml`) stays a tag, and the register says so.
- New CI steps, all failing the build:
  - `pnpm audit --prod` for a vulnerability of high severity or above that has a fixed version;
  - a scan of the built image under the same rule;
  - a list of shipped components (an SBOM in CycloneDX format) produced from the lockfile and kept as a build artifact;
  - a secret scan of the whole history, not only the tree.
- One ignore list in the repository serves both scans. Each entry has a reason and an end date, and CI fails when the date has passed.
- Signing images and build provenance wait for the first published release.
- **Every later spec has a section "Threats and controls":** what the slice adds that can be abused, who could abuse it, the register rows it adds or changes, what it logs, and what personal data it stores. `scripts/check-specs.mjs` holds the list of spec files that exist when this one is frozen and fails CI for any other spec without the heading.
- `AGENTS.md` gains a short security section: the baseline, the register, the "Threats and controls" rule, and that a new action or tool must declare what sections 9 and 10 ask for. Its lines on Autopilot are marked as planned, as the architecture page already does.
- **The founder does in GitHub, not an agent:** make all three CI jobs required on `main`, turn on Dependabot alerts and security updates.

## 5. Headers and hosts

- Every answer carries `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY` and a content security policy:
  - scripts, styles, fonts, images and connections from the app's own origin only; images may also be `data:`;
  - no inline script and no `eval`; inline style attributes only if the built web app cannot do without them, decided by a failing test and not by default;
  - `frame-ancestors 'none'`, `base-uri 'none'`, `object-src 'none'`, `form-action 'self'`.
  - workers and the web manifest from the app's own origin, so a later slice can add them without loosening the policy.
- Every `/api` and `/mcp` answer carries `Cache-Control: no-store`.
- `Strict-Transport-Security` (one year) is sent when `OZENO_PUBLIC_ORIGIN` is an `https` address, and never otherwise.
- **The Compose file no longer gives `OZENO_PUBLIC_ORIGIN` a default.** Unset, the server behaves as today and logs one warning at start.
- When it is set:
  - a request whose `Host` is not that host, a name in `OZENO_ALLOWED_HOSTS` (optional, for an agent on the same Docker network) or a loopback name is refused with `421` and only logged;
  - for a loopback `Host` the request's own origin stays trusted, so `OZENO_PORT` and the local development server keep working, and so does `CORS_ORIGIN`;
  - for any other `Host` the origin check compares with the configured origin, not with the address the request itself claims.

## 6. Sign-in limits

- **Per address.** More than 50 failed sign-ins from one address in 15 minutes: further attempts from it answer `429` with `Retry-After`, before any hash is computed. IPv6 addresses count by their first 64 bits, and an IPv4 address written as IPv6 (`::ffff:1.2.3.4`) counts as that IPv4 address, as in demo-site, which was frozen first.
- **The address** is the connection's own. `OZENO_TRUSTED_PROXIES` (a count, default `0`) says how many proxies in front may be believed; only then is `X-Forwarded-For` read, from the right. The self-hosting guide sets it to `1` beside the Caddy example.
- **When the connection comes from a private or loopback address and no proxy is trusted, the address limit is off**, and the server says so once at start. Docker shows every outside caller as one gateway address, so the limit would lock everyone out together.
- **A growing wait replaces the lockout.** After each failed sign-in the next attempt is refused until a wait has passed: 1 second, then 2, 4 and so on, doubling up to 15 minutes. A correct sign-in clears it. An attempt inside the wait answers `429` with `Retry-After` and computes no hash. It does not lengthen the wait, but it counts toward the address limit.
- **The wait belongs to an email and an address together**, so a stranger at another address cannot keep a person out. When the address limit is off, it belongs to the email alone.
- **Known and unknown emails are stored alike.** The wait is kept under a keyed hash of the email, made with the secret that already makes decoy salts, so no typed email is stored and the answers for an account that exists and one that does not are the same. A wait is removed 24 hours after its last failure.
- At most 4 password hashes are computed at once in one server process, and at most one per address when the address limit is on. Another one waits its turn for at most 5 seconds and then answers `503`.
- **Changing a password** is never refused by a wait. Wrong current passwords are counted on the session, and five in a row end that session.
- The stores behind the address limit and the waits hold at most 1,000 addresses an hour each; beyond that, further addresses share one entry. A flood from many addresses then slows everyone's sign-in and cannot fill the disk.

## 7. Security events

- **Counts, not rows, for callers nobody knows.** A failed sign-in for an email with no account, an attempt refused by the address limit and a refused agent token each raise one count per kind, address and hour in `ozeno_auth.refusal_counts`. No typed email is stored. At most 1,000 addresses are counted per kind and hour; the rest share one row. Counts older than 30 days are removed by the next write.
- **Events for people and agents that are known.** `ozeno_auth.auth_events` gains the address, the first 200 characters of the browser's `User-Agent`, and a session reference that is not the token or its hash. New events: sign-out, the first attempt inside each wait for an email that has an account (one event per wait, however many attempts), a session ended by the password rule above.
- **A refused permission** (`403` from `executeCommand`, a read or a tool) adds one event with the person or agent, the permission asked for and the route or tool. No input is stored. The same person or agent, permission and route adds at most one event a minute.
- **A member can see every reset of their password.** Their own account page lists each reset of the last 400 days that they did not make themselves: an owner's link (who made it, when it was used) and a reset by the command-line tool. The first sign-in after such a reset shows it as a notice. Confirming the notice never removes it from the list.
- The table refuses update and truncate by trigger, and refuses delete for a row younger than 400 days. `admin prune-events` deletes the older ones.
- An owner reads the events of their own company's members on a new paged list under Settings, newest first, through a `SECURITY DEFINER` function that takes the session, as the agent list does. Events with no company, and the counts, are read with the command-line tool only.
- No event holds a password, a token, a cookie or a request body (`I-HRD-08` already covers the log lines).
- The owner login can still switch a trigger off, as migrations do. The register lists that as a gap owned by the spec named in section 15.

## 8. Checking the audit chain

- `admin verify-audit [--company <id>]` checks every event of one company or of all of them, a page at a time, and exits non-zero at the first break, naming the company and the event number.
- `admin audit-head` prints, for each company, the number and hash of its latest event and the time. An operator who keeps this output somewhere else can later prove the chain was not rewritten before that point: `verify-audit --expect <file>` compares.
- Both reach the list of companies through one narrow function for the owner login, and then read each company inside its own scope. Neither depends on the owner login skipping row-level security.
- The self-hosting guide tells the operator to keep `audit-head` with each backup. The smoke test runs both commands after the restore.
- Signing the head with a key, and sending it anywhere by itself, are out of scope.

## 9. What an agent did

- New table `ozeno.agent_calls`, forced row-level security, no update grant, and delete refused by trigger for a row younger than 400 days (`admin prune-events` removes older ones): time, agent, route or tool, SHA-256 of the canonical arguments, outcome (`ok`, `refused`, `invalid`, `failed`, `busy`, `limited`, `paused`), rows returned, for a read of one record its kind and id, request id, and the client name and version the agent's program reported when it connected, empty when it reported none.
- The client name is what the program says about itself. Screens label it "reported by the client".
- **Every request made with an agent token adds one row**, on `/mcp` and on the `/api/v1` routes a token may use, reads included. The arguments themselves are not stored; for a submission the proposal already holds them.
- **A submission or a withdrawal writes its row in the proposal's own transaction**, inside the proposal engine. Both are saved or neither is. A submission made inside the server with no request behind it, as the demo company's assistant does, gets its row the same way, with an empty request id.
- Every other row is written in its own short transaction, outside the company's write queue, so agents that read never take a place people's writes need. If that row cannot be written, the answer is an error and the result is not sent.
- A call refused as `busy`, `limited` or `paused` adds a row only for the first refusal of that kind in a minute. Refused calls do not count toward the limits of section 10.
- The Agents screen shows, per agent, when it was last used and its calls in the last 24 hours, and opens a paged list of its calls. This needs `members:manage`.
- **Every tool answer passes a strict output schema.** Each text field in it is declared as an id, a code Ozeno made, or **typed by a person**. Text that Ozeno composes from typed values, such as a proposal's subject or an error that names a record, counts as typed by a person. A field the schema does not name is not sent, and a test fails for every tool that returns one, so nothing is dropped unnoticed. The columns a preview may show are declared the same way in `apps/server/src/tables.ts`. A test fails for a text field or column with no declaration.
- Text typed by a person has control characters, zero-width characters and direction overrides removed before it goes to an agent, and its field description says it is data typed by a person. What people see on screen is unchanged.
- A test set plants instructions in a contact name, a product description, a memo and a rejection reason, and checks that each arrives cleaned, only in fields declared as typed by a person, in every tool's answer, previews and `proposal.get` included.

## 10. Stopping and limiting agents

- **Pause one agent.** An owner pauses and resumes it. While paused its calls are refused with a message that says so, and its pending proposals cannot be approved. They still expire on their own date.
- **Pause the company's agents.** One switch for the company. While it is on, every agent is refused, new ones included. Turning it off returns each agent to its own state. Both kinds of pause add an audit event.
- **Creator gone.** An agent whose creator is no longer a member of the company counts as revoked: its calls are refused and its pending proposals can only be rejected. Adding the person back does not bring the agent back.
- **The creator does not approve.** A company setting, off by default and changed with `company:configure`: while it is on, the person who created an agent cannot approve that agent's proposals, and can still reject them. It is judged when approving, so it also covers proposals that were already pending. A proposal that nobody else in the company could approve says so on its page. Changing the setting adds an audit event that names who changed it.
- **Limits per agent**, fixed in code in this slice: 120 requests in any minute, 200 saved submissions in any 24 hours. Beyond them the answer says when to try again. Withdrawn submissions count; refused and invalid ones do not. Tests set the limits and the clock.
- **The Approvals list shows what is at stake**, taken from the recorded changes and never from the agent's reason. An action that agents may propose declares either a function from its recorded changes to an amount and the other party, or that it moves no money, and then the list says so in words. Orders, payments, reversals, voids, journal entries and write-offs have no single total column, which is why it is a function. A test fails for an action that declares neither. A person whose role hides the figure sees "hidden from your role".

## 11. What changes in frozen specs

- **identity §4:** a member sees every reset of their password that they did not make.
- **identity §2:** "Five failures lock that email for 15 minutes" is replaced by the growing wait per email and address, and `I-AUTH-05`'s "lockout holds" becomes "the wait holds". The address limit and the change-password rule are added. A failed sign-in for an unknown email becomes a count and no longer an event. `auth_events` gains fields and refuses changes.
- **proposals §3 and §4:** "revoked or expired" becomes "revoked, expired, paused, or created by someone who is no longer a member". proposals §4's "Requiring a second person is maker-checker, which stays in `OEL`" becomes: the company may forbid the creator to approve; everything beyond that stays in `OEL`. proposals §4 and §11 gain the limits over time, §7 and §8 the pause routes and what is at stake on the list, and `I-PROP-01` the call row saved with each submission.
- **mcp-server §3, §4, §6 and §11:** limits over time are added to the four-at-once rule. Answers pass an output schema. `limited` and `paused` join the errors an agent can get. "Showing when an agent was last used" leaves Out of Scope.
- **hardening §2, §5 and §6:** `company:configure` also guards the setting of section 10. an agent's call row does not wait in the company's write queue. A refused permission, which today logs nothing, adds a security event.
- **self-hosting guide and its spec:** `OZENO_PUBLIC_ORIGIN` has no default, `OZENO_TRUSTED_PROXIES` and `OZENO_ALLOWED_HOSTS` are new, and `audit-head` is kept with each backup.
- **demo-site (draft, `specs/demo-site.spec.md`)** uses `OZENO_TRUSTED_PROXIES` with the meaning of section 6 and sets its own limits per company on top of section 10's. Whichever of the two is frozen second takes the other's wording.
- **[phone](./phone.spec.md) (draft)** also changes `change_password` and adds `auth_events` rows. This spec's PR C is built before phone's PR B, and phone's draft already has "Threats and controls".
- `0005_identity.sql` and `ozeno_auth` change in sections 6, 7 and 10; the freeze of this spec is the founder's sign-off for exactly those changes.

## 12. Known limits of this slice (listed as gaps in the register)

- One office or one mobile carrier can share an address. Fifty failures from it stop sign-in for everyone behind it for 15 minutes.
- An install reached through Docker with no trusted proxy has no address limit at all.
- Guessing one person's password from many addresses is slowed per address only. The 12-character minimum carries that until passkeys.
- Where the address limit is off, the wait belongs to the email alone, and one wrong attempt every 15 minutes keeps that person out.
- Whoever uses a reset link signs in first and sees the notice first. The list on the account page is what the member finds later; it shows a takeover and does not prevent one. That needs email delivery.
- "The creator does not approve" binds an owner who could switch it off or approve from a second account they opened. The audit events for the setting, the invitation and the approval are the control. Rules an owner cannot loosen are `OEL`.
- A call row says which record an agent read, not which fields it was sent.
- The owner login can switch off a trigger or rewrite a table. Sections 7 and 8 detect a rewritten audit chain only against a head kept elsewhere.
- `CODEOWNERS` enforces nothing with one maintainer.
- Words cannot stop a model from following planted text. Sections 9 and 10 limit what an agent can do and record what it did; they do not make it safe to connect an agent that also holds other tools.

## 13. Decided by the founder (2027-01-02)

1. **Seeing what you approve:** proposals §5 stays. A person may approve changes their role cannot read, and section 10 shows what is at stake.
2. **Second approver:** one rule moves to the open core (section 10, "The creator does not approve"). The rest stays in `OEL`. The critic's second pass showed an owner can get around it; section 12 says so.
3. **Locking an email:** replaced by a growing wait (section 6). After the critic's second pass the wait belongs to an email and an address together; per email alone it made keeping a person out cheaper than today.
4. **Shared addresses:** 50 failures in 15 minutes per address.
5. **Reset links:** the member gets a notice and a lasting list now (section 7). Sending the link to the member waits for email delivery.
6. **Keeping records:** security events and agent calls are kept 400 days and may then be removed. The audit chain is never removed.
7. **Agent limits:** fixed numbers in this slice.
8. **The owner login as a superuser:** its own spec, before the first public release.

## 14. Invariants (real PostgreSQL, unless marked)

- `I-ASR-01` (script) CI fails for a `met` control with no test, and for a spec outside the fixed list without "Threats and controls".
- `I-ASR-02` Every table in `ozeno` except `schema_migrations`, which holds no tenant's data, has forced row-level security and a policy, and `ozeno_app` reaches no table in `ozeno_auth` directly.
- `I-ASR-03` Every route, static file and error answer carries the headers of section 5; no `/api` or `/mcp` answer can be cached; the built web app loads with no policy violation.
- `I-ASR-04` With a public origin set, a request for another `Host` is refused and changes nothing, while a loopback `Host` on another port can still sign in.
- `I-ASR-05` After 50 failures from one address, a correct password from that address is refused with `429` and a sign-in from another address still works. Two IPv6 addresses in one /64 count as one.
- `I-ASR-06` `X-Forwarded-For` is ignored unless proxies are configured, and then only the configured number is believed. From a private address with none configured, the address limit does not apply.
- `I-ASR-07` (unit) An attempt inside a wait and one from a limited address cause no hash; a fifth hash at once, or a second from one address, waits and then answers `503`.
- `I-ASR-08` Five wrong current passwords in a row end that session and change nothing; a wait on the email does not refuse a password change.
- `I-ASR-21` (with a clock the test sets) The wait doubles with each failure up to 15 minutes and is cleared by a correct sign-in. Two failures in a row get the same answers for an email with an account and one without. Failures from one address leave a sign-in for the same email from another address free.
- `I-ASR-22` After a reset made by someone else, the next sign-in shows the notice, and the account page still lists the reset after it was confirmed; a person's own password change is not listed.
- `I-ASR-23` With the setting on, an agent's creator cannot approve its proposals, pending ones included, can still reject them, and another permitted person can approve.
- `I-ASR-09` A thousand refused tokens, unknown emails, limited attempts and attempts inside a wait from one address add at most one `auth_events` row per wait and one count per kind and hour. Requests from 2,000 addresses in one hour add at most 1,001 counts per kind.
- `I-ASR-10` Every event named in section 7 is written. No `UPDATE`, `TRUNCATE`, or `DELETE` of a row younger than 400 days succeeds on `auth_events` or `agent_calls`, as either login. The test inserts an old row as the owner login to show that it can be removed; `ozeno_app` cannot set the time of a row and has no `DELETE` grant on either table.
- `I-ASR-11` An owner reads only events of their own company's members; no event is visible across tenants.
- `I-ASR-12` Changing any audit event makes `verify-audit` fail and name it; a head saved earlier no longer matches a rewritten chain.
- `I-ASR-13` Every submission, however it reaches the proposal engine, and every request with an agent token, on `/mcp` or `/api/v1`, adds exactly one row, except repeated refusals within a minute. A read whose row cannot be written sends no result. A submission and its row are saved together or not at all.
- `I-ASR-14` With every place in a company's write queue taken, an agent's read still gets its row and its answer.
- `I-ASR-15` No `agent_calls` row is visible to another company or changeable by the application login.
- `I-ASR-16` Every text field of every tool answer and every preview column is declared, an undeclared field is not sent, and planted instructions arrive cleaned, in a declared field only.
- `I-ASR-17` A paused agent can call nothing and its proposals cannot be approved; after resume both work again for a proposal that has not expired. With the company switch on, an agent created afterwards is refused too.
- `I-ASR-18` Removing or re-adding an agent's creator leaves the agent refused and its proposals rejectable only.
- `I-ASR-19` (with limits and a clock the test sets) The request after the limit is refused, recorded once as `limited`, and writes nothing else.
- `I-ASR-20` What the Approvals list shows as at stake equals the recorded change, whatever the agent's reason says, and every action agents may propose declares how its amount is worked out or that it moves no money.

## 15. Delivery (each PR keeps CI green)

| PR | Content | Risky review |
|---|---|---|
| A | Sections 3 and 4: the register, the row-level security test, the threat model, repository files, CI steps and the two check scripts | no |
| B | Sections 5 and 8: headers, hosts, the audit commands, the guide; one migration for the company list function | yes: every answer and the Compose file |
| C | Sections 6 and 7: sign-in limits and security events; one migration | yes: identity and `ozeno_auth` |
| D | Sections 9 and 10: agent calls, output schemas, pause, limits, what is at stake on Approvals; one migration | yes: agents and proposals |

- Each PR takes the next free migration number when it is built (`0018` is the next today).
- PR A can be built beside any other slice.
- PR B and PR C are built after page-loading PR E merges. E changes `app.ts`, `Settings.tsx`, the identity tests and `scripts/self-hosting-smoke.sh`, which they change too.
- PR B shares `static.ts`, `admin.ts`, `app.ts`, the Compose file and the self-hosting guide with both [phone](./phone.spec.md) PRs. It is built before or after each of them, never beside one. The same holds against demo-site, which shares `app.ts`, `admin.ts` and the Compose file.
- PR D changes the Approvals screen and the proposal list's answer. It waits for page-loading PR E (being built on `feat/page-loading-e`), and is built either before or after phone PR A, never beside it. The same holds for phone PR B, which adds a step to the submission path after this PR's call row. Whichever of the two comes second makes the Approvals line fit a phone.

## 16. Out of scope

- **An owner login that is not a superuser**: its own spec, with the upgrade, backup and restore path and the test helper. Until then the register lists it as a gap.
- Two-factor sign-in and passkeys (the slice after [phone](./phone.spec.md)), single sign-on with OIDC or SAML, and SCIM.
- Listing and ending a person's sessions, a common-password check, and a move to new hash settings: with the passkeys slice, and listed as gaps in the register.
- OAuth for `/mcp` (mcp-server §12).
- Custom roles, approval rules by amount and chains of approvers (`OEL`).
- Email delivery, and with it reset links sent to the member.
- Encrypting fields or backups, point-in-time recovery and recovery targets: a reliability spec.
- Removing personal data on request from records that cannot be edited: a privacy spec.
- Sending events to an outside log system, signed audit heads, and signed release images.
- A certificate such as SOC 2 or ISO 27001. The register is the evidence such an audit would start from.
