import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { resolveSetupAnswersPath } from "@cairn/contract/install-config";
import { writeConfigFileAtomically } from "@cairn/contract/config-writer";
import type { SetupAnswers } from "./setup-answer-schema.ts";
import type { SetupContext } from "./setup-runner.ts";
import { captureLoggedToolProcess } from "./setup-tool-process.ts";
import type { ToolProcessOptions, ToolProcessResult } from "./setup-tool-process-types.ts";
import { SETUP_FINAL_CHECK_TIMEOUT_MS, readInterruptedSetupPlaneOutput, readSetupPlaneOutput, type SetupFinalRuntime, type SetupPlaneReport } from "./setup-final-types.ts";

function readFinalReport(result: ToolProcessResult, machines: readonly string[]): SetupPlaneReport {
  const report = readSetupPlaneOutput(result.stdout, machines);
  if (report.ok && result.exitCode !== 0) throw new Error("Final check exit disagrees with its output.");
  return report;
}

export function createSetupFinalRuntime(context: SetupContext<SetupAnswers>, options: Pick<ToolProcessOptions, "clock"> = {}): SetupFinalRuntime {
  const path = join(dirname(resolveSetupAnswersPath(context.environment)), "final-check", `${randomUUID()}.json`);
  let output: ToolProcessResult | undefined;
  const save = async (evidence: unknown, signal: AbortSignal): Promise<string> => {
    signal.throwIfAborted();
    await writeConfigFileAtomically(path, `${JSON.stringify({ output, verification: evidence })}\n`, { replaceExisting: true });
    return path;
  };
  const recoverFailure = async (error: unknown): Promise<SetupPlaneReport> => {
    let report: SetupPlaneReport | undefined;
    let cause = error;
    let saveFailure: unknown;
    try { await save({ failure: error instanceof Error ? error.message : "Cannot run final check." }, new AbortController().signal); }
    catch (saveError) { saveFailure = saveError; }
    if (output !== undefined) {
      try {
        report = readInterruptedSetupPlaneOutput(output, [context.answers.nodeId, context.answers.destination.hostNodeId]);
      } catch (parseError) { cause = new AggregateError([error, parseError], "Interrupted output is unreadable."); }
    }
    if (saveFailure !== undefined) {
      const diagnostic = `Check output not saved: ${saveFailure instanceof Error ? saveFailure.message : "Write failed."}`;
      if (report?.failure === undefined) throw new Error(`Final check interrupted. ${diagnostic}`, { cause: new AggregateError([cause, saveFailure]) });
      report.failure.reason += ` ${diagnostic}`;
    }
    if (report !== undefined) return report;
    throw new Error(`Final check interrupted. Output: ${path}`, { cause });
  };
  return {
    async plane(signal) {
      output = undefined;
      let result;
      try {
        result = await captureLoggedToolProcess({ platform: context.platform, architecture: process.arch, environment: context.environment, signal },
          process.execPath, [join(context.repositoryRoot, "packages", "cli", "dist", "setup-plane-check.js"), "--machine", context.answers.nodeId, "--host", context.answers.destination.hostNodeId, "--cancel-via-stdin"],
          context.environment, { ...options, cancelViaStdin: true, limitMs: SETUP_FINAL_CHECK_TIMEOUT_MS, maxOutputBytes: 8 * 1024 * 1024, killGraceMs: 35_000,
            onResult: captured => { output = captured; } });
        signal.throwIfAborted();
      } catch (error) { return recoverFailure(error); }
      let saveFailure: unknown;
      try { await save(undefined, new AbortController().signal); }
      catch (error) { saveFailure = error; }
      let report: SetupPlaneReport;
      try {
        report = readFinalReport(result, [context.answers.nodeId, context.answers.destination.hostNodeId]);
      } catch (error) {
        if (saveFailure !== undefined) throw new AggregateError([error, saveFailure], `Cannot read final check output. Check output not saved: ${saveFailure instanceof Error ? saveFailure.message : "Write failed."}`, { cause: error });
        throw new Error(`${error instanceof Error ? error.message : "Cannot read final check output."} Output: ${path}`, { cause: error });
      }
      if (!report.ok) {
        const disagreement = result.exitCode === 0 ? "Final check exit disagrees with its output." : undefined;
        const recovered = await recoverFailure(new Error(disagreement ?? "Final check failed."));
        if (disagreement !== undefined && recovered.failure !== undefined) recovered.failure.reason += ` ${disagreement}`;
        return recovered;
      }
      if (saveFailure !== undefined) throw new Error(`Check output not saved: ${saveFailure instanceof Error ? saveFailure.message : "Write failed."}`, { cause: saveFailure });
      return report;
    },
    save,
  };
}
