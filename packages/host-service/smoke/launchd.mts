#!/usr/bin/env node
// Registers, replaces and removes a throwaway launchd job through the real launchctl and login
// shell; macOS only. Run: node packages/host-service/smoke/launchd.mts
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createLaunchdServiceManager, type ServiceManager, type ServiceSpec } from "../src/index.ts";

export const SMOKE_LABEL = "test.cairn.cai-2042-smoke";

export type SmokeProbe = Readonly<{
  /** `launchctl print` output for the job, or undefined when launchd does not know it. */
  printJob(): string | undefined;
  log(line: string): void;
}>;

/** Runs every step, checks each one, and always removes the job; the result is the exit code. */
export async function runLaunchdSmoke(manager: ServiceManager, spec: ServiceSpec, probe: SmokeProbe): Promise<number> {
  const failures: string[] = [];
  const check = (step: string, passed: boolean, detail: unknown): void => {
    probe.log(`\n=== ${passed ? "PASS" : "FAIL"} ${step}\n${typeof detail === "string" ? detail : JSON.stringify(detail, null, 2)}`);
    if (!passed) failures.push(step);
  };
  const environmentLines = (): string =>
    (probe.printJob() ?? "").split("\n").filter((line) => /PATH =>|XDG_STATE_HOME =>|state =|pid =/u.test(line)).join("\n");
  let registered = false;
  try {
    const refusal = await manager.register({ ...spec, agentCommands: [...spec.agentCommands, "cairn-no-such-cli"] });
    check("an unresolvable CLI is refused", refusal.outcome === "refused" && refusal.reason === "agent-cli-unresolved", refusal);
    check("the refusal loaded nothing", probe.printJob() === undefined, probe.printJob() ?? "launchctl print: not found");

    const registration = await manager.register(spec);
    registered = registration.outcome === "registered";
    check("register", registered, registration);
    const afterRegister = environmentLines();
    const expectedPath = registration.outcome === "registered" ? registration.path : "(none)";
    check("launchd holds the registered PATH", afterRegister.includes(`PATH => ${expectedPath}`), afterRegister);

    const replacedState = `${spec.environment.XDG_STATE_HOME ?? ""}-replaced`;
    const replacement = await manager.replace({ ...spec, environment: { ...spec.environment, XDG_STATE_HOME: replacedState } });
    check("replace", replacement.outcome === "replaced", replacement);
    const afterReplace = environmentLines();
    check("launchd holds the replaced environment", afterReplace.includes(`XDG_STATE_HOME => ${replacedState}`), afterReplace);

    const removal = await manager.remove(spec.target);
    registered = removal.outcome !== "removed";
    check("remove", removal.outcome === "removed", removal);
    check("launchd no longer knows the job", probe.printJob() === undefined, probe.printJob() ?? "launchctl print: not found");
    const again = await manager.remove(spec.target);
    check("a second remove is refused", again.outcome === "refused" && again.reason === "not-registered", again);
  } catch (error) {
    check("the smoke ran without throwing", false, error instanceof Error ? error.stack ?? error.message : String(error));
  } finally {
    if (registered || probe.printJob() !== undefined) {
      const cleanup = await manager.remove(spec.target).catch((error: unknown) => ({ outcome: "threw", error: String(error) }));
      check("cleanup removed the job this run left behind", cleanup.outcome === "removed", cleanup);
    }
  }
  probe.log(failures.length === 0 ? "\nSMOKE PASSED" : `\nSMOKE FAILED: ${failures.join("; ")}`);
  return failures.length === 0 ? 0 : 1;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const workDirectory = mkdtempSync(join(tmpdir(), "cai-2042-smoke-"));
  const printJob = (): string | undefined => {
    try {
      return execFileSync("launchctl", ["print", `gui/${String(process.getuid?.())}/${SMOKE_LABEL}`], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      });
    } catch {
      return undefined;
    }
  };
  const spec: ServiceSpec = {
    target: { kind: "launchd", label: SMOKE_LABEL },
    program: process.execPath,
    arguments: ["-e", "setInterval(() => {}, 1 << 30)"],
    workingDirectory: workDirectory,
    environment: { XDG_STATE_HOME: join(workDirectory, "state") },
    agentCommands: ["codex", "claude"],
    run: { kind: "always" },
    logPath: join(workDirectory, "job.log"),
  };
  try {
    process.exitCode = await runLaunchdSmoke(createLaunchdServiceManager(), spec, { printJob, log: (line) => console.log(line) });
  } finally {
    rmSync(workDirectory, { recursive: true, force: true });
  }
}
