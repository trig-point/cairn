import { restartGatewayRoleServices } from "./gateway-role-restart.ts";
import { signedInGithub } from "./uninstall-legacy-corpus.ts";
import { eraseUninstallVaults } from "@cairn/sidecar/credential-vault";
import { gitGlobalConfig, windowsUserPath } from "./uninstall-bootstrap.ts";
import { windowsUserEnvironment } from "./windows-user-environment.ts";
import { appendFileSync, realpathSync } from "node:fs";
import { hostname } from "node:os";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { InstallInputError } from "@cairn/contract/install-config";
import { settleWindowsHome } from "@cairn/contract/corpus-home-policy";
import { processReleaseBuild } from "@cairn/contract/config";
import { CAIRN_COMMANDS } from "@cairn/contract/command-help";
import { LOCAL_SIGN_IN_COMMAND, PERSON_CHECK_RECOVERY_FLAG } from "@cairn/contract";
import { withSharedPowerShell, type SharedPowerShellReport } from "@cairn/host-service";
import { BACKUP_USAGE, BackupUsageError, runBackupCommand } from "./backup/commands.ts";
import { HOST_INSTALL_CHECK_USAGE, runInstallCommand, type InstallRequest, type ParsedInstallRequest } from "./install.ts";
import { installCommandResult } from "./install-command-result.ts";
import { bindInstallProgress, installPhases, installProgressClock, installTiming, installWait, type InstallPhases } from "./install-progress.ts";
import { emitCommandRun } from "./command-telemetry.ts";
import { runSignHerdrCommand, SIGN_HERDR_USAGE } from "./herdr-signing/sign-herdr.ts";
import { parseAdmitArguments, readAdmitInput, AdmitUsageError } from "./admit-arguments.ts";
import { runAdmit, type AdmitOutcome } from "./admit.ts";
import { CORPUS_USAGE, runCorpusCommand, createCorpusWriteOperations } from "./corpus-init.ts";
import { CORPUS_RESTORE_USAGE, runCorpusRestoreCommand } from "./corpus-restore-command.ts";
import { UNINSTALL_USAGE, runUninstallCommand } from "./uninstall.ts";
import { runAgentMcp } from "./uninstall-mcp.ts";
import { createLoggedDockerAdapter, createLoggedMacToolRunner, createLoggedSetupBrowser, withLoggedServiceCommands } from "./setup-command-runner.ts";
import { startAfterExit } from "./uninstall-after-exit.ts";
import { createInterface } from "node:readline/promises";
import { discoverLaunchdLabels, runLaunchdListing } from "./uninstall-services.ts";
import { MACHINE_RENAME_USAGE, runMachineRenameCommand } from "./machine-rename.ts";
import { SETTINGS_USAGE, runSettingsCommand } from "./settings.ts";
import { parseGatewayKinds } from "./gateway-kind-selection.ts";
import { INSTALL_OPTIONS } from "./install-command.ts";
import { createDashboardBrowser } from "./dashboard-browser.ts";
import { REVOKE_USAGE, runRevokeCommand } from "./revoke-command.ts";
import { AGENT_COMMAND_USAGE } from "./agent-command.ts";
import { AGENT_INBOX_USAGE } from "./agent-inbox.ts";
import { AGENT_SEND_USAGE, runAgentSendCommand } from "./agent-send.ts";
import { LANE_START_USAGE, runAgentCommand, runLaneStartCommand } from "./lane-start.ts";
import { runLaneDirectCommand } from "./lane-direct.ts";
import { LANE_STARTS_USAGE, runLaneStartsCommand } from "./lane-starts.ts";
import { LANE_COPIES_USAGE, runLaneCopiesCommand } from "./lane-copies-command.ts";
import { connectLanePlane } from "./lane-set-parent.ts";
import { LANE_CANARY_USAGE } from "./lane-canary.ts";
import { PROFILE_USAGE, runProfileCommand } from "./profile-command.ts";
import { USAGE_COMMAND_HELP, runUsageCommand } from "./usage-command.ts";
import { ANSWER_USAGE, ASK_USAGE, runAskCommand } from "./ask-command.ts";
import { GUIDE_USAGE, runGuideCommand } from "./guide-command.ts";
import { RULING_USAGE } from "./ruling-command.ts";
import { KNOWLEDGE_USAGE, runKnowledgeCommand } from "./knowledge-command.ts";
import { DIRECTOR_USAGE } from "./director-command.ts";
import { DECISION_USAGE, runDecisionCommand } from "./decision-command.ts";
import { RECEIPT_USAGE, runReceiptCommand } from "./receipt-command.ts";
import { REPOSITORY_USAGE, runRepositoryCommand } from "./repository-command.ts";
import { runWorkflowChangeCommand, WORKFLOW_CHANGE_USAGE } from "./workflow-change-command.ts";
import { MCP_USAGE, runMcpCommand } from "./mcp-command.ts";
import { SETUP_USAGE, runSetupCommand } from "./setup-command.ts";
import { repointStaleMcpRegistrations } from "./setup-mcp.ts";
import { createConfiguredGatewayDockerAdapter } from "./gateway-docker-endpoint.ts";
import { runModelGatewayCli } from "./model-gateway-cli.ts";
import { KEEL_USAGE, runKeelCommand } from "./keel-command.ts";
import { ARCHITECTURE_USAGE, runArchitectureCommand } from "./architecture-command.ts";
import { HOST_STATE_USAGE, runHostStateCommand } from "./host-state-command.ts";
import { ROLE_MOVE_USAGE, runRoleMoveCommand } from "./role-move-command.ts";
import { TRACKED_WORK_USAGE, runTrackedWorkCommand } from "./tracked-work-command.ts";
import { PATHS_USAGE, runPathsCommand } from "./paths-command.ts";

