import type { ConfigEnvironment } from "@cairn/contract/config";
import { systemRetryClock, type RetryClock } from "@cairn/contract/connect-retry";
import { decodeSocketText, machineSubprotocols, parseRoleFaultReply, roleFaultTarget, type MachineCredential, type RoleFaultReport } from "@cairn/contract/fleet";
import { readHostStanding, readReportedFault, sameFault, saveReportedFault } from "@cairn/contract/host-record";
import WebSocket from "ws";

const LOOK_MILLISECONDS = 30_000;
const FIRST_REPEAT_MILLISECONDS = 5_000;
const LONGEST_REPEAT_MILLISECONDS = 5 * 60_000;
const ANSWER_TIMEOUT_MILLISECONDS = 10_000;
const LARGEST_REPLY_BYTES = 1_024;

/** Resolves to why the host didn't take the report, or undefined once it did. */
export type SendRoleFault = (report: RoleFaultReport, signal: AbortSignal) => Promise<string | undefined>;

export type RoleFaultReporterOptions = Readonly<{
  environment: ConfigEnvironment;
  nodeId: string;
  send: SendRoleFault;
  /** Aborts when the connector stops. */
  signal: AbortSignal;
  log: (line: string) => void;
  clock?: RetryClock;
}>;

/** `origin` is the host's public address: a stopped host's own uplink leads to its own stopped sidecar. */
export function roleFaultSender(origin: string, credential: MachineCredential, clock: RetryClock = systemRetryClock): SendRoleFault {
  return (report, stopped) => new Promise((resolve) => {
    const socket = new WebSocket(`${origin}${roleFaultTarget(report)}`, [...machineSubprotocols(credential.secret)],
      { followRedirects: false, maxPayload: LARGEST_REPLY_BYTES });
    const answered = new AbortController();
    const signal = AbortSignal.any([stopped, answered.signal]);
    const finish = (problem?: string): void => {
      answered.abort();
      socket.removeAllListeners();
      // Ending a socket that is still dialing raises an error, which would end the process unheard.
      socket.on("error", () => undefined);
      socket.terminate();
      resolve(problem);
    };
    void clock.wait(ANSWER_TIMEOUT_MILLISECONDS, signal).then(() => { if (!answered.signal.aborted) finish("no answer"); });
    socket.once("error", (error) => { finish(error.message); });
    socket.once("close", () => { finish("closed without an answer"); });
    socket.once("unexpected-response", (_request, { statusCode }) => {
      finish(statusCode === 403 ? "the host doesn't accept this machine's credential" : `HTTP ${String(statusCode)}`);
    });
    socket.once("message", (data) => {
      try {
        const reply = parseRoleFaultReply(decodeSocketText(data));
        finish(reply.taken ? undefined : reply.reason);
      } catch (error: unknown) { finish(`unreadable answer: ${error instanceof Error ? error.message : String(error)}`); }
    });
  });
}

/** What the host doesn't know yet: a fault it hasn't taken, or the end of one it has. */
async function dueReport(environment: ConfigEnvironment, nodeId: string): Promise<RoleFaultReport | undefined> {
  const standing = await readHostStanding(environment, nodeId);
  if (standing.kind === "unreadable") return undefined;
  const reported = await readReportedFault(environment);
  if (standing.kind === "fault") {
    const { machine, number, at } = standing;
    return sameFault(standing, reported) ? undefined : { state: "stopped", role: "host", machine, number, at };
  }
  return reported === undefined ? undefined : { state: "ended", role: "host", machine: reported.machine, number: reported.number, at: reported.at };
}

type Outcome = Readonly<{ line?: string; refused: boolean }>;

async function reportDue({ environment, nodeId, send, signal }: RoleFaultReporterOptions): Promise<Outcome> {
  const due = await dueReport(environment, nodeId);
  if (due === undefined) return { refused: false };
  const { state, machine, number, at } = due;
  const stopped = state === "stopped";
  const problem = await send(due, signal);
  if (problem !== undefined) {
    return { refused: true, line: `${machine} hasn't taken the report that this machine ${stopped ? "stopped as host" : "is no longer stopped"}: ${problem}` };
  }
  await saveReportedFault(stopped ? { version: 1, machine, number, at } : undefined, environment);
  return { refused: false, line: stopped ? `told ${machine} that this machine stopped as host` : "told the host that this machine's host fault is over" };
}

/** Tells the host that this machine stopped as host, until the host takes it, and later that this is over. */
export async function reportHostFaults(options: RoleFaultReporterOptions): Promise<void> {
  const { signal, log, clock = systemRetryClock } = options;
  let logged: string | undefined;
  let repeat = FIRST_REPEAT_MILLISECONDS;
  while (!signal.aborted) {
    const { line, refused } = await reportDue(options).catch((error: unknown): Outcome =>
      ({ refused: false, line: `can't report this machine's host fault: ${error instanceof Error ? error.message : String(error)}` }));
    // A stop cuts the question short, which says nothing about the host.
    if (signal.aborted) return;
    if (line !== undefined && line !== logged) log(line);
    logged = line ?? logged;
    const pause = refused ? repeat : LOOK_MILLISECONDS;
    repeat = refused ? Math.min(repeat * 2, LONGEST_REPEAT_MILLISECONDS) : FIRST_REPEAT_MILLISECONDS;
    await clock.wait(pause, signal);
  }
}
