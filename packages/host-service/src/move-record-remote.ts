import { randomInt } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isLoopbackBind, MAX_CLIENT_FRAME_BYTES } from "@cairn/contract";
import { ConfigResolutionError, loadConfig, type ConfigEnvironment } from "@cairn/contract/config";
import { confirmConfigFileSurvives, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import { CONNECT_RETRY_BUDGET_MILLISECONDS, systemRetryClock, type RetryClock } from "@cairn/contract/connect-retry";
import { decodeSocketText } from "@cairn/contract/fleet";
import { MOVE_ANSWER_WITHIN_MILLISECONDS, MOVE_RECORD_PATH, readHostMove, readMoveAnswer, removeHostMove, removeMoveAnswer, removeMoveQuestion, removeMoveYes,
  saveMoveQuestion, gatewayStepRequestSchema, hostGatewayStepsPath, isGatewayPrepare, readHostGatewaySteps, saveHostGatewaySteps,
  type GatewayStepCall, type GatewayStepRequest, type HostGatewayStep, type MoveAnswer, type MoveQuestion } from "@cairn/contract/host-move";
import { followRecord, hostRecordEntrySchema, MOVE_END_REASON_MAX_LENGTH, readRecordEntries, saveRecordCopy, type HostRecordEntry } from "@cairn/contract/host-record";
import { journalMatchesMove, MOVE_PROGRAM_REPORT_PARAMETER, saveProgramRun, type MoveProgramReport, type ProgramRun } from "@cairn/contract/program-run";
import { MachineNotReached, type RecordCopy } from "./move-record.ts";
import { transportDebugEnabled } from "./transport-debug.ts";

const LOOK_FOR_ANSWER_MILLISECONDS = 1_000;

/** One authenticated turn. A normal close acknowledges a reply only after the peer takes it. */
export async function exchangeMoveRecord(url: string, protocols: readonly string[], maxPayload: number, signal: AbortSignal,
  reply: (message: unknown, remainingMilliseconds: number) => Promise<unknown>, onReply?: (message: unknown) => void): Promise<boolean> {
  signal.throwIfAborted();
  if (transportDebugEnabled()) throw new Error("Disable NODE_DEBUG for the move record connection.");
  const { default: WebSocket } = await import("ws");
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const deadline = performance.now() + CONNECT_RETRY_BUDGET_MILLISECONDS;
    const lifetime = AbortSignal.any([signal, AbortSignal.timeout(CONNECT_RETRY_BUDGET_MILLISECONDS)]);
    const socket = new WebSocket(url, [...protocols], { followRedirects: false, maxPayload, handshakeTimeout: CONNECT_RETRY_BUDGET_MILLISECONDS });
    let sent = false;
    const stop = () => socket.terminate();
    lifetime.addEventListener("abort", stop, { once: true });
    socket.on("error", error => reject(new MachineNotReached("The move record connection failed.", { cause: error })));
    socket.once("unexpected-response", (_request, response) => {
      if (response.statusCode === 403) resolve(false);
      else reject(new MachineNotReached(`The move record answered with HTTP ${String(response.statusCode)}.`));
      stop();
    });
    socket.once("close", (code) => {
      lifetime.removeEventListener("abort", stop);
      if (code === 1000) resolve(sent);
      else reject(new MachineNotReached("The move record connection closed without confirmation."));
    });
    async function receive(data: Parameters<typeof decodeSocketText>[0]) {
      const answer = await reply(JSON.parse(decodeSocketText(data)) as unknown, deadline - performance.now());
      if (answer === undefined || lifetime.aborted || socket.readyState !== WebSocket.OPEN) return;
      sent = true;
      socket.send(JSON.stringify(answer));
    }
    socket.once("message", data => {
      if (onReply !== undefined) socket.once("message", response => {
        try { onReply(JSON.parse(decodeSocketText(response)) as unknown); }
        catch (error) { reject(new Error("The move record reply could not be read.", { cause: error })); stop(); }
      });
      void receive(data).catch((error: unknown) => { reject(new Error("The move record question could not be answered.", { cause: error })); stop(); });
    });
  });
}

