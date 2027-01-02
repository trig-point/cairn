import { isDeepStrictEqual } from "node:util";
import { loadConfig, resolveFleetStatePath, type CairnConfig, type ConfigEnvironment } from "@cairn/contract/config";
import { systemRetryClock } from "@cairn/contract/connect-retry";
import { readRegistrySnapshot } from "@cairn/contract/fleet-revocation";
import { gatewayMoveSourceMachine, isSameMove, readHostStanding, readRecordEntries, readRunningMove, UnreadableHostFile, type HostRecordEntry } from "@cairn/contract/host-record";
import { heardRemoteMoveProgram, journalMatchesMove, moveProgramReportSchema, programRunSeenAt, PROGRAM_RUN_SILENT_AFTER_MILLISECONDS, readProgramRun, readRoleMoveDecision, roleMoveHeldSource, ROLE_MOVE_RUN, saveReceivedMoveEnd, type ProgramRun } from "@cairn/contract/program-run";
import { hasTriedCodexImage, isGatewayImageStep, isGatewayPrepare, isMoveReplaced, moveAnswerMessageSchema, movePlanDigest, permitsGatewayStep, readHostMove, readMoveAnswer, readMoveMachines,
  readMoveQuestion, readMoveYes, readSavedMoveView, saveMoveAnswer, writeHostMove, type GatewayStepCall, type MoveQuestion } from "@cairn/contract/host-move";
import { describeLockRefusal, protectInstallLock, resolveRoleMoveLockPath, tryTakeRunLock } from "@cairn/host-service";
import { machineSecretHash, RevocableMachineRegistry } from "./connector-uplink/registry.ts";
import { readMachineRegistryCredential } from "./connector-uplink/registry-reload.ts";
import type { MoveRecordRoute, MoveRecordTurn } from "./connector-uplink/server.ts";

type RecoveryConfig = {
  daemon: Pick<CairnConfig["daemon"], "nodeId">;
  sidecar: Pick<CairnConfig["sidecar"], "fleet" | "helloTimeoutMilliseconds">;
  connector?: CairnConfig["connector"];
};

const nothingAsked: MoveRecordTurn = { message: { question: null }, take: () => Promise.resolve() };

async function underMoveRunLock(environment: ConfigEnvironment, save: () => Promise<void>): Promise<void> {
  const path = resolveRoleMoveLockPath(environment);
  const attempt = await tryTakeRunLock(path);
  if (attempt.kind !== "held") throw new Error(`Cannot take the move run lock: ${describeLockRefusal(attempt)}`);
  try { await protectInstallLock(path); await save(); }
  finally { attempt.lock.release(); }
}

export async function moveQuestionPending(nodeId: string, environment: ConfigEnvironment): Promise<boolean> {
  const asked = await readMoveQuestion(environment);
  return asked?.machine === nodeId && (await readMoveAnswer(environment))?.question !== asked.question;
}

export async function hostMoveRecovery(nodeId: string, environment: ConfigEnvironment) {
  const entry = (await readRecordEntries(environment)).findLast(({ role }) => role === "host");
  const journal = await readProgramRun(ROLE_MOVE_RUN, environment);
  if (journal.kind === "unreadable") throw new UnreadableHostFile(journal.path, new Error(journal.cause));
  return entry?.previousMachine === nodeId && (entry.outcome === "open" || entry.outcome === "started")
    && journal.kind === "run" && journal.run.end === null && journalMatchesMove(journal.run, entry) ? entry : undefined;
}

export async function waitForHostMoveRecovery(nodeId: string, environment: ConfigEnvironment, signal: AbortSignal,
  report: (line: string) => void, clock = systemRetryClock): Promise<void> {
  let problem: string | undefined;
  while (!signal.aborted) {
    try {
      if (await hostMoveRecovery(nodeId, environment) === undefined) return;
      problem = undefined;
    } catch (error) {
      if (!(error instanceof UnreadableHostFile)) throw error;
      if (problem !== error.message) report(error.message);
      problem = error.message;
    }
    await clock.wait(1_000, signal);
  }
}

