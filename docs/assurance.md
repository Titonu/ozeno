# Control register

What Ozeno does to protect a company's books, where each control is enforced, which test proves it, and what is still missing.

- **Baseline:** [OWASP ASVS 5.0](https://github.com/OWASP/ASVS) level 2 for the application (`V` numbers) and the [OWASP Top 10 for LLM Applications 2025](https://genai.owasp.org/llm-top-10/) for agents (`LLM` numbers). The way of working follows NIST SSDF, SP 800-218 (`PO`, `PS`, `PW` and `RV` numbers).
- **This is not a certificate, and not a full ASVS assessment.** It lists the controls Ozeno has built and the gaps it knows of. An ASVS item that is not here has not been assessed.
- **`met`** means a test fails when the rule is broken. **`partly`** means some of the rule is missing, or no invariant covers it. **`gap`** means it is not there.
- The ids under "Proven by" are invariants from [the specs](https://github.com/Titonu/ozeno/tree/main/specs). `scripts/check-assurance.mjs` checks this table in CI.
- Rows that begin "After" are limits that stay once that part of the [assurance spec](https://github.com/Titonu/ozeno/blob/main/specs/assurance.spec.md) is built.
- Who might attack what is in the [threat model](threat-model.md). To report a weakness, see [SECURITY.md](https://github.com/Titonu/ozeno/blob/main/SECURITY.md).

| Control | Rule | Answers | Enforced in | Proven by | Status | Owner |
|---|---|---|---|---|---|---|
| TEN-01 | A query reaches only the records of the tenant and company it runs for. | V8.4.1 | `packages/kernel/migrations/0001_foundation.sql`, `packages/kernel/src/db/tx.ts` | I-FND-02, I-AUTH-03 | met | - |
| TEN-02 | Every business table has forced row-level security, and the application login reaches no identity table directly. | V8.4.1, V13.2.2 | `packages/kernel/migrations/0001_foundation.sql`, `packages/kernel/migrations/0005_identity.sql` | I-ASR-02, I-AUTH-04 | met | - |
| TEN-03 | The application login is no superuser and cannot bypass or switch off row-level security. | V13.2.2 | `packages/kernel/migrations/0001_foundation.sql`, `apps/server/src/pool.ts` | I-FND-02 | met | - |
| TEN-04 | The login that owns the tables has only the rights that migrations need. | V13.2.2 | `docker-compose.yml` | - | gap | owner-login spec, before the first public release |
| IDN-01 | Without a valid session, every route is refused except health, sign-in, and opening an invite or reset link, which needs its one-time token. | V7.2.1, V8.3.1 | `apps/server/src/app.ts` | I-AUTH-01, I-AUTH-07 | met | - |
| IDN-02 | Sessions end after 12 hours idle, 7 days in all, on sign-out, and for other devices on a password change. | V7.3.2, V7.4.1, V7.4.3 | `packages/kernel/migrations/0005_identity.sql` | I-AUTH-05 | met | - |
| IDN-03 | The session cookie is `HttpOnly`, `SameSite=Strict` and `Secure`. | V3.3.2, V3.3.4 | `apps/server/src/app.ts` | I-AUTH-06 | met | - |
| IDN-04 | The session cookie's name starts with `__Host-` or `__Secure-`. | V3.3.1 | - | - | gap | not planned |
| IDN-05 | Passwords are hashed with scrypt and a salt per user. The cost is below the one ASVS lists for scrypt, and no invariant covers it. | V11.4.2 | `apps/server/src/password.ts` | - | partly | passkeys slice |
| IDN-06 | New passwords are checked against lists of common and leaked ones. Today only a minimum of 12 characters applies. | V6.2.4, V6.2.12 | - | - | gap | passkeys slice |
| IDN-07 | Guessing a password is slowed: a wait after each failure, per email and address, and at most 50 failures per address in 15 minutes. | V6.3.1, V2.4.1 | `packages/kernel/migrations/0019_sign_in_limits.sql`, `packages/kernel/migrations/0022_sign_in_cleanup.sql` | I-ASR-05, I-ASR-06, I-ASR-21 | met | - |
| IDN-08 | Sign-in needs a second factor or a passkey. | V6.3.3 | - | - | gap | passkeys slice |
| IDN-09 | A person can see and end their sessions, and an owner those of a member. | V7.4.5, V7.5.2 | - | - | gap | passkeys slice |
| IDN-10 | Invite and reset links are random, stored as hashes, work once and expire. | V6.4.1, V11.5.1 | `packages/kernel/migrations/0005_identity.sql` | I-AUTH-07 | met | - |
| IDN-11 | A member sees every reset of their password that somebody else made: a notice until they confirm it, and a list that keeps it. | V6.4.3 | `packages/kernel/migrations/0019_sign_in_limits.sql`, `apps/server/src/security-events.ts` | I-ASR-22 | met | - |
| IDN-12 | An invited person proves that the email address is theirs. | V6.4.3 | - | - | gap | not planned |
| IDN-13 | Single sign-on and automatic removal of people who leave. | V7.4.2 | - | - | gap | not planned |
| IDN-14 | Five wrong current passwords in a row end the session, so a stolen session cannot guess the password without end. | V6.3.1 | `packages/kernel/migrations/0021_push_subscriptions.sql` | I-ASR-08 | met | - |
| IDN-15 | At most 4 password hashes run at once in one server, and one per address where addresses are limited. Attempts that are waiting or limited cost none. | V2.4.1, V15.2.2 | `apps/server/src/hash-gate.ts` | I-ASR-07 | met | - |
| IDN-16 | One person's failures never affect another. People behind one office or mobile address still share its limit. | V6.3.1 | - | - | gap | not planned |
| IDN-17 | Every install has a limit per address. Behind Docker without a trusted proxy there is none, one wrong attempt every 15 minutes keeps a person out, and each unknown email typed adds a small row for a day, as fast as 4 hashes at once allow. | V6.3.1 | - | - | gap | the operator, by setting the trusted proxy |
| IDN-18 | Guessing one person's password from many addresses is stopped. It is only slowed per address. | V6.3.1 | - | - | gap | passkeys slice |
| IDN-19 | A takeover by reset link is prevented. Whoever uses the link sees its notice first, and the list on the account page only shows it later. | V6.4.3 | - | - | gap | not planned: needs email delivery |
| IDN-20 | A device is told about proposals only while its person is a member whose role may approve. It ends on sign-out, a password change or reset, leaving the company, somebody else signing in there, and after 30 days without opening Ozeno. | V7.4.2, V8.2.1 | `packages/kernel/migrations/0021_push_subscriptions.sql`, `apps/server/src/push/notifier.ts` | I-PHONE-02, I-PHONE-04, I-PHONE-09, I-PHONE-10 | met | - |
| IDN-21 | The application login learns where to send only for the company of a live agent token, without a user id or an email. | V13.2.2, V15.3.1 | `packages/kernel/migrations/0021_push_subscriptions.sql` | I-PHONE-03 | met | - |
| IDN-22 | The key that signs notifications is kept apart from the database. It is in the database and its backups, and whoever has both can send text to a device until `admin reset-push` has run and the person has then opened Ozeno on it. | V13.3.1 | - | - | gap | not planned |
| ACC-01 | Every command and read checks the role's permission on the server and is refused by default. | V8.2.1, V8.3.1 | `packages/kernel/src/db/permissions.ts`, `packages/kernel/src/db/command.ts` | I-AUTH-02, I-SET-04 | met | - |
| ACC-02 | Costs are left out of every answer to a role that may not see them. | V8.2.3, V15.3.1 | `apps/server/src/costs.ts` | I-AUTH-08, I-SET-10 | met | - |
| ACC-03 | A change is accepted only as JSON and only from Ozeno's own origin. | V3.5.1, V3.5.2 | `apps/server/src/app.ts` | I-AUTH-06 | met | - |
| ACC-04 | A company can forbid the person who created an agent to approve its proposals. | LLM06 | - | - | gap | assurance PR D |
| ACC-05 | After PR D: an owner cannot get around "the creator does not approve". They can switch it off, or approve from a second account; the audit events show it. | LLM06 | - | - | gap | not planned in the open core |
| LED-01 | An entry that does not balance, or that changes a posted one, is refused by the database. | V2.3.3 | `packages/kernel/migrations/0001_foundation.sql` | I-FND-01, I-FND-03 | met | - |
| LED-02 | A failed command leaves nothing behind, and two at once cannot pay or ship the same thing twice. | V2.3.3, V2.3.4 | `packages/kernel/src/db/tx.ts`, `packages/kernel/src/db/command.ts` | I-FND-05, I-SET-08 | met | - |
| AGT-01 | An agent commits nothing. It submits a proposal, which a person approves. | LLM06 | `packages/kernel/src/db/proposals.ts` | I-PROP-01, I-PROP-05, I-MCPS-02 | met | - |
| AGT-02 | What is committed equals what the person approved. | LLM06 | `packages/kernel/src/db/proposals.ts` | I-PROP-02, I-PROP-04 | met | - |
| AGT-03 | An agent never has a permission that its creator lacks, and a revoked or expired one is refused. | LLM06 | `packages/kernel/migrations/0007_proposals.sql`, `apps/server/src/agents.ts` | I-PROP-06, I-PROP-09, I-MCPS-08 | met | - |
| AGT-04 | No tool answer holds a contact's email or phone field, a cost the agent may not see, or another company's record. | LLM02, V8.2.3 | `apps/server/src/mcp.ts`, `apps/server/src/reads.ts` | I-MCPS-04, I-MCPS-05, I-PROP-07 | met | - |
| AGT-05 | Text typed by a person is cleaned and marked as data before an agent reads it. Today only the server's instructions warn the agent. | LLM01, LLM05 | `apps/server/src/mcp.ts` | - | partly | assurance PR D |
| AGT-06 | Every request by an agent is recorded, reads and refusals included. Today only submissions leave a record. | LLM06, V16.3.3 | - | - | gap | assurance PR D |
| AGT-07 | One agent, or all agents of a company, can be paused. An agent ends with its creator's membership. | LLM06 | - | - | gap | assurance PR D |
| AGT-08 | An agent's calls and submissions are limited over time. Today four calls at once and 50 pending proposals are the limits, and withdrawn proposals are kept for ever. | LLM10, V2.4.1 | `apps/server/src/mcp.ts` | - | partly | assurance PR D |
| AGT-09 | The Approvals list shows what is at stake, taken from the recorded changes. | LLM09 | - | - | gap | assurance PR D |
| AGT-10 | Agents sign in with OAuth in place of a token that lives up to 90 days. | V7.2.2 | - | - | gap | not planned |
| AGT-11 | After PR D: the record of a read says which fields the agent was sent. It says only which record. | V16.3.3 | - | - | gap | not planned |
| AGT-12 | After PR D: instructions planted in a record cannot steer an agent. No wording stops a model from following them, so an agent that also holds other tools is not made safe. | LLM01 | - | - | gap | not planned |
| LOG-01 | Each command that commits adds an event with who ran it, its name and its input. | V16.2.1 | `packages/kernel/src/db/command.ts` | I-HRD-02 | met | - |
| LOG-02 | The application login cannot change an audit event, and changing one any other way breaks the chain. | V16.4.2 | `packages/kernel/src/db/audit.ts`, `packages/kernel/migrations/0001_foundation.sql` | I-FND-01, I-HRD-03 | met | - |
| LOG-03 | An operator can check every company's chain from the command line, and compare it with a copy kept elsewhere. That finds a log rewritten whole or cut short, back to when the copy was made. | V16.4.2 | `packages/kernel/src/db/audit-heads.ts`, `packages/kernel/migrations/0020_company_list.sql`, `apps/server/src/audit-file.ts` | I-ASR-12 | met | - |
| LOG-04 | Sign-ins, refused sign-ins and refused permissions are recorded with address and device, and cannot be changed. Callers nobody knows are counted, so a flood cannot fill the table. | V16.3.1, V16.3.2, V16.4.2 | `packages/kernel/migrations/0019_sign_in_limits.sql`, `packages/kernel/migrations/0022_sign_in_cleanup.sql`, `apps/server/src/security-events.ts` | I-ASR-09, I-ASR-10, I-ASR-11 | met | - |
| LOG-05 | The login that owns the tables cannot change the security events. | V16.4.2 | - | - | gap | owner-login spec, before the first public release |
| LOG-06 | No log line holds a password, token, cookie or request body, and the caller sees only a request id. | V16.2.5, V16.5.1 | `apps/server/src/log.ts`, `apps/server/src/errors.ts` | I-HRD-08 | met | - |
| LOG-07 | Logs are sent to a separate system. | V16.4.3 | - | - | gap | not planned |
| LOG-08 | An owner sees the sign-ins and password events of every member. Those of a person whose companies are in more than one tenant carry neither, so that no owner learns what they do elsewhere, and only the command line shows them. | V16.3.1 | - | - | gap | not planned |
| WEB-01 | Every answer forbids framing, content sniffing, inline scripts and styles, and anything from another origin. With an `https` public address, browsers are told to use only `https` for a year. Bytes that are no HTTP request get an empty refusal from Node without headers. | V3.4.1, V3.4.3, V3.4.4, V3.4.5, V3.4.6 | `apps/server/src/headers.ts`, `apps/server/src/listen.ts` | I-ASR-03 | met | - |
| WEB-02 | No answer of the API or of `/mcp` is kept by a browser or a proxy. | V14.3.2 | `apps/server/src/headers.ts` | I-ASR-03 | met | - |
| WEB-03 | With a public address set, a request for a host name that is not Ozeno's is refused, and a change is accepted only from that address. | V3.5.1 | `apps/server/src/hosts.ts` | I-ASR-04 | met | - |
| WEB-04 | Every install refuses other host names. Without `OZENO_PUBLIC_ORIGIN` Ozeno answers under any name and only warns when it starts. | V3.5.1 | - | - | gap | the operator, by setting the public address |
| WEB-05 | The server calls no address except those of four push services, over `https`, without following a redirect. It is checked when a device is added and before each send. | V1.3.6, V13.2.4 | `apps/server/src/push/endpoint.ts`, `apps/server/src/push/notifier.ts` | I-PHONE-05 | met | - |
| WEB-06 | A notification holds only the company's name, the agent's name, the kind of change and three ids, and is encrypted for the device. | V14.2.3, LLM02 | `apps/server/src/push/notifier.ts`, `apps/server/src/push/message.ts` | I-PHONE-01, I-PHONE-06 | met | - |
| WEB-07 | The service worker answers no page request and keeps no answer. | V14.3.2 | `apps/web/public/sw.js` | I-PHONE-11 | met | - |
| OPS-01 | One company's backlog cannot stop another, and a refused write has changed nothing. | V15.2.2, V16.5.3 | `packages/kernel/src/db/queue.ts` | I-HRD-05, I-HRD-06, I-HRD-07 | met | - |
| OPS-05 | A push service that fails or hangs cannot delay or change a proposal, or stop the server. | V16.5.2, V16.5.3 | `apps/server/src/push/notifier.ts` | I-PHONE-07 | met | - |
| OPS-06 | Every notification arrives. It is sent once from the server's memory, with no retry and no job runner, so a restart or a failure loses it. Approvals shows every proposal all the same. | V16.5.2 | - | - | gap | not planned: needs a job runner |
| OPS-02 | Backups and sensitive fields are encrypted, and a company can go back to any moment. | V14.2.4 | - | - | gap | not planned: needs a reliability spec |
| OPS-03 | Personal data can be removed on request from records that cannot be edited. | V14.2.4 | - | - | gap | not planned: needs a privacy spec |
| OPS-04 | The web address uses TLS. The operator sets it up, as the self-hosting guide describes. | V12.2.1 | `docs/self-hosting.md` | - | partly | the operator |
| PIP-01 | This register names a test for every control it calls met, and every new spec states its threats and controls. | PO.1, PW.1 | `scripts/check-assurance.mjs`, `scripts/check-specs.mjs` | I-ASR-01 | met | - |
| PIP-02 | A dependency or image with a known serious vulnerability that has a fix fails the build. Runs in CI, without an invariant. | V15.2.1, RV.1, LLM03 | `.github/workflows/ci.yml`, `scripts/check-vulnerabilities.mjs` | - | partly | not planned |
| PIP-03 | Each build keeps a list of its Node packages in CycloneDX format. The system packages of the image are not in it. | V15.1.2, PS.3 | `.github/workflows/ci.yml` | - | partly | not planned |
| PIP-04 | Actions are pinned to a commit and images to a digest. The database image that CI tests against stays a tag, because Dependabot cannot update it there. The runtime image also takes Alpine's own fixes on the day it is built, so two builds of one commit can differ. | PW.4, LLM03 | `.github/workflows/ci.yml`, `Dockerfile`, `docker-compose.yml` | - | partly | not planned |
| PIP-05 | No secret is in the repository or its history. Scanned in CI, without an invariant. | V13.3.1, PS.1 | `.github/workflows/ci.yml`, `.agents/hooks/block-secrets.sh` | - | partly | not planned |
| PIP-09 | A weakness can be reported in private, and gets an answer within five working days. | RV.1 | `SECURITY.md` | - | partly | not planned |
| PIP-06 | A second person reviews changes to the kernel, identity, agents and the pipeline. With one maintainer, `CODEOWNERS` only asks and enforces nothing. | PW.7 | `.github/CODEOWNERS` | - | gap | a second maintainer |
| PIP-07 | Released images are signed, with proof of how they were built. | PS.2, PS.3 | - | - | gap | first published release |
| PIP-08 | Every CI job must pass before a change reaches `main`. Today one of three is required. | PO.4 | - | - | gap | the founder, in GitHub settings |
