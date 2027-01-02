# Self-host Ozeno

Install Ozeno on one machine with Docker, create your company, and keep the install updated, backed up and served over HTTPS.

## Before you start

Ozeno is pre-alpha. Use it to try the product, not to keep a real company's books.

It is also not ready to face the internet on its own. Sign-in has no two-factor step, no single sign-on and no password reset by email, and guessing a password is slowed, not stopped: a growing wait for each email, and a limit for each address once Ozeno sees visitors' addresses. If you put it on a public address, follow [Put it behind HTTPS](#put-it-behind-https) and review it first. The [architecture page](./ARCHITECTURE.md#0-status-built-vs-planned) lists what is built and what is planned.

## What you need

- Docker with Compose v2. `docker compose version` prints a version when you have it.
- `git` and `openssl`. macOS and most Linux systems have both.
- Port `4000` free on the machine.

Two containers will run: `ozeno`, which serves the web app and the API, and `postgres`, which holds all data. Nothing else is needed.

On a new install with one company and no records, measured on 2 January 2027 on a laptop, `ozeno` used about 210 MB of memory and `postgres` about 45 MB. The data took 60 MB on disk and the image 291 MB. Treat these as a floor, not as sizing for real use. Building the image needs more memory than running it; that has not been measured.

## Install

Get the code:

```sh
git clone https://github.com/Titonu/ozeno.git
cd ozeno
```

Create your settings file:

```sh
cp .env.example .env
```

The file holds placeholders for two database passwords. Replace both with random ones:

```sh
sed -i.bak -e "s/REPLACE_WITH_OWNER_PASSWORD/$(openssl rand -hex 24)/" \
  -e "s/REPLACE_WITH_APP_PASSWORD/$(openssl rand -hex 24)/" .env && rm .env.bak
```

Check that no placeholder is left. This should print `0`:

```sh
grep -c REPLACE_WITH .env
```

Do not skip this check: Ozeno also starts with the placeholders, which anyone can read on GitHub.

The first password belongs to the database owner, which creates and updates the tables. The second belongs to the login the app uses, which can only work through the rules the owner set. You never type either one; they stay in `.env`. If you prefer to choose them yourself, use letters and digits only, because they are placed inside database addresses, where other characters break.

Set them before the first start. The database keeps the passwords it first started with, so changing them in `.env` later locks Ozeno out.

Start Ozeno:

```sh
docker compose up -d --build
```

The first run builds the image, which takes a few minutes. A one-time `migrate` step then creates the tables and exits, and after that the app starts. The app never receives the owner password.

Check that it is running:

```sh
docker compose ps
```

You should see `postgres` and `ozeno`, both marked `healthy`. If `ozeno` says `health: starting`, wait a few seconds and run it again. The `migrate` step has finished, so it is not listed.

## Create your company

A company and its first owner are created from the terminal, not in the browser. Replace the name and the email with your own, then run:

```sh
docker compose run --rm migrate ./apps/server/node_modules/.bin/tsx apps/server/src/admin.ts \
  create-company --tenant main --company hq --name "My Company" \
  --currency USD --scale 2 --email owner@example.com
```

It asks for a password for the owner, who signs in with it. Choose at least 12 characters. Nothing appears while you type, not even dots; press Enter when you are done. If the password is refused, nothing was created, so run the command again. You should then see `Created company main/hq with owner owner@example.com`.

| Flag | Meaning |
|---|---|
| `--tenant` | A short id for your organisation. One tenant can hold several companies. Any id works; it cannot be changed later. |
| `--company` | A short id for this company inside the tenant. It cannot be changed later. |
| `--name` | The company's name as people see it. |
| `--currency` | The currency the books are kept in, as a three-letter code such as `USD` or `IDR`. |
| `--scale` | How many decimal places that currency has, from 0 to 6. `2` for dollars and cents. |
| `--email` | The email address the owner signs in with. |

## Sign in and set up

Open `http://localhost:4000` and sign in with the owner's email and password.

A new company is empty, so Ozeno first shows **Set up your company**. It asks for:

- **First month of your fiscal year.** You can record anything dated in the 12 months from there. Earlier months cannot be opened later.
- **Warehouse name** and **Warehouse code.** The code is a short label for lists. It cannot be changed later.

Setup opens 12 monthly periods and adds a short list of accounts, the usual deal stages and the stock locations, all at once. The accounts are a neutral starting list, not a statutory chart for any country. You can rename them and add your own.

After setup you have an empty company that is ready to record sales, purchases and payments.

