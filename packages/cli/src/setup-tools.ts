import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { posix, win32 } from "node:path";
import type { SetupAgent } from "./setup-agent-types.ts";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { createSetupToolRuntime } from "./setup-tool-runtime.ts";
import type { SetupStep } from "./setup-runner.ts";
import { publicSetupFailureReason } from "./setup-types.ts";
import { setupCommandLog } from "./outside-command.ts";
import { admissionClock } from "./admission-probe.ts";
import { bindInstallProgress, installWait } from "./install-progress.ts";
import { HERDR_VERSION, herdrAsset, SetupToolAnnouncementFailure, SetupToolConflict, SetupToolUnrecorded, type SetupTool, type SetupToolCheck, type SetupToolContext, type SetupToolRuntime, type TakeBack } from "./setup-tool-spec.ts";
import { readInstallRecord } from "./host-install-record.ts";
import { createWindowsTaskServiceManager, type ServiceManager } from "@cairn/host-service";
import { createCairnLaunchdManager } from "./install-launchd.ts";
import { keptHerdrLine, recordedHerdr, type HerdrVersionReader } from "./recorded-herdr.ts";

type ToolSelection = Readonly<{ role: "host" | "member"; hostMode?: "local" | "web-address"; agents: readonly SetupAgent[] }>;
type ToolStepContext<Answers> = Readonly<{ answers: Answers; platform: NodeJS.Platform; environment: NodeJS.ProcessEnv }>;
/** A failed announcement, an unrecorded write or a line left behind stays the step's answer: a later check would find a working tool and pass it. */
type ToolInstallCheck = SetupToolCheck & Readonly<{ announcementFailed?: true; unrecorded?: true; lineLeft?: true }>;

export function selectedSetupTools(answers: ToolSelection): SetupTool[] {
  return ["herdr", ...(answers.role === "host" && answers.hostMode !== "local" ? ["cloudflared" as const] : [])];
}

export type SetupToolOptions = Readonly<{ restartHerdr?: boolean; print?: (line: string) => void; manager?: (context: SetupToolContext) => Pick<ServiceManager, "inspect">;
  herdrVersion?: HerdrVersionReader }>;

export function createSetupToolSteps<Answers>(select: (answers: Answers) => ToolSelection, architecture = process.arch, runtimeFactory = (context: SetupToolContext) => createSetupToolRuntime(context, setupCommandLog), options: SetupToolOptions = {}) {
  const told = new WeakSet<ToolStepContext<Answers>>();
  // A Herdr that Cairn manages is left as it runs, whatever PATH finds, unless a restart was allowed.
  const managedHerdr = async (context: ToolStepContext<Answers>, signal: AbortSignal): Promise<SetupToolCheck | undefined> => {
    if (options.restartHerdr === true) return undefined;
    const toolContext = withSignal(context, signal);
    const recorded = await recordedHerdr({ ...toolContext, herdrVersion: options.herdrVersion }, () => (options.manager ?? defaultToolManager)(toolContext));
    if (recorded === undefined) return undefined;
    if (recorded.state === "broken") return { state: "conflicting", reason: recorded.reason };
    const line = keptHerdrLine(recorded.version);
    if (line === undefined) return undefined;
    if (!told.has(context)) options.print?.(line);
    told.add(context);
    return { state: "done-and-ours", reason: line, path: recorded.program };
  };
  const failures = new WeakMap<ToolStepContext<Answers>, Map<SetupTool, ToolInstallCheck>>();
  const withSignal = (context: ToolStepContext<Answers>, signal: AbortSignal): SetupToolContext => ({ ...context, architecture, signal });
  return (["herdr", "cloudflared"] as const).map((tool) => ({
    id: `tool-${tool}`,
    applies: (context: ToolStepContext<Answers>) => selectedSetupTools(select(context.answers)).includes(tool),
    check: async (context: ToolStepContext<Answers>, signal: AbortSignal) => {
      const failure = failures.get(context)?.get(tool);
      if (failure?.announcementFailed || failure?.unrecorded || failure?.lineLeft) return failure;
      if (tool === "herdr" && select(context.answers).role === "member") {
        const external = await externalHerdrTool(context.environment);
        if (external !== undefined) return external;
      }
      if (tool === "herdr") {
        const managed = await managedHerdr(context, signal);
        if (managed !== undefined) return managed;
      }
      const toolContext = withSignal(context, signal);
      const result = await checkSetupTool(tool, toolContext, runtimeFactory(toolContext));
      return result.state === "done-and-ours" || result.state === "conflicting" ? result : failures.get(context)?.get(tool) ?? result;
    },
    action: async (context: ToolStepContext<Answers>, _handoffs: unknown, signal: AbortSignal): Promise<void> => {
      if (tool === "herdr" && select(context.answers).role === "member") {
        const external = await externalHerdrTool(context.environment);
        if (external?.state === "done-and-ours") return;
        if (external !== undefined) throw new Error(external.reason);
      }
      if (tool === "herdr") {
        const managed = await managedHerdr(context, signal);
        if (managed?.state === "done-and-ours") return;
        if (managed !== undefined) throw new Error(managed.reason);
      }
      const toolContext = withSignal(context, signal);
      const result = await installSetupTool(tool, toolContext, runtimeFactory(toolContext));
      if (result.state !== "done-and-ours") {
        if (!failures.has(context)) failures.set(context, new Map());
        failures.get(context)!.set(tool, result);
      } else failures.get(context)?.delete(tool);
      signal.throwIfAborted();
      if (result.state !== "done-and-ours") throw new Error(result.reason);
    },
  })) satisfies SetupStep<Answers>[];
}

