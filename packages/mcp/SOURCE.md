# Source

Imported the MCP server host and bundle utilities from a standalone knowledge-base application at `0e66c913eadfa160e070d8ed31cc5b093e206fe0`, `apps/mcp`, on 2026-09-23 (CAI-1903, spec task 5.15).

## What came along

`src/server.ts`, `bundle-staleness`, `build.mjs`, `build/bundle-identity` and their tests.

## What changed on import

- The host registers 18 corpus tools. `@cairn/mcp-review` and `@cairn/mcp-research` stay in the source application (CAI-1895).
- `src/forward/` sends member document writes and `knowledge_record` calls through the connector's corpus relay.

## What was left out

`check-relocated-em-dashes.mts`, a branch tool for splitting the source application; the research and review registration; and the Stryker config.