export const USAGE = [
  "usage:",
  "  cairn install --role host --browser-origin <https origin> --uplink-hostname <host> --review-research-host <node> [--tunnel-name <name>] [--node-id <id>] [--model-gateway-machine <node> --relay-hostname <host>] [--model-gateway] [--model-gateway-kinds <claude,codex,gemini>] [--sidecar-port <port>] [--uplink-port <port>] [--relay-port <port>] [--allow-bypass | --no-allow-bypass] [--overwrite] [--restart-herdr] [--update-hold] [--expect-host-state <absolute path>]",
  "  cairn install --role host --local [--node-id <id>] [--sidecar-port <port>] [--update-hold]",
  "  Host rerun: saved flags may be omitted. Optional paired flags: --tunnel-id <uuid> --tunnel-credentials-file <absolute path>; --access-team-domain <host> --access-audience-tag <64 hex> [--access-operator-email <email>]. Also --session <name>, --herdr <absolute path>, --cloudflared <absolute path>.",
  "  Corpus: a folder on the host, shared with members through Cairn.",
  HOST_INSTALL_CHECK_USAGE,
  "  cairn install --role member --uplink-url <wss url> --review-research-host <node> --node-id <id> [--browser-origin <https origin>] [--print-admit-line] [--model-gateway [--model-gateway-kinds <claude,codex,gemini>]] [--scheduled-review-repository <owner/repo>] [--review-data-host <node>] [--allow-bypass | --no-allow-bypass] [--session <name>] [--herdr <absolute path>] [--overwrite] [--restart-herdr] [--take-over-herdr [--check]]",
  "  Member rerun: recorded node, uplink, review/research host and review data host may be omitted.",
  "  --restart-herdr: consent to restart Herdr, which ends its panes. Without it, an install that would restart Herdr refuses.",
  "  --take-over-herdr: on a macOS member, replace the Herdr Cairn does not manage with its own, which ends its panes. --check prints the plan only.",
  "  --launch-daemon: start the macOS connector and Herdr at boot. Run sudo -v first, then install as the Cairn user.",
  "  --update-hold: host only; the sidecar starts held for an update, so readiness checks the hold instead of the web build and feed.",
  "  Corpus registration: --register-claude-corpus [--claude-executable <absolute path>]",
  "  Install exit 3: plane ready; notifications unconfirmed; retry record retained.",
  "  Install exit 4: config written; corpus registration failed.",
  "  cairn admit --review-research-host <node> -- <member-node> <credential>",
  REVOKE_USAGE,
  LANE_START_USAGE,
  LANE_STARTS_USAGE,
  LANE_CANARY_USAGE,
  LANE_COPIES_USAGE,
  "  cairn agent report",
  "  cairn agent list [--json]",
  AGENT_COMMAND_USAGE,
  AGENT_SEND_USAGE,
  AGENT_INBOX_USAGE,
  "  cairn agent previous-conversation [--cursor <cursor>] [--json]",
  PROFILE_USAGE,
  USAGE_COMMAND_HELP,
  ASK_USAGE,
  GUIDE_USAGE,
  DIRECTOR_USAGE,
  REPOSITORY_USAGE,
  WORKFLOW_CHANGE_USAGE,
  DECISION_USAGE,
  RECEIPT_USAGE,
  ANSWER_USAGE,
  RULING_USAGE,
  CORPUS_USAGE,
  CORPUS_RESTORE_USAGE,
  KNOWLEDGE_USAGE,
  UNINSTALL_USAGE,
  BACKUP_USAGE,
  SIGN_HERDR_USAGE,
  SETTINGS_USAGE,
  MCP_USAGE,
  SETUP_USAGE,
  MACHINE_RENAME_USAGE,
  ARCHITECTURE_USAGE,
  KEEL_USAGE,
  TRACKED_WORK_USAGE,
  HOST_STATE_USAGE,
  ROLE_MOVE_USAGE,
  PATHS_USAGE,
  "  cairn bot-round-sweep (--since <YYYY-MM-DD> | --rolling-days <n>) --operator <login> [--until <YYYY-MM-DD>] [--repo <owner/name>] [--dry-run]",
  "  cairn bot-round-sweep install --operator <login> [--preview]",
  `  ${LOCAL_SIGN_IN_COMMAND} [${PERSON_CHECK_RECOVERY_FLAG}]`,
  "  cairn model-gateway login [gemini]",
  "  cairn model-gateway usage gemini",
  "  cairn model-gateway open gemini",
  "  cairn model-gateway close gemini",
  "  cairn model-gateway update [--yes]",
  "  cairn model-gateway stop [--yes]",
  "  cairn model-gateway start",
  "  cairn model-gateway remove gemini <fingerprint> [--yes]",
  "  cairn model-gateway replace gemini <fingerprint>",
  "  cairn model-gateway endpoint add|change|key|on|off|remove|list",
  "  cairn model-gateway grok claim",
  "  cairn review-request < request.json",
  "  cairn review-report [YYYY-MM-DD]",
  "  cairn review-panel --help",
  "  cairn review-panel calibrate --help",
  "  cairn review-repair --help",
  "  cairn --version",
].join("\n");

const COMMAND_HELP = [...CAIRN_COMMANDS].map(([path, [does]]) => `  cairn ${path}: ${does}`).join("\n");

const EXIT_REFUSED = 1;
const EXIT_USAGE = 2;

