import { ReviewAdmission } from "@cairn/critic-harness";
import { runCalibrationPanel } from "./command.ts";
import { atomicWriteReviewArtifact } from "./run-state.ts";

export type CalibrationWorkerInput = {
  args: string[]; identity: string; directory: string; step: string; artifactRoot: string;
  commits: { head: string; base: string }; resultFile: string;
};

if (process.send) {
  const parent = new AbortController();
  process.once("disconnect", () => parent.abort());
  process.once("message", (input: CalibrationWorkerInput) => {
    void runCalibrationPanel(input.args, input.identity, {
      openAdmission: () => ReviewAdmission.open(input.directory),
      calibration: input.step, artifactRoot: input.artifactRoot, commits: input.commits, signal: parent.signal,
    }, output => atomicWriteReviewArtifact(input.resultFile, JSON.parse(output))).then(
      code => { process.exitCode = code; },
      error => { process.stderr.write(`Calibration panel: ${String(error)}\n`); process.exitCode = 2; },
    ).finally(() => { if (process.connected) process.disconnect(); });
  });
}
