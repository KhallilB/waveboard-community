# MCP Reference

Waveboard includes a zero-dependency stdio MCP server (`./bin/waveboard-mcp`) so coding agents read and update the same task board you see in your browser.

When a project's local board is running, MCP routes calls through it so open browser tabs refresh over SSE. When it's offline, MCP reads and writes repo files directly.

## Client setup

Build the repo (`npm ci && npm run build`), register your project with `./bin/waveboard connect <repo>`, and add Waveboard to your MCP client config:

```json
{
  "mcpServers": {
    "waveboard": {
      "command": "/path/to/waveboard-community/bin/waveboard-mcp",
      "args": []
    }
  }
}
```

By default, Waveboard reads project configs from `~/.local/share/waveboard/configs`. Set `WAVEBOARD_CONFIGS_DIR` to override that folder, or `WAVEBOARD_URL` (default `http://127.0.0.1:4317`) as a fallback loopback URL.

Smoke-test the server against the bundled fixture:

```bash
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"recommend_next","arguments":{"project":"lantern-catalog","preset":"demo","slots":3}}}' \
  | WAVEBOARD_CONFIGS_DIR="$PWD/test/fixtures/lantern-catalog/configs" ./bin/waveboard-mcp
```

## Shared defaults

These options apply across most tools (omitted from the tables below to keep them scannable):

- **`format`:** `"compact"` by default (short plain text to save model tokens) or `"json"` (minified structured JSON).
- **`project` / `preset`:** Target a registered project slug or preset. Optional when you only have one project.
- **Dry-run by default:** Structural writes (`relink_deps`, `split_task`, `scaffold_docs`, `sync_docs`) preview changes first—pass `apply: true` to write.
- **Optimistic locking:** Pass `expectedRevision` on task edits so stale writes fail cleanly instead of overwriting newer changes.

## Core MCP tools (18)

### Board and waves (8)

| Tool | What it does | Notable inputs |
| --- | --- | --- |
| `list_projects` | List registered projects, presets, and live board status. | — |
| `get_board_summary` | Return counts, critical path, wave breakdown, and lane progress. | `view` (`minimal` \| `standard`), `sinceRevision` |
| `list_tasks` | Filter tasks by wave, status, readiness, area, vertical, seam, or search text. | `wave`, `status`, `ready_only`, `critical_path_only`, `area`, `seam`, `search`, `limit` |
| `trace_dependencies` | Show a task's blockers, pickup path, and which tasks unlock when it closes. | `taskId` (required), `selectedTaskId` |
| `recommend_next` | Pick ready Wave 1 tasks by critical path and unlock count, at most one per seam. | `slots` (default `3`), `stage`, `release`, `horizon`, `exclude_seams` |
| `audit_graph` | Check for cycles, missing dependency IDs, and backwards stage edges. | — |
| `refresh_board` | Reload the configured Git ref, recompute waves, and broadcast over SSE. | — |
| `export_board_markdown` | Render open work as Markdown grouped by wave or stage. | `group_by` (`wave` \| `stage`) |

### Tasks (6)

| Tool | What it does | Notable inputs |
| --- | --- | --- |
| `create_task` | Create `.waveboard/tasks/<ID>.md` with DAG validation (`apply: false` previews). | `title` (required), `deps`, `ac`, `area`, `vertical`, `slice`, `seam`, `apply` |
| `update_task` | Patch metadata, deps, docs, ACs, or sections on a task. | `taskId` (required), `expectedRevision`, `allowScopeChange`, `addDeps`/`removeDeps`, `addAc` |
| `relink_deps` | Batch-add, remove, or retype dependency edges (`requires`, `contract`, `verifies`, `soft`). | `changes` (required), `apply` (default `false`) |
| `split_task` | Split one task into smaller slices with optional chaining and rewiring. | `taskId` (required), `slices` (required, min 2), `chain`, `rewireDependents`, `apply` |
| `toggle_check` | Mark one or more `AC-###` criteria done/undone with optional proof pointers. | `taskId` (required), `acId` + `done` + `proof` or `checks`, `expectedRevision` |
| `set_task_note` | Save, append, or clear (empty string) the short note on a task card. | `taskId` (required), `note` (required), `append` |

### Docs and traceability (4)

| Tool | What it does | Notable inputs |
| --- | --- | --- |
| `scaffold_docs` | Preview or create `waveboard.json`, charters, verticals, glossary, and traceability index. | `areas` (required), `verticals` (required), `force`, `emitGraph`, `apply` |
| `create_doc` | Create a traceability doc (`charter`, `contract`, `spec`, `slice`, `journey`, `vertical`, `adr`, `guide`) with parent back-links. | `kind` (required), `id`, `title`, `area`, `vertical`, `journey`, `apply` |
| `check_docs` | Audit frontmatter, required headings, cross-references, and status rules. | — |
| `sync_docs` | Regenerate `docs/traceability.md` and `.waveboard/graph.json`. | `emitGraph`, `apply` (default `false`) |

## Read-only resources

MCP clients that support `resources/list` and `resources/read` can inspect live state without calling a tool:

| Resource URI | What it returns |
| --- | --- |
| `waveboard://quickstart` | Short getting-started guide for agents. |
| `waveboard://projects` | Registered project list and live status. |
| `waveboard://project/<slug>/summary` | Compact board summary (counts, waves, critical path). |
| `waveboard://project/<slug>/manifest` | Parsed `waveboard.json` manifest and vocabularies. |
| `waveboard://project/<slug>/task/{id}` | Single task's metadata, dependencies, and acceptance criteria. |
| `waveboard://project/<slug>/traceability` | Current `Vertical → Journey → Slice → Task` traceability index. |
