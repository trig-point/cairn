import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { resolveSetupAnswersPath } from "@cairn/contract/install-config";
import { writeConfigFileAtomically } from "@cairn/contract/config-writer";
import type { SetupContext } from "./setup-runner.ts";
import { OutsideCommandFailure } from "./outside-command.ts";
import { captureLoggedToolProcess } from "./setup-tool-process.ts";
import type { ToolProcessOptions, ToolProcessResult } from "./setup-tool-process-types.ts";
import { SETUP_FINAL_CHECK_TIMEOUT_MS, SETUP_TOOLS_WAIT_LINE, readInterruptedSetupPlaneOutput, readProgress, readSetupPlaneOutput, type SetupCheckExpectation, type SetupCheckMachines, type SetupFinalRuntime, type SetupPlaneReport } from "./setup-final-types.ts";

function readFinalReport(result: ToolProcessResult, machines: readonly string[]): SetupPlaneReport {
  const report = readSetupPlaneOutput(result.stdout, machines);
  if (report.ok && result.exitCode !== 0) throw new Error("Final check exit disagrees with its output.");
  return report;
}

// A named check expects only that machine; the helper still reads the host's config through --host.
function checkTarget({ answers }: SetupContext<SetupCheckMachines>, only: string | undefined, expect: SetupCheckExpectation): { expected: string[]; flags: string[] } {
  const host = answers.destination.hostNodeId;
  const named = [...(expect.kinds === undefined ? [] : ["--expect-kinds", expect.kinds.join(",")]), ...(expect.build === undefined ? [] : ["--build", expect.build])];
  return only === undefined ? { expected: [answers.nodeId, host], flags: named } : { expected: [only], flags: ["--only", only, ...named] };
}

function toolsWaitListener(onToolsWait: () => void, onMachineWait: (step: string, seconds: number) => void): (text: string) => void {
  let output = "";
  let said = false;
  return text => {
    output += text;
    const lines = output.split(/\r?\n/u);
    output = lines.pop() ?? "";
    for (const line of lines) {
      if (line === SETUP_TOOLS_WAIT_LINE) { if (!said) { said = true; onToolsWait(); } continue; }
      try {
        const waiting = readProgress(JSON.parse(line) as unknown)?.waiting;
        if (waiting !== undefined && waiting !== null && typeof waiting === "object"
          && typeof waiting.step === "string" && typeof waiting.seconds === "number") onMachineWait(waiting.step, waiting.seconds);
      } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
    }
  };
}

export function createSetupFinalRuntime(context: SetupContext<SetupCheckMachines>, options: Pick<ToolProcessOptions, "clock"> = {}): SetupFinalRuntime {
  const path = join(dirname(resolveSetupAnswersPath(context.environment)), "final-check", `${randomUUID()}.json`);
  let output: ToolProcessResult | undefined;
  const save = async (evidence: unknown, signal: AbortSignal): Promise<string> => {
    signal.throwIfAborted();
    await writeConfigFileAtomically(path, `${JSON.stringify({ output, verification: evidence })}\n`, { replaceExisting: true });
    return path;
  };
  const recoverFailure = async (error: unknown, expected: readonly string[]): Promise<SetupPlaneReport> => {
    let report: SetupPlaneReport | undefined;
    let cause = error;
    let saveFailure: unknown;
    try { await save({ failure: error instanceof Error ? error.message : "Cannot run final check." }, new AbortController().signal); }
    catch (saveError) { saveFailure = saveError; }
    if (output !== undefined) {
      try {
        report = readInterruptedSetupPlaneOutput(output, expected);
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
  // The helper sees only a closed stdin, so only this side knows that the time limit closed it.
  const recoverStopped = async (error: unknown, expected: readonly string[]): Promise<SetupPlaneReport> => {
    const recovered = await recoverFailure(error, expected);
    if (error instanceof OutsideCommandFailure && error.limitReached && recovered.failure?.code === "interrupted") recovered.failure.code = "time-limit";
    return recovered;
  };
  return {
    async plane(signal, only, expect = {}, onToolsWait = () => undefined, onMachineWait = () => undefined) {
      const { expected, flags } = checkTarget(context, only, expect);
      output = undefined;
      let result;
      try {
        result = await captureLoggedToolProcess({ platform: context.platform, architecture: process.arch, environment: context.environment, signal },
          process.execPath, [join(context.repositoryRoot, "packages", "cli", "dist", "setup-plane-check.js"), "--machine", context.answers.nodeId, "--host", context.answers.destination.hostNodeId, ...flags, "--cancel-via-stdin"],
          context.environment, { ...options, cancelViaStdin: true, limitMs: SETUP_FINAL_CHECK_TIMEOUT_MS, maxOutputBytes: 8 * 1024 * 1024, killGraceMs: 35_000, onStdout: toolsWaitListener(onToolsWait, onMachineWait),
            onResult: captured => { output = captured; } });
        signal.throwIfAborted();
      } catch (error) { return recoverStopped(error, expected); }
      let saveFailure: unknown;
      try { await save(undefined, new AbortController().signal); }
      catch (error) { saveFailure = error; }
      let report: SetupPlaneReport;
      try {
        report = readFinalReport(result, expected);
      } catch (error) {
        if (saveFailure !== undefined) throw new AggregateError([error, saveFailure], `Cannot read final check output. Check output not saved: ${saveFailure instanceof Error ? saveFailure.message : "Write failed."}`, { cause: error });
        throw new Error(`${error instanceof Error ? error.message : "Cannot read final check output."} Output: ${path}`, { cause: error });
      }
      if (!report.ok) {
        const disagreement = result.exitCode === 0 ? "Final check exit disagrees with its output." : undefined;
        const recovered = await recoverFailure(new Error(disagreement ?? "Final check failed."), expected);
        if (disagreement !== undefined && recovered.failure !== undefined) recovered.failure.reason += ` ${disagreement}`;
        return recovered;
      }
      if (saveFailure !== undefined) throw new Error(`Check output not saved: ${saveFailure instanceof Error ? saveFailure.message : "Write failed."}`, { cause: saveFailure });
      return report;
    },
    save,
  };
}
