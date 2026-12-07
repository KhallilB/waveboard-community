# CLI Reference

Build once with `npm ci && npm run build`, then run `./bin/waveboard` from your clone (or add `bin/` to your `PATH`).

Commands print readable text by default. Pass `--json` for machine-readable output, and pass `--repo <dir>` (or `--config <file>`) when running outside a project root.

## Everyday workflow

```bash
# Open a repo directly in the foreground
./bin/waveboard --repo test/fixtures/lantern-catalog --port 4317

# Or register it once and manage it in the background
./bin/waveboard connect ./test/fixtures/lantern-catalog --slug lantern-catalog
./bin/waveboard up lantern-catalog
./bin/waveboard waves --repo test/fixtures/lantern-catalog
./bin/waveboard task list --ready --repo test/fixtures/lantern-catalog
./bin/waveboard down lantern-catalog
```

## Board lifecycle

Register repos once so `up`, `down`, `status`, and the MCP server can find them by slug. Configs live in `~/.local/share/waveboard/configs` unless `WAVEBOARD_CONFIGS_DIR` is set.

| Command | What it does |
| --- | --- |
| `waveboard [--repo <dir>]` | Run one board in the foreground (default port `4317`; `0` picks a free port). |
| `waveboard connect [<repo>]` | Register a repo and assign it a loopback port (`--slug`, `--project`, `--port`, `--ref`). |
| `waveboard init` | Create a board config (`--out <file>`) or scaffold `waveboard.json` + starter docs (`--areas`, `--verticals`, `--apply`). |
| `waveboard up [<slug>]` | Start one registered board (or all active boards) in the background. |
| `waveboard down [<slug>]` | Stop one or all managed boards. |
| `waveboard status [<slug>]` | Show slug, port, live/offline state, revision, PID, and URL (`--all` includes archived). |

Common server scope flags on `waveboard`: `--config <file>`, `--plan <file>`, `--preset <id>`, `--ref <git-ref>`, `--target <id>`, `--label <label>`, `--milestone <name>`, `--project <name>`.

## Tasks (`waveboard task`)

Task commands read and write `.waveboard/tasks/<ID>.md` and check DAG rules before saving. Structural edits (`relink`, `split`) default to dry-run—pass `--apply` to write.

| Command | What it does | Common flags |
| --- | --- | --- |
| `task create "<title>"` | Create a task and place it in the wave plan. | `--dep`, `--contract-dep`, `--ac`, `--area`, `--vertical`, `--slice`, `--seam`, `--lane`, `--release`, `--dry-run` |
| `task list` | List tasks with their wave (`[W1]`, `[W2]`) and status. | `--ready`, `--status`, `--area`, `--vertical`, `--horizon` |
| `task show <ID>` | Show status, revision hash, metadata, deps, and acceptance criteria. | `--json` |
| `task edit <ID>` | Patch metadata or dependencies on a task. | `--title`, `--status`, `--seam`, `--release`, `--add-dep`, `--remove-dep`, `--allow-scope-change`, `--dry-run` |
| `task relink <ID>` | Batch-edit dependency edges (`requires` / `contract`) with cycle checks. | `--add-dep`, `--add-contract`, `--remove-dep`, `--apply` |
| `task split <ID>` | Split a large task into smaller slices. | `--into "<title>"` (repeatable) or `--spec <file.json>`, `--apply` |
| `task ac <ID> <AC-ID>` | Mark an acceptance criterion done or undone, with optional proof. | `--done`, `--undone`, `--evidence "<class>:<target>"` |
| `task check [<ID>]` | Check readiness (`ready`=0, `needs-pass`=1, `blocked`=2). | `--all` |

Example:

```bash
./bin/waveboard task create "Add CSV export" \
  --area catalog --vertical browse --slice SLICE-catalog-fields \
  --dep LANTERN-001 --ac "Exports visible fields as CSV"

./bin/waveboard task edit LANTERN-002 --status "In Progress" --seam schema
./bin/waveboard task relink LANTERN-002 --add-contract LANTERN-001 --apply
./bin/waveboard task split LANTERN-002 --into "Card renderer" --into "Empty state" --apply
./bin/waveboard task ac LANTERN-001 AC-001 --done --evidence "unit:test/schema.test.ts"
./bin/waveboard task check --all
```

## Auto-waves (`waveboard waves`)

Print open tasks grouped by dynamic wave (`Ready now` = Wave 1, `Next up` = Wave 2), with `[CP]` on critical-path tasks:

```bash
./bin/waveboard waves --repo test/fixtures/lantern-catalog
./bin/waveboard waves --vertical browse --json
```

## Traceability docs (`waveboard docs`)

Manage the `Vertical → Journey → Slice → Task` doc tree and audit links against tasks. `scaffold` and `sync` default to dry-run; pass `--apply` to write.

| Command | What it does |
| --- | --- |
| `waveboard docs scaffold` | Preview or create `waveboard.json`, charters, verticals, glossary, and `docs/traceability.md`. |
| `waveboard docs create <kind> [<id>]` | Create a doc (`charter`, `contract`, `spec`, `slice`, `journey`, `vertical`, `adr`, `guide`) with parent back-links (`--title`, `--area`, `--vertical`, `--journey`, `--dry-run`). |
| `waveboard docs check` | Audit frontmatter, required headings, cross-references, and status rules (exits `1` on findings). |
| `waveboard docs sync` | Regenerate `docs/traceability.md` and `.waveboard/graph.json` (`--emit-graph`, `--apply`). |

Example:

```bash
./bin/waveboard docs create slice SLICE-export-csv --title "Export catalog as CSV" --area catalog --vertical browse --journey JOURNEY-browse
./bin/waveboard docs check
./bin/waveboard docs sync --apply
```

## Offline HTML export (`waveboard export`)

Bundle a board snapshot into one standalone HTML file that opens offline without a server:

```bash
./bin/waveboard export --repo test/fixtures/lantern-catalog --out lantern-board.html
```

Flags: `--repo`, `--config`, `--plan`, `--preset`, `--target`, `--out` (default `waveboard-export.html`), `--isolated`.

## MCP server (`waveboard mcp` / `waveboard-mcp`)

Start the stdio MCP server for coding agents:

```bash
./bin/waveboard mcp
# or directly:
./bin/waveboard-mcp
```

Environment variables:
- `WAVEBOARD_CONFIGS_DIR` — Override the project config directory.
- `WAVEBOARD_URL` — Fallback loopback URL if a config omits `livePort` (default `http://127.0.0.1:4317`).

See [MCP Reference](mcp.md) for client setup and the 18 core tools.
