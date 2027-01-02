import { herdrManualResume } from "./install-herdr-lanes.ts";
import type { HerdrResumeIssue } from "./install-shared-types.ts";
import { preflightCorpusHome } from "@cairn/contract/corpus-home-policy";
import { requireNoMemberHandoff, setupAdmissionWaiting } from "./member-handoff-guard.ts";
import { checkSetupPrerequisites } from "./setup-prerequisite-runtime.ts";
import { checkOlderCorpusInstall, LEGACY_CORPUS_CHANGED, requireLegacySelection, type LegacySetup } from "./corpus-older-install.ts";
import { type AbsentAgentsReader, askAddedGateway, askSetupSelection, hasUnfinishedSelection, keepInstalledGateways, NEWER_SELECTION, readInstalledGateways, readInstalledValues, readSavedSetupSelection, readSetupSelection, removeSavedSetupSelection, resolveSetupJoin, type InstalledGateways, type JoinDetailsReader } from "./setup-selection.ts";
import { machineNameSchema, readJoinDestination } from "@cairn/contract/fleet";
import { readGatewayMoveRefusal, readHostStanding } from "@cairn/contract/host-record";
import { missingMcpRegistrationWarnings, setupMcpSteps } from "./setup-mcp.ts";
import { setupAgents } from "./setup-agent-types.ts";
import { cloudflareSetup } from "./setup/cloudflare-steps.ts";
import { setupMemberSteps } from "./setup-member.ts";
import { canonicalAgentKinds } from "./installed-agent-commands.ts";
import { adoptExistingConnector, adoptJobs, type AdoptJobs } from "./setup-adopt.ts";
import { setupHostCorpusSteps, verifySetupLegacyCorpus } from "./setup-host-corpus.ts";
import { preflightLegacyCorpus } from "./corpus-preflight.ts";
import { cloudflareSetupFlow, recoverConnectAnswers } from "./setup/cloudflare-flow.ts";
import { hostname, tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface, type Interface } from "node:readline/promises";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { ConfigResolutionError, configuredPageOrigin, loadConfig, readMachineName, readReleaseBuild, resolveFleetStatePath, type ConfigEnvironment, type ModelBalancerId } from "@cairn/contract/config";
import { BOOTSTRAP_DEFER_LAUNCHER, BOOTSTRAP_LAUNCHER_CAPABILITY, CONFIRM_SAVED_ANSWERS_FLAG, CONFIRM_SAVED_ANSWERS_OPTION, HERDR_MANUAL_RESUME_EXIT_CODE } from "@cairn/contract/config-values";
import { ConfigFileExistsError, writeConfigFileAtomically } from "@cairn/contract/config-writer";
import { missingPrerequisite, readSetupParts, setupInvocationSteps, SETUP_PARTS, type PartStamp, type PartStep, type RunnablePart, type SetupPart } from "./setup-parts.ts";
import { readVerifiedKeptGateways } from "./kept-gateways.ts";
import { keptGatewayChoice, RESUME_KEPT_GATEWAYS } from "./kept-gateway-restore.ts";
import { hostInstallMode, resolveHostInstallPaths, resolveMemberInstallPaths, resolveSetupAnswersPath, resolveSetupLockPath } from "@cairn/contract/install-config";
import { inspectMemberMaterials } from "./member-install-materials.ts";
import { takePrivateRunLock, protectInstallLock, describeLockRefusal, withWindowsScriptSignal } from "@cairn/host-service";
import { memberAdmitLine } from "./install-member.ts";
import type { SetUpRecord } from "./review-request.ts";
import { oneCompanyAtSetupEnd, reviewsNotActiveLine, setupReviewHistoryStep, setupReviewStep } from "./setup-reviews.ts";
import { runSetupSteps, pinnedNodeStep, type SetupOptions, type SetupStep } from "./setup-runner.ts";
import { installHome, markInstallReceipt, receiptSite, newFolderRecords, recordInstallWrite, type ReceiptSite } from "./install-receipt-writes.ts";
import { parseSetupAnswers, requireSetup, retainGatewayClientPorts, setupObject, type SetupAnswers, type SetupDestination } from "./setup-answer-schema.ts";
import { SetupInputError } from "./setup-input-error.ts";
import { createSetupHandoffs, desktopPasteFiles, HumanStepRequired } from "./setup-handoffs.ts";
import { SetupCancelled, SetupStepFailed, setupCommandName } from "./setup-types.ts";
import { cannotReplaceAnswers, replaceableAnswersFile, followInstalledGateways, installedAnswers, readSavedSetupAnswers, readSetupDocument, requireInstalledHostMode, setupAnswersStep } from "./setup-answers.ts";
import { decodeSetupJoin, hostSetupDestination, printedHostDestination, retainMemberRepository, setupJoinCommand, setupJoinPrinter } from "./setup-join.ts";
import { askAddedGatewayAnswers, askConnectWebAddressAnswers, askMachineName, askSetupQuestions, askYesNo, setupSummary, type SetupPrompt, type SetupCloudflareQuestions } from "./setup-questions.ts";
import type { ToolClock } from "./herdr-signing/mac-tools.ts";
import { SYSTEM_TOOL_CLOCK } from "./herdr-signing/mac-tools.ts";
import { discardTypedAhead } from "./terminal-typed-ahead.ts";
import { saveSetupMachineName } from "./machine-rename.ts";
import { emitCommandRun } from "./command-telemetry.ts";
import { setupGatewayReadinessSteps, setupHostConfigStep, setupHostSteps, setupWebhookRouteRequest, type HostCloudflareArguments } from "./setup-host.ts";
import { planSetupWebhookRoute } from "./setup-host-runtime.ts";
import type { PlannedWebhookRoute } from "./setup/webhook-route.ts";
import { createSetupToolSteps } from "./setup-tools.ts";
import { checkWindowsInstallerToken, WINDOWS_TOKEN_UNVERIFIED } from "./windows-host-principal.ts";

