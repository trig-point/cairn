import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { AGENT_RESTARTS_REQUEST_MILLISECONDS, type AgentRestartsResultMessage } from "@cairn/contract";
import { emitCommandRun } from "./command-telemetry.ts";
import { installProgressClock, installWait } from "./install-progress.ts";
import { LANE_EXIT, messageOf, type LaneCommandRuntime } from "./lane-target.ts";

export const LANE_NOT_BACK_USAGE = "  cairn lane not-back [--machine <node> | --all]\n"
  + "  cairn lane not-back dismiss <agent id> [--machine <node>]\n"
  + "  Lists the agents a Herdr restart did not bring back, on this machine unless one is named.\n"
  + "  Exit: 0 every asked machine answered, 1 one did not or refused, 2 usage.";

type Machine = AgentRestartsResultMessage["machines"][number];
type Command = Readonly<{ machine: string | undefined; all: boolean; dismiss: string | undefined }>;

function parseCommand(args: readonly string[]): Command {
  const { positionals, values: { machine, all = false } } = parseArgs({ args: [...args], allowPositionals: true, strict: true,
    options: { machine: { type: "string" }, all: { type: "boolean" } } });
  const [action, dismiss] = positionals;
  const listing = positionals.length === 0;
  const dismissing = action === "dismiss" && positionals.length === 2 && !!dismiss && !all;
  if (machine?.trim() === "" || (all && machine !== undefined) || (!listing && !dismissing)) {
    throw new Error("invalid lane not-back command");
  }
  return { machine, all, dismiss };
}

function describeMachine(machine: Machine): readonly string[] {
  const { nodeId } = machine;
  switch (machine.state) {
    case "waiting": return [`${nodeId}: Waiting for Herdr`];
    case "no-answer": return [`${nodeId}: Did not answer (${machine.reason ?? "no reason given"})`];
  }
  const { entries, since } = machine;
  if (machine.state === "off") return [`${nodeId}: Off`, ...rows(entries ?? [])];
  if (entries === undefined || since === undefined) return [`${nodeId}: Did not answer (incomplete answer)`];
  if (entries.length === 0) return [`${nodeId}: None`];
  const seen = new Date(since).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "long" });
  return [`${nodeId}: Not back since Herdr restarted, ${seen}`, ...rows(entries)];
}

function rows(entries: NonNullable<Machine["entries"]>): readonly string[] {
  return entries.flatMap((entry) => [
    `  ${entry.name ?? "(no name)"}  ${entry.reason}  ${entry.working ? "working" : "not working"}  ${entry.cairnAgentId}  pane ${entry.paneId ?? "none"}`,
    ...(entry.command === undefined ? [] : [`    ${entry.command}`]),
  ]);
}

async function ask(command: Command, runtime: LaneCommandRuntime): Promise<number> {
  const budget = AbortSignal.timeout(AGENT_RESTARTS_REQUEST_MILLISECONDS);
  const signal = runtime.signal === undefined ? budget : AbortSignal.any([runtime.signal, budget]);
  const progress = { ...runtime, elapsed: true };
  const { plane, nodeId } = await installWait(progress, "connecting to the plane", installProgressClock,
    () => runtime.connect(signal, line => { runtime.warn(line); }));
  try {
    const target = command.all ? undefined : command.machine ?? nodeId;
    const requestId = `lane-not-back-${randomUUID()}`;
    const reply = await installWait(progress, "asking for agents not back", installProgressClock, () => {
      const start = plane.history().length;
      plane.send({ type: "agent.restarts.request", requestId, ...(target === undefined ? {} : { nodeId: target }),
        ...(command.dismiss === undefined ? {} : { dismiss: command.dismiss }) });
      return plane.waitFor(message => (message.type === "error" || message.type === "agent.restarts.result")
        && message.requestId === requestId ? message : undefined, signal, start);
    });
    if (reply.type === "error") {
      runtime.warn(reply.code === "unknown-message-type" || reply.fieldPath === "type" ? "cairn: update Cairn on the host"
        : `cairn: not-back refused (${reply.code}): ${reply.message}`);
      return LANE_EXIT.refused;
    }
    for (const line of reply.machines.flatMap(describeMachine)) runtime.print(line);
    for (const { nodeId, refused } of reply.machines) {
      if (refused !== undefined) runtime.warn(`cairn: ${nodeId}: not dismissed: ${refused}`);
    }
    return reply.machines.some(machine => machine.state === "no-answer" || machine.refused !== undefined)
      ? LANE_EXIT.refused : LANE_EXIT.done;
  } finally { plane.close(); }
}

export async function runLaneNotBackCommand(args: readonly string[], runtime: LaneCommandRuntime): Promise<number> {
  if (args.length === 1 && args[0] === "--help") {
    runtime.print(LANE_NOT_BACK_USAGE);
    return LANE_EXIT.done;
  }
  let command: Command;
  try { command = parseCommand(args); }
  catch (error) {
    runtime.warn(`cairn: ${messageOf(error)}\n${LANE_NOT_BACK_USAGE}`);
    return LANE_EXIT.usage;
  }
  const started = process.hrtime.bigint();
  let exitCode: number = LANE_EXIT.refused;
  try { exitCode = await ask(command, runtime); }
  catch (error) { runtime.warn(`cairn: not-back failed: ${messageOf(error)}`); }
  finally { await emitCommandRun("lane-not-back.ts", started, exitCode, runtime.environment); }
  return exitCode;
}