function defaultToolManager(context: SetupToolContext): Pick<ServiceManager, "inspect"> {
  return context.platform === "win32"
    ? createWindowsTaskServiceManager({ launcherDirectory: win32.join(resolveHostInstallPaths(context.environment, "").cairnState, "launchers") })
    : createCairnLaunchdManager({});
}

async function externalHerdrTool(environment: NodeJS.ProcessEnv): Promise<SetupToolCheck | undefined> {
  const problems: string[] = [];
  const record = await readInstallRecord(resolveHostInstallPaths(environment, "").recordPath, problems);
  if (problems.length > 0) return { state: "conflicting", reason: "Cannot validate installed member record." };
  const herdr = record.member?.externalHerdr;
  if (herdr === undefined) return undefined;
  try { await access(herdr.programPath, constants.X_OK); }
  catch { return { state: "conflicting", reason: "External Herdr executable is unavailable." }; }
  return { state: "done-and-ours", reason: "External Herdr", path: herdr.programPath };
}

function validVersion(tool: SetupTool, version: string): boolean {
  switch (tool) {
    case "herdr": return version === HERDR_VERSION;
    case "cloudflared": return /^cloudflared version \d+\.\d+\.\d+(?:\s|$)/u.test(version);
    case "claude": return /^\d+\.\d+\.\d+ \(Claude Code\)$/u.test(version);
    case "codex": return /^codex-cli \d+\.\d+\.\d+(?:[-+][\w.-]+)?$/u.test(version);
  }
}

export async function checkSetupTool(tool: SetupTool, context: SetupToolContext, runtime: SetupToolRuntime = createSetupToolRuntime(context, setupCommandLog)): Promise<SetupToolCheck> {
  return installWait({ progress: context.progress ?? bindInstallProgress(), signal: context.signal }, `checking ${tool}`, admissionClock, () => checkTool(tool, context, runtime));
}

