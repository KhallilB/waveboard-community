# Architecture

Waveboard is a local-first modular monolith built for Node.js 24+ with zero runtime dependencies (`dependencies: {}`). Pure planning rules live at the center, core capability modules wrap them with repository state, and thin transports expose the same task graph to the browser, CLI, and MCP clients.

```mermaid
flowchart LR
  CLI["CLI (src/cli/)"] --> Board["Board (src/board/)"]
  MCP["MCP (src/mcp/)"] --> Board
  HTTP["HTTP + SSE (src/http/)"] --> Board
  UI["React Web UI (web/src/)"] --> HTTP

  Board --> Tasks["Tasks (src/tasks/)"]
  Board --> Docs["Docs (src/docs/)"]
  Tasks --> Domain["Domain (src/domain/, zero I/O)"]
  Docs --> Domain
  Board --> Infra["Infra (src/infra/, Git / Disk)"]
  Tasks --> Infra
  Docs --> Infra
```

## Module Ownership

Every directory has one clear job and strict import direction.

| Module | Owns | Boundary Rule |
| --- | --- | --- |
| `src/domain/` | Pure wave scheduler ([`waves.ts`](../src/domain/waves.ts)), frontmatter parser ([`frontmatter.mts`](../src/domain/frontmatter.mts)), dependency tracing ([`dependency-trace.mts`](../src/domain/dependency-trace.mts)), capability maps, and doc source resolution. | Zero I/O. May only import `node:crypto` and `node:path` from Node builtins; cannot import outer layers or `web/`. |
| `src/tasks/` | Task Markdown store, DAG construction, critical path, wave planning, readiness checks, splitting, relinking, and manifest loading (`waveboard.json`). | Cannot import transport layers (`http`, `mcp`, `cli`) or `web/`. Pure domain files (`task.ts`, `graph.ts`, `ready.ts`, `snapshot.ts`) cannot import `fs` or `child_process`. |
| `src/docs/` | `Vertical → Journey → Slice → Task` templates, doc scaffolding, traceability auditing (`check.ts`), and `docs/traceability.md` + `.waveboard/graph.json` sync. | Cannot import transport layers (`http`, `mcp`, `cli`) or `web/`. Pure files (`check.ts`, `templates.ts`) cannot import `fs` or `child_process`. |
| `src/board/` | Live project snapshot loading, file watching, local project registry (`projects.ts`), Git status inspection, and task notes. | Cannot import transport layers (`http`, `mcp`, `cli`) or `web/`. |
| `src/http/` | Loopback HTTP server, SSE broadcast stream, task and docs JSON API routes, request origin/host guards, nonce CSP HTML rendering, and offline static HTML export. | Thin transport over `board/`, `tasks/`, and `docs/`. Cannot import `web/` source directly (serves built `dist/web/` bundle). |
| `src/mcp/` | Stdio JSON-RPC 2.0 MCP server, 18 core tool handlers, read-only `waveboard://` resources, and compact/JSON response formatting ([`format.ts`](../src/mcp/format.ts)). | Thin transport over live HTTP board with local disk fallback. |
| `src/cli/` | Command parsing, board lifecycle (`up`, `down`, `status`, `connect`), foreground server, task/wave/docs subcommands, static export, and MCP runner. | Thin CLI entrypoint over `board/`, `tasks/`, `docs/`, `http/`, and `mcp/`. |
| `src/infra/` | Filesystem readers, Backlog/JSON source adapters, and build/package version helpers. | Low-level I/O helpers consumed by core modules; never imports transports. |
| `web/src/` | Feature-sliced React 19 UI: board waves view, interactive React Flow dependency graph, task details and editor, traceability view, and settings. | Client-only bundle built with Vite into a single-file HTML payload served by `src/http/`. |

## Enforced Layer Boundaries

Import rules are enforced statically by Biome's `style/noRestrictedImports` rules in [`biome.json`](../biome.json):

- `src/**` cannot import anything from `web/`.
- Core modules (`src/tasks/`, `src/board/`, `src/docs/`) cannot import `src/cli/`, `src/http/`, or `src/mcp/`.
- Pure modules inside `src/tasks/` and `src/docs/` cannot import `node:fs` or `node:child_process`.
- `src/domain/` cannot import Node I/O builtins (`fs`, `child_process`, `http`, `net`, `os`, `process`, etc.) or outer layers (`infra/`, `board/`, `cli/`, `http/`, `mcp/`).

