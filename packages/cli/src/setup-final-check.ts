import type { SetupAnswers } from "./setup-answer-schema.ts";
import type { SetupContext, SetupStep } from "./setup-runner.ts";
import type { SetupHandoffs } from "./setup-handoffs.ts";
import { createSetupFinalRuntime } from "./setup-final-runtime.ts";
import { parseSetupPlaneReport, SETUP_PROBE_DIRECTORY, type SetupCheckMachines, type SetupFinalRuntime, type SetupPlaneReport } from "./setup-final-types.ts";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { inspectNativeFile, planPrivateDirectory, protectPrivateDirectory } from "@cairn/host-service";
import { readReceipt, receiptPath } from "@cairn/contract/install-receipt";
import { qualifyProtectedDirectory } from "./admission-files.ts";
import { SetupStepFailed, publicSetupFailureReason } from "./setup-types.ts";
import { installHome, markInstallReceipt, receiptSite, recordNewFolders } from "./install-receipt-writes.ts";
import { admissionClock, type AdmissionClock } from "./admission-probe.ts";
import { bindInstallProgress, installWait, type InstallProgress } from "./install-progress.ts";

export interface SetupFinalOptions {
  print: (line: string) => void;
  runtime?: (context: SetupContext<SetupCheckMachines>) => SetupFinalRuntime;
  /** The one machine to check; the whole fleet without it. */
  machine?: string;
  progress?: InstallProgress | false;
  /** Keeps printing the elapsed time where there is no terminal, for a run nobody answers. */
  heartbeat?: boolean;
  clock?: Pick<AdmissionClock, "now" | "schedule">;
}
/** Replaceable in tests; production reads and protects the real folder. */
type ProbeFolderAccess = Readonly<{ inspect?: typeof inspectNativeFile; protect?: typeof protectPrivateDirectory }>;

export function setupProbeDirectoryStep<Answers = SetupAnswers>(access: ProbeFolderAccess = {}): SetupStep<Answers> {
  const inspect = access.inspect ?? inspectNativeFile;
  const path = (context: SetupContext<Answers>): string => {
    const home = context.environment.HOME;
    if (home === undefined || !isAbsolute(home)) throw new SetupStepFailed("Home directory missing.");
    return join(home, SETUP_PROBE_DIRECTORY);
  };
  const qualify = (context: SetupContext<Answers>, create: boolean): Promise<void> =>
    qualifyProtectedDirectory(path(context), create, { platform: context.platform, inspect });
  // Only a folder the receipt says Cairn made is narrowed, and the plan refuses any explicit entry of another account.
  const needsNarrowing = async (context: SetupContext<Answers>): Promise<boolean> => {
    const folder = path(context).toLowerCase();
    const receipt = context.platform === "win32" ? receiptPath(context.environment, context.platform) : undefined;
    const entries = receipt === undefined ? [] : (await readReceipt(receipt))?.entries ?? [];
    if (!entries.some(entry => entry.kind === "folder" && entry.ownership === "created" && entry.path.toLowerCase() === folder)) return false;
    // A missing folder has nothing to narrow, so the caller keeps its own refusal; a redirected one is never changed.
    const real = await realpath(path(context)).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return ""; throw error; });
    if (real.toLowerCase() !== folder) return false;
    return planPrivateDirectory(await inspect(path(context), "directory")).kind === "protect";
  };
  return { id: "setup-probe-directory", applies: () => true,
    check: async context => {
      try { await lstat(path(context)); await qualify(context, false); return { state: "done-and-ours" }; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "absent" };
        if (!(error instanceof SetupStepFailed) && await needsNarrowing(context)) return { state: "absent" };
        return { state: "unknown", reason: publicSetupFailureReason(error, "Cannot verify setup probe directory.") };
      }
    },
    action: async (context) => {
      await recordNewFolders(receiptSite(context.environment, context.platform, "setup"), path(context), installHome(context.environment, context.platform));
      try { await qualify(context, true); }
      catch (error) {
        if (!await needsNarrowing(context)) throw error;
        await (access.protect ?? protectPrivateDirectory)(path(context), { platform: context.platform });
        await qualify(context, false);
      }
    },
  };
}
/**
 * `cairn install` runs setup's step too, so the machine check works on a machine setup never set up. A folder
 * that cannot be made or is refused never fails the install: it is one line.
 */
export async function ensureSetupProbeDirectory(machine: Pick<SetupContext, "environment" | "platform" | "repositoryRoot">, warn: (line: string) => void): Promise<void> {
  const step = setupProbeDirectoryStep<undefined>();
  const context = { ...machine, answers: undefined };
  const signal = new AbortController().signal;
  try {
    const found = await step.check(context, signal);
    if (found.state === "done-and-ours") return;
    if ("reason" in found) { warn(`Setup check folder left as it is: ${found.reason}`); return; }
    try { await step.action(context, {} as SetupHandoffs, signal); }
    // Only a run that wrote ends its receipt run, so a `cairn setup` around this install keeps its own open.
    finally { await markInstallReceipt(receiptSite(context.environment, context.platform, "setup"), "end"); }
  } catch (error) { warn(`Setup check folder not made: ${publicSetupFailureReason(error, "Cannot make it.")}`); }
}
/** Starts and stops plane agents; prints failures and the saved report path. Resolves the report only if it passed and was saved. */
export async function runSetupPlaneProbe(context: SetupContext<SetupCheckMachines>, options: SetupFinalOptions, signal: AbortSignal): Promise<SetupPlaneReport | undefined> {
  const runtime = (options.runtime ?? createSetupFinalRuntime)(context);
  let report: SetupPlaneReport | undefined;
  let failure: string | undefined;
  const progress = options.progress === false ? undefined : options.progress ?? bindInstallProgress();
  const wait = <Result>(label: string, operation: () => Promise<Result>) => installWait({ progress, signal, heartbeat: options.heartbeat === true }, label, options.clock ?? admissionClock, operation);
  try {
    report = parseSetupPlaneReport(await wait("checking plane agents", () => runtime.plane(signal, options.machine)),
      options.machine === undefined ? [context.answers.nodeId, context.answers.destination.hostNodeId] : [options.machine]);
    if (!report.ok) {
      failure = report.failure === undefined ? "Final check failed without a reason." : `${report.failure.machine} ${report.failure.kind} ${report.failure.stage}: ${report.failure.reason}`;
      options.print(failure);
    }
    const evidence = { plane: report };
    options.print(`Check output: ${await wait("saving check output", () => runtime.save(evidence, new AbortController().signal))}`);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "Cannot run final check.";
    if (failure !== undefined) options.print(`Check output not saved: ${detail}`);
    else { failure = `${options.machine ?? context.answers.nodeId} unknown start: ${report?.ok === true ? "Check output not saved: " : ""}${detail}`; options.print(failure); }
  }
  return failure === undefined && report?.ok === true ? report : undefined;
}
