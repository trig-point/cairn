import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { AGENT_COMMANDS, AGENT_COMMAND_NOT_LISTED, AGENT_COMMAND_REQUEST_MILLISECONDS, type AgentCommandName } from "@cairn/contract";
import { installProgressClock, installWait } from "./install-progress.ts";
import { LANE_EXIT, messageOf, type LaneCommandRuntime } from "./lane-target.ts";
import { findNamedParent, readFleetRoster } from "./managed-lane-start.ts";
import { awaitFeedSnapshot } from "./plane-feed-snapshot.ts";

export const AGENT_COMMAND_USAGE = "  cairn agent command <agent> reconnect-tools [--machine <node>] [--send-id <id>]\n"
  + "  Runs one approved command in another agent's session.\n"
  + "  Exit: 0 done, 1 refused and nothing typed, 2 usage, 4 not confirmed: do not send it again.";

type Command = Readonly<{ agent: string; command: AgentCommandName; machine: string | undefined; sendId: string | undefined }>;

function parseCommand(args: readonly string[]): Command {
  const { positionals, values } = parseArgs({ args: [...args], allowPositionals: true, strict: true,
    options: { machine: { type: "string" }, "send-id": { type: "string" } } });
  const [agent, command] = positionals;
  if (positionals.length !== 2 || !agent || !Object.hasOwn(AGENT_COMMANDS, command!) || values.machine?.trim() === "") {
    throw new Error("invalid agent command");
  }
  return { agent, command: command as AgentCommandName, machine: values.machine, sendId: values["send-id"] };
}

function notFound(outcome: string, agent: string, machine: string): string {
  if (outcome === "ambiguous") return `more than one agent is named ${agent} on ${machine}`;
  if (outcome === "feed-unavailable") return `${machine} is not reporting its agents`;
  return outcome === "unknown-machine" ? `the plane knows no machine ${machine}` : `no agent is named ${agent} on ${machine}`;
}

/** Nothing went to the host. With a send ID an earlier send may have typed, so only the host may say "refused". */
function unsent(sendId: string | undefined, line: string, why: string, runtime: LaneCommandRuntime): number {
  if (sendId === undefined) {
    runtime.warn(line);
    return LANE_EXIT.refused;
  }
  runtime.print(`not-confirmed: ${why} (send ID ${sendId})`);
  return LANE_EXIT.unconfirmed;
}

async function send(command: Command, pane: string, runtime: LaneCommandRuntime): Promise<number> {
  const budget = AbortSignal.timeout(AGENT_COMMAND_REQUEST_MILLISECONDS);
  const signal = runtime.signal === undefined ? budget : AbortSignal.any([runtime.signal, budget]);
  const progress = { ...runtime, elapsed: true };
  const { plane, nodeId } = await installWait(progress, "connecting to the plane", installProgressClock,
    () => runtime.connect(signal, line => { runtime.warn(line); }));
  try {
    await installWait(progress, "reading the agent list", installProgressClock, () => awaitFeedSnapshot(plane,
      { feedId: `agent-command-feed-${randomUUID()}`, fenceId: `agent-command-fence-${randomUUID()}`, nodeId, signal }));
    const roster = readFleetRoster(plane.history(), nodeId);
    const found = findNamedParent(roster, command.agent, [command.machine ?? nodeId]);
    // A repeat is asked of the host even when the agent is no longer listed: it holds the first answer.
    const target = found.outcome === "found" ? found.parent
      : command.sendId === undefined ? undefined : { nodeId: command.machine ?? nodeId, occurrenceId: AGENT_COMMAND_NOT_LISTED };
    if (target === undefined) {
      const why = notFound(found.outcome, command.agent, command.machine ?? nodeId);
      return unsent(command.sendId, `cairn: refused: ${why}; nothing typed`, why, runtime);
    }
    const requestId = command.sendId ?? `agent-command-${randomUUID()}`;
    const start = plane.history().length;
    try {
      plane.send({ type: "agent.command.request", requestId, nodeId: target.nodeId, occurrenceId: target.occurrenceId,
        command: command.command, senderRef: { kind: "pane", value: pane } });
      const reply = await installWait(progress, "waiting for the command", installProgressClock,
        () => plane.waitFor(message => (message.type === "error" || message.type === "agent.command.result")
          && message.requestId === requestId ? message : undefined, signal, start));
      if (reply.type === "error") {
        const old = reply.code === "unknown-message-type" || reply.fieldPath === "type";
        return unsent(command.sendId, old ? "cairn: update Cairn on the host; nothing typed" : `cairn: refused (${reply.code}): ${reply.message}; nothing typed`,
          old ? "update Cairn on the host" : `${reply.code}: ${reply.message}`, runtime);
      }
      runtime.print(`${reply.outcome}${reply.reason === undefined ? "" : `: ${reply.reason}`} (send ID ${requestId})`);
      return reply.outcome === "done" ? LANE_EXIT.done : reply.outcome === "refused" ? LANE_EXIT.refused : LANE_EXIT.unconfirmed;
    } catch (error) {
      // The request may have reached the host, so this is never "failed".
      runtime.print(`not-confirmed: ${messageOf(error)} (send ID ${requestId})`);
      return LANE_EXIT.unconfirmed;
    }
  } finally { plane.close(); }
}

export async function runAgentCommandCommand(args: readonly string[], runtime: LaneCommandRuntime): Promise<number> {
  if (args.length === 1 && args[0] === "--help") {
    runtime.print(AGENT_COMMAND_USAGE);
    return LANE_EXIT.done;
  }
  let command: Command;
  try { command = parseCommand(args); }
  catch (error) {
    runtime.warn(`cairn: ${messageOf(error)}\n${AGENT_COMMAND_USAGE}`);
    return LANE_EXIT.usage;
  }
  const pane = runtime.environment.HERDR_PANE_ID;
  if (!pane) {
    const why = "run this from an agent's Herdr pane";
    return unsent(command.sendId, `cairn: refused: ${why}; nothing typed`, why, runtime);
  }
  try { return await send(command, pane, runtime); }
  catch (error) {
    return unsent(command.sendId, `cairn: agent command failed before anything was sent: ${messageOf(error)}`, messageOf(error), runtime);
  }
}
