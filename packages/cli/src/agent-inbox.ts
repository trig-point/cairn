import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";

import { agentInboxRequestSchema, type AgentInboxRequestMessage, type AgentInboxResultMessage } from "@cairn/contract";
import { describeConnectCause } from "@cairn/contract/connect-retry";
import { shellCommandLine } from "@cairn/host-service";
import {
  CALLER_PANE_REFUSALS, callerPane, createPaneCheck, loadLanePlaneEndpoint, openPlaneConnection,
  PANE_CHECK_MILLISECONDS, planeConnectFailure, PlaneConnectionError,
} from "@cairn/host-service/plane-client";

import { admissionClock } from "./admission-probe.ts";
import { emitCommandRun } from "./command-telemetry.ts";

export const AGENT_INBOX_USAGE = [
  "  cairn agent inbox read [--box lanes|orchestrators] [--cursor <cursor>] [--json]",
  "  cairn agent inbox ack <id>... [--json]",
].join("\n");

type Operation = AgentInboxRequestMessage["operation"];
type Result = AgentInboxResultMessage["result"];
type Io = Readonly<{
  environment: NodeJS.ProcessEnv;
  print: (text: string) => Promise<void>;
  warn: (line: string) => void;
}>;

function parseInbox(args: readonly string[]) {
  const [action, ...rest] = args;
  const { values, positionals } = parseArgs({ args: rest, strict: true, allowPositionals: true, options: {
    box: { type: "string" }, cursor: { type: "string" }, json: { type: "boolean" },
  } });
  const read = action === "read" && positionals.length === 0;
  const ack = action === "ack" && values.box === undefined && values.cursor === undefined;
  if (!read && !ack) throw new Error("Choose read or ack with its listed arguments");
  const operation = read ? { action, box: values.box, cursor: values.cursor } : { action, ids: positionals };
  const checked = agentInboxRequestSchema.shape.operation.safeParse(operation);
  if (!checked.success) throw new Error("Invalid inbox arguments", { cause: checked.error });
  return { operation: checked.data, json: values.json === true };
}

const HOST_ERROR: Record<Extract<Result, { kind: "error" }>["code"], string> = {
  unauthenticated: "The host could not authenticate this connection",
  unauthorized: "The host refused access to this inbox",
  invalid: "The host rejected the inbox request",
  "not-found": "The host could not find the caller's inbox",
  conflict: "The inbox request conflicts with current host state",
  unavailable: "The inbox is unavailable on the host",
};

function fail(io: Io, code: string, words: string, exit = 5): number {
  io.warn(`cairn agent inbox: [${code}] ${words}`);
  return exit;
}

function format(result: Exclude<Result, { kind: "error" }>, operation: Operation): string {
  if (result.kind === "acked") return result.results.map(({ id, status }) => `${id}: ${status}`).join("\n");
  const entries = result.entries.map(entry => {
    const sender = entry.kind === "message" ? `${entry.senderName} on ${entry.senderMachine}` : "host";
    const urgent = entry.kind === "message" && entry.urgent !== undefined
      ? `Urgent (${entry.urgent.kind}): ${entry.urgent.reason}\n` : "";
    return `[${entry.box}, ${entry.priority}] ${sender} | ${entry.postedAt} | ${entry.id}\n${urgent}${entry.text}`;
  });
  if (entries.length === 0) entries.push("No inbox entries");
  if (result.nextCursor !== undefined && operation.action === "read") {
    const filter = operation.box === undefined ? [] : [`--box=${operation.box}`];
    entries.push(`Next page: ${shellCommandLine(process.platform,
      ["cairn", "agent", "inbox", "read", ...filter, `--cursor=${result.nextCursor}`])}`);
  }
  if (result.hasMore) entries.push("More entries available");
  return entries.join("\n");
}

function transportDetail(error: unknown, signal: AbortSignal): string {
  if (error instanceof PlaneConnectionError && error.connectCause !== undefined) {
    return ` (${describeConnectCause(error.connectCause)})`;
  }
  if (signal.aborted) {
    const validation = error instanceof Error ? /; (\d+ plane frames failed validation)$/u.exec(error.message)?.[1] : undefined;
    return validation === undefined ? " (timed out)" : ` (timed out, ${validation})`;
  }
  return "";
}