export class UsageError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

/** Parses `install` arguments; a flag that belongs to the other role is refused, not ignored. */
export function parseInstallArguments(argumentList: readonly string[], defaultNodeId: string): ParsedInstallRequest {
  const [command, ...rest] = argumentList;
  requireInstallCommand(command);
  let values;
  try {
    ({ values } = parseArgs({
      args: [...rest],
      strict: true,
      allowPositionals: false,
      options: { ...INSTALL_OPTIONS, check: { type: "boolean" }, "write-host-state": { type: "string" }, "expect-host-state": { type: "string" } },
    }));
  } catch {
    throw new UsageError("invalid install options");
  }
  if (values["claude-executable"] !== undefined && values["register-claude-corpus"] !== true) throw new UsageError("--claude-executable requires --register-claude-corpus");
  const nodeId = values["node-id"] ?? defaultNodeId;
  const overwrite = values.overwrite;
  if (values.role === "host") {
    if (values["print-admit-line"] === true) throw new UsageError("--print-admit-line requires --role member");
    if (values["uplink-url"] !== undefined) {
      throw new UsageError("--uplink-url is a member option; a host serves the uplink");
    }
    if (values["scheduled-review-repository"] !== undefined) throw new UsageError("--scheduled-review-repository requires --role member");
    if (values["review-data-host"] !== undefined) throw new UsageError("--review-data-host requires --role member");
    requireNoTakeOver(values);
    validateHostStateOptions(values);
    return hostArguments(values, nodeId, overwrite);
  }
  if (values.role === "member") {
    requireNoHostStateOptions(values);
    requireTakeOverForCheck(values);
    if (Object.keys(values).some((key) => !["role", "node-id", "uplink-url", "browser-origin", "review-research-host", "print-admit-line", "model-gateway", "model-gateway-kinds", "allow-bypass", "no-allow-bypass", "session", "herdr", "corpus-repository", "scheduled-review-repository", "review-data-host", "snapshot-producer-root", "register-claude-corpus", "claude-executable", "overwrite", "restart-herdr", "launch-daemon", "take-over-herdr", "check"].includes(key))) {
      throw new UsageError("host options cannot be given to a member; a member runs no tunnel");
    }
    if (values["model-gateway-kinds"] !== undefined && values["model-gateway"] !== true) throw new UsageError("--model-gateway-kinds on a member needs --model-gateway");
    return memberArguments(values, overwrite);
  }
  throw new UsageError(values.role === undefined ? "--role is required" : "unknown role; expected host or member");
}

function requireNoTakeOver(values: Readonly<Record<string, string | boolean | undefined>>): void {
  if (values["take-over-herdr"] === true) throw new UsageError("--take-over-herdr requires --role member");
}

function validateHostStateOptions(values: Readonly<Record<string, string | boolean | undefined>>): void {
  if (values["update-hold"] === true && values.check === true) throw new UsageError("--update-hold cannot be used with --check");
  const writePath = values["write-host-state"];
  if (typeof writePath === "string") {
    if (values.check !== true) throw new UsageError("--write-host-state requires --check");
    if (!isAbsolute(writePath)) throw new UsageError("--write-host-state must be absolute");
  }
  const expectPath = values["expect-host-state"];
  if (typeof expectPath === "string") {
    if (values.check === true) throw new UsageError("--expect-host-state cannot be used with --check");
    if (!isAbsolute(expectPath)) throw new UsageError("--expect-host-state must be absolute");
  }
}

function requireNoHostStateOptions(values: Readonly<Record<string, string | boolean | undefined>>): void {
  if (values["write-host-state"] !== undefined) throw new UsageError("--write-host-state requires --role host");
  if (values["expect-host-state"] !== undefined) throw new UsageError("--expect-host-state requires --role host");
}

function requireTakeOverForCheck(values: Readonly<Record<string, string | boolean | undefined>>): void {
  if (values.check === true && values["take-over-herdr"] !== true) throw new UsageError("--check requires --role host or --take-over-herdr");
}

function memberArguments(values: Readonly<Record<string, string | boolean | undefined>>, overwrite: boolean): Extract<InstallRequest, { role: "member" }> {
  const options = {} as Record<string, string>;
  const mappings = [
    ["node-id", "nodeId"], ["uplink-url", "uplinkUrl"], ["review-research-host", "reviewResearchHost"],
    ["browser-origin", "browserOrigin"],
    ["session", "session"], ["herdr", "herdr"],
    ["corpus-repository", "corpusRepository"], ["snapshot-producer-root", "snapshotProducerRoot"],
    ["scheduled-review-repository", "scheduledReviewRepository"], ["review-data-host", "reviewDataHost"],
  ] as const;
  for (const [flag, field] of mappings) {
    const value = values[flag];
    if (typeof value === "string") options[field] = value;
  }
  return { role: "member", overwrite, ...registrationArguments(values), ...bypassArguments(values), ...restartHerdrArgument(values), ...(values["model-gateway"] === true ? { modelGateway: true } : {}), ...gatewayKindsArgument(values), ...takeOverArguments(values),
    ...(values["print-admit-line"] === true ? { printAdmitLine: true } : {}), ...(values["launch-daemon"] === true ? { launchDaemon: true } : {}), ...options };
}

function restartHerdrArgument(values: Readonly<Record<string, string | boolean | undefined>>): { restartHerdr?: true } {
  return values["restart-herdr"] === true ? { restartHerdr: true } : {};
}

function takeOverArguments(values: Readonly<Record<string, string | boolean | undefined>>): { takeOverHerdr?: true; check?: true } {
  return { ...(values["take-over-herdr"] === true ? { takeOverHerdr: true } : {}), ...(values.check === true ? { check: true } : {}) };
}

