# MCP Reference

Waveboard includes a zero-dependency stdio JSON-RPC 2.0 MCP server (`./bin/waveboard-mcp` or `./bin/waveboard mcp`). Coding agents read and update the exact same task DAG and traceability docs shown in the browser board.

If a project's local HTTP board is running on loopback, MCP talks to it so open browser tabs refresh immediately over SSE. If the board is offline, MCP reads and writes the repository files directly.

## Client Setup

Build the project first (`npm ci && npm run build`) and register a repository with `./bin/waveboard connect <repo>`. Then add `waveboard` to your MCP client config:

```json
{
  "mcpServers": {
    "waveboard": {
      "command": "/path/to/waveboard-community/bin/waveboard-mcp",
      "args": [],
      "env": {
        "WAVEBOARD_CONFIGS_DIR": "/path/to/your/waveboard-configs"
      }
    }
  }
}
```

Omit `WAVEBOARD_CONFIGS_DIR` to use the default registry at `~/.local/share/waveboard/configs`. You can also set `WAVEBOARD_URL` (default `http://127.0.0.1:4317`) as a fallback loopback URL for projects without an explicit `livePort`.

To smoke-test MCP against the bundled fixture from the repo root:

```bash
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"recommend_next","arguments":{"project":"lantern-catalog","preset":"demo","slots":3}}}' \
  | WAVEBOARD_CONFIGS_DIR="$PWD/test/fixtures/lantern-catalog/configs" ./bin/waveboard-mcp
```

## Compact vs. JSON Output

Every tool accepts an optional `format` parameter handled by [`src/mcp/format.ts`](../src/mcp/format.ts):

| Mode | Behavior | When to use |
| --- | --- | --- |
| `"compact"` (default) | Token-efficient, scannable plain text with IDs, waves, critical-path markers, and key counts. | Day-to-day agent loops where context budget matters. |
| `"json"` | Minified structured JSON containing the complete payload. | Scripts, programmatic parsing, or exact field inspection. |

Structural mutation tools (`relink_deps`, `split_task`, `scaffold_docs`, `sync_docs`) default to dry-run (`apply: false`) so an agent can inspect the planned diff before writing to disk. Task updates support optimistic locking via `expectedRevision`.

## Core MCP Tools (18)

### Board & Discovery (8)

| Tool | Purpose | Key Parameters |
| --- | --- | --- |
| `list_projects` | List registered project slugs, presets, and live loopback board status. | `format` |
| `get_board_summary` | Return milestone counts, critical path, wave breakdown, and lane progress. | `project`, `preset`, `view` (`minimal` \| `standard`), `sinceRevision`, `format` |
| `list_tasks` | Filter tasks by wave, status, readiness, area, vertical, slice, lane, seam, horizon, kind, critical path, or search text. | `project`, `preset`, `wave`, `status` (`open` \| `done` \| `all`), `ready_only`, `critical_path_only`, `area`, `vertical`, `slice`, `lane`, `seam`, `horizon`, `kind`, `readiness`, `search`, `limit`, `view`, `sinceRevision`, `format` |
| `trace_dependencies` | Inspect open blockers, direct dependents, and the pickup path for a task, plus which downstream tasks unlock when it finishes. | `taskId` (required), `selectedTaskId`, `project`, `preset`, `format` |
| `recommend_next` | Pick up to `slots` Wave 1 (`Ready now`) tasks ordered by critical path and unlock count, with at most one task per shared seam. | `project`, `preset`, `slots` (`1`–`12`, default `3`), `stage`, `release`, `horizon`, `exclude_seams`, `format` |
| `audit_graph` | Audit DAG health for cycles, missing dependencies, and backwards stage edges. | `project`, `preset`, `format` |
| `refresh_board` | Refresh the configured Git ref, recompute the DAG and wave plan, and broadcast updates to live browser tabs over SSE. | `project`, `preset`, `format` |
| `export_board_markdown` | Render the open execution plan as clean Markdown grouped by dynamic wave or stage. | `project`, `preset`, `group_by` (`wave` \| `stage`), `format` |