export async function sendMoveProgramReport(report: MoveProgramReport, environment: ConfigEnvironment, stop?: AbortSignal,
  onReply?: (message: unknown) => void): Promise<void> {
  const timeout = AbortSignal.timeout(CONNECT_RETRY_BUDGET_MILLISECONDS);
  const signal = stop === undefined ? timeout : AbortSignal.any([stop, timeout]);
  const { loadLanePlaneEndpoint } = await import("./plane-client.ts");
  const endpoint = await loadLanePlaneEndpoint(environment, signal, MAX_CLIENT_FRAME_BYTES, MOVE_RECORD_PATH);
  if (endpoint.nodeId !== report.entry.previousMachine) throw new Error("This machine's credential does not own the move.");
  const { tunnel, sidecar } = await loadConfig({ environment });
  const url = new URL(endpoint.url);
  const listening = sidecar.fleet?.uplink;
  // A host's own connector can dial its local sidecar. The fleet address follows the host when that listener stays behind.
  if (tunnel.uplinkHostname !== undefined && listening !== undefined && Number(url.port) === listening.port
    && isLoopbackBind(url.hostname.replace(/^\[|\]$/gu, ""))) {
    url.protocol = "wss:";
    url.host = tunnel.uplinkHostname;
    url.port = "";
  }
  url.searchParams.set(MOVE_PROGRAM_REPORT_PARAMETER, "1");
  if (!await exchangeMoveRecord(url.href, endpoint.protocols, MAX_CLIENT_FRAME_BYTES, signal, () => Promise.resolve(report), onReply)) {
    throw new MachineNotReached("The host did not confirm the move report.");
  }
}

type Answered = MoveAnswer & Readonly<{ entries: readonly HostRecordEntry[] }>;

async function askMachine(asked: Omit<MoveQuestion, "question">, environment: ConfigEnvironment, clock: RetryClock,
  signal = new AbortController().signal, deadline = Infinity): Promise<Answered> {
  signal.throwIfAborted();
  // Only an answer with this number counts, so what a machine said earlier never stands in for it now.
  const question = randomInt(1, 2 ** 47);
  await saveMoveQuestion({ question, ...asked }, environment);
  try {
    for (let waited = 0;; waited += LOOK_FOR_ANSWER_MILLISECONDS) {
      signal.throwIfAborted();
      const answer = await readMoveAnswer(environment);
      if (answer?.question === question && answer.machine === asked.machine) {
        if (answer.entries === undefined) throw new Error(answer.failed);
        return { ...answer, entries: answer.entries };
      }
      const remaining = Math.min(MOVE_ANSWER_WITHIN_MILLISECONDS - waited, deadline - clock.now());
      if (remaining <= 0) {
        const reason = clock.now() >= deadline ? "cancellation deadline reached"
          : `no answer in ${String(MOVE_ANSWER_WITHIN_MILLISECONDS / 1_000)} seconds`;
        throw new MachineNotReached(reason);
      }
      await clock.wait(Math.min(LOOK_FOR_ANSWER_MILLISECONDS, remaining), signal);
    }
  } finally {
    await removeMoveQuestion(environment);
    await removeMoveAnswer(environment);
  }
}

type GatewayStep = Omit<GatewayStepRequest, "attempt">;
type GatewayStepOperation = { action: "dispatch" | "cancel"; request: GatewayStep };
type GatewayStepOptions = Readonly<{
  clock?: RetryClock; signal?: AbortSignal; report?: (line: string) => void; retryAfter?: number; operations?: ConfigWriteOperations;
}>;
type FinishedGatewayStep = NonNullable<HostGatewayStep["finished"]>;

const askingGatewayStep = new Set<string>();

/** Run under the role move lock. Repeating a request resumes its saved attempt.
 * To retry a failed step, pass its attempt as `retryAfter` on dispatch.
 */
export async function askGatewayStep(machine: string, call: GatewayStepOperation,
  environment: ConfigEnvironment, options: GatewayStepOptions = {}) {
  const label = `Waiting for ${call.request.step} on ${machine}`;
  return withGatewayStepQuestion(environment, label, options.signal, () => followGatewayStep(machine, call, environment, options, label));
}

async function withGatewayStepQuestion<Result>(environment: ConfigEnvironment, label: string, signal: AbortSignal | undefined,
  follow: () => Promise<Result>): Promise<Result> {
  const path = hostGatewayStepsPath(environment);
  if (askingGatewayStep.has(path)) throw new Error(`${label}: another question is active.`);
  askingGatewayStep.add(path);
  try { return await follow(); }
  catch (error) {
    if (signal?.aborted && error === signal.reason) throw error;
    throw gatewayStepProblem(label, error);
  } finally { askingGatewayStep.delete(path); }
}

