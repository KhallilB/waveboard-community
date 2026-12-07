# Architecture

Waveboard is a local modular monolith for Node.js 24+ with zero runtime dependencies. Pure scheduling rules sit at the center, core modules handle repo files and Git state, and thin adapters expose the same board to your browser, CLI, and MCP clients.

```mermaid
flowchart LR
  CLI["CLI (src/cli/)"] --> Board["Board (src/board/)"]
  MCP["MCP (src/mcp/)"] --> Board
  HTTP["HTTP + SSE (src/http/)"] --> Board
  UI["React UI (web/src/)"] --> HTTP

  Board --> Tasks["Tasks (src/tasks/)"]
  Board --> Docs["Docs (src/docs/)"]
  Tasks --> Domain["Domain (src/domain/, zero I/O)"]
  Docs --> Domain
  Board --> Infra["Infra (src/infra/, Git & disk)"]
  Tasks --> Infra
  Docs --> Infra
```

## What each folder owns

| Folder | What it does |
| --- | --- |
| `src/domain/` | Pure business rules with zero I/O: wave ordering (`waves.ts`), frontmatter parsing, dependency traces, capability maps, and doc sources. |
| `src/tasks/` | Reads `.waveboard/tasks/` and `waveboard.json`, builds the dependency graph, checks readiness, and handles task create/edit/relink/split. |
| `src/docs/` | Scaffolds traceability docs (`Vertical → Journey → Slice → Task`), checks broken links, and regenerates `docs/traceability.md`. |
| `src/board/` | Watches files and Git state, builds live board snapshots, manages the local project registry, and stores task notes. |
| `src/http/` | Loopback HTTP/SSE server, task and docs JSON APIs, `Host`/`Origin`/CSP guards, and single-file HTML export. |
| `src/mcp/` | Stdio JSON-RPC 2.0 MCP server, 18 core tools, read-only `waveboard://` resources, and compact/JSON formatting. |
| `src/cli/` | Command parser, board lifecycle (`up`, `down`, `status`), task/wave/docs commands, static export, and MCP runner. |
| `src/infra/` | Filesystem readers, Backlog/JSON adapters, and package version helpers. |
| `web/src/` | React 19 browser UI (Work board, dependency graph, traceability, task details/editor, settings), bundled by Vite. |

## Enforced boundary rules

Biome checks import direction statically via `style/noRestrictedImports` in [`biome.json`](../biome.json):

- `src/**` can't import anything from `web/`.
- Core modules (`src/tasks/`, `src/board/`, `src/docs/`) can't import transports (`cli/`, `http/`, `mcp/`).
- Pure task and doc files can't import `fs` or `child_process`.
- `src/domain/` can't import outer layers or Node I/O builtins (only `node:crypto` and `node:path` are allowed).

Run the check anytime:

```bash
npm run check:boundaries
```

## How the main flows work

### 1. Tasks and auto-waves

Waveboard reads `waveboard.json` and `.waveboard/tasks/<ID>.md`, then runs a deterministic topological pass in `src/domain/waves.ts` over open tasks:

- **Wave 1 (`Ready now`):** Open tasks with no open blockers.
- **Wave 2 (`Next up`):** Open tasks waiting only on Wave 1 tasks (and so on for deeper hops).
- **Seam locks:** If two Wave 1 tasks share a declared `seam`, Waveboard marks the highest-priority one `parallelSafe` and serializes the other so concurrent writers don't collide.
- **Broken edges:** Cycles and missing dependency IDs are reported separately instead of crashing the board.

### 2. Live browser board

`src/http/server.ts` serves the compiled React bundle on loopback and streams updates over Server-Sent Events (SSE). When task files or docs change on disk, `src/board/` rebuilds the snapshot and pushes it to open tabs. Browser edits write Markdown back to disk with `expectedRevision` checks so stale tabs can't overwrite newer changes.

### 3. MCP server

Your coding agent launches `./bin/waveboard-mcp` over stdio and resolves the project from `~/.local/share/waveboard/configs` (or `WAVEBOARD_CONFIGS_DIR`). If that project's local board is running, MCP routes calls through it so your browser refreshes live; if it's offline, MCP reads and writes repo files directly. `src/mcp/format.ts` returns compact text by default to save tokens, or JSON when `format: "json"` is passed.

### 4. Traceability and offline export

- **Traceability:** `waveboard docs check` (`src/docs/check.ts`) verifies frontmatter, required headings, and links across `Vertical → Journey → Slice → Task`. `waveboard docs sync --apply` regenerates `docs/traceability.md` and `.waveboard/graph.json`.
- **Offline export:** `waveboard export` (`src/http/export.ts`) embeds a snapshot into the compiled React bundle as one standalone `.html` file that opens anywhere without a server.

## Security model

Waveboard is built for one trusted developer on a local machine (see [SECURITY.md](../SECURITY.md)). `src/http/server.ts` and `src/http/request-guards.ts` enforce three rules:

- **Loopback only:** Binds to `127.0.0.1` and rejects non-loopback peers or `Host` headers.
- **Write guards:** Mutations require the board's exact `Origin`, `application/json`, and `Sec-Fetch-Site: same-origin` when sent by a browser.
- **Strict CSP:** Live pages emit a fresh per-response nonce (`default-src 'none'`, `frame-ancestors 'none'`).

## Verification

```bash
npm run build             # Build Node runtime and React UI
npm run test:fast         # Fast Node unit tests
npm test                  # Full build + unit + integration tests
npm run test:web          # React UI tests (Vitest)
npm run typecheck         # TypeScript checks (Node + Web)
npm run lint              # Biome lint
npm run check:boundaries  # Layer import rules
```