If sign-in seems to work but you land back on the sign-in screen, see [Plain HTTP on your own machine](#plain-http-on-your-own-machine).

## Try it with demo data

To see Ozeno with records in it, create the demo company. It is PT Kayu Raya, an invented teak furniture maker in Jepara that keeps its books in rupiah. It is a company of its own, beside yours, and it cannot be removed afterwards: records in Ozeno are never deleted.

```sh
docker compose run --rm migrate ./apps/server/node_modules/.bin/tsx apps/server/src/admin.ts \
  create-demo
```

It asks for one password and gives it to five accounts, one for each role:

| Sign in as | Role |
|---|---|
| `sari@kayuraya.example` | owner |
| `budi@kayuraya.example` | accountant |
| `dewi@kayuraya.example` | sales |
| `agus@kayuraya.example` | warehouse |
| `rina@kayuraya.example` | viewer |

You should see `Demo company demo/kayu-raya: built`. Its dates are counted from the day you create it. Running the command again changes nothing. [The demo guide](./demo.md) says what is in it and where to look.

## Invite people

An owner adds people under **Members**, with **Invite a member**. Ozeno creates a one-time link, and you send that link to the person yourself. Ozeno does not send email. The person opens the link and chooses their own password, so nobody ever sets a password for someone else.

Each member has one role:

| Role | Can do |
|---|---|
| Owner | Everything, including setup, members and agents. |
| Accountant | Keep the books and close periods, enter and receive purchases, invoice sales orders, and read sales and stock. |
| Sales | Work on contacts, deals and sales orders, invoice them, and read stock. |
| Warehouse | Manage stock, receive purchases, and read purchase orders. |
| Viewer | Read sales, accounting, purchasing and stock. Change nothing. |

Roles are fixed. Custom roles and email delivery are planned; the [architecture page](./ARCHITECTURE.md#0-status-built-vs-planned) keeps the list.

## Put it behind HTTPS

Ozeno's session cookie is marked `Secure`, and browsers keep such a cookie only over HTTPS. To use Ozeno from another machine you need HTTPS in front of it. Ozeno does not handle certificates itself; a reverse proxy on the same machine does.

The proxy has to do three things: accept HTTPS on your domain, hold a valid certificate, and pass every request to port `4000` on the same machine.

This example uses [Caddy](https://caddyserver.com/docs/install), which gets and renews certificates by itself. It assumes a domain, here `ozeno.example.com`, that already points at your server, and that ports `80` and `443` are open.

First tell Ozeno its public address, and make the app listen only on the machine itself, so that the proxy is the only way in. Also tell it that one proxy stands in front, so that it reads each visitor's own address from the proxy. Add these three lines to `.env`:

```sh
OZENO_PUBLIC_ORIGIN=https://ozeno.example.com
OZENO_PORT=127.0.0.1:4000
OZENO_TRUSTED_PROXIES=1
```

Apply them:

```sh
docker compose up -d
```

Then install Caddy on the server and put this in its `Caddyfile`:

```
ozeno.example.com {
	reverse_proxy 127.0.0.1:4000
}
```

Reload Caddy and open `https://ozeno.example.com`.

Once `OZENO_PUBLIC_ORIGIN` is set, Ozeno answers only under that name and on the machine itself, and refuses any other. That stops a web page elsewhere from reaching your install under a name of its own. Without it Ozeno answers under every name, and its log says so when it starts. If an agent on the same Docker network calls Ozeno by another name, such as `http://ozeno:4000/mcp`, add that name: `OZENO_ALLOWED_HOSTS=ozeno`. Separate several names with commas.

With an `https` address, Ozeno also tells browsers to use only HTTPS for that name for a year. Be sure HTTPS works before you set it.

Ozeno refuses sign-ins from an address after 50 failed ones in 15 minutes. Behind Docker or a proxy, every visitor seems to come from one private address, so **without the `OZENO_TRUSTED_PROXIES` line that limit is off**, and the app's log says so when it starts. Set it to the number of proxies in front, and never higher: with a higher number, a visitor can make up an address.

Without the `OZENO_PORT` line, port `4000` stays open to the network over plain HTTP, and Docker publishes ports in a way that many host firewalls do not block.

## Plain HTTP on your own machine

On `http://localhost:4000`, Chrome and Firefox keep the session cookie even without HTTPS. Safari does not, so in Safari you are sent back to the sign-in screen.

For use on your own machine only, you can turn the `Secure` mark off. Add this line to `.env`:

```sh
OZENO_INSECURE_COOKIES=true
```

Apply it:

```sh
docker compose up -d
```

Never use this setting on a network. It lets the session cookie travel unencrypted.

## Notifications

When an agent proposes a change, Ozeno can tell the people who may approve it, on their phone or computer. Each person turns this on for each device, in their account panel or on **Approvals**.

It needs two things:

- **HTTPS**, because browsers allow notifications only there. See [Put it behind HTTPS](#put-it-behind-https).
- **A contact** for the push services. With an `https` address in `OZENO_PUBLIC_ORIGIN`, Ozeno gives them that address. To give an email address instead, for example because the address is an internal name, add this line to `.env` and run `docker compose up -d`:

```
OZENO_PUSH_CONTACT=mailto:admin@example.com
```

On an iPhone or iPad, a person first adds Ozeno to the home screen and opens it from there.

**This is the only time the Ozeno server calls another server.** It sends each notification to the push service of the person's browser, which Google, Apple, Mozilla or Microsoft runs. The notification names the company, the agent and the kind of change, never an amount, a contact or a product. It is encrypted for the device, so the push service cannot read it. The service does learn your server's network address, the contact, the time and the size. If your firewall limits outgoing traffic, allow HTTPS to `fcm.googleapis.com` and to names under `push.apple.com`, `push.services.mozilla.com` and `notify.windows.com`.

Ozeno sends a notification once and does not try again. A device stops getting them 30 days after the person last opened Ozeno on it.

To switch notifications off for everybody, add this line to `.env` and run `docker compose up -d`:

```
OZENO_PUSH=off
```

If you remove the line later, people turn notifications on again on their devices.

Ozeno signs notifications with a key that it makes itself and keeps in the database, so your backups hold it too. Whoever has a backup can send text to the devices in it. They cannot read anything with it. If a backup may have got into the wrong hands, remove the key and every device from Ozeno:

```sh
docker compose run --rm migrate ./apps/server/node_modules/.bin/tsx apps/server/src/admin.ts \
  reset-push
```

This does not reach the push services, which take messages signed with the old key until the person's browser ends its subscription. That happens when the person next opens Ozeno on the device while signed in, so ask everybody to do that. Ozeno makes a new key when it next needs one, and people turn notifications on again.

## Update

[Back up](#back-up-and-restore) first. Then:

```sh
git pull
docker compose up -d --build
```

The `migrate` step runs again and updates the tables before the new app starts. If the tables are behind, the app refuses to start, so a half-updated install cannot run.

## Back up and restore

Everything Ozeno knows, including the ledger and its audit log, lives in one Docker volume, `ozeno_pg17_data`. If that volume is lost and you have no backup, the books are gone.

First write down where the audit log of each company stands, then back up, both to files on the host:

```sh
docker compose run --rm -T migrate ./apps/server/node_modules/.bin/tsx apps/server/src/admin.ts \
  audit-head > ozeno-audit-head.jsonl
docker compose exec -T postgres pg_dump -U ozeno -d ozeno --format=custom > ozeno-backup.dump
```

Keep both files somewhere other than this machine. The backup contains all company data and the password digests.

`ozeno-audit-head.jsonl` has one line for each company: the number, the time and the fingerprint of its latest event. Ozeno can tell by itself when one event was changed. Somebody with the database password could write the whole log again so that it fits together, or cut off its end, and only a file they could not reach shows that. So keep it where the people who run the database cannot change it, and keep the old ones.

To restore, start from a working install of the same version the backup came from. This can be a new machine: follow [Install](#install) there, with any passwords in `.env`. You do not need to create a company. The restore replaces everything that install holds.

```sh
docker compose up -d --build
docker compose stop ozeno
docker compose exec -T postgres dropdb -U ozeno --maintenance-db=postgres ozeno
docker compose exec -T postgres createdb -U ozeno --maintenance-db=postgres ozeno
docker compose exec -T postgres pg_restore -U ozeno -d ozeno --exit-on-error < ozeno-backup.dump
docker compose up -d
```

A restored database has no statistics, and without them PostgreSQL plans large lists badly. The last command takes care of it: every start refreshes them before the app comes up.

Sign in with the email and password from the time of the backup. Your companies, their records and the audit log are as they were.

Check the audit log from its first event to its last, and compare it with the file you kept:

```sh
docker compose run --rm -T migrate ./apps/server/node_modules/.bin/tsx apps/server/src/admin.ts \
  verify-audit --expect - < ozeno-audit-head.jsonl
```

It prints one line for each company, and stops with an error at the first event that was changed, removed or rewritten. You can run it at any time, also against older files, and without `--expect - < ozeno-audit-head.jsonl` to check only that the log fits together.

## Reset a password

An owner can create a one-time reset link for any member under **Members**, and sends it to them.

If the owner is the one locked out, reset from the terminal:

```sh
docker compose run --rm migrate ./apps/server/node_modules/.bin/tsx apps/server/src/admin.ts \
  reset-password --email owner@example.com
```

It asks for the new password, again at least 12 characters. That person is signed out everywhere, their devices get no more notifications, and they see on their account page that the password was reset from the command line.

After a wrong password Ozeno makes the next attempt wait: 1 second, then 2, 4 and so on, up to 15 minutes. Waiting, or a reset, ends it.

## Stop or remove

Stop Ozeno and keep everything:

```sh
docker compose down
```

Start it again with `docker compose up -d`. Your data is still there.

Remove Ozeno and delete all data:

```sh
docker compose down --volumes
```

This deletes the books. There is no undo apart from a backup.

## When something goes wrong

Read the app's log first:

```sh
docker compose logs ozeno
```

**`docker compose ps` does not list `ozeno`.** The app starts only after the `migrate` step succeeds, and that step failed. Read its log with `docker compose logs migrate`. A common cause is a password in `.env` with a character other than a letter or a digit.

**A log or command says `password authentication failed`.** The passwords in `.env` changed after the first start, and the database still has the old ones. Put the old passwords back. If you have recorded nothing yet, you can instead delete the empty database with `docker compose down --volumes` and start again with `docker compose up -d --build`. That command deletes all data, so never use it on an install you want to keep.

**The app stops at once, and its log says the schema is missing or behind.** The tables are older than the code. Run `docker compose up -d --build` so that the `migrate` step runs again.

**The app stops at once, and its log says `DATABASE_URL` logs in as a superuser.** `DATABASE_URL` must be the app's own login. With the files as shipped this cannot happen; check for changes to `docker-compose.yml`. The [architecture page](./ARCHITECTURE.md#5-deployment-and-roles) explains the two logins.

**Sign-in works, then you are back at the sign-in screen.** The browser did not keep the session cookie, because the page is not on HTTPS. See [Put it behind HTTPS](#put-it-behind-https), or for your own machine, [Plain HTTP on your own machine](#plain-http-on-your-own-machine).

**Saving fails with "Request origin or content type refused".** The address in your browser is not the one Ozeno expects. Set `OZENO_PUBLIC_ORIGIN` in `.env` to the exact address you open, including `https://`, then run `docker compose up -d`.

**You think someone else tried to sign in.** Owners see sign-ins, refusals and changes to members and agents under **Settings**. The list leaves out the sign-ins and password events of people who also belong to another tenant, because it would show what they do there. From the terminal you see every event, the newest first:

```sh
docker compose run --rm migrate ./apps/server/node_modules/.bin/tsx apps/server/src/admin.ts \
  security-events --limit 50
```

`--email` shows one person. `refusal-counts` in place of `security-events --limit 50` shows refused attempts by callers Ozeno does not know: how many, in which hour and from which address.

These events hold people's email and network addresses. They are kept for at least 400 days, and nothing in Ozeno can change them or remove them earlier. To remove the older ones, run the same command with `prune-events`, for example once a month.

**Nobody is offered notifications.** The app's log says at the start whether they are on. They need an `https` address in `OZENO_PUBLIC_ORIGIN`, or `OZENO_PUSH_CONTACT`. See [Notifications](#notifications). If they are on and nothing arrives, look in the log for lines with `"event":"notification"`: `"outcome":"failed"` with no `status` means the server could not reach the push service.

**Every page says "Ozeno does not answer under this address".** `OZENO_PUBLIC_ORIGIN` names another address than the one you open. Set it in `.env` to the exact address, then run `docker compose up -d`. The app's log shows the name that was refused. `OZENO_ALLOWED_HOSTS` does not help here: it is for agents and other callers without a browser, and people can sign in only at the public address.

**The app stops at once, and its log names `OZENO_PUBLIC_ORIGIN` or `OZENO_ALLOWED_HOSTS`.** The first must be an address with nothing after it, such as `https://ozeno.example.com`. The second holds names only, without `https://`.

**Port `4000` is taken.** Add `OZENO_PORT=4100` to `.env`, or any free port, run `docker compose up -d`, and open that port instead.
