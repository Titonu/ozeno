# Threat model

What Ozeno protects, who may attack it, and which controls answer. The ids lead to the [control register](assurance.md), which also says what is still a gap. The spec that changes a threat updates this page.

## What is protected

1. **The ledger:** posted entries are complete, balanced and unchanged.
2. **Tenant separation:** one company never sees or changes another's records.
3. **Credentials:** passwords, sessions, agent tokens, and invite and reset links.
4. **The audit log:** who did what, and through which agent.

## Where trust changes

- **Browser or agent to server.** Nothing a caller sends is trusted: role, company and permissions are looked up for every request.
- **Server to database.** The server uses a login that row-level security binds. If the server's code forgets a filter, the database still applies it.
- **Agent to ledger.** An agent's work runs, is recorded and is undone. Only a person's approval commits it.
- **Server to push service.** A notification leaves for the service of the person's browser. Its address came from a member's browser, and its answer is not trusted.
- **Record to agent.** A contact name or memo may have been written by an outsider. An agent reads it as text, and a model may take it for an instruction.

## Who may attack

### An outsider without an account

- Guesses passwords, keeps a person out, or floods sign-in or the security log: IDN-05 to IDN-08, IDN-15 to IDN-18, LOG-04.
- Tricks a signed-in person's browser into a request: IDN-03, IDN-04, ACC-03, WEB-01, WEB-03, WEB-04.
- Uses a stolen or guessed link: IDN-10 to IDN-12, IDN-19.
- Uses a stolen session to guess the password behind it: IDN-14.

### A member of another tenant

- Changes a header, an id or a page cursor to reach another company: TEN-01, TEN-02, AGT-04.
- Uses up the server so that others wait: OPS-01.
- Takes over a shared phone or tablet on which somebody else was told about proposals: IDN-20.

### A member who goes beyond their role

- Calls a route the screen hides, or reads a cost: ACC-01, ACC-02.
- Posts an entry that does not balance, changes a posted one, or pays twice: LED-01, LED-02.
- An owner takes over a member's account with a reset link: IDN-11 shows it to the member afterwards. Nothing prevents it yet: IDN-19.
- Approves the work of an agent they created themselves: ACC-04, ACC-05.
- Adds a device with an address inside the operator's network, so that the server calls it: WEB-05.
- Keeps being told after leaving the company, or through a stolen session: IDN-20.

### An agent, or whoever holds its token

- Posts without approval, or changes what was approved: AGT-01, AGT-02.
- Goes beyond its creator, or works on after it should have stopped: AGT-03, AGT-07.
- Reads far more than its task needs: AGT-04, AGT-06, AGT-08.
- Hides a large amount behind a harmless reason: AGT-09.
- Puts words of its own on a person's lock screen, or sends many notifications: WEB-06, IDN-20.

### Text planted in a record

- A supplier's name or a memo tells the agent to propose a payment or to pass data on: AGT-05. Approval by a person (AGT-01) limits the first. Nothing in Ozeno prevents the second when the agent holds other tools (AGT-12), so the record of its calls (AGT-06) matters.

### The operator of the database

- Rewrites the ledger or the log with the owner login, which can switch off the triggers behind LED-01: LOG-02 makes it visible only against a copy kept elsewhere, LOG-03.
- Reads everything. Ozeno does not protect a company from the person who runs its server: TEN-04, LOG-05, OPS-02.
- Sends false notifications with the key from a backup: IDN-22.

### A push service

- Reads or changes a notification, answers badly, or never answers: WEB-06, OPS-05. It always learns the server's address, the contact, the time and the size.

### Whoever supplies code

- A harmful or outdated package, action or image: PIP-02 to PIP-04, PIP-07.
- A secret or an unreviewed change in the repository: PIP-05, PIP-06, PIP-08.

## Not covered

Attacks on the operating system, Docker or PostgreSQL itself, physical access, and the AI service an agent runs on.
