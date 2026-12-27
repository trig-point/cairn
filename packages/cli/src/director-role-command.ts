import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { ROLE_TOOLS_NOTE } from "@cairn/contract";
import { CONNECT_RETRY_BUDGET_MILLISECONDS } from "@cairn/contract/connect-retry";
import { CALLER_PANE_REFUSALS, callerPane, createPaneCheck, PANE_CHECK_MILLISECONDS, type PaneCheck } from "@cairn/host-service/plane-client";
import { installProgressClock, installWait, type ProgressContext } from "./install-progress.ts";
import { messageOf, type LaneCommandRuntime } from "./lane-target.ts";
import { findNamedParent, readFleetRoster } from "./managed-lane-start.ts";
import { awaitFeedSnapshot } from "./plane-feed-snapshot.ts";

export const DIRECTOR_ROLE_USAGE = "  cairn director role set|clear <agent> [--machine <node>]\n"
  + "  The named director gives an agent the role Orchestrator, or takes it back.";
/** Why the host was never asked, with the exit code the other director verbs give it. */
export class RoleConnectError extends Error {
  readonly exitCode: number;
  constructor(exitCode: number, message: string, options: ErrorOptions) {
    super(message, options);
    this.exitCode = exitCode;
  }
}

const REPLY_MILLISECONDS = 10_000;
const EXIT = { done: 0, usage: 2, unreachable: 4, refused: 5, "not-found": 6 };

export type DirectorRoleRuntime = Readonly<{
  environment: NodeJS.ProcessEnv; warn(line: string): void; print(line: string): void;
  connect: LaneCommandRuntime["connect"]; checkPane?: PaneCheck | undefined; progress?: ProgressContext["progress"];
}>;

function parse(args: readonly string[]): { action: "set" | "clear"; agent: string; machine: string | undefined } {
  const { positionals, values } = parseArgs({ args: [...args], allowPositionals: true, strict: true, options: { machine: { type: "string" } } });
  const [action, agent] = positionals;
  if (positionals.length !== 2 || (action !== "set" && action !== "clear") || !agent || values.machine?.trim() === "") {
    throw new Error("See cairn director --help");
  }
  return { action, agent, machine: values.machine };
}

async function send({ action, agent, machine }: ReturnType<typeof parse>, paneId: string, runtime: DirectorRoleRuntime): Promise<number> {
  const signal = AbortSignal.timeout(CONNECT_RETRY_BUDGET_MILLISECONDS + PANE_CHECK_MILLISECONDS + REPLY_MILLISECONDS);
  const progress = { progress: runtime.progress, elapsed: true };
  const { plane, nodeId } = await installWait(progress, "connecting to the plane", installProgressClock,
    () => runtime.connect(signal, line => { runtime.warn(line); }));
  try {
    await installWait(progress, "reading the agent list", installProgressClock, () => awaitFeedSnapshot(plane,
      { feedId: `director-role-feed-${randomUUID()}`, fenceId: `director-role-fence-${randomUUID()}`, nodeId, signal }));
    const found = findNamedParent(readFleetRoster(plane.history(), nodeId), agent, [machine ?? nodeId]);
    if (found.outcome !== "found") {
      runtime.warn(`cairn director: no one agent named ${agent} on ${machine ?? nodeId} (${found.outcome}); nothing changed`);
      return EXIT["not-found"];
    }
    // Last before the send, because the pane can change hands while the connection opens.
    const refused = await installWait(progress, "checking the pane", installProgressClock,
      () => (runtime.checkPane ?? createPaneCheck(runtime.environment))(paneId));
    if (refused !== undefined) {
      runtime.warn(`cairn director: ${CALLER_PANE_REFUSALS[refused.refusal]}${"cause" in refused ? ` (${refused.cause})` : ""}`);
      return EXIT.usage;
    }
    const requestId = `director-role-${randomUUID()}`;
    const from = plane.history().length;
    plane.send({ type: "director.role.request", requestId, paneId,
      operation: { action, nodeId: found.parent.nodeId, occurrenceId: found.parent.occurrenceId } });
    const reply = await installWait(progress, "waiting for the host", installProgressClock,
      () => plane.waitFor(message => (message.type === "error" || message.type === "director.role.result")
        && message.requestId === requestId ? message : undefined, signal, from));
    if (reply.type === "error") {
      const old = reply.code === "unknown-message-type" || reply.fieldPath === "type";
      runtime.warn(`cairn director: ${old ? "update Cairn on the host" : reply.message}; nothing changed`);
      return EXIT.refused;
    }
    if (reply.outcome === "refused") {
      runtime.warn(`cairn director: refused: ${reply.reason ?? "no reason given"}`);
      return EXIT.refused;
    }
    // The host gives a reason with "done" only when a clear found nothing of the director's.
    if (action === "clear" && reply.reason !== undefined) runtime.print(`No role to take back for ${agent}.`);
    else runtime.print(`${action === "set" ? `${agent} is an orchestrator.` : `Took back your role for ${agent}.`} ${ROLE_TOOLS_NOTE}`);
    return EXIT.done;
  } finally { plane.close(); }
}

export async function runDirectorRoleCommand(args: readonly string[], runtime: DirectorRoleRuntime): Promise<number> {
  let command: ReturnType<typeof parse>;
  try { command = parse(args); }
  catch (error) {
    runtime.warn(`cairn director: ${messageOf(error)}\n${DIRECTOR_ROLE_USAGE}`);
    return EXIT.usage;
  }
  const caller = callerPane(runtime.environment);
  if ("refusal" in caller) {
    runtime.warn(`cairn director: ${CALLER_PANE_REFUSALS[caller.refusal]}`);
    return EXIT.usage;
  }
  try { return await send(command, caller.paneId, runtime); }
  catch (error) {
    if (error instanceof RoleConnectError) {
      runtime.warn(`cairn director: ${error.message}`);
      return error.exitCode;
    }
    // The request may have reached the host; setting or clearing again is safe.
    runtime.warn(`cairn director: no answer from the host: ${messageOf(error)}`);
    return EXIT.unreachable;
  }
}
