import type { ConfigEnvironment } from "@cairn/contract/config";
import { systemRetryClock, type RetryClock } from "@cairn/contract/connect-retry";
import { decodeSocketText, machineSubprotocols, parseRoleFaultReply, roleFaultTarget, type MachineCredential, type RoleFaultReport } from "@cairn/contract/fleet";
import { hostStandingProblem, readHostStanding, saveFaultTaker } from "@cairn/contract/host-record";
import WebSocket from "ws";

const LOOK_MILLISECONDS = 30_000;
const FIRST_REPEAT_MILLISECONDS = 5_000;
const LONGEST_REPEAT_MILLISECONDS = 5 * 60_000;
const ANSWER_TIMEOUT_MILLISECONDS = 10_000;
const LARGEST_REPLY_BYTES = 1_024;

/** Resolves to the host that took the report, or to why it was not taken. */
export type SendRoleFault = (report: RoleFaultReport, signal: AbortSignal) => Promise<RoleFaultAnswer>;
type RoleFaultAnswer = Readonly<{ takenBy: string } | { problem: string }>;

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
    const finish = (answer: string | RoleFaultAnswer): void => {
      answered.abort();
      socket.removeAllListeners();
      // Ending a socket that is still dialing raises an error, which would end the process unheard.
      socket.on("error", () => undefined);
      socket.terminate();
      resolve(typeof answer === "string" ? { problem: answer } : answer);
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
        finish(reply.taken ? { takenBy: reply.machine } : reply.reason);
      } catch (error: unknown) { finish(`unreadable answer: ${error instanceof Error ? error.message : String(error)}`); }
    });
  });
}

type Outcome = Readonly<{ line?: string; next: "look" | "repeat" | "rest" }>;

/** `noted.last` is the stop and the host in the saved note, so only a change is written. */
async function reportFault({ environment, nodeId, send, signal }: RoleFaultReporterOptions, noted: { last?: string }): Promise<Outcome> {
  const standing = await readHostStanding(environment, nodeId);
  if (standing.kind === "unreadable") return { next: "look", line: `can't tell whether this machine stopped as host: ${hostStandingProblem(standing)}` };
  if (standing.kind !== "fault" || signal.aborted) return { next: "look" };
  const { machine, number, at } = standing;
  const answer = await send({ role: "host", machine, number, at }, signal);
  if ("problem" in answer) return { next: "repeat", line: `the host hasn't taken the report that this machine stopped as host: ${answer.problem}` };
  const { takenBy } = answer;
  const key = JSON.stringify([at, takenBy]);
  const line = `told ${takenBy} that this machine stopped as host`;
  if (noted.last === key || signal.aborted) return { next: "rest", line };
  try {
    await saveFaultTaker(standing, takenBy, environment);
    noted.last = key;
    return { next: "rest", line };
  } catch (error: unknown) {
    return { next: "rest", line: `${line}, but couldn't note it: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/** Tells the host that this machine stopped as host, for as long as that holds: another host may answer by now. */
export async function reportHostFaults(options: RoleFaultReporterOptions): Promise<void> {
  const { signal, log, clock = systemRetryClock } = options;
  const noted: { last?: string } = {};
  let logged: string | undefined;
  let repeat = FIRST_REPEAT_MILLISECONDS;
  while (!signal.aborted) {
    const { line, next } = await reportFault(options, noted).catch((error: unknown): Outcome =>
      ({ next: "look", line: `the report of this machine's host fault failed: ${error instanceof Error ? error.message : String(error)}` }));
    // A stop cuts the question short, which says nothing about the host.
    if (signal.aborted) return;
    if (line !== undefined && line !== logged) log(line);
    logged = line ?? logged;
    const pause = { look: LOOK_MILLISECONDS, repeat, rest: LONGEST_REPEAT_MILLISECONDS }[next];
    repeat = next === "repeat" ? Math.min(repeat * 2, LONGEST_REPEAT_MILLISECONDS) : FIRST_REPEAT_MILLISECONDS;
    await clock.wait(pause, signal);
  }
}
