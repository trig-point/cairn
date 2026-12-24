import { MemberHandoffPending, requireNoMemberHandoff } from "./member-handoff-guard.ts";
import { takePrivateRunLock, protectInstallLock, describeLockRefusal, assertRunLockHeld, type RunLock } from "@cairn/host-service";
import { inspectAgentEnvironment } from "@cairn/agent-environment";
import { resolveSetupLockPath } from "@cairn/contract/install-config";
import { ConfigPublicationError, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import { ConfigResolutionError, type ConfigEnvironment } from "@cairn/contract/config";
import { CorpusHomePolicyError, preflightCorpusHome } from "@cairn/contract/corpus-home-policy";
import { SYSTEM_TOOL_CLOCK, type ToolClock } from "./herdr-signing/mac-tools.ts";
import { createSetupHandoffs, desktopPasteFiles, type SetupHandoffs, HumanStepRequired } from "./setup-handoffs.ts";
import { emitHelperRun } from "./command-telemetry.ts";
import { printBrowserAddress, type DashboardBrowser } from "./dashboard-browser.ts";
import { installPhases } from "./install-progress.ts";
import { outsideCommandDeadlineFailure, outsideCommandLogReason, withOutsideCommandLog, withOutsideCommandStep } from "./outside-command.ts";

import { HostLauncherUpdateFailed, SetupCancelled, publicSetupFailureReason, type SetupCheck } from "./setup-types.ts";
export type { SetupCheck } from "./setup-types.ts";
import type { HerdrResumeIssue } from "./install-shared-types.ts";
export interface SetupContext<Answers = unknown> {
  readonly answers: Answers;
  /** Installs add the agents they left out; setup reports them after its last step. */
  readonly herdrResume?: HerdrResumeIssue[];
  readonly platform: NodeJS.Platform;
  readonly environment: ConfigEnvironment;
  readonly repositoryRoot: string;
  readonly writeOperations?: ConfigWriteOperations;
}
/** Actions use the signal. A failed action is followed by an independent check unless its file write is unconfirmed or refused. */
export interface SetupStep<Answers = unknown> {
  readonly id: string;
  actionCeilingMs?(context: SetupContext<Answers>): number;
  /** The action undoes its own half-done work, so a cancel waits for it before the process can exit. */
  finishesAfterCancel?: true;
  applies(context: SetupContext<Answers>): boolean;
  check(context: SetupContext<Answers>, signal: AbortSignal): Promise<SetupCheck>;
  action(context: SetupContext<Answers>, handoffs: SetupHandoffs, signal: AbortSignal): Promise<void>;
}
export interface SetupOptions {
  readonly mode?: "interactive" | "answers";
  readonly signal?: AbortSignal;
  readonly clock?: ToolClock;
  readonly ceilingMs?: number;
  readonly print?: (line: string) => void;
  readonly isTTY?: boolean;
  readonly suspendQuestions?: () => () => void;
  readonly browser?: DashboardBrowser;
  /** Receives step, check and read-back timings in the bootstrap log's format; never answers or tokens. */
  readonly timing?: (line: string) => void;
  readonly now?: () => number;
  readonly heldLock?: { lock: RunLock; deferRelease: (pending: Promise<unknown>) => void };
}
export interface SetupResult {
  readonly exitCode: 0 | 1 | 3 | 130;
  readonly stepId?: string;
  readonly check?: SetupCheck;
  readonly reason?: string;
  readonly page?: string;
  readonly detailLines?: readonly string[];
}

function humanStepResult(stepId: string, check: SetupCheck, failure: HumanStepRequired): SetupResult {
  return {
    exitCode: 3, stepId, check, reason: failure.message,
    ...(failure.page === undefined ? {} : { page: failure.page }),
    ...(failure.detailLines === undefined ? {} : { detailLines: failure.detailLines }),
  };
}

export const SETUP_STEP_CEILING_MS = 600_000;
class SetupTimeout extends Error {}

export async function runSetupSteps<Answers>(steps: readonly SetupStep<Answers>[], context: SetupContext<Answers>, options: SetupOptions = {}): Promise<SetupResult> {
  const started = process.hrtime.bigint();
  const print = options.print ?? ((line: string) => { process.stderr.write(`${line}\n`); });
  let result: SetupResult;
  try { await preflightCorpusHome(context.environment, context.platform); result = await withOutsideCommandLog(context, () => runSteps(steps, context, options), print); }
  catch (error) { result = { exitCode: 1, reason: error instanceof ConfigPublicationError || error instanceof CorpusHomePolicyError || error instanceof ConfigResolutionError || error instanceof MemberHandoffPending ? error.message : "Cannot run setup." }; print(result.reason as string); }
  await emitHelperRun("setup-runner.ts", started, result.exitCode, context.environment);
  return result;
}

async function runSteps<Answers>(steps: readonly SetupStep<Answers>[], context: SetupContext<Answers>, options: SetupOptions): Promise<SetupResult> {
  const print = options.print ?? ((line: string) => { process.stderr.write(`${line}\n`); });
  const stop = (result: SetupResult): SetupResult => {
    if (result.reason !== undefined) { result = { ...result, reason: outsideCommandLogReason(result.reason) }; print(`${result.stepId ?? "setup"}: ${result.reason}`); }
    const page = result.page ?? (result.check !== undefined && "url" in result.check ? result.check.url : undefined);
    if (page !== undefined) printBrowserAddress({ address: page }, options.browser, print);
    const detailLines = result.detailLines ?? (result.check !== undefined && "detailLines" in result.check ? result.check.detailLines : undefined);
    for (const line of detailLines ?? []) print(line);
    return result;
  };
  const ceilingMs = options.ceilingMs ?? SETUP_STEP_CEILING_MS;
  if (steps.length === 0 || !Number.isSafeInteger(ceilingMs) || ceilingMs <= 0 || new Set(steps.map((step) => step.id)).size !== steps.length) return stop({ exitCode: 1, reason: "Invalid setup steps." });
  const lockPath = resolveSetupLockPath(context.environment);
  const attempt = options.heldLock === undefined ? await takePrivateRunLock(lockPath) : { kind: "held" as const, lock: options.heldLock.lock };
  if (attempt.kind !== "held") return stop({ exitCode: 1, reason: attempt.kind === "busy" ? "Setup is already running." : `Cannot lock setup: ${describeLockRefusal(attempt)}.` });
  const pending = new Set<Promise<unknown>>();
  const controller = new AbortController();
  let observation: AbortController | undefined;
  const cancel = (): void => { controller.abort(new SetupCancelled()); observation?.abort(new SetupCancelled()); };
  const clock = options.clock ?? SYSTEM_TOOL_CLOCK;
  options.signal?.addEventListener("abort", cancel, { once: true });
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  process.on("SIGHUP", cancel);
  if (options.signal?.aborted === true) cancel();
  const bounded = async <Value>(operation: (signal: AbortSignal, holdDeadline: () => () => void) => Promise<Value>, signal?: AbortSignal, budget = ceilingMs): Promise<Value> => {
    const deadline = new AbortController();
    const stepDeadline = new AbortController();
    const abort = (): void => { deadline.abort(signal?.reason); };
    const expire = (): void => { const cause = new SetupTimeout(); const reason = outsideCommandDeadlineFailure(cause) ?? cause; stepDeadline.abort(reason); deadline.abort(reason); };
    let timer = clock.set(expire, budget);
    let holds = 0;
    let settled = false;
    // Time spent waiting for the person does not count; the full budget restarts when work resumes.
    const holdDeadline = (): (() => void) => {
      if (holds++ === 0) clock.clear(timer);
      let released = false;
      return () => { if (released) return; released = true; if (--holds === 0 && !settled) timer = clock.set(expire, budget); };
    };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted === true) abort();
    let abortListener: () => void = () => undefined;
    const interrupted = new Promise<never>((_resolve, reject) => {
      abortListener = () => { reject(deadline.signal.reason instanceof Error ? deadline.signal.reason : new Error("Setup interrupted.")); };
      deadline.signal.addEventListener("abort", abortListener, { once: true });
    });
    const work = Promise.resolve().then(() => { deadline.signal.throwIfAborted(); return withOutsideCommandStep({ signal: stepDeadline.signal, milliseconds: budget, clock, now: options.now ?? Date.now }, () => operation(deadline.signal, holdDeadline)); });
    pending.add(work);
    void work.then(() => pending.delete(work), () => pending.delete(work));
    try { deadline.signal.throwIfAborted(); return await Promise.race([work, interrupted]); }
    finally { settled = true; clock.clear(timer); signal?.removeEventListener("abort", abort); deadline.signal.removeEventListener("abort", abortListener); }
  };
  const now = options.now ?? Date.now;
  const check = async (step: SetupStep<Answers>, label: "check" | "read-back", signal?: AbortSignal): Promise<SetupCheck> => {
    const phases = options.timing === undefined ? undefined : installPhases(`setup ${step.id}:`, options.timing, now);
    phases?.mark(label);
    let exit = "failed";
    try {
      const result = await bounded((probeSignal) => step.check(context, probeSignal), signal);
      if (result.state === "done-and-ours" || result.state === "absent") { exit = "0"; return result; }
      if ((result.state === "conflicting" || result.state === "unknown") && result.reason.trim().length > 0) return result;
    } catch (error) { return { state: "unknown", reason: publicSetupFailureReason(error, "Cannot check this step.") }; }
    finally { phases?.end(exit); }
    return { state: "unknown", reason: "Cannot check this step." };
  };
  const runStep = async (step: SetupStep<Answers>): Promise<SetupResult | undefined> => {
    let reading = await check(step, "check", controller.signal);
    if (controller.signal.aborted) return { exitCode: 130, stepId: step.id, check: reading, reason: "Setup cancelled." };
    if (reading.state === "conflicting" || reading.state === "unknown") return { exitCode: 1, stepId: step.id, check: reading, reason: reading.reason };
    if (reading.state === "done-and-ours") { print(`${step.id}: Checked`); return; }
    let failure: unknown;
    const actionCeilingMs = step.actionCeilingMs?.(context) ?? ceilingMs;
    if (!Number.isSafeInteger(actionCeilingMs) || actionCeilingMs <= 0) return { exitCode: 1, stepId: step.id, reason: "Invalid step deadline." };
    try {
      await bounded(async (signal, holdDeadline) => {
        const pasteFiles = desktopPasteFiles(context.environment, context.platform);
        const handoffs = createSetupHandoffs({ clock, signal, print, holdDeadline, ...(pasteFiles === undefined ? {} : { pasteFiles }), ...(options.browser === undefined ? {} : { browser: options.browser }), mode: options.mode ?? "interactive", isTTY: options.isTTY ?? (process.stdin.isTTY === true && process.stdout.isTTY === true), ...(options.suspendQuestions === undefined ? {} : { suspendQuestions: options.suspendQuestions }) });
        await step.action(context, handoffs, signal);
      }, controller.signal, actionCeilingMs);
    } catch (error) { failure = error; if (error instanceof SetupCancelled) cancel(); }
    if (step.finishesAfterCancel === true) await Promise.allSettled([...pending]);
    if (failure instanceof ConfigPublicationError) return { exitCode: 1, stepId: step.id, check: { state: "unknown", reason: failure.message }, reason: failure.message };
    // A fresh read-back can prove the result after cancellation; a later signal can interrupt it.
    observation = new AbortController();
    reading = await check(step, "read-back", observation.signal);
    if (observation.signal.aborted) reading = { state: "unknown", reason: "Read-back cancelled." };
    observation = undefined;
    if (controller.signal.aborted) return { exitCode: 130, stepId: step.id, check: reading, reason: "Setup cancelled." };
    if (pending.size > 0) { const reason = publicSetupFailureReason(failure, "Step is still running."); return { exitCode: 1, stepId: step.id, check: { state: "unknown", reason }, reason }; }
    if (failure instanceof HostLauncherUpdateFailed) {
      const reason = publicSetupFailureReason(failure, "Cannot update the Cairn launcher.");
      return { exitCode: 1, stepId: step.id, check: { state: "unknown", reason }, reason };
    }
    if (reading.state === "done-and-ours") { print(`${step.id}: Checked`); return; }
    if (reading.state === "conflicting" || reading.state === "unknown") return { exitCode: 1, stepId: step.id, check: reading, reason: reading.reason };
    if (failure instanceof HumanStepRequired) return humanStepResult(step.id, reading, failure);
    return { exitCode: 1, stepId: step.id, check: reading, reason: publicSetupFailureReason(failure, failure instanceof SetupTimeout ? "Step timed out. Rerun setup." : failure === undefined ? "Step is still absent. Rerun setup." : "Step action failed.") };
  };
  const timedStep = async (step: SetupStep<Answers>): Promise<SetupResult | undefined> => {
    const started = now();
    let exit = "error";
    try { const result = await runStep(step); exit = String(result?.exitCode ?? 0); return result; }
    finally {
      // A timing line is telemetry: failing to write it never changes the step's result.
      try { options.timing?.(`[timing] ${new Date(started).toISOString()} exit=${exit} ms=${now() - started} setup ${step.id}`); } catch { /* the step's outcome stands */ }
    }
  };
  try {
    assertRunLockHeld(attempt.lock, lockPath);
    await requireNoMemberHandoff(context.environment);
    try { await protectInstallLock(lockPath); }
    catch (error) { return stop({ exitCode: 1, reason: `Cannot protect setup lock: ${(error as NodeJS.ErrnoException).code ?? "unknown error"}.` }); }
    let applicable = 0;
    for (const step of steps) {
      if (controller.signal.aborted) return stop({ exitCode: 130, stepId: step.id, reason: "Setup cancelled." });
      if (!step.applies(context)) continue;
      applicable += 1;
      const result = await timedStep(step);
      if (result !== undefined) return stop(result);
    }
    return applicable === 0 ? stop({ exitCode: 1, reason: "No setup steps apply." }) : { exitCode: 0 };
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
    process.off("SIGHUP", cancel);
    options.signal?.removeEventListener("abort", cancel);
    // Retain the lock while an interrupted action may still be writing.
    finishSetupLock(attempt.lock, options.heldLock, pending);
  }
}

function finishSetupLock(lock: RunLock, held: SetupOptions["heldLock"], pending: Set<Promise<unknown>>): void {
  if (pending.size === 0) { if (held === undefined) lock.release(); return; }
  const settled = Promise.allSettled([...pending]);
  if (held === undefined) void settled.then(() => lock.release());
  else held.deferRelease(settled);
}

export function pinnedNodeStep(runningNodeVersion = process.versions.node): SetupStep {
  return {
    id: "node-version",
    applies: () => true,
    check: (context): Promise<SetupCheck> => {
      const { node } = inspectAgentEnvironment({ environment: context.environment, repositoryRoot: context.repositoryRoot, runningNodeVersion });
      if (node.status === "matches") return Promise.resolve({ state: "done-and-ours" });
      if (node.status === "mismatch") return Promise.resolve({ state: "conflicting", reason: `Use Node ${node.expected}; found ${node.actual}.` });
      return Promise.resolve({ state: "unknown", reason: "Cannot read the repository Node pin." });
    },
    action: () => Promise.reject(new Error("Node must be installed by the bootstrap.")),
  };
}
