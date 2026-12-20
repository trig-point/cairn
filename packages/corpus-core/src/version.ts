/*
 * @cairn/mcp: server + convention version constants, in their own module so
 * the write / update / handoff / propose-topic writers can all share them
 * without importing through write.ts (which would form an import cycle once
 * write.ts depends on propose-topic.ts).
 */

export const SERVER_VERSION = "0.4.0";
/** Tracks `docs/aidb-conventions.md` § MCP staging. Bump when that spec moves. */
export const CONVENTION_VERSION = "2";
