import { randomUUID } from "node:crypto";
import { CONNECT_RETRY_BUDGET_MILLISECONDS } from "@cairn/contract/connect-retry";
import { CALLER_PANE_REFUSALS, callerPane, createPaneCheck, PANE_CHECK_MILLISECONDS } from "@cairn/host-service/plane-client";
import { RoleConnectError, type DirectorRoleRuntime } from "./director-role-command.ts";
import { installProgressClock, installWait } from "./install-progress.ts";
import { messageOf } from "./lane-target.ts";

const DIRECTOR_CREW_USAGE = "  cairn director crew add|remove <name>\n"
  + "  The named director adds a crew it started to the ones it directs, or takes its own add back.";

const REPLY_MILLISECONDS = 10_000;
const EXIT = { done: 0, usage: 2, unreachable: 4, refused: 5 };

async function send(action: "add" | "remove", crew: string, paneId: string, runtime: DirectorRoleRuntime): Promise<number> {
  const signal = AbortSignal.timeout(CONNECT_RETRY_BUDGET_MILLISECONDS + PANE_CHECK_MILLISECONDS + REPLY_MILLISECONDS);
  const progress = { progress: runtime.progress, elapsed: true };
  const { plane } = await installWait(progress, "connecting to the plane", installProgressClock,
    () => runtime.connect(signal, line => { runtime.warn(line); }));
  try {
    // Last before the send, because the pane can change hands while the connection opens.
    const refused = await installWait(progress, "checking the pane", installProgressClock,
      () => (runtime.checkPane ?? createPaneCheck(runtime.environment))(paneId));
    if (refused !== undefined) {
      runtime.warn(`cairn director: ${CALLER_PANE_REFUSALS[refused.refusal]}${"cause" in refused ? ` (${refused.cause})` : ""}`);
      return EXIT.usage;
    }
    const requestId = `director-crew-${randomUUID()}`;
    const from = plane.history().length;
    plane.send({ type: "director.crew.request", requestId, paneId, operation: { action, crew } });
    const reply = await installWait(progress, "waiting for the host", installProgressClock,
      () => plane.waitFor(message => (message.type === "error" || message.type === "director.crew.result")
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
    // The host gives a reason with "done" only when nothing changed.
    runtime.print(reply.reason === undefined ? `${action === "add" ? "Added" : "Took off"} ${crew}.` : `${crew}: ${reply.reason}.`);
    return EXIT.done;
  } finally { plane.close(); }
}

export async function runDirectorCrewCommand(args: readonly string[], runtime: DirectorRoleRuntime): Promise<number> {
  const [action, crew] = args;
  if (args.length !== 2 || (action !== "add" && action !== "remove") || !crew) {
    runtime.warn(`cairn director: See cairn director --help\n${DIRECTOR_CREW_USAGE}`);
    return EXIT.usage;
  }
  const caller = callerPane(runtime.environment);
  if ("refusal" in caller) {
    runtime.warn(`cairn director: ${CALLER_PANE_REFUSALS[caller.refusal]}`);
    return EXIT.usage;
  }
  try { return await send(action, crew, caller.paneId, runtime); }
  catch (error) {
    if (error instanceof RoleConnectError) {
      runtime.warn(`cairn director: ${error.message}`);
      return error.exitCode;
    }
    // The request may have reached the host; adding or removing again is safe.
    runtime.warn(`cairn director: no answer from the host: ${messageOf(error)}`);
    return EXIT.unreachable;
  }
}
