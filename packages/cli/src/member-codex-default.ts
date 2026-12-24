import { access, readFile } from "node:fs/promises";
import { get } from "node:http";
import { join, resolve } from "node:path";
import { configSchema } from "@cairn/contract/config";
import { MEMBER_INSTALL_ADMISSION_CEILING_MILLISECONDS } from "@cairn/contract/install-config";
import { editCodexDefault, writeCodexDefault, type CodexDefault } from "@cairn/connector";
import { admissionClock } from "./admission-probe.ts";
import { readInstallRecord, writeInstallRecord } from "./host-install-record.ts";
import { installWait } from "./install-progress.ts";
import { publicSetupFailureReason } from "./setup-types.ts";
import { bootstrapPaths } from "./uninstall-layout.ts";
import type { MemberConfigPlan } from "./member-install-config.ts";
import type { ResolvedMemberContext } from "./member-install-types.ts";

type OptionalFields = "print" | "progress" | "phases" | "signal" | "clock" | "nodeProgram" | "writeOperations";
type CodexDefaultContext = Pick<ResolvedMemberContext, "environment" | "platform">
  & { readonly [Field in OptionalFields]?: ResolvedMemberContext[Field] | undefined };

const PORT_POLL_MILLISECONDS = 200;

function settings(plan: MemberConfigPlan, context: CodexDefaultContext) {
  const connector = configSchema.parse(plan.config).connector;
  const launchers = bootstrapPaths(context.environment, context.platform, plan.paths.home);
  return {
    stateRoot: connector?.modelGateway?.codex === undefined ? undefined : connector.paths.stateRoot,
    launcher: launchers === undefined ? undefined : join(launchers.bin, "cairn.mjs"),
    config: plan.record.codexDefaultConfig
      ?? resolve(context.environment.CODEX_HOME || join(plan.paths.home, ".codex"), "config.toml"),
  };
}

/** A missing file answers `missing`; any other failure is the caller's to report. */
function unlessMissing<Value>(missing: Value): (error: NodeJS.ErrnoException) => Value {
  return (error) => {
    if (error.code === "ENOENT") return missing;
    throw error;
  };
}

const exists = (path: string) => access(path).then(() => true, unlessMissing(false));

/** The port the running connector serves: its ingress answers 403 outside the Codex path. */
async function livePort(stateRoot: string): Promise<number | undefined> {
  const saved = await readFile(join(stateRoot, "codex-ingress-port"), "utf8").catch(unlessMissing(undefined));
  const port = Number(saved?.trim());
  if (!Number.isInteger(port) || port <= 0) return undefined;
  return await new Promise((settle) => {
    const request = get({ host: "127.0.0.1", port, path: "/", timeout: PORT_POLL_MILLISECONDS }, (response) => {
      response.resume();
      settle(response.statusCode === 403 ? port : undefined);
    });
    request.on("timeout", () => request.destroy()).on("error", () => settle(undefined));
  });
}

async function waitForPort(stateRoot: string, context: CodexDefaultContext): Promise<number | undefined> {
  const clock = context.clock ?? admissionClock;
  const signal = context.signal ?? new AbortController().signal;
  const { progress, phases, print } = context;
  const report = { progress, phases, signal, ...(print === undefined ? {} : { print }) };
  return await installWait(report, "waiting for the Codex gateway port", clock, async () => {
    const deadline = clock.now() + MEMBER_INSTALL_ADMISSION_CEILING_MILLISECONDS;
    let port = await livePort(stateRoot);
    while (port === undefined && !signal.aborted && clock.now() < deadline) {
      await clock.wait(PORT_POLL_MILLISECONDS, signal);
      port = await livePort(stateRoot);
    }
    return port;
  }, (port) => port !== undefined);
}

async function saveConfigPath(plan: MemberConfigPlan, context: CodexDefaultContext, path: string | undefined): Promise<void> {
  const problems: string[] = [];
  const record = await readInstallRecord(plan.paths.recordPath, problems);
  if (problems.length > 0 || record.codexDefaultConfig === path) return;
  if (path === undefined) delete record.codexDefaultConfig;
  else record.codexDefaultConfig = path;
  await writeInstallRecord(plan.paths.recordPath, record, context.writeOperations);
}

/** Writes Codex's gateway block, or removes it once Codex has no gateway. Returns why the install is refused. */
export async function applyMemberCodexDefault(plan: MemberConfigPlan, context: CodexDefaultContext): Promise<string | undefined> {
  const { stateRoot, launcher, config } = settings(plan, context);
  const print = context.print ?? (() => undefined);
  if (stateRoot === undefined && plan.record.codexDefaultConfig === undefined) return undefined;
  if (context.platform === "linux") {
    print("Codex gateway default: not written on Linux.");
    return undefined;
  }
  let value: CodexDefault | undefined;
  if (stateRoot !== undefined) {
    if (launcher === undefined || !await exists(launcher)) {
      print("Codex gateway default skipped: no Cairn launcher.");
      return undefined;
    }
    const port = await waitForPort(stateRoot, context);
    if (port === undefined) return "Codex gateway port did not answer; rerun the member install.";
    value = { port, node: context.nodeProgram ?? process.execPath, launcher };
  }
  // Recorded before the write, so uninstall knows the file even if this run stops here.
  if (value !== undefined) await saveConfigPath(plan, context, config);
  const written = await writeCodexDefault(config, value).catch((error: unknown) =>
    ({ failed: publicSetupFailureReason(error, `Cannot write ${config}; rerun the member install.`) }));
  if (typeof written === "object" && "failed" in written) return written.failed;
  if (typeof written === "object") {
    print(`Codex gateway default not changed: ${config}, ${written.skipped}.`);
    return undefined;
  }
  if (value === undefined) await saveConfigPath(plan, context, undefined);
  return undefined;
}

/** Whether a rerun would leave the Codex config as it is; a file left alone on purpose counts. */
export async function memberCodexDefaultCurrent(plan: MemberConfigPlan, context: CodexDefaultContext): Promise<boolean> {
  const { stateRoot, launcher, config } = settings(plan, context);
  if (context.platform === "linux" || (stateRoot === undefined && plan.record.codexDefaultConfig === undefined)) return true;
  let value: CodexDefault | undefined;
  if (stateRoot !== undefined) {
    if (launcher === undefined || !await exists(launcher)) return true;
    const port = await livePort(stateRoot);
    if (port === undefined) return false;
    value = { port, node: context.nodeProgram ?? process.execPath, launcher };
  }
  const source = await readFile(config, "utf8").catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? "" : error);
  if (typeof source !== "string") return true;
  const next = editCodexDefault(source, value);
  return "skipped" in next || next.text === source;
}

/** Uninstall takes the block out of the recorded config and leaves every other line. */
export async function removeMemberCodexDefault(recordPath: string, print: (line: string) => void): Promise<void> {
  const path = (await readInstallRecord(recordPath, [])).codexDefaultConfig;
  if (path === undefined) return;
  const removed = await writeCodexDefault(path, undefined).catch((error: unknown) => ({ skipped: publicSetupFailureReason(error, "it cannot be written") }));
  if (typeof removed === "object") print(`Delete Cairn's block from ${path} by hand.`);
}