async function committedStandby(config: RecoveryConfig, machine: string, environment: ConfigEnvironment) {
  const snapshot = await readRegistrySnapshot(resolveFleetStatePath(config.sidecar.fleet?.statePath, environment));
  if (snapshot.kind !== "present") throw new Error(`Cannot read the machine registry for move recovery (${snapshot.kind}).`);
  const [row, duplicate] = config.sidecar.fleet?.machines.filter(candidate => candidate.nodeId === machine) ?? [];
  const committed = snapshot.snapshot.admitted.find(row => row.nodeId === machine);
  if (row === undefined || duplicate !== undefined || committed === undefined) throw new Error("Cannot confirm the standby's committed credential.");
  const configured = await readMachineRegistryCredential(row.credentialPath);
  if (configured.nodeId !== machine || machineSecretHash(configured.secret) !== committed.secretHash
    || snapshot.snapshot.revokedHashes.includes(committed.secretHash)) throw new Error("The standby's credential differs from the committed registry.");
  return { snapshot: snapshot.snapshot, committed };
}

/** The old host can still answer its move after a restart, without opening a host store or browser route. */
export async function startHostMoveRecovery(config: RecoveryConfig, environment: ConfigEnvironment, report: (line: string) => void,
  readConfig: () => Promise<RecoveryConfig> = () => loadConfig({ environment })) {
  const nodeId = config.daemon.nodeId;
  const uplink = config.sidecar.fleet?.uplink ?? config.connector?.uplink;
  const entry = await hostMoveRecovery(nodeId, environment);
  if (uplink === undefined || entry === undefined || (await readHostStanding(environment, nodeId)).kind === "fault") return undefined;
  const { snapshot, committed } = await committedStandby(config, entry.machine, environment);
  const stillStandby = async (peer: string) => {
    const active = await hostMoveRecovery(nodeId, environment);
    if (active?.machine !== peer || !isSameMove(active, entry)) return false;
    const seen = await committedStandby(await readConfig(), peer, environment);
    return seen.committed.secretHash === committed.secretHash && seen.committed.credentialGeneration === committed.credentialGeneration;
  };
  const { ConnectorUplinkServer } = await import("./connector-uplink/server.ts");
  const route = createMoveRecordRoute(environment);
  return ConnectorUplinkServer.start({ bindHost: uplink.bindHost, port: uplink.port,
    verifier: new RevocableMachineRegistry({ ...snapshot, admitted: [committed] }), moveRecordOnly: true, helloTimeoutMs: config.sidecar.helloTimeoutMilliseconds,
    onDiagnostic: report, moveRecord: async (peer, program) => {
      if (program || !await stillStandby(peer)) return undefined;
      const turn = await route(peer);
      return turn === undefined ? undefined : { ...turn, async take(answer, stillAdmitted) {
        if (!await stillStandby(peer)) throw new Error("The standby no longer owns the recovery turn.");
        return turn.take(answer, stillAdmitted);
      } };
    } });
}

async function stepIsCurrent({ request, action }: GatewayStepCall, nodeId: string, environment: ConfigEnvironment): Promise<boolean> {
  const [journal, entries, seenAt] = await Promise.all([
    readProgramRun(ROLE_MOVE_RUN, environment), readRecordEntries(environment), programRunSeenAt(ROLE_MOVE_RUN, environment),
  ]);
  if (journal.kind !== "run" || journal.run.end !== null || journal.run.id !== `gateways-${request.number}`
    || journal.run.startedAt !== request.runStartedAt || seenAt === undefined
    || Math.abs(Date.now() - seenAt) >= PROGRAM_RUN_SILENT_AFTER_MILLISECONDS) return false;
  const goingBack = journal.run.direction === "back" || await readRoleMoveDecision(journal.run, environment) === "go-back";
  if (action === "cancel") {
    if (!goingBack || (request.phase !== "pre-open" && request.phase !== "open")) return false;
    if (request.phase === "open") {
      const latest = entries.findLast(entry => entry.role === "gateways");
      const original = latest?.outcome === "went-back"
        ? entries.map(entry => entry === latest ? { ...entry, outcome: "open" as const, receiverKey: request.receiverKey } : entry)
        : entries;
      return journal.run.recordAt === request.recordAt && permitsGatewayStep(request, nodeId, original);
    }
  }
  if (!permitsGatewayStep(request, nodeId, entries)) return false;
  if (request.phase === "went-back") return journal.run.direction === "back" && journal.run.recordAt === request.recordAt;
  if (goingBack && action !== "cancel") return false;
  if (request.phase !== "pre-open") return journal.run.recordAt === request.recordAt
    && ((request.step !== "pack" && request.step !== "unpack") || roleMoveHeldSource(journal.run))
    && await approvedImageStep(request, journal.run, environment);
  const previous = entries.findLast(entry => entry.role === "gateways");
  if (request.number !== (previous?.number ?? 0) + 1) return false;
  return preOpenStepIsCurrent(request, action, journal.run, entries, goingBack, environment);
}