### Tasks (6)

| Tool | Purpose | Key Parameters |
| --- | --- | --- |
| `create_task` | Create `.waveboard/tasks/<ID>.md` with DAG validation. Set `apply: false` to preview ID allocation and wave placement. | `title` (required), `id`, `parent`, `status`, `kind`, `area`, `vertical`, `slice`, `release`, `horizon`, `priority`, `lane`, `seam`, `deps`, `docs`, `evidence`, `ac`, `sections`, `labels`, `aliases`, `apply` (default `true`), `project`, `preset`, `format` |
| `update_task` | Patch an existing task's metadata, dependencies, docs, acceptance criteria, or sections with optional `expectedRevision` locking. | `taskId` (required), `expectedRevision`, `allowScopeChange`, scalar fields, `deps`/`addDeps`/`removeDeps`, `docs`/`addDocs`/`removeDocs`, `ac`/`addAc`/`removeAc`, `evidence`/`addEvidence`/`removeEvidence`, `sections`, `apply` (default `true`), `project`, `preset`, `format` |
| `relink_deps` | Batch-add, remove, or retype (`requires`, `contract`, `verifies`, `soft`) dependency edges with cycle guards. | `changes` (required array of `{ taskId, expectedRevision?, add?, remove?, set? }`), `apply` (default `false`), `project`, `preset`, `format` |
| `split_task` | Split one task into a foundational slice plus sibling tasks, with optional intra-split chaining and downstream rewiring. | `taskId` (required), `slices` (required array, min 2), `chain` (default `true`), `rewireDependents`, `expectedRevision`, `apply` (default `false`), `project`, `preset`, `format` |
| `toggle_check` | Mark one or more `AC-###` acceptance criteria done or undone, with optional typed evidence pointers (`{ class, target }`). | `taskId` (required), `acId` + `done` + `proof` (single) or `checks` (batch), `expectedRevision`, `project`, `preset`, `format` |
| `set_task_note` | Save or append a short progress note displayed on the task card. Pass an empty `note` to clear it. | `taskId` (required), `note` (required), `append` (default `false`), `project`, `format` |

### Docs & Traceability (4)

| Tool | Purpose | Key Parameters |
| --- | --- | --- |
| `scaffold_docs` | Preview or scaffold `waveboard.json`, area charters, verticals, glossary, and `docs/traceability.md`. Preserves edited charters, verticals, and glossary. | `areas` (required), `verticals` (required), `internal`, `force` (default `false`), `emitGraph` (default `false`), `apply` (default `false`), `project`, `preset`, `format` |
| `create_doc` | Create a traceability doc (`charter`, `contract`, `spec`, `slice`, `journey`, `vertical`, `adr`, `guide`) with automatic parent back-linking. | `kind` (required), `id`, `title`, `area`, `vertical`, `journey`, `slice`, `source`, `apply` (default `true`), `project`, `preset`, `format` |
| `check_docs` | Audit traceability rules, broken links, required headings, and derived `Vertical → Journey → Slice` status rules. | `project`, `preset`, `format` |
| `sync_docs` | Regenerate `docs/traceability.md` and `.waveboard/graph.json` from the live doc and task corpus. | `apply` (default `false`), `emitGraph` (default `true`), `project`, `preset`, `format` |

## Read-Only Resources

MCP clients that support `resources/list` and `resources/read` can inspect live state without invoking a tool:

| Resource URI | Contents |
| --- | --- |
| `waveboard://quickstart` | Concise getting-started guide for agents connecting to Waveboard. |
| `waveboard://projects` | Registered project list and live status. |
| `waveboard://project/<slug>/summary` | Compact board summary (counts, waves, critical path). |
| `waveboard://project/<slug>/manifest` | Parsed `waveboard.json` manifest and vocabularies. |
| `waveboard://project/<slug>/task/{id}` | Individual task details, dependencies, and acceptance criteria. |
| `waveboard://project/<slug>/traceability` | Current `Vertical → Journey → Slice → Task` traceability index and status summary. |
