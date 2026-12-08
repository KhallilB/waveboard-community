# Waveboard Community

Waveboard is a local task board and MCP server backed by Markdown files in your Git repo. It groups open tasks into dependency waves (`Ready now`, `Next up`) so you and your coding agents work from the same live queue.

Requires Node.js 24+, has zero runtime dependencies (`dependencies: {}`), and is licensed under [Apache 2.0](LICENSE).

## Try it in 30 seconds

Clone the repo, build it, and open the bundled `lantern-catalog` sample board:

```bash
git clone https://github.com/KhallilB/waveboard-community.git
cd waveboard-community
npm ci && npm run build
./bin/waveboard --repo test/fixtures/lantern-catalog --port 4317
```

Open `http://127.0.0.1:4317` in your browser. You'll see three `Ready now` tasks (`LANTERN-001`, `LANTERN-003`, `LANTERN-004`) and `LANTERN-002` waiting on `LANTERN-001`.

## What's inside

- **Pure scheduling core:** Wave ordering, cycle checks, and seam locks live in zero-I/O TypeScript ([`src/domain/waves.ts`](src/domain/waves.ts)), enforced on every build by Biome ([`biome.json`](biome.json)).
- **Local-only security:** The server binds to `127.0.0.1`, verifies `Host` and `Origin` headers, and enforces a strict Content Security Policy ([`src/http/request-guards.ts`](src/http/request-guards.ts)). You can also export any board to a single offline HTML file ([`src/http/export.ts`](src/http/export.ts)).
- **Token-saving MCP output:** Every MCP tool returns short plain text by default, or structured JSON when you pass `format: "json"` ([`src/mcp/format.ts`](src/mcp/format.ts)).
- **Docs traceability:** Link tasks to product docs (`Vertical → Journey → Slice → Task`) and audit broken links with `waveboard docs check`.

## How it fits together

Thin CLI, HTTP, and MCP adapters talk to core modules, which depend on a pure, zero-I/O domain layer.

```mermaid
flowchart LR
  CLI["CLI"] --> Board["Board"]
  MCP["MCP"] --> Board
  HTTP["HTTP + SSE"] --> Board
  UI["React UI"] --> HTTP

  Board --> Tasks["Tasks"]
  Board --> Docs["Docs"]
  Tasks --> Domain["Domain (zero I/O)"]
  Docs --> Domain
  Board --> Infra["Infra (Git & disk)"]
  Tasks --> Infra
  Docs --> Infra
```

## Run checks

```bash
npm test
npm run test:web
npm run check:boundaries
```

## Docs

- [Architecture](docs/architecture.md) — Folder layout, boundary rules, data flows, and security model.
- [CLI Reference](docs/cli.md) — Board commands, task edits, waves, traceability docs, and static export.
- [MCP Reference](docs/mcp.md) — Client setup, 18 core tools, and read-only resources.
- [Contributing](CONTRIBUTING.md) — Local checks, Open Core scope, and pull request basics.

## Open Core scope

This repo is **Waveboard Open Core**: the Markdown task format, dependency waves, local browser board, traceability docs, static HTML export, and 18 core MCP tools. Multi-agent session orchestration, bounded context briefs, local AI prep, and live review previews stay in the private full edition.
