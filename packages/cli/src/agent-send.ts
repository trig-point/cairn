import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { AGENT_COMMAND_REQUEST_MILLISECONDS, DIRECTOR_INBOX_MAX_WAKE_PROBLEM_CHARS,
  checkAgentMessageText, formatAgentMessageAnswer, formatAgentSendCommand, liveFaultSchema,
  type AgentMessageAnswer, type AgentMessageRequestMessage, type AgentMessageResultMessage, type LiveFault } from "@cairn/contract";
import { quotePowerShell } from "@cairn/host-service";
import { CALLER_PANE_REFUSALS, callerPane, createPaneCheck, type PaneCheck } from "@cairn/host-service/plane-client";

import { BODY_BYTE_LIMIT, bodyTooLarge, readBody } from "./body-file.ts";
import { installProgressClock, installWait } from "./install-progress.ts";
import { LANE_EXIT, messageOf, type LaneCommandRuntime } from "./lane-target.ts";

const URGENT_FLAGS = `--urgent ${liveFaultSchema.shape.kind.value} --reason`;
const URGENT_USAGE = `[${URGENT_FLAGS} <one line>]`;
export const AGENT_SEND_USAGE = `  cairn agent send <agent> --file <path | -> [--machine <node>] [--question] [--id <uuid>] ${URGENT_USAGE}\n`
  + `  cairn agent send --parent --file <path | -> [--question] [--id <uuid>] ${URGENT_USAGE}\n`
  + "  Sends a message to another agent and says whether it arrived.\n"
  + `  Urgent reason: up to ${DIRECTOR_INBOX_MAX_WAKE_PROBLEM_CHARS} characters.\n`
  + "  Exit: 0 delivered, 1 refused and nothing typed, 2 usage, 3 pending: do not send it again, 4 not confirmed: repeat only with the same --id.";

const PENDING = 3;
const EXIT: Record<AgentMessageResultMessage["outcome"], number> = { delivered: LANE_EXIT.done, refused: LANE_EXIT.refused, pending: PENDING, "not-confirmed": LANE_EXIT.unconfirmed };

type AgentSendRuntime = LaneCommandRuntime & Readonly<{ stdin: AsyncIterable<string | Buffer>; checkPane?: PaneCheck; platform?: NodeJS.Platform }>;
/** `repeat`: an earlier send of this ID may have typed, so only the host may answer "refused". */
type AgentSendRequest = Readonly<{ id: string; agent?: string | undefined; machine?: string | undefined;
  question: boolean; text: string; repeat: boolean; urgent?: LiveFault | undefined }>;
type AgentSendAnswer = AgentMessageAnswer;

/** Asks the host to send. An absent `agent` means the parent. Prints nothing but the connection's own wait lines. */
async function requestAgentMessage(request: AgentSendRequest, runtime: AgentSendRuntime): Promise<AgentSendAnswer> {
  const unsent = (reason: string): AgentSendAnswer => ({ outcome: request.repeat ? "not-confirmed" : "refused", reason, unsearched: [] });
  const caller = callerPane(runtime.environment);
  if ("refusal" in caller) return unsent(CALLER_PANE_REFUSALS[caller.refusal]);
  const budget = AbortSignal.timeout(AGENT_COMMAND_REQUEST_MILLISECONDS);
  const signal = runtime.signal === undefined ? budget : AbortSignal.any([runtime.signal, budget]);
  const progress = { ...runtime, elapsed: true };
  let sent = false;
  let close: (() => void) | undefined;
  try {
    const { plane } = await installWait(progress, "connecting to the plane", installProgressClock,
      () => runtime.connect(signal, line => { runtime.warn(line); }));
    close = () => { plane.close(); };
    // Last before the send, because the pane can change hands while the connection opens.
    const refused = await installWait(progress, "checking your pane", installProgressClock,
      () => (runtime.checkPane ?? createPaneCheck(runtime.environment))(caller.paneId));
    signal.throwIfAborted();
    if (refused !== undefined) return unsent(CALLER_PANE_REFUSALS[refused.refusal]);
    const message: AgentMessageRequestMessage = { type: "agent.message.request", requestId: request.id, question: request.question,
      ...(request.agent === undefined ? { parent: true } : { agent: request.agent }),
      ...(request.machine === undefined ? {} : { machine: request.machine }),
      ...(request.urgent === undefined ? {} : { urgent: request.urgent }),
      text: request.text, senderRef: { kind: "pane", value: caller.paneId } };
    const from = plane.history().length;
    sent = true;
    plane.send(message);
    const reply = await installWait(progress, "waiting for the host", installProgressClock,
      () => plane.waitFor(found => (found.type === "error" || found.type === "agent.message.result")
        && found.requestId === request.id ? found : undefined, signal, from));
    if (reply.type !== "error") return reply;
    const reason = `${reply.code}: ${reply.message}`;
    if (reply.code === "internal") return { outcome: "not-confirmed", reason, unsearched: [] };
    return unsent(reply.code === "unknown-message-type" || reply.fieldPath === "type" ? "update Cairn on the host" : reason);
  } catch (error: unknown) {
    return sent ? { outcome: "not-confirmed", reason: messageOf(error), unsearched: [] } : unsent(messageOf(error));
  } finally { close?.(); }
}

