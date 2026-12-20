import assert from "node:assert/strict";
import childProcess, { type ChildProcess, type ExecFileException, type ExecFileOptionsWithStringEncoding } from "node:child_process";
import { writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import type { MockTracker, TestContext } from "node:test";
import { fileURLToPath } from "node:url";

type GitScenario = Readonly<{ kind: "clock" | "stalled" }> | Readonly<{ kind: "unexpected"; marker: string }>;

export function mockTelemetryGit(tracker: MockTracker, scenario: GitScenario): () => void {
  // A stalled Git starts as slowly as the machine allows, so its deadline is stepped like the clock case.
  const stepped = scenario.kind !== "unexpected";
  if (stepped) tracker.timers.enable({ apis: ["setTimeout"] });
  const children = new Set<ChildProcess>();
  const execFile = childProcess.execFile;
  const executor = tracker.method(childProcess, "execFile", ((program: string, argumentsList: readonly string[], options: ExecFileOptionsWithStringEncoding,
    callback: (error: ExecFileException | null, stdout: string, stderr: string) => void) => {
    assert.equal(program, "git");
    assert.equal(options.timeout, 2_000);
    if (scenario.kind === "unexpected") writeFileSync(scenario.marker, "unexpected lookup");
    const executable = scenario.kind === "stalled" ? process.execPath : program;
    const argumentsForChild = scenario.kind === "stalled"
      ? ["--disable-warning=ExperimentalWarning", fileURLToPath(new URL("./telemetry-stalled-git.mts", import.meta.url))] : argumentsList;
    const child = execFile(executable, argumentsForChild, stepped ? { ...options, timeout: 0 } : options, callback);
    children.add(child);
    if (stepped) {
      // A frozen timer cannot keep Windows alive until Git delivers its callback.
      const reference = tracker.method(child, "unref", () => child);
      const deadline = setTimeout(() => child.kill(options.killSignal), options.timeout);
      child.once("close", () => { clearTimeout(deadline); reference.mock.restore(); });
    }
    child.once("close", () => children.delete(child));
    return child;
  }) as typeof childProcess.execFile);
  syncBuiltinESMExports();
  return () => {
    executor.mock.restore();
    syncBuiltinESMExports();
    if (stepped) tracker.timers.reset();
    for (const child of children) child.kill("SIGKILL");
  };
}

export function stepTelemetryClock(context: TestContext): void {
  context.after(mockTelemetryGit(context.mock, { kind: "clock" }));
}