async function approvedImageStep(request: GatewayStepCall["request"], run: ProgramRun, environment: ConfigEnvironment): Promise<boolean> {
  if (!["hold-source", "pack", "unpack"].includes(request.step)) return true;
  const view = await readSavedMoveView(environment);
  if (view?.accepted !== true || view.runId !== run.id || view.at !== request.recordAt
    || view.plan.role !== "gateways" || view.plan.from.nodeId !== request.old || view.plan.to.nodeId !== request.destination) {
    return request.approvedImageId === undefined;
  }
  const image = view.plan.customCodexImage;
  return request.approvedImageId === image && (image === undefined
    || await hasTriedCodexImage(environment, run.startedAt, request.number, view));
}

async function preOpenStepIsCurrent(request: GatewayStepCall["request"], action: GatewayStepCall["action"],
  run: ProgramRun, entries: readonly HostRecordEntry[], goingBack: boolean, environment: ConfigEnvironment): Promise<boolean> {
  if (isGatewayPrepare(request.step)) {
    const pair = run.gatewayPair;
    return (action === "cancel" || !goingBack) && request.recordAt === run.startedAt && pair?.old === request.old && pair.destination === request.destination
      && await gatewayMoveSourceMachine(entries, environment) === pair.old;
  }
  const [view, yes, shown] = await Promise.all([readSavedMoveView(environment), readMoveYes(environment), readHostMove(environment)]);
  return view?.accepted === true && view.runId === run.id && view.at === request.recordAt && yes?.at === view.at
    && Date.parse(view.at) >= Date.parse(run.startedAt)
    && view.plan.role === "gateways" && view.plan.from.nodeId === request.old && view.plan.to.nodeId === request.destination
    && shown !== undefined && yes.digest === movePlanDigest(view.plan) && yes.digest === movePlanDigest(shown.plan)
    && (!isGatewayImageStep(request.step) || (view.plan.customCodexImage === undefined ? request.image === undefined
      : request.image?.imageId === view.plan.customCodexImage && request.image.planDigest === yes.digest && request.image.receiverKey === view.imageReceiverKey));
}

async function gatewayStepTurn(asked: MoveQuestion, nodeId: string, environment: ConfigEnvironment, answering: Set<number>): Promise<MoveRecordTurn | undefined> {
  const { question, stepCall } = asked;
  if (stepCall === undefined || asked.save !== null || asked.makeKey || !await stepIsCurrent(stepCall, nodeId, environment)) return undefined;
  if ((await readMoveAnswer(environment))?.question === question) return nothingAsked;
  return { message: { question, save: null, stepCall }, async take(wire, stillAdmitted = () => true) {
    const answer = moveAnswerMessageSchema.parse(JSON.parse(wire));
    if (answer.question !== question || (answer.stepResult === undefined && answer.failed === undefined)
      || (answer.stepResult?.status === "ready" && stepCall.action === "poll")) throw new Error("Invalid gateway step answer.");
    const facts = answer.prepareFacts;
    const expectsFacts = isGatewayPrepare(stepCall.request.step) && stepCall.action !== "cancel" && answer.stepResult?.status === "done";
    if (expectsFacts !== (facts !== undefined)
      || facts !== undefined && (facts.attempt !== stepCall.request.attempt || facts.facts.step !== stepCall.request.step)) {
      throw new Error("Gateway prepare facts do not fit this step attempt.");
    }
    if (answering.has(question)) throw new Error("The gateway step turn is already being answered.");
    answering.add(question);
    try {
      if (!await stepIsCurrent(stepCall, nodeId, environment) || (await readMoveAnswer(environment))?.question === question
        || !isDeepStrictEqual(await readMoveQuestion(environment), asked) || !stillAdmitted()) {
        throw new Error("The gateway step turn is no longer current.");
      }
      await saveMoveAnswer({ ...answer, machine: nodeId }, environment);
      if (answer.stepResult?.status === "ready" && isDeepStrictEqual(await readMoveQuestion(environment), asked) && stillAdmitted()) {
        return { attempt: stepCall.request.attempt };
      }
      return undefined;
    } finally { answering.delete(question); }
  } };
}

