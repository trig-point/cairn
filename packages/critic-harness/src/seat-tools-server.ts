import { realpathSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { RepoReadFailure } from "./seat-repo-tools.ts";
import {
  discoverSeatTools, seatToolDependencies, seatToolList,
  type SeatToolDiscovery,
} from "./seat-tools.ts";

const [path, payload] = process.argv.slice(2);
if (!path) throw new Error("Repository view is required");

const root = realpathSync.native(path);
const { discovery, scratch } = payload === undefined
  ? { discovery: discoverSeatTools(root, undefined), scratch: root }
  : JSON.parse(payload) as { discovery: SeatToolDiscovery; scratch: string };
const stopped = new AbortController();
const dependencies = seatToolDependencies(discovery, scratch, stopped.signal, scratch, true);
const runtime = dependencies.buildToolRuntime(root, false);
const offered = seatToolList(discovery, false);
const offeredNames = new Set(offered.map(({ function: tool }) => tool.name));

const server = new Server({ name: "committed-view", version: "1" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: offered.map(({ function: tool }) => ({
  name: tool.name, description: tool.description, inputSchema: tool.parameters, annotations: { readOnlyHint: true },
})) }));
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  if (!offeredNames.has(params.name)) return { isError: true, content: [{ type: "text", text: "ERROR: tool not offered" }] };
  try {
    return { content: [{ type: "text", text: await runtime.run(params.name, params.arguments ?? {}) }] };
  } catch (error) {
    if (!(error instanceof RepoReadFailure)) throw error;
    return { isError: true, content: [{ type: "text", text: `ERROR: ${error.message}` }] };
  }
});

let closing = false;
function shutdown(): void {
  if (closing) return;
  closing = true;
  stopped.abort();
  runtime.close();
  void dependencies.closeSemantic().finally(() => process.exit(0));
}
server.onclose = shutdown;
process.stdin.once("end", shutdown);
await server.connect(new StdioServerTransport());
