export const CLI_USAGE = `waveboard — local-first, Git-backed task DAG, auto-wave scheduler, and MCP server

Usage:
  waveboard [--repo <dir> | --config <file> | --plan <file>] [--port 4317]
  waveboard up [slug]                     Start connected board(s) in the background
  waveboard down [slug]                   Stop connected board(s)
  waveboard status [slug] [--all]         Show connected boards and loopback URLs
  waveboard connect [repo] [--slug <id>] [--port <n>] [--ref <ref>]
  waveboard open [slug]                   Open a board in the browser
  waveboard restart [slug]                Restart running board(s)
  waveboard logs <slug> [--lines 50] [--follow]

Scaffolding:
  waveboard init --repo <dir> --areas <a,b> --verticals <v1,v2> [--apply | --dry-run]
  waveboard init --out <config.json> [--repo <dir>] [--project <name>] [--port 4317]

Tasks & Waves:
  waveboard task create "<title>" [--dep <ID>] [--ac "<text>"] [--area <a>] [--seam <s>]
  waveboard task list [--status <s>] [--area <a>] [--ready] [--json]
  waveboard task show <ID> [--json]
  waveboard task edit <ID> [--status <s>] [--title "<t>"] [--add-dep <ID>] [--remove-dep <ID>]
  waveboard task relink <ID> [--add-dep <ID>] [--add-contract <ID>] [--remove-dep <ID>] [--apply]
  waveboard task split <ID> (--into "<t1>" --into "<t2>" | --spec <file>) [--apply]
  waveboard task ac <ID> <AC-ID> (--done | --undone) [--evidence <class:target>]
  waveboard task check [ID] [--all] [--strict] [--allow-blocked-drafts] [--json]
  waveboard waves [--repo <dir>] [--vertical <v>] [--json]

Docs & Traceability:
  waveboard docs scaffold --areas <a,b> --verticals <v1,v2> [--apply | --dry-run]
  waveboard docs create <kind> <id> [--title "<t>"] [--area <a>] [--vertical <v>] [--journey <j>]
  waveboard docs check [--repo <dir>] [--json]
  waveboard docs sync [--apply | --dry-run] [--emit-graph] [--json]

Export & MCP:
  waveboard export (--repo <dir> | --config <file> | --plan <file>) --out <file.html> [--preset <id>] [--isolated]
  waveboard mcp [--profile worker|planner|full] [--repo <dir>]

Options:
  --help, -h       Show this help message
  --version, -v    Show Waveboard version
  --json           Output machine-readable JSON where supported
`;
