import type { SetupAnswers } from "./setup-answer-schema.ts";
import type { SetupContext, SetupStep } from "./setup-runner.ts";
import { createSetupFinalRuntime } from "./setup-final-runtime.ts";
import { parseSetupPlaneReport, SETUP_PROBE_DIRECTORY, type SetupFinalRuntime, type SetupPlaneReport } from "./setup-final-types.ts";
import { lstat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { qualifyProtectedDirectory } from "./admission-files.ts";
import { SetupStepFailed, publicSetupFailureReason } from "./setup-types.ts";
import { installHome, receiptSite, recordNewFolders } from "./install-receipt-writes.ts";
import { admissionClock, type AdmissionClock } from "./admission-probe.ts";
import { bindInstallProgress, installWait, type InstallProgress } from "./install-progress.ts";

export interface SetupFinalOptions {
  print: (line: string) => void;
  runtime?: (context: SetupContext<SetupAnswers>) => SetupFinalRuntime;
  progress?: InstallProgress | false;
  clock?: Pick<AdmissionClock, "now" | "schedule">;
}
export function setupProbeDirectoryStep(): SetupStep<SetupAnswers> {
  const path = (context: SetupContext<SetupAnswers>): string => {
    const home = context.environment.HOME;
    if (home === undefined || !isAbsolute(home)) throw new SetupStepFailed("Home directory missing.");
    return join(home, SETUP_PROBE_DIRECTORY);
  };
  return { id: "setup-probe-directory", applies: () => true,
    check: async context => {
      try { await lstat(path(context)); await qualifyProtectedDirectory(path(context), false, { platform: context.platform }); return { state: "done-and-ours" }; }
      catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? { state: "absent" } : { state: "unknown", reason: publicSetupFailureReason(error, "Cannot verify setup probe directory.") }; }
    },
    action: async (context) => {
      await recordNewFolders(receiptSite(context.environment, context.platform, "setup"), path(context), installHome(context.environment, context.platform));
      await qualifyProtectedDirectory(path(context), true, { platform: context.platform });
    },
  };
}
/** Starts and stops plane agents; prints failures and the saved report path. Resolves the report only if it passed and was saved. */
export async function runSetupPlaneProbe(context: SetupContext<SetupAnswers>, options: SetupFinalOptions, signal: AbortSignal): Promise<SetupPlaneReport | undefined> {
  const runtime = (options.runtime ?? createSetupFinalRuntime)(context);
  let report: SetupPlaneReport | undefined;
  let failure: string | undefined;
  const progress = options.progress === false ? undefined : options.progress ?? bindInstallProgress();
  const wait = <Result>(label: string, operation: () => Promise<Result>) => installWait({ progress, signal }, label, options.clock ?? admissionClock, operation);
  try {
    report = parseSetupPlaneReport(await wait("checking plane agents", () => runtime.plane(signal)), [context.answers.nodeId, context.answers.destination.hostNodeId]);
    if (!report.ok) {
      failure = report.failure === undefined ? "Final check failed without a reason." : `${report.failure.machine} ${report.failure.kind} ${report.failure.stage}: ${report.failure.reason}`;
      options.print(failure);
    }
    const evidence = { plane: report };
    options.print(`Check output: ${await wait("saving check output", () => runtime.save(evidence, new AbortController().signal))}`);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "Cannot run final check.";
    if (failure !== undefined) options.print(`Check output not saved: ${detail}`);
    else { failure = `${context.answers.nodeId} unknown start: ${report?.ok === true ? "Check output not saved: " : ""}${detail}`; options.print(failure); }
  }
  return failure === undefined && report?.ok === true ? report : undefined;
}
