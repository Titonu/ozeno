# Identity — Login, Memberships & Enforced Permissions — Technical Specification

> **Status:** Frozen (Human Gate #1 — 2027-01-01, amended 2027-01-02, and by [page-loading](./page-loading.spec.md) 2027-01-02) • **Packages:** `packages/kernel`, `apps/server`, `apps/web` (`AGPLv3`)
> **Amended by [record-page](./record-page.spec.md) section 4 (signed off by the founder with its freeze):** `ozeno_auth.member_emails(token_hash, tenant, company, user_ids)` returns the email of each given user who is a member of the company now, to a session that is itself a member of it. It gives nobody the list of members, which stays with the owner. The roles and their permissions do not change.
> **Amended by [demo-site](./demo-site.spec.md) sections 5, 6 and 13 (signed off by the founder with its freeze):** the table `ozeno_auth.demo_sandboxes` behind four functions, and in `I-AUTH-01` the words "and, in demo mode, `demo` and `demo/start`". No existing function changes.
> **Amended by [assurance](./assurance.spec.md) sections 6, 7 and 11 (signed off by the founder with its freeze):** the lockout becomes a growing wait, sign-in is limited per address, a session ends after five wrong current passwords, `auth_events` gains fields and refuses changes, and a member sees resets of their password that they did not make.
> **Amended by [phone](./phone.spec.md) sections 6 and 9 (signed off by the founder with its freeze):** the tables `ozeno_auth.push_subscriptions` and `push_keys` behind eight functions, as the delivery notes in its section 11 describe them. `change_password`, which also takes an endpoint to keep, `redeem_password_reset`, the command-line reset and the end of a membership also remove a person's subscriptions. No role or permission changes.
> **Depends On:** [foundation](./foundation.spec.md)

## 1. Problem

The API trusts `X-Tenant-Id`, `X-Company-Id` and `X-Actor-Id` from the caller. Anyone who can reach it can read and change any company under any name. The database owner password also stays in the running app.

## 2. Identity

- Local email and password accounts. Passwords are hashed with `scrypt` (`node:crypto`, per-user salt, stored parameters), minimum 12 characters. No new dependency.
- Tables `users`, `memberships (user, tenant, company, role)`, `sessions`, `auth_events`.
- `ozeno_app` has **no direct access** to password hashes or sessions. It reaches them only through narrow `SECURITY DEFINER` functions, because login happens before any company scope exists.
- Sessions: random 256-bit token; only its SHA-256 is stored. Cookie `HttpOnly`, `Secure`, `SameSite=Strict`. Idle expiry 12 hours, absolute 7 days. Logout and password change revoke.
- `Secure` can be turned off only by an explicit setting, for plain-HTTP local use.
- Login answers identically for unknown email and wrong password. After each failure the next attempt for that email from that address is refused until a wait has passed: 1 second, doubling up to 15 minutes (stored in PostgreSQL under a keyed hash of the email). A correct sign-in clears it. After 50 failures from one address in 15 minutes, every sign-in from it is refused. Details and the case without an address limit: [assurance](./assurance.spec.md) section 6.
- Changing a password is never refused by a wait. Five wrong current passwords in a row end the session.
- A failed sign-in for an email with an account is an event in `auth_events`. For an unknown email it is a count per address and hour, without the email. Events hold the address, the browser's name and a session reference; they cannot be changed, and are kept for 400 days.
- State-changing requests require a JSON content type and a matching `Origin`.

## 3. Authorization

- The `X-Tenant-Id` and `X-Company-Id` headers together only *select* among the user's memberships; a non-member gets `403`. `X-Actor-Id` is removed. The audit actor is the user id.
- Every command and read declares `(resource, action)`. `executeCommand` and reads refuse an undeclared or ungranted permission (default deny).
- Fixed roles, defined in code:

| Role | Can |
|---|---|
| `owner` | everything, including members and closing periods |
| `accountant` | accounting and purchasing read/write; close periods; read the rest |
| `sales` | CRM read/write; create customer invoices from orders; read stock |
| `warehouse` | inventory read/write; receive purchase orders; no ledger |
| `viewer` | read only |

- A composite command requires every permission of its steps.
- Costs (valuation layers, standard costs, purchase prices) are returned only to roles with `accounting:read`.
- The dashboard returns only the sections the role may read. The reads that replace it follow the same rule: no role gets a field or a name that it did not get from the dashboard.
- The last `owner` of a company cannot be removed or demoted.

## 4. Operations

- No public sign-up. A command-line tool, using the owner login, creates a company and its first owner; it prompts for the password and never takes it as an argument.
- **Nobody sets another person's password.** Owners invite an email with a role and get a one-time link to pass on. A new person opens it and sets their own password. An existing account must sign in as that email and accept; its password does not change. Creating an invite answers the same whether or not the account exists.
- **Reset links.** An owner can create a one-time reset link for a member who belongs to that company alone. Otherwise only the command-line tool resets. Redeeming revokes every session of the user. The member sees every reset of the last 400 days that they did not make: as a notice after signing in, until they confirm it, and always on their account page.
- Link tokens are random 256-bit values, stored only as SHA-256. Invites expire after 72 hours, resets after 1 hour. A new link replaces the earlier unused one, owners can revoke invites, and a link stops working if its creator is no longer an owner. Each step is logged.
- The token travels in the URL fragment and request body, never in a path or query string.
- Email delivery is not built, so accepting an invite does not prove ownership of the address.
- Owners change roles and remove members.
- **Migration becomes a one-shot step** (a short-lived Compose service). The app container no longer receives the owner password.
- The demo seed requires a company created this way and no longer creates one.

## 5. Web

Login screen, signed-in user and company switcher, sign out. Controls the role cannot use are hidden; the server check is what enforces.

## 6. Invariants (real PostgreSQL)

- `I-AUTH-01` Without a valid session every API route except health and login and, in demo mode, `demo` and `demo/start` returns `401`.
- `I-AUTH-02` For every role × command and read, the outcome matches the permission table.
- `I-AUTH-03` A member of one company cannot reach another by any header.
- `I-AUTH-04` `ozeno_app` cannot select password hashes or session rows.
- `I-AUTH-05` Expired, logged-out and revoked sessions are rejected; the wait holds.
- `I-AUTH-06` Cross-origin state changes are refused.
- `I-AUTH-07` An invite or reset link works once, within its lifetime; an invite for an existing account grants nothing without that account's session.
- `I-AUTH-08` No response to a role without `accounting:read` contains a cost.

## 7. Out of Scope

SSO and multi-entity (`OEL`), email password reset, two-factor, custom roles, agent API tokens and real AI proposals (next spec), reopening closed periods.
