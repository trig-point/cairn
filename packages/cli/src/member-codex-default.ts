import { readFile } from "node:fs/promises";
import { get } from "node:http";
import { join, resolve } from "node:path";
import { configSchema } from "@cairn/contract/config";
import { MEMBER_INSTALL_ADMISSION_CEILING_MILLISECONDS } from "@cairn/contract/install-config";
import { codexDefaultsToCairn, editCodexDefault, readCodexConfig, writeCodexDefault, type CodexDefault } from "@cairn/connector";
import { admissionClock } from "./admission-probe.ts";
import { readInstallRecord, writeInstallRecord } from "./host-install-record.ts";
import { installWait } from "./install-progress.ts";
import { publicSetupFailureReason } from "./setup-types.ts";
import type { MemberConfigPlan } from "./member-install-config.ts";
import type { ResolvedMemberContext } from "./member-install-types.ts";
import type { SetupCheck } from "./setup-types.ts";

type OptionalFields = "codexPort" | "print" | "progress" | "phases" | "signal" | "clock" | "nodeProgram" | "writeOperations";
type CodexDefaultContext = Pick<ResolvedMemberContext, "environment" | "platform">
  & { readonly [Field in OptionalFields]?: ResolvedMemberContext[Field] | undefined };

const PORT_POLL_MILLISECONDS = 200;
const PORT_ANSWER_MILLISECONDS = 2_000;

function settings(plan: MemberConfigPlan, context: CodexDefaultContext) {
  const connector = configSchema.parse(plan.config).connector;
  return {
    stateRoot: connector?.modelGateway?.codex === undefined ? undefined : connector.paths.stateRoot,
    entry: join(plan.releaseRoot, "packages", "cli", "dist", "bin.js"),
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

/** The port the running connector serves: its ingress answers 403 outside the Codex path. */
async function livePort(stateRoot: string): Promise<number | undefined> {
  const saved = await readFile(join(stateRoot, "codex-ingress-port"), "utf8").catch(unlessMissing(undefined));
  const port = Number(saved?.trim());
  if (!Number.isInteger(port) || port <= 0) return undefined;
  return await new Promise((settle) => {
    const request = get({ host: "127.0.0.1", port, path: "/", timeout: PORT_ANSWER_MILLISECONDS }, (response) => {
      response.resume();
      settle(response.statusCode === 403 ? port : undefined);
    });
    request.on("timeout", () => request.destroy()).on("error", () => settle(undefined));
  });
}

async function waitForPort(stateRoot: string, context: CodexDefaultContext): Promise<number | undefined> {
  const clock = context.clock ?? admissionClock;
  const read = context.codexPort ?? livePort;
  const signal = context.signal ?? new AbortController().signal;
  const { progress, phases, print } = context;
  const report = { progress, phases, signal, ...(print === undefined ? {} : { print }) };
  return await installWait(report, "waiting for the Codex gateway port", clock, async () => {
    const deadline = clock.now() + MEMBER_INSTALL_ADMISSION_CEILING_MILLISECONDS;
    let port = await read(stateRoot);
    while (port === undefined && !signal.aborted && clock.now() < deadline) {
      await clock.wait(PORT_POLL_MILLISECONDS, signal);
      port = await read(stateRoot);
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

/** Why the file is left alone, so no port is waited for where the person already chose. */
async function leftAlone(config: string, node: string, entry: string): Promise<string | undefined> {
  const file = await readCodexConfig(config);
  if ("skipped" in file) return file.skipped;
  const edit = editCodexDefault(file.source, { port: 1, node, entry });
  return "skipped" in edit ? edit.skipped : undefined;
}

/** Writes Codex's gateway block, or removes it once Codex has no gateway. Returns why the install is refused. */
export async function applyMemberCodexDefault(plan: MemberConfigPlan, context: CodexDefaultContext): Promise<string | undefined> {
  const { stateRoot, entry, config } = settings(plan, context);
  const print = context.print ?? (() => undefined);
  if (stateRoot === undefined && plan.record.codexDefaultConfig === undefined) return undefined;
  if (context.platform === "linux") {
    print("Codex gateway default: not written on Linux.");
    return undefined;
  }
  const named = context.environment.CODEX_HOME;
  if (plan.record.codexDefaultConfig !== undefined && named && resolve(named, "config.toml") !== config) {
    print(`Codex gateway default: using ${config}, not CODEX_HOME.`);
  }
  let value: CodexDefault | undefined;
  if (stateRoot !== undefined) {
    const node = context.nodeProgram ?? process.execPath;
    const reason = await leftAlone(config, node, entry);
    if (reason !== undefined) {
      print(`Codex gateway default not changed: ${config}, ${reason}.`);
      return undefined;
    }
    const port = await waitForPort(stateRoot, context);
    if (port === undefined) return "Codex gateway port did not answer; rerun the member install.";
    value = { port, node, entry };
  }
  // Recorded before the write, so uninstall knows the file even if this run stops here.
  if (value !== undefined) await saveConfigPath(plan, context, config);
  const written = await writeCodexDefault(config, value).catch((error: unknown) =>
    ({ failed: publicSetupFailureReason(error, "rerun the member install") }));
  if (typeof written === "object" && "failed" in written) return `Cannot write ${config}: ${written.failed}.`;
  if (typeof written === "object") {
    print(`Codex gateway default not changed: ${config}, ${written.skipped}.`);
    return undefined;
  }
  if (value === undefined) await saveConfigPath(plan, context, undefined);
  return undefined;
}

/** Done when a rerun would leave the Codex config as it is; a file left alone counts only while Codex is off Cairn's block. */
export async function checkMemberCodexDefault(plan: MemberConfigPlan, context: CodexDefaultContext): Promise<SetupCheck> {
  const { stateRoot, entry, config } = settings(plan, context);
  const done: SetupCheck = { state: "done-and-ours" };
  if (context.platform === "linux" || (stateRoot === undefined && plan.record.codexDefaultConfig === undefined)) return done;
  const leftOpen = async (reason: string): Promise<SetupCheck> => await codexDefaultsToCairn(config)
    ? { state: "conflicting", reason: `Codex uses Cairn's block in ${config}, but ${reason}.` } : done;
  const node = context.nodeProgram ?? process.execPath;
  const file = await readCodexConfig(config);
  if ("skipped" in file) return await leftOpen(file.skipped);
  const probe = editCodexDefault(file.source, stateRoot === undefined ? undefined : { port: 1, node, entry });
  if ("skipped" in probe) return await leftOpen(probe.skipped);
  let value: CodexDefault | undefined;
  if (stateRoot !== undefined) {
    const port = await (context.codexPort ?? livePort)(stateRoot);
    if (port === undefined) return { state: "absent" };
    value = { port, node, entry };
  }
  const next = editCodexDefault(file.source, value);
  if ("skipped" in next) return await leftOpen(next.skipped);
  return next.text === file.source ? done : { state: "absent" };
}

/** Uninstall takes the block out of the recorded config and leaves every other line. */
export async function removeMemberCodexDefault(recordPath: string, print: (line: string) => void): Promise<void> {
  const path = (await readInstallRecord(recordPath, [])).codexDefaultConfig;
  if (path === undefined) return;
  const removed = await writeCodexDefault(path, undefined).catch((error: unknown) => ({ failed: publicSetupFailureReason(error, "it cannot be written") }));
  if (typeof removed === "object") print(`Delete Cairn's block from ${path} by hand: ${"failed" in removed ? removed.failed : removed.skipped}.`);
}
