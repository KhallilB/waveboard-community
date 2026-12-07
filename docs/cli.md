# CLI Reference

After building with `npm ci && npm run build`, run the binaries directly from your clone as `./bin/waveboard` and `./bin/waveboard-mcp` (or add `bin/` to your `PATH`).

Every subcommand prints human-readable text by default. Pass `--json` to get machine-readable JSON output, and pass `--repo <dir>` (or `--config <file>`) when running outside a project root.

## Starting a Board Directly

Run a foreground board server against any repository without registering it first:

```bash
./bin/waveboard --repo test/fixtures/lantern-catalog --port 4317
```

| Flag | Purpose |
| --- | --- |
| `--repo <dir>` | Repository containing `waveboard.json` or `.waveboard/tasks/` (defaults to current directory). |
| `--config <file>` | Explicit JSON board config file. |
| `--plan <file>` | Standalone JSON milestone plan file. |
| `--port <port>` | Loopback HTTP port (default `4317`, `0` picks an ephemeral port). |
| `--preset <id>` | Named preset from the config file. |
| `--ref <git-ref>` | Read tasks from a specific Git ref instead of the working tree. |
| `--target <id>` | Scope the graph to one target task and its upstream dependencies. |
| `--label <label>` | Scope the graph to tasks with a given label. |
| `--milestone <name>` | Scope the graph to a milestone name. |
| `--project <name>` | Override the displayed project name. |

## Project Registry & Board Lifecycle

Register repositories once so `up`, `down`, `status`, and the MCP server can find them by slug. Configs live in `~/.local/share/waveboard/configs` unless overridden by `WAVEBOARD_CONFIGS_DIR`.

| Command | What it does |
| --- | --- |
| `waveboard connect [<repo>]` | Register a repository and assign it a unique loopback port. Flags: `--slug`, `--project`, `--port`, `--ref`, `--dry-run`, `--json`. |
| `waveboard init` | Create a local board config (`--out <file>`) or scaffold `waveboard.json` and traceability docs when passed `--areas` and `--verticals`. Defaults to dry-run for repo scaffolding; pass `--apply` to write. |
| `waveboard up [<slug>]` | Start one registered board (or all active boards) in the background on loopback. |
| `waveboard down [<slug>]` | Stop one or more running managed boards cleanly. |
| `waveboard status [<slug>]` | Show each registered project's slug, port, live/offline state, revision, PID, and URL. Pass `--all` to include archived projects. |

Example workflow:

```bash
./bin/waveboard connect ./test/fixtures/lantern-catalog --slug lantern-catalog
./bin/waveboard up lantern-catalog
./bin/waveboard status
./bin/waveboard down lantern-catalog
```

## Tasks (`waveboard task`)

All task commands operate on `.waveboard/tasks/<ID>.md` files and validate DAG invariants before writing.

### `waveboard task create "<title>"`

Create a new task Markdown file and place it in the wave plan. Pass `--dry-run` to preview the allocated ID and wave without writing.

```bash
./bin/waveboard task create "Add CSV export" \
  --area catalog --vertical browse --slice SLICE-catalog-fields \
  --dep LANTERN-001 --ac "Exports all visible fields as RFC 4180 CSV"
```

Common flags: `--id`, `--parent`, `--status`, `--kind`, `--area`, `--vertical`, `--slice`, `--horizon`, `--lane`, `--seam`, `--release`, `--priority`, `--dep <id>` (repeatable), `--contract-dep <id>` (repeatable), `--ac "<text>"` (repeatable), `--dry-run`.

### `waveboard task list`

List tasks with their current dynamic wave (`[W1]`, `[W2]`, ...), status, and title.

```bash
./bin/waveboard task list --ready
./bin/waveboard task list --area catalog --status "To Do"
```

Filters: `--ready` (Wave 1 open tasks only), `--status`, `--area`, `--vertical`, `--horizon`.

### `waveboard task show <ID>`

Display a task's status, revision hash, metadata, typed dependencies, acceptance criteria checklist, and attached evidence pointers.

```bash
./bin/waveboard task show LANTERN-001
```

### `waveboard task edit <ID>`

Update metadata or dependencies on an existing task. Pass `--dry-run` to preview the patch.

```bash
./bin/waveboard task edit LANTERN-002 --status "In Progress" --seam schema
./bin/waveboard task edit LANTERN-002 --add-dep LANTERN-003 --remove-dep LANTERN-001
```