function gatewayStepProblem(label: string, error: unknown): Error {
  const detail = error instanceof Error ? error.message : String(error);
  return error instanceof MachineNotReached ? new MachineNotReached(`${label}: ${detail}`, { cause: error })
    : new Error(`${label}: ${detail}`, { cause: error });
}

async function followGatewayStep(machine: string, { action, request }: GatewayStepOperation,
  environment: ConfigEnvironment, { clock = systemRetryClock, signal = new AbortController().signal, report, retryAfter, operations }: GatewayStepOptions, label: string) {
  signal.throwIfAborted();
  const first = gatewayStepRequestSchema.parse({ ...request, attempt: 1 });
  if (first.receiverKey === undefined) delete first.receiverKey;
  if (first.sourceProbe === undefined) delete first.sourceProbe;
  if (first.approvedImageId === undefined) delete first.approvedImageId;
  const saved = await readHostGatewaySteps(environment);
  const steps = saved === undefined ? [] : saved.steps.filter(step => step.request.runStartedAt === request.runStartedAt && step.request.number === request.number);
  const participant = steps.filter(step => step.machine === machine);
  const previous = participant.find(step => isDeepStrictEqual(step.request, { ...first, attempt: step.request.attempt }));
  if (retryAfter !== undefined && (!Number.isSafeInteger(retryAfter) || retryAfter < 1 || previous === undefined || action !== "dispatch" || retryAfter > previous.request.attempt
    || (retryAfter === previous.request.attempt && previous.finished?.result.status !== "failed"))) throw new Error("The requested retry does not follow a failed attempt.");
  const next = previous === undefined || retryAfter === previous.request.attempt;
  if ((next && steps.some(step => step.finished === undefined)) || (previous?.finished === undefined && previous?.action === "cancel" && action === "dispatch")) {
    throw new Error("A gateway step attempt is still waiting for an answer.");
  }
  const current: HostGatewayStep = next
    ? { machine, action, request: { ...first, attempt: 1 + Math.max(0, ...participant.map(step => step.request.attempt)) } }
    : previous.finished === undefined ? { ...previous, action } : previous;
  const persist = (step: HostGatewayStep) => saveHostGatewaySteps([...steps.filter(savedStep => savedStep !== previous), step], environment, operations);
  if (!isDeepStrictEqual(current, previous)) await persist(current);
  else await confirmConfigFileSurvives(hostGatewayStepsPath(environment), operations);
  const started = clock.now();
  const finished = current.finished ?? await waitForGatewayStep(machine, { action, request: current.request }, environment, clock, signal,
    () => report?.(`${label} (${String(Math.floor((clock.now() - started) / 1_000))}s).`));
  if (current.finished === undefined) await persist({ ...current, finished });
  return { ...finished.result, attempt: current.request.attempt,
    ...(action === "cancel" || finished.prepareFacts === undefined ? {} : { prepareFacts: finished.prepareFacts }) };
}

async function* gatewayStepAnswers(machine: string, stepCall: GatewayStepCall, environment: ConfigEnvironment, clock: RetryClock,
  signal: AbortSignal, report: () => void, limit = Infinity): AsyncGenerator<void, FinishedGatewayStep> {
  const deadline = clock.now() + limit;
  const timedOut = (cause?: MachineNotReached) => new MachineNotReached(`cancellation did not finish within ${String(limit / 1_000)} seconds`, { cause });
  let missed: MachineNotReached | undefined;
  for (;;) {
    signal.throwIfAborted();
    if (clock.now() >= deadline) throw timedOut();
    report();
    try {
      // Repeating dispatch gives a lost grant another chance. A poll cannot offer a grant.
      const answer = await askMachine({ machine, save: null, stepCall }, environment, clock, signal, deadline);
      const result = answer.stepResult;
      if (result === undefined) throw new Error("The participant did not answer the gateway step.");
      missed = undefined;
      if (result.status === "done" || result.status === "failed") return finishedGatewayAnswer(stepCall, result, answer.prepareFacts);
    } catch (error) {
      if (!(error instanceof MachineNotReached) || (signal.aborted && error === signal.reason)) throw error;
      if (clock.now() >= deadline) throw timedOut(error);
      if (missed !== undefined) throw new MachineNotReached(error.message, { cause: missed });
      missed = error;
    }
    const delay = Math.min(LOOK_FOR_ANSWER_MILLISECONDS, deadline - clock.now());
    if (delay > 0) await clock.wait(delay, signal);
    yield;
  }
}

