# Security

## Local board

Waveboard Community is designed for one trusted user on a local machine. Keep
the HTTP board bound to loopback and use the board and its MCP server from that
machine. Multi-user hosting, reverse proxies, and other processes running as
the same user are outside the board's threat model.

The server checks the peer address and the board's loopback `Host` before
dispatching requests. Writes require the board's exact `Origin` and
`application/json` content type. When a `Sec-Fetch-Site` header is present on a
write, it must be `same-origin` (loopback server-to-server clients may omit
it). Live board HTML uses an enforcing per-response nonce Content Security
Policy, and static HTML exports inline all assets with zero external requests.

## Repository commands

Repository-declared `tickets.postCloseCommands` in `waveboard.json` never
execute automatically during task closeout. Each exact command string must be
explicitly allowlisted in the machine-local project config
(`~/.local/share/waveboard/configs/<slug>.json`) under `allowedPostCloseCommands`
or matching local `postCloseCommands`. Unallowlisted or modified commands fail
closed before spawning `sh -c`, and closeout does not add temporary worktrees
to `MISE_TRUSTED_CONFIG_PATHS`.

## Local files and snapshots

- Keep secrets, `.env` files, SSH keys, and credentials out of task files,
  notes, and committed docs.
- Snapshot restoration safety checks exclude secret-file patterns (`.env`,
  `*.pem`, `*.key`, `credentials.json`, `secret.*`) by default.

## Report a security concern

Use GitHub's private vulnerability reporting option in the repository's
**Security** tab when available. Include the affected version, environment,
expected behavior, and impact, and remove any credentials before sharing.
Keep the report private while the maintainer investigates and coordinates a
fix and disclosure.