function registrationArguments(values: Readonly<Record<string, string | boolean | undefined>>) {
  return { ...(values["register-claude-corpus"] === true ? { registerClaudeCorpus: true } : {}),
    ...(typeof values["claude-executable"] === "string" ? { claudeExecutable: values["claude-executable"] } : {}) };
}

function bypassArguments(values: Readonly<Record<string, string | boolean | undefined>>): { allowBypass?: boolean } {
  if (values["allow-bypass"] === true && values["no-allow-bypass"] === true) throw new UsageError("choose --allow-bypass or --no-allow-bypass");
  if (values["allow-bypass"] === true) return { allowBypass: true };
  if (values["no-allow-bypass"] === true) return { allowBypass: false };
  return {};
}

function requireInstallCommand(command: string | undefined): void {
  if (command !== "install") throw new UsageError(command === undefined ? "no command given" : "unknown command");
}

function installGatewayKinds(value: string): ReturnType<typeof parseGatewayKinds> {
  try { return parseGatewayKinds(value); }
  catch (error) { throw new UsageError(error instanceof Error ? error.message : "invalid --model-gateway-kinds"); }
}

function gatewayKindsArgument(values: Readonly<Record<string, string | boolean | undefined>>): { modelGatewayKinds?: ReturnType<typeof parseGatewayKinds> } {
  const kinds = values["model-gateway-kinds"];
  return typeof kinds === "string" ? { modelGatewayKinds: installGatewayKinds(kinds) } : {};
}

function hostArguments(values: Readonly<Record<string, string | boolean | undefined>>, nodeId: string, overwrite: boolean): Extract<ParsedInstallRequest, { role: "host" }> {
  const options = {} as Record<string, string>;
  const mappings = [
    ["browser-origin", "browserOrigin"], ["tunnel-name", "tunnelName"],
    ["uplink-hostname", "uplinkHostname"], ["corpus-repository", "corpusRepository"],
    ["review-research-host", "reviewResearchHost"], ["tunnel-id", "tunnelId"],
    ["tunnel-credentials-file", "tunnelCredentialsFile"], ["access-team-domain", "accessTeamDomain"],
    ["access-audience-tag", "accessAudienceTag"], ["access-operator-email", "accessOperatorEmail"], ["session", "session"],
    ["herdr", "herdr"], ["cloudflared", "cloudflared"],
    ["snapshot-producer-root", "snapshotProducerRoot"],
    ["model-gateway-machine", "modelGatewayMachine"], ["relay-hostname", "relayHostname"],
  ] as const;
  for (const [flag, field] of mappings) {
    const value = values[flag];
    if (typeof value === "string") options[field] = value;
  }
  const ports = {} as Record<string, number>;
  const portMappings = [["sidecar-port", "sidecarPort"], ["uplink-port", "uplinkPort"], ["relay-port", "relayPort"]] as const;
  for (const [flag, field] of portMappings) {
    const value = values[flag];
    if (typeof value !== "string") continue;
    if (!/^[0-9]{1,5}$/u.test(value)) throw new UsageError(`--${flag} must be a port number`);
    ports[field] = Number(value);
  }
  return { role: "host", nodeId, overwrite, ...options, ...ports,
    ...(values.local === true ? { local: true } : {}),
    ...(values.check === true ? { check: true } : {}),
    ...(typeof values["write-host-state"] === "string" ? { writeHostStateFile: values["write-host-state"] } : {}),
    ...(typeof values["expect-host-state"] === "string" ? { expectHostStateFile: values["expect-host-state"] } : {}),
    ...(values["node-id"] === undefined ? { nodeIdDefaulted: true } : {}),
    ...registrationArguments(values), ...bypassArguments(values), ...restartHerdrArgument(values),
    ...(values["launch-daemon"] === true ? { launchDaemon: true } : {}),
    ...(values["update-hold"] === true ? { updateHold: true } : {}),
    ...(values["model-gateway"] === true ? { modelGateway: true } : {}),
    ...gatewayKindsArgument(values),
  };
}

// Only a person at a terminal is asked; off a terminal, uninstall keeps to its flags (CAI-3269).
function terminalAsk(): { ask?: (question: string) => Promise<boolean> } {
  if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) return {};
  return { ask: async (question) => {
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try { return /^y(?:es)?$/iu.test((await prompt.question(question)).trim()); } finally { prompt.close(); }
  } };
}

// The short hostname is the fresh-install default; reruns select the saved identity.
function defaultNodeId(): string {
  return hostname().split(".")[0] ?? hostname();
}

function runCorpus(argumentList: readonly string[], signal: AbortSignal): Promise<number> {
  const [command, ...rest] = argumentList;
  const context = {
    progress: bindInstallProgress(), signal, environment: process.env, platform: process.platform,
    writeOperations: createCorpusWriteOperations(process.platform),
    repositoryRoot: fileURLToPath(new URL("../../../", import.meta.url)), print: (line: string) => { process.stdout.write(`${line}\n`); },
  };
  return command === "restore" ? runCorpusRestoreCommand(rest, context) : runCorpusCommand(argumentList, context);
}