Run the boundary check anytime:

```bash
npm run check:boundaries
```

## Core Data Flows

### 1. Task Loading & Auto-Wave Scheduling

1. `waveboard.json` configures paths (`tasks`, `docs`), ticket prefix, vocabularies, lanes, and shared seams.
2. `src/tasks/store.ts` reads `.waveboard/tasks/<ID>.md` files and parses YAML frontmatter + Markdown sections via `src/domain/frontmatter.mts`.
3. `src/domain/waves.ts` runs a deterministic topological pass over all open tasks (`status !== "Done"`):
   - **Wave 1 (`Ready now`)**: Open tasks with zero open dependencies.
   - **Wave 2 (`Next up`)**: Open tasks whose deepest open prerequisite is in Wave 1.
   - **Wave N**: One step deeper for each remaining dependency hop.
   - **Seam serialization**: When two Wave 1 tasks share a declared `seam`, the scheduler marks the higher-priority task (by downstream depth, unlock count, then ID) as `parallelSafe` and serializes the sibling so concurrent writers do not collide.
   - **Cycle & missing-dep detection**: Invalid edges are surfaced separately instead of crashing the board.

### 2. Live Browser Board & SSE

1. `src/http/server.ts` serves the built React app with a per-response nonce Content Security Policy (`src/http/board-document.ts`).
2. `src/board/` watches `.waveboard/tasks/` and repository docs; edits trigger a snapshot rebuild and broadcast over Server-Sent Events (SSE) so open tabs update immediately.
3. Browser edits (creating, updating, relinking, splitting tasks, toggling acceptance criteria, or saving notes) call `POST`/`PATCH` endpoints that write Markdown back to disk with optimistic revision checks (`expectedRevision`).

### 3. MCP Client Loop

1. An MCP client spawns `./bin/waveboard-mcp` (or `waveboard mcp`) over stdio JSON-RPC 2.0 (`src/mcp/protocol.ts`).
2. Tool calls resolve the target project from the local config registry (`WAVEBOARD_CONFIGS_DIR` or `~/.local/share/waveboard/configs`).
3. If the project's live HTTP board is running on loopback, MCP reads and writes through it so browser tabs refresh over SSE. If the board is offline, MCP falls back to reading and writing the repository directly.
4. `src/mcp/format.ts` renders compact plain text by default to save model tokens, or returns minified JSON when `format: "json"` is requested.

### 4. Traceability Docs (`Vertical → Journey → Slice → Task`)

1. Product and engineering docs live under the configured `docs` folder (`areas/`, `verticals/`, `journeys/`, `slices/`, `adrs/`, `glossary.md`).
2. `src/docs/check.ts` audits frontmatter fields, required headings, valid cross-references, and derived status rules across the `Vertical → Journey → Slice → Task` ladder.
3. `src/docs/service.ts` regenerates `docs/traceability.md` and `.waveboard/graph.json` from the live doc and task corpus (`waveboard docs sync --apply`).

### 5. Offline Static HTML Export

`waveboard export` (`src/http/export.ts`) computes a board snapshot without starting a server and embeds it as a `<script id="waveboard-bootstrap" type="application/json">` payload inside the compiled React bundle. The resulting `.html` file opens offline in any browser.

## Security Model

Waveboard is designed for a single trusted developer on a local machine. `src/http/server.ts` and `src/http/request-guards.ts` enforce:

- **Loopback binding & peer check**: The server binds to `127.0.0.1` and rejects non-loopback peer addresses and `Host` headers.
- **CSRF & origin protection**: State-changing requests must carry the board's exact `Origin`, `application/json` content type, and a `same-origin` `Sec-Fetch-Site` header (when sent by a browser).
- **Strict CSP**: Live HTML pages emit a fresh random nonce on every response (`default-src 'none'`, `script-src 'nonce-...'`, `style-src 'nonce-...'`, `frame-ancestors 'none'`).

## Verification

Run these checks from the repository root after making changes:

```bash
npm run build             # Build Node runtime and React UI bundle
npm run test:fast         # Fast Node unit tests
npm test                  # Full build + unit + integration tests
npm run test:web          # React UI Vitest suite
npm run typecheck         # TypeScript checks (Node + Web)
npm run lint              # Biome lint
npm run check:boundaries  # Architectural layer enforcement
```
