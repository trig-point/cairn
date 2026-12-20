import { spawn, spawnSync } from "node:child_process";
import type { ControllerWorker, WorkerMessage } from "./deadline-controller.ts";
import type { Scheduler } from "./git.ts";
import type { ControllerExit, SupervisedController } from "./supervisor.ts";

/** How a backup process starts the next one: the same entry point, with `backup controller` or `backup worker`. */
export type ProcessWiring = Readonly<{
  nodeProgram: string;
  nodeArguments: readonly string[];
  cliEntry: string;
}>;

/** How long `cairn backup run` waits for a killed run's process group to empty before it takes the run lock. */
const GROUP_EXIT_CEILING_MILLISECONDS = 5_000;
const GROUP_POLL_SPACING_MILLISECONDS = 20;

export const realScheduler: Scheduler = (delayMilliseconds, callback) => {
  const timer = setTimeout(callback, delayMilliseconds);
  return () => clearTimeout(timer);
};

/** `detached` makes the controller a session and process group leader, outside launchd's job group. */
export function spawnControllerProcess(wiring: ProcessWiring, jobPath: string): SupervisedController {
  const child = spawn(wiring.nodeProgram, [...wiring.nodeArguments, wiring.cliEntry, "backup", "controller", "--job", jobPath], {
    detached: true,
    stdio: ["ignore", "inherit", "inherit", "ipc"],
    windowsHide: true,
  });
  const exited = new Promise<ControllerExit>((settle) => {
    let observed: ControllerExit | undefined;
    child.on("exit", (code, signal) => {
      observed = { code, signal };
    });
    // `close` follows the last IPC message, so every forwarded step has been seen by then.
    child.on("close", (code, signal) => settle(observed ?? { code, signal }));
    child.on("error", () => settle({ code: 1, signal: null }));
  });
  return {
    onStep(listener) {
      child.on("message", (message: unknown) => {
        if (isWorkerMessage(message)) listener(message.step);
      });
    },
    exited,
    groupEnded: () => (child.pid === undefined ? Promise.resolve("ended") : waitForProcessGroupToEnd(child.pid, realScheduler)),
  };
}

export type GroupWait = "ended" | "ceiling";

/**
 * Resolves `ended` once no process is left in the group, or `ceiling` if one still is when the ceiling
 * passes. A killed Node process can hold its fcntl locks after its main thread reads as a zombie, until
 * its last thread exits; a group with no members holds nothing. The ceiling covers an init that never
 * reaps, where an orphan's zombie keeps the group non-empty after every thread has ended.
 */
export function waitForProcessGroupToEnd(
  group: number,
  scheduleAfter: Scheduler,
  ceilingMilliseconds = GROUP_EXIT_CEILING_MILLISECONDS,
): Promise<GroupWait> {
  return new Promise((settle) => {
    let cancelPoll = (): void => undefined;
    const cancelCeiling = scheduleAfter(ceilingMilliseconds, () => {
      cancelPoll();
      settle("ceiling");
    });
    const poll = (): void => {
      if (!processGroupPresent(group)) {
        cancelCeiling();
        settle("ended");
        return;
      }
      cancelPoll = scheduleAfter(GROUP_POLL_SPACING_MILLISECONDS, poll);
    };
    poll();
  });
}

/** A member that cannot be read counts as present, so the wait runs to its ceiling rather than ending early. */
function processGroupPresent(group: number): boolean {
  return (liveGroupMembers(group, []) ?? [group]).length > 0;
}

/**
 * The live members of a process group, from one `ps` listing, leaving out `excluded` and the `ps`
 * itself. A zombie that is the last of its threads holds nothing and is left out; one still showing the
 * multi-threaded flag (Linux `Zl`) is counted, because it holds its locks until its last thread ends.
 * Undefined when `ps` cannot run, so a caller never reads "no members" from a listing it did not get.
 */
export function liveGroupMembers(group: number, excluded: readonly number[]): number[] | undefined {
  const listing = spawnSync("ps", ["-A", "-o", "pid=,pgid=,stat="], { encoding: "utf8", windowsHide: true });
  if (listing.error !== undefined || listing.status !== 0) return undefined;
  const skipped = new Set([...excluded, listing.pid]);
  const members: number[] = [];
  for (const line of listing.stdout.split("\n")) {
    const [processText = "", groupText = "", state = ""] = line.trim().split(/\s+/u);
    const processId = Number(processText);
    if (processText === "" || Number(groupText) !== group || skipped.has(processId)) continue;
    if (state.startsWith("Z") && !state.includes("l")) continue;
    members.push(processId);
  }
  return members;
}

/** The worker stays in the controller's group, and git and ssh inherit it. */
export function startWorkerProcess(wiring: ProcessWiring, jobPath: string): ControllerWorker {
  const child = spawn(wiring.nodeProgram, [...wiring.nodeArguments, wiring.cliEntry, "backup", "worker", "--job", jobPath], {
    stdio: ["ignore", "inherit", "inherit", "ipc"],
    windowsHide: true,
  });
  return {
    onMessage(listener) {
      child.on("message", (message: unknown) => {
        if (isWorkerMessage(message)) listener(message);
      });
    },
    onExit(listener) {
      let reported = false;
      const report = (code: number | null): void => {
        if (reported) return;
        reported = true;
        listener(code);
      };
      child.on("exit", (code) => report(code));
      child.on("error", () => report(1));
    },
  };
}

/** A parent that is gone is not an error here: the run's outcome never depends on this message. */
export function sendToParent(message: WorkerMessage): void {
  if (process.send === undefined || !process.connected) return;
  try {
    process.send(message, undefined, {}, () => undefined);
  } catch {
    // The channel closed between the check and the send.
  }
}

export function isWorkerMessage(message: unknown): message is WorkerMessage {
  if (typeof message !== "object" || message === null) return false;
  const candidate = message as { kind?: unknown; step?: unknown };
  return (candidate.kind === "step" || candidate.kind === "escalate") && typeof candidate.step === "string";
}