// `backup` is dispatched before install parsing, so install's arguments and refusals are unchanged.
async function runBackup(argumentList: readonly string[]): Promise<number> {
  const cliEntry = process.argv[1];
  if (cliEntry === undefined) throw new Error("cannot tell which cairn entry point is running");
  try {
    return await runBackupCommand(argumentList, {
      environment: process.env,
      platform: process.platform,
      wiring: { nodeProgram: process.execPath, nodeArguments: ["--disable-warning=ExperimentalWarning"], cliEntry: realpathSync(cliEntry) },
      print: (line) => process.stdout.write(`${line}\n`),
      progress: bindInstallProgress(),
    });
  } catch (error: unknown) {
    if (error instanceof BackupUsageError) {
      process.stderr.write(`cairn: ${error.message}\n${USAGE}\n`);
      return EXIT_USAGE;
    }
    throw error;
  }
}

async function reviewPanel(args: string[]): Promise<number> {
  if (args[0] === "model-settings") {
    const started = process.hrtime.bigint();
    let exitCode = EXIT_USAGE;
    try {
      if (args.length > 2 || (args[1] !== undefined && args[1] !== "--json")) {
        process.stderr.write("usage: cairn review-panel model-settings [--json]\n");
        return exitCode;
      }
      const { readReviewModelSettings } = await import("@cairn/connector");
      const answer = await installWait({ progress: bindInstallProgress(), elapsed: true, heartbeat: true },
        "reading review model settings", installProgressClock,
        endLine => readReviewModelSettings(process.env, line => { endLine(); process.stderr.write(`${line}\n`); }));
      process.stdout.write(`${JSON.stringify(answer, null, args[1] === "--json" ? 0 : 2)}\n`);
      exitCode = answer.status === "unreadable" || answer.status === "refused" ? 1 : 0;
      return exitCode;
    } finally { await emitCommandRun("review-panel-model-settings", started, exitCode, process.env); }
  }
  if (args[0] === "ship") {
    const { runShipReviewCommand } = await import("./review-panel/ship-review.ts");
    return runShipReviewCommand(args.slice(1));
  }
  if (args[0] === "calibrate") {
    const started = process.hrtime.bigint();
    let exitCode = 2;
    try {
      const { runCalibrationCommand } = await import("./review-panel/calibration.ts");
      exitCode = await runCalibrationCommand(args.slice(1), line => process.stdout.write(`${line}\n`));
      return exitCode;
    } finally { await emitCommandRun("review-panel-calibrate", started, exitCode, process.env); }
  }
  const { runReviewPanelCommand } = await import("./review-panel/command.ts");
  return runReviewPanelCommand(args);
}

/** The `cairn agent` commands that open the plane; `agent report` starts in bin.ts. */
function runAgentVerb(verb: "command" | "send", args: readonly string[], signal: AbortSignal | undefined): Promise<number> {
  const runtime = {
    progress: bindInstallProgress(), signal, environment: process.env,
    print: (line: string) => { process.stdout.write(`${line}\n`); }, warn: (line: string) => { process.stderr.write(`${line}\n`); },
  };
  if (verb === "command") return runAgentCommand(args, runtime);
  return runAgentSendCommand(args, { ...runtime, stdin: process.stdin, connect: (budget, report) => connectLanePlane(process.env, budget, report) });
}

function runRoleMoveCli(args: readonly string[]): Promise<number> {
  const runtime = { environment: process.env, platform: process.platform, repositoryRoot: fileURLToPath(new URL("../../../", import.meta.url)) };
  return runRoleMoveCommand(args, {
    ...runtime,
    restartGateways: () => restartGatewayRoleServices({
      ...runtime, runningNodeVersion: process.version, progress: bindInstallProgress(),
      docker: createConfiguredGatewayDockerAdapter(process.platform, process.env),
    }),
    nodeProgram: process.execPath,
    progress: bindInstallProgress(),
    print: line => { process.stdout.write(`${line}\n`); },
    warn: line => { process.stderr.write(`${line}\n`); },
  });
}