import { setupProbeDirectoryStep, type SetupFinalOptions } from "./setup-final-check.ts";
import { runSetupCheck } from "./setup-check.ts";
import { readExpectation } from "./setup-final-types.ts";
import { createDashboardBrowser, printBrowserAddress, type BrowserStart, type DashboardBrowser } from "./dashboard-browser.ts";
import { runOpenCommand } from "./open-command.ts";
import { createWindowsConfigWriteOperations } from "./windows-private-publication.ts";
import type { ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";
import { GATEWAY_LOGIN_COMMAND } from "./model-gateway-record.ts";
import { selectedGatewayKinds } from "./setup-gateway-runtime.ts";
import { withOutsideCommands, withOutsideCommandStepFallback } from "./outside-command.ts";
import { SAVED_KEY_READ_MILLISECONDS } from "./outside-command-limits.ts";
import { createSetupCliResolver, withLoggedServiceCommands } from "./setup-command-runner.ts";
import { readAbsentAgents } from "./setup-prerequisites.ts";
import { readSettingsKeyPresence } from "@cairn/sidecar/registry-install";
import { GITHUB_ACCESS_SECTION_ID, LINEAR_ACCESS_SECTION_ID, PERSON_CHECK_FILE_NAME, PERSON_CHECK_LATCH_FILE_NAME, PERSON_CHECK_SETUP_MS } from "@cairn/contract";
import { hostRecordRefusal, runHostInstall } from "./install-host.ts";
import { hostCutoverPending } from "./host-install-cutover.ts";
import { installMoveRefusal } from "./install-move-refusal.ts";
import { bindInstallProgress, installTiming, installWait } from "./install-progress.ts";
import { admissionClock } from "./admission-probe.ts";

export const SETUP_USAGE = `  cairn setup [install|connect|agents|check] [--join <host address|join line>] [--answers <file>] [${CONFIRM_SAVED_ANSWERS_FLAG}] [--machine-name <name>] [--claude-gateway-port <port>] [--codex-gateway-port <port>] [--gemini-gateway-port <port>] [--print-join] [--print-admit-line [--save-admit-line]] [--cloudflare-token-file <file>] [--machine <node ID> [--expect-kinds <claude,codex,gemini>] [--build <commit>]] [--machine-only] [--add-gateway] [--adopt-connector <label> --adopt-herdr <label>] [--restart-herdr] [--take-over-herdr]`;
const CONNECT_ON_MEMBER = "connect: Run this on the host.";
interface SetupCommandOptions {
  kept?: Exclude<Awaited<ReturnType<typeof readVerifiedKeptGateways>>, string | undefined>;
  retiring?: true;
  bootstrap?: boolean;
  printAdmitLine?: boolean;
  /** Consent to restart Herdr, which ends its panes; setup sets the install request's field from it. */
  restartHerdr?: boolean;
  takeOverHerdr?: boolean;
  hostOnly?: boolean;
  addGateway?: boolean;
  environment: ConfigEnvironment & NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  repositoryRoot: string;
  /** Only the CLI entry and the smokes pass the real Docker adapter; tests pass a fake (CAI-3172). */
  docker: ModelGatewayDockerAdapter;
  print: (line: string) => void;
  prompt?: SetupPrompt;
  readSecret?: (instruction: string, signal: AbortSignal) => Promise<Buffer>;
  isTTY?: boolean;
  nodeId?: string;
  signal?: AbortSignal;
  clock?: ToolClock;
  steps?: readonly SetupStep<SetupAnswers>[];
  /** Replaces the default tagged step list; tests pass harmless steps here. */
  partSteps?: readonly PartStep<SetupAnswers>[];
  /** Clock for part completion and the first-setup permit. */
  now?: () => number;
  hostInstallArguments?: HostCloudflareArguments;
  finalCheck?: Omit<SetupFinalOptions, "print">;
  browser?: DashboardBrowser;
  startSetupBrowser?: BrowserStart;
  /** Reads a host's join details for `--join <address>`; tests pass a fake. */
  readJoin?: JoinDetailsReader;
  /** Tells the host what is set up on this computer; tests pass a fake. */
  recordSetUp?: SetUpRecord;
  /** Looks up an agent before its question; tests pass a fake. */
  resolveAgentCli?: Parameters<typeof readAbsentAgents>[0];
  /** Says which keys the host has saved; tests pass a fake. */
  readSavedKeys?: () => Promise<SavedKeys>;
  /** Answers the Windows administrator question; tests pass a fake, as their runners may be elevated. */
  windowsTokenRunner?: Parameters<typeof checkWindowsInstallerToken>[0];
  /** Runs the connector handoff for --adopt-connector; tests pass a fake. */
  adopt?: typeof adoptExistingConnector;
  /** Answers the handoff saved; the run after it asks nothing and installs nothing. */
  adopted?: SetupAnswers;
  /** Set for the adopt run: the adopted connector keeps its own config, so a later plain setup sets the scheduled review repository. */
  skipScheduledReviews?: boolean;
}
const setupTiming = installTiming();
function setupTTY(options: SetupCommandOptions): boolean { return options.isTTY ?? (process.stdin.isTTY === true && process.stdout.isTTY === true); }
function printSetupCleanup(cleanup: Readonly<{ instruction: string; page: string }> | undefined, options: SetupCommandOptions, retryGateway: boolean): void {
  if (cleanup !== undefined) {
    options.print(cleanup.instruction);
    printBrowserAddress({ address: cleanup.page }, options.browser, options.print);
  }
  if (retryGateway) options.print(`${options.bootstrap ? "Rerun" : "Run"} ${setupCommandName(options.platform, options.bootstrap)} to continue.`);
}
/** Setup's last lines about the gateway. Settings is named only once the web address works. */
function gatewayClosingLines(part: RunnablePart | undefined, answers: SetupAnswers, previous: SetupAnswers | undefined, environment: NodeJS.ProcessEnv): string[] {
  const machine = answers.destination.modelGatewayMachine;
  const onHost = answers.role === "host";
  if (answers.hostMode === "local" || part === "agents" || !onHost && machine !== answers.nodeId) return [];
  if (machine === null) return part === undefined && previous?.role === "host" ? ["No model gateway. To add one: cairn setup --add-gateway"] : [];
  if (onHost && part === "install") return machine === answers.nodeId ? ["Gateways installed. Next: cairn setup connect"] : [];
  const kinds = selectedGatewayKinds({ answers, environment });
  const origin = answers.cloudflare === undefined ? answers.destination.browserOrigin : `https://${answers.cloudflare.browserHostname}`;
  const accounts = kinds.join() === "gemini" ? "" : ` Add accounts in Settings${origin === undefined ? " on the host." : `: ${origin}/settings`}`;
  return [`Gateways ready.${accounts}`, ...(kinds.includes("gemini") ? [`Add a Gemini key on ${machine}: ${GATEWAY_LOGIN_COMMAND} gemini`] : [])];
}
type SavedKeys = Awaited<ReturnType<typeof readSettingsKeyPresence>>;
/** A Linear connection in the host's config works without one in Settings. */
async function readSavedKeys(environment: SetupCommandOptions["environment"]): Promise<SavedKeys> {
  const keys = await readSettingsKeyPresence(dirname(resolveFleetStatePath(undefined, environment)));
  if (keys.linear === "saved") return keys;
  const config = await loadConfig({ environment }).catch((error: unknown) => ({ unreadable: error }));
  if ("unreadable" in config) return config.unreadable instanceof ConfigResolutionError && config.unreadable.failure === "missing" ? keys : { ...keys, linear: "unreadable" };
  return Object.keys(config.sidecar.linear?.connections ?? {}).length > 0 ? { ...keys, linear: "saved" } : keys;
}
/** What a host still lacks. Settings is named only once the web address works. Only a cancelled setup makes it throw. */
async function missingKeyLines(part: RunnablePart | undefined, answers: SetupAnswers, options: SetupCommandOptions, signal: AbortSignal): Promise<string[]> {
  if (answers.role !== "host" || (part !== undefined && part !== (answers.hostMode === "local" ? "install" : "connect"))) return [];
  const environment = options.environment;
  const read = await installWait({ progress: bindInstallProgress(), signal, heartbeat: true }, "looking for saved keys", admissionClock,
    () => withOutsideCommandStepFallback(SAVED_KEY_READ_MILLISECONDS, limit => {
      const ended = AbortSignal.any([signal, limit]);
      const stopped = new Promise<never>((_resolve, reject) => {
        const stop = () => { reject(ended.reason as Error); };
        ended.addEventListener("abort", stop, { once: true });
        if (ended.aborted) stop();
      });
      return Promise.race([stopped, withWindowsScriptSignal(ended, options.readSavedKeys ?? (() => readSavedKeys(options.environment)))]);
    }, options.clock)).catch((error: unknown) => ({ failure: error }));
  signal.throwIfAborted();
  const keys: SavedKeys = "failure" in read ? { github: "unreadable", linear: "unreadable" } : read;
  const config = answers.hostMode !== "local" ? undefined
    : await loadConfig({ environment }).catch((error: unknown) => ({ unreadable: error }));
  const origin = answers.cloudflare !== undefined ? `https://${answers.cloudflare.browserHostname}`
    : config === undefined || "unreadable" in config ? undefined : configuredPageOrigin(config.sidecar);
  signal.throwIfAborted();
  return ([["GitHub token", keys.github, GITHUB_ACCESS_SECTION_ID], ["Linear key", keys.linear, LINEAR_ACCESS_SECTION_ID]] as const).filter(([, presence]) => presence !== "saved")
    .map(([name, presence, section]) => presence === "missing" ? `No ${name}. Add one in Settings${origin === undefined ? "." : `: ${origin}/settings#${section}`}`
      : `Could not check for a ${name}.`);
}
function printSetupResult(exitCode: number, answers: SetupAnswers, print: (line: string) => void, part: RunnablePart | undefined, printJoin: (answers: SetupAnswers) => void, opened: boolean, agentsFinished: boolean): void {
  if (exitCode !== 0) return;
  if (part === "connect") {
    if (answers.cloudflare !== undefined) {
      print(`https://${answers.cloudflare.browserHostname}`);
      print(agentsFinished ? "next: cairn setup check" : "next: cairn setup agents");
      printJoin(answers);
    }
    return;
  }
  if (answers.role === "member") { if (part !== "agents") { print("To finish, run this on the host:"); print(`cairn setup check --machine ${answers.nodeId}`); } return; }
  // Every setup run clears the check entry, so a completed setup still needs confirmation.
  if (part !== "install") { print("check: not run"); print("next: cairn setup check"); }
  if (part !== "agents") {
    print("Setup answers checked.");
    if (answers.hostMode === "local") {
      if (!opened) print("Run cairn open.");
      print("Add a web address with cairn setup connect.");
    } else printJoin(answers);
  }
}
async function readAnswersFile<Value>(path: string, options: SetupCommandOptions, read: () => Promise<Value>): Promise<Value> {
  try { return await read(); }
  catch (error) {
    if (error instanceof Error && error.message.startsWith("CORPUS_CONFIG_UNSAFE:")) throw new SetupInputError(`Use a private, nonempty regular file at ${path}.`);
    const code = (error as NodeJS.ErrnoException).code;
    const command = setupCommandName(options.platform, options.bootstrap, "setup");
    if (code === "ENOENT") throw new SetupInputError(`Create ${path} before rerunning ${command}.`);
    if (code === "EACCES" || code === "EPERM") throw new SetupInputError(`Allow read access to ${path} before rerunning ${command}.`);
    if (typeof code === "string") throw new SetupInputError(`Check ${path} before rerunning ${command}.`);
    if (error instanceof SetupInputError) throw new SetupInputError(`${error.message} Answers: ${path}`);
    throw error;
  }
}
async function selectAnswers(values: SetupValues, previous: SetupAnswers | undefined, joined: SetupDestination | undefined, options: SetupCommandOptions, prompt: SetupPrompt, signal: AbortSignal, cloudflare: SetupCloudflareQuestions | undefined, installed: InstalledGateways | undefined): Promise<{ answers: SetupAnswers; confirmed: boolean } | undefined> {
  const file = values.answers;
  if (file !== undefined) {
    const document = setupObject(await readAnswersFile(file, options, () => readSetupDocument(file, options.platform)), ["answers", "confirmed"]);
    requireSetup(document.confirmed === undefined || typeof document.confirmed === "boolean", "Invalid answers confirmation.");
    const answers = parseSetupAnswers(document.answers, options.print);
    requireSetup(options.printAdmitLine !== true || answers.role === "member", "--print-admit-line requires a member.");
    requireSetup(options.hostOnly !== true || answers.role === "host", CONNECT_ON_MEMBER);
    return { answers: followInstalledGateways(retainGatewayClientPorts(answers, previous), installed, true, options.print), confirmed: document.confirmed === true };
  }
  requireSetup(options.printAdmitLine !== true || joined !== undefined || previous?.role !== "host", "--print-admit-line requires a member.");
  requireSetup(options.hostOnly !== true || (joined === undefined && previous?.role !== "member"), CONNECT_ON_MEMBER);
  if (!setupTTY(options)) throw new HumanStepRequired("setup-questions: Answer the setup questions in a terminal.");
  if (connectLocalHost(options, previous)) {
    return { answers: await askConnectWebAddressAnswers(prompt, options.print, signal, previous, cloudflare), confirmed: false };
  }
  const confirmSaved = values[CONFIRM_SAVED_ANSWERS_OPTION] === true;
  let initial = bootstrapChoice(options);
  // A choice the bootstrap asked for in this run, or one left unfinished, is newer than the saved answers.
  const unfinished = confirmSaved && initial === undefined && await hasUnfinishedSelection(options.environment);
  if (confirmSaved && initial === undefined && !unfinished && previous !== undefined) {
    const answers = followInstalledGateways(previous, installed, false, options.print);
    return { answers, confirmed: isDeepStrictEqual(answers, previous) };
  }
  if (addingGateway(options, previous)) {
    const answers = await askGatewayOnly(previous, options, prompt, signal, cloudflare, installed);
    return answers === undefined ? undefined : { answers, confirmed: false };
  }
  const { nodeId: defaultNodeId, gateways } = keptSetupDefaults(options, installed);
  installed = gateways;
  const readAbsent = absentAgentsReader(options, signal);
  const kept = { ...(options.kept && { hostMode: "web-address" as const }), ...await readInstalledValues(options.environment) };
  if (unfinished) {
    if (previous !== undefined) options.print(NEWER_SELECTION);
    const pending = await readSavedSetupSelection(options.environment, options.print, "pending");
    if (pending !== undefined) initial = await askSetupSelection(prompt, defaultNodeId, signal, undefined, keepInstalledGateways(pending, installed),
      undefined, options.print, options.readJoin ?? readJoinDestination, installed, readAbsent, kept.hostMode);
  }
  return { answers: initial === undefined && previous !== undefined && !unfinished ? followInstalledGateways(previous, installed, false, options.print)
    : await askSetupQuestions(prompt, options.print, defaultNodeId, signal, joined, previous, initial, cloudflare, options.skipScheduledReviews === true, installed, previous === undefined ? kept : { hostMode: kept.hostMode }, readAbsent), confirmed: false };
}
const connectLocalHost = (options: SetupCommandOptions, previous: SetupAnswers | undefined): previous is Extract<SetupAnswers, { hostMode: "local" }> =>
  options.hostOnly === true && previous?.hostMode === "local";
function keptSetupDefaults({ kept, nodeId: supplied }: SetupCommandOptions, installed: InstalledGateways | undefined) {
  const nodeId = supplied ?? kept?.manifest.nodeId ?? hostname().split(".")[0]!;
  return { nodeId, gateways: installed ?? (kept && { machine: nodeId, kinds: [...kept.manifest.kinds], relayHostname: undefined, kept: true as const }) };
}
function absentAgentsReader(options: SetupCommandOptions, signal: AbortSignal): AbsentAgentsReader {
  const { environment, platform } = options;
  return () => readAbsentAgents(options.resolveAgentCli ?? createSetupCliResolver({ platform, environment, signal, architecture: process.arch }),
    { progress: bindInstallProgress(), signal, heartbeat: true });
}
function bootstrapChoice(options: SetupCommandOptions) {
  const chosen = options.environment.CAIRN_SETUP_SELECTION;
  return chosen === undefined ? undefined : readSetupSelection(JSON.parse(chosen));
}
/** What a fleet's gateways leave out: no agent falls back to its own login, and an installed gateway keeps its data. */
function gatewayLossLines(kinds: readonly ModelBalancerId[], installed: readonly ModelBalancerId[]): string[] {
  if (kinds.length === 0) return [];
  const agents = ([["claude", "Claude Code", "Claude"], ["codex", "Codex", "Codex"]] as const).filter(([kind]) => !kinds.includes(kind))
    .map(([kind, agent, account]) => `${agent} agents will not start on any machine.${installed.includes(kind) ? ` ${account} accounts stay.` : ""}`);
  return installed.includes("gemini") && !kinds.includes("gemini") ? [...agents, "New Gemini agents use each machine's own sign-in; small apps lose Gemini. Its keys stay."] : agents;
}
function printSetupConfirmationSummary(answers: SetupAnswers, previous: SetupAnswers | undefined, machineName: string | undefined, options: SetupCommandOptions, installed: InstalledGateways | undefined): void {
  for (const line of setupSummary(answers, machineName, options.skipScheduledReviews !== true)) options.print(line);
  for (const line of gatewayLossLines(answers.gatewayKinds, installed?.kinds ?? [])) options.print(line);
  const local = takesKeptGateways(answers);
  requireSetup(!options.kept?.resuming || local, RESUME_KEPT_GATEWAYS);
  const problem = options.kept && keptGatewayChoice(options.kept, local, answers.gatewayKinds, options.print);
  requireSetup(problem === undefined, problem ?? "");
  if (installed === undefined && previous?.role === "host" && answers.role === "host" && previous.destination.modelGatewayMachine === null && answers.destination.modelGatewayMachine !== null) options.print("Adding a gateway can't be undone.");
}
async function confirmSetupAnswers(values: SetupValues, previous: SetupAnswers | undefined, joined: SetupDestination | undefined, options: SetupCommandOptions, prompt: SetupPrompt, signal: AbortSignal, cloudflare: SetupCloudflareQuestions | undefined, upgrade?: ConnectUpgrade): Promise<{ answers: SetupAnswers; confirmed: boolean; machineName: string | undefined } | undefined> {
  previous = upgrade?.recovered ?? previous;
  const installed = await readInstalledGateways(options.environment);
  const selected = await selectAnswers(values, previous, joined, options, prompt, signal, cloudflare, installed);
  if (selected === undefined) { options.print("No changes made."); return undefined; }
  const { machineName: suppliedName, ...selectedAnswers } = selected.answers;
  let { confirmed } = selected;
  let answers: SetupAnswers = options.skipScheduledReviews === true ? withoutScheduledReviews(selectedAnswers, options.print) : selectedAnswers;
  const defaultNodeId = options.nodeId ?? hostname().split(".")[0]!;
  const readAbsent = absentAgentsReader(options, signal);
  const askGeneral = (current: SetupAnswers) => askSetupQuestions(prompt, options.print, defaultNodeId, signal, joined, current,
    undefined, cloudflare, options.skipScheduledReviews === true, installed, undefined, readAbsent);
  const askChanged = (current: SetupAnswers) => {
    if (upgrade !== undefined && current.role === "host") return askConnectWebAddressAnswers(prompt, options.print, signal, current, cloudflare);
    if (addingGateway(options, previous)) return askGatewayOnly(previous, options, prompt, signal, cloudflare, installed, current);
    return askGeneral(current);
  };
  if (joined !== undefined && (answers.role !== "member" || !isDeepStrictEqual(answers.destination, joined))) {
    requireSetup(values.answers === undefined, `Answers do not match the join destination. Answers: ${values.answers ?? resolveSetupAnswersPath(options.environment)}`);
    answers = await askGeneral(answers);
  }
  const askName = values["machine-name"] === undefined && values.answers === undefined && previous === undefined;
  let machineName = values["machine-name"] ?? suppliedName;
  let savedName: string | undefined;
  try { savedName = readMachineName(options.environment); }
  catch { options.print("Cannot read machine name."); }
  for (;;) {
    if (askName) machineName = await askMachineName(prompt, options.print, signal, answers.nodeId, machineName);
    answers = applyGatewayPortFlags(answers, values);
    printSetupConfirmationSummary(answers, previous, savedName ?? machineName, options, installed);
    if (values.answers !== undefined || confirmed) break;
    confirmed = await askYesNo(prompt, `Continue with host ${answers.destination.hostNodeId}?`, false, signal);
    if (confirmed) break;
    const changed = upgrade?.recovered === undefined && await askYesNo(prompt, "Change the answers?", true, signal) ? await askChanged(answers) : undefined;
    if (changed === undefined) { options.print("No changes made."); return undefined; }
    answers = changed;
  }
  return { answers, confirmed, machineName };
}
/** An answers file's repository would be saved but never applied to an adopted connector, so the adopt run drops it. */
function withoutScheduledReviews(answers: SetupAnswers, print: (line: string) => void): SetupAnswers {
  if (answers.scheduledReviewRepository === undefined) return answers;
  const kept = { ...answers };
  delete kept.scheduledReviewRepository;
  print("Ignored scheduledReviewRepository; set it with cairn setup --answers <file>.");
  return kept;
}
function applyGatewayPortFlags(answers: SetupAnswers, values: SetupValues): SetupAnswers {
  const claude = values["claude-gateway-port"];
  const codex = values["codex-gateway-port"];
  const gemini = values["gemini-gateway-port"];
  if ([claude, codex, gemini].every(port => port === undefined)) return answers;
  requireSetup([claude, codex, gemini].every(port => port === undefined || /^\d+$/u.test(port)), "Use a numeric gateway client port.");
  return parseSetupAnswers({ ...answers, gatewayClientPorts: {
    ...answers.gatewayClientPorts, ...(claude === undefined ? {} : { claude: Number(claude) }),
    ...(codex === undefined ? {} : { codex: Number(codex) }),
    ...(gemini === undefined ? {} : { gemini: Number(gemini) }),
  } });
}

/** Refuses `--add-gateway` beside other options or off the host, and reports a gateway the saved answers already name. */
function gatewayAlreadyChosen(selected: SetupPart | undefined, values: SetupValues, previous: SetupAnswers | undefined, options: SetupCommandOptions): boolean {
  requireSetup(previous !== undefined, "--add-gateway needs setup's saved answers.");
  requireSetup(previous.role === "host", "--add-gateway: Run this on the host.");
  requireSetup(selected === undefined && [values.join, values.answers, values["print-join"], values["print-admit-line"], values["save-admit-line"]].every(value => value === undefined), "--add-gateway takes no other options.");
  // Answers are saved first, so a refused or stopped add also lands here; plain setup retries it.
  const machine = previous.destination.modelGatewayMachine;
  if (machine !== null) options.print(`Gateway on ${machine} already chosen. Run ${setupCommandName(options.platform, options.bootstrap)} to finish.`);
  return machine !== null;
}
function addingGateway(options: SetupCommandOptions, previous: SetupAnswers | undefined): previous is SetupAnswers {
  return options.addGateway === true && previous?.role === "host" && previous.destination.modelGatewayMachine === null;
}
/** `--add-gateway` asks only the gateway questions on top of the saved answers, offering `current` again; undefined when the answer is none. */
async function askGatewayOnly(previous: SetupAnswers, options: SetupCommandOptions, prompt: SetupPrompt, signal: AbortSignal, cloudflare: SetupCloudflareQuestions | undefined, installed: InstalledGateways | undefined, current?: SetupAnswers): Promise<SetupAnswers | undefined> {
  const added = await askAddedGateway(prompt, signal, previous, current === undefined ? undefined : { gatewayKinds: current.gatewayKinds, modelGatewayMachine: current.destination.modelGatewayMachine }, installed);
  return added === undefined ? undefined : await askAddedGatewayAnswers(prompt, options.print, signal, previous, added, cloudflare, current?.cloudflare?.relayHostname ?? installed?.relayHostname);
}
// A question waits for the person until it is answered or setup is cancelled.
function cancellablePrompt(prompt: SetupPrompt): SetupPrompt {
  return async (question, fallback, signal) => {
    let onAbort: () => void = () => undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => { reject(new SetupInputError("Setup input cancelled.")); };
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      signal.throwIfAborted();
      return await Promise.race([Promise.resolve().then(() => prompt(question, fallback, signal)), aborted]);
    } finally { signal.removeEventListener("abort", onAbort); }
  };
}
const tag = (part: PartStep<SetupAnswers>["part"]) => (step: SetupStep<SetupAnswers>): PartStep<SetupAnswers> => ({ part, step });
const readinessPart = tag("install");
const HOST_PARTS = new Map<string, PartStep<SetupAnswers>["part"]>([["host-install", "install"], ["host-connect", "connect-only"], ["host-reachability", "connect"], ["host-gateway", "connect"]]);
function hostPart(step: SetupStep<SetupAnswers>): PartStep<SetupAnswers> {
  const part = HOST_PARTS.get(step.id);
  if (part === undefined) throw new Error(`Setup step ${step.id} has no part.`);
  return { part, step };
}
/** The plain list is every step in today's order; the install part runs the host install without Cloudflare values. */
function defaultSetupSteps(invocation: RunnablePart | undefined, answers: SetupAnswers, options: SetupCommandOptions, flow: ReturnType<typeof cloudflareSetupFlow> | undefined, printJoin: (answers: SetupAnswers) => void, legacySetup: LegacySetup, retiring: boolean): PartStep<SetupAnswers>[] {
  const probe = tag("install")(setupProbeDirectoryStep());
  const tools = createSetupToolSteps<SetupAnswers>(selected => selected, undefined, undefined,
    { restartHerdr: options.restartHerdr === true, print: options.print })
    .flatMap(step => step.id === "tool-cloudflared" ? [tag("install")(step), tag("connect-only")(step)] : [tag("install")(step)]);
  const { steps: cloudflareSteps = [], hostInstallArguments, repair: repairCloudflare } = flow ?? {};
  const host = { print: options.print, printJoin, legacySetup, docker: options.docker, hostInstallArguments: options.hostInstallArguments ?? hostInstallArguments ?? (() => { throw new Error("Cloudflare setup is unavailable."); }), repairCloudflare,
    ...(takesKeptGateways(answers) && options.kept !== undefined ? { keptGatewayDigest: options.kept.digest } : retiring ? { keptGatewayDigest: null } : {}),
    deferLauncher: options.bootstrap === true, ...(invocation === "install" ? { withoutCloudflare: true as const } : {}), ...(setupTiming === undefined ? {} : { timing: setupTiming }),
    ...(options.restartHerdr === true ? { restartHerdr: true } : {}) };
  if (answers.role === "host") return [probe, ...tools, ...setupGatewayReadinessSteps().map(readinessPart), ...cloudflareSteps.map(tag("connect")),
    tag("install")(setupReviewHistoryStep(options.print)), tag("install")(setupHostConfigStep(host)), ...setupHostCorpusSteps(options.print, legacySetup).map(tag("install")), tag("install")(setupReviewStep(options.print)), ...setupHostSteps(host).map(hostPart).filter(({ part }) => answers.hostMode !== "local" || (part !== "connect" && part !== "connect-only")),
    ...setupMcpSteps().map(tag("agents"))];
  // A member has no connect part; its Cloudflare steps never apply.
  return [probe, ...tools, ...setupMemberSteps({ print: options.print, docker: options.docker,
    bootstrap: options.bootstrap === true,
    ...(options.printAdmitLine === true ? { printAdmitLine: true } : {}), ...(options.adopted === undefined ? {} : { adopted: true }),
    ...(options.restartHerdr === true ? { restartHerdr: true } : {}),
    ...(options.takeOverHerdr === true ? { takeOverHerdr: true } : {}),
  }).map(readinessPart), tag("install")(setupReviewStep(options.print)), ...setupMcpSteps().map(tag("agents"))];
}
function withHostDestination(answers: SetupAnswers): SetupAnswers {
  return answers.role === "host" && answers.hostMode !== "local" ? { ...answers, destination: hostSetupDestination(answers) } : answers;
}
function saveCompleteAnswers(answers: SetupAnswers, previous: SetupAnswers | undefined, machineName: string | undefined, print: (line: string) => void, preflight: boolean, repair: boolean): SetupStep<SetupAnswers> {
  const step = setupAnswersStep(answers, previous, preflight ? print : undefined, repair);
  return { ...step, async check(context, signal) {
    const result = await step.check(context, signal);
    if (result.state === "done-and-ours") {
      await removeSavedSetupSelection(context.environment);
      if (machineName !== undefined) await saveSetupMachineName(machineName, context.environment, print);
    }
    return result;
  }, async action(context, handoffs, signal) {
    await step.action(context, handoffs, signal);
    await removeSavedSetupSelection(context.environment);
  } };
}
function partStamp(options: SetupCommandOptions): PartStamp {
  const now = options.now ?? Date.now;
  return () => ({ finishedAt: new Date(now()).toISOString(), build: readReleaseBuild(options.repositoryRoot, () => undefined) });
}
function invocationSteps(part: RunnablePart | undefined, defaults: () => PartStep<SetupAnswers>[], options: SetupCommandOptions, legacySetup: LegacySetup, saveAnswers: SetupStep<SetupAnswers>, cutover: boolean): SetupStep<SetupAnswers>[] {
  const tagged = options.partSteps ?? options.steps?.map(tag("install")) ?? defaults();
  const stamp = partStamp(options);
  const steps = setupInvocationSteps(part, tagged, legacySetup.expected === undefined ? stamp : async () => {
    try { await verifySetupLegacyCorpus(options, legacySetup); }
    catch (error) { throw new SetupStepFailed(LEGACY_CORPUS_CHANGED, { cause: error }); }
    return stamp();
  }, cutover ? saveAnswers : undefined);
  return [pinnedNodeStep(), ...(cutover ? [] : [saveAnswers]), ...steps];
}
function selectPart(positionals: readonly string[], admitLine: boolean, machineOnly: boolean, machine: string | undefined): SetupPart | undefined {
  const named = positionals[0];
  requireSetup(positionals.length <= 1 && (named === undefined || (SETUP_PARTS as readonly string[]).includes(named)), SETUP_USAGE);
  const part = named as SetupPart | undefined;
  requireSetup(!admitLine || part === undefined || part === "install", "--print-admit-line goes with install.");
  requireSetup(!machineOnly || part === "check", "--machine-only goes with check.");
  requireSetup(machine === undefined || (part === "check" && machine.trim() !== ""), "--machine <node ID> goes with check.");
  return part;
}
/** Runs before any question or write, so a malformed record or a missing prerequisite changes nothing. */
async function requirePrerequisite(part: RunnablePart | undefined, options: SetupCommandOptions) {
  const { parts } = await readSetupParts(options);
  const missing = part === undefined ? undefined : missingPrerequisite(part, parts);
  requireSetup(missing === undefined, options.bootstrap ? `Rerun ${setupCommandName(options.platform, true)} to finish setup.` : `${part}: Run ${setupCommandName(options.platform)} ${missing} first.`);
  return parts;
}
type SetupValues = Readonly<{ [CONFIRM_SAVED_ANSWERS_OPTION]?: boolean; "claude-gateway-port"?: string; "codex-gateway-port"?: string; "gemini-gateway-port"?: string; join?: string; answers?: string; "machine-name"?: string; "print-join"?: boolean; "cloudflare-token-file"?: string; "print-admit-line"?: boolean; "save-admit-line"?: boolean; "machine-only"?: boolean; machine?: string; "expect-kinds"?: string; build?: string; "add-gateway"?: boolean; "adopt-connector"?: string; "adopt-herdr"?: string; "restart-herdr"?: boolean; "take-over-herdr"?: boolean }>;
/** The admit line for a member whose install already saved its credential, and the private file beside that credential. */
async function savedAdmitLine(answers: Extract<SetupAnswers, { role: "member" }>, options: SetupCommandOptions): Promise<{ line: string; file: string } | undefined> {
  const paths = resolveMemberInstallPaths(options.environment, answers.nodeId);
  const problems: string[] = [];
  const { credential } = await inspectMemberMaterials(paths, answers.nodeId, problems);
  requireSetup(problems.length === 0, "The saved machine credential cannot be used.");
  if (credential === undefined || !await setupAdmissionWaiting(options.environment, [answers.nodeId, answers.destination.uplinkUrl, answers.destination.reviewResearchHost, credential.secret])) return undefined;
  return { line: memberAdmitLine(answers.destination.reviewResearchHost, answers.nodeId, credential.secret), file: join(dirname(paths.credentialPath), "admit-line.txt") };
}
async function answerAdmitLine(values: SetupValues, previous: SetupAnswers | undefined, options: SetupCommandOptions): Promise<number | undefined> {
  const save = values["save-admit-line"] === true;
  requireSetup(!save || values["print-admit-line"] === true, "--save-admit-line goes with --print-admit-line.");
  if (values["print-admit-line"] !== true) return undefined;
  if (previous?.role !== "member" || [values.join, values.answers, values["cloudflare-token-file"]].some(value => value !== undefined)) {
    requireSetup(!save, "No setup is waiting for admission.");
    return undefined;
  }
  if (!await setupAdmissionWaiting(options.environment)) {
    requireSetup(!save, "No setup is waiting for admission.");
    return undefined;
  }
  const path = resolveMemberInstallPaths(options.environment, previous.nodeId).lockPath;
  const attempt = await takePrivateRunLock(path);
  requireSetup(attempt.kind === "held", "Install is already running.");
  try {
    await protectInstallLock(path);
    await requireNoMemberHandoff(options.environment);
    const answers = await readSavedAnswers(options);
    const saved = answers?.role === "member" ? await savedAdmitLine(answers, options) : undefined;
    requireSetup(saved !== undefined || !save, "No setup is waiting for admission.");
    if (saved === undefined || answers === undefined) return undefined;
    requireSetup(values["claude-gateway-port"] === undefined && values["codex-gateway-port"] === undefined && values["gemini-gateway-port"] === undefined,
      "Gateway client ports require an install run.");
    if (save) {
      await writeConfigFileAtomically(saved.file, `${saved.line}\n`, { replaceExisting: true });
      options.print(`Admit line saved to ${saved.file}. Run it on ${answers.destination.hostNodeId}.`);
    } else {
      options.print("This line holds this machine's credential.");
      options.print(saved.line);
      options.print(`Run it on ${answers.destination.hostNodeId} in a private terminal.`);
    }
    return 0;
  } finally { attempt.lock.release(); }
}
/** Print-only commands and the admit-line helper can answer while setup waits for the host. */
async function runWithoutSteps(part: SetupPart | undefined, values: SetupValues, previous: SetupAnswers | undefined, options: SetupCommandOptions): Promise<number | undefined> {
  if (values["print-join"] === true) {
    requireSetup([part, values.join, values.answers, values["machine-name"], values["cloudflare-token-file"], values["print-admit-line"], values["save-admit-line"]].every((value) => value === undefined), "Print join cannot take other options.");
    requireSetup(previous === undefined || previous.role === "host", "Print join requires a host.");
    const destination = await printedHostDestination(options.environment, previous);
    options.print(setupJoinCommand(destination)); return 0;
  }
  return answerAdmitLine(values, previous, options);
}
function checkWithLock(values: SetupValues, previous: SetupAnswers | undefined, options: SetupCommandOptions,
  prompt: SetupPrompt, signal: AbortSignal, heldLock: NonNullable<SetupOptions["heldLock"]>): Promise<number> {
  requireSetup([values.join, values.answers, values["machine-name"], values["cloudflare-token-file"]].every(value => value === undefined), "check takes only --machine and --machine-only.");
  const expect = readExpectation(values["expect-kinds"], values.build);
  requireSetup(values["take-over-herdr"] !== true, "To preview a take-over, use cairn install --role member --take-over-herdr --check.");
  return withOutsideCommands(options, () => runSetupCheck({ ...options, machineOnly: values["machine-only"] === true,
    ...(values.machine === undefined ? {} : { machine: values.machine, expect }), interactive: setupTTY(options), answers: previous, signal, heldLock: heldLock.lock,
    confirm: question => askYesNo(prompt, question, false, signal), stamp: partStamp(options), ...(options.browser === undefined ? {} : { browser: options.browser }),
    ...(options.finalCheck === undefined ? {} : { finalCheck: options.finalCheck }) }), { recordReceipt: false });
}

