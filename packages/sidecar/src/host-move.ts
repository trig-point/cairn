import type { IncomingMessage, ServerResponse } from "node:http";
import { basename } from "node:path";
import type { ConfigEnvironment } from "@cairn/contract/config";
import { movePlanDigest, MOVE_PLAN_VALID_MILLISECONDS, MOVE_PROGRAM_SILENT_AFTER_MILLISECONDS, readHostMove, readMoveYes, readSavedMoveView, saveMoveView, saveMoveYes } from "@cairn/contract/host-move";
import { HOST_MOVE_SWITCH_STEP, MOVE_VIEW_API_PATH, MOVE_YES_API_PATH, moveYesSchema, type MovePlan, type MoveProgress, type MoveView, type MoveYesRefusal } from "@cairn/contract/host-move-view";
import { readRecordEntries, type HostRecordEntry } from "@cairn/contract/host-record";
import { programRunSeenAt, readProgramRun, ROLE_MOVE_RUN, type ProgramRun, type ProgramRunReading } from "@cairn/contract/program-run";
import { isLiveOperator, type AccessAssertionVerifier, type VerifiedOperatorAccess } from "./access/index.ts";
import { readSettingsJson, replySettings, savesFromPage } from "./settings-http.ts";

export type HostMoveRoute = (request: IncomingMessage, response: ServerResponse, verifier: AccessAssertionVerifier | undefined) => boolean;

type HostMoveOptions = Readonly<{
  /** The public address of the web app; beside it only the host's own page gives a yes. */
  origin: string | undefined;
  environment: ConfigEnvironment;
  now?: () => number;
  onDiagnostic: (message: string) => void;
}>;

/** Between 0 and `limit` old. A time in the future is a wrong one, and must not stretch the limit. */
const isWithin = (age: number, limit: number) => age >= 0 && age < limit;

class UnreadableMoveJournal extends Error {}
class MissingMoveDetails extends Error {}

const needsPlan = (journal: ProgramRunReading) => journal.kind === "run" && (journal.run.end !== null
  || journal.run.steps.some(({ name, state }) => name === "wait-for-yes" && state !== "waiting" && state !== "begun"));
const stepLabel = (name: string) => name.replaceAll("-", " ").replace(/^./u, letter => letter.toUpperCase());

function moveProgress(run: ProgramRun, role: "host" | "gateways"): MoveProgress {
  return {
    switchBegun: role === "host" && run.steps.some(({ name, state }) => name === HOST_MOVE_SWITCH_STEP && state !== "waiting"),
    end: run.end === "completed" ? "moved" : run.end === "went-back" ? "stayed" : null,
    ...(run.reason === null ? {} : { reason: run.reason }),
    ...(run.agentsWithoutHandoff === undefined ? {} : { agentsWithoutHandoff: [...run.agentsWithoutHandoff] }),
    ...(run.summary === undefined ? {} : { summary: { ...run.summary,
      ...(run.summary.stoppedAtStep === undefined ? {} : { stoppedAtStep: stepLabel(run.summary.stoppedAtStep) }) } }),
    steps: run.steps.map(({ name, state, reason }) => ({
      label: stepLabel(name),
      state: reason !== null ? "failed" : state === "begun" || state === "undoing" ? "now" : state === "finished" ? "done" : state,
      ...(reason === null ? {} : { detail: reason }),
    })),
  };
}

function hostHandoff(entry: HostRecordEntry | undefined, journal: ProgramRunReading): Extract<MoveView, { kind: "handoff" }> | undefined {
  if (entry === undefined || entry.previousMachine === null || entry.how === "setup" || entry.outcome === "open") return undefined;
  const matchesAt = (run: ProgramRun): boolean => {
    const { recordAt } = run;
    if (recordAt !== undefined) return typeof recordAt === "string" && Date.parse(recordAt) === Date.parse(entry.at);
    return run.steps.some(({ name, at }) => name === "wait-for-yes" && at !== null && Date.parse(at) >= Date.parse(entry.at));
  };
  const run = journal.kind === "run" && journal.run.id === `host-${String(entry.number)}` && Date.parse(journal.run.startedAt) <= Date.parse(entry.at)
    && matchesAt(journal.run) ? journal.run : undefined;
  return { kind: "handoff", from: entry.previousMachine, to: entry.machine, at: entry.at, pending: run?.end == null,
    ...(run === undefined ? {} : { progress: moveProgress(run, "host") }) };
}

