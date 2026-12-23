import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { isResumeSessionId, type AgentSpawnReleaseMessage, type AgentSpawnStuckListMessage, type ServerMessage } from "@cairn/contract";
import { emitCommandRun } from "./command-telemetry.ts";
import { installProgressClock, installWait, type InstallProgress } from "./install-progress.ts";
import { loadLanePlaneEndpoint, openPlaneConnection, type PlaneConnection } from "./setup-plane-client.ts";

export const LANE_STARTS_USAGE = "  cairn lane starts list --machine <node>\n  cairn lane starts clear <attempt-id> --machine <node>";

const START_MANAGEMENT_TIMEOUT_MS = 30_000;
const START_MANAGEMENT_MAX_REPLY_BYTES = 4 * 1024 * 1024;

type Context = Readonly<{
  environment: NodeJS.ProcessEnv;
  signal: AbortSignal;
  progress: InstallProgress;
  print(line: string): void;
  warn(line: string): void;
}>;

type ManagementRequest = AgentSpawnStuckListMessage | AgentSpawnReleaseMessage;

async function requestStartManagement(plane: PlaneConnection, request: ManagementRequest, signal: AbortSignal): Promise<ServerMessage> {
  const fromIndex = plane.history().length;
  plane.send(request);
  const reply = await plane.waitFor(message =>
    "requestId" in message && message.requestId === request.requestId ? message : undefined, signal, fromIndex);
  if (reply.type === "error") throw new Error(reply.message ?? "Plane refused request");
  return reply;
}

async function listStarts(plane: PlaneConnection, nodeId: string, signal: AbortSignal, print: Context["print"]): Promise<void> {
  const reply = await requestStartManagement(plane, { type: "agent.spawn.stuck.list", nodeId, requestId: randomUUID() }, signal);
  if (reply.type !== "agent.spawn.stuck.listed" || reply.nodeId !== nodeId) throw new Error("Invalid start list");
  if (reply.starts.length === 0) print("No unresolved starts");
  for (const start of reply.starts) print(`${start.startAttemptId}  ${start.name}${start.held === true ? "  launch slot is still held" : ""}`);
}

async function clearStart(plane: PlaneConnection, nodeId: string, startAttemptId: string, signal: AbortSignal): Promise<void> {
  const target = { type: "agent.spawn.release", nodeId, startAttemptId, checkPane: true } as const;
  const preview = await requestStartManagement(plane, { ...target, requestId: randomUUID(), confirmed: false }, signal);
  if (preview.type !== "agent.spawn.release.result" || preview.outcome !== "confirm" || preview.confirmationToken === undefined
    || preview.nodeId !== nodeId || preview.startAttemptId !== startAttemptId) throw new Error("Invalid clear preview");
  if (preview.paneVerified !== true) throw new Error("Update Cairn on the host to clear starts");
  const reply = await requestStartManagement(plane, { ...target, requestId: randomUUID(),
    confirmed: true, confirmationToken: preview.confirmationToken }, signal);
  if (reply.type !== "agent.spawn.release.result" || reply.outcome !== "operator-release"
    || reply.nodeId !== nodeId || reply.startAttemptId !== startAttemptId) throw new Error("Clear unconfirmed");
}

function parseStartManagement(args: readonly string[]) {
  const { values: { machine: nodeId }, positionals } =
    parseArgs({ args: [...args], options: { machine: { type: "string" } }, allowPositionals: true, strict: true });
  if (nodeId === undefined || nodeId.trim().length === 0) return undefined;
  const [action, attemptId] = positionals;
  if (action === "list" && positionals.length === 1) return { action, nodeId } as const;
  if (action === "clear" && positionals.length === 2 && isResumeSessionId(attemptId)) return { action, nodeId, attemptId } as const;
  return undefined;
}

async function manageStarts(args: readonly string[], { environment, progress, signal, print, warn }: Context): Promise<number> {
  if (args.length === 1 && args[0] === "--help") { print(LANE_STARTS_USAGE); return 0; }
  let command: ReturnType<typeof parseStartManagement>;
  try { command = parseStartManagement(args); }
  catch (error) { warn(error instanceof Error ? error.message : "Invalid lane starts command"); }
  if (command === undefined) { warn(LANE_STARTS_USAGE); return 2; }
  const { nodeId } = command;

  const deadline = AbortSignal.any([signal, AbortSignal.timeout(START_MANAGEMENT_TIMEOUT_MS)]);
  const wait = { progress, signal: deadline, heartbeat: true };
  const plane = await installWait(wait, "connecting to the plane", installProgressClock, async () => {
    const endpoint = await loadLanePlaneEndpoint(environment, deadline, START_MANAGEMENT_MAX_REPLY_BYTES);
    return openPlaneConnection(endpoint, deadline);
  });
  try {
    if (command.action === "list") {
      await installWait(wait, "listing unresolved starts", installProgressClock, () => listStarts(plane, nodeId, deadline, print));
    } else {
      const { attemptId } = command;
      await installWait(wait, "verifying start pane", installProgressClock, () => clearStart(plane, nodeId, attemptId, deadline));
      print("Start cleared");
    }
    return 0;
  } finally {
    plane.close("terminate");
  }
}

export async function runLaneStartsCommand(args: readonly string[], context: Context): Promise<number> {
  const started = process.hrtime.bigint();
  let exitCode = 1;
  try {
    exitCode = await manageStarts(args, context);
  } catch (error: unknown) {
    context.warn(error instanceof Error ? error.message : "Start management failed");
  } finally {
    await emitCommandRun("lane-starts.ts", started, exitCode, context.environment);
  }
  return exitCode;
}