async function checkTool(tool: SetupTool, context: SetupToolContext, runtime: SetupToolRuntime): Promise<SetupToolCheck> {
  try { herdrAsset(context); } catch { return { state: "conflicting", reason: "Unsupported setup platform" }; }
  try {
    context.signal.throwIfAborted();
    let exposed: boolean | undefined;
    const path = await runtime.resolve(tool, (value) => { exposed = value; });
    if (path === undefined) { await runtime.preflight?.(tool); return { state: "absent", reason: `Install ${tool}` }; }
    const version = (await runtime.version(path)).trim();
    if (tool === "herdr" && version !== HERDR_VERSION && /^herdr \d+\.\d+\.\d+$/u.test(version)) {
      const shadowed = await shadowedHerdr(context, runtime, path, version, exposed);
      if (shadowed !== undefined) return shadowed;
    }
    if (tool === "herdr" && version === "herdr 0.9.1") {
      await runtime.preflight?.(tool);
      return { state: "absent", reason: "Upgrade herdr" };
    }
    return validVersion(tool, version)
      ? { state: "done-and-ours", reason: `${tool} ready`, path }
      : { state: "conflicting", reason: `${tool} version differs`, path };
  } catch (error) { return error instanceof SetupToolConflict ? { state: "conflicting", reason: error.message } : { state: "unknown", reason: publicSetupFailureReason(error, `Cannot check ${tool}`) }; }
}

async function shadowedHerdr(context: SetupToolContext, runtime: SetupToolRuntime, path: string, version: string, exposed: boolean | undefined): Promise<SetupToolCheck | undefined> {
  const installed = await runtime.installedHerdr?.();
  if (installed === undefined) return undefined;
  const paths = context.platform === "win32" ? win32 : posix;
  const same = context.platform === "win32" ? paths.normalize(installed).toLowerCase() === paths.normalize(path).toLowerCase() : paths.normalize(installed) === paths.normalize(path);
  if (same) return undefined;
  const directory = paths.dirname(installed);
  if (version === "herdr 0.9.1" && (exposed ?? await runtime.herdrDirectoryExposed?.(directory)) !== true) return undefined;
  return { state: "conflicting", reason: `${version} at ${path} comes before Cairn's ${HERDR_VERSION} at ${installed} on PATH. Remove or update it, or put ${directory} ahead of it on PATH.`, path };
}

export async function installSetupTool(tool: SetupTool, context: SetupToolContext, runtime: SetupToolRuntime = createSetupToolRuntime(context, setupCommandLog)): Promise<ToolInstallCheck> {
  const before = await checkSetupTool(tool, context, runtime);
  if (before.state !== "absent" || tool === "claude" || tool === "codex") return before;
  let failure: SetupToolCheck | undefined;
  const added: { takeBack?: TakeBack | void } = {};
  try { context.signal.throwIfAborted(); await installWait({ progress: context.progress ?? bindInstallProgress(), signal: context.signal }, `installing ${tool}`, admissionClock, async () => { added.takeBack = await runtime.install(tool); }); } catch (error) {
    if (error instanceof SetupToolAnnouncementFailure) {
      const diagnostic = publicSetupFailureReason(error.cause, "");
      return { state: "conflicting", reason: `${diagnostic}${diagnostic === "" ? "" : " "}${error.message}`, announcementFailed: true };
    }
    if (error instanceof SetupToolUnrecorded) return { state: "conflicting", reason: error.message, unrecorded: true };
    failure = { state: error instanceof SetupToolConflict ? "conflicting" : "unknown", reason: publicSetupFailureReason(error, `Cannot install ${tool}`) };
  }
  // An interrupted installer may have finished; read back before any retry.
  const after = await checkSetupTool(tool, context, runtime);
  if (after.state !== "done-and-ours" && after.state !== "conflicting" && failure !== undefined) return failure;
  // Whether an older Herdr still wins is only known once the line is there, so a refused setup takes it back.
  if (tool === "herdr" && after.state === "conflicting" && added.takeBack) {
    try { await added.takeBack(); }
    catch (error) { return { ...after, reason: `${after.reason} ${publicSetupFailureReason(error, "Setup could not take its PATH line back; remove it by hand")}.`, lineLeft: true }; }
  }
  return after.state === "absent" ? { state: "unknown", reason: `${tool} setup did not take effect` } : after;
}
