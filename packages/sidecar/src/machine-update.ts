import { PRODUCT_NAME } from "@cairn/contract/config-values";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { updateHoldReason, machineUpdateOutcome, type ErrorMessage, type MachineUpdateRun, type ServerMessage } from "@cairn/contract";
import { readUpdatesHeldSync } from "@cairn/contract/program-run";
import { createCommandRuns, SLOW_MS, unrefTimer, type AskRunOptions } from "./ask-run.ts";
import { runEnded, runView } from "./ask-run-store.ts";
import { askTransaction } from "./ask-transaction.ts";
import { findUpdate, insertUpdate, latestUpdate, latestUpdates, readUpdateOutput, removeUpdateOutput, removeUpdates,
  saveUpdate, saveUpdateOutput, terminalUpdate, unfinishedUpdates, updateOutputNodes, type UpdateRun } from "./machine-update-store.ts";
import { uncertain, type MachineCheck } from "./machine-check.ts";
import { createOperatorList } from "./operator-list.ts";
import { live, SIGN_IN, type Failure } from "./terminal-operator.ts";
import type { RouterDispositionTable } from "./router/router.ts";
import type { MachineUpdate, UpdateBlock, UpdateHold } from "./update-command.ts";

export type MachineUpdateOptions = AskRunOptions & Readonly<{
  /** Undefined for a machine with nothing to update to, the host and Linux included. Read at the click. */
  updateFor: (nodeId: string) => MachineUpdate | undefined;
  /** Hears each machine whose `lastUpdateFailed` answer changed. */
  onFailedChange?: ((nodeId: string) => void) | undefined;
  /** Called for each machine whose run starts or stops holding back its Update. */
  onBusyChange?: ((nodeId: string) => void) | undefined;
  /** Why every update is held back: a move of the host or the gateways, or nobody can tell. Read at the click. */
  moving: () => UpdateHold | undefined;
  /** Called once `checkMove` finds that a move began or ended. */
  onMoveChange?: (() => void) | undefined;
  /** The machines admitted now; undefined while the fleet state cannot be read. */
  admitted: () => ReadonlySet<string> | undefined;
  /** Whether the machine is connected and opens terminals now. */
  opensTerminals: (nodeId: string) => boolean;
  /** Whether the connected machine runs commands at all, also before it acknowledges a raised fence. */
  runsCommands: (nodeId: string) => boolean;
  /** Each machine's build from the hellos that came before these updates were made. */
  reportedBuilds?: ReadonlyMap<string, string> | undefined;
  /** The build this host runs; a check of any other build is dropped. */
  hostBuild: string | undefined;
  /** The agent kinds a machine has now, read at the click. */
  installedKinds: (nodeId: string) => readonly string[];
  /** The host's check of one machine. */
  check: MachineCheck;
}>;

type Click = Readonly<{ nodeId: string; runId: string; build: string; endedRunId?: string | undefined }>;

/** Of a stopping host's 10 seconds, the drain takes up to 5 and closing the pages 2, which leaves one spare. */
const STOP_WAIT_MS = 2_000;
/** Asked for each machine at each status, so an unreadable file is logged once, and again only after it could be read. */
export function updateHoldReader(environment: NodeJS.ProcessEnv, diagnostics: (error: Error) => void): () => UpdateHold | undefined {
  let logged: string | undefined;
  return () => {
    const failures: Error[] = [];
    const held = readUpdatesHeldSync(environment, (error) => failures.push(error));
    const [failure] = failures;
    if (failure !== undefined && failure.message !== logged) diagnostics(failure);
    logged = failure?.message;
    return held;
  };
}

const FULL_COMMIT = /^[a-f0-9]{40}$/u;
const UNAVAILABLE: Failure = { code: "internal", message: "Machine updates unavailable" };
const NO_UPDATE: Failure = { code: "validation-failed", message: "No update for this machine" };
const NO_TERMINAL: Failure = { code: "machine-not-connected", message: "Machine cannot open a terminal" };
const HELD: Readonly<Record<UpdateHold, Failure>> = {
  "moving": { code: "validation-failed", message: updateHoldReason("moving") },
  "move-stuck": { code: "validation-failed", message: updateHoldReason("move-stuck") },
  "move-unknown": { code: "validation-failed", message: updateHoldReason("move-unknown") },
};
const NEEDS_PASSWORD: Failure = { code: "validation-failed", message: "Needs the Mac password" };

