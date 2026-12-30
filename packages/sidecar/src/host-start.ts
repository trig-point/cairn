import type { ConfigEnvironment } from "@cairn/contract/config";
import { systemRetryClock, type RetryClock } from "@cairn/contract/connect-retry";
import { fetchJoinDetails, type JoinDetailsFetch } from "@cairn/contract/fleet";
import { hostStandingProblem, readHostStanding, writeHostFault } from "@cairn/contract/host-record";
import { readProgramRun, ROLE_MOVE_RUN } from "@cairn/contract/program-run";

/** The longest a start waits for the public address. */
const HOST_QUESTION_TIMEOUT_MILLISECONDS = 3_000;
const FIRST_REPEAT_MILLISECONDS = 5_000;
const LONGEST_REPEAT_MILLISECONDS = 5 * 60_000;

export class NotHostError extends Error {
  public override readonly name = "NotHostError";

  public async recover<Recovery>(start: () => Promise<Recovery | undefined>): Promise<Recovery> {
    const recovery = await start().catch((cause: unknown) => {
      throw new NotHostError(`${this.message} Move recovery failed: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    });
    if (recovery === undefined) throw this;
    return recovery;
  }
}

export type HostStartOptions = Readonly<{
  nodeId: string;
  /** The host's own public address; without one there is nobody to ask. */
  uplinkHostname: string | undefined;
  environment: ConfigEnvironment;
  /** Aborts when the sidecar shuts down. */
  signal: AbortSignal;
  report: (line: string) => void;
  fetch?: JoinDetailsFetch;
  clock?: RetryClock;
}>;

export type HostStart = Readonly<{
  number: number;
  /** When the operator's yes for this machine was recorded. */
  since: string;
  /** Asks again until the first answer or shutdown; resolves to the fault if the answer is one. */
  untilAnswered: () => Promise<NotHostError | undefined>;
}>;

type Answer = Readonly<{ nobody: string }> | Readonly<{ resting: string }> | "start" | NotHostError;

async function askAddress(options: HostStartOptions, uplinkHostname: string, number: number): Promise<Answer> {
  const clock = options.clock ?? systemRetryClock;
  const answered = new AbortController();
  const late = new AbortController();
  void clock.wait(HOST_QUESTION_TIMEOUT_MILLISECONDS, AbortSignal.any([options.signal, answered.signal])).then(() => { late.abort(); });
  const signal = AbortSignal.any([options.signal, late.signal]);
  let details: Awaited<ReturnType<typeof fetchJoinDetails>>;
  try {
    details = await fetchJoinDetails(uplinkHostname, { signal, ...(options.fetch === undefined ? {} : { fetch: options.fetch }) });
  } catch (error) {
    return { nobody: error instanceof Error ? error.message : String(error) };
  } finally { answered.abort(); }
  if (details === undefined) return { nobody: `${uplinkHostname} is not a host address.` };
  const machine = details.destination.hostNodeId;
  if (machine === options.nodeId) return "start";
  if (details.number === undefined || details.number < number) {
    options.report(`${machine} still answers as host (${details.number === undefined ? "no number" : `number ${details.number}`}); this machine's record is newer (number ${number})`);
    return "start";
  }
  // Saved before anything stops, so a crash in between leaves this machine stopped.
  return new NotHostError(hostStandingProblem(await writeHostFault(machine, details.number, options.environment)));
}

/** Why the question rests, or undefined. During a move the address may still lead to the other machine. */
async function restingReason(environment: ConfigEnvironment): Promise<string | undefined> {
  const reading = await readProgramRun(ROLE_MOVE_RUN, environment);
  if (reading.kind === "unreadable") return `can't read ${reading.path}: ${reading.cause}; not asking who is host`;
  if (reading.kind !== "run" || reading.run.end !== null) return undefined;
  // Once the move knows another machine is ahead, stop resting so an old restored host stops serving.
  if (reading.run.steps.some(({ ahead }) => ahead !== undefined)) return undefined;
  return `move ${reading.run.id} is running; not asking who is host`;
}

/** Throws NotHostError unless the record names this machine and its public address does not name another. */
export async function requireHostStart(options: HostStartOptions): Promise<HostStart> {
  const standing = await readHostStanding(options.environment, options.nodeId);
  if (standing.kind !== "host") throw new NotHostError(hostStandingProblem(standing));
  const { number, at: since } = standing;
  const { uplinkHostname } = options;
  if (uplinkHostname === undefined) return { number, since, untilAnswered: () => Promise.resolve(undefined) };
  let reported: string | undefined;
  const ask = async (): Promise<Answer> => {
    const resting = await restingReason(options.environment);
    if (resting === undefined) return askAddress(options, uplinkHostname, number);
    if (resting !== reported) options.report(resting);
    reported = resting;
    return { resting };
  };
  let answer = await ask();
  if (answer instanceof NotHostError) throw answer;
  const clock = options.clock ?? systemRetryClock;
  return {
    number,
    since,
    untilAnswered: async () => {
      for (let delay = FIRST_REPEAT_MILLISECONDS; ; delay = Math.min(delay * 2, LONGEST_REPEAT_MILLISECONDS)) {
        if (answer === "start") return undefined;
        if (answer instanceof NotHostError) return answer;
        await clock.wait(delay, options.signal);
        if (options.signal.aborted) return undefined;
        answer = await ask();
        // The first question goes unanswered on every normal start, since our own page is not up yet.
        if (typeof answer !== "object" || !("nobody" in answer) || answer.nobody === reported || options.signal.aborted) continue;
        reported = answer.nobody;
        options.report(`nobody answers as host yet: ${reported}`);
      }
    },
  };
}
