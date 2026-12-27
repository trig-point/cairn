import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { machineUpdateOutcome, type ErrorMessage, type MachineUpdateRun, type ServerMessage } from "@cairn/contract";
import { createCommandRuns, type AskRunOptions } from "./ask-run.ts";
import { runEnded, runView } from "./ask-run-store.ts";
import { askTransaction } from "./ask-transaction.ts";
import { findUpdate, insertUpdate, latestUpdate, latestUpdates, readUpdateOutput, removeUpdateOutput, removeUpdates,
  saveUpdate, saveUpdateOutput, terminalUpdate, unfinishedUpdates, updateOutputNodes, type UpdateRun } from "./machine-update-store.ts";
import { createOperatorList } from "./operator-list.ts";
import { live, SIGN_IN, type Failure } from "./terminal-operator.ts";
import type { RouterDispositionTable } from "./router/router.ts";
import type { MachineUpdate } from "./update-command.ts";

export type MachineUpdateOptions = AskRunOptions & Readonly<{
  /** Undefined for a machine with nothing to update to, the host and Linux included. Read at the click. */
  updateFor: (nodeId: string) => MachineUpdate | undefined;
  /** Hears each machine whose `lastUpdateFailed` answer changed. */
  onFailedChange?: ((nodeId: string) => void) | undefined;
  /** The machines admitted now; undefined while the fleet state cannot be read. */
  admitted: () => ReadonlySet<string> | undefined;
  /** Whether the machine is connected and opens terminals now. */
  opensTerminals: (nodeId: string) => boolean;
  /** Each machine's build from the hellos that came before these updates were made. */
  reportedBuilds?: ReadonlyMap<string, string> | undefined;
}>;

type Click = Readonly<{ nodeId: string; runId: string; endedRunId?: string | undefined }>;

const UNAVAILABLE: Failure = { code: "internal", message: "Machine updates unavailable" };
const NO_UPDATE: Failure = { code: "validation-failed", message: "No update for this machine" };
const NO_TERMINAL: Failure = { code: "machine-not-connected", message: "Machine cannot open a terminal" };

const view = (run: UpdateRun): MachineUpdateRun => ({ ...runView(run), nodeId: run.nodeId, wantedBuild: run.wantedBuild,
  ...(run.reportedBuild === undefined ? {} : { reportedBuild: run.reportedBuild }) });

export type MachineUpdates = ReturnType<typeof createMachineUpdates>;

/** Updates one machine at a click, with the runner of the asks. Only a live operator starts, sees or reads an update. */
export function createMachineUpdates(options: MachineUpdateOptions) {
  const { diagnostics } = options;
  const listeners = new Set<() => void>();
  /** The machines whose `lastUpdateFailed` answer is yes, as last told. */
  const failed = new Set<string>();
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

  function changed(db: DatabaseSync, nodeId: string): void {
    const run = latestUpdate(db, nodeId);
    if (run === undefined || machineUpdateOutcome(run) === "updated") withOutputs(outputs => removeUpdateOutput(outputs, nodeId));
    for (const listener of listeners) listener();
    const isFailed = run !== undefined && machineUpdateOutcome(run) === "failed";
    if (isFailed === failed.has(nodeId)) return;
    if (isFailed) failed.add(nodeId);
    else failed.delete(nodeId);
    options.onFailedChange?.(nodeId);
  }

  const { database, start, ...runs } = createCommandRuns<UpdateRun>(options, {
    label: "Machine update", nameOf: ({ runId }) => `run ${runId}`,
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

  function check(nodeId: string): Failure | MachineUpdate {
    const update = options.admitted()?.has(nodeId) === true ? options.updateFor(nodeId) : undefined;
    if (update === undefined) return NO_UPDATE;
    return options.opensTerminals(nodeId) ? update : NO_TERMINAL;
  }

  /** `command` is present only for a run this click created. */
  const begin = (db: DatabaseSync, { nodeId, runId, endedRunId }: Click): Failure | { run: UpdateRun; command?: string } =>
    askTransaction(db, () => {
      const repeated = findUpdate(db, nodeId, runId);
      if (repeated !== undefined) return { run: repeated };
      const current = latestUpdate(db, nodeId);
      // Another update starts only for a click made after its page showed how the latest one ended.
      if (current !== undefined && (current.runId !== endedRunId || !runEnded(current))) return { run: current };
      const update = check(nodeId);
      if ("code" in update) return update;
      const run: UpdateRun = { runId, terminalId: randomUUID(), nodeId, state: "opening", close: "later", wantedBuild: update.build };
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

  const dispositions: Pick<RouterDispositionTable, "machine.update.run" | "machine.update.output" | "machine.update.subscribe"> = {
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
      if (run === undefined || run.reportedBuild === build || machineUpdateOutcome(run) === "updated") return;
      saveUpdate(db, { ...run, reportedBuild: build });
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

  guarded(undefined, db => {
    for (const run of latestUpdates(db)) if (machineUpdateOutcome(run) === "failed") failed.add(run.nodeId);
  });
  // The fleet was loaded before these updates were made, so a machine that left while the host was stopped goes now.
  keepAdmitted();
  for (const [nodeId, build] of options.reportedBuilds ?? []) reported(nodeId, build);

  return {
    ...runs,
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
  };
}
