import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { Deadline, monotonicNowMs, type MonotonicClock } from "@cairn/herdr-client";
import { operatorAskResultSchema, type ErrorMessage } from "@cairn/contract";
import { askIsOpen, readOutput, saveOutput } from "./ask-output.ts";
import { findRun, latestRun, runEnded, runView, saveRun, terminalRun, unfinishedRuns, type AskRun } from "./ask-run-store.ts";
import type { MachineAuthorityRegistry } from "./connector-uplink/machine-authority.ts";
import type { FenceReadinessTimer } from "./connector-uplink/fence-readiness.ts";
import { askTransaction } from "./ask-transaction.ts";
import { callerOf, live, notSentText, SIGN_IN, type createTerminalOperator, type Failure } from "./terminal-operator.ts";
import type { TerminalProtection, TerminalRecord } from "./terminal-record.ts";
import type { RouterDispositionTable, RouterHandlerContext } from "./router/router.ts";

const askSchema = operatorAskResultSchema.shape.result.options[1].shape.ask;
type Command = NonNullable<ReturnType<typeof askSchema.parse>["command"]>;

export type AskRunOptions = Readonly<{
  database: () => DatabaseSync | undefined;
  /** The file that holds output, apart from the ask database. */
  outputs: () => DatabaseSync | undefined;
  record: Pick<TerminalRecord, "rows">;
  protection: Pick<TerminalProtection, "reconcile">;
  authority: Pick<MachineAuthorityRegistry, "dispatch">;
  terminal: Pick<ReturnType<typeof createTerminalOperator>, "open" | "close">;
  /** The budget of one terminal.run or terminal.run.read. */
  deadlineMs: number;
  diagnostics: (message: string) => void;
  timer?: FenceReadinessTimer | undefined;
  monotonicNow?: MonotonicClock | undefined;
}>;

const WATCH_MS = 1_000;
const SLOW_MS = 5_000;
const SLOW_AFTER_MS = 60_000;
/** A run goes on without its page, so it acts under no page's owner ID. */
const RUNNER = "ask-run";
const STILL_OPEN = "Still open: close this terminal in Herdr";
const CLOSED = "Terminal closed";
const SIGNED_OUT = "Page closed or signed out";
/** The refusals that a closed page or an ended sign-in causes. */
const OPERATOR_REFUSALS: ReadonlySet<unknown> = new Set(["not-authorized", "operator-session-required"]);

const unrefTimer: FenceReadinessTimer = (callback, delayMs) => {
  const timeout = setTimeout(callback, delayMs);
  timeout.unref();
  return () => { clearTimeout(timeout); };
};

const reasonOf = (settlement: object): unknown => {
  const reason = "reason" in settlement ? settlement.reason : undefined;
  return typeof reason === "object" && reason !== null && "code" in reason ? reason.code : reason;
};

type Click = Readonly<{ askId: string; runId: string; updatedAt: string; endedRunId?: string | undefined }>;

/** `command` is present only for a run this click created. */
function beginRun(db: DatabaseSync, { askId, runId, updatedAt, endedRunId }: Click): Failure | { run: AskRun; command?: Command } {
  return askTransaction(db, () => {
    const repeated = findRun(db, askId, runId);
    if (repeated !== undefined) return { run: repeated };
    const row = db.prepare("SELECT record FROM asks WHERE id = ?").get(askId);
    if (row === undefined) return { code: "not-found" as const, message: "Ask not found" };
    const ask = askSchema.pick({ status: true, updatedAt: true, command: true }).parse(JSON.parse(String(row.record)));
    const refuse = (message: string) => ({ code: "validation-failed" as const, message });
    if (ask.status !== "open") return refuse("Ask is closed");
    if (ask.updatedAt !== updatedAt) return refuse("Ask changed. Review it again.");
    const { command } = ask;
    if (command === undefined) return refuse("Ask has no command");
    const current = latestRun(db, askId);
    // A command runs again only for a click made after its page showed how the latest run ended.
    if (current !== undefined && (current.runId !== endedRunId || !runEnded(current))) return { run: current };
    const run: AskRun = { askId, runId, terminalId: randomUUID(), nodeId: command.nodeId, state: "opening", close: "later" };
    saveRun(db, run);
    return { run, command };
  });
}