function refuseUnnamedExpectation(values: SetupValues): void {
  requireSetup((values["expect-kinds"] === undefined && values.build === undefined) || values.machine !== undefined, "--expect-kinds and --build go with --machine.");
}

function parseSetupArguments(argumentsList: readonly string[]) {
    return parseArgs({ args: [...argumentsList], strict: true, allowPositionals: true, options: {
      join: { type: "string" }, answers: { type: "string" }, "machine-name": { type: "string" }, "print-join": { type: "boolean" }, help: { type: "boolean" }, "cloudflare-token-file": { type: "string" },
      "print-admit-line": { type: "boolean" }, "save-admit-line": { type: "boolean" }, "machine-only": { type: "boolean" }, machine: { type: "string" }, "expect-kinds": { type: "string" }, build: { type: "string" }, "add-gateway": { type: "boolean" },
      "claude-gateway-port": { type: "string" }, "codex-gateway-port": { type: "string" }, "gemini-gateway-port": { type: "string" },
      "adopt-connector": { type: "string" }, "adopt-herdr": { type: "string" }, "restart-herdr": { type: "boolean" }, "take-over-herdr": { type: "boolean" },
      [CONFIRM_SAVED_ANSWERS_OPTION]: { type: "boolean" },
    } });
}

function refuseConfirmConflict(values: SetupValues, selected: SetupPart | undefined): void {
  const conflict = (["join", "answers", "machine-name", "add-gateway", "claude-gateway-port", "codex-gateway-port", "gemini-gateway-port",
    "adopt-connector", "adopt-herdr", "print-join"] as const).find(key => values[key] !== undefined);
  requireSetup(conflict === undefined && selected !== "check", `${CONFIRM_SAVED_ANSWERS_FLAG} cannot be used with ${conflict === undefined ? "setup check" : `--${conflict}`}.`);
}
async function reportUnusableAnswers(options: SetupCommandOptions, readError: unknown): Promise<void> {
  if (readError === undefined) options.print("No saved answers.");
  else {
    requireSetup(await replaceableAnswersFile(options.environment, options.platform, readError), cannotReplaceAnswers(options.environment));
    options.print(`${readError instanceof SetupInputError ? "Invalid" : "Cannot read"} saved answers: ${resolveSetupAnswersPath(options.environment)}`);
  }
}

