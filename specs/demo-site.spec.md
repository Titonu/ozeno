# The Public Demo Site (demo.ozeno.id) — Technical Specification

> **Status:** Frozen (Human Gate #1 — 2027-01-02) • **Packages:** `apps/server`, `apps/web`, `packages/kernel` (one migration) (`AGPLv3`), `docs/`, `scripts/`
> **Depends On:** [demo-company](./demo-company.spec.md), [identity](./identity.spec.md), [proposals](./proposals.spec.md), [self-hosting-guide](./self-hosting-guide.spec.md)
> **Amends:** [identity](./identity.spec.md) `I-AUTH-01`, as listed in section 13 • **Touches:** [assurance](./assurance.spec.md) (draft) and [phone](./phone.spec.md) (frozen), see section 13

## 1. Problem (read from the code at `f59bc03`; nothing was deployed or measured)

`admin create-demo` builds PT Kayu Raya in any installation. It cannot be put on a public address as it is:

- **One shared company is spent by its first visitor.** Three proposals wait for approval. The first person approves them, and everyone after finds an empty Approvals page. The same holds for the part-delivered order, the open periods and every other state the demo promises.
- **What one visitor types, the next one reads.** Contact names and notes are shown to whoever comes after.
- **A published password locks everyone out.** Five wrong tries lock an email for 15 minutes, for all visitors.
- **An owner can do things a stranger must not do on our server:** invite a real email address, set a password, hand out a reset link.
- **Nothing can be deleted.** A demo company only fills up and ages. After seven days its waiting proposals have expired.
- **There is no limit on what a stranger costs us.** Every sign-in attempt computes a password hash, also for an email nobody has, and writes a row. Every action is a serializable transaction. The server has 10 database connections, and 6 of them for writes, for all companies together.

## 2. Rules

1. **Every visitor gets their own PT Kayu Raya.** Nobody sees or changes another visitor's company. Row-level security already separates companies, and this slice adds no exception to it.
2. **A session is still opened only by the password check in the database.** This slice adds no second way in, and changes no existing function in `ozeno_auth`.
3. **Demo mode is off unless the installation sets a secret.** Without it, the demo routes answer as unknown routes do, and nothing else differs.
4. **Turning demo mode on gives nobody access to a real account.** The demo routes sign in only to accounts of a sandbox, and sign-in by password is closed while it is on.
5. **The application never deletes.** The site is reset from outside: its database is thrown away and built again.
6. **The server never builds a company, and never holds the owner login.** Companies are built ahead by the admin tool, in short runs, as `create-demo` builds them.
7. **Nothing about a visitor outlives the reset.** We ask for no email address and load no analytics. What the database holds about a visit is gone every night.

## 3. Threats and controls

| Threat | Control | Section |
|---|---|---|
| A visitor reads or changes another visitor's company | Own company and own accounts for each; row-level security as it is | 4 |
| A stranger signs in to a real account through demo mode | The demo routes open only sandbox accounts; password sign-in is closed | 6, 7 |
| The secret leaks | It opens nothing over HTTP, because the password route is closed. It is changed together with a reset | 6, 11 |
| A stranger makes us compute password hashes | Password sign-in is closed. Starts and switches are limited | 7, 9 |
| A stranger makes us build companies without end | A ceiling per hour, counted in the database, also across restarts and failed builds | 5 |
| A stranger pretends to come from many addresses | The server's port is published on the host's loopback address only, behind one trusted proxy | 9, 11 |
| A stranger sends requests with made-up cookies or tokens | A limit per address, applied before the database is asked | 9 |
| A visitor invites a real person or sets a password on our server | Those routes are refused | 7 |
| One visitor slows the site for the others | Limits on requests at once, reads and writes for each sandbox | 9 |
| The reset destroys another installation's data | Its own Compose project and volume, named in the script | 10 |
| The reset fails and nobody notices | The script ends with an error when the old volume is still there, and the guide says what to watch | 10, 11 |

## 4. A sandbox

A sandbox is one demo company for one visitor.

- **Its id** is 16 random characters (80 bits, lower-case letters and digits), such as `k7f3q9x2m4t8w1zc`.
- **Its company** is tenant `demo`, company `kr-<id>`, named "PT Kayu Raya".
- **Its people** are the cast of the demo company, with their own accounts: `sari@<id>.kayuraya.example` and so on. An account has one membership, in its own sandbox, so a session shows no other company.
- **Its password** is one value for the five accounts: `HMAC-SHA256(OZENO_DEMO_SECRET, "ozeno-demo/1/" + company id)`, as text. It is stored nowhere. The admin tool derives it to create the accounts, and the server derives it again to sign a visitor in.
- **Its content** is what `create-demo` builds for the UTC day it is built on, every chapter, the assistant included.
- **A session is "in a sandbox"** when its user has exactly one membership, in tenant `demo`, in a company named `kr-` and 16 such characters. The server needs no table to tell.

The build function takes the cast's addresses as a parameter. `create-demo` and its command line do not change, and PT Kayu Raya at `demo/kayu-raya` stays what the self-hosting guide describes.

Someone could make a company by hand that fits the description of a sandbox. It gains them nothing: its accounts have another password, and no session for it can be opened while password sign-in is closed.

## 5. The pool

Building takes about 12 seconds on a laptop, so sandboxes are built ahead.

- **`admin demo-pool --keep 20 --per-hour 60`** is a short run, started every minute by a timer on the host, like `create-demo` is started. It builds spares until `--keep` are ready, then ends.
- **One lock on the host** (`flock` on one file) is taken by every pool run and by the reset. A pool run that finds it taken ends at once. So two runs never build at once, and none builds during a reset.
- It needs both logins and the secret, and refuses an application login that bypasses row-level security. **No service of the site keeps the owner login** (identity §4).
- **One new table**, `ozeno_auth.demo_sandboxes (company_id, started_at, ready_at, claimed_at)`, behind four functions. The application login cannot read or write the table.
  - `ozeno_auth.demo_begin(company_id, per_hour)`: owner login. Writes the row before anything is built, and answers the UTC day it stored, which the build uses as its today. Refuses when `per_hour` rows were begun in the last hour. The count is taken from the table under a lock, so it is exact and a restart of the pool does not forget it.
  - `ozeno_auth.demo_ready(company_id)`: owner login. Marks the row after the last chapter, the assistant's, is built.
  - `ozeno_auth.demo_spares()`: owner login. How many are ready, unclaimed and begun on today's UTC day.
  - `ozeno_auth.demo_claim()`: application login. Gives one such spare, oldest first, and marks it claimed, or nothing. It never gives a row that is not ready, or one begun on an earlier UTC day.
- **A build that fails** leaves its row begun and never ready, and a company with five accounts that nobody can reach. It counts toward the hour. After three failures in one run, the run ends with an error and builds no more.
- Each function is closed to everyone but the login named for it.
- The table exists in every installation and is empty in all but the demo site. Knowing a sandbox's id opens nothing.

## 6. Coming in

- **`GET /api/v1/demo`** needs no session and answers `{ resetsAt }`: the next midnight UTC.
- **`POST /api/v1/demo/start { as, fresh? }`** needs no session. `as` is one of the five people.
  - From a caller with a session in a sandbox, and without `fresh`, it switches person in that sandbox and claims nothing. It counts as a switch in section 9.
  - With `fresh`, it ends the session the caller came with, once the new one is open.
  - Otherwise it checks the limits of section 9, then claims a spare. With none it answers `503` with `Retry-After: 30`, and the page says the demo is getting ready.
  - It derives the password and signs in as that person by calling the ordinary `login` function, which sets the ordinary session cookie.
- **`POST /api/v1/demo/switch { as }`** needs a session in a sandbox. It answers `401` without a session and `403` to a session that is not in a sandbox. It signs in as another person of the same sandbox first, and ends the session the caller came with only when that worked. No id of a sandbox is ever taken from the caller.
- Both `POST` routes are refused from another origin, like every other.
- A visitor whose session ended cannot get back into their sandbox. They start a new one.
- **`I-AUTH-01` changes (section 13):** in demo mode, `GET /api/v1/demo` and `POST /api/v1/demo/start` also answer without a session.

## 7. What is different inside the demo site

With the secret set, for every caller:

| Route | Answer |
|---|---|
| `POST /api/v1/auth/login` | `403` "Not available in the demo" |
| `POST /api/v1/invitations`, `.../invitations/:id/revoke`, `/auth/invitations/inspect`, `/auth/invitations/accept` | `403`, the same |
| `POST /api/v1/members/:userId/reset-link`, `/auth/reset`, `/auth/password` | `403`, the same |
| `POST /api/v1/members/:userId/role` | `403`, the same |

- The password route is refused before any hash is computed and before any row is written. So a leaked secret opens nothing over HTTP, and nobody can lock a sandbox's accounts.
- A route of the table that needed a session before still answers `401` without one. The `403` is for a caller who is signed in, and for the routes that never needed a session.
- Everything else works as in any installation, inside the visitor's own company: approving and rejecting proposals, every action, closing a period, the purchasing limits, notes, reports and the audit log.
- **Agents (decision 4).** The owner of a sandbox may create an agent and connect an AI app to `/mcp`, as the Agents screen explains. `POST /api/v1/agents` answers `403` when the sandbox already has three active agents, the assistant included. Creates sent at the same moment may pass this by one or two, which is accepted. An agent dies with the sandbox at the reset.
- **Web push is off:** the site sets `OZENO_PUSH=off` (phone spec). With it off, the server of the demo site sends nothing to another host.
- Every answer carries `X-Robots-Tag: noindex`.

## 8. The web app

- **The sign-in page**, when `GET /api/v1/demo` answers: the password form is replaced by a short text and five buttons, one for each person with their role and one line on what they do. Under them: "Invented data. This company is yours until" and the reset, in the visitor's own time.
- **A band above every page** says: "Demo company · you are Budi Santoso, accountant · resets in 5 h 12 min", with **Switch person**, which lists the other four.
  - The band uses neither Jade nor Indigo, and has its own shape and word, as the colour contract asks.
- **Members** shows the cast and says that invitations, role changes and reset links are off in the demo. Their buttons are not shown.
- A `403` "Not available in the demo" from any route shows those words, never a generic error.
- A `429` shows "Too many requests. Trying again in a moment" and tries again after `Retry-After`.
- A full sandbox (section 9) says: "This demo company is full. Start a new one", with a button that sends `fresh`.

## 9. Limits

Counted in the memory of the one server process, apart from the build ceiling of section 5. A restart forgets them, which is accepted for a site that resets every night.

| What | Limit | Then |
|---|---|---|
| Sandboxes claimed from one address | 10 an hour and 30 a day | `429` with `Retry-After` |
| Tries to start from one address, the refused and the `503` ones included | 10 a minute | `429`, before the database is asked |
| Requests from one address with a cookie or token the server does not know | 30 a minute | every request from it is refused with `429` for the rest of the minute, before the database is asked |
| Sandboxes built in all | 60 an hour (section 5) | `503`, "getting ready" |
| Switching person in one sandbox | 30 an hour | `429` |
| Requests of one sandbox being answered at once, people and agents together | 6. Up to 20 more wait, each at most 10 seconds | `429` with `Retry-After` |
| Writes in one sandbox | 600 in all | `429` "This demo company is full" |
| Reads in one sandbox | 120 a minute | `429` with `Retry-After` |

- **A write** is a `POST` to `actions/:name`, `proposals` and its approve, reject and withdraw, a record's notes, `agents` and its revoke, and `settings/purchasing`, and a `/mcp` call that submits or withdraws a proposal. It counts when it arrives, refused or not.
- **Everything else is a read**, `POST /api/v1/reports` included. The demo routes and signing out count as neither, so a full sandbox can still be left, switched in and replaced.
- **On `/mcp`** a limit answers as the limit per agent does today: a tool error in words, not an HTTP status.
- **The app's own pages fit.** Inventory and Accounting each load six things at once; that is why six are answered at once and more wait.
- **The address** is the connection's own. `OZENO_TRUSTED_PROXIES` (a count, default `0`) says how many proxies in front may be believed. Only then is `X-Forwarded-For` read, from the right. IPv6 addresses count by their first 64 bits, and an IPv4 address written as IPv6 (`::ffff:1.2.3.4`) counts as that IPv4 address. This is the rule of the assurance draft, section 6.
- **The stores** hold at most 10,000 addresses and 5,000 sandboxes. Beyond that, further ones share one entry.
- **A private or loopback address is an address like any other.** A site set up without its proxy count therefore limits all visitors together to 10 an hour, which shows at once. The assurance draft turns its sign-in limit off in that case; this limit stays on, because the demo site always has a proxy (section 13).
- These limits bound what one sandbox and one address can ask for. They do not bound the whole site: see section 12.

## 10. Resetting

- **Every night at 00:00 UTC (07:00 WIB)** the site's stack is taken down with its database volume and started again: `scripts/demo-reset.sh`, run by a timer on the host.
- The script names its Compose file and its project, `ozeno-demo`, and refuses to run without `OZENO_DEMO_SECRET`. It cannot reach the volume of another installation, also in a checkout that runs one.
- It takes the host lock of section 5 and waits for a pool run to end, so nothing starts the database again while it is being removed.
- **When the volume is still there after taking the stack down, the script ends with an error and starts the stack again as it was.** The site then stays up on yesterday's companies, which still hold what the demo promises for six days. Rule 7 is not met until the next reset works, so the guide names this as the first thing to watch (decision 11).
- The site is away for about a minute. The first spare is ready after the next pool run.
- Everyone is signed out and every sandbox, agent and row about a visit is gone. The band counts down to it.
- **The demo's day is the server's UTC day.** Because the reset is at midnight UTC, every spare is built on the UTC day it is claimed. A spare left from an earlier day, after a reset that failed, is never claimed.
- **The reader's day can differ by one.** The web app asks with the reader's own date, and the server accepts one day either side of its own. A reader in the Americas is on the day before the build for some hours, and a reader in Asia on the day after. The promises of the demo company have to hold for both (SITE-11).
- **The app gains no way to delete a company, a user or a record.**

## 11. Running the site

- **`docker-compose.demo.yml`**, a file of its own with `name: ozeno-demo`, a volume under another key than the main file's, and its own port setting: PostgreSQL, the one-shot `migrate` service and `ozeno`. Two long-running containers, as in self-hosting, and no other software beside the proxy.
- **Who gets what:** `migrate`, which also runs the pool, gets both logins and the secret. `ozeno` gets the application login and the secret, and never the owner login.
- **The server's port is published on the host's `127.0.0.1` only**, behind one proxy on the same host, with `OZENO_TRUSTED_PROXIES=1`. Nobody can reach it past the proxy and claim an address of their choice.
- **Settings:** `OZENO_DEMO_SECRET` (64 or more hexadecimal characters, which is 32 bytes; the server and the pool refuse a shorter one, and an empty one counts as not set), `OZENO_PUBLIC_ORIGIN=https://demo.ozeno.id`, `OZENO_TRUSTED_PROXIES=1`, `OZENO_PUSH=off`.
- **The secret is changed only together with a reset.** Spares built under the old one could be claimed and then not signed in to.
- **Two timers on the host**, both through the one lock: the pool every minute, the reset at 00:00 UTC.
- **`docs/demo-site.md`:** the settings, the proxy example, the two timers, what to watch (that the reset ran, spares ready, builds failed, disk), and that the proxy's own access log is switched off, so that rule 7 holds outside the database too.
- The host, the DNS record, the certificate and the secret are the founder's. None of them is in the repository.

## 12. Known limits

- **A patient stranger can keep the pool empty** from many addresses. The site then says "getting ready" to everyone, and builds no more than 60 companies an hour. There is no CAPTCHA, because that would load a third party's code.
- **Many sandboxes together can fill the server.** It has 10 database connections. The limits hold each sandbox to 6 requests at once, and not the site as a whole. How many busy sandboxes it carries is not measured.
- **60 builds an hour is also the most new visitors the site takes in an hour**, with no abuse at all.
- **A fault that fails every build** uses the hour's 60 in 20 minutes and leaves 60 unreachable companies, until the reset.
- **A build beside visitors.** Delivery note, PR A, approved by the founder on 2027-01-02: SITE-15 failed while a build was one large serializable transaction. PostgreSQL cancelled it in favour of visitors' writes, and ran out of room for conflict records, which made visitors' own writes fail. So the pool commits each step of a build by itself, as an ordinary command. This is the one way in which the companies of rule 6 and section 5 are not built as `create-demo` builds them. `create-demo` still uses one transaction. A build that stops halfway leaves a company that is never ready and never given out. The pool also picks an id that does not come right after a claimed sandbox, because neighbours share index pages and a build there can be cancelled over and over. When no such id is found, or the neighbour is claimed during the build, only the retries of each step are left, and the build may fail and count toward the hour.
- **Disk.** Up to 1,440 sandboxes can be built in a day. What one takes is not measured. PR A measures it and `docs/demo-site.md` states what the host needs.
- **An office or a mobile carrier behind one address** shares its 10 starts an hour. Someone there who sends made-up cookies gets the whole address refused for a minute at a time.
- **Around 1 January**, a reader whose own date is already in the new year, while the server's is not, finds no open period for today until the owner of their sandbox opens the year. That is seven hours in Jakarta.
- **A visitor loses their company at 00:00 UTC**, also one started a minute before. That hour is the evening in the Americas.
- **A visitor can type anything into their own company.** Nobody else reads it, and it is gone at the reset.
- **The site runs one server process.** The limits are per process.
- **An AI app connected to a sandbox** stops working at the reset, and has to be connected again to a new one.

## 13. What changes in other specs

- **demo-company §9** is answered by this spec: signing in (section 6), what a visitor must not do (section 7), abuse (section 9), rebuilding (section 10).
- **identity `I-AUTH-01`** gains the words "and, in demo mode, `demo` and `demo/start`". Signed off with this freeze (decision 3), and changed in PR A. Every other route keeps its `401` without a session.
- **demo-company §7** is not changed: the command line of `create-demo` stays as it is.
- **identity §4** holds: no running service receives the owner login.
- **assurance (draft):**
  - §6: this slice brings `OZENO_TRUSTED_PROXIES` and the 64-bit rule with the same meaning. Whichever freezes second takes the other's wording. The two differ on purpose for a private address, as section 9 says.
  - §7 would store the address of a sign-in in `auth_events`. On the demo site that row is gone at the reset, which is what rule 7 promises.
  - Its rule for new tables is met: the table sits in `ozeno_auth` behind definer functions.
  - §2 says a caller nobody knows adds "only counts, never rows". `demo/start` adds a session, a sign-in event and a claim for such a caller, at most 60 an hour.
  - §9 would write one row for every request of an agent, reads included. In a sandbox that is bounded by 120 reads a minute and not by the 600 writes, and is gone at the reset.
- **phone (frozen):** `OZENO_PUSH=off` on the demo site. Its PR B and this spec's PR A both change `app.ts` and `admin.ts`, so they are not built at the same time. Each migration takes the next free number when it is built.

## 14. Decided at freeze

All twelve as proposed.

1. **Own company for each visitor**, not one shared company. *Decided: own company.* A shared one is spent by its first visitor.
2. **Signing in by a derived password**, not by a new database function that opens a session. *Decided: derived password.* It adds no way in.
3. **Two sign-offs on identity:** a new table and four functions in `ozeno_auth`, and the words added to `I-AUTH-01`. *Signed off by the founder with the freeze.*
4. **Agents in a sandbox.** *Decided: allowed, two per sandbox.* Connecting an AI app is what the product is for. The other choice is to refuse them and show only the assistant's five proposals, which removes `/mcp` as a road for abuse.
5. **Reset at 00:00 UTC (07:00 WIB).** *Decided as written:* it keeps every company inside one day of the server. It costs the Americas their evening minute. Any other hour needs companies dated for the next day.
6. **The numbers:** 20 spares, 60 builds an hour, 10 starts an hour and 30 a day per address, 6 requests at once and 600 writes per sandbox. *Decided as written, to be tuned after the first week.* The starts per address are generous on purpose: mobile carriers put many people behind one address, and the 60 an hour already bound the cost.
7. **The pool as a short run from a host timer**, not a service that keeps the owner login. *Decided: the timer.*
8. **`noindex` on every page, and no analytics.** *Decided as written.* The other choice is to let the sign-in page be indexed.
9. **Password sign-in is closed on the demo site**, so it has no operator account either. *Decided as written.* The site is looked after from its host.
10. **The language of the site.** *Decided: English, as the app is today.*
11. **When a reset fails**, the site stays up on yesterday's companies and the script reports the error. *Decided as written.* The other choice is to keep the site down until someone looks.
12. **At the limit of requests at once, a request waits** up to 10 seconds before it is refused. *Decided as written*, because the app's own pages load six things at once.

## 15. Invariants (real PostgreSQL, unless marked)

| Id | Invariant |
|---|---|
| SITE-01 | Without `OZENO_DEMO_SECRET`, the three demo routes answer exactly as an unknown route does, with and without a session, and the routes of section 7 work as before. |
| SITE-02 | `demo/start` and `demo/switch` open a session only for an account of a sandbox that `demo_claim` gave out or that the caller's session is in. They take no email, password or sandbox id from the caller. |
| SITE-03 | Two visitors who start at the same moment get two different sandboxes. A sandbox is claimed once. |
| SITE-04 | An account of a sandbox has exactly one membership. `demo/switch` answers `401` without a session and `403` from a session that is not in a sandbox, and opens nothing. |
| SITE-05 | `demo/switch`, and `demo/start` from inside a sandbox, one after another, leave one live session, in the same sandbox, and claim no spare. A switch that fails leaves the old session live. `fresh` leaves one live session, in the new sandbox. |
| SITE-06 | Each route of the table in section 7 answers `403` for every role, and without a session `401` where it needed one before and `403` where it did not. It computes no password hash, and creates, changes or reveals nothing. |
| SITE-07 | The password of a sandbox is in no table, no log line and no answer. The secret is in no answer and no log line. A secret shorter than 32 bytes stops the server and the pool at start, and an empty one leaves demo mode off. |
| SITE-08 | With no spare, `demo/start` answers `503` and builds nothing. In `docker-compose.demo.yml` the `ozeno` service receives no owner login, and its port is published on `127.0.0.1` only. (read from `docker compose config`) |
| SITE-09 | Each limit of section 9 but the build ceiling answers as the table says at the first request over it, and not before. Reports and `/mcp` reads count as reads. A full sandbox can still switch, sign out and start a fresh one. A seventh request at once waits and is answered. An address over its limit of unknown cookies is refused without a query. (unit, with a clock) |
| SITE-10 | The address is read from `X-Forwarded-For` only as far as `OZENO_TRUSTED_PROXIES` allows, two IPv6 addresses in one /64 are one address, and `::ffff:1.2.3.4` is `1.2.3.4`. A caller cannot choose their own. (unit) |
| SITE-11 | A sandbox built by the pool, with its own addresses, meets DEMO-06 and DEMO-08 and shows its assistant's five proposals. The lines DEMO-06 promises on Today also hold when the reader's date is the day before and the day after the build. |
| SITE-12 | `demo_begin` refuses the 61st company in an hour, also after a restart of the pool, when every build failed, and when two callers ask at once. A run stops after three failures. A run that finds the host lock taken builds nothing. |
| SITE-13 | `demo_claim` never gives a row that is not ready, or one begun on an earlier UTC day. The application login cannot read the table and cannot call the three owner functions. |
| SITE-14 | After `scripts/demo-reset.sh` and one pool run, the site answers, a sandbox starts, and a company from before does not exist. The script touches no volume but its own, and ends with an error when its volume is still there. (smoke test) |
| SITE-15 | Five builds finish while four other sandboxes are written to without pause, and none of those writes is refused. How long the builds and the slowest write took is stated in the pull request. |
| SITE-16 | A sandbox with three active agents refuses another, whatever their names. |
| SITE-17 | Every answer of the demo site carries `X-Robots-Tag: noindex`. With `OZENO_PUSH=off`, a submitted proposal sends nothing to another host. |
| SITE-18 | The sign-in page shows the five buttons only when `GET /api/v1/demo` answers, and the password form otherwise. (web) |
| SITE-19 | The band is on every page of a sandbox, uses neither Jade nor Indigo, and its switch lists the other four people. (web) |
| SITE-20 | "Not available in the demo" and a full sandbox show their own words, and the full sandbox offers a fresh one. (web) |

## 16. Delivery (each PR keeps CI green)

- **PR A, risky:** the migration, `admin demo-pool`, the cast's addresses as an input of the build, the three demo routes, the refusals of section 7, the limits and the address rule. SITE-01 to 13 and 15 to 17. It also measures the size of one sandbox.
- **PR B:** the web app of section 8. SITE-18 to 20.
- **PR C:** `docker-compose.demo.yml`, `scripts/demo-reset.sh`, `docs/demo-site.md`, a smoke test that starts the demo stack, runs the pool, starts a sandbox, switches person and resets. SITE-14.

Putting it on a host is the founder's step, after PR C.

## 17. Out of scope

- Keeping a sandbox past the reset, or coming back to one.
- A demo of a date the visitor chooses, or of another company.
- Collecting email addresses, a sign-up, or a path from the demo to an own installation.
- A CAPTCHA or any third-party protection.
- More than one server process, and a limit on the site as a whole.
- The chapters of modules that are not built yet (manufacturing, the showroom till, projects). They arrive in every sandbox with their modules.