function finishedGatewayAnswer({ action, request }: GatewayStepCall, result: FinishedGatewayStep["result"],
  prepareFacts: FinishedGatewayStep["prepareFacts"]): FinishedGatewayStep {
  const expectsFacts = action !== "cancel" && result.status === "done" && isGatewayPrepare(request.step);
  if (expectsFacts !== (prepareFacts !== undefined) || (prepareFacts !== undefined
    && (prepareFacts.attempt !== request.attempt || prepareFacts.facts.step !== request.step))) {
    throw new Error("Gateway prepare facts do not fit the saved attempt.");
  }
  return { result, prepareFacts };
}

async function waitForGatewayStep(...args: Parameters<typeof gatewayStepAnswers>): Promise<FinishedGatewayStep> {
  return finishGatewayAnswers(gatewayStepAnswers(...args));
}

async function finishGatewayAnswers(answers: ReturnType<typeof gatewayStepAnswers>): Promise<FinishedGatewayStep> {
  let turn = await answers.next();
  while (!turn.done) turn = await answers.next();
  return turn.value;
}

type GatewayPairIdentity = Pick<GatewayStep, "old" | "destination" | "number" | "runStartedAt" | "recordAt"> & {
  phase: "open" | "pre-open";
};
type GatewayPair = GatewayPairIdentity & (
  { phase: "open"; receiverKey?: string } |
  { phase: "pre-open"; image?: GatewayStep["image"] }
);
type GatewayPairOptions = Omit<GatewayStepOptions, "retryAfter">;
const DESTINATION_CANCEL_MILLISECONDS = 2 * MOVE_ANSWER_WITHIN_MILLISECONDS;

async function readGatewayPair(pair: GatewayPairIdentity, environment: ConfigEnvironment) {
  const steps = (await readHostGatewaySteps(environment))?.steps.filter(({ request }) =>
    request.runStartedAt === pair.runStartedAt && request.number === pair.number) ?? [];
  const [receive, send] = pair.phase === "open" ? ["unpack", "pack"] : ["try-image", "send-image"];
  const receiver = steps.find(({ request }) => request.step === receive);
  const sender = steps.find(({ request }) => request.step === send);
  for (const [step, machine] of [[receiver, pair.destination], [sender, pair.old]] as const) {
    if (step !== undefined && (step.machine !== machine || step.request.old !== pair.old || step.request.destination !== pair.destination
      || step.request.phase !== pair.phase || step.request.recordAt !== pair.recordAt)) throw new Error("The saved gateway pair belongs to another move.");
  }
  return { steps, receive, send, receiver, sender };
}

export async function gatewayStepPairDone(pair: GatewayPairIdentity, environment: ConfigEnvironment): Promise<boolean> {
  const { receiver, sender } = await readGatewayPair(pair, environment);
  return [receiver, sender].every(step => step?.action === "dispatch" && step.finished?.result.status === "done");
}