function webSetupOption(part: SetupPart | undefined, values: SetupValues, selectedAnswers = false): string | undefined {
  if (selectedAnswers && part === "connect") return "setup connect";
  if (values["print-join"]) return "--print-join";
  if (values["add-gateway"]) return "--add-gateway";
  if (part !== "connect" && values["cloudflare-token-file"] !== undefined) return "--cloudflare-token-file";
  return undefined;
}

function requireWebSetup(option: string | undefined, answers: SetupAnswers | undefined): void {
  requireSetup(option === undefined || answers?.hostMode !== "local", webSetupRefusal(option));
}

function webSetupRefusal(option: string | undefined): string {
  const next = option === "--cloudflare-token-file" ? " Run cairn setup connect to add one." : "";
  return `${option} requires a web address.${next}`;
}

async function refuseInstalledHostMode(option: string | undefined, environment: ConfigEnvironment, answers?: SetupAnswers): Promise<void> {
  if (option === undefined && answers?.role !== "host") return;
  const config = await loadConfig({ environment }).catch((error: unknown) => ({ unreadable: error }));
  if ("unreadable" in config) return;
  requireSetup(option === undefined || hostInstallMode(config) !== "local", webSetupRefusal(option));
  if (answers !== undefined) requireInstalledHostMode(config, answers);
}