function line(answer: AgentSendAnswer, request: Omit<AgentSendRequest, "text">, file: string, platform: NodeJS.Platform): string {
  if (platform === "win32" && request.urgent !== undefined && /['"%&|<>^\u2018\u2019\u201A\u201B]|\\$/u.test(request.urgent.reason)) {
    const repeat = `Repeat with the same file, reason and --id ${request.id}.`;
    return formatAgentMessageAnswer(answer, request, { pending: repeat, notConfirmed: repeat });
  }
  const again = formatAgentSendCommand(request, file, platform === "win32" ? quotePowerShell : undefined);
  const repeat = file === "-" ? `With the same text on stdin: ${again}` : again;
  return formatAgentMessageAnswer(answer, request, {
    pending: `To see where it stands: ${repeat}`,
    notConfirmed: `Repeat only the same text with this ID: ${repeat}`,
  });
}

type Command = Readonly<{ agent: string | undefined; machine: string | undefined; question: boolean; file: string;
  id: string | undefined; urgent?: LiveFault }>;

export function parseAgentSendCommand(args: readonly string[]): Command {
  const { positionals, values } = parseArgs({ args: [...args], allowPositionals: true, strict: true, options: {
    parent: { type: "boolean" }, question: { type: "boolean" }, file: { type: "string" }, machine: { type: "string" }, id: { type: "string" },
    urgent: { type: "string" }, reason: { type: "string" } } });
  const [agent] = positionals;
  const named = values.parent === true ? positionals.length === 0 && values.machine === undefined
    : positionals.length === 1 && agent !== "" && values.machine?.trim() !== "";
  if (!named || !values.file || values.id?.trim() === "") throw new Error("invalid agent send");
  const command = { agent, machine: values.machine, question: values.question === true, file: values.file, id: values.id };
  if (values.urgent === undefined && values.reason === undefined) return command;
  const urgent = liveFaultSchema.safeParse({ kind: values.urgent, reason: values.reason });
  if (!urgent.success) {
    throw new Error(`Use ${URGENT_FLAGS} with a valid one-line reason up to ${DIRECTOR_INBOX_MAX_WAKE_PROBLEM_CHARS} characters`, { cause: urgent.error });
  }
  return { ...command, urgent: urgent.data };
}

async function readText(file: string, stdin: AsyncIterable<string | Buffer>): Promise<string> {
  if (file !== "-") return await readBody(file, "Text");
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of stdin) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += bytes.length;
    if (length > BODY_BYTE_LIMIT) throw bodyTooLarge("Text");
    if (bytes.length > 0) chunks.push(bytes);
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, length));
}

export async function runAgentSendCommand(args: readonly string[], runtime: AgentSendRuntime): Promise<number> {
  if (args.length === 1 && args[0] === "--help") {
    runtime.print(AGENT_SEND_USAGE);
    return LANE_EXIT.done;
  }
  let command: Command;
  try { command = parseAgentSendCommand(args); }
  catch (error: unknown) {
    runtime.warn(`cairn: ${messageOf(error)}\n${AGENT_SEND_USAGE}`);
    return LANE_EXIT.usage;
  }
  const request = { ...command, id: command.id ?? randomUUID(), repeat: command.id !== undefined };
  const platform = runtime.platform ?? process.platform;
  let text: string;
  try {
    text = command.file === "-"
      ? await installWait({ ...runtime, elapsed: true, heartbeat: true }, "reading message from stdin", installProgressClock,
        () => readText(command.file, runtime.stdin))
      : await readText(command.file, runtime.stdin);
  } catch (error: unknown) {
    // Reading failed before the request could be sent.
    const reason = error instanceof TypeError ? "the text is not valid UTF-8" : messageOf(error);
    const answer: AgentSendAnswer = { outcome: request.repeat ? "not-confirmed" : "refused", reason, unsearched: [] };
    runtime.print(line(answer, request, command.file, platform));
    return EXIT[answer.outcome];
  }
  const checked = checkAgentMessageText(text);
  let answer: AgentSendAnswer;
  if (checked.ok) {
    // Print the ID before sending so it is available if the command exits early.
    runtime.print(`message ID ${request.id}`);
    answer = await requestAgentMessage({ ...request, text }, runtime);
  } else answer = { outcome: request.repeat ? "not-confirmed" : "refused", reason: checked.reason, unsearched: [] };
  runtime.print(line(answer, request, command.file, platform));
  return EXIT[answer.outcome];
}