/** Run under the role move lock. The caller turns the move back before cancelling. */
export async function askGatewayStepPair(pair: GatewayPair, action: "dispatch" | "cancel", environment: ConfigEnvironment,
  { clock = systemRetryClock, signal = new AbortController().signal, report, operations }: GatewayPairOptions = {}): Promise<void> {
  await withGatewayStepQuestion(environment, "Gateway transfer", signal, async () => {
    signal.throwIfAborted();
    const { steps, receive, send, receiver, sender } = await readGatewayPair(pair, environment);
    signal.throwIfAborted();
    const save = async (step: HostGatewayStep) => {
      const latest = (await readGatewayPair(pair, environment)).steps;
      const index = latest.findIndex(previous => previous.machine === step.machine && isDeepStrictEqual(previous.request, step.request));
      if (index === -1) throw new Error("The saved gateway attempt is missing.");
      latest[index] = step;
      await saveHostGatewaySteps(latest, environment, operations);
    };
    const reportStep = ({ request, machine }: HostGatewayStep) => {
      const started = clock.now();
      return () => report?.(`Waiting for ${request.step} on ${machine} (${String(Math.floor((clock.now() - started) / 1_000))}s).`);
    };
    const answers = (step: HostGatewayStep, limit?: number) => gatewayStepAnswers(step.machine,
      { action, request: step.request }, environment, clock, signal, reportStep(step), limit);
    if (action === "cancel") return cancelGatewayPair(sender, receiver, { signal, report, save, answers });

    let pairSteps: readonly HostGatewayStep[];
    if (receiver === undefined && sender === undefined) {
      if (pair.old === pair.destination || (pair.phase === "open" && pair.receiverKey === undefined)
        || steps.some(step => step.finished === undefined)) throw new Error("The gateway pair cannot start.");
      const request = { ...pair };
      if (request.phase === "pre-open" && request.image === undefined) delete request.image;
      pairSteps = ([[receive, pair.destination], [send, pair.old]] as const).map(([step, machine]) => ({
        machine, action, request: gatewayStepRequestSchema.parse({ ...request, step,
          attempt: 1 + Math.max(0, ...steps.filter(previous => previous.machine === machine).map(previous => previous.request.attempt)) }),
      }));
      await saveHostGatewaySteps([...steps, ...pairSteps], environment, operations);
    } else {
      if (receiver === undefined || sender === undefined) throw new Error("The saved gateway pair is incomplete.");
      pairSteps = [receiver, sender];
      await confirmConfigFileSurvives(hostGatewayStepsPath(environment), operations);
    }
    signal.throwIfAborted();
    await dispatchGatewayPair(pairSteps, { signal, save, answers });
  });
}

type GatewayPairTurns = {
  signal: AbortSignal;
  save: (step: HostGatewayStep) => Promise<void>;
  answers: (step: HostGatewayStep, limit?: number) => ReturnType<typeof gatewayStepAnswers>;
};

async function dispatchGatewayPair(pairSteps: readonly HostGatewayStep[], { signal, save, answers }: GatewayPairTurns) {
  const pending = new Map(pairSteps.filter(step => step.finished === undefined).map(step => [step, answers(step)]));
  const fail = (step: HostGatewayStep, error: unknown): never => {
    signal.throwIfAborted();
    const partner = pairSteps.find(peer => peer !== step && pending.has(peer));
    const waiting = partner === undefined ? "" : ` (${partner.request.step} on ${partner.machine} did not finish)`;
    throw gatewayStepProblem(`${step.request.step} on ${step.machine}${waiting}`, error);
  };
  for (const step of pairSteps) {
    if (step.action !== "dispatch") fail(step, "the attempt was cancelled");
    if (step.finished?.result.status === "failed") fail(step, step.finished.result.reason);
  }
  while (pending.size > 0) {
    for (const [step, turns] of pending) {
      try {
        const turn = await turns.next();
        if (!turn.done) continue;
        await save({ ...step, finished: turn.value });
        if (turn.value.result.status === "failed") throw new Error(turn.value.result.reason);
        pending.delete(step);
      } catch (error) { fail(step, error); }
    }
  }
}

async function cancelGatewayPair(sender: HostGatewayStep | undefined, receiver: HostGatewayStep | undefined,
  { signal, report, save, answers }: GatewayPairTurns & { report: GatewayPairOptions["report"] }) {
  const problems: Error[] = [];
  for (const step of [sender, receiver]) {
    // Finished image trials are cleaned during the next move's prepare, even after open prevents a cancel.
    if (step === undefined || step.finished !== undefined) continue;
    try {
      const cancelling = { ...step, action: "cancel" } as const;
      await save(cancelling);
      const destination = step === receiver;
      let finished: FinishedGatewayStep;
      try {
        const turns = answers(cancelling, destination ? DESTINATION_CANCEL_MILLISECONDS : Infinity);
        finished = await finishGatewayAnswers(turns);
      } catch (error) {
        signal.throwIfAborted();
        if (!destination || !(error instanceof MachineNotReached)) throw error;
        const reason = `${step.machine}: ${error.message}`;
        report?.(reason);
        finished = { result: { status: "failed", reason } };
      }
      signal.throwIfAborted();
      await save({ ...cancelling, finished });
    } catch (error) {
      signal.throwIfAborted();
      problems.push(gatewayStepProblem(`Cancelling ${step.request.step} on ${step.machine}`, error));
    }
  }
  if (problems.length > 1) throw new AggregateError(problems, problems.map(problem => problem.message).join("\n"));
  if (problems[0] !== undefined) throw problems[0];
}

