import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";

import { agentInboxRequestSchema, agentPreviousConversationRequestSchema, type AgentInboxRequestMessage, type AgentInboxResultMessage, type AgentPreviousConversationResultMessage, type ErrorMessage, type FleetAgentsResultMessage, type PromptSender } from "@cairn/contract";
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
type Request = Operation | Readonly<{ action: "list" }>;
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

function fail(io: Io, code: string, words: string, exit = 5, list = false): number {
  io.warn(`cairn agent ${list ? "list" : "inbox"}: [${code}] ${words}`);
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

function formatFleet(result: Extract<FleetAgentsResultMessage["result"], { kind: "fleet" }>): string {
  const known = (value: string | number | null) => value === null ? "not known" : String(value);
  const lines = result.agents.map(agent => agent.detail === "summary"
    ? `${agent.machine} | ${agent.name} | orchestrator | ${known(agent.state)} | lanes: ${known(agent.laneCount)} | machines: ${agent.laneMachines === null ? "not known" : agent.laneMachines.length === 0 ? "none" : agent.laneMachines.join(", ")}`
    : `${agent.machine} | ${agent.name} | ${agent.role} | parent: ${formatParent(agent.parent)} | ${known(agent.state)} | seconds: ${known(agent.stateSeconds)} | ticket: ${known(agent.ticket)} | unread: ${known(agent.unread)} | model: ${known(agent.model)} | provider: ${known(agent.provider)}`);
  for (const machine of result.disconnected ?? []) lines.push(`${machine} | not connected`);
  for (const machine of result.unknownMachines ?? []) lines.push(`${machine} | not known`);
  if (result.unplaced === null && result.disconnected !== null) lines.push("Agents not placed: not known");
  if (result.unplaced !== null && result.unplaced > 0) lines.push(`Agents not placed: ${String(result.unplaced)}`);
  return lines.join("\n");
}

function formatParent(parent: Extract<Extract<FleetAgentsResultMessage["result"], { kind: "fleet" }>["agents"][number], { detail: "full" }>["parent"]): string {
  switch (parent.kind) {
    case "named": return parent.name;
    case "none": return "none";
    case "unknown": return "not known";
  }
}

async function printReply(io: Io, reply: ErrorMessage | AgentInboxResultMessage | FleetAgentsResultMessage, operation: Request, json: boolean): Promise<number> {
  const list = operation.action === "list";
  if (reply.type === "error") {
    return reply.code === "unknown-message-type"
      ? fail(io, "host-too-old", list ? "Agent list requires an updated peer" : "Agent inbox requires an updated peer", 5, list)
      : fail(io, reply.code, reply.message, 5, list);
  }
  if (operation.action === "list") {
    if (reply.type !== "fleet-agents-result") return fail(io, "invalid-reply", "Unexpected result from the host", 5, true);
    if (reply.result.kind === "error") return fail(io, "refused", reply.result.detail, 5, true);
    await io.print(`${json ? JSON.stringify(reply.result) : formatFleet(reply.result)}\n`);
    return 0;
  }
  if (reply.type !== "agent.inbox.result") return fail(io, "invalid-reply", "Unexpected inbox result from the host");
  const { result } = reply;
  if (result.kind === "error") return fail(io, result.code, result.detail ?? HOST_ERROR[result.code], result.code === "not-found" ? 6 : 5);
  if (result.kind !== (operation.action === "read" ? "entries" : "acked")) return fail(io, "invalid-reply", "Unexpected inbox result from the host");
  await io.print(`${json ? JSON.stringify(result) : format(result, operation)}\n`);
  return 0;
}

async function exchange(io: Io, paneId: string, operation: Request, json: boolean, signal: AbortSignal): Promise<number> {
  const list = operation.action === "list";
  const endpoint = await loadLanePlaneEndpoint(io.environment, signal, 256 * 1024).catch((error: unknown) => {
    io.warn(`cairn agent ${list ? "list" : "inbox"}: [not-configured] Could not load the Cairn connection (${error instanceof Error ? error.name : typeof error})`);
    return undefined;
  });
  if (endpoint === undefined) return 3;
  const plane = await openPlaneConnection(endpoint, signal);
  try {
    const refused = await createPaneCheck(io.environment)(paneId);
    signal.throwIfAborted();
    if (refused !== undefined) {
      if ("cause" in refused) io.warn(`cairn agent ${list ? "list" : "inbox"}: pane not checked: ${refused.cause}`);
      return fail(io, refused.refusal, CALLER_PANE_REFUSALS[refused.refusal], 2, list);
    }
    const requestId = randomUUID();
    const from = plane.history().length;
    plane.send(list ? { type: "fleet-agents-request", requestId, paneId } : { type: "agent.inbox.request", requestId, paneId, operation });
    const reply = await plane.waitFor(message => (message.type === "error" || message.type === "agent.inbox.result" || message.type === "fleet-agents-result")
      && message.requestId === requestId ? message : undefined, signal, from).catch((error: unknown) => {
      if (operation.action !== "ack") throw error;
      fail(io, "unconfirmed", `The host did not confirm the acknowledgement. Safe to retry${transportDetail(error, signal)}.`, 4);
      return undefined;
    });
    if (reply === undefined) return 4;
    return await printReply(io, reply, operation, json);
  } finally { plane.close("terminate"); }
}

async function runInbox(args: readonly string[], io: Io, list = false): Promise<number> {
  if ((!list && args.length === 0) || (args.length === 1 && args[0] === "--help")) {
    await io.print(`${list ? "  cairn agent list [--json]" : AGENT_INBOX_USAGE}\n`);
    return 0;
  }
  let parsed: { operation: Request; json: boolean };
  try {
    if (list) {
      const { values } = parseArgs({ args, strict: true, options: { json: { type: "boolean" } } });
      parsed = { operation: { action: "list" }, json: values.json === true };
    } else parsed = parseInbox(args);
  } catch (error) { return fail(io, "invalid", `${error instanceof Error ? error.message : String(error)}\n${list ? "  cairn agent list [--json]" : AGENT_INBOX_USAGE}`, 2, list); }
  const caller = callerPane(io.environment);
  if ("refusal" in caller) return fail(io, caller.refusal, CALLER_PANE_REFUSALS[caller.refusal], 2, list);
  const started = admissionClock.now();
  const cancel = admissionClock.schedule(() => {
    io.warn(`cairn agent ${list ? "list" : "inbox"}: Contacting the host (${Math.floor((admissionClock.now() - started) / 1_000)}s)`);
  }, 2_000);
  const signal = AbortSignal.timeout(3_000 + PANE_CHECK_MILLISECONDS);
  try { return await exchange(io, caller.paneId, parsed.operation, parsed.json, signal); }
  catch (error) {
    const code = planeConnectFailure(error);
    const detail = transportDetail(error, signal);
    return code === "refused" ? fail(io, code, `The host refused the connection${detail}`, 5, list)
      : fail(io, code, `Could not complete the request with the host${detail}`, 4, list);
  } finally { cancel(); }
}

export async function runAgentListCommand(args: readonly string[], io: Io): Promise<number> {
  const started = process.hrtime.bigint();
  let exit = 1;
  try { exit = await runInbox(args, io, true); return exit; }
  finally { await emitCommandRun("agent-list", started, exit, io.environment); }
}

export async function runAgentInboxCommand(args: readonly string[], io: Io): Promise<number> {
  const started = process.hrtime.bigint();
  let exit = 1;
  try {
    exit = await runInbox(args, io);
    return exit;
  } finally { await emitCommandRun("agent-inbox", started, exit, io.environment); }
}

const PREVIOUS_USAGE = "  cairn agent previous-conversation [--cursor <cursor>] [--json]";
const failPrevious = (io: Io, code: string, words: string, exit = 5): number => { io.warn(`cairn agent previous-conversation: [${code}] ${words}`); return exit; };

function formatSender(sender: PromptSender | undefined): string {
  if (sender === undefined) return "you";
  if (sender.kind === "operator") return sender.via === "ask" ? "operator (ask)" : "operator";
  const named = `${sender.relation ? `${sender.relation} ` : ""}${sender.kind}${sender.name ? `: ${sender.name}` : ""}`;
  return sender.machine ? `${named} on ${sender.machine}` : named;
}

function formatPreviousItem(item: Extract<AgentPreviousConversationResultMessage["result"], { kind: "page" }>["items"][number]): string {
  if (item.kind === "divider") return `--- ${item.reason} ---`;
  const clipped = item.clip.clipped ? " (clipped)" : "";
  if (item.kind === "tool") return `[tool: ${item.toolName}]${item.inputSummary ? ` ${item.inputSummary}` : ""}${item.failed ? " (failed)" : ""}${clipped}\n${item.text ?? "(running)"}`;
  return `[${item.kind === "you" ? formatSender(item.sender) : item.kind}]${item.recordedAt ? ` ${item.recordedAt}` : ""}${clipped}\n${item.text}`;
}

function formatPrevious(result: Extract<AgentPreviousConversationResultMessage["result"], { kind: "page" }>): string {
  return [...result.items.map(formatPreviousItem), result.reachedEnd ? "End of previous conversation reached." : `Next page: ${shellCommandLine(process.platform, ["cairn", "agent", "previous-conversation", `--cursor=${result.cursor}`])}`].join("\n");
}

function parsePrevious(args: readonly string[]): { cursor?: string; json: boolean } {
  const { values } = parseArgs({ args, strict: true, options: { cursor: { type: "string" }, json: { type: "boolean" } } });
  const checked = agentPreviousConversationRequestSchema.pick({ cursor: true }).safeParse({ cursor: values.cursor });
  if (!checked.success) throw new Error("Invalid previous-conversation arguments", { cause: checked.error });
  return { ...(checked.data.cursor === undefined ? {} : { cursor: checked.data.cursor }), json: values.json === true };
}

async function exchangePrevious(io: Io, paneId: string, parsed: { cursor?: string; json: boolean }, signal: AbortSignal): Promise<number> {
  const endpoint = await loadLanePlaneEndpoint(io.environment, signal, 256 * 1024).catch((error: unknown) => { failPrevious(io, "not-configured", `Could not load the Cairn connection (${error instanceof Error ? error.name : typeof error})`, 3); return undefined; });
  if (endpoint === undefined) return 3;
  const plane = await openPlaneConnection(endpoint, signal);
  try {
    const refused = await createPaneCheck(io.environment)(paneId);
    signal.throwIfAborted();
    if (refused !== undefined) { if ("cause" in refused) io.warn(`cairn agent previous-conversation: pane not checked: ${refused.cause}`); return failPrevious(io, refused.refusal, CALLER_PANE_REFUSALS[refused.refusal], 2); }
    const requestId = randomUUID(), from = plane.history().length;
    plane.send({ type: "agent.previous-conversation.request", requestId, paneId, ...(parsed.cursor === undefined ? {} : { cursor: parsed.cursor }) });
    const reply = await plane.waitFor(message => (message.type === "error" || message.type === "agent.previous-conversation.result") && message.requestId === requestId ? message : undefined, signal, from);
    if (reply.type === "error") return failPrevious(io, reply.code === "unknown-message-type" ? "host-too-old" : reply.code, reply.code === "unknown-message-type" ? "Previous conversation requires an updated peer" : reply.message);
    if (reply.type !== "agent.previous-conversation.result") return failPrevious(io, "invalid-reply", "Unexpected result from the host");
    if (reply.result.kind === "error") return failPrevious(io, reply.result.code, reply.result.detail, reply.result.code === "not-found" ? 6 : 5);
    await io.print(`${parsed.json ? JSON.stringify(reply.result) : formatPrevious(reply.result)}\n`);
    return 0;
  } finally { plane.close("terminate"); }
}

async function runPrevious(args: readonly string[], io: Io): Promise<number> {
  if (args.length === 1 && args[0] === "--help") { await io.print(`${PREVIOUS_USAGE}\n`); return 0; }
  let parsed: { cursor?: string; json: boolean };
  try { parsed = parsePrevious(args); } catch (error) { return failPrevious(io, "invalid", `${error instanceof Error ? error.message : String(error)}\n${PREVIOUS_USAGE}`, 2); }
  const caller = callerPane(io.environment);
  if ("refusal" in caller) return failPrevious(io, caller.refusal, CALLER_PANE_REFUSALS[caller.refusal], 2);
  const started = admissionClock.now(), signal = AbortSignal.timeout(20_000 + PANE_CHECK_MILLISECONDS);
  const cancel = admissionClock.schedule(() => io.warn(`cairn agent previous-conversation: Contacting the host (${Math.floor((admissionClock.now() - started) / 1_000)}s)`), 2_000);
  try { return await exchangePrevious(io, caller.paneId, parsed, signal); }
  catch (error) { const code = planeConnectFailure(error), detail = transportDetail(error, signal); return failPrevious(io, code, code === "refused" ? `The host refused the connection${detail}` : `Could not complete the request with the host${detail}`, code === "refused" ? 5 : 4); }
  finally { cancel(); }
}

export async function runAgentPreviousConversationCommand(args: readonly string[], io: Io): Promise<number> {
  const started = process.hrtime.bigint(); let exit = 1;
  try { return exit = await runPrevious(args, io); } finally { await emitCommandRun("agent-previous-conversation", started, exit, io.environment); }
}
