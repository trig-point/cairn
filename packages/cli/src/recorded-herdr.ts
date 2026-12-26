import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { posix, win32 } from "node:path";
import { enabledTaskDefinitions, recordedLaunchCommand, recordedProgramArguments, type ServiceManager } from "@cairn/host-service";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { isHerdrService, readInstallRecord, sameDefinitions } from "./host-install-record.ts";
import { createSetupToolRuntime } from "./setup-tool-runtime.ts";
import { HERDR_DIRECTORY, HERDR_VERSION } from "./setup-tool-spec.ts";
import { toolPaths } from "./setup-tool-platform.ts";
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
  for (const { target, recorded, program } of await recordedJobs(context)) {
    const live = await manager().inspect(target);
    if (live.status !== "present" || !sameDefinitions(recorded, enabledTaskDefinitions(live.definitions))) continue;
    return readProgram(context, program);
  }
  return undefined;
}

/** The program the install record says Herdr's job runs; no service tool is asked. */
export async function savedHerdrProgram(context: RecordedHerdrContext): Promise<string | undefined> {
  if (context.platform !== "darwin" && context.platform !== "win32") return undefined;
  return (await recordedJobs(context))[0]?.program;
}

async function recordedJobs(context: RecordedHerdrContext) {
  const record = await readInstallRecord(resolveHostInstallPaths(context.environment, "").recordPath, []);
  return Object.entries(record.services).flatMap(([label, { target, recorded }]) => {
    if (!isHerdrService(label) || recorded === null) return [];
    const program = (target.kind === "launchd" ? recordedProgramArguments(recorded, "launchd") : recordedLaunchCommand(recorded, target.kind))?.[0];
    return program === undefined ? [] : [{ target, recorded, program }];
  });
}

async function readProgram(context: RecordedHerdrContext, program: string): Promise<RecordedHerdr | undefined> {
  const run = createSetupToolRuntime({ platform: context.platform, architecture: process.arch, environment: context.environment,
    signal: context.signal ?? new AbortController().signal }, setupCommandLog).version;
  const read = context.herdrVersion ?? (async (path: string) => { await access(path, constants.X_OK); return run(path); });
  const unreadable = (cause?: string) => ({ state: "broken", reason: `The Herdr service runs ${program}, and no version can be read from it${cause === undefined ? "" : ` (${cause})`}. Put that file back, or run the same command again with --restart-herdr, which takes the herdr found on PATH.` }) as const;
  const answer = await read(program).then((output) => ({ output }), (error: unknown) => ({ error }));
  if ("error" in answer) {
    const { code, message } = answer.error as NodeJS.ErrnoException;
    // Cairn's own copy of the pinned release is one setup can put back, so it is looked for as before.
    if (code === "ENOENT" && isPinnedCopy(context, program)) return undefined;
    return unreadable(typeof code === "string" ? code : String(message).split("\n")[0]);
  }
  const version = answer.output.trim();
  return /^herdr \d+\.\d+\.\d+$/u.test(version) ? { state: "kept", program, version } : unreadable();
}

function isPinnedCopy(context: RecordedHerdrContext, program: string): boolean {
  const windows = context.platform === "win32";
  const { tools, join } = toolPaths(context);
  const pinned = join(tools, HERDR_DIRECTORY, windows ? "herdr.exe" : "herdr");
  return windows ? win32.normalize(program).toLowerCase() === win32.normalize(pinned).toLowerCase() : posix.normalize(program) === pinned;
}

/** The line a person reads when the running Herdr is not the pinned one; undefined when it is. */
export function keptHerdrLine(version: string, pinned: string = HERDR_VERSION): string | undefined {
  return version === pinned ? undefined : `Keeping the running ${version}; this update does not move it to ${pinned}.`;
}
