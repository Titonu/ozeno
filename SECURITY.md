# Security policy

## Report a vulnerability

Please report it privately: open [Report a vulnerability](https://github.com/Titonu/ozeno/security/advisories/new) on GitHub. Do not open a public issue or pull request for it.

Say what you did, what happened, and which commit you used. A short script or a list of requests helps most. Use test data only, never a real company's.

You get an answer within five working days. It says whether we can reproduce the problem and what happens next. We name you in the advisory if you want that.

## Supported versions

Ozeno is pre-alpha. Fixes go to `main` only, and no older version gets them.

## In scope

- The server, the web app, the kernel, the modules and the MCP endpoint in this repository.
- The `Dockerfile`, the Compose files and the self-hosting guide.
- The build and the checks in `.github/`.

Of most interest: reaching another company's records, changing posted entries or the audit log, an agent that commits without approval or exceeds its creator's permissions, and taking over an account.

## Out of scope

- An Ozeno that somebody else runs. Test only on your own install.
- Flooding a server with traffic, and social engineering.
- Gaps already listed in the [control register](docs/assurance.md), unless you show that the effect is worse than it says.