async function exchange(io: Io, paneId: string, operation: Operation, json: boolean, signal: AbortSignal): Promise<number> {
  const endpoint = await loadLanePlaneEndpoint(io.environment, signal, 256 * 1024).catch((error: unknown) => {
    io.warn(`cairn agent inbox: [not-configured] Could not load the Cairn connection (${error instanceof Error ? error.name : typeof error})`);
    return undefined;
  });
  if (endpoint === undefined) return 3;
  const plane = await openPlaneConnection(endpoint, signal);
  try {
    const refused = await createPaneCheck(io.environment)(paneId);
    signal.throwIfAborted();
    if (refused !== undefined) {
      if ("cause" in refused) io.warn(`cairn agent inbox: pane not checked: ${refused.cause}`);
      return fail(io, refused.refusal, CALLER_PANE_REFUSALS[refused.refusal], 2);
    }
    const requestId = randomUUID();
    const from = plane.history().length;
    plane.send({ type: "agent.inbox.request", requestId, paneId, operation });
    const reply = await plane.waitFor(message => (message.type === "error" || message.type === "agent.inbox.result")
      && message.requestId === requestId ? message : undefined, signal, from).catch((error: unknown) => {
      if (operation.action === "read") throw error;
      fail(io, "unconfirmed", `The host did not confirm the acknowledgement. Safe to retry${transportDetail(error, signal)}.`, 4);
      return undefined;
    });
    if (reply === undefined) return 4;
    if (reply.type === "error") {
      return reply.code === "unknown-message-type"
        ? fail(io, "host-too-old", "Agent inbox requires an updated peer")
        : fail(io, reply.code, reply.message);
    }
    const { result } = reply;
    if (result.kind === "error") return fail(io, result.code, result.detail ?? HOST_ERROR[result.code], result.code === "not-found" ? 6 : 5);
    if (result.kind !== (operation.action === "read" ? "entries" : "acked")) {
      return fail(io, "invalid-reply", "Unexpected inbox result from the host");
    }
    await io.print(`${json ? JSON.stringify(result) : format(result, operation)}\n`);
    return 0;
  } finally { plane.close("terminate"); }
}

async function runInbox(args: readonly string[], io: Io): Promise<number> {
  if (args.length === 0 || (args.length === 1 && args[0] === "--help")) {
    await io.print(`${AGENT_INBOX_USAGE}\n`);
    return 0;
  }
  let parsed: ReturnType<typeof parseInbox>;
  try { parsed = parseInbox(args); }
  catch (error) { return fail(io, "invalid", `${error instanceof Error ? error.message : String(error)}\n${AGENT_INBOX_USAGE}`, 2); }
  const caller = callerPane(io.environment);
  if ("refusal" in caller) return fail(io, caller.refusal, CALLER_PANE_REFUSALS[caller.refusal], 2);
  const started = admissionClock.now();
  const cancel = admissionClock.schedule(() => {
    io.warn(`cairn agent inbox: Contacting the host (${Math.floor((admissionClock.now() - started) / 1_000)}s)`);
  }, 2_000);
  const signal = AbortSignal.timeout(3_000 + PANE_CHECK_MILLISECONDS);
  try { return await exchange(io, caller.paneId, parsed.operation, parsed.json, signal); }
  catch (error) {
    const code = planeConnectFailure(error);
    const detail = transportDetail(error, signal);
    return code === "refused" ? fail(io, code, `The host refused the connection${detail}`)
      : fail(io, code, `Could not complete the request with the host${detail}`, 4);
  } finally { cancel(); }
}

export async function runAgentInboxCommand(args: readonly string[], io: Io): Promise<number> {
  const started = process.hrtime.bigint();
  let exit = 1;
  try {
    exit = await runInbox(args, io);
    return exit;
  } finally { await emitCommandRun("agent-inbox", started, exit, io.environment); }
}