Editable flags: `--title`, `--status`, `--parent`, `--area`, `--vertical`, `--slice`, `--horizon`, `--kind`, `--lane`, `--seam`, `--release`, `--priority`, `--add-dep`, `--remove-dep`, `--allow-scope-change`, `--dry-run`.

### `waveboard task relink <ID>`

Batch-edit dependency edges (`requires` or `contract`) with cycle detection and critical-path delta reporting. Defaults to dry-run; pass `--apply` to write.

```bash
./bin/waveboard task relink LANTERN-002 --add-contract LANTERN-001 --apply
```

### `waveboard task split <ID>`

Split an oversized task into a foundational slice plus sibling tasks. Defaults to dry-run; pass `--apply` to write.

```bash
# Quick split by slice titles
./bin/waveboard task split LANTERN-002 \
  --into "Build card renderer" \
  --into "Add empty-state layout" \
  --apply

# Structured split from a JSON spec file
./bin/waveboard task split LANTERN-002 --spec split-spec.json --apply
```

### `waveboard task ac <ID> <AC-ID>`

Mark an acceptance criterion done or undone, with an optional typed evidence pointer (`<class>:<target>`).

```bash
./bin/waveboard task ac LANTERN-001 AC-001 --done --evidence "unit:test/schema.test.ts"
./bin/waveboard task ac LANTERN-001 AC-001 --undone
```

### `waveboard task check [<ID>]`

Evaluate task readiness (`ready`, `needs-pass`, or `blocked`) for one task or all open tasks (`--all`). Exit code is `0` for `ready`, `1` for `needs-pass`, and `2` for `blocked`.

```bash
./bin/waveboard task check LANTERN-001
./bin/waveboard task check --all
```

## Auto-Waves (`waveboard waves`)

Print open tasks grouped by dynamic open-DAG wave (`Ready now` = Wave 1, `Next up` = Wave 2, etc.), marking critical-path tasks with `[CP]`.

```bash
./bin/waveboard waves --repo test/fixtures/lantern-catalog
./bin/waveboard waves --vertical browse --json
```

## Traceability Docs (`waveboard docs`)

Manage the `Vertical → Journey → Slice → Task` documentation tree and audit links against live tasks.

| Command | What it does |
| --- | --- |
| `waveboard docs scaffold` | Preview or create `waveboard.json`, area charters, verticals, glossary, and `docs/traceability.md`. (Also available via `waveboard init --areas ... --verticals ...`). Defaults to dry-run; pass `--apply` to write. |
| `waveboard docs create <kind> [<id>]` | Create a doc (`charter`, `contract`, `spec`, `slice`, `journey`, `vertical`, `adr`, `guide`) with frontmatter, required headings, and automatic parent back-linking. Flags: `--title`, `--area`, `--vertical`, `--journey`, `--slice`, `--source`, `--release`, `--status`, `--related`, `--no-link-parent`, `--dry-run`. |
| `waveboard docs check` | Audit frontmatter, required headings, cross-references, and derived `Vertical → Journey → Slice` status rules. Exits `0` with zero findings, `1` on violations. |
| `waveboard docs sync` | Regenerate `docs/traceability.md` and optionally `.waveboard/graph.json` (`--emit-graph`). Defaults to dry-run; pass `--apply` to write. |

Example:

```bash
./bin/waveboard docs create slice SLICE-export-csv --title "Export catalog as CSV" --area catalog --vertical browse --journey JOURNEY-browse
./bin/waveboard docs check
./bin/waveboard docs sync --apply
```

## Offline Static Export (`waveboard export`)

Render the board into a single self-contained HTML file that opens offline in any browser with no running server:

```bash
./bin/waveboard export --repo test/fixtures/lantern-catalog --out lantern-board.html
```

Flags: `--repo`, `--config`, `--plan`, `--preset`, `--target`, `--out` (default `waveboard-export.html`), `--isolated` (for standalone `--plan` exports).

## MCP Server (`waveboard mcp` / `waveboard-mcp`)

Start the stdio JSON-RPC 2.0 MCP server for coding agents:

```bash
./bin/waveboard mcp
# or directly:
./bin/waveboard-mcp
```

Environment variables:
- `WAVEBOARD_CONFIGS_DIR` — Override the directory where registered project configs are stored.
- `WAVEBOARD_URL` — Fallback loopback URL when a project config omits `livePort` (default `http://127.0.0.1:4317`).

See [MCP Reference](mcp.md) for the full tool list, read-only resources, and client configuration JSON.
