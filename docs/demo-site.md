# Run the public demo site

How to host a public Ozeno demo, where each visitor gets a company of their own and everything is removed every night.

This is for the people who run `demo.ozeno.id`, or a demo like it. To keep your own company's books, follow [Self-host Ozeno](./self-hosting.md). To look at the demo company in your own install, see [The demo company](./demo.md).

## How it works

- A visitor picks one of five people and lands in a copy of PT Kayu Raya that nobody else can open.
- Building a copy takes about 12 seconds, so copies are built ahead. A timer starts a short run every minute, which builds until 20 are ready.
- Every night at 00:00 UTC (07:00 WIB) the whole site is removed, with its database, and started again empty. Nothing about a visitor is kept.
- Password sign-in, invitations, role changes and reset links are refused.

The rules behind this are in the [specification](https://github.com/Titonu/ozeno/blob/main/specs/demo-site.spec.md).

## What you need

- A Linux machine with systemd, used for the demo and not for real books. `flock`, which the scripts use, comes with almost every Linux system.
- Docker 28 or newer with Compose v2, `git` and `openssl`. Before version 28, other machines on the same local network could reach a port that is meant for this machine only.
- A domain that points at the machine, with ports `80` and `443` open.
- Disk. One company takes about 2 MB when it is built, and at most 1,440 are built in a day, so about 3 GB before visitors write anything. What visitors add has not been measured. Keep 20 GB free, and watch it.

How many visitors at once one machine carries has not been measured either.

## Settings

Get the code:

```sh
sudo git clone https://github.com/Titonu/ozeno.git /opt/ozeno-demo-site
```

The settings live in one file outside the code, in a folder that only root can enter. The lock that the two timers share is there too. This writes the file with two random database passwords and a random secret. Replace the address first:

```sh
sudo install -d -m 700 /etc/ozeno-demo
sudo sh -c 'umask 077; cat > /etc/ozeno-demo/settings' <<EOF
POSTGRES_PASSWORD=$(openssl rand -hex 24)
OZENO_APP_PASSWORD=$(openssl rand -hex 24)
OZENO_DEMO_SECRET=$(openssl rand -hex 32)
OZENO_PUBLIC_ORIGIN=https://demo.example.com
EOF
```

| Setting | Meaning |
|---|---|
| `POSTGRES_PASSWORD` | The database owner's password. Letters and digits only. |
| `OZENO_APP_PASSWORD` | The app's database password. Letters and digits only. |
| `OZENO_DEMO_SECRET` | 64 or more hexadecimal characters. It turns demo mode on, and the passwords of every demo company come from it. |
| `OZENO_PUBLIC_ORIGIN` | The address visitors open, with `https://`. |
| `OZENO_DEMO_PORT` | Optional. The port on this machine that the proxy passes requests to. `4100` when left out. |

**Change a setting only together with a reset.** Companies built under the old secret could be given to a visitor who then cannot get in, and the database keeps the passwords it first started with. Keep a copy of the old file, edit it, then run the reset below. If that reset says `NOT RESET`, put the old file back until it works: the old database only works with the old settings.

`docker-compose.demo.yml` sets the rest: one trusted proxy (`OZENO_TRUSTED_PROXIES=1`) and no push messages (`OZENO_PUSH=off`).

## Start it

The reset also makes the first start. With `--build` it builds the image first:

```sh
sudo /opt/ozeno-demo-site/scripts/demo-reset.sh --build
```

Then build the first companies. This takes a few minutes:

```sh
sudo /opt/ozeno-demo-site/scripts/demo-pool.sh
```

The site now answers on `127.0.0.1:4100`, on this machine only.

## Put the proxy in front

The demo limits how much one address may ask for. It reads that address from the proxy, so there must be **exactly one** proxy, on the same machine, and no way around it. With a second one in front, such as a content delivery network, all its visitors would count as a few addresses.

With [Caddy](https://caddyserver.com/docs/install), put this in its `Caddyfile`:

```
{
	log {
		exclude http.log.error
	}
}

demo.example.com {
	reverse_proxy 127.0.0.1:4100
}
```

Caddy gets the certificate by itself, writes the visitor's address, and ignores one that the visitor sends.

**No log may keep visitors' addresses**, because the nightly reset does not reach the proxy's logs. Caddy writes no log of ordinary requests unless a site has a `log` line, so do not add one. It does log each request that fails, with the visitor's address, and some fail every night while the site is away. The block at the top leaves those out. Check it once: stop the demo's server, open the site, and look for your own address. Nothing should be found:

```sh
sudo docker stop ozeno-demo-ozeno-1
curl --silent --output /dev/null https://demo.example.com/api/v1/demo
sudo journalctl -u caddy --since "5 minutes ago" | grep remote_ip
sudo docker start ozeno-demo-ozeno-1
```

With another proxy, switch off its access log, and its error log or the addresses in it.

## The two timers

Both use one lock, so a company is never built during a reset, and two runs never build at once.

Create `/etc/systemd/system/ozeno-demo-pool.service`:

```
[Unit]
Description=Build demo companies ahead
After=docker.service

[Service]
Type=oneshot
ExecStart=/opt/ozeno-demo-site/scripts/demo-pool.sh --keep 20 --per-hour 60
```

`/etc/systemd/system/ozeno-demo-pool.timer`:

```
[Unit]
Description=Build demo companies ahead, every minute

[Timer]
OnCalendar=*-*-* 00:05..59:00 UTC
OnCalendar=*-*-* 01..23:*:00 UTC
AccuracySec=1s

[Install]
WantedBy=timers.target
```

`/etc/systemd/system/ozeno-demo-reset.service`:

```
[Unit]
Description=Remove everything on the demo site and start it again
After=docker.service

[Service]
Type=oneshot
ExecStart=/opt/ozeno-demo-site/scripts/demo-reset.sh
```

`/etc/systemd/system/ozeno-demo-reset.timer`:

```
[Unit]
Description=Reset the demo site at midnight UTC

[Timer]
OnCalendar=*-*-* 00:00:00 UTC
AccuracySec=1s
Persistent=true

[Install]
WantedBy=timers.target
```

The pool leaves out the first five minutes after midnight UTC, so that it does not build companies just before the reset removes them.

`Persistent=true` makes up for a reset that was missed while the machine was off.

Turn both on:

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now ozeno-demo-pool.timer ozeno-demo-reset.timer
```

## What to watch

**1. That the reset ran.** This comes first. When yesterday's data cannot be removed, the script puts the site back up as it was and ends with an error. Visitors notice little, but what they wrote is then kept for longer than they were told. This should say `Result=success`, with a time just after the last midnight UTC:

```sh
systemctl show ozeno-demo-reset.service --property=Result,ExecMainExitTimestamp
journalctl -u ozeno-demo-reset.service --since yesterday
```

**2. That companies are ready, and that builds do not fail.** With none ready, visitors read "The demo is getting ready". The last line of a run says how many are ready:

```sh
journalctl -u ozeno-demo-pool.service --since "10 minutes ago"
```

A run that ends with an error names the cause. Either three builds failed, or nothing could be built: the site is down, or the settings cannot be used. At most 60 companies are built in an hour, so that is also the most new visitors an hour.

**3. Disk:**

```sh
df -h /var/lib/docker
```

## Update

Get the new code, then reset. The image is built while the site is still up, and visitors lose their companies as they do at night:

```sh
sudo git -C /opt/ozeno-demo-site pull --ff-only
sudo /opt/ozeno-demo-site/scripts/demo-reset.sh --build
```

## When the reset fails

The last line says which of the two it is.

**`RESET, but the demo site is DOWN`**: the old data is gone, and the new start failed twice. Nothing is lost. Look at why, then run the reset again:

```sh
sudo docker logs ozeno-demo-migrate-1
```

**`NOT RESET`**: yesterday's data is still there, because something uses its volume. List what does:

```sh
sudo docker ps --all --filter volume=ozeno-demo_ozeno_demo_data
```

Remove a container that is not one of the demo's own `postgres`, `migrate` and `ozeno`, then run the reset again.

## Stop it

Turn the timers off first, or the pool keeps reporting errors:

```sh
sudo systemctl disable --now ozeno-demo-pool.timer ozeno-demo-reset.timer
sudo docker compose --env-file /etc/ozeno-demo/settings --file /opt/ozeno-demo-site/docker-compose.demo.yml --project-name ozeno-demo down --volumes
```

`--volumes` removes the demo's database. It touches no other Ozeno on the machine.
