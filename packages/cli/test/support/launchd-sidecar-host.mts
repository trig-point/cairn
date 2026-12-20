import type { ServiceDefinition, ServiceManager, ServiceTarget } from "@cairn/host-service";
import type { AdmissionCommand } from "../../src/admission-service.ts";

export type SidecarProcesses = Readonly<{ job: number; inventory: readonly number[]; children: readonly number[] }>;
/** A pgrep answer: the PIDs it prints, or its raw exit code and output. */
export type PgrepAnswer = readonly number[] | Readonly<{ code: number; stdout: string }>;
/** Each read is asked when inspection runs that command, so a fake can change state between reads. */
export type SidecarHostReads = Readonly<{ job: () => number; children: (job: number) => PgrepAnswer; inventory: () => PgrepAnswer }>;

/** A loaded, running launchd job that holds `definitions`. Owned sidecar inspection reads nothing else from the manager. */
export function runningLaunchdManager(target: Extract<ServiceTarget, { kind: "launchd" }>, definitions: readonly ServiceDefinition[]): ServiceManager {
  return { inspect: () => Promise.resolve({ status: "present", name: target.label, definitions, loaded: true, running: true }) } as unknown as ServiceManager;
}

/**
 * Answers as plutil, pgrep and launchctl print do for a sidecar job: `pgrep -f <entrypoint>` matches both the log
 * runner and its sidecar child, and `pgrep -P` lists the runner's child. Any other command fails like a missing tool.
 */
export function launchdSidecarCommand(readDefinition: (input: string) => unknown, reads: SidecarHostReads): AdmissionCommand {
  const answer = (found: PgrepAnswer) => Promise.resolve("code" in found ? found
    : found.length === 0 ? { code: 1, stdout: "" } : { code: 0, stdout: `${found.join("\n")}\n` });
  return (program, args, input) => {
    if (program === "/usr/bin/plutil") return Promise.resolve({ code: 0, stdout: JSON.stringify(readDefinition(input ?? "")) });
    if (program === "launchctl" && args[0] === "print") return Promise.resolve({ code: 0, stdout: `\tpid = ${String(reads.job())}\n` });
    if (program === "/usr/bin/pgrep" && args[0] === "-P") return answer(reads.children(Number(args[1])));
    if (program === "/usr/bin/pgrep" && args.includes("-f")) return answer(reads.inventory());
    return Promise.resolve({ code: 1, stdout: "" });
  };
}

/** A sidecar job whose process table is `processes()` at each read. */
export function launchdSidecarHost(definition: Readonly<{ label: string; programArguments: readonly string[]; environment: NodeJS.ProcessEnv }>,
  processes: () => SidecarProcesses): AdmissionCommand {
  return launchdSidecarCommand(() => ({ Label: definition.label, ProgramArguments: definition.programArguments, EnvironmentVariables: definition.environment }), {
    job: () => processes().job,
    children: (job) => { const current = processes(); return job === current.job ? current.children : []; },
    inventory: () => processes().inventory,
  });
}
