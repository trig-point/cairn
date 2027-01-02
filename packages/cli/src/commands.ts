import { PROVIDER_KEYS_REASON_TEXT } from "@cairn/contract";
import { MemberHandoffPending, requireNoMemberHandoff } from "./member-handoff-guard.ts";
import { bindInstallProgress, installWait } from "./install-progress.ts";
import { admissionClock } from "./admission-probe.ts";
import { readGatewayMoveRefusal } from "@cairn/contract/host-record";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import type { ConfigEnvironment } from "@cairn/contract/config";
import { readInstallRecord, writeInstallRecord } from "./host-install-record.ts";
import { tryTakeRunLock } from "./backup/run-lock.ts";
import { emitCommandRun } from "./command-telemetry.ts";
import { configuredCodexGatewayImage, GatewayImageUnreadable } from "./gateway-docker-endpoint.ts";
import { addGeminiPage, installModelGateway } from "./model-gateway-install.ts";
import { WindowsPasteCancelled } from "./setup-handoffs.ts";
import { receiptSite } from "./install-receipt-writes.ts";
import type { ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";
import { memberGatewayRerunCommand } from "./install-command.ts";
import { GATEWAY_LOGIN_COMMAND } from "./model-gateway-record.ts";
import type { DashboardSessionTransport } from "./model-gateway-dashboard.ts";
import type { DashboardBrowser } from "./dashboard-browser.ts";
import { ConfigPublicationError, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import { createWindowsConfigWriteOperations } from "./windows-private-publication.ts";
import { gatewayMoveOpen, gatewayUpdateBlocks, isGatewayKeyFingerprint } from "@cairn/contract/fleet";
import type { ReadStream } from "node:tty";
import { GeminiNoRetry, geminiKeyNotFound } from "@cairn/host-service/gemini-key-errors";
import { SigningRefusal } from "./herdr-signing/refusal.ts";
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
  /** Where the hidden Gemini key prompt reads; stdin unless given. */
  keyInput?: ReadStream;
  stdoutIsTerminal?: boolean;
  dashboardSessionTransport?: DashboardSessionTransport;
  dashboardBrowser?: DashboardBrowser;
  writeOperations?: ConfigWriteOperations;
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
  const command = parseGatewayCommand(argumentsList);
  if ("problem" in command) {
    context.print(command.problem);
    return 2;
  }
  const { variant, keyChange, report, retryLine } = command;
  const progress = bindInstallProgress();
  const paths = resolveHostInstallPaths(context.environment, "");
  const attempt = await tryTakeRunLock(paths.lockPath, GATEWAY_LOGIN_COMMAND);
  if (attempt.kind !== "held") {
    switch (attempt.kind) {
      case "busy": context.print("Model gateway is busy."); break;
      case "sqlite-unavailable": context.print("Model gateway lock needs Node SQLite."); break;
      case "failed": context.print("Model gateway lock unavailable."); break;
    }
    return 1;
  }
  try {
    await requireGatewayLoginAdmission(context.environment);
    const problems: string[] = [];
    const record = await installWait({ progress }, "reading gateway install record", admissionClock, () => readInstallRecord(paths.recordPath, problems));
    if (problems.length > 0) {
      context.print("Model gateway install record unavailable.");
      return 1;
    }
    if (variant === "gemini" && gatewayUpdateBlocks(record.modelGateway, "gemini")) {
      context.print(gatewayMoveOpen("gemini").message);
      return 1;
    }
    if (keyChange !== undefined) return await changeInstalledGeminiKey(keyChange, record.modelGateway, context, progress);
    const addPage = () => addGeminiPage({ adapter: context.adapter, record, environment: context.environment, print: context.print, progress, signal: context.signal });
    if (variant === "gemini") return await loginGemini(record.modelGateway, context, progress, addPage);
    if (record.modelGateway === undefined) {
      context.print(record.member === undefined ? "Model gateway install record unavailable." : `Retry: ${memberGatewayRerunCommand(record.member.nodeId)}`);
      return 1;
    }
    const writeOperations = context.writeOperations ?? (context.platform === "win32" ? createWindowsConfigWriteOperations() : undefined);
    const problem = await installModelGateway({
      progress, adapter: context.adapter, stateDirectory: paths.cairnState,
      codexGatewayImage: configuredCodexGatewayImage(context.environment), askForSignIn: true, everyKind: true,
      ...(context.signal === undefined ? {} : { signal: context.signal }),
      rerunCommand: GATEWAY_LOGIN_COMMAND, platform: context.platform, record, receipt: receiptSite(context.environment, context.platform, "model-gateway"), writeOperations,
      persist: () => writeInstallRecord(paths.recordPath, record, writeOperations),
      print: (line) => { if (line !== retryLine) context.print(line); },
      ...(context.confirmTeamClaudeLogin === undefined ? {} : { confirmTeamClaudeLogin: context.confirmTeamClaudeLogin }),
      ...(context.confirmCodexLogin === undefined ? {} : { confirmCodexLogin: context.confirmCodexLogin }),
      ...(context.loginPrompt === undefined ? {} : { loginPrompt: context.loginPrompt }),
      ...(context.stdoutIsTerminal === undefined ? {} : { stdoutIsTerminal: context.stdoutIsTerminal }),
      ...(context.dashboardSessionTransport === undefined ? {} : { dashboardSessionTransport: context.dashboardSessionTransport }),
      ...(context.dashboardBrowser === undefined ? {} : { dashboardBrowser: context.dashboardBrowser }),
    });
    if (problem === undefined) {
      await addPage();
      return 0;
    }
    context.print(problem);
    context.print(retryLine);
    return 1;
  } catch (error) {
    return await reportLoginFailure(report, error, context.print, retryLine);
  } finally {
    attempt.lock.release();
  }
}

class GatewayLoginMoveRefusal extends Error {}

async function requireGatewayLoginAdmission(environment: ConfigEnvironment): Promise<void> {
  const refusal = await readGatewayMoveRefusal(environment);
  if (refusal !== undefined) throw new GatewayLoginMoveRefusal(refusal);
  await requireNoMemberHandoff(environment);
}

function parseGatewayCommand(args: readonly string[]) {
  const keyChange = geminiKeyCommand(args);
  const variant = keyChange === undefined ? gatewayLoginVariant(args) : "gemini";
  if (variant === undefined) return { problem: usage(args[0]) };
  // Checked before anything echoes the arguments, in case a key was typed here.
  if (keyChange !== undefined && !isGatewayKeyFingerprint(keyChange.fingerprint)) return { problem: "Invalid Gemini key fingerprint." };
  const report: "default" | "gemini" | "gemini-key" = keyChange === undefined ? variant : "gemini-key";
  // A typed fingerprint may be a secret, so a key command's retry holds a placeholder.
  const retried = keyChange === undefined ? args.join(" ")
    : `${keyChange.action} gemini <fingerprint>${keyChange.action === "remove" && keyChange.yes ? " --yes" : ""}`;
  return { variant, keyChange, report, retryLine: `Retry: cairn model-gateway ${retried}` };
}

async function reportLoginFailure(variant: "default" | "gemini" | "gemini-key", error: unknown, print: (line: string) => void, retryLine: string): Promise<1 | 130> {
  if (error instanceof GatewayLoginMoveRefusal) { print(error.message); return 1; }
  if (error instanceof WindowsPasteCancelled) { print(error.message); return 130; }
  if (error instanceof MemberHandoffPending || error instanceof GeminiNoRetry) { print(error.message); return 1; }
  if (error instanceof GatewayImageUnreadable) { print(error.message); print(retryLine); return 1; }
  // A refused record keeps the prior one, so a retry is safe; an unconfirmed one must be checked first.
  if (error instanceof ConfigPublicationError) { print(error.message); if (error.outcome === "unconfirmed") return 1; }
  else print(await loginFailure(variant, error));
  print(retryLine);
  return 1;
}

async function loginFailure(variant: "default" | "gemini" | "gemini-key", error: unknown): Promise<string> {
  if (variant === "default") return "Model gateway login incomplete.";
  const { cliproxyDiagnostic } = await import("./cliproxy-install.ts");
  return cliproxyDiagnostic(error, variant === "gemini" ? "Gemini gateway login incomplete." : "Gemini key change incomplete.");
}

function gatewayLoginVariant(args: readonly string[]): "default" | "gemini" | undefined {
  if (args[0] !== "login") return undefined;
  if (args.length === 1) return "default";
  return args.length === 2 && args[1] === "gemini" ? "gemini" : undefined;
}

type GeminiKeyCommand = Readonly<{ action: "remove"; fingerprint: string; yes: boolean } | { action: "replace"; fingerprint: string }>;

function geminiKeyCommand(args: readonly string[]): GeminiKeyCommand | undefined {
  const [action, balancer, fingerprint, ...flags] = args;
  if (balancer !== "gemini" || fingerprint === undefined) return undefined;
  if (action === "replace" && flags.length === 0) return { action, fingerprint };
  if (action !== "remove" || flags.length > 1 || (flags.length === 1 && flags[0] !== "--yes")) return undefined;
  return { action, fingerprint, yes: flags.length === 1 };
}

function usage(action: string | undefined): string {
  if (action === "remove") return "Usage: cairn model-gateway remove gemini <fingerprint> [--yes]";
  if (action === "replace") return "Usage: cairn model-gateway replace gemini <fingerprint>";
  return "Usage: cairn model-gateway login [gemini]";
}

async function changeInstalledGeminiKey(command: GeminiKeyCommand, record: Parameters<typeof loginGemini>[0],
  context: Parameters<typeof runModelGatewayLoginCommand>[1], progress: ReturnType<typeof bindInstallProgress>): Promise<number> {
  const pool = await openGeminiPool(record, context, progress);
  if (pool === undefined) return 1;
  const keys = await installWait({ progress }, "reading Gemini keys", admissionClock, () => pool.list(context.signal));
  if (!keys.includes(command.fingerprint)) throw geminiKeyNotFound();
  const { changeGeminiKey } = await import("./cliproxy-install.ts");
  if (command.action === "replace") {
    if (await refusedForAccount(pool, context, progress)) return 1;
    const fingerprint = await withHiddenGeminiKey(context, key => installWait({ progress }, "replacing Gemini API key", admissionClock,
      () => changeGeminiKey(pool, { action: "rotate", fingerprint: command.fingerprint, key })))
      .catch((error: unknown) => {
        if (error instanceof SigningRefusal && error.code === "keychain-password-required") throw new GeminiNoRetry("Replacing a Gemini key needs a terminal.", { cause: error });
        throw error;
      });
    context.print(`Gemini key replaced: ${fingerprint}`);
    return 0;
  }
  const last = keys.length === 1;
  const { confirmLogin } = await import("./model-gateway-install.ts");
  if (last && !command.yes && !await confirmLogin("Remove the last Gemini key? Gemini then stops for every machine. [y/N] ",
    context.loginPrompt, context.signal, false)) {
    context.print("Last Gemini key kept. Add --yes to remove it.");
    return 1;
  }
  await installWait({ progress }, "removing Gemini API key", admissionClock,
    () => changeGeminiKey(pool, { action: "remove", fingerprint: command.fingerprint, keepLast: !last }));
  context.print(`Gemini key removed: ${command.fingerprint}`);
  return 0;
}

/** Said before the key is asked for: the pool refuses the write either way. */
async function refusedForAccount(pool: NonNullable<Awaited<ReturnType<typeof openGeminiPool>>>,
  context: Parameters<typeof runModelGatewayLoginCommand>[1], progress: ReturnType<typeof bindInstallProgress>): Promise<boolean> {
  if (!await installWait({ progress }, "reading Google accounts", admissionClock, () => pool.holdsAccount(context.signal))) return false;
  context.print(PROVIDER_KEYS_REASON_TEXT["google-account"]);
  return true;
}

async function openGeminiPool(record: Parameters<typeof loginGemini>[0],
  context: Parameters<typeof runModelGatewayLoginCommand>[1], progress: ReturnType<typeof bindInstallProgress>) {
  if (!record?.balancers?.includes("gemini")) {
    context.print("Gemini gateway is not installed.");
    return undefined;
  }
  const { openInstalledGeminiPool } = await import("./cliproxy-install.ts");
  return installWait({ progress }, "checking CLIProxyAPI", admissionClock,
    () => openInstalledGeminiPool(context.adapter, record, context.signal));
}

async function withHiddenGeminiKey(context: Parameters<typeof runModelGatewayLoginCommand>[1],
  use: (key: string) => Promise<string>): Promise<string> {
  const bytes = await readHiddenPassword(context.keyInput ?? process.stdin, text => { process.stderr.write(text); }, undefined,
    { prompt: "Gemini API key: ", ...(context.signal === undefined ? {} : { signal: context.signal }), ceilingMs: null, validateInput: false });
  try { return await use(bytes.toString("utf8")); }
  finally { bytes.fill(0); }
}

async function loginGemini(record: Awaited<ReturnType<typeof readInstallRecord>>["modelGateway"],
  context: Parameters<typeof runModelGatewayLoginCommand>[1], progress: ReturnType<typeof bindInstallProgress>, addPage: () => Promise<void>): Promise<number> {
  const pool = await openGeminiPool(record, context, progress);
  if (pool === undefined || await refusedForAccount(pool, context, progress)) return 1;
  const { addGeminiLoginKey } = await import("./cliproxy-install.ts");
  const fingerprint = await withHiddenGeminiKey(context,
    key => installWait({ progress }, "saving Gemini API key", admissionClock, () => addGeminiLoginKey(pool, key)));
  context.print(`Gemini key saved: ${fingerprint}`);
  await addPage();
  return 0;
}