/** Has another machine make a new key pair, which it keeps in memory only, and returns the fingerprint. */
export async function askReceiverKey(machine: string, environment: ConfigEnvironment, clock: RetryClock = systemRetryClock): Promise<string> {
  const { receiverKey } = await askMachine({ machine, save: null, makeKey: true }, environment, clock);
  if (receiverKey === undefined) throw new Error(`${machine} made no key.`);
  return receiverKey;
}

export async function deliverHostMoveEnd(journal: ProgramRun, environment: ConfigEnvironment, clock: RetryClock): Promise<void> {
  const entries = await readRecordEntries(environment);
  const entry = entries.findLast(({ role }) => role === "host");
  if (entry === undefined || journal.id !== `host-${String(entry.number)}` || entry.previousMachine === null) return;
  if (!journalMatchesMove(journal, entry)) throw new Error("The journal belongs to another recorded yes.");
  const bound = { ...journal, recordAt: entry.at };
  if (journal.recordAt === undefined) await saveProgramRun(bound, environment);
  if (journal.end === "completed" && entry.outcome === "done") {
    const plan = (await readHostMove(environment))?.plan;
    await sendMoveProgramReport({ kind: "end", entry, journal: bound, plan }, environment);
    await removeMoveYes(environment);
    await removeHostMove(environment);
  } else if (journal.end === "went-back" && entry.outcome === "went-back") {
    const reason = journal.reason?.trim().slice(0, MOVE_END_REASON_MAX_LENGTH).trimEnd();
    const target = entries.map(candidate => candidate === entry && reason ? { ...entry, reason } : candidate);
    await saveRecordCopy(target, entry, environment);
    const answer = await askMachine({ machine: entry.machine, save: { role: entry.role, number: entry.number, entries: target } }, environment, clock);
    confirmCopy(answer.entries, target, entry);
  } else throw new Error("The journal and record disagree about the end of the move.");
}

function confirmCopy(entries: readonly HostRecordEntry[], target: readonly HostRecordEntry[], move: Pick<HostRecordEntry, "role" | "number">): void {
  if (!isDeepStrictEqual(followRecord(entries, target, move), entries)) throw new Error("it didn't save the record.");
}

/** Another machine's copy. It writes nothing there: the machine asks the host, follows its record and answers. */
export function remoteRecordCopy(machine: string, environment: ConfigEnvironment, clock: RetryClock = systemRetryClock): RecordCopy {
  const ask = (save: MoveQuestion["save"]) => askMachine({ machine, save }, environment, clock);
  const canReachNewHost = async () => loadConfig({ environment }).then(cfg => cfg.connector !== undefined, (error: unknown) => {
    if (error instanceof ConfigResolutionError && error.failure === "missing") return false;
    throw error;
  });
  return {
    machine,
    deferHostOutcome: true,
    async read() {
      const host = (await readRecordEntries(environment)).findLast(({ role }) => role === "host");
      if (host?.machine === machine && (host.outcome === "started" || host.outcome === "done") && await canReachNewHost()) {
        try {
          let reply: HostRecordEntry[] | undefined;
          await sendMoveProgramReport({ kind: "read", entry: host }, environment, undefined, (message) => { reply = hostRecordEntrySchema.array().parse(message); });
          if (reply === undefined) throw new MachineNotReached("The new host did not send its record.");
          return reply;
        } catch (error) {
          if (!(error instanceof MachineNotReached)) throw error;
          return (await ask(null)).entries;
        }
      }
      return (await ask(null)).entries;
    },
    async save(target, { role, number }) {
      if (role === "host" && target.some(entry => entry.number === number && entry.role === role && entry.machine === machine && entry.outcome === "done")) {
        throw new Error("The new host needs the final move journal.");
      }
      const { entries } = await ask({ role, number, entries: [...target] });
      confirmCopy(entries, target, { role, number });
    },
    async installing() {
      const { installing } = await ask(null);
      if (installing === undefined) throw new Error("it didn't say.");
      if ("failed" in installing) throw new Error(installing.failed);
      return installing.running ?? undefined;
    },
  };
}