/**
 * Runs an ask's command once in a terminal of its own, watches it and closes the terminal.
 * Opening and typing need the operator who clicked; from then on the run's row is the permission.
 */
export function createAskRuns(options: AskRunOptions) {
  const { record, protection, authority, terminal, diagnostics, timer = unrefTimer, monotonicNow = monotonicNowMs } = options;
  const timers = new Map<string, () => void>();
  const watchedSince = new Map<string, number>();
  /** Why a run has to end as not started, kept until that is saved. */
  const givingUp = new Map<string, string>();
  let closed = false;

  const database = (): DatabaseSync | undefined => closed ? undefined : options.database();
  const rowOf = (terminalId: string) => record.rows()?.find(row => row.id === terminalId);
  const deadline = () => Deadline.after(options.deadlineMs, monotonicNow);
  const caller = (nodeId: string) => callerOf(nodeId, { ownerId: RUNNER });
  const report = (error: unknown) => diagnostics(`Ask run failed: ${error instanceof Error ? error.message : String(error)}`);

  /** Undefined once the sidecar is closing: the next one reads the row and goes on from there. */
  function change(run: AskRun, patch: Partial<AskRun>): AskRun | undefined {
    const db = database();
    if (db === undefined) return undefined;
    const next: AskRun = { ...run, ...patch };
    saveRun(db, next);
    if (next.state !== run.state) {
      const exit = next.exitCode === undefined ? "" : `, exit code ${String(next.exitCode)}`;
      diagnostics(`Ask run: ask ${next.askId} on ${next.nodeId} is ${next.state}${exit}`);
    }
    return next;
  }

  const later = (terminalId: string, delayMs: number) => {
    if (closed) return;
    timers.get(terminalId)?.();
    timers.set(terminalId, timer(() => {
      timers.delete(terminalId);
      void attempt(terminalId);
    }, delayMs));
  };

  /** Never rejects: what fails, a full disk included, is tried again on the timer. */
  const attempt = (terminalId: string): Promise<void> => step(terminalId).catch((error: unknown) => {
    report(error);
    later(terminalId, SLOW_MS);
  });

  const watch = (terminalId: string) => {
    const since = watchedSince.get(terminalId) ?? monotonicNow();
    watchedSince.set(terminalId, since);
    later(terminalId, monotonicNow() - since < SLOW_AFTER_MS ? WATCH_MS : SLOW_MS);
  };

  const output: Extract<RouterDispositionTable["operator.ask.output"], { kind: "handler" }> = { kind: "handler", handle({ requestId, askId }, context) {
    const fail = (code: ErrorMessage["code"], message: string) => context.send({ type: "error", requestId, code, message });
    if (!live(context)) return fail(SIGN_IN.code, SIGN_IN.message);
    const asks = database();
    const store = asks === undefined ? undefined : options.outputs();
    if (asks === undefined || store === undefined) return fail("internal", "Operator asks unavailable");
    const kept = askIsOpen(asks, askId) ? readOutput(store, askId) : undefined;
    if (kept === undefined) return fail("not-found", "Output not kept");
    const exitCode = findRun(asks, askId, kept.runId)?.exitCode;
    context.send({ type: "operator.ask.result", requestId, result: { kind: "output", askId, ...kept, ...(exitCode === undefined ? {} : { exitCode }) } });
  } };

  let lookupFailed = false;
  /** For the pane checks: a lookup that fails reads as "no run here", so an ordinary terminal never depends on this database. */
  const runOf = (terminalId: string): AskRun | undefined => {
    try {
      const db = database();
      const run = db === undefined ? undefined : terminalRun(db, terminalId);
      lookupFailed = false;
      return run;
    } catch (error: unknown) {
      // Asked at every key, so reported once until a lookup succeeds again.
      if (!lookupFailed) report(error);
      lookupFailed = true;
      return undefined;
    }
  };

  async function closeTerminal(run: AskRun): Promise<void> {
    const result = await terminal.close(run.terminalId, RUNNER, row => () => {
      const db = database();
      const current = rowOf(row.id);
      return db !== undefined && terminalRun(db, row.id)?.close === "due"
        && current?.paneId === row.paneId && current.terminalId === row.terminalId;
    });
    // A close that succeeds proves the terminal gone, whatever an earlier list failed to say.
    if (!("code" in result)) change(run, { close: "done", ...(run.note === STILL_OPEN ? { note: CLOSED } : {}) });
    else if (result.code === "not-found") change(run, { close: "done", note: STILL_OPEN });
    else later(run.terminalId, SLOW_MS);
  }

  /** The terminal is left alone: it is gone, or no close would reach it. */
  const end = (run: AskRun, note?: string) => { change(run, { state: "ended", close: "done", note }); };

  async function notStarted(run: AskRun, note: string): Promise<void> {
    givingUp.set(run.terminalId, note);
    await finish(run, { state: "not-started", note });
  }

  async function finish(run: AskRun, patch: Partial<AskRun>): Promise<void> {
    const next = change(run, { ...patch, close: "due" });
    if (next !== undefined) await closeTerminal(next);
  }

  /** Output that arrives after the ask was settled is dropped. */
  function keepOutput({ askId, runId }: AskRun, output: string): void {
    // Only the output depends on this file: the exit code is stored and the terminal closed without it.
    try {
      const asks = database();
      const store = asks === undefined ? undefined : options.outputs();
      if (asks !== undefined && store !== undefined && askIsOpen(asks, askId)) saveOutput(store, askId, runId, output);
    } catch (error: unknown) {
      report(error);
    }
  }

  async function read(run: AskRun): Promise<void> {
    const rows = record.rows();
    if (rows === undefined) return watch(run.terminalId);
    const row = rows.find(candidate => candidate.id === run.terminalId);
    if (row === undefined) return end(run);
    if (row.state !== "open" || run.nonce === undefined) return watch(run.terminalId);
    const outcome = authority.dispatch(run.nodeId, caller(run.nodeId), "terminal.run.read",
      { paneId: row.paneId, expectedTerminalId: row.terminalId, nonce: run.nonce }, { deadline: deadline(), mutation: false });
    if (outcome.kind === "refused") return watch(run.terminalId);
    const { settlement } = await outcome.settled;
    if (settlement.outcome === "ok" && settlement.result.ended) {
      // Before the state, so that a run shown as exited already has its output.
      keepOutput(run, settlement.result.output);
      return finish(run, { state: "exited", exitCode: settlement.result.exitCode });
    }
    if (settlement.outcome === "refused" && reasonOf(settlement) === "not-found") {
      const listed = await protection.reconcile(run.nodeId);
      const after = rowOf(run.terminalId);
      if (after === undefined) return end(run);
      // A list that changed nothing: another terminal holds the pane, as after a Herdr restart.
      if (listed && after.paneId === row.paneId && after.terminalId === row.terminalId) return end(run, STILL_OPEN);
    }
    watch(run.terminalId);
  }

  async function step(terminalId: string): Promise<void> {
    const db = database();
    const run = db === undefined ? undefined : terminalRun(db, terminalId);
    if (run === undefined) return;
    if (run.close === "due") return closeTerminal(run);
    // No timer runs while a launch works, so an "opening" row here is one whose launch gave up.
    const note = givingUp.get(terminalId) ?? (run.state === "opening" ? "Terminal open failed" : undefined);
    if (note !== undefined && !runEnded(run)) return notStarted(run, note);
    if (run.state === "sending" || run.state === "running") return read(run);
  }

  async function launch(run: AskRun, command: Command, requestId: string, context: RouterHandlerContext): Promise<void> {
    /** For a send this sidecar refused itself. */
    const refusedHere = (reason: unknown, fallback: string) => OPERATOR_REFUSALS.has(reason) && !live(context) ? SIGNED_OUT : fallback;
    const opened = await terminal.open({ id: run.terminalId, nodeId: run.nodeId, workingDirectory: command.folder, requestId }, context);
    if ("code" in opened) return notStarted(run, opened.message);
    const { paneId, terminalId } = opened;
    if (paneId === undefined || terminalId === undefined) return notStarted(run, "Terminal open not confirmed");
    const nonce = randomUUID().replaceAll("-", "");
    // Written before the text goes out, so that no restart can type it a second time.
    const sending = change(run, { state: "sending", nonce });
    if (sending === undefined) return;
    const outcome = authority.dispatch(run.nodeId, callerOf(run.nodeId, context), "terminal.run",
      { paneId, expectedTerminalId: terminalId, folder: command.folder, command: command.text, nonce },
      { deadline: deadline(), mutation: true, operatorGrant: () => {
        const current = rowOf(run.terminalId);
        return live(context) && current?.paneId === paneId && current.terminalId === terminalId;
      } });
    if (outcome.kind === "refused") return notStarted(sending, refusedHere(outcome.reason, "Machine unavailable"));
    const { settlement } = await outcome.settled;
    if (settlement.outcome === "ok") {
      if (!settlement.result.sent) return notStarted(sending, `No command line for ${settlement.result.shell}`);
      change(sending, { state: "running" });
    } else if (settlement.outcome !== "unknown") {
      // A refusal proves the line unsent; "unknown" does not, and is watched.
      const reason = reasonOf(settlement);
      if (reason === "busy") return notStarted(sending, "The shell was busy");
      if (reason === "not-found") {
        // A moved pane is refused the same way, so only the list says whether the terminal is gone.
        await protection.reconcile(run.nodeId);
        return notStarted(sending, rowOf(run.terminalId) === undefined ? CLOSED : STILL_OPEN);
      }
      const note = notSentText(settlement);
      return notStarted(sending, settlement.cause === "reply" ? note : refusedHere(reason, note));
    }
    watch(run.terminalId);
  }

  const run: Extract<RouterDispositionTable["operator.ask.run"], { kind: "handler" }> = { kind: "handler", handle(message, context) {
    const { requestId, askId } = message;
    const fail = ({ code, message: text }: { code: ErrorMessage["code"]; message: string }) =>
      context.send({ type: "error", requestId, code, message: text });
    const db = database();
    if (!live(context)) return fail(SIGN_IN);
    if (db === undefined) return fail({ code: "internal", message: "Operator asks unavailable" });
    const begun = beginRun(db, message);
    if ("code" in begun) return fail(begun);
    context.send({ type: "operator.ask.result", requestId, result: { kind: "run", askId, run: runView(begun.run) } });
    const { command } = begun;
    if (command !== undefined) {
      // Not awaited: the page's later messages must not wait for a terminal to open.
      void launch(begun.run, command, requestId, context).catch((error: unknown) => {
        report(error);
        return attempt(begun.run.terminalId);
      });
    }
  } };

  return {
    dispositions: { "operator.ask.run": run, "operator.ask.output": output },
    /** The line may still go out, so anything typed now could join it. */
    holds: (terminalId: string): boolean => {
      const state = runOf(terminalId)?.state;
      return state === "opening" || state === "sending";
    },
    mayClose: (terminalId: string): boolean => runOf(terminalId)?.close === "due",
    /** Picks up what a stopped sidecar left. Nothing here types. */
    resume(): void {
      // The sidecar starts even when its ask database cannot be opened.
      try {
        const db = database();
        if (db === undefined) return;
        // Opening the output file removes what a crash left behind a settled ask.
        try { options.outputs(); } catch (error: unknown) { report(error); }
        for (const found of unfinishedRuns(db)) {
          if (found.state === "opening") givingUp.set(found.terminalId, "Cairn restarted");
          later(found.terminalId, WATCH_MS);
        }
      } catch (error: unknown) {
        report(error);
      }
    },
    close(): void {
      closed = true;
      for (const cancel of timers.values()) cancel();
      timers.clear();
    },
  };
}
