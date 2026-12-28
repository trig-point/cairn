import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { LANE_COPIES_REQUEST_MILLISECONDS, type LaneCopiesResultMessage } from "@cairn/contract";
import { emitCommandRun } from "./command-telemetry.ts";
import { installProgressClock, installWait } from "./install-progress.ts";
import { LANE_EXIT, messageOf, type LaneCommandRuntime } from "./lane-target.ts";

export const LANE_COPIES_USAGE = "  cairn lane copies [--machine <node>]\n"
  + "  Lists the lanes' own copies on every machine of the fleet, or on the named one.\n"
  + "  Exit: 0 every asked machine answered, 1 one did not, 2 usage.";

type Machine = LaneCopiesResultMessage["machines"][number];

function parseCommand(args: readonly string[]): string | undefined {
  const { values: { machine } } = parseArgs({ args: [...args], strict: true, options: { machine: { type: "string" } } });
  if (machine?.trim() === "") throw new Error("invalid lane copies command");
  return machine;
}

function describeMachine({ nodeId, state, reason, copies }: Machine): readonly string[] {
  if (state === "no-answer" || copies === undefined) return [`${nodeId}: Did not answer (${reason ?? "incomplete answer"})`];
  if (copies.length === 0) return [`${nodeId}: None`];
  return [`${nodeId}:`, ...copies.flatMap((copy) => [
    `  ${copy.folder}`,
    `    agent ${copy.agent}  ticket ${copy.ticket}  branch ${copy.branch}`,
    `    ${copy.why}`,
    ...(copy.push === undefined ? [] : [`    Push it with: ${copy.push}`]),
  ])];
}

async function ask(machine: string | undefined, runtime: LaneCommandRuntime): Promise<number> {
  const budget = AbortSignal.timeout(LANE_COPIES_REQUEST_MILLISECONDS);
  const signal = runtime.signal === undefined ? budget : AbortSignal.any([runtime.signal, budget]);
  const progress = { ...runtime, elapsed: true };
  const { plane } = await installWait(progress, "connecting to the plane", installProgressClock,
    () => runtime.connect(signal, line => { runtime.warn(line); }));
  try {
    const requestId = `lane-copies-${randomUUID()}`;
    const reply = await installWait(progress, "asking for lane copies", installProgressClock, () => {
      const start = plane.history().length;
      plane.send({ type: "lane.copies.request", requestId, ...(machine === undefined ? {} : { nodeId: machine }) });
      return plane.waitFor(message => (message.type === "error" || message.type === "lane.copies.result")
        && message.requestId === requestId ? message : undefined, signal, start);
    });
    if (reply.type === "error") {
      runtime.warn(reply.code === "unknown-message-type" || reply.fieldPath === "type" ? "cairn: update Cairn on the host"
        : `cairn: copies refused (${reply.code}): ${reply.message}`);
      return LANE_EXIT.refused;
    }
    if (reply.fleetNotRead === true) {
      runtime.warn("cairn: The fleet could not be read");
      return LANE_EXIT.refused;
    }
    for (const line of reply.machines.flatMap(describeMachine)) runtime.print(line);
    const unread = reply.machines.filter(one => one.state === "no-answer" || one.copies === undefined).map(one => one.nodeId);
    if (unread.length === 0) return LANE_EXIT.done;
    runtime.warn(`cairn: not read: ${unread.join(", ")}`);
    return LANE_EXIT.refused;
  } finally { plane.close(); }
}

export async function runLaneCopiesCommand(args: readonly string[], runtime: LaneCommandRuntime): Promise<number> {
  if (args.length === 1 && args[0] === "--help") {
    runtime.print(LANE_COPIES_USAGE);
    return LANE_EXIT.done;
  }
  let machine: string | undefined;
  try { machine = parseCommand(args); }
  catch (error) {
    runtime.warn(`cairn: ${messageOf(error)}\n${LANE_COPIES_USAGE}`);
    return LANE_EXIT.usage;
  }
  const started = process.hrtime.bigint();
  let exitCode: number = LANE_EXIT.refused;
  try { exitCode = await ask(machine, runtime); }
  catch (error) { runtime.warn(`cairn: copies failed: ${messageOf(error)}`); }
  finally { await emitCommandRun("lane-copies-command.ts", started, exitCode, runtime.environment); }
  return exitCode;
}