async function runCli(): Promise<number> {
  // Every command and every child it starts reads HOME, which a Windows desktop session leaves unset.
  await settleWindowsHome(process.env, process.platform);
  const argumentList = process.argv.slice(2);
  const commandContext = { platform: process.platform, architecture: process.arch, environment: process.env, signal: new AbortController().signal };
  switch (argumentList[0]) {
    case "ask": return runAskCommand(argumentList.slice(1), bindInstallProgress());
    case "answer": return runAskCommand(argumentList.slice(1), bindInstallProgress(), "answer");
    case "guide": return runGuideCommand(argumentList.slice(1), line => { process.stdout.write(`${line}\n`); }, line => { process.stderr.write(`${line}\n`); });
    case "usage": return runUsageCommand(argumentList.slice(1), {
      progress: bindInstallProgress(),
      environment: process.env,
      print: line => { process.stdout.write(`${line}\n`); },
      warn: line => { process.stderr.write(`${line}\n`); },
    });
    case "host-state": return runHostStateCommand(argumentList.slice(1), {
      progress: bindInstallProgress(),
      environment: process.env, platform: process.platform, repositoryRoot: fileURLToPath(new URL("../../../", import.meta.url)),
      print: line => { process.stdout.write(`${line}\n`); },
      warn: line => { process.stderr.write(`${line}\n`); },
    });
    case "paths": return runPathsCommand(argumentList.slice(1), {
      environment: process.env, platform: process.platform,
      print: line => { process.stdout.write(`${line}\n`); },
      warn: line => { process.stderr.write(`${line}\n`); },
    });
    case "role-move": return runRoleMoveCli(argumentList.slice(1));
    case "pull-request": {
      const { runPullRequestCommand } = await import("./pull-request-merge.ts");
      return runPullRequestCommand(argumentList.slice(1), {
        progress: bindInstallProgress(), environment: process.env,
        print: line => { process.stdout.write(`${line}\n`); },
        warn: line => { process.stderr.write(`${line}\n`); },
      });
    }
    case "tracked-work": return runTrackedWorkCommand(argumentList.slice(1), {
      progress: bindInstallProgress(), environment: process.env,
      print: line => { process.stdout.write(`${line}\n`); },
      warn: line => { process.stderr.write(`${line}\n`); },
    });
    case "bot-round-sweep": {
      const { runBotRoundSweepCommand } = await import("./bot-round-sweep/command.ts");
      return runBotRoundSweepCommand(argumentList.slice(1), {
        environment: process.env, progress: bindInstallProgress(),
        print: line => { process.stdout.write(`${line}\n`); },
        warn: line => { process.stderr.write(`${line}\n`); },
      });
    }
    case "workflow-change": return runWorkflowChangeCommand(argumentList.slice(1), {
      environment: process.env, directory: process.cwd(),
      print: line => { process.stdout.write(`${line}\n`); },
      warn: line => { process.stderr.write(`${line}\n`); },
    });
    case "decision": return runDecisionCommand(argumentList.slice(1), {
      environment: process.env, directory: process.cwd(),
      print: line => { process.stdout.write(`${line}\n`); },
      warn: line => { process.stderr.write(`${line}\n`); },
    });
    case "receipt": return runReceiptCommand(argumentList.slice(1), {
      environment: process.env, directory: process.cwd(),
      print: line => { process.stdout.write(`${line}\n`); },
      warn: line => { process.stderr.write(`${line}\n`); },
    });
    case "review-panel": return reviewPanel(argumentList.slice(1));
    case "review-repair": {
      const { runReviewRepairCommand } = await import("./review-panel/repair.ts");
      return runReviewRepairCommand(argumentList.slice(1));
    }
    case "model-gateway": return runModelGatewayCli(argumentList, commandContext.signal);
    case "keel": return runKeelCommand(argumentList.slice(1), {
      environment: process.env, stdin: process.stdin,
      print: line => { process.stdout.write(`${line}\n`); },
      warn: line => { process.stderr.write(`${line}\n`); },
    });
    case "architecture": return runArchitectureCommand(argumentList.slice(1), {
      environment: process.env, directory: process.cwd(),
      print: line => { process.stdout.write(`${line}\n`); },
      warn: line => { process.stderr.write(`${line}\n`); },
    });
    case "open": {
      const { runOpenCommand } = await import("./open-command.ts");
      return runOpenCommand(argumentList.slice(1), {
        environment: process.env, signal: commandContext.signal,
        browser: createDashboardBrowser({ platform: process.platform, environment: process.env, isTerminal: process.stdout.isTTY === true }),
        print: line => { process.stdout.write(`${line}\n`); }, warn: line => { process.stderr.write(`${line}\n`); },
      });
    }
    case "review-report": {
      const { runReviewReport } = await import("./review-request.ts");
      return runReviewReport(argumentList.slice(1));
    }
    case "review-request": {
      const { runInstalledReviewRequest } = await import("./review-request.ts");
      return runInstalledReviewRequest(argumentList.slice(1));
    }
  }
  if (argumentList[0] === "setup") return runSetupCommand(argumentList.slice(1), {
    environment: process.env, platform: process.platform, repositoryRoot: fileURLToPath(new URL("../../../", import.meta.url)),
    print: (line) => { process.stdout.write(`${line}\n`); },
    browser: createLoggedSetupBrowser({ platform: process.platform, environment: process.env }, process.stdout.isTTY === true),
    docker: createLoggedDockerAdapter(commandContext),
  });
  if (argumentList[0] === "mcp") return runMcpCommand(argumentList.slice(1), {
    progress: bindInstallProgress(), signal: commandContext.signal,
    environment: process.env, platform: process.platform, architecture: process.arch,
    print: line => { process.stdout.write(`${line}\n`); }, warn: line => { process.stderr.write(`${line}\n`); },
  });
  switch (argumentList.length === 1 ? argumentList[0] : undefined) {
    case "--help":
      process.stdout.write(`${USAGE}\n\nwhat each command does:\n${COMMAND_HELP}\n`);
      return 0;
    case "--version":
      process.stdout.write(`cairn ${processReleaseBuild()}\n`);
      return 0;
  }
  if (argumentList[0] === "lane") {
    const laneArgs = argumentList.slice(1);
    const options = {
      progress: bindInstallProgress(), signal: commandContext.signal, environment: process.env,
      print: (line: string) => { process.stdout.write(`${line}\n`); },
      warn: (line: string) => { process.stderr.write(`${line}\n`); },
    };
    return runLaneHelpOrStarts(laneArgs, options)
      ?? (laneArgs[0] === "direct" ? runLaneDirectCommand(laneArgs.slice(1), options) : undefined)
      ?? runLaneStartCommand(laneArgs, { ...options, heartbeat: true });
  }
  if (argumentList[0] === "agent" && (argumentList[1] === "command" || argumentList[1] === "send")) {
    return runAgentVerb(argumentList[1], argumentList.slice(2), commandContext.signal);
  }
  if (argumentList[0] === "profile") return runProfileCommand(argumentList.slice(1), {
    progress: bindInstallProgress(), heartbeat: true, signal: commandContext.signal,
    environment: process.env, print: line => { process.stdout.write(`${line}\n`); },
    warn: line => { process.stderr.write(`${line}\n`); },
  });
  if (argumentList[0] === "machine") return runMachineRenameCommand(argumentList.slice(1), {
    progress: bindInstallProgress(), heartbeat: true, signal: commandContext.signal,
    environment: process.env, print: line => { process.stdout.write(`${line}\n`); }, warn: line => { process.stderr.write(`${line}\n`); },
  });
  if (argumentList[0] === "settings") return runSettingsCommand(argumentList.slice(1), {
    progress: bindInstallProgress(), signal: commandContext.signal,
    environment: process.env, print: (line) => { process.stdout.write(`${line}\n`); },
    warn: (line) => { process.stderr.write(`${line}\n`); },
  });
  if (argumentList[0] === "uninstall") return runUninstallCommand(argumentList.slice(1), {
    environment: process.env, platform: process.platform, git: gitGlobalConfig(process.env), userPath: windowsUserPath, userEnvironment: windowsUserEnvironment, docker: createLoggedDockerAdapter(commandContext),
    gatewayDocker: (endpoint) => createLoggedDockerAdapter(commandContext, undefined, () => endpoint),
    discoverLaunchdLabels: (prefix) => discoverLaunchdLabels(prefix, runLaunchdListing), print: (line) => { process.stdout.write(`${line}\n`); },
    sourceCheckout: fileURLToPath(new URL("../../../", import.meta.url)).replace(/[\\/]$/u, ""),
    github: signedInGithub(process.env), agentMcp: runAgentMcp, removeAfterExit: startAfterExit(process.env), signingTools: createLoggedMacToolRunner(commandContext), eraseVaultEntries: eraseUninstallVaults,
    progress: bindInstallProgress(), signal: commandContext.signal, ...terminalAsk(),
  });
  if (argumentList[0] === "corpus") return runCorpus(argumentList.slice(1), commandContext.signal);
  if (argumentList[0] === "backup") return runBackup(argumentList.slice(1));
  if (argumentList[0] === "knowledge" || argumentList[0] === "repository") {
    return runRecordCommand(argumentList[0], argumentList.slice(1), commandContext.signal);
  }
  if (argumentList[0] === "sign-herdr") return runSignHerdrCommand(argumentList.slice(1), (line) => { process.stdout.write(`${line}\n`); }, undefined,
    { progress: bindInstallProgress(), signal: commandContext.signal });
  if (argumentList[0] === "admit") return runAdmitCli(argumentList.slice(1));
  if (argumentList[0] === "revoke") return runRevokeCommand(argumentList.slice(1), {
    progress: bindInstallProgress(), signal: commandContext.signal,
    environment: process.env, platform: process.platform, repositoryRoot: fileURLToPath(new URL("../../../", import.meta.url)), runningNodeVersion: process.version,
    warn: (line) => { process.stderr.write(`${line}\n`); },
  });
  return runInstallCli(argumentList);
}