async function givenView(plan: MovePlan, agreedAt: string, journal: ProgramRunReading, environment: ConfigEnvironment, clock: () => number,
  expectedId?: string): Promise<MoveView> {
  const run = journal.kind === "run" && (expectedId === undefined ? journal.run.id.startsWith(`${plan.role}-`) : journal.run.id === expectedId)
    && Date.parse(journal.run.startedAt) <= Date.parse(plan.madeAt) && Date.parse(journal.run.startedAt) <= Date.parse(agreedAt) ? journal.run : undefined;
  const seen = run === undefined ? undefined : await programRunSeenAt(ROLE_MOVE_RUN, environment);
  return { kind: "given", plan, at: agreedAt, programSilent: run?.end != null ? false
    : seen === undefined || !isWithin(clock() - seen, MOVE_PROGRAM_SILENT_AFTER_MILLISECONDS),
    ...(run === undefined ? {} : { progress: moveProgress(run, plan.role) }) };
}

async function viewWithoutPlan(journal: ProgramRunReading, handoff: Extract<MoveView, { kind: "handoff" }> | undefined,
  environment: ConfigEnvironment, clock: () => number): Promise<MoveView> {
  const saved = await readSavedMoveView(environment);
  if (saved !== undefined && journal.kind === "run" && journal.run.id === saved.runId
    && Date.parse(journal.run.startedAt) <= Date.parse(saved.plan.madeAt)) {
    const accepted = journal.run.steps.some(({ name, state, at }) => name === "wait-for-yes" && state !== "waiting" && state !== "begun"
      && at !== null && Date.parse(at) >= Date.parse(saved.at));
    if (accepted) return givenView(saved.plan, saved.at, journal, environment, clock, saved.runId);
    if (journal.run.end === null) {
      const yes = await readMoveYes(environment);
      if (yes?.digest === movePlanDigest(saved.plan) && yes.at === saved.at) return givenView(saved.plan, saved.at, journal, environment, clock, saved.runId);
      const seen = await programRunSeenAt(ROLE_MOVE_RUN, environment);
      return { kind: "waiting", plan: saved.plan, reason: seen !== undefined && isWithin(clock() - seen, MOVE_PROGRAM_SILENT_AFTER_MILLISECONDS)
        ? "checking-yes" : "program-silent" };
    }
  }
  if (handoff !== undefined) return handoff;
  if (needsPlan(journal)) throw new MissingMoveDetails("The move journal has no plan");
  return { kind: "none" };
}

/** What is known about a move. The move program waits for the saved yes by itself; nothing here starts it. */
async function readMoveView(environment: ConfigEnvironment, clock: () => number): Promise<MoveView> {
  const journal = await readProgramRun(ROLE_MOVE_RUN, environment);
  if (journal.kind === "unreadable") throw new UnreadableMoveJournal(`Can't read ${journal.path}: ${journal.cause}`);
  const move = await readHostMove(environment);
  const entry = (await readRecordEntries(environment)).findLast(({ role }) => role === "host");
  const handoff = hostHandoff(entry, journal);
  if (move === undefined) return viewWithoutPlan(journal, handoff, environment, clock);
  const { plan, seenAt, lastRefusal, checkFailed } = move;
  const digest = movePlanDigest(plan);
  const yes = await readMoveYes(environment);
  const matchesHandoff = handoff !== undefined && plan.role === "host" && plan.from.nodeId === handoff.from && plan.to.nodeId === handoff.to
    && Date.parse(plan.madeAt) <= Date.parse(handoff.at);
  if (matchesHandoff && handoff.pending) return handoff;
  // Taken after both reads, so a sign of life written during them is not in the future.
  const now = clock();
  const programSilent = !isWithin(now - Date.parse(seenAt), MOVE_PROGRAM_SILENT_AFTER_MILLISECONDS);
  if (yes?.digest === digest || matchesHandoff) {
    const agreedAt = yes?.digest === digest ? yes.at : handoff!.at;
    return givenView(plan, agreedAt, journal, environment, clock, matchesHandoff ? `host-${String(entry!.number)}` : undefined);
  }
  if (checkFailed !== undefined && isWithin(now - Date.parse(checkFailed.at), MOVE_PROGRAM_SILENT_AFTER_MILLISECONDS)) return { kind: "waiting", plan, reason: "check-failed", because: checkFailed.reason };
  if (programSilent) return { kind: "waiting", plan, reason: "program-silent" };
  const age = now - Date.parse(plan.madeAt);
  if (!isWithin(age, MOVE_PLAN_VALID_MILLISECONDS)) return { kind: "waiting", plan, reason: "time-over" };
  return { kind: "ready", plan, digest, validForMilliseconds: MOVE_PLAN_VALID_MILLISECONDS - age, ...(lastRefusal === undefined ? {} : { lastRefusal }) };
}