function earlySavedAnswersMode(values: SetupValues, webOption: string | undefined, confirmSaved: boolean) {
  if (values["print-admit-line"] === true && confirmSaved) return "confirm";
  if (values["print-join"] === true || values["print-admit-line"] === true || values["add-gateway"] === true) return "strict";
  return webOption !== undefined && values.answers === undefined ? "preflight" : "skip";
}

async function executeSetupCommand({ values, positionals }: ReturnType<typeof parseSetupArguments>, options: SetupCommandOptions, prompt: SetupPrompt, signal: AbortSignal, suspendQuestions: () => () => void, legacySetup: LegacySetup): Promise<number> {
    if (options.environment[BOOTSTRAP_DEFER_LAUNCHER] === "published") {
      requireSetup(positionals.length === 0 && Object.keys(values).length === 0, "Launcher finalization takes no setup options.");
      await runHostInstall("finalize-launcher", { ...options, runningNodeVersion: process.versions.node });
      return 0;
    }
    const { selected, confirmSaved } = setupSelection(values, positionals, signal);
    const webOption = webSetupOption(selected, values);
    await refuseInstalledHostMode(webOption, options.environment);
    const jobs = adoptJobs(values["adopt-connector"], values["adopt-herdr"]);
    // The handoff takes the setup lock itself and recovers its own journal, so it runs before both.
    if (jobs !== undefined) {
      requireLegacySelection(legacySetup.expected, { role: "member", nodeId: "" });
      await previewKeptGateways(options, "leave");
    }
    const adopted = jobs === undefined ? undefined : await adoptConnector(jobs, selected, values, options, prompt, signal);
    if (typeof adopted === "number") return adopted;
    if (adopted === undefined) await requireNoMemberHandoff(options.environment);
    const readMode = earlySavedAnswersMode(values, webOption, confirmSaved);
    const previous = readMode === "skip" ? undefined
      : await readSavedAnswers(readMode === "preflight" ? { ...options, print: () => undefined } : options,
        readMode === "strict" ? undefined : () => undefined);
    requireWebSetup(webOption, previous);
    if (values["add-gateway"] === true && gatewayAlreadyChosen(selected, values, previous, options)) return 0;
    const answered = options.bootstrap ? undefined : await runWithoutSteps(selected, values, previous, options);
    if (answered !== undefined) return answered;
    // Before the first question.
    const preview = selected === "check" ? undefined : await previewKeptGateways(options, "preview");
    await refuseStoppedHost(selected, values, options, webOption);
    return withSetupCommandLock(options, async (heldLock, folders) => {
      const moving = selected === "check" ? undefined : await installMoveRefusal(options.environment, heldLock.lock, resolveSetupLockPath(options.environment));
      if (moving !== undefined) throw new SetupInputError(moving);
      let readError: unknown;
      const lockedAnswers = await readSavedAnswers(options, confirmSaved ? error => { readError = error; } : undefined);
      if (confirmSaved && lockedAnswers === undefined) await reportUnusableAnswers(options, readError);
      if (values["add-gateway"] && gatewayAlreadyChosen(selected, values, lockedAnswers, options)) return 0;
      if (selected === "check") {
        if (lockedAnswers !== undefined) requireLegacySelection(legacySetup.expected, lockedAnswers);
        return checkWithLock(values, lockedAnswers, options, prompt, signal, heldLock);
      }
      options = await checkLockedKeptGateways(options, preview);
      if (adopted !== undefined) {
        // The handoff normalizes agent order and leaves the review data host and scheduled review repository as saved; the run resumes from the saved answers.
        requireSetup(lockedAnswers !== undefined && isDeepStrictEqual(...[lockedAnswers, retainGatewayClientPorts(adopted, lockedAnswers)]
          .map(answers => ({ ...answers, destination: { ...answers.destination, reviewDataHost: undefined }, scheduledReviewRepository: undefined, agents: canonicalAgentKinds(answers.agents) })) as [unknown, unknown]), `Saved answers differ. Run ${setupCommandName(options.platform, options.bootstrap)} to change them.`);
        values = values.answers === undefined ? {} : { answers: values.answers };
        options = { ...options, adopted: lockedAnswers };
      }
      return runSetupInvocation(selected, values, lockedAnswers, options, prompt, signal, suspendQuestions, heldLock, folders, legacySetup,
        readError !== undefined);
    });
}


