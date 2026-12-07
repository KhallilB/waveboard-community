# Lantern Catalog demo

Lantern Catalog is a synthetic Waveboard-native project with four tasks. The
same fixture drives the board and MCP. It runs locally without a remote,
pull requests, or session discovery.

## Start the board

Use a checkout with a built Waveboard CLI and MCP server on your PATH. Run from
the Waveboard repository root to make a standalone copy of the fixture.

```sh
demo_dir=$(mktemp -d)
cp -R test/fixtures/lantern-catalog/. "$demo_dir/"
cd "$demo_dir"
export WAVEBOARD_CONFIGS_DIR="$PWD/configs"
waveboard --config "$WAVEBOARD_CONFIGS_DIR/lantern-catalog.json" --port 14317
```

Open [Lantern Catalog](http://127.0.0.1:14317/board?project=lantern-catalog).
In Work, select **Dependencies** on LANTERN-002 to see that LANTERN-001 is
its prerequisite. The other two ready tasks have no dependencies.

| Task | Board cue |
| --- | --- |
| LANTERN-001 · Define lantern catalog fields | Ready to pick up |
| LANTERN-002 · Publish a sample lantern card | Waits for 1 task |
| LANTERN-003 · Sketch a lantern icon | Ready to pick up |
| LANTERN-004 · Write the catalog introduction | Ready to pick up |

## Ask MCP for ready work

Leave the board running. In a second terminal, change to the same temporary
fixture directory and run:

```sh
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"recommend_next","arguments":{"project":"lantern-catalog","preset":"demo","slots":3}}}' |
  WAVEBOARD_CONFIGS_DIR="$PWD/configs" WAVEBOARD_URL=http://127.0.0.1:14317 waveboard-mcp
```

For an MCP client, launch `waveboard-mcp` from that same fixture directory with
the two environment variables above, then call `recommend_next` with the same
arguments. The expected order is **LANTERN-001**, **LANTERN-003**,
**LANTERN-004**. LANTERN-001 comes first because it unlocks LANTERN-002.

For a demonstration, capture the Work view and the `recommend_next` response.
The integration test `test/demo-fixture.test.mts` checks the four board tasks,
the dependency cue, the recommendation order, and that the sample contains
no project session, pull request, or worktree data.