function runRecordCommand(command: "knowledge" | "repository", args: string[], signal: AbortSignal | undefined) {
  const io = {
    environment: process.env, print: (line: string) => { process.stdout.write(`${line}\n`); },
    warn: (line: string) => { process.stderr.write(`${line}\n`); },
  };
  return command === "knowledge" ? runKnowledgeCommand(args, io)
    : runRepositoryCommand(args, { ...io, signal, progress: bindInstallProgress() });
}

function runLaneHelpOrStarts(args: readonly string[], options: Parameters<typeof runLaneStartsCommand>[1]): number | Promise<number> | undefined {
  if (args[0] === "starts") return runLaneStartsCommand(args.slice(1), options);
  if (args[0] === "copies") return runLaneCopiesCommand(args.slice(1), { ...options,
    connect: (signal, report) => connectLanePlane(options.environment, signal, report) });
  if (!isLaneHelp(args)) return undefined;
  options.print(args.length === 1 ? `${LANE_START_USAGE}\n${LANE_STARTS_USAGE}\n${LANE_CANARY_USAGE}\n${LANE_COPIES_USAGE}` : LANE_START_USAGE);
  return 0;
}

function isLaneHelp(args: readonly string[]): boolean {
  if (args[0] === "direct") return args.length === 1 || args.at(-1) === "--help";
  return args.length === 1 && args[0] === "--help" || args.length === 2 && (args[0] === "start" || args[0] === "resume" || args[0] === "recent" || args[0] === "reopen" || args[0] === "templates" || args[0] === "set-parent" || args[0] === "parent" || args[0] === "stop" || args[0] === "not-back" || args[0] === "pull-request") && args[1] === "--help";
}

async function runInstallCli(argumentList: readonly string[]): Promise<number> {
  const started = process.hrtime.bigint();
  let phases: InstallPhases | undefined;
  let exitCode = EXIT_REFUSED;
  try {
    if (argumentList[0] === "install" && argumentList.at(-1) === "--help") {
      process.stdout.write(`${USAGE}\n`);
      exitCode = 0;
      return exitCode;
    }
    let request: ParsedInstallRequest;
    try {
      request = parseInstallArguments(argumentList, defaultNodeId());
    } catch (error: unknown) {
      if (error instanceof UsageError) {
        process.stderr.write(`cairn: ${error.message}\n${USAGE}\n`);
        exitCode = EXIT_USAGE;
        return exitCode;
      }
      throw error;
    }
    const timing = request.role === "host" ? installTiming() : undefined;
    if (timing !== undefined) phases = installPhases("install", timing);
    const outcome = await runInstallCommand(request, {
      environment: process.env,
      platform: process.platform,
      repositoryRoot: fileURLToPath(new URL("../../../", import.meta.url)),
      runningNodeVersion: process.version,
      print: (line) => process.stdout.write(`${line}\n`),
      warn: (line) => process.stderr.write(`${line}\n`),
      stdoutIsTerminal: process.stdout.isTTY === true,
      progress: bindInstallProgress(),
      ...(phases === undefined ? {} : { phases }),
      docker: createConfiguredGatewayDockerAdapter(process.platform, process.env),
      userEnvironment: windowsUserEnvironment,
      modelGatewayRuntime: { dashboardBrowser: createDashboardBrowser({ platform: process.platform, environment: process.env, isTerminal: process.stdout.isTTY === true }) },
      repointAgentCorpus: (nodeId) => repointStaleMcpRegistrations({ answers: { nodeId }, platform: process.platform, environment: process.env,
        repositoryRoot: fileURLToPath(new URL("../../../", import.meta.url)) }, new AbortController().signal),
    });
    const result = installCommandResult(outcome, { stdoutIsTerminal: process.stdout.isTTY === true });
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    exitCode = result.exitCode;
    return exitCode;
  } catch (error: unknown) {
    if (error instanceof InstallInputError) {
      process.stderr.write(`cairn: ${error.message}. Nothing was written.\n`);
      exitCode = EXIT_USAGE;
      return exitCode;
    }
    throw error;
  } finally {
    phases?.end(String(exitCode));
    await emitCommandRun("install.ts", started, exitCode, process.env);
  }
}