/** Why this yes doesn't count, or undefined. `view` is what is true now, `digest` the plan that was on the screen. */
function yesRefusal(view: MoveView, digest: string): MoveYesRefusal["refused"] | undefined {
  switch (view.kind) {
    case "none": return "changed";
    case "handoff": return "already-given";
    case "given": return "already-given";
    case "waiting": return view.reason;
    case "ready": return view.digest === digest ? undefined : "changed";
  }
}

/** For the log. A JSON error quotes the file, so only the kind of failure is named. */
function describeFailure(error: unknown): string {
  const { path, cause = error } = error as { path?: unknown; cause?: unknown };
  const { code } = cause as NodeJS.ErrnoException;
  const kind = cause instanceof SyntaxError ? "not valid JSON" : code ?? "not private or not in the expected form";
  return `${typeof path === "string" ? basename(path) : "move files"}: ${kind}`;
}

/** The one place in the web app that saves a yes. Only a signed-in person counts, never the passphrase. */
export function createHostMoveRoute({ origin, environment, now = Date.now, onDiagnostic }: HostMoveOptions): HostMoveRoute {
  let yesQueue = Promise.resolve();
  async function giveYes(request: IncomingMessage, response: ServerResponse, operatorAccess: VerifiedOperatorAccess): Promise<void> {
    const yes = moveYesSchema.safeParse(await readSettingsJson(request));
    if (!yes.success) return replySettings(response, 400, { error: "Send the plan's digest" });
    const { digest } = yes.data;
    const view = await readMoveView(environment, now);
    const refused = yesRefusal(view, digest);
    if (view.kind !== "ready" || refused !== undefined) return replySettings(response, 409, { refused: refused ?? "changed", view } satisfies MoveYesRefusal);
    if (!isLiveOperator({ operatorAccess })) return replySettings(response, 403, { error: "Operator sign-in required" });
    const at = new Date(now()).toISOString();
    const journal = await readProgramRun(ROLE_MOVE_RUN, environment);
    if (journal.kind === "unreadable") throw new UnreadableMoveJournal(`Can't read ${journal.path}: ${journal.cause}`);
    if (journal.kind === "run" && journal.run.end === null && journal.run.direction === "forward"
      && journal.run.id.startsWith(`${view.plan.role}-`) && journal.run.steps.some(step => step.name === "wait-for-yes" && step.state === "begun")) {
      await saveMoveView({ plan: view.plan, at, runId: journal.run.id }, environment);
    }
    await saveMoveYes({ digest, by: operatorAccess.email, how: "button", at }, environment);
    // Not read again: the yes counts from here on, whatever happens to the plan's file.
    replySettings(response, 200, { kind: "given", plan: view.plan, at, programSilent: false } satisfies MoveView);
  }

  async function queueYes(request: IncomingMessage, response: ServerResponse, operatorAccess: VerifiedOperatorAccess): Promise<void> {
    const previous = yesQueue;
    const next = Promise.withResolvers<void>();
    yesQueue = next.promise;
    await previous;
    try { await giveYes(request, response, operatorAccess); } finally { next.resolve(); }
  }

  async function handle(request: IncomingMessage, response: ServerResponse, verifier: AccessAssertionVerifier | undefined): Promise<void> {
    const identity = await verifier?.verify(request.headers);
    const operatorAccess = identity?.kind === "identity" ? identity.operatorAccess : undefined;
    if (operatorAccess === undefined || !isLiveOperator({ operatorAccess }) || request.headers.authorization !== undefined) {
      return replySettings(response, 403, { error: "Operator sign-in required" });
    }
    if (request.url === MOVE_VIEW_API_PATH && request.method === "GET") return replySettings(response, 200, await readMoveView(environment, now));
    if (request.url === MOVE_YES_API_PATH && request.method === "POST" && await savesFromPage(request, origin === undefined ? [] : [origin], verifier)) {
      return queueYes(request, response, operatorAccess);
    }
    replySettings(response, 403, { error: "Move request refused" });
  }

  return (request, response, verifier) => {
    if (request.url !== MOVE_VIEW_API_PATH && request.url !== MOVE_YES_API_PATH) return false;
    void handle(request, response, verifier).catch((error: unknown) => {
      onDiagnostic(`move request failed: ${describeFailure(error)}`);
      if (!response.headersSent && !response.destroyed) replySettings(response, 503, { error: error instanceof UnreadableMoveJournal
        ? "The move journal can't be read" : error instanceof MissingMoveDetails ? "The move details can't be read" : "The move plan can't be read" });
    });
    return true;
  };
}