function setupSelection(values: SetupValues, positionals: readonly string[], signal: AbortSignal) {
  requireSetup(values["machine-name"] === undefined || machineNameSchema.safeParse(values["machine-name"]).success, "Invalid machine name.");
  signal.throwIfAborted();
  const selected = selectPart(positionals, values["print-admit-line"] === true, values["machine-only"] === true, values.machine);
  requireSetup(selected !== "connect" || values.join === undefined, CONNECT_ON_MEMBER);
  refuseUnnamedExpectation(values);
  const confirmSaved = values[CONFIRM_SAVED_ANSWERS_OPTION] === true;
  if (confirmSaved) refuseConfirmConflict(values, selected);
  // `check` and `connect` refuse the flag with their own lines.
  requireSetup(values["take-over-herdr"] !== true || selected !== "agents", "--take-over-herdr goes with install or the full setup.");
  if (values["claude-gateway-port"] !== undefined || values["codex-gateway-port"] !== undefined || values["gemini-gateway-port"] !== undefined) {
    requireSetup(selected !== "agents" && selected !== "check" && !values["print-join"] && !values["save-admit-line"],
      "Use gateway client ports with setup, install or connect.");
  }
  return { selected, confirmSaved };
}

async function previewKeptGateways({ environment, platform, docker, print }: SetupCommandOptions, display?: "leave" | "preview") {
  let retiring: true | undefined;
  const kept = await installWait({ progress: bindInstallProgress(), heartbeat: true }, "checking kept gateways", admissionClock,
    () => readVerifiedKeptGateways(environment, platform, docker, true, () => { retiring = true; }), result => typeof result !== "string");
  if (typeof kept === "string") throw new SetupInputError(kept);
  if (kept !== undefined) {
    if (display === "leave") {
      requireSetup(!kept.resuming, RESUME_KEPT_GATEWAYS);
      keptGatewayChoice(kept, false, [], print);
    }
    if (display === "preview") print(`Kept gateways: ${kept.manifest.kinds.join(", ")} in ${kept.folder}.`);
  }
  return { ...(kept === undefined ? {} : { kept }), ...(retiring === undefined ? {} : { retiring }) };
}

async function checkLockedKeptGateways(options: SetupCommandOptions, preview: Awaited<ReturnType<typeof previewKeptGateways>> | undefined): Promise<SetupCommandOptions> {
  const locked = await previewKeptGateways(options);
  requireSetup(preview?.kept?.digest === locked.kept?.digest && preview?.retiring === locked.retiring, "Nothing changed. The kept gateway folder changed. Retry setup.");
  return { ...options, ...locked };
}

function takesKeptGateways(answers: SetupAnswers): boolean {
  return answers.role === "host" && answers.destination.modelGatewayMachine === answers.nodeId;
}

/** Refuses a host setup on a stopped host before the setup lock, the receipt or the answers are written. */
async function refuseStoppedHost(part: SetupPart | undefined, { answers: file, join: joining }: SetupValues, options: SetupCommandOptions, webOption: string | undefined): Promise<void> {
  const checkFileMode = file !== undefined && webOption !== undefined;
  if (!checkFileMode && (part === "check" || part === "agents" || joining !== undefined)) return;
  // Reading the answers starts PowerShell on Windows, and saved answers belong to the machine the record names.
  const { kind } = await readHostStanding(options.environment);
  if (!checkFileMode && (kind === "no-entry" || (kind === "host" && file === undefined))) return;
  // The run reads the answers again and prints their notices then.
  const answers = file === undefined ? await readSavedAnswers({ ...options, print: () => undefined }, () => undefined)
    : parseSetupAnswers(setupObject(await readAnswersFile(file, options, () => readSetupDocument(file, options.platform)), ["answers", "confirmed"]).answers);
  requireWebSetup(webOption, answers);
  if (answers?.role !== "host" || kind === "no-entry" || part === "check" || part === "agents" || joining !== undefined) return;
  const refusal = await hostRecordRefusal(options.environment, options.platform, answers.nodeId);
  if (refusal !== undefined) throw new SetupInputError(refusal);
}

/** Runs the handoff for --adopt-connector: the chosen answers once it holds, or an exit code. */
async function adoptConnector(jobs: AdoptJobs, part: SetupPart | undefined, values: SetupValues, options: SetupCommandOptions, prompt: SetupPrompt, signal: AbortSignal): Promise<SetupAnswers | number> {
  requireSetup(part === undefined || part === "install", "--adopt-connector goes with install.");
  requireSetup(values["take-over-herdr"] !== true, "Adopt first, then rerun with --take-over-herdr.");
  requireSetup([values["print-join"], values["print-admit-line"], values["save-admit-line"], values["add-gateway"], values["cloudflare-token-file"], values["machine-only"], values.machine]
    .every(value => value === undefined), "--adopt-connector takes only --join or --answers.");
  const joined = values.join === undefined ? undefined : decodeSetupJoin(await resolveSetupJoin(values.join, options.readJoin ?? readJoinDestination, signal));
  const selection = await confirmSetupAnswers(values, undefined, joined, { ...options, skipScheduledReviews: true }, prompt, signal, undefined);
  if (selection === undefined) return 0;
  if (!selection.confirmed) { options.print("setup-confirmation: Confirm these answers before continuing."); return 3; }
  const { machineName, answers } = selection;
  const outcome = await (options.adopt ?? adoptExistingConnector)(jobs, answers, options);
  if (outcome === "rolled back") { options.print(`Handoff rolled back. Rerun ${setupCommandName(options.platform, options.bootstrap, "setup")} to adopt.`); return 1; }
  options.print(outcome === "adopted" ? "Connector adopted." : outcome === "already adopted" ? "Connector already adopted." : "Connector adopted. Some of its files changed since.");
  if (machineName !== undefined) await saveSetupMachineName(machineName, options.environment, options.print);
  return answers;
}

function readSavedAnswers(options: SetupCommandOptions, onInvalid?: (error: unknown) => void): Promise<SetupAnswers | undefined> {
  return readAnswersFile(resolveSetupAnswersPath(options.environment), options, () => readSavedSetupAnswers(options.environment, options.platform, options.print, onInvalid));
}

async function withSetupCommandLock(options: SetupCommandOptions,
  run: (lock: NonNullable<SetupOptions["heldLock"]>, folders: SetupReceiptFolders) => Promise<number>): Promise<number> {
  const site = receiptSite(options.environment, options.platform, "setup");
  const path = resolveSetupLockPath(options.environment);
  const home = installHome(site.environment, site.platform);
  // Taking the lock creates its folder, so only that folder is measured before the lock.
  const lockFolders = await newFolderRecords(dirname(path), home);
  const attempt = await takePrivateRunLock(path);
  if (attempt.kind !== "held") {
    await requireNoMemberHandoff(options.environment);
    throw new SetupInputError(attempt.kind === "busy" ? "Setup is already running." : `Cannot lock setup: ${describeLockRefusal(attempt)}.`);
  }
  let deferred: Promise<unknown> | undefined;
  try {
    await requireNoMemberHandoff(options.environment);
    await protectInstallLock(path);
    const folders = [...await newFolderRecords(dirname(resolveSetupAnswersPath(options.environment)), home), ...lockFolders];
    return await run({ lock: attempt.lock, deferRelease: pending => { deferred = pending; } }, folders);
  } finally {
    if (deferred === undefined) attempt.lock.release();
    else void deferred.finally(() => attempt.lock.release());
  }
}

type SetupReceiptFolders = Awaited<ReturnType<typeof newFolderRecords>>;

function canPrintSetupComplete(part: RunnablePart | undefined, options: SetupCommandOptions, legacySetup: LegacySetup): boolean {
  return (part === undefined || part === "agents")
    && (legacySetup.expected !== undefined || (options.steps === undefined && options.partSteps === undefined));
}

