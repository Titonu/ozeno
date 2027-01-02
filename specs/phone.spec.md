# Phone — Be Told and Decide From a Phone — Technical Specification

> **Status:** Frozen (2027-01-02) • **Packages:** `apps/web`, `apps/server`, `packages/kernel` (one migration) (`AGPLv3`)
> **Depends On:** [proposals](./proposals.spec.md), [identity](./identity.spec.md), [zenui-v2](./zenui-v2.spec.md), [zenui-v2-1](./zenui-v2-1.spec.md), [record-page](./record-page.spec.md), [pulse-slice2](./pulse-slice2.spec.md), [page-loading](./page-loading.spec.md)
> **Built around:** [assurance](./assurance.spec.md) (draft), which changes some of the same files and functions. The order is in section 11.
> **Amends:** [zenui-v2-1](./zenui-v2-1.spec.md) small screens, [proposals](./proposals.spec.md) web, [identity](./identity.spec.md) (a table, new functions and changes to existing functions in `ozeno_auth`, which needs the founder's sign-off), as listed in section 9

## 1. Problem (read from the code at `196094a`; not yet looked at on a phone)

An agent proposes, and a person approves. That person is often away from a desk, and while they are away the agent waits.

- **Nobody is told.** A proposal shows as a count in the menu and a notice on Today. A person who does not open Ozeno never learns that something waits. The proposals spec left notifications out.
- **A proposal has no address.** The app keeps the open page in memory only. Nothing outside the app can lead to one proposal, so a notification would have nowhere to go.
- **On a phone, the proposal is below the whole list.** Under 900px the list of up to 200 proposals comes first and the chosen one after it.
- **What the approver must read can be off the screen.** Changes and document lines are tables that scroll sideways inside their frame. A person can approve an amount they did not see.
- **Controls are small for a thumb.** Buttons are 36px high, rows 32px in compact height, and text fields 13px in compact height, which makes an iPhone zoom in when a field is tapped.
- **Ozeno cannot be put on a home screen** as an app: there is no manifest and no icon for it.

This slice makes three screens good on a phone (Approvals, Today, the record page), gives a proposal an address, lets Ozeno be installed from the browser, and tells the people who can approve when a proposal waits. **It adds no new way to change the books.** Approving still happens on the Approvals screen, by a signed-in person, with the version check.

## 2. Rules

1. **A notification is a hint, never the truth.** It may be late or lost. The count in the app is what holds. Nothing in Ozeno waits for a notification.
2. **A notification names the kind of action and who proposes it, and no record.** No amount, no contact, no product, no text an agent wrote.
3. **Nothing is decided outside the Approvals screen.** A notification has no Approve button.
4. **What a person approves fits the screen.** On the proposal, nothing scrolls sideways.
5. **The phone shows the same truth as the desk.** Nothing from the API is kept on the device to be shown later.

## 3. The three screens on a phone

"Phone" means the existing small-screen layout, below 900px. The layouts above it do not change.

**For all pages below 900px**

- Every button, link in a list, menu item and form control is at least 44px high, whatever row height the person chose. Rows of tables keep the chosen height.
- Text fields use at least 16px text, so a phone does not zoom in.
- The page never scrolls sideways at 360px wide. A table may still scroll inside its own frame, except on a proposal (below).
- The page is as high as the visible screen (`100dvh`), and nothing sits under the home bar of the phone (`viewport-fit=cover` with the safe-area insets).

**Approvals**

- The page opens on the list: "Waiting for you", then "Earlier". Nothing is chosen until the person taps. (On the desk the first waiting proposal stays chosen, as today.)
- Tapping a proposal shows it alone, with "Back to approvals" above it.
- **The company's name stands above the proposal.** On a phone the company choice is inside the closed menu, and an address can open a proposal of another company than the one the person last used.
- After a decision the list returns, with the message of what was done.
- **Changes are not a table here.** Each changed field is a block: its name, then the value now, then the value if approved, each with its word ("Now", "If approved"). The words and the Indigo mark for proposed values stay as on the desk.
- **New document lines are blocks too:** one block for each line, every field with its name.
- **Approve and Reject come after the last change and do not stay in view.** To reach them a person passes everything that will change. Above the changes one line says how much there is: "14 changes: 9 in Accounting, 5 in Inventory".
- The rest is as today: the notice when the result would differ, the guard against a double tap, the optional reason for rejecting.

**Today**

- The order stays: what needs a look, the waiting proposals, the figures.
- A figure is its name and its number on one line, or the number below the name when both do not fit. A number is never cut short or replaced by dots.
- The notice about waiting proposals opens Approvals.

**Record page**

- One column: title and state, "Where it stands", the facts, the lines, the Trail.
- State, total and what is still open are in view without scrolling sideways. Line tables keep scrolling inside their frame.
- "Add note" and its field follow the rules above.

The other pages get the rules "for all pages" and no other work.

## 4. An address for a proposal

- `/#proposal=<tenantId>/<companyId>/<proposalId>`. It is in the fragment, like invitation links, so it reaches no server log.
- Tenant and company ids are text an operator chose and may hold `/`, `=` or `%`. Each of the three parts is percent-encoded when the address is written, and checked against the id rules when it is read. A part that fails gives the page below.
- Opening it signed in: the app chooses that company and shows the proposal on Approvals.
- Opening it signed out: the sign-in screen, then the proposal.
- A proposal the person may not read, an unknown one, a company they do not belong to and a broken address all give the same page: "This proposal cannot be opened", with a link to Approvals. It does not say which it is.
- **Back.** Below 900px, opening a proposal from the list adds a step to the browser's history, so the phone's Back button returns to the list. When the app starts on an address, the list is put under it first, so Back still goes to the list and not out of Ozeno. At 900px and above, choosing a proposal replaces the address and adds no step.
- Reading and writing the address is a module of its own, outside `App.tsx`, so that it can be tested without a browser.
- No other record gets an address in this slice.

## 5. Installing

- A web app manifest: name "Ozeno", start at `/`, shown without browser bars, icons of 192px and 512px and a maskable one, made from the existing brand files.
- The colours in the manifest and the `theme-color` are the surface and ink tokens. Never Jade or Indigo.
- The server sends the manifest with its own content type, and the service worker file with `no-cache`.
- If the content security policy of the assurance spec is on `main` when this is built, the manifest and the service worker must load under it from the app's own origin, with no violation. If this slice is built first, the assurance slice must keep them loading. Whichever comes second adds the test.
- Ozeno does not ask people to install it. The steps are in the account panel, next to the notifications switch, where an iPhone needs them (section 6).

## 6. Notifications

### Who is told, and when

- When an agent submits a proposal, Ozeno tells each person who is a member of that company now, whose role holds every permission of the action, and who turned notifications on for that company on at least one device. These are the people who can read and decide it.
- A proposal is submitted in two places, `POST /api/v1/proposals` and the MCP tool. Both tell, through one function.
- It happens after the proposal is saved, never inside its transaction. Submitting gives the same answer whether telling works, fails, hangs or is switched off, and does not wait for it.
- A repeated submit with the same idempotency key tells nobody again.
- Nothing is sent when a proposal is approved, rejected, withdrawn or expires, or when its preview changes.
- **One device gets at most one notification a minute for a company.** Others in that minute are dropped (rule 1): the person who opens Ozeno sees all that wait. A newer notification replaces the older one of the same company on the screen.

### What it says

| Part | Text |
|---|---|
| Title | the company's name |
| Body | "`<agent name>` proposes: `<action title>`", for example "Purchasing helper proposes: Create a purchase order" |

- The action title is a fixed text from the code. The agent's name was written by an owner, and no agent can change it.
- It never holds the subject line, the agent's reason, an amount, a contact, a product or a document number. The subject can hold a contact's name, and the reason is text nobody checked.
- Besides the text it carries the three ids of the address in section 4, and nothing else.
- Tapping it opens Ozeno on that proposal. If Ozeno is already open, that window comes to the front and goes there.

### One browser, several companies

A browser has **one** subscription, with one address (the endpoint), whatever company is open. Ozeno keeps one row for each company that the person turned on, all with that same endpoint.

- A row is known by (endpoint, tenant, company).
- Switching a company off removes that row only. The browser's own subscription is left alone, because other companies may use it.
- **Signing out ends the browser's subscription and removes every row of that endpoint,** for all companies.
- When the app opens signed in, it sends the browser's endpoint. The server answers which rows belong to it, so the switch shows the truth for this device, and:
  - rows of that endpoint under **another user** are removed (a shared phone or tablet),
  - the rows of this user are marked as confirmed now.
- **A row ends 30 days after it was last confirmed.** A phone whose owner never opens Ozeno goes quiet after a month, and a device added with a stolen session does not listen for ever.
- If the browser replaced its subscription, or the server's key changed, the switch shows off and the old rows are removed.

### Turning it on

- The account panel gets "Notifications on this device", with the company's name: a switch, and a list of the person's other devices for this company with "Remove" on each. A device is listed by a short name the browser gives, such as "iPhone, Safari", and the day it was added.
- The browser's permission question appears only after the person taps the switch.
- On Approvals, a person who can approve and has notifications off on this device sees one line: "Get told on this phone when a proposal waits", with "Turn on" and "Not now". "Not now" is remembered on the device.
- Where it cannot work, the switch is replaced by the reason:
  - iPhone or iPad, not on the home screen: the two steps to add it (Share, then "Add to Home Screen"), and that notifications work from there.
  - Not on HTTPS: "Notifications need HTTPS".
  - Blocked in the browser: where to allow it.
  - The browser's push service is not one Ozeno sends to: "This browser's notification service is not supported". The subscription the browser just made is ended again.
  - Switched off for this install: nothing is shown.
- Notifications are per company. A person in two companies turns them on in each.

### What is stored

A table `ozeno_auth.push_subscriptions`: user, tenant, company, endpoint, its two keys, the device's short name, when it was added, when it was last confirmed, and how many sends failed in a row. `ozeno_app` cannot read it. It uses functions, as for sessions:

| Function | Who may call it | Does |
|---|---|---|
| `push_subscribe(session, tenant, company, endpoint, keys, name)` | a session that is a member of the company | adds or renews the row. At most 10 devices for a user in a company. |
| `push_confirm(session, endpoint)` | any session | the rules under "One browser, several companies". Returns the caller's rows of that endpoint, by company. |
| `push_devices(session, tenant, company)` | a session that is a member | the caller's own devices: id, name, day added. No endpoint, no key. |
| `push_unsubscribe(session, id)` | any session | removes a row of the caller's own, and no other. |
| `push_sign_out(session, endpoint)` | any session | removes every row of that endpoint. |
| `push_targets(agent_token_hash, roles)` | the holder of a live agent token | endpoints and keys of current members, in **that agent's company**, who have one of the roles. No user id, no email. |
| `push_result(id, ok)` | the sender | a success sets the failures to 0. A failure adds one, and the fifth in a row removes the row. `404` and `410` remove it at once. |
| `push_key()` | the sender | the install's key pair, created on first call. |

- `push_targets` asks for the agent's token because only an agent's submit tells anybody. The app role cannot use it to look into a company it holds no live token for. The server works out the roles from the permission table in code, which is the only place that says what a role may do, and keeps the result in memory until it has sent.
- Turning on, off, removing and the removal of another user's rows each add an `auth_events` row. They are written like every other event of that table at the time: with the address, browser and session fields of the assurance spec once those exist, and never updated or deleted by this slice. Sending adds a log line with the company and the outcome, and no text.

**Every way a subscription ends**

| What happens | Rows removed | Where |
|---|---|---|
| The person switches a company off, or removes a device | that row | `push_unsubscribe` |
| The person signs out on the device | all rows of that endpoint | the app calls `push_sign_out` before `logout` |
| A password is changed | all rows of the user, except those of the endpoint the caller sends | `change_password` (it keeps the caller's session too) |
| A reset link is redeemed | all rows of the user | `redeem_password_reset` |
| The command-line tool resets a password | all rows of the user | `admin.ts` |
| The membership is removed | the user's rows for that company | a trigger on `memberships`, after delete |
| The role changes | none. `push_targets` reads the role at the time of sending | |
| Another user confirms the same endpoint | the earlier user's rows of that endpoint | `push_confirm` |
| 30 days without confirmation | that row | `push_targets` leaves it out, and `push_confirm` removes it |
| The push service says it is gone, or five sends failed in a row | that row | `push_result` |
| `admin reset-push` | every row and the key | the command-line tool, for a key that may have leaked |

### Sending

- Web Push as the standards define it: the message is encrypted for the device (RFC 8291) and signed with this install's key (VAPID, RFC 8292). It is built with `node:crypto` and sent with Node's `fetch`. **No new dependency.**
- A backup of the database holds the key pair and the endpoints. Whoever has both can send any text to the subscribed devices until `admin reset-push` is run.
- **This is the first time the Ozeno server calls another server.** So:
  - The endpoint is parsed as a URL. It must be `https`, have no user name, password or port, and its host name must equal a listed name or end with a dot and a listed name: `fcm.googleapis.com`, `push.apple.com`, `updates.push.services.mozilla.com`, `notify.windows.com`. So `x.push.apple.com.evil.example` and `evilnotify.windows.com` are refused. Before PR B is presented, the list is checked against the endpoints that current Chrome, Safari, Firefox and Edge give on a real device, and what was found is reported.
  - The check runs when a device is added and again before every send.
  - It follows no redirect, waits at most 10 seconds and reads at most 1 kB of the answer.
- **Notifications are on only when the install has a contact to give the push services.** VAPID's contact is optional in the standard, but Apple's service is reported to refuse a token without one (to be confirmed on a device in PR B). The contact is `OZENO_PUSH_CONTACT` (a `mailto:` address) if set, else `OZENO_PUBLIC_ORIGIN` when it is an `https` address. With neither, or with `OZENO_PUSH=off`, the switch does not appear and no key is created. An install on an internal host name can set the `mailto:` so that the name does not go to the push services.
- What the push service learns: the server's network address, the contact, the time and the size. It cannot read the message.
- A message may wait at the push service for a day. Ozeno sends once and does not try again.
- The sender lives in the server process and keeps nothing in the database. If the server restarts, notifications it had not sent are lost (rule 1).
- **No failure in the sender stops the server or reaches the agent:** a bad stored key, a refused address, a timeout and an answer nobody expected are each caught, logged and counted by `push_result`.

### The service worker

- It handles two events: a push arrives (show it) and a notification is tapped (open the address).
- It does not answer page requests and uses no cache. Ozeno does not work offline after this slice any more than before.

## 7. Routes

| Route | For | Does |
|---|---|---|
| `POST /api/v1/push/status` | person | takes this browser's endpoint, if it has one. Confirms it, and answers whether notifications are on for this install, the public key, whether this device is on for the company, and the caller's other devices for it |
| `POST /api/v1/push/devices` | person | turn this device on for the company |
| `POST /api/v1/push/devices/:id/remove` | person | remove one of the caller's own |
| `POST /api/v1/push/sign-out` | person | remove every row of this browser's endpoint |

- The endpoint always travels in a request body, never in a path or query string.
- An agent token gets `403` on all four. No MCP tool is added or changed.
- They follow the existing rules for state-changing requests: JSON and a matching `Origin`.
- A bad endpoint, a host that is not on the list or a wrong key length answers `400` and names the field.
- `POST /api/v1/auth/password` takes this browser's endpoint as an optional field, so that the device the password was changed on keeps its notifications.

## 8. Signing in on a phone

A session ends after 12 hours without use and after 7 days at most. **So a person who taps a notification at eight in the morning meets the password screen first.** This is the weakest point of the slice on a phone.

- This slice does not change sessions.
- The sign-in form already tells password managers what its fields are, so a phone can fill it with a fingerprint or face. With a password manager the tap costs one fingerprint. Without one it costs typing 12 characters or more.
- Signing in with a passkey is the right answer and is a slice of its own (section 12).
- An installed app on an iPhone has its own sign-in, apart from Safari.
- The assurance spec plans a limit on failed sign-ins per network address. Phones on one mobile carrier can share an address, so that limit can stop a phone's sign-in for a while. It is that spec's known limit and its decision, not changed here.

## 9. What changes in frozen specs

1. **zenui-v2-1, small screens** (which replaced the line in zenui-v2): tables still scroll inside their own frame, except on a proposal, where changes and new lines become blocks. Controls are at least 44px high below 900px.
2. **proposals, web:** below 900px the list and the proposal are two steps, and Approve and Reject come after the changes and do not stay in view. "Notifications" leaves its out-of-scope list for this one case.
3. **identity:** `ozeno_auth` gets the table and the functions of section 6. Three existing parts change, each only to remove subscriptions: `change_password` (which also takes an endpoint to keep), `redeem_password_reset`, and a new trigger on `memberships`. The command-line reset in `admin.ts` removes them too. No role or permission changes. `push_targets` gives the app a way to reach the devices of members with a role, in the company of a live agent token, without learning who they are.
4. **self-hosting guide:** a section on notifications: HTTPS or a contact is needed, what leaves the server, how to switch it off, and `admin reset-push`.

## 10. Invariants (real PostgreSQL, unless marked)

- `I-PHONE-01` A notification's text and data, before encryption, hold nothing but the company name, the agent's name, the action title and the three ids. Checked with random subjects, reasons, contact names and amounts.
- `I-PHONE-02` Only current members whose role holds every permission of the action are sent to. A removed member, a member whose role changed, a member of another company and an agent get nothing. Checked for every role and action, and for both places that submit.
- `I-PHONE-03` `ozeno_app` cannot select a subscription or the key directly. No function returns a user id or an email, and `push_devices` returns no endpoint. `push_targets` gives nothing for an unknown, revoked or expired agent token, and never a row of another company.
- `I-PHONE-04` Nobody lists, confirms or removes another person's device, except that confirming an endpoint removes another user's rows of that same endpoint.
- `I-PHONE-05` (unit and PostgreSQL) An endpoint is refused when added, and never called when already stored, if it is not `https`, has a user name, password or port, or its parsed host name is neither a listed name nor a sub-domain of one. No redirect is followed.
- `I-PHONE-06` (unit) The encrypted message equals the worked example of RFC 8291 for the same inputs. The VAPID token verifies with the public key, names the endpoint's origin and ends within 24 hours.
- `I-PHONE-07` Submitting a proposal commits and gives the same answer when sending fails, hangs, throws or is off, and the server process stays up. A failed send changes no row except the subscription's own.
- `I-PHONE-08` No push route and no notification changes a proposal. Approving still needs a person's session and the preview version (`I-PROP-02` to `04` stay).
- `I-PHONE-09` Each row of the table "Every way a subscription ends" removes exactly the rows it names, and no others.
- `I-PHONE-10` (with a clock the test sets) A repeated submit sends nothing. One device gets at most one notification a minute for a company. A row not confirmed for 30 days is not sent to.
- `I-PHONE-11` (web, on the built files) The service worker has no `fetch` handler and uses no cache.
- `I-PHONE-12` (web, on the address module) Every tenant, company and proposal id the server accepts survives being written to an address and read back. A broken address, an unknown proposal, one the person may not read and another company all lead to the same page.
- `I-PHONE-13` (web) The manifest colours and `theme-color` are not Jade or Indigo.

**Checked by hand, with screenshots in the pull request,** because the web tests have no browser: at 360px and 430px wide, in light and dark, in each row height, Approvals, a proposal with 20 changes and 5 new lines, Today and a record page do not scroll sideways, every control is 44px high, and nothing is under the home bar. On a real iPhone and a real Android phone: install, turn on, receive, tap with Ozeno closed and with it open, sign in, Back, approve, sign out.

## 11. Delivery (each PR keeps CI green)

| PR | Content | Risky |
|---|---|---|
| A | Section 3 to 5: the three screens, the proposal address, Back, manifest and icons. `apps/web` and the static file server. | no |
| B | Section 6 and 7: the migration, the functions, encryption and sender, routes, service worker, the account panel, the self-hosting guide. | yes: identity, a migration, and the first outgoing call |

- PR A changes `Approvals.tsx`, `App.tsx` and `styles.css`, which page-loading PR E also changes. PR A starts after PR E is merged.
- PR B comes after PR A: a tap needs the address, and the line on Approvals and the account panel are in the files PR A changes.
- PR B takes the next free migration number when it is built. `0017` is the last on `main` now, and the assurance PRs that are built first take theirs before it.

**Beside other slices.** No two of these are built at the same time, because they change the same files:

| This PR | Waits for, or is never built beside | Shared |
|---|---|---|
| A | after page-loading PR E | `Approvals.tsx`, `App.tsx`, `styles.css`, and how proposals load |
| A | never beside assurance PR B | `apps/server/src/static.ts` and the headers of static files |
| A | before or after assurance PR D, never beside it | the Approvals list, where PR D adds what is at stake. Whichever comes second makes that line fit at 360px |
| B | after assurance PR C | `change_password`, `auth_events`, the identity spec. PR B builds on the functions as PR C leaves them, and keeps its count of wrong current passwords |
| B | never beside assurance PR B or PR D | `admin.ts`, `app.ts`, `docs/self-hosting.md`, the Compose file, the submit path of proposals |

- If assurance PR C is not frozen or not built when PR B is ready, the founder decides which goes first, and the second takes in the other's changes to `change_password`.
- A paused or revoked agent (assurance, section 10) cannot submit, so it tells nobody. Nothing here depends on that spec for it.
- The draft of the assurance spec is not changed by this one.
- PR A begins by looking at the three screens at 360px in a running instance. What it finds beyond section 3 is reported before it is fixed.

**Delivery notes for PR A, approved by the founder (2027-01-02).** They come from the look at 360px and say how section 3 was built where its words did not settle it:

1. **A table row that holds a link or a control grows to 44px** below 900px. Rows without one keep the chosen height.
2. **Today's figures with two numbers stack as blocks,** like the changes of a proposal: the name, then each number with its heading. A figure with one number stays on one line with its name.
3. **The notice about waiting proposals has an "Open Approvals" button at every width,** not only on a phone.

**Delivery notes for PR B, approved by the founder (2027-01-02).** They say where the build differs from sections 6, 9 and 13, and the sign-off for `ozeno_auth` covers them:

1. **`push_key(public, private)` is offered a key pair** and keeps the first one it gets, because PostgreSQL cannot make a P-256 key. Without a pair it only reads.
2. **`push_result(id, outcome)` takes `sent`, `failed` or `gone`,** not yes or no: a device that is gone is removed at once.
3. **A foreign key to `memberships` with `ON DELETE CASCADE`** takes the place of the trigger. The key pair has its own table, `push_keys`.
4. **An event about a person's device holds nothing of somebody outside that company:** no name, session, address or browser.
5. **`admin reset-push` does not reach the push services.** They take messages signed with the old key until the person next opens Ozeno on the device while signed in, when the app ends the subscription. The guide says so.
6. **Where the install has switched notifications off, the app also ends the browser's subscription** the next time it opens. People turn notifications on again if they come back.

Checked with a real push service in Chrome on a Mac only (`fcm.googleapis.com`). Safari, Firefox, Edge, a phone, and whether Apple needs the contact are not yet checked.

## 12. Out of scope

- A native app, and anything in the app stores.
- Working offline, and keeping any answer on the device.
- Passkeys, longer sessions and fingerprint approval.
- Notifications for the daily brief, for a finding, for a decision, or for a proposal about to expire.
- Email and WhatsApp as a second way to be told.
- Photographing a bill or a receipt, and scanning barcodes.
- Buttons on a notification, and a count on the app's icon.
- Addresses for records other than a proposal, and a "Copy link" button.
- A job runner, and trying a failed send again. The brief by notification or email will need a job runner, and the sender moves to it then.
- A browser test tool in CI.
- Other languages.

## 13. Decided by the founder (2027-01-02)

All eight were decided as recommended, and the spec was frozen the same day.

1. **Sessions stay as they are** (section 8), and passkeys become the next slice after this one. A longer session on installed apps was turned down: it weakens a frozen rule for the device most likely to be lost. Until passkeys, the first tap of the day ends at the password screen.
2. **The changes to `ozeno_auth` are signed off:** the table, the functions of section 6 (`push_targets` among them), the changes to `change_password` and `redeem_password_reset`, and the trigger on `memberships`. The sign-off covers exactly these.
3. **Approve and Reject come at the end of the changes on a phone,** not kept in view. Keeping them in view, as on the desk, was turned down: it is faster, but lets a thumb approve what was not read.
4. **The notification names the agent and the action, and nothing more.** Adding the subject was turned down (a contact's name on a lock screen), and so was saying only "A proposal is waiting".
5. **Sending is best effort, inside the server process, once.** A table of messages to send and a job runner were turned down for now: more work, and a reader that crosses companies.
6. **The key is created by the server and kept in the database.** A line in `.env` that the person installing must create was turned down.
7. **Encryption is written here with `node:crypto`**, about 200 lines checked against the RFC's example. The `web-push` package and what it brings in were turned down.
8. **A subscription lasts 30 days after the person last opened Ozeno on that device.**

## 14. Threats and controls

| What this slice adds | Who could abuse it | Control | Proved by |
|---|---|---|---|
| The server calls an address a client gave it | a member who adds a device with an address inside the operator's network | `https` only, listed hosts by parsed host name, no port, no redirect, checked when added and before every send | `I-PHONE-05` |
| Text on a lock screen | an agent, or text planted in a record, that wants its words shown to a person | only the company name, the agent's name an owner wrote, and a fixed action title | `I-PHONE-01` |
| A way for the app login to reach members' devices | code running as `ozeno_app` after a flaw elsewhere | `push_targets` needs a live agent token and returns only that company, with no user id or email | `I-PHONE-03` |
| A device that keeps listening | a person removed from the company, a stolen session, a shared tablet | the table "Every way a subscription ends", and the 30 days | `I-PHONE-04`, `I-PHONE-09`, `I-PHONE-10` |
| Many notifications | an agent that submits in a loop | one a minute for a device and company, and the existing limit of 50 pending | `I-PHONE-10` |
| An address that opens a proposal | an outsider who guesses ids or sends a link | the same page for every failure, the ids in the fragment, and the session still decides what is read | `I-PHONE-12` |
| A key pair and endpoints in the database | whoever holds a backup | they cannot read messages or the books with it, but can send text to devices until `admin reset-push`. A stated limit | section 6 |
| A sender inside the server | a push service that hangs or answers badly | 10 seconds, 1 kB, every failure caught | `I-PHONE-07` |

- **Logged:** the `auth_events` rows of section 6, and one log line for each send with the company and the outcome.
- **Personal data stored:** for each device, its push address and keys, a short name such as "iPhone, Safari", and two dates. It is removed as the table in section 6 says, and is not in the audit log.
- **What leaves the server:** section 6, "Sending".
- **Register:** if the control register of the assurance spec exists when PR B is built, these rows go into it, with "no retry, no job runner" and "the key is in the database" as stated limits.
