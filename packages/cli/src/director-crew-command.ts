import { sendRequest, directorSignal, fromCallerPane, type DirectorRoleRuntime } from "./director-role-command.ts";
import { installProgressClock, installWait } from "./install-progress.ts";

const DIRECTOR_CREW_USAGE = "  cairn director crew add|remove <name>\n"
  + "  The named director adds a crew it started to the ones it directs, or takes its own add back.";

async function send(action: "add" | "remove", crew: string, paneId: string, runtime: DirectorRoleRuntime): Promise<number> {
  const signal = directorSignal();
  const { plane } = await installWait({ progress: runtime.progress, elapsed: true }, "connecting to the plane", installProgressClock,
    () => runtime.connect(signal, line => { runtime.warn(line); }));
  try {
    const reply = await sendRequest(plane, paneId, runtime, signal, requestId => ({ type: "director.crew.request", requestId, paneId, operation: { action, crew } }));
    if (typeof reply === "number") return reply;
    // The host gives a reason with "done" only when nothing changed.
    runtime.print(reply.reason === undefined ? `${action === "add" ? "Added" : "Took off"} ${crew}.` : `${crew}: ${reply.reason}.`);
    return 0;
  } finally { plane.close(); }
}

export async function runDirectorCrewCommand(args: readonly string[], runtime: DirectorRoleRuntime): Promise<number> {
  const [action, crew] = args;
  if (args.length !== 2 || (action !== "add" && action !== "remove") || !crew) {
    runtime.warn(`cairn director: See cairn director --help\n${DIRECTOR_CREW_USAGE}`);
    return 2;
  }
  return await fromCallerPane(runtime, paneId => send(action, crew, paneId, runtime));
}