async function setupFileExists(path: string): Promise<boolean> {
  try { await lstat(path); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

type LocalOpen = "skip" | "first" | "existing";

async function planLocalOpen(interactive: boolean, part: RunnablePart | undefined, answers: SetupAnswers, environment: ConfigEnvironment): Promise<LocalOpen> {
  if (!interactive || part !== undefined || answers.hostMode !== "local") return "skip";
  const hadPriorInstallRecord = await setupFileExists(resolveHostInstallPaths(environment, answers.nodeId).recordPath);
  return hadPriorInstallRecord ? "existing" : "first";
}

async function firstSetupPermit(directory: string, options: SetupCommandOptions): Promise<string | undefined> {
  const path = join(directory, PERSON_CHECK_FILE_NAME);
  if (await setupFileExists(path) || await setupFileExists(join(directory, PERSON_CHECK_LATCH_FILE_NAME))) return undefined;
  const { savePersonSetupPermit } = await import("@cairn/sidecar");
  return savePersonSetupPermit(path, (options.now ?? Date.now)(),
    options.platform === "win32" ? createWindowsConfigWriteOperations() : undefined);
}

async function openAfterSetup(options: SetupCommandOptions, signal: AbortSignal): Promise<boolean> {
  const { environment, platform, startSetupBrowser } = options;
  const browser = createDashboardBrowser({ platform, environment, isTerminal: true,
    ...(startSetupBrowser === undefined ? {} : { start: startSetupBrowser }) });
  const result = await runOpenCommand([], { environment, browser, signal, openOnly: true, print: () => {}, warn: () => {} })
    .catch((error: unknown) => ({ error }));
  if (result !== 0) return false;
  options.print("Opened Cairn in your browser.");
  return true;
}

/** `cairn setup agents` can finish a setup whose install part could not turn reviews on. */
async function printSetupEnd(answers: SetupAnswers, options: SetupCommandOptions, signal: AbortSignal,
  part: RunnablePart | undefined, legacySetup: LegacySetup, succeeded: boolean, exitCode: number,
  localOpen: LocalOpen): Promise<boolean> {
  const complete = exitCode === 0 && canPrintSetupComplete(part, options, legacySetup);
  if (!complete && (!succeeded || options.steps !== undefined || options.partSteps !== undefined)) return false;
  const { environment, platform, print, recordSetUp } = options;
  const reviews = complete ? await reviewsNotActiveLine({ answers, environment, platform }) : undefined;
  const alone = await oneCompanyAtSetupEnd({ environment, platform }, signal, recordSetUp);
  if (complete && localOpen === "first" && !signal.aborted) {
    const permit = await firstSetupPermit(resolveHostInstallPaths(environment, answers.nodeId).cairnState, options)
      .catch((error: unknown) => ({ error }));
    if (typeof permit === "string") print(`Setup permit for Settings (expires in ${PERSON_CHECK_SETUP_MS / 60_000} minutes): ${permit}`);
    else if (permit !== undefined && !(permit.error instanceof ConfigFileExistsError)) print("Could not save a setup permit.");
  }
  const opened = complete && localOpen !== "skip" && !signal.aborted && await openAfterSetup(options, signal);
  if (complete) print("Setup complete.");
  if (reviews !== undefined) print(reviews);
  if (alone !== undefined) print(alone);
  return opened;
}

/** An install that left agents out still finished, so only a clean run takes the manual-resume code. */
function setupExitCode(exitCode: number, herdrResume: readonly HerdrResumeIssue[]): number {
  return exitCode === 0 && herdrManualResume(herdrResume) !== undefined ? HERDR_MANUAL_RESUME_EXIT_CODE : exitCode;
}
function printLeftOut(herdrResume: readonly HerdrResumeIssue[], print: (line: string) => void): void {
  const manual = herdrManualResume(herdrResume);
  if (manual !== undefined) print(manual);
}

function requireSetupPartAnswers(part: RunnablePart | undefined, values: SetupValues, previous: SetupAnswers | undefined, answers: SetupAnswers, retiring: boolean): void {
  requireSetup(values["take-over-herdr"] !== true || answers.role === "member", "--take-over-herdr requires a member.");
  requireSetup(part !== "connect" || answers.role === "host", CONNECT_ON_MEMBER);
  requireSetup(part !== "agents" || isDeepStrictEqual(answers.gatewayClientPorts, previous?.gatewayClientPorts),
    "Change gateway client ports with cairn setup install.");
  requireSetup(!retiring || answers.role === "host" && part !== "agents", "Run cairn setup install to finish retiring the kept gateways.");
}

async function setupClosingLines(part: RunnablePart | undefined, answers: SetupAnswers, previous: SetupAnswers | undefined,
  options: SetupCommandOptions, signal: AbortSignal): Promise<string[]> {
  const lines = [...await missingKeyLines(part, answers, options, signal), ...gatewayClosingLines(part, answers, previous, options.environment)];
  if (part !== undefined && part !== "agents") return lines;
  if (options.resolveAgentCli === undefined && (options.steps ?? options.partSteps) !== undefined) return lines;
  const omitted = setupAgents.filter(agent => !answers.agents.includes(agent));
  if (omitted.length > 0) {
    lines.push(...await installWait({ progress: bindInstallProgress(), signal, heartbeat: true }, "checking for missing MCP registrations", admissionClock,
      () => missingMcpRegistrationWarnings(options, signal, omitted, options.resolveAgentCli)));
  }
  return lines;
}

function asksCloudflareQuestions(part: RunnablePart | undefined, previous: SetupAnswers | undefined, interactive: boolean): boolean {
  return interactive && (part === "connect" || (part === undefined && previous?.hostMode !== "local"));
}

type ConnectUpgrade = Awaited<ReturnType<typeof readConnectUpgrade>>;

async function readConnectUpgrade(part: RunnablePart | undefined, file: string | undefined, previous: SetupAnswers | undefined, options: SetupCommandOptions) {
  if (previous?.hostMode !== "local") return undefined;
  const { environment } = options;
  const pending = await hostCutoverPending(resolveHostInstallPaths(environment, previous.nodeId));
  requireSetup(part === "connect" || !pending, "Run cairn setup connect to finish adding the web address.");
  if (part !== "connect") return undefined;
  if (file === undefined && !setupTTY(options)) throw new HumanStepRequired("setup-questions: Answer the setup questions in a terminal.");
  const config = await loadConfig({ environment }).catch((error: unknown) => {
    if (error instanceof ConfigResolutionError) throw new SetupInputError("Cannot read installed host config.", { cause: error });
    throw error;
  });
  const recovered = hostInstallMode(config) === "local" ? undefined : await recoverConnectAnswers(previous, config, environment,
    path => readSetupDocument(path, options.platform));
  requireSetup(await installedAnswers(recovered ?? previous, environment, previous) !== undefined, "Cannot read installed host config.");
  const verifyLive = recovered === undefined || pending;
  return { previous, recovered, verifyLive };
}

async function validateSetupHost(answers: SetupAnswers, previous: SetupAnswers | undefined, environment: ConfigEnvironment,
  upgrade: ConnectUpgrade): Promise<void> {
  if (upgrade === undefined) return refuseInstalledHostMode(undefined, environment, answers);
  requireSetup(isDeepStrictEqual(canonicalAgentKinds(answers.agents), canonicalAgentKinds(upgrade.previous.agents)) && isDeepStrictEqual(answers.corpus, upgrade.previous.corpus),
    "Keep the installed agents and corpus when adding a web address.");
  requireSetup(upgrade.recovered === undefined || isDeepStrictEqual(answers.cloudflare, upgrade.recovered.cloudflare),
    "Keep the installed Cloudflare answers when rerunning cairn setup connect.");
  requireSetup(await installedAnswers(answers, environment, previous, { allowLocalUpgrade: true }) !== undefined, "Cannot read installed host config.");
}

async function runSetupInvocation(part: RunnablePart | undefined, values: SetupValues, previous: SetupAnswers | undefined,
  options: SetupCommandOptions, prompt: SetupPrompt, signal: AbortSignal, suspendQuestions: () => () => void,
  heldLock: NonNullable<SetupOptions["heldLock"]>, folders: SetupReceiptFolders, legacySetup: LegacySetup, repairAnswers: boolean): Promise<number> {
    const parts = await requirePrerequisite(part, options);
    const upgrade = await readConnectUpgrade(part, values.answers, previous, options);
    const declinedExitCode = options.bootstrap ? 3 : 0;
    const beforeWrite = async () => {
      try { await preflightLegacyCorpus(options, legacySetup); }
      catch (error) { throw new SetupStepFailed(LEGACY_CORPUS_CHANGED, { cause: error }); }
    };
    if (legacySetup.expected !== undefined) await beforeWrite();
    const readJoin = options.readJoin ?? readJoinDestination;
    // The option refuses a typed --join, so the bootstrap's join line arrives with its choice.
    const joinValue = values.join ?? (values[CONFIRM_SAVED_ANSWERS_OPTION] === true ? bootstrapChoice(options)?.join : undefined);
    const joined = joinValue === undefined ? undefined : retainMemberRepository(decodeSetupJoin(await resolveSetupJoin(joinValue, readJoin, signal)), previous);
    const interactive = values.answers === undefined && setupTTY(options);
    const cloudflare = cloudflareSetup({ prompt, interactive, beforeWrite, ...(options.clock === undefined ? {} : { clock: options.clock }), ...(values["cloudflare-token-file"] === undefined ? {} : { tokenFile: values["cloudflare-token-file"] }) });
    const handoffs = createSetupHandoffs({ ...options, clock: options.clock ?? SYSTEM_TOOL_CLOCK, signal, mode: "interactive",
      isTTY: interactive, suspendQuestions, pasteFiles: options.readSecret === undefined ? desktopPasteFiles(options.environment, options.platform) : undefined });
    const cloudQuestions = asksCloudflareQuestions(part, previous, interactive) ? cloudflare.questions(options, handoffs) : undefined;
    let succeeded = false;
    let retryGateway = false;
    let closingLines: string[] = [];
    const herdrResume: HerdrResumeIssue[] = [];
    try {
    const selection = options.adopted !== undefined ? { answers: options.adopted, confirmed: true, machineName: undefined } : await withOutsideCommands(options,
      () => confirmSetupAnswers(values, previous, joined, { ...options, printAdmitLine: values["print-admit-line"] === true, hostOnly: part === "connect", addGateway: values["add-gateway"] === true }, prompt, signal, cloudQuestions, upgrade),
      { path: join(tmpdir(), `cairn-questions-${randomUUID()}.jsonl`), recordReceipt: false, report: options.print });
    if (selection === undefined) return declinedExitCode;
    const { machineName, confirmed } = selection;
    const answers = withHostDestination(selection.answers);
    requireWebSetup(webSetupOption(part, values, true), answers);
    requireLegacySelection(legacySetup.expected, answers);
    requireSetup(values["print-admit-line"] !== true || answers.role === "member", "--print-admit-line requires a member.");
    if (!confirmed) { options.print("setup-confirmation: Confirm these answers before continuing."); return 3; }
    const retiring = options.retiring === true;
    requireSetupPartAnswers(part, values, previous, answers, retiring);
    await preflightLegacyCorpus(options, legacySetup);
    await validateSetupHost(answers, previous, options.environment, upgrade);
    await requireOpenGateway(answers, options.environment);
    if ((options.steps ?? options.partSteps) === undefined) await withOutsideCommands(options,
      () => checkSetupPrerequisites(answers, options.platform, options.environment, signal, undefined, legacySetup),
      { path: join(tmpdir(), `cairn-prerequisites-${randomUUID()}.jsonl`), recordReceipt: false, report: options.print });
    const plannedWebhookRoute: PlannedWebhookRoute = (context) => planSetupWebhookRoute({ ...context, docker: options.docker }, setupWebhookRouteRequest(context.answers), legacySetup);
    const flow = answers.hostMode === "local" ? undefined : cloudflareSetupFlow({ answers, environment: options.environment, platform: options.platform, readiness: cloudflare, beforeWrite, plannedWebhookRoute, verifyLive: upgrade?.verifyLive === true, ...(setupTiming === undefined ? {} : { timing: setupTiming }) });
    const printJoin = setupJoinPrinter(options.print);
    const localOpen = await planLocalOpen(interactive, part, answers, options.environment);
    const saveAnswers = saveCompleteAnswers(answers, previous, machineName, options.print,
      part !== "agents" && options.adopted === undefined && options.steps === undefined && options.partSteps === undefined, repairAnswers);
    const steps = invocationSteps(part, () => defaultSetupSteps(part, answers, { ...options, printAdmitLine: values["print-admit-line"] === true, restartHerdr: values["restart-herdr"] === true, takeOverHerdr: values["take-over-herdr"] === true }, flow, printJoin, legacySetup, retiring), options, legacySetup, saveAnswers, upgrade !== undefined);
    const result = await asReceiptRun(receiptSite(options.environment, options.platform, "setup"), folders, () => runSetupSteps(steps, {
      answers, herdrResume, environment: options.environment, platform: options.platform, repositoryRoot: options.repositoryRoot,
    }, { heldLock, mode: values.answers === undefined ? "interactive" : "answers", signal, print: options.print, suspendQuestions,
      ...setupRunPresentation(options, interactive, setupTiming) }));
    succeeded = result.exitCode === 0;
    // Nothing may wait or fail after "Setup complete.".
    closingLines = succeeded ? await setupClosingLines(part, answers, previous, options, signal) : [];
    // The success line depends on both the part record and the receipt.
    const exitCode = setupExitCode(result.exitCode, herdrResume);
    const opened = await printSetupEnd(answers, options, signal, part, legacySetup, succeeded, exitCode, localOpen);
    printSetupResult(result.exitCode, answers, options.print, part, printJoin, opened, parts.agents !== undefined);
    retryGateway = !succeeded && result.stepId === "host-gateway";
    return exitCode;
    } finally {
      printSetupCleanup(cloudflare.dispose(succeeded, setupCommandName(options.platform, options.bootstrap, "setup")), options, retryGateway);
      for (const line of closingLines) options.print(line);
      printLeftOut(herdrResume, options.print);
    }
}
/** Asked before the prerequisite check, whose Docker call starts WSL and with it old containers. */
async function requireOpenGateway(answers: SetupAnswers, environment: NodeJS.ProcessEnv): Promise<void> {
  const closed = answers.nodeId === answers.destination.modelGatewayMachine ? await readGatewayMoveRefusal(environment, answers.nodeId) : undefined;
  requireSetup(closed === undefined, closed ?? "");
}

function setupRunPresentation(options: SetupCommandOptions, interactive: boolean, timing: SetupOptions["timing"]): SetupOptions {
  const browser = interactive ? options.browser : undefined;
  return { ...(timing === undefined ? {} : { timing }), ...(browser === undefined ? {} : { browser }),
    ...(options.clock === undefined ? {} : { clock: options.clock }), ...(options.isTTY === undefined ? {} : { isTTY: options.isTTY }) };
}

async function asReceiptRun<Result extends { exitCode: number }>(site: ReceiptSite, folders: SetupReceiptFolders, run: () => Promise<Result>): Promise<Result> {
  await markInstallReceipt(site, "begin");
  for (const [path, ownership] of folders) await recordInstallWrite(site, { kind: "folder", path }, ownership);
  const result = await withOutsideCommands(site, run);
  if (result.exitCode === 0) await markInstallReceipt(site, "end");
  return result;
}

function printSetupHelp(print: SetupCommandOptions["print"], bootstrap: string | undefined): void {
  print(SETUP_USAGE);
  print("  check: every machine, then the web app. check --machine-only: every machine, with no browser or question. check --machine <node ID>: that machine only, with no browser or question.");
  print("  Every form of check starts the agents on the machines it checks and waits for their answers. None of them says whether Cairn's services run.");
  if (bootstrap === "1") print(BOOTSTRAP_LAUNCHER_CAPABILITY);
}

// An elevated run would start programs from the user's Path as administrator. A check installs nothing and runs over elevated SSH.
async function refuseElevatedSetup(options: SetupCommandOptions, command: string | undefined): Promise<void> {
  if (options.platform !== "win32" || command === "check") return;
  const refusal = await installWait({ progress: bindInstallProgress() }, "checking windows permissions", admissionClock,
    () => checkWindowsInstallerToken(options.windowsTokenRunner), result => result === undefined);
  requireSetup(refusal === undefined, refusal === WINDOWS_TOKEN_UNVERIFIED ? refusal : "Run setup in a non-admin terminal");
}

export async function runSetupCommand(argumentsList: readonly string[], options: SetupCommandOptions): Promise<number> {
  const started = process.hrtime.bigint();
  let exitCode = 1;
  let terminal: Interface | undefined;
  const controller = new AbortController();
  const cancel = (): void => { controller.abort(); };
  options.signal?.addEventListener("abort", cancel, { once: true });
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  process.on("SIGHUP", cancel);
  if (options.signal?.aborted === true) cancel();
  const questionTerminal = (): Interface => {
    if (terminal === undefined) { terminal = createInterface({ input: process.stdin, output: process.stdout }); terminal.once("SIGINT", cancel); }
    return terminal;
  };
  const suspendQuestions = (): (() => void) => {
    const restore = terminal !== undefined;
    // Readline echoes keypresses even while the hidden reader owns raw input.
    terminal?.close(); terminal = undefined;
    return () => { if (restore && !controller.signal.aborted) questionTerminal(); };
  };
  const ask: SetupPrompt = async (question, fallback, signal) => {
    if (terminal === undefined) await discardTypedAhead(process.stdin);
    return questionTerminal().question(`${question}${fallback === "" ? "" : ` [${fallback}]`} `, { signal });
  };
  const prompt = cancellablePrompt(options.prompt ?? ask);
  try {
    const parsed = parseSetupArguments(argumentsList);
    const bootstrap = options.environment[BOOTSTRAP_DEFER_LAUNCHER];
    if (parsed.values.help === true) {
      printSetupHelp(options.print, bootstrap);
      exitCode = 0;
      return exitCode;
    }
    await refuseElevatedSetup(options, parsed.positionals[0]);
    await preflightCorpusHome(options.environment, options.platform);
    const checkOnly = parsed.positionals.length === 1 && parsed.positionals[0] === "check"
      && Object.keys(parsed.values).every(key => ["machine-only", "machine", "expect-kinds", "build"].includes(key));
    const legacySetup = { expected: await checkOlderCorpusInstall(options.environment, undefined, checkOnly ? options.platform : undefined) };
    if (!checkOnly && legacySetup.expected !== undefined) await preflightLegacyCorpus(options, legacySetup);
    exitCode = await withLoggedServiceCommands({ ...options, architecture: process.arch, signal: controller.signal },
      () => executeSetupCommand(parsed, { ...options, bootstrap: bootstrap === "1" }, prompt, controller.signal, suspendQuestions, legacySetup));
    return exitCode;
  } catch (error) {
    if (error instanceof SetupCancelled) cancel();
    exitCode = controller.signal.aborted ? 130 : error instanceof HumanStepRequired ? 3 : 1;
    options.print(controller.signal.aborted ? "Setup cancelled." : error instanceof Error ? error.message : "Cannot read setup answers.");
    return exitCode;
  } finally {
    if (terminal !== undefined) {
      terminal.pause();
      // Stop the native raw read before closing readline to prevent a Windows cooked read from starting.
      await new Promise<void>(resolve => { setImmediate(resolve); });
      terminal.close();
    }
    process.off("SIGINT", cancel); process.off("SIGTERM", cancel); process.off("SIGHUP", cancel);
    options.signal?.removeEventListener("abort", cancel);
    await emitCommandRun("setup-command.ts", started, exitCode, options.environment);
  }
}