async function runAdmitCli(args: readonly string[]): Promise<number> {
  const stdin = args.length === 1 && args[0] === "--stdin";
  try {
    const request = stdin ? await readAdmitInput(process.stdin) : parseAdmitArguments(args);
    const outcome = await runAdmit(request, {
      environment: process.env, platform: process.platform,
      repositoryRoot: fileURLToPath(new URL("../../../", import.meta.url)), runningNodeVersion: process.version,
      progress: bindInstallProgress(),
      print: (line) => { (stdin ? process.stderr : process.stdout).write(`${line}\n`); },
    }, { includeRefusal: stdin });
    if (stdin) {
      const report = stdinAdmitReport(outcome);
      process.stderr.write(report.stderr);
      process.stdout.write(report.stdout);
      return outcome.status === "admitted" ? 0 : EXIT_REFUSED;
    }
    if (outcome.status === "refused") { process.stderr.write(`cairn: ${outcome.reason}\n`); return EXIT_REFUSED; }
    return 0;
  } catch (error) {
    if (stdin) { process.stdout.write('{"status":"failed","reason":"Invalid admission request"}\n'); return EXIT_REFUSED; }
    if (error instanceof AdmitUsageError) { process.stderr.write(`cairn: ${error.message}\n${USAGE}\n`); return EXIT_USAGE; }
    process.stderr.write("cairn: admission-unconfirmed; details redacted\n");
    return EXIT_REFUSED;
  }
}

export function stdinAdmitReport(outcome: AdmitOutcome): { stdout: string; stderr: string } {
  const response = outcome.status === "admitted" ? { status: "admitted" } : {
    status: "failed", reason: "Admission failed",
    ...(outcome.status === "refused" ? { refusal: outcome.refusal, completionRecorded: outcome.completionRecorded } : {}),
  };
  return {
    stdout: `${JSON.stringify(response)}\n`,
    stderr: outcome.status === "refused" ? `cairn: ${outcome.reason}\n` : "",
  };
}

export async function finishCli(exitCode: number): Promise<void> {
  process.exitCode = exitCode;
  // runCli returns only a status, so use the same first argument as its command dispatcher.
  if (process.platform !== "win32" || process.argv[2] !== "setup") return;
  // Deliberate workaround: bypass the Windows setup shutdown wait after its output drains (CAI-3472).
  await Promise.all([process.stdout, process.stderr].map(output => new Promise<void>(resolve => {
    output.once("error", () => resolve());
    output.write("", () => { resolve(); });
  })));
  process.exit(exitCode);
}

function reportSharedPowerShell(report: SharedPowerShellReport): void {
  const file = process.env.CAIRN_SCRIPT_HOST_REPORT_FILE;
  if (file === undefined || file === "") return;
  try { appendFileSync(file, `${JSON.stringify({ command: process.argv[2] ?? "", ...report })}\n`); }
  catch { process.emitWarning("Could not write the script host report", { code: "CAIRN_SCRIPT_HOST_REPORT" }); }
}

const USER_OWNER_COMMANDS = new Set(["setup", "install", "admit", "corpus", "model-gateway", "role-move"]);

function shouldEnsureWindowsUserOwner(args: readonly string[]): boolean {
  const command = args[0];
  return command !== undefined && USER_OWNER_COMMANDS.has(command) && !args.includes("--help") && !args.includes("-h");
}

export async function runCliEntry(): Promise<void> {
  let exitCode: number;
  try {
    // One PowerShell process serves the whole command on Windows instead of one powershell.exe per script.
    const run = () => withSharedPowerShell(runCli, { report: reportSharedPowerShell, ensureUserOwner: shouldEnsureWindowsUserOwner(process.argv.slice(2)) });
    exitCode = process.argv[2] === "setup" || process.argv[2] === "uninstall"
      ? await withLoggedServiceCommands({ platform: process.platform, architecture: process.arch, environment: process.env, signal: new AbortController().signal }, run)
      : await run();
  } catch (error: unknown) {
    process.stderr.write(`cairn: ${error instanceof Error ? error.message : String(error)}\n`);
    exitCode = EXIT_REFUSED;
  }
  if (["setup", "install", "model-gateway", "role-move"].includes(process.argv[2] ?? "")) {
    const { finishMuseImageStages } = await import("./cliproxy-install.ts");
    await finishMuseImageStages();
  }
  await finishCli(exitCode);
}
