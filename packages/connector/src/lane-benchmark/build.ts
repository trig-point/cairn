import { realpath } from "node:fs/promises";
import { isBenchmarkCommit, laneBenchmarkBuildMarker, managedLaneProfile, type BenchmarkBuildReceipt } from "./evidence.ts";
import { runBenchmarkCommand } from "./runtime.ts";

async function assertPinnedWorkspace(workspace: string, pinnedCommit: string): Promise<void> {
  const deadline = AbortSignal.timeout(10_000);
  const revision = await runBenchmarkCommand(workspace, "git", ["rev-parse", "HEAD"], deadline, true);
  const status = await runBenchmarkCommand(workspace, "git", ["status", "--porcelain"], deadline, true);
  if (revision.code !== 0 || revision.output.trim() !== pinnedCommit || status.code !== 0 || status.output.trim() !== "") {
    throw new Error("Benchmark workspace differs from the pinned commit");
  }
}

async function build(attemptId: string, sessionId: string, pinnedCommit: string): Promise<BenchmarkBuildReceipt> {
  if (!attemptId || !sessionId || !isBenchmarkCommit(pinnedCommit)) throw new Error("Missing benchmark build identity");
  const workspace = await realpath(process.cwd());
  await assertPinnedWorkspace(workspace, pinnedCommit);
  const deadline = AbortSignal.timeout(managedLaneProfile.buildTimeoutMs);
  const startedAt = Date.now();
  const result = await runBenchmarkCommand(workspace, "pnpm",
    ["exec", "turbo", "run", "build", "--filter=@cairn/connector", "--concurrency=1", "--cache=local:w"], deadline);
  const endedAt = Date.now();
  await assertPinnedWorkspace(workspace, pinnedCommit);
  if (result.code === null && !deadline.aborted) throw new Error("Build exited without an observed result");
  return {
    attemptId, workspace, commit: pinnedCommit, sessionId, startedAt, endedAt,
    exitCode: deadline.aborted ? null : result.code, timedOut: deadline.aborted, outputHash: result.outputHash,
  };
}

const [attemptId = "", sessionId = "", pinnedCommit = ""] = process.argv.slice(2);
try {
  const result = await build(attemptId, sessionId, pinnedCommit);
  console.log(laneBenchmarkBuildMarker + JSON.stringify(result));
} catch (error: unknown) {
  console.error(error);
  process.exitCode = 1;
}
