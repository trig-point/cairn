import { closeSync, fsyncSync, openSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { OPERATOR_RULES_PATH } from "./approach-view.ts";
import { reviewProcessIdentity } from "./review-admission/admission-host.ts";
import { inspectReviewProcess } from "./review-admission/calibration-processes.ts";
import { readRegularFile, RepoReadFailure, safeResolve } from "./seat-repo-tools.ts";
import { reviewDigest } from "./seat-snapshot.ts";
import {
  discoverSeatTools, isReviewSeatWorkspaceName, REVIEW_SEAT_SLOT, seatToolDependencies, seatToolList,
  type SeatToolDiscovery, VIEW_GROUP_DIRECTORY,
} from "./seat-tools.ts";

function registerWorkerView(root: string, scratch: string): void {
  const round = dirname(scratch);
  if (basename(dirname(round)) !== REVIEW_SEAT_SLOT && !isReviewSeatWorkspaceName(basename(round))) return;
  const pid = process.pid;
  const group = inspectReviewProcess(pid);
  const birth = reviewProcessIdentity(pid);
  if (!group?.live || group.group !== pid || birth === "unknown" || birth === "dead") {
    throw new Error("Review view group unavailable");
  }
  const { body, size } = readRegularFile(safeResolve(root, OPERATOR_RULES_PATH));
  if (Buffer.byteLength(body) !== size) throw new Error("Review operator rules incomplete");
  const registered = join(round, VIEW_GROUP_DIRECTORY);
  const pending = join(registered, `${pid}.pending`);
  const entry = openSync(pending, "wx", 0o600);
  try {
    writeFileSync(entry, JSON.stringify({ pid, birth, operatorRulesDigest: reviewDigest(body) }));
    fsyncSync(entry);
  } finally { closeSync(entry); }
  renameSync(pending, join(registered, `${pid}.json`));
  const directory = openSync(registered, "r");
  try { fsyncSync(directory); } finally { closeSync(directory); }
}

const [path, payload] = process.argv.slice(2);
if (!path) throw new Error("Repository view is required");

const root = realpathSync.native(path);
const { discovery, scratch } = payload === undefined
  ? { discovery: discoverSeatTools(root, undefined), scratch: root }
  : JSON.parse(payload) as { discovery: SeatToolDiscovery; scratch: string };
registerWorkerView(root, scratch);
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
