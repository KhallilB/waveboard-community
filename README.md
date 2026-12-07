# Waveboard Community

Waveboard is a local-first, Git-backed task DAG, deterministic auto-wave scheduler, and MCP server with zero runtime dependencies (`dependencies: {}`). It puts your repo's Markdown tasks into ordered execution waves (`Ready now`, `Next up`) so humans in a browser and coding agents over MCP share one live execution queue.

Requires **Node.js 24+** and builds directly from a local clone. Licensed under [Apache 2.0](LICENSE).

## 30-second Quick Start

Run the bundled `lantern-catalog` fixture to try the live board and dependency graph right away:

```bash
git clone https://github.com/KhallilB/waveboard-community.git
cd waveboard-community
npm ci && npm run build
./bin/waveboard --repo test/fixtures/lantern-catalog --port 4317
```

Open `http://127.0.0.1:4317` in your browser. You'll see three `Ready now` tasks (`LANTERN-001`, `LANTERN-003`, `LANTERN-004`) and `LANTERN-002` waiting in `Next up` on `LANTERN-001`.

Verify the full test suite and architecture boundaries from the repo root:

```bash
npm test
npm run test:web
npm run check:boundaries
```

## Engineering Highlights

1. **Zero-I/O pure domain layer** ([`src/domain/waves.ts`](src/domain/waves.ts)) — Deterministic wave scheduling, cycle detection, and seam serialization live in pure TypeScript with zero filesystem, network, or process imports, enforced on every build by Biome `noRestrictedImports` ([`biome.json`](biome.json), `npm run check:boundaries`).
2. **Loopback-only HTTP/SSE security** ([`src/http/request-guards.ts`](src/http/request-guards.ts)) — The local server binds to loopback and verifies peer address, loopback `Host`, exact `Origin`, `Sec-Fetch-Site`, and a per-response nonce Content Security Policy, alongside an offline single-file HTML exporter ([`src/http/export.ts`](src/http/export.ts)).
3. **Token-efficient MCP responses** ([`src/mcp/format.ts`](src/mcp/format.ts)) — Every MCP tool returns scannable compact text by default or structured JSON (`format: "json"`) over the exact same task graph (`recommend_next`, `trace_dependencies`, `list_tasks`, and more).
4. **Live dependency graph & traceability** ([`docs/architecture.md`](docs/architecture.md)) — Interactive DAG visualization paired with `Vertical → Journey → Slice → Task` documentation traceability and automated link/status auditing (`waveboard docs check`).

## Architecture

Waveboard is a modular monolith: thin transport adapters call core capability modules, which depend on a pure, zero-I/O domain layer.

```mermaid
flowchart LR
  CLI["CLI"] --> Board["Board"]
  MCP["MCP"] --> Board
  HTTP["HTTP + SSE"] --> Board
  UI["React Web UI"] --> HTTP

  Board --> Tasks["Tasks"]
  Board --> Docs["Docs"]
  Tasks --> Domain["Domain (zero I/O)"]
  Docs --> Domain
  Board --> Infra["Infra (Git / Disk)"]
  Tasks --> Infra
  Docs --> Infra
```

## Documentation

- [Architecture Guide](docs/architecture.md) — Module boundaries, Biome enforcement, data flows, and security model.
- [CLI Reference](docs/cli.md) — Local board lifecycle, task DAG commands, wave inspection, traceability docs, static export, and MCP runner.
- [MCP Reference](docs/mcp.md) — All 18 core MCP tools, read-only resources, compact vs. JSON output, and client configuration.

## Open Core Scope

`waveboard-community` is Waveboard Open Core: the open `.waveboard/tasks/` Markdown format, dependency DAG and auto-waves, local board UI, traceability docs, static HTML export, and 18 core MCP tools. Multi-agent session orchestration, bounded context-brief compilation, local AI prep/evals, and live review previews stay in the private full edition.