const NO_CHECK: Failure = { code: "not-found", message: "No check for this machine" };
const OTHER_BUILD: Failure = { code: "validation-failed", message: "New build. Click Update again" };

const view = (run: UpdateRun): MachineUpdateRun => ({ ...runView(run), nodeId: run.nodeId, wantedBuild: run.wantedBuild,
  ...(run.reportedBuild === undefined ? {} : { reportedBuild: run.reportedBuild }),
  ...(run.check === undefined ? {} : { check: run.check }) });

export type MachineUpdates = ReturnType<typeof createMachineUpdates>;

/** Updates one machine at a click, with the runner of the asks. Only a live operator starts, sees or reads an update. */
export function createMachineUpdates(options: MachineUpdateOptions) {
  const { diagnostics, timer = unrefTimer } = options;
  const listeners = new Set<() => void>();
  /** The machines whose `lastUpdateFailed` answer is yes, as last told. */
  const failed = new Set<string>();
  /** Machines with a run that was going or awaiting a report when last told. */
  const busy = new Set<string>();
  const isBusy = (run: UpdateRun | undefined): boolean =>
    run !== undefined && ["unfinished", "waiting", "checking"].includes(machineUpdateOutcome(run));
  /** The checks that are going, one at most for each machine. */
  const checks = new Map<string, Readonly<{ runId: string; controller: AbortController }>>();
  /** Every check that has not answered yet, the aborted ones included: their helpers may still be cleaning up. */
  const unanswered = new Set<Promise<void>>();
  let stopping = false;
  const report = (error: unknown) => diagnostics(`Machine update failed: ${error instanceof Error ? error.message : String(error)}`);

  /** Only the output depends on this file, so a broken one stops nothing else. */
  function withOutputs(use: (outputs: DatabaseSync) => void): void {
    try {
      const outputs = options.outputs();
      if (outputs !== undefined) use(outputs);
    } catch (error: unknown) {
      report(error);
    }
  }

  /** A run for another build than the host's that reached it without a pass. Its terminal is closed first. */
  const isSuperseded = (run: UpdateRun): boolean => run.expectKinds !== undefined && run.wantedBuild !== options.hostBuild
    && run.reportedBuild === run.wantedBuild && machineUpdateOutcome(run) !== "unfinished" && run.close !== "due"
    && run.check?.state !== "passed";

  /** Marks a run whose machine has reached the wanted build, and starts the check of a marked run. */
  function advanceCheck(db: DatabaseSync, nodeId: string): UpdateRun | undefined {
    let run = latestUpdate(db, nodeId);
    // A host that was updated meanwhile offers its newer build, and a run with no pass must never read "Updated".
    if (run !== undefined && isSuperseded(run)) {
      removeUpdates(db, nodeId);
      run = undefined;
    }
    if (run?.expectKinds !== undefined && run.check === undefined && machineUpdateOutcome(run) === "updated") {
      run = { ...run, check: { state: "checking" } };
      saveUpdate(db, run);
    }
    const going = checks.get(nodeId);
    if (going !== undefined && (going.runId !== run?.runId || run.check === undefined)) {
      going.controller.abort();
      checks.delete(nodeId);
    }
    if (run?.check?.state === "checking" && run.wantedBuild === options.hostBuild && !checks.has(nodeId) && !stopping) startCheck(run);
    return run;
  }

  function startCheck({ nodeId, runId, wantedBuild, expectKinds = [] }: UpdateRun): void {
    const controller = new AbortController();
    checks.set(nodeId, { runId, controller });
    const finish = (verdict: NonNullable<UpdateRun["check"]>) => {
      // After a close or for a run that is gone, the next host or nobody wants this answer.
      if (controller.signal.aborted) return;
      const saved = guarded(false, db => {
        const run = latestUpdate(db, nodeId);
        const wanted = run?.runId === runId && run.check?.state === "checking";
        if (wanted) saveUpdate(db, { ...run, check: verdict });
        checks.delete(nodeId);
        if (wanted) changed(db, nodeId);
        return true;
      });
      // Until it is saved the check counts as going, so no second one starts.
      if (!saved) timer(() => finish(verdict), SLOW_MS);
    };
    const answered: Promise<void> = options.check({ nodeId, build: wantedBuild, kinds: expectKinds }, controller.signal)
      .then(finish, (error: unknown) => {
        report(error);
        finish(uncertain("check-failed", "The check could not run."));
      }).finally(() => { unanswered.delete(answered); });
    unanswered.add(answered);
  }

  /**
   * Ends the checks for a host that is stopping: nothing is saved from now on, so the next host starts them again.
   * Resolves once their helpers have ended, or after a short wait. Undefined when there is nothing to wait for.
   */
  function stopChecks(): Promise<void> | undefined {
    stopping = true;
    for (const { controller } of checks.values()) controller.abort();
    if (unanswered.size === 0) return undefined;
    return new Promise(resolve => {
      const cancel = timer(resolve, STOP_WAIT_MS);
      void Promise.allSettled(unanswered).then(() => {
        cancel();
        resolve();
      });
    });
  }

  function changed(db: DatabaseSync, nodeId: string): void {
    const run = advanceCheck(db, nodeId);
    if (run === undefined || machineUpdateOutcome(run) === "updated") withOutputs(outputs => removeUpdateOutput(outputs, nodeId));
    for (const listener of listeners) listener();
    if (mark(busy, nodeId, isBusy(run))) options.onBusyChange?.(nodeId);
    if (mark(failed, nodeId, run !== undefined && machineUpdateOutcome(run) === "failed")) options.onFailedChange?.(nodeId);
  }

  /** Whether the set changed. */
  function mark(set: Set<string>, nodeId: string, member: boolean): boolean {
    if (member === set.has(nodeId)) return false;
    if (member) set.add(nodeId);
    else set.delete(nodeId);
    return true;
  }

  const { database, start, ...runs } = createCommandRuns<UpdateRun>(options, {
    label: "Machine update", terminalLabel: `${PRODUCT_NAME} update`, nameOf: ({ runId }) => `run ${runId}`,
    terminalRun: terminalUpdate, unfinishedRuns: unfinishedUpdates,
    saveRun(db, run) {
      saveUpdate(db, run);
      changed(db, run.nodeId);
    },
    saveOutput(db, run, output) {
      const outputs = options.outputs();
      if (outputs !== undefined && latestUpdate(db, run.nodeId)?.runId === run.runId) saveUpdateOutput(outputs, run, output);
    },
    openOutputs() {
      const db = database();
      if (db === undefined) return;
      withOutputs(outputs => {
        for (const nodeId of updateOutputNodes(outputs)) {
          const run = latestUpdate(db, nodeId);
          if (run === undefined || machineUpdateOutcome(run) === "updated" || readUpdateOutput(outputs, run) === undefined) {
            removeUpdateOutput(outputs, nodeId);
          }
        }
      });
    },
  });

  /** For the fleet's own events, which must go on when this database cannot be used. */
  function guarded<Result>(fallback: Result, use: (db: DatabaseSync) => Result): Result {
    try {
      const db = database();
      return db === undefined ? fallback : use(db);
    } catch (error: unknown) {
      report(error);
      return fallback;
    }
  }

  function check(nodeId: string, isReady: (nodeId: string) => boolean): Failure | MachineUpdate {
    const update = options.admitted()?.has(nodeId) === true ? options.updateFor(nodeId) : undefined;
    if (update === undefined) return NO_UPDATE;
    const held = options.moving();
    if (held !== undefined) return HELD[held];
    // Before the terminal: a refused machine opens none, and its copied command still asks for the password.
    if (update.needsPassword === true) return NEEDS_PASSWORD;
    return isReady(nodeId) ? update : NO_TERMINAL;
  }

  /** `command` is present only for a run this click created. */
  const begin = (db: DatabaseSync, { nodeId, runId, build, endedRunId }: Click): Failure | { run: UpdateRun; command?: string } =>
    askTransaction(db, () => {
      const repeated = findUpdate(db, nodeId, runId);
      if (repeated !== undefined) return { run: repeated };
      const current = latestUpdate(db, nodeId);
      // Another update starts only for a click made after its page showed how the latest one ended.
      // Nor while the latest one still waits for the machine's report.
      if (current !== undefined && (current.runId !== endedRunId || isBusy(current))) return { run: current };
      const update = check(nodeId, options.opensTerminals);
      if ("code" in update) return update;
      if (update.build !== build) return OTHER_BUILD;
      const run: UpdateRun = { runId, terminalId: randomUUID(), nodeId, state: "opening", close: "later", wantedBuild: update.build,
        expectKinds: options.installedKinds(nodeId) };
      insertUpdate(db, run);
      return { run, command: update.command };
    });

  const listMessage = (requestId: string): ServerMessage => guarded<ServerMessage>({ type: "error", requestId, ...UNAVAILABLE },
    db => ({ type: "machine.update.list", requestId, runs: latestUpdates(db).map(view) }));
  const list = createOperatorList({
    live, message: listMessage, timer: options.timer,
    signedOut: requestId => ({ type: "error", requestId, ...SIGN_IN }),
    onChange: push => { listeners.add(push); return () => { listeners.delete(push); }; },
  });

  /** The same run's check once more. */
  function recheck(db: DatabaseSync, nodeId: string, runId: string): UpdateRun | Failure {
    const run = latestUpdate(db, nodeId);
    if (run?.runId !== runId || run.check === undefined) return NO_CHECK;
    if (run.check.state !== "failed") return run;
    const next: UpdateRun = { ...run, check: { state: "checking" } };
    saveUpdate(db, next);
    changed(db, nodeId);
    return next;
  }

  const dispositions: Pick<RouterDispositionTable, "machine.update.check" | "machine.update.run" | "machine.update.output" | "machine.update.subscribe"> = {
    "machine.update.run": { kind: "handler", handle(message, context) {
      const { requestId, nodeId } = message;
      const fail = ({ code, message: text }: { code: ErrorMessage["code"]; message: string }) =>
        context.send({ type: "error", requestId, code, message: text });
      if (!live(context)) return fail(SIGN_IN);
      const begun = guarded<ReturnType<typeof begin>>(UNAVAILABLE, db => begin(db, message));
      if ("code" in begun) return fail(begun);
      context.send({ type: "machine.update.result", requestId, result: { kind: "run", run: view(begun.run) } });
      if (begun.command === undefined) return;
      // An earlier run's output goes at the click that replaces it.
      withOutputs(outputs => removeUpdateOutput(outputs, nodeId));
      guarded(undefined, db => changed(db, nodeId));
      start(begun.run, { nodeId, folder: ".", text: begun.command }, requestId, context);
    } },
    "machine.update.check": { kind: "handler", handle({ requestId, nodeId, runId }, context) {
      if (!live(context)) return context.send({ type: "error", requestId, ...SIGN_IN });
      const run = guarded<ReturnType<typeof recheck>>(UNAVAILABLE, db => recheck(db, nodeId, runId));
      context.send("code" in run ? { type: "error", requestId, ...run }
        : { type: "machine.update.result", requestId, result: { kind: "run", run: view(run) } });
    } },
    "machine.update.output": { kind: "handler", handle({ requestId, nodeId }, context) {
      if (!live(context)) return context.send({ type: "error", requestId, ...SIGN_IN });
      context.send(guarded<ServerMessage>({ type: "error", requestId, ...UNAVAILABLE }, db => {
        const run = latestUpdate(db, nodeId);
        const outputs = options.outputs();
        const output = run === undefined || outputs === undefined ? undefined : readUpdateOutput(outputs, run);
        return run === undefined || output === undefined ? { type: "error", requestId, code: "not-found", message: "Output not kept" }
          : { type: "machine.update.result", requestId, result: { kind: "output", nodeId, runId: run.runId, output } };
      }));
    } },
    "machine.update.subscribe": { kind: "handler", handle({ requestId }, context) {
      if (live(context)) list.subscribe(requestId, context);
      else context.send({ type: "error", requestId, ...SIGN_IN });
    } },
  };

  /** Every hello that names a build, in any order with the exit code. A finished update keeps the build it reached. */
  function reported(nodeId: string, build: string): void {
    guarded(undefined, db => {
      const run = latestUpdate(db, nodeId);
      if (run === undefined || run.reportedBuild === build) return;
      // A check that has not passed goes with its build; the wanted build is then checked afresh.
      const movedOn = run.check !== undefined && run.check.state !== "passed" && FULL_COMMIT.test(build);
      if (!movedOn && (run.check !== undefined || machineUpdateOutcome(run) === "updated")) return;
      saveUpdate(db, { ...run, reportedBuild: build, check: undefined });
      changed(db, nodeId);
    });
  }
  /** A removed machine takes its updates with it. */
  function keepAdmitted(): void {
    const admitted = options.admitted();
    if (admitted === undefined) return;
    guarded(undefined, db => {
      for (const { nodeId } of latestUpdates(db)) {
        if (admitted.has(nodeId)) continue;
        removeUpdates(db, nodeId);
        changed(db, nodeId);
      }
    });
  }

  let wasMoving = options.moving();
  /** The move program writes the record from another process, so its begin and end are polled. */
  function checkMove(): void {
    const isMoving = options.moving();
    if (isMoving === wasMoving) return;
    wasMoving = isMoving;
    options.onMoveChange?.();
  }

  /** The terminals first, then each check that a stopped host left going. */
  function resume(): void {
    runs.resume();
    guarded(undefined, db => {
      for (const { nodeId } of latestUpdates(db)) changed(db, nodeId);
    });
  }

  function close(): void {
    void stopChecks();
    runs.close();
  }

  guarded(undefined, db => {
    for (const run of latestUpdates(db)) {
      mark(failed, run.nodeId, machineUpdateOutcome(run) === "failed");
      mark(busy, run.nodeId, isBusy(run));
    }
  });
  // The fleet was loaded before these updates were made, so a machine that left while the host was stopped goes now.
  keepAdmitted();
  for (const [nodeId, build] of options.reportedBuilds ?? []) reported(nodeId, build);

  return {
    ...runs,
    resume,
    close,
    stopChecks,
    dispositions,
    disconnect: list.disconnect,
    reported,
    /** Each machine's latest run, as the update list sends it; undefined when it cannot be read. */
    latest: (): MachineUpdateRun[] | undefined => guarded(undefined, db => latestUpdates(db).map(view)),
    lastUpdateFailed: (nodeId: string): boolean => guarded(false, db => {
      const run = latestUpdate(db, nodeId);
      return run !== undefined && machineUpdateOutcome(run) === "failed";
    }),
    keepAdmitted,
    checkMove,
    /** Whether a terminal holds an update that a close would end. */
    isGoing: (terminalId: string): boolean => guarded(false, db => {
      const run = terminalUpdate(db, terminalId);
      return run !== undefined && !runEnded(run);
    }),
    /** Why the page shows no Update for a machine that has a command. A click also needs the machine ready now. */
    updateBlocked(nodeId: string): UpdateBlock | undefined {
      // A refused machine sends no report, so its waiting run would block it forever.
      if (guarded(false, db => isBusy(latestUpdate(db, nodeId))) && options.updateFor(nodeId) !== undefined
        && options.runsCommands(nodeId)) return "updating";
      const checked = check(nodeId, options.runsCommands);
      if (checked === HELD.moving) return "moving";
      if (checked === HELD["move-stuck"]) return "move-stuck";
      if (checked === HELD["move-unknown"]) return "move-unknown";
      if (checked === NEEDS_PASSWORD) return "mac-password";
      return checked === NO_TERMINAL ? "no-terminal" : undefined;
    },
  };
}
