# Self-Hosting Guide — Technical Specification

> **Status:** Frozen (Human Gate #1 — 2027-01-02) • **Files:** `docs/self-hosting.md`, `README.md`, `.github/workflows/ci.yml`, one smoke-test script
> **Depends On:** [foundation](./foundation.spec.md), [identity](./identity.spec.md), [setup](./setup.spec.md)
>
> **Amended by [demo-company](./demo-company.spec.md)** (2027-01-02): "Try it with demo data" uses `admin create-demo`, which replaces the `seed` command.
> **Amended by [assurance](./assurance.spec.md) section 6** (2027-01-02): `OZENO_TRUSTED_PROXIES`, set to `1` beside the Caddy example.
> **Amended by [phone](./phone.spec.md) sections 6 and 9** (2027-01-02): the section "Notifications", with `admin reset-push`, which the smoke test runs.

## 1. Problem

The only install instructions are a dense block in the `README`, written for someone who already knows the project. It does not say what to do after the first sign-in, how to put the app behind HTTPS, how to update it, or how to back it up. Nothing checks that its commands still work.

After this slice, `docs/self-hosting.md` takes a person who has Docker and a terminal from nothing to a signed-in owner with a set-up company, and tells them how to keep that install alive. CI runs the guide's main path on every pull request, so the guide cannot drift from the code unseen.

The website at `ozeno.id` publishes the `docs/` folder, and its main button leads to this page.

## 2. Scope

In this slice:

- One page, `docs/self-hosting.md`, in English.
- A smoke test that follows the guide's Docker path, run in CI.
- The `README`'s "Run it" section shortened to the quick start, with a link to the guide for the rest.

Not in this slice:

- Any change to the app, the image, `docker-compose.yml` or the `admin` tool. The guide describes what exists. If writing it shows that a step is broken or missing, that is reported to the founder, not patched here.
- A published container image. The guide builds from source.
- A bundled reverse proxy, TLS certificates, or a one-command installer.
- Kubernetes, managed databases, or any host other than one machine with Docker.
- An Indonesian version. It is a later slice, at `docs/id/self-hosting.md`, once the English page is proven.
- The from-source development setup. That stays in the `README`, since it is for contributors.

## 3. The reader

Someone who can use a terminal and has run a container before. They may never have used PostgreSQL. They want to try Ozeno on their own laptop or a small server.

The guide is not for running a real company's books. It says so at the top (section 5).

## 4. Writing rules

- **Truth rule:** every command in the guide has been run, as written, against the commit that adds it. Every statement about what the app does is true of `main` on that day.
- One path. Where there is a choice, the guide picks one and puts the other in a short note. It does not offer tabs of alternatives.
- Each step says what the reader should see when it worked.
- Commands are copyable as they stand. Values the reader must change are named in the sentence before the command, not hidden in it.
- **Passwords never appear in a command.** The guide uses the prompt. It never shows a password as an argument or in shell history.
- The file starts with one `#` heading, then one plain paragraph of 50 to 160 characters that says what the page does. The website uses that paragraph as the page's description.
- Relative links point only to other files in `docs/`. Anything else in the repository is linked by its full GitHub URL, so links work on the website too.
- Plain words. "Planned" for anything not built. No "simply", "just" or "easy".

## 5. Content

The page has these sections, in this order.

| Section | What it must cover |
|---|---|
| Before you start | Ozeno is pre-alpha and not for real books. What is missing for public exposure: two-factor sign-in, SSO, email password reset, and sign-in limits that stop guessing and do not only slow it. |
| What you need | Docker with Compose v2, `git`, and a free port `4000`. The two containers that will run: `ozeno` and `postgres`. The memory and disk both use on an empty install, as measured in this slice and labelled as such. It is a floor, not a sizing for real use. |
| Install | Clone the repository. Copy `.env.example` to `.env`. Replace both passwords, using letters and digits only, and why (they are placed inside URLs). Start with `docker compose up -d --build`. What the one-shot `migrate` service does. How to see that the API is healthy. |
| Create your company | The `admin create-company` command, with each flag explained: tenant, company, name, currency, scale, owner email. The password prompt. What a tenant is, in one sentence. |
| Sign in and set up | Open the app, sign in, and complete company setup: first month of the fiscal year, and the warehouse. What setup creates. |
| Try it with demo data | The optional `admin create-demo` command, which creates the demo company beside the reader's own, in rupiah, with one account for each role. Its records cannot be deleted afterwards. The main path does not load it. |
| Invite people | Owners invite members with one-time links that they send themselves. There is no email delivery. The five roles, one line each. |
| Put it behind HTTPS | Why: session cookies are `Secure`, and browsers keep them only over HTTPS. Set `OZENO_PUBLIC_ORIGIN` to the public address, which has no default and after which other host names are refused, `OZENO_ALLOWED_HOSTS` for further names, and `OZENO_TRUSTED_PROXIES` to `1` so that sign-in limits count each visitor and not the proxy. Run a reverse proxy on the host that forwards to port `4000`. The guide names what the proxy must do, and gives one worked example: Caddy installed on the host, with its full config. Caddy is not added to the compose file. |
| Plain HTTP on your own machine | `OZENO_INSECURE_COOKIES=true`, that Safari needs it even on `localhost`, and never to use it on a network. |
| Notifications | That they need HTTPS and a contact, what leaves the server and to whom, how to switch them off, and `admin reset-push` for a key that may have leaked. |
| Update | Pull, then `docker compose up -d --build`. Migrations run before the API starts. Back up first. |
| Back up and restore | `pg_dump` from the `postgres` container to a file on the host, and how to restore it into an install whose database is empty. That the ledger and audit log live only in the `ozeno_pg17_data` volume. Only a restore that the smoke test proves is written down. `audit-head` is kept with each backup, and `verify-audit` compares the log with it after a restore. |
| Reset a password | `admin reset-password`, and the reset link an owner can create from the Members panel. |
| Stop or remove | Stop the containers. Remove them and keep the data. Remove the data too, with a warning that this deletes the books. |
| When something goes wrong | The API refuses to start: schema missing or behind, or `DATABASE_URL` logs in as a superuser. Sign-in does not stick: cookies over plain HTTP. Port `4000` is taken: `OZENO_PORT`. The address is refused: `OZENO_PUBLIC_ORIGIN`. Where the logs are. |

Each section that names a limit links to the part of [ARCHITECTURE](../docs/ARCHITECTURE.md) that records it.

## 6. The smoke test

A script in the repository follows the guide's Docker path on a clean checkout. CI runs it in a new job on every pull request.

1. Write a `.env` with two generated passwords.
2. `docker compose up -d --build`, then wait for the health check.
3. `admin create-company`, with the owner password piped on standard input.
4. Sign in over HTTP as that owner and expect a session.
5. Run `company.setup` through `POST /api/v1/actions/company.setup` and expect success.
6. Read the dashboard and expect the new company's data.
7. Write down the heads of the audit log with the guide's command, dump the database with its backup command, and expect files that are not empty.
8. `docker compose down`, keeping the volume, then `up` again, and expect the same sign-in to work.
9. Remove the volume, start again, and restore the dump with the guide's restore command.
10. Expect the same sign-in to work, the dashboard to show the same company, the audit hash chain to verify, also against the heads kept with the backup, `audit-head` to print those same heads, and a new action to post.
11. Record the idle memory of both containers and the size of the volume, for the figure in "What you need".

**Restore is a blocker.** If steps 9 and 10 cannot be made to pass without changing the app, the slice stops and reports to the founder. The guide does not ship with a backup that nobody can restore.

- The test sets `OZENO_INSECURE_COOKIES=true`, since CI has no HTTPS. It is the only place that does.
- The commands in the script and the commands in the guide are the same text. A check compares them: each fenced command in the guide's Install, Create your company, and Back up and restore sections must appear in the script. A command changed in one place and not the other fails CI.
- Generated passwords are never printed to the log.

## 7. The `README`

- "Run it" keeps the Docker quick start as it is today, and gains one line that links to the guide for HTTPS, updates and backups.
- The from-source block stays.
- The "Plain HTTP and Safari" and "Administration" paragraphs move to the guide. The `README` keeps one sentence for each, with a link.

## 8. Done means

1. `docs/self-hosting.md` exists with every section of section 5, in order.
2. The smoke test passes in CI on a clean runner.
3. The guide's commands and the script's commands match, by the check in section 6.
4. Every relative link in `docs/` resolves to a file in `docs/`.
5. The first paragraph is 50 to 160 characters of plain text.
6. No command in the guide contains a password, and the words "simply", "just" and "easy" do not appear.
7. A person who has not seen the project follows the guide on a machine without the repository and reaches a set-up company. The founder does this once, before "ship".

## 9. Decisions (founder, 2027-01-02)

| Question | Decision |
|---|---|
| HTTPS example | Caddy on the host. |
| Restore | Must be proven by the smoke test. If it cannot be, the slice stops and reports. |
| Indonesian | A later slice. |
| Server size | Measured in this slice, on an empty install, and labelled as measured. |
| Demo data | The main path ends at an empty, set-up company. Demo data is optional. |
