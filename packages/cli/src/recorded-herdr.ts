import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { enabledTaskDefinitions, recordedLaunchCommand, recordedProgramArguments, type ServiceManager } from "@cairn/host-service";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { isHerdrService, readInstallRecord, sameDefinitions } from "./host-install-record.ts";
import { createSetupToolRuntime } from "./setup-tool-runtime.ts";
import { HERDR_VERSION } from "./setup-tool-spec.ts";
import { setupCommandLog } from "./outside-command.ts";

export type HerdrVersionReader = (program: string) => Promise<string>;

export type RecordedHerdr =
  | Readonly<{ state: "kept"; program: string; version: string }>
  | Readonly<{ state: "broken"; reason: string }>;

export type RecordedHerdrContext = Readonly<{ platform: NodeJS.Platform; environment: NodeJS.ProcessEnv;
  signal?: AbortSignal | undefined; herdrVersion?: HerdrVersionReader | undefined }>;

/**
 * The program the Herdr job Cairn manages runs, when the install record matches the live definition. Undefined otherwise:
 * a first install and a Herdr somebody else runs are found on PATH as before.
 */
export async function recordedHerdr(context: RecordedHerdrContext, manager: () => Pick<ServiceManager, "inspect">): Promise<RecordedHerdr | undefined> {
  if (context.platform !== "darwin" && context.platform !== "win32") return undefined;
  const record = await readInstallRecord(resolveHostInstallPaths(context.environment, "").recordPath, []);
  for (const [label, service] of Object.entries(record.services)) {
    const recorded = service.recorded;
    if (!isHerdrService(label) || recorded === null) continue;
    const live = await manager().inspect(service.target);
    if (live.status !== "present" || !sameDefinitions(recorded, enabledTaskDefinitions(live.definitions))) continue;
    const program = (service.target.kind === "launchd" ? recordedProgramArguments(recorded, "launchd") : recordedLaunchCommand(recorded, service.target.kind))?.[0];
    if (program !== undefined) return readProgram(context, program);
  }
  return undefined;
}

async function readProgram(context: RecordedHerdrContext, program: string): Promise<RecordedHerdr> {
  const run = createSetupToolRuntime({ platform: context.platform, architecture: process.arch, environment: context.environment,
    signal: context.signal ?? new AbortController().signal }, setupCommandLog).version;
  const read = context.herdrVersion ?? (async (path: string) => { await access(path, constants.X_OK); return run(path); });
  const unreadable = { state: "broken", reason: `The Herdr service runs ${program}, and no version can be read from it.` } as const;
  const answer = await read(program).catch((error: unknown) => error);
  if (typeof answer !== "string") return unreadable;
  const version = answer.trim();
  return /^herdr \d+\.\d+\.\d+$/u.test(version) ? { state: "kept", program, version } : unreadable;
}

/** The line a person reads when the running Herdr is not the pinned one; undefined when it is. */
export function keptHerdrLine(version: string, pinned: string = HERDR_VERSION): string | undefined {
  return version === pinned ? undefined : `Keeping the running ${version}; this update does not move it to ${pinned}.`;
}
