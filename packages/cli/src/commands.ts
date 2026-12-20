import { MemberHandoffPending, requireNoMemberHandoff } from "./member-handoff-guard.ts";
import { bindInstallProgress, installWait } from "./install-progress.ts";
import { admissionClock } from "./admission-probe.ts";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import type { ConfigEnvironment } from "@cairn/contract/config";
import { readInstallRecord, writeInstallRecord } from "./host-install-record.ts";
import { tryTakeRunLock } from "./backup/run-lock.ts";
import { emitCommandRun } from "./command-telemetry.ts";
import { installModelGateway } from "./model-gateway-install.ts";
import { receiptSite } from "./install-receipt-writes.ts";
import type { ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";
import { memberGatewayRerunCommand } from "./install-command.ts";
import type { DashboardSessionTransport } from "./model-gateway-dashboard.ts";
import type { DashboardBrowser } from "./dashboard-browser.ts";
import { ConfigPublicationError, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import { createWindowsConfigWriteOperations } from "./windows-private-publication.ts";
import { readHiddenPassword } from "./herdr-signing/password.ts";

export async function runModelGatewayLoginCommand(argumentsList: readonly string[], context: Readonly<{
  environment: ConfigEnvironment;
  platform: NodeJS.Platform;
  print: (line: string) => void;
  warn?: (line: string) => void;
  adapter: ModelGatewayDockerAdapter;
  signal?: AbortSignal;
  confirmTeamClaudeLogin?: () => Promise<boolean>;
  confirmCodexLogin?: () => Promise<boolean>;
  loginPrompt?: (question: string) => Promise<string>;
  stdoutIsTerminal?: boolean;
  dashboardSessionTransport?: DashboardSessionTransport;
  dashboardBrowser?: DashboardBrowser;
  writeOperations?: ConfigWriteOperations;
  /** Setup stops on the typed outcome instead of an exit code. */
  propagatePublicationFailure?: true;
}>): Promise<number> {
  const started = process.hrtime.bigint();
  let exitCode = 1;
  try {
    exitCode = await retryModelGatewayLogin(argumentsList, context);
    return exitCode;
  } finally {
    await emitCommandRun("commands.ts", started, exitCode, context.environment);
  }
}

async function retryModelGatewayLogin(argumentsList: readonly string[], context: Parameters<typeof runModelGatewayLoginCommand>[1]): Promise<number> {
  const variant = gatewayLoginVariant(argumentsList);
  if (variant === undefined) {
    context.print("Usage: cairn model-gateway login [gemini]");
    return 2;
  }
  const retryLine = `Retry: cairn model-gateway ${argumentsList.join(" ")}`;
  const progress = bindInstallProgress();
  const paths = resolveHostInstallPaths(context.environment, "");
  const attempt = await tryTakeRunLock(paths.lockPath, "cairn model-gateway login");
  if (attempt.kind !== "held") {
    switch (attempt.kind) {
      case "busy": context.print("Model gateway is busy."); break;
      case "sqlite-unavailable": context.print("Model gateway lock needs Node SQLite."); break;
      case "failed": context.print("Model gateway lock unavailable."); break;
    }
    return 1;
  }
  try {
    await requireNoMemberHandoff(context.environment);
    const problems: string[] = [];
    const record = await installWait({ progress }, "reading gateway install record", admissionClock, () => readInstallRecord(paths.recordPath, problems));
    if (problems.length > 0) {
      context.print("Model gateway install record unavailable.");
      return 1;
    }
    if (variant === "gemini") return await loginGemini(record.modelGateway, context, progress);
    if (record.member !== undefined) {
      context.print(`Retry: ${memberGatewayRerunCommand(record.member.nodeId)}`);
      return 1;
    }
    if (record.modelGateway === undefined) {
      context.print("Model gateway install record unavailable.");
      return 1;
    }
    const writeOperations = context.writeOperations ?? (context.platform === "win32" ? createWindowsConfigWriteOperations() : undefined);
    const problem = await installModelGateway({
      progress, adapter: context.adapter, stateDirectory: paths.cairnState,
      ...(context.signal === undefined ? {} : { signal: context.signal }),
      rerunCommand: "cairn model-gateway login", platform: context.platform, record, receipt: receiptSite(context.environment, context.platform, "model-gateway"),
      persist: () => writeInstallRecord(paths.recordPath, record, writeOperations),
      print: (line) => { if (line !== retryLine) context.print(line); },
      ...(context.confirmTeamClaudeLogin === undefined ? {} : { confirmTeamClaudeLogin: context.confirmTeamClaudeLogin }),
      ...(context.confirmCodexLogin === undefined ? {} : { confirmCodexLogin: context.confirmCodexLogin }),
      ...(context.loginPrompt === undefined ? {} : { loginPrompt: context.loginPrompt }),
      ...(context.stdoutIsTerminal === undefined ? {} : { stdoutIsTerminal: context.stdoutIsTerminal }),
      ...(context.dashboardSessionTransport === undefined ? {} : { dashboardSessionTransport: context.dashboardSessionTransport }),
      ...(context.dashboardBrowser === undefined ? {} : { dashboardBrowser: context.dashboardBrowser }),
    });
    if (problem === undefined) return 0;
    context.print(problem);
    context.print(retryLine);
    return 1;
  } catch (error) {
    return await reportLoginFailure(variant, error, context.print, retryLine, context.propagatePublicationFailure === true);
  } finally {
    attempt.lock.release();
  }
}

async function reportLoginFailure(variant: "default" | "gemini", error: unknown, print: (line: string) => void, retryLine: string, propagate: boolean): Promise<1> {
  if (propagate && error instanceof ConfigPublicationError) throw error;
  if (error instanceof MemberHandoffPending) { print(error.message); return 1; }
  // A refused record keeps the prior one, so a retry is safe; an unconfirmed one must be checked first.
  if (error instanceof ConfigPublicationError) { print(error.message); if (error.outcome === "unconfirmed") return 1; }
  else print(await loginFailure(variant, error));
  print(retryLine);
  return 1;
}

async function loginFailure(variant: "default" | "gemini", error: unknown): Promise<string> {
  if (variant === "default") return "Model gateway login incomplete.";
  const { cliproxyDiagnostic } = await import("./cliproxy-install.ts");
  return cliproxyDiagnostic(error, "Gemini gateway login incomplete.");
}

function gatewayLoginVariant(args: readonly string[]): "default" | "gemini" | undefined {
  if (args[0] !== "login") return undefined;
  if (args.length === 1) return "default";
  return args.length === 2 && args[1] === "gemini" ? "gemini" : undefined;
}

async function loginGemini(record: Awaited<ReturnType<typeof readInstallRecord>>["modelGateway"],
  context: Parameters<typeof runModelGatewayLoginCommand>[1], progress: ReturnType<typeof bindInstallProgress>): Promise<number> {
  if (!record?.balancers?.includes("gemini")) {
    context.print("Gemini gateway is not installed.");
    return 1;
  }
  const { addGeminiLoginKey, openInstalledGeminiPool } = await import("./cliproxy-install.ts");
  const pool = await installWait({ progress }, "checking CLIProxyAPI", admissionClock,
    () => openInstalledGeminiPool(context.adapter, record, context.signal));
  const bytes = await readHiddenPassword(process.stdin, text => { process.stderr.write(text); }, undefined,
    { prompt: "Gemini API key: ", ...(context.signal === undefined ? {} : { signal: context.signal }), ceilingMs: null, validateInput: false });
  try {
    const fingerprint = await installWait({ progress }, "saving Gemini API key", admissionClock, () => addGeminiLoginKey(pool, bytes.toString("utf8")));
    context.print(`Gemini key saved: ${fingerprint}`);
    return 0;
  } finally {
    bytes.fill(0);
  }
}
