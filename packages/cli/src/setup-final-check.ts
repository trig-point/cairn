import type { SetupAnswers } from "./setup-answer-schema.ts";
import type { SetupContext, SetupStep } from "./setup-runner.ts";
import type { SetupHandoffs } from "./setup-handoffs.ts";
import { createSetupFinalRuntime } from "./setup-final-runtime.ts";
import { parseSetupPlaneReport, SETUP_PROBE_DIRECTORY, SETUP_TOOL_REPORT_WAIT_MS, type SetupCheckExpectation, type SetupCheckMachines, type SetupFinalRuntime, type SetupPlaneReport } from "./setup-final-types.ts";
import { lstat, realpath, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { inspectNativeFile, planPrivateDirectory, protectPrivateDirectory } from "@cairn/host-service";
import { readReceipt, receiptPath } from "@cairn/contract/install-receipt";
import { ConfigResolutionError, loadConfig } from "@cairn/contract/config";
import { ProtectedFileError, qualifyProtectedDirectory } from "./admission-files.ts";
import { pathErrorReason, plainRealpath, resolvedPath } from "./uninstall-files.ts";
import { SetupStepFailed, publicSetupFailureReason } from "./setup-types.ts";
import { installHome, markInstallReceipt, receiptSite, recordNewFolders } from "./install-receipt-writes.ts";
import { admissionClock, type AdmissionClock } from "./admission-probe.ts";
import { bindInstallProgress, installWait, type InstallProgress } from "./install-progress.ts";

export interface SetupFinalOptions {
  print: (line: string) => void;
  runtime?: (context: SetupContext<SetupCheckMachines>) => SetupFinalRuntime;
  /** The one machine to check; the whole fleet without it. */
  machine?: string;
  /** What that one machine must report. */
  expect?: SetupCheckExpectation;
  progress?: InstallProgress | false;
  /** Keeps printing the elapsed time where there is no terminal, for a run nobody answers. */
  heartbeat?: boolean;
  clock?: Pick<AdmissionClock, "now" | "schedule">;
  onReport?: (report: SetupPlaneReport) => void;
}
/** Replaceable in tests; production reads and protects the real folder. */
type ProbeFolderAccess = Readonly<{ inspect?: typeof inspectNativeFile; protect?: typeof protectPrivateDirectory }>;

/** Setup runs this step before the one that writes, repairs or refuses the config, so an unreadable config means the home folder here. */
async function configuredSpawnRoot(environment: SetupContext["environment"]): Promise<string | undefined> {
  try { return (await loadConfig({ environment, onWarning: () => undefined })).connector?.paths.spawnRoot; }
  catch (error) {
    if (error instanceof ConfigResolutionError) return undefined;
    throw error;
  }
}

/** Names the folder, so the person knows which one setup stopped at. */
function cannotUse(folder: string, error: unknown): SetupStepFailed {
  if (error instanceof SetupStepFailed) return error;
  const own = error instanceof ProtectedFileError || (error as NodeJS.ErrnoException).code !== undefined;
  return new SetupStepFailed(`Cannot use ${folder}${own ? `: ${pathErrorReason(error)}` : ""}`, { cause: error });
}

export function setupProbeDirectoryStep<Answers = SetupAnswers>(access: ProbeFolderAccess = {}): SetupStep<Answers> {
  const inspect = access.inspect ?? inspectNativeFile;
  // The check sends a relative path, which the connector resolves under its spawn root, and under the home folder without one.
  const path = async (context: SetupContext<Answers>): Promise<string> => {
    const home = context.environment.HOME;
    if (home === undefined || !isAbsolute(home)) throw new SetupStepFailed("Home directory missing.");
    const root = await configuredSpawnRoot(context.environment);
    if (root === undefined) return join(home, SETUP_PROBE_DIRECTORY);
    if (!isAbsolute(root)) throw new SetupStepFailed(`connector.paths.spawnRoot is not an absolute path: ${root}`);
    // The configured folder is the person's, so it is never made here.
    const present = await stat(root).then(found => found.isDirectory(), (error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return false; throw cannotUse(root, error); });
    if (!present) throw new SetupStepFailed(`connector.paths.spawnRoot is not a folder: ${root}`);
    return join(await resolvedPath(root, plainRealpath).catch((error: unknown) => { throw cannotUse(root, error); }), SETUP_PROBE_DIRECTORY);
  };
  const protect = access.protect ?? protectPrivateDirectory;
  const qualify = async (context: SetupContext<Answers>, create: boolean): Promise<void> => {
    // A configured folder can pass on wider access than the home folder does, so each folder made under it is narrowed at once.
    const narrowNew = await configuredSpawnRoot(context.environment) === undefined ? undefined
      : (made: string) => protect(made, { platform: context.platform });
    await qualifyProtectedDirectory(await path(context), create, { platform: context.platform, inspect, narrowNew });
  };
  // Only a folder the receipt says Cairn made is narrowed, and the plan refuses any explicit entry of another account.
  const needsNarrowing = async (context: SetupContext<Answers>): Promise<boolean> => {
    const made = await path(context);
    const folder = made.toLowerCase();
    const receipt = context.platform === "win32" ? receiptPath(context.environment, context.platform) : undefined;
    const entries = receipt === undefined ? [] : (await readReceipt(receipt))?.entries ?? [];
    if (!entries.some(entry => entry.kind === "folder" && entry.ownership === "created" && entry.path.toLowerCase() === folder)) return false;
    // A missing folder has nothing to narrow, so the caller keeps its own refusal; a redirected one is never changed.
    const real = await realpath(made).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return ""; throw error; });
    if (real.toLowerCase() !== folder) return false;
    return planPrivateDirectory(await inspect(made, "directory")).kind === "protect";
  };
  return { id: "setup-probe-directory", applies: () => true,
    check: async context => {
      let folder: string | undefined;
      try { folder = await path(context); await lstat(folder); await qualify(context, false); return { state: "done-and-ours" }; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "absent" };
        if (!(error instanceof SetupStepFailed) && await needsNarrowing(context)) return { state: "absent" };
        return { state: "unknown", reason: publicSetupFailureReason(folder === undefined ? error : cannotUse(folder, error), "Cannot verify setup probe directory.") };
      }
    },
    action: async (context) => {
      const folder = await path(context);
      await recordNewFolders(receiptSite(context.environment, context.platform, "setup"), folder, installHome(context.environment, context.platform));
      try { await qualify(context, true); }
      catch (error) {
        if (!await needsNarrowing(context)) throw cannotUse(folder, error);
        await protect(folder, { platform: context.platform });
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
function failureLine(failure: SetupPlaneReport["failure"]): string {
  if (failure === undefined) return "Final check failed without a reason. (uncertain, check-failed)";
  const { machine, kind, stage, reason, fault = "uncertain", code = "check-failed" } = failure;
  return `${machine} ${kind} ${stage}: ${reason} (${fault}, ${code})`;
}

/** Starts and stops plane agents; prints failures and the saved report path. Resolves the report only if it passed and was saved. */
export async function runSetupPlaneProbe(context: SetupContext<SetupCheckMachines>, options: SetupFinalOptions, signal: AbortSignal): Promise<SetupPlaneReport | undefined> {
  const runtime = (options.runtime ?? createSetupFinalRuntime)(context);
  let report: SetupPlaneReport | undefined;
  let failure: string | undefined;
  const progress = options.progress === false ? undefined : options.progress ?? bindInstallProgress();
  const wait = <Result>(label: string, operation: (endLine: () => void) => Promise<Result>) => installWait({ progress, signal, heartbeat: options.heartbeat === true }, label, options.clock ?? admissionClock, operation);
  try {
    report = parseSetupPlaneReport(await wait("checking plane agents", endLine => runtime.plane(signal, options.machine, options.expect,
      () => { endLine(); progress?.write(`cairn: waiting up to ${SETUP_TOOL_REPORT_WAIT_MS / 1_000}s for the machines' tool reports\n`); },
      (step, seconds) => { endLine(); progress?.write(`cairn: ${step} (${seconds}s)\n`); })),
      options.machine === undefined ? [context.answers.nodeId, context.answers.destination.hostNodeId] : [options.machine]);
    for (const notice of report.notices ?? []) options.print(notice);
    options.onReport?.(report);
    if (!report.ok) {
      failure = failureLine(report.failure);
      options.print(failure);
    }
    const evidence = { plane: report };
    options.print(`Check output: ${await wait("saving check output", () => runtime.save(evidence, new AbortController().signal))}`);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "Cannot run final check.";
    if (failure !== undefined) options.print(`Check output not saved: ${detail}`);
    else { failure = `${options.machine ?? context.answers.nodeId} unknown start: ${report?.ok === true ? "Check output not saved: " : ""}${detail} (uncertain, check-failed)`; options.print(failure); }
  }
  return failure === undefined && report?.ok === true ? report : undefined;
}