export function createMoveRecordRoute(environment: ConfigEnvironment, localNodeId?: string): MoveRecordRoute {
  const answering = new Set<number>();
  const ownsMove = async (nodeId: string) => {
    const entries = await readRecordEntries(environment);
    const host = entries.findLast(({ role }) => role === "host");
    const gateways = entries.findLast(({ role }) => role === "gateways");
    return entries.some(entry => entry.role === "host" && entry.machine === localNodeId && entry.previousMachine === nodeId
      && (entry === host || entry.outcome === "done"))
      || (gateways?.previousMachine === nodeId && (gateways.outcome === "open" || gateways.outcome === "started"));
  };
  return async (nodeId, program) => {
    if (program) return localNodeId === undefined || !await ownsMove(nodeId) ? undefined : {
      message: { question: null }, awaitsReply: true,
      async take(answer, stillAdmitted = () => true) {
        const report = moveProgramReportSchema.parse(JSON.parse(answer));
        const entries = await readRecordEntries(environment);
        const latest = entries.findLast(({ role }) => role === report.entry.role);
        const own = entries.find(entry => entry.previousMachine === nodeId && isSameMove(entry, report.entry));
        if (own === undefined) throw new Error("The machine does not own this move.");
        if (report.kind === "alive") {
          const move = await readRunningMove(environment);
          if (move === undefined || !isSameMove(own, move)) throw new Error("The move is no longer running.");
          heardRemoteMoveProgram(move, environment);
          return undefined;
        }
        if (own.role !== "host" || own.machine !== localNodeId) throw new Error("This is not the host receiving that move.");
        if (report.kind === "read") {
          if (own !== latest || (own.outcome !== "open" && own.outcome !== "started")) throw new Error("The move is over.");
          return entries;
        }
        const { plan } = report;
        if (plan !== undefined && (plan.role !== "host" || plan.from.nodeId !== nodeId || plan.to.nodeId !== localNodeId || Date.parse(plan.madeAt) > Date.parse(own.at))) {
          throw new Error("The plan does not fit the move outcome.");
        }
        await underMoveRunLock(environment, async () => {
          const checkAdmission = () => { if (!stillAdmitted()) throw new Error("The move sender is no longer admitted."); };
          await saveReceivedMoveEnd(report.entry, report.journal, environment, undefined, plan === undefined ? undefined : async () => {
            const current = await readHostMove(environment);
            if (current === undefined || Date.parse(current.plan.madeAt) <= Date.parse(plan.madeAt)) {
              checkAdmission();
              await writeHostMove({ plan, seenAt: own.at }, environment, { flushFolder: true });
            }
          }, checkAdmission);
        });
        return undefined;
      },
    };
    // A move that was given up may have left its last save, which would hand out a role that was since given elsewhere.
    const reading = await readProgramRun(ROLE_MOVE_RUN, environment);
    if (reading.kind === "unreadable") throw new Error(`Can't read ${reading.path}: ${reading.cause}`);
    const asked = await readMoveQuestion(environment);
    if (asked?.machine === nodeId && asked.stepCall !== undefined) return gatewayStepTurn(asked, nodeId, environment, answering);
    const backed = reading.kind === "run" && reading.run.end === "went-back" && asked?.save?.role === "host"
      && reading.run.id === `host-${String(asked.save.number)}` && asked.save.entries.some(entry =>
        entry.role === "host" && entry.number === asked.save?.number && entry.at === reading.run.recordAt
        && entry.machine === nodeId && entry.previousMachine === localNodeId && entry.outcome === "went-back");
    if (!backed && !(await readMoveMachines(environment)).includes(nodeId)) return undefined;
    if (reading.kind !== "run" || isMoveReplaced(reading.run.id, await readRecordEntries(environment))) return nothingAsked;
    if (asked?.machine !== nodeId || (await readMoveAnswer(environment))?.question === asked.question) return nothingAsked;
    const { question, save, makeKey } = asked;
    return {
      message: save === null ? { question, save, ...makeKey && { makeKey } } : { question, save: { role: save.role, number: save.number }, entries: save.entries },
      async take(answer, stillAdmitted = () => true) {
        const parsed = moveAnswerMessageSchema.parse(JSON.parse(answer));
        if (parsed.question !== question) throw new Error("The answer is to another question.");
        if (parsed.prepareFacts !== undefined) throw new Error("The question did not ask for prepare facts.");
        // A late answer must not replace the one to the question asked since.
        if ((await readMoveQuestion(environment))?.question !== question) return;
        if (!stillAdmitted()) throw new Error("The move sender is no longer admitted.");
        // A still later question between these two lines goes unanswered: "open" then turns back, a later step waits.
        await saveMoveAnswer({ ...parsed, machine: nodeId }, environment);
      },
    };
  };
}
