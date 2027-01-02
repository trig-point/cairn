import { Deadline } from "@cairn/herdr-client";
import { runGeminiStarter } from "../src/gemini-starter.ts";
import { geminiRefusal } from "../src/gemini-refusal.ts";
import { GEMINI_GATEWAY_REFUSALS, type GeminiGatewayRefusalReason } from "@cairn/contract/fleet";
import { paneProbeFields } from "../../../test-support/codex-version-probe.mts";
import assert from "node:assert/strict";
import { TranscriptReaderRegistry, type TranscriptReader } from "../src/transcript/registry.ts";
import type { WaitingQueue } from "../src/transcript/waiting.ts";
import { renameSync, promises as fsPromises } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import test, { type TestContext } from "node:test";
import { inspect, stripVTControlCharacters } from "node:util";
import type { ProcessTableRead } from "../src/process-table.ts";
import {
  HerdrDaemonClientError,
  HerdrDaemonResponseError,
  type DaemonRequestOptions,
  type DirectoryListingPort,
} from "@cairn/herdr-client";
import {
  MAX_WINDOW_SAMPLES,
  GITHUB_HOST,
  READINESS_SAMPLE_INTERVAL_MS,
  READINESS_STABLE_WINDOW_MS,
} from "@cairn/contract/config";
import { providerAccountsRequestSchema, type ReviewRoundReceipt, type ServerMessage } from "@cairn/contract";
import { MANAGED_CODEX_VERSION, wrapBracketedPaste } from "@cairn/contract/fleet";
import { parseConnectorFrame, parseSidecarFrame, serializeFrame, type TerminalListActionResult } from "@cairn/contract/fleet";
import { windowsGitHubLaneReadiness, windowsGitHubSetupFailure } from "../src/bin.ts";
import { AgentProcessReader } from "../src/agent-process-reader.ts";
import { PROFILE_BINDING_LIMIT, readLaneTickets, StartAttempts, startAttemptsPath } from "../src/actions/start-attempts.ts";
import { LaneCopies } from "../src/lane-copies/lane-copies.ts";
import { LaneCopyStore } from "../src/lane-copies/store.ts";
import { LaneTicketReader } from "../src/lane-tickets.ts";
import { DatabaseSync } from "node:sqlite";
import { writeGitRelayConfig } from "../src/github-lane-environment.ts";
import { GIT_RELAY_PATH } from "../src/github-git-relay.ts";
import type {
  ConnectorActionReplyFrame,
  ConnectorActionRequestFrame,
} from "@cairn/contract/fleet";
import {
  ActionExecutor,
  type ActionRosterMutation,
  type ActionControlLink,
  type ActionDaemonRequestClient,
  type ActionExecutorOptions,
  type ActionTimer,
  GITHUB_LANE_SHELL_CEILING_MS,
  verifyCodexInvocation,
} from "../src/actions/executor.ts";
import { CodexProfileFileTooLargeError } from "../src/codex-profile-launch.ts";
import { PaneResizeDebouncer } from "../src/actions/pane-resize.ts";
import { ConnectorFence } from "../src/actions/fence.ts";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, symlinkSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { loginShellAgent } from "../../../test-support/agent-cli.mts";
import { ManualTimer } from "./support/manual-timer.mts";
import { isolateProbeGit } from "./support/probe-git-isolation.mts";
import { reviewRoundDestination } from "../src/review-round-destination.ts";
import { configuredReviewRoundCheckpoint } from "../src/review-round-checkpoint.ts";
import { configuredReviewRoundWriter, reviewRoundBasename, reviewRoundWriter } from "../src/review-round-writer.ts";
import { SYSTEM_DURABLE_WRITE_OPERATIONS, type DurableWriteOperations } from "../src/durable-write.ts";
import { createGeminiAcpClient } from "../src/agent-session-clients.ts";
import { GatewayLaunchRoute } from "../src/model-gateway/launch-route.ts";
import { readGeminiUpdateRefusal } from "../src/model-gateway/gemini-keys.ts";
import { HerdrRestoreGate } from "../src/model-gateway/herdr-restore-gate.ts";
import type { LocalResume } from "../src/local-resume.ts";
import { launchArgsWith, ModelGateway } from "../src/model-gateway/index.ts";
import { ClaudeSettingsFiles } from "../src/model-gateway/claude-settings-files.ts";
import { LaunchRouteTable } from "../src/launch-routes.ts";
import { FleetGatewayFollower } from "../src/fleet-gateway-follower.ts";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import { freePort, portOf, StepClock, until } from "./support/relay-harness.mts";
import { UnroutedGemini } from "../src/actions/unrouted-gemini.ts";
import { GeminiGatewayAcpRefusal, geminiChildEnvironment } from "../src/gemini-launch-env.ts";
import type { LaunchRouteOutcome } from "../src/actions/launch-flags.ts";
import { museLaunch } from "../src/muse-launch-env.ts";
import { MuseSessionError } from "../src/muse-session.ts";
import { shellArguments } from "../src/managed-pane-launch.ts";
import { codexCorpusMcpFlags, codexMcpRegistrationReader, resolveCorpusMcpFlags } from "../src/actions/launch-flags.ts";
import { readWritableDispatchRoster, setDispatchRosterParent } from "../src/roster-mutation.ts";
import { deleteAgentIdentity, readAgentIdentities, recordAgentIdentity, relaunchAgentIdentity, resolveAgentIdentitiesPath } from "../src/agent-identities.ts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { copyFile } from "node:fs/promises";
import { quote, runScript, withSharedPowerShell } from "@cairn/host-service";
import { isolatedGitCredentials } from "../../../test-support/isolated-git-credentials.mts";
import { systemGitRunner } from "../src/corpus/publication-collector.ts";
import { checkCodexHookTrust } from "../src/actions/codex-hook-trust.ts";
import { claudeProfileLaunchSettings } from "../src/claude-profile-launch.ts";
import { codexConfigurationPath } from "../src/trust/codex-trust.ts";
import { CODEX_HOOK_TRUST_BYPASS_FLAG } from "../src/actions/launch-flags.ts";
import { fakeThreadServers, standardReply } from "./support/fake-app-server.mts";
import { readWindowsProcessTable } from "../src/windows-process-end.ts";
import { seedClaudePolicyTrust } from "../src/claude-profile-policy.ts";
import { paidConversationsPath } from "../src/paid-conversations.ts";
import { canonicalClaudeDirectory, claudeTrustStorageKey, resolvePinnedClaudeTrustKey } from "../src/trust/claude-trust.ts";

const vector = JSON.parse(readFileSync(new URL("../../contract/test/fixtures/review-round-receipt.json", import.meta.url), "utf8")) as {
  basename: string; record: { reviewRound: ReviewRoundReceipt }; legacy: object;
};

const NODE_ID = "node-a";
const DAEMON_GENERATION = 7;
const MAX_BUDGET_MILLISECONDS = 5_000;
const MAX_OUTSTANDING_ACTIONS = 4;
const REPLAY_HORIZON_SIZE = 1_024;

type DaemonResult = Readonly<Record<string, unknown>>;

type FakeDaemonScript = Readonly<{
  result?: DaemonResult;
  error?: Error;
  deferAdmission?: boolean;
  beforeAdmission?: () => void;
  // Runs once the request is written, before its answer, as time passing on a sent call.
  afterAdmission?: () => void;
}>;

class FakeDaemonCall {
  public readonly method: string;
  public readonly params: Readonly<Record<string, unknown>>;
  public readonly options: DaemonRequestOptions;
  public readonly promise: Promise<DaemonResult>;
  public written = false;
  private admitted = false;
  private settled = false;
  private readonly script: FakeDaemonScript;
  private resolvePromise: (result: DaemonResult) => void = () => undefined;
  private rejectPromise: (error: Error) => void = () => undefined;

  public constructor(
    method: string,
    params: Readonly<Record<string, unknown>>,
    options: DaemonRequestOptions,
    script: FakeDaemonScript,
  ) {
    this.method = method;
    this.params = params;
    this.options = options;
    this.script = script;
    this.promise = new Promise<DaemonResult>((resolve, reject) => {
      this.resolvePromise = resolve;
      this.rejectPromise = (error) => reject(error);
    });
  }

  public admit(): void {
    if (this.admitted || this.settled) {
      return;
    }
    this.script.beforeAdmission?.();
    if (this.options.beforeWrite !== undefined) {
      void this.options.beforeWrite().then(() => this.write(), (error: Error) => this.fail(error));
      return;
    }
    this.write();
  }

  private write(): void {
    const verdict = this.options.admission?.admit();
    if (verdict !== undefined && verdict.kind !== "ok") {
      this.fail(new HerdrDaemonClientError(
        "admission-refused",
        `fake admission refused: ${verdict.kind}`,
        undefined,
        verdict,
      ));
      return;
    }
    this.admitted = true;
    this.written = true;
    try {
      this.options.onAdmitted?.(this.options.expectedGeneration ?? DAEMON_GENERATION);
    } catch (error: unknown) {
      this.fail(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    this.script.afterAdmission?.();
    if (this.script.error !== undefined) {
      this.fail(this.script.error);
      return;
    }
    if (this.script.result !== undefined) {
      this.complete(this.script.result);
    }
  }

  public deadlineAt(): number | undefined {
    return this.options.deadline?.atMs;
  }

  public complete(result: DaemonResult): void {
    if (this.settled) {
      return;
    }
    this.settled = true;
    this.resolvePromise(result);
  }

  public fail(error: Error): void {
    if (this.settled) {
      return;
    }
    this.settled = true;
    this.rejectPromise(error);
  }
}

class FakeDaemonClient implements ActionDaemonRequestClient {
  public readonly calls: FakeDaemonCall[] = [];
  private readonly scripts = new Map<string, FakeDaemonScript[]>();

  /** Drops replies an earlier phase of a test queued and never asked for. */
  public reset(): void {
    this.scripts.clear();
  }

  public drop(method: string): void {
    this.scripts.delete(method);
  }

  public enqueue(method: string, script: FakeDaemonScript): void {
    const methodScripts = this.scripts.get(method) ?? [];
    methodScripts.push(script);
    this.scripts.set(method, methodScripts);
  }

  public request(
    _nodeId: string,
    method: string,
    params: Readonly<Record<string, unknown>>,
    _expectedResultType: string,
    options: DaemonRequestOptions = {},
  ): Promise<DaemonResult> {
    const methodScripts = this.scripts.get(method);
    const script = methodScripts?.shift();
    if (script === undefined) {
      throw new Error(`no fake daemon script for ${method}`);
    }
    const call = new FakeDaemonCall(method, params, options, script);
    this.calls.push(call);
    if (script.deferAdmission !== true) {
      call.admit();
    }
    return call.promise;
  }
}

type ScheduledTimer = {
  readonly dueMs: number;
  readonly callback: () => void;
  cancelled: boolean;
};

class FakeClock {
  public nowMs = 0;
  private readonly timers: ScheduledTimer[] = [];
  public readonly clock = (): number => this.nowMs;
  public readonly timer: ActionTimer = (callback, delayMs) => {
    const scheduledTimer: ScheduledTimer = {
      dueMs: this.nowMs + delayMs,
      callback,
      cancelled: false,
    };
    this.timers.push(scheduledTimer);
    return () => {
      scheduledTimer.cancelled = true;
    };
  };

  public advance(delayMs: number): void {
    assert.ok(delayMs >= 0);
    this.nowMs += delayMs;
  }

  public hasTimerWithin(delayMs: number): boolean {
    return this.timers.some(scheduledTimer => !scheduledTimer.cancelled && scheduledTimer.dueMs <= this.nowMs + delayMs);
  }

  public runDueTimers(): void {
    while (true) {
      const dueTimer = this.timers.find(
        (scheduledTimer) => !scheduledTimer.cancelled && scheduledTimer.dueMs <= this.nowMs,
      );
      if (dueTimer === undefined) {
        return;
      }
      dueTimer.cancelled = true;
      dueTimer.callback();
    }
  }
}

type ActionWorld = Readonly<{
  client: FakeDaemonClient;
  clock: FakeClock;
  executor: ActionExecutor;
  link: ActionControlLink & { readonly frames: string[] };
  setCurrentLink(link: ActionControlLink | undefined): void;
}>;

function newGeminiStartOption(newGeminiStart: ActionExecutorOptions["newGeminiStart"]): Pick<ActionExecutorOptions, "newGeminiStart"> {
  return newGeminiStart === undefined ? {} : { newGeminiStart };
}

function actionWorld(
  client: FakeDaemonClient,
  options: Readonly<{
    maxBudgetMilliseconds?: number;
    maxOutstandingActions?: number;
    supportedActions?: readonly ConnectorActionRequestFrame["action"][];
    directoryListing?: DirectoryListingPort & Readonly<{ hasConfiguredRoot?(): boolean }>;
    clock?: FakeClock;
    timer?: ActionTimer;
    diagnostics?: string[];
    diagnosticCalls?: [message: string, error?: unknown][];
    rosterMutation?: ActionRosterMutation;
    identities?: ActionExecutorOptions["identities"];
    resizePane?: ActionExecutorOptions["resizePane"];
    fence?: ActionExecutorOptions["fence"];
    corpusMcpFlags?: ActionExecutorOptions["corpusMcpFlags"];
    agentCliPresence?: ActionExecutorOptions["agentCliPresence"];
    probeAgentCliPresence?: ActionExecutorOptions["probeAgentCliPresence"];
    probeAgentSignedOut?: ActionExecutorOptions["probeAgentSignedOut"];
    probeClaudeNeverOpened?: ActionExecutorOptions["probeClaudeNeverOpened"];
    omitAgentPresence?: boolean;
    isAdmittedLink?: ActionExecutorOptions["isAdmittedLink"];
    launchRoute?: ActionExecutorOptions["launchRoute"];
    geminiModels?: ActionExecutorOptions["geminiModels"];
    newGeminiStart?: ActionExecutorOptions["newGeminiStart"];
    wallClock?: ActionExecutorOptions["wallClock"];
    launchClock?: Pick<ActionExecutorOptions, "readLaunchProcessClockMs" | "hasGeminiChildEnvironment">;
    workspaceEnvironment?: ActionExecutorOptions["workspaceEnvironment"];
    githubLane?: Pick<ActionExecutorOptions, "githubLaneCommands" | "githubLaneReady" | "processTable" | "supportsStartRefusalCause" | "terminalReset"> | undefined;
    verifySpawnProfile?: ActionExecutorOptions["verifySpawnProfile"];
    claudeResume?: ActionExecutorOptions["claudeResume"];
    laneHiddenSkills?: ActionExecutorOptions["laneHiddenSkills"];
    records?: Pick<ActionExecutorOptions, "paidConversationsPath">;
    commands?: Pick<ActionExecutorOptions, "commandProof">;
    workspaceTrust?: Pick<ActionExecutorOptions, "seedTrust" | "laneCopies">;
    authorizeSpawnProfile?: ActionExecutorOptions["authorizeSpawnProfile"];
    codexResumeIsLegacy?: ActionExecutorOptions["codexResumeIsLegacy"];
    codexThread?: Pick<ActionExecutorOptions, "codexThreadHome">;
    observesProfileEpoch?: ActionExecutorOptions["observesProfileEpoch"];
    refreshProfileEpoch?: ActionExecutorOptions["refreshProfileEpoch"];
    startAttempts?: ActionExecutorOptions["startAttempts"];
    unroutedGemini?: ActionExecutorOptions["unroutedGemini"];
    startProcessReader?: ActionExecutorOptions["startProcessReader"];
    windowsPrivacy?: ActionExecutorOptions["windowsPrivacy"];
    sessionLister?: ActionExecutorOptions["sessionLister"];
    sessionSettings?: ActionExecutorOptions["sessionSettings"];
    accounts?: Pick<ActionExecutorOptions, "providerAccounts" | "providerEndpoints" | "providerKeys" | "gatewayKeys" | "gatewaysMoving" | "gatewaysClosed" | "geminiUpdateRefusal">;
    platform?: NodeJS.Platform;
    attachments?: Pick<ActionExecutorOptions, "promptAttachments">;
    geminiHome?: ActionExecutorOptions["geminiHome"];
    terminals?: Pick<ActionExecutorOptions, "environment" | "checkedTerminals" | "commandShell" | "onEffortKey">;
    reviewRoundCheckpoint?: ActionExecutorOptions["reviewRoundCheckpoint"];
    reviewRoundWrite?: ActionExecutorOptions["reviewRoundWrite"];
    reading?: Pick<ActionExecutorOptions, "transcripts" | "controlBufferedBytes">;
  }> = {},
): ActionWorld {
  const clock = options.clock ?? new FakeClock();
  const frames: string[] = [];
  const link = {
    frames,
    send: (text: string) => {
      frames.push(text);
    },
  };
  let currentLink: ActionControlLink | undefined = link;
  const executor = new ActionExecutor({
    nodeId: NODE_ID,
    client,
    reviewRoundCheckpoint: options.reviewRoundCheckpoint,
    reviewRoundWrite: options.reviewRoundWrite,
    claudeResume: options.claudeResume,
    ...options.codexThread,
    laneHiddenSkills: options.laneHiddenSkills,
    ...options.reading,
    ...options.records,
    ...options.workspaceTrust,
    maxBudgetMilliseconds: options.maxBudgetMilliseconds ?? MAX_BUDGET_MILLISECONDS,
    maxOutstandingActions: options.maxOutstandingActions ?? MAX_OUTSTANDING_ACTIONS,
    isCurrentLink: (candidateLink) => candidateLink === currentLink,
    currentLaunchConnection: () => currentLink === undefined ? undefined : { link: currentLink, generation: DAEMON_GENERATION },
    ...(options.directoryListing === undefined ? {} : { directoryListing: options.directoryListing }),
    ...(options.supportedActions === undefined ? {} : { supportedActions: options.supportedActions }),
    clock: clock.clock,
    timer: options.timer ?? clock.timer,
    onDiagnostic: (...args) => {
      options.diagnostics?.push(args[0]);
      options.diagnosticCalls?.push(args);
    },
    ...(options.rosterMutation === undefined ? {} : { rosterMutation: options.rosterMutation }),
    ...(options.identities === undefined ? {} : { identities: options.identities }),
    ...(options.resizePane === undefined ? {} : { resizePane: options.resizePane }),
    ...(options.fence === undefined ? {} : { fence: options.fence }),
    ...(options.corpusMcpFlags === undefined ? {} : { corpusMcpFlags: options.corpusMcpFlags }),
    ...(options.omitAgentPresence === true ? {} : { agentCliPresence: options.agentCliPresence ?? (() => ({ claude: "present", codex: "present", muse: "present" } as const)) }),
    ...(options.probeAgentCliPresence === undefined ? {} : { probeAgentCliPresence: options.probeAgentCliPresence }),
    ...(options.probeAgentSignedOut === undefined ? {} : { probeAgentSignedOut: options.probeAgentSignedOut }),
    probeClaudeNeverOpened: options.probeClaudeNeverOpened ?? (() => Promise.resolve(false)),
    isAdmittedLink: options.isAdmittedLink,
    ...(options.launchRoute === undefined ? {} : { launchRoute: options.launchRoute }),
    geminiModels: options.geminiModels,
    ...newGeminiStartOption(options.newGeminiStart),
    ...(options.wallClock === undefined ? {} : { wallClock: options.wallClock }),
    workspaceEnvironment: options.workspaceEnvironment ?? (() => Promise.resolve({ kind: "ready" })),
    ...options.launchClock,
    ...options.githubLane,
    ...options.commands,
    ...(options.verifySpawnProfile === undefined ? {} : { verifySpawnProfile: options.verifySpawnProfile }),
    ...(options.authorizeSpawnProfile === undefined ? {} : { authorizeSpawnProfile: options.authorizeSpawnProfile }),
    ...(options.codexResumeIsLegacy === undefined ? {} : { codexResumeIsLegacy: options.codexResumeIsLegacy }),
    ...(options.startAttempts === undefined ? {} : { startAttempts: options.startAttempts }),
    startProcessReader: options.startProcessReader,
    windowsPrivacy: options.windowsPrivacy,
    unroutedGemini: options.unroutedGemini,
    ...(options.observesProfileEpoch === undefined ? {} : { observesProfileEpoch: options.observesProfileEpoch }),
    ...(options.refreshProfileEpoch === undefined ? {} : { refreshProfileEpoch: options.refreshProfileEpoch }),
    ...(options.sessionLister === undefined ? {} : { sessionLister: options.sessionLister }),
    sessionSettings: options.sessionSettings,
    ...options.accounts,
    ...(options.platform === undefined ? {} : { platform: options.platform }),
    ...options.attachments,
    geminiHome: options.geminiHome,
    commandShell: ["/bin/zsh", "-l"],
    ...options.terminals,
  });
  return {
    client,
    clock,
    executor,
    link,
    setCurrentLink: (nextLink) => {
      currentLink = nextLink;
    },
  };
}

function actionRequest(
  action: ConnectorActionRequestFrame["action"],
  payload: unknown,
  requestId: string,
  budgetMs = MAX_BUDGET_MILLISECONDS,
): ConnectorActionRequestFrame {
  return {
    type: "connector.action.request",
    requestId,
    nodeId: NODE_ID,
    budgetMs,
    fence: 3,
    daemonGeneration: DAEMON_GENERATION,
    action,
    payload,
  } as ConnectorActionRequestFrame;
}

function shellAloneProcessInfo(): DaemonResult {
  return {
    shell_pid: 4242,
    foreground_process_group_id: 4242,
    foreground_processes: [{ pid: 4242, name: "zsh" }],
  };
}

function startupChildProcessInfo(): DaemonResult {
  return {
    shell_pid: 4242,
    foreground_process_group_id: 4242,
    foreground_processes: [{ pid: 5150, name: "node" }],
  };
}

function processInfoResult(processInfo: DaemonResult): DaemonResult {
  return { type: "pane_process_info", process_info: processInfo };
}

function replies(link: ActionWorld["link"]): ConnectorActionReplyFrame[] {
  return link.frames
    .map((frameText) => JSON.parse(frameText) as ConnectorActionReplyFrame)
    .filter((frame): frame is ConnectorActionReplyFrame => frame.type === "connector.action.reply");
}

function successfulResult(link: ActionWorld["link"]): unknown {
  const reply = replies(link)[0];
  return reply?.outcome === "ok" ? reply.result : undefined;
}

function refusalReason(link: ActionWorld["link"]): unknown {
  const reply = replies(link)[0];
  return reply?.outcome === "refused" ? reply.reason : undefined;
}

function replayHorizonRequestIdCount(executor: ActionExecutor): number {
  const privateExecutor = executor as unknown as Readonly<{
    seenRequestIds: ReadonlyMap<ActionControlLink, ReadonlySet<string>>;
  }>;
  return [...privateExecutor.seenRequestIds.values()].reduce(
    (totalCount, requestIds) => totalCount + requestIds.size,
    0,
  );
}

async function flushActionWork(rounds = 12): Promise<void> {
  for (let round = 0; round < rounds; round += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

// A wait can begin after any number of turns, so the clock moves whenever one is pending, until the reply is there.
async function repliedOnSteppedClock(world: ActionWorld): Promise<void> {
  while (replies(world.link).length === 0) {
    await flushActionWork(1);
    if (!world.clock.hasTimerWithin(READINESS_SAMPLE_INTERVAL_MS)) continue;
    world.clock.advance(READINESS_SAMPLE_INTERVAL_MS);
    world.clock.runDueTimers();
  }
}

async function driveReadinessWindow(world: ActionWorld, requestId: string): Promise<void> {
  world.executor.receive(
    actionRequest("pane.readiness", { paneId: "pane-a" }, requestId),
    world.link,
  );
  await flushActionWork();
  for (let sampleNumber = 1; sampleNumber < MAX_WINDOW_SAMPLES; sampleNumber += 1) {
    world.clock.advance(READINESS_SAMPLE_INTERVAL_MS - 1);
    world.clock.runDueTimers();
    await flushActionWork();
    assert.deepEqual(replies(world.link), []);
    world.clock.advance(1);
    world.clock.runDueTimers();
    await flushActionWork();
  }
}

const fallbackScenarios = ["probed", "fish", "delayed pane.get", "script-only Codex", "script-only Codex after admission loss"] as const;
// The script-only cases give the darwin executor a drive-less path, which resolves only when the cwd shares the temp drive.
const crossDriveSkip = (scenario: string) => process.platform === "win32" && scenario.startsWith("script-only Codex")
  && "drive-less pane path on a Windows host";
for (const scenario of fallbackScenarios) {
  void test(`fallback start: ${scenario}`, { skip: crossDriveSkip(scenario) }, context => proveProbedStart(context, scenario));
}

void test("a pinned Codex start waits for the shell after its pane probe", {
  skip: process.platform === "win32", timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async context => {
  const root = mkdtempSync(join(tmpdir(), "cairn-pinned-wait-"));
  const store = new StartAttempts(root, NODE_ID);
  context.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const attempt = { id: "attempt", terminalId: "term-a" };
  const pane = { pane_id: "pane-a", terminal_id: attempt.terminalId, workspace_id: "work-a" };
  store.consumeCreate(attempt.id, DAEMON_GENERATION);
  store.bind(attempt.id, DAEMON_GENERATION, { paneId: pane.pane_id, terminalId: attempt.terminalId, workspaceId: pane.workspace_id });
  const client = new FakeDaemonClient();
  const pinned = preparePinnedStart(client, store, root, pane);
  client.enqueue("agent.list", { result: { agents: [] } });
  for (let read = 0; read < 8; read++) {
    client.enqueue("pane.get", { result: { pane } });
    client.enqueue("pane.process_info", { result: processInfoResult(shellAloneProcessInfo()) });
  }
  let readsAtLaunch: number | undefined;
  const reads = () => client.calls.filter(call => call.method === "pane.process_info").length;
  client.enqueue("pane.send_input", { result: {}, afterAdmission: () => { readsAtLaunch = reads(); } });
  const world = actionWorld(client, { platform: "darwin", startAttempts: store, ...pinned.options, ...sampledClock(),
    fence: { admit: () => ({ kind: "ok" }), outstandingChanged: () => undefined }, isAdmittedLink: () => true,
    launchClock: { readLaunchProcessClockMs: () => Promise.resolve(0) },
    startProcessReader: new AgentProcessReader({ readProcessInfo: () => Promise.resolve(undefined), readStartedAtMs: () => Promise.resolve(1) }) });
  world.executor.receive(actionRequest("agent.start", { paneId: pane.pane_id, name: "lane", kind: "codex", args: [],
    workingDirectory: root, attempt, ...pinned.payload }, "pinned-wait"), world.link);
  await until(() => readsAtLaunch !== undefined || replies(world.link).length > 0, context.signal);
  // One reading before the probe, two of the quiet window after it, one for the launch itself.
  assert.ok(readsAtLaunch !== undefined && readsAtLaunch >= 4, `${readsAtLaunch} readings; ${JSON.stringify(refusalReason(world.link))}`);
});

void test("marked start refuses an occupied pane with an idle shell", {
  skip: process.platform === "win32", timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, context => proveProbedStart(context, "busy"));

void test("pinned Codex start releases its receipt when the lane name is taken", {
  skip: process.platform === "win32", timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, context => proveProbedStart(context, "name-taken"));

void test("a refused Git probe leaves the Codex profile receipt reusable", {
  skip: process.platform === "win32", timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async context => {
  const root = mkdtempSync(join(tmpdir(), "cairn-pinned-git-probe-"));
  const store = new StartAttempts(root, NODE_ID);
  context.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const client = new FakeDaemonClient();
  const pane = { pane_id: "pane-a", terminal_id: "term-a", workspace_id: "work-a" };
  const pinned = preparePinnedStart(client, store, root, pane);
  await gitHubFixture(root, context.signal);
  const world = actionWorld(client, { ...pinned.options, platform: "darwin", startAttempts: store,
    isAdmittedLink: () => true, githubLane: { githubLaneCommands: join(root, "missing") },
  });
  world.executor.receive(actionRequest("agent.start", { paneId: pane.pane_id, name: "lane", kind: "codex",
    args: [], workingDirectory: root, ...pinned.payload }, "git-probe"), world.link);
  await until(() => replies(world.link).length === 1);
  assert.equal(replies(world.link)[0]?.outcome, "refused");
  pinned.assertReleased();
  assert.deepEqual(client.calls, []);
});

void test("a failed profile release still cleans up an unwritten Git include", {
  skip: process.platform === "win32", timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async context => {
  let readInclude: (() => Promise<boolean>) | undefined;
  try {
    await proveProbedStart(context, "name-taken", async (root, store) => {
      await isolateProbeGit(context, root, "");
      const git = await gitHubFixture(root, context.signal);
      await writeGitRelayConfig(root, 51927);
      const setClaim = store.setProfileClaim.bind(store);
      context.mock.method(store, "setProfileClaim", (receipt: string, claimed: boolean) => {
        const result = setClaim(receipt, claimed);
        if (!claimed) throw new Error("profile release failed");
        return result;
      });
      readInclude = async () => (await git(root, ["config", "--worktree", "--get", "include.path"], context.signal)).ok;
      return { githubLaneCommands: root };
    });
  } finally {
    assert.equal(await readInclude?.(), false);
  }
});

async function gitHubFixture(root: string, signal: AbortSignal) {
  const git = systemGitRunner(await isolatedGitCredentials(root));
  assert.ok((await git(root, ["init", "--quiet"], signal)).ok);
  for (const [key, value] of [["user.name", "Fixture"], ["user.email", "fixture@example.invalid"], ["core.longpaths", "true"]] as const) {
    assert.ok((await git(root, ["config", "--local", key, value], signal)).ok);
  }
  assert.ok((await git(root, ["remote", "add", "origin", `https://${GITHUB_HOST}/trig-point/cairn.git`], signal)).ok);
  return git;
}

function preparePinnedStart(client: FakeDaemonClient, store: StartAttempts, root: string,
  pane: { pane_id: string; terminal_id: string; workspace_id: string }, resumed?: { sessionId: string; digest: string }) {
  const identity = { hostId: "host", epoch: "11111111-1111-4111-8111-111111111111", revision: "a".repeat(64) };
  const marker = "cairn-spawn test";
  const receipt = store.bindProfile({ paneId: pane.pane_id, terminalId: pane.terminal_id, workspaceId: pane.workspace_id },
    marker, root, resumed ?? identity, Number.MAX_SAFE_INTEGER);
  client.enqueue("workspace.list", { result: { workspaces: [{ workspace_id: pane.workspace_id, label: marker }] } });
  client.enqueue("agent.list", { result: { agents: [] } });
  client.enqueue("pane.send_input", { result: {}, afterAdmission: () => {
    assert.equal(store.profileBinding(pane.pane_id)?.claimed, 1);
    const nonce = /'[a-f0-9]{32}'/u.exec(String(client.calls.at(-1)?.params.text))?.[0]?.slice(1, -1);
    assert.ok(nonce);
    client.enqueue("pane.read", { result: { read: { text: `${nonce}:verified\n` } } });
  } });
  const unexpected = () => assert.fail("pinned Codex start used an unrelated identity operation");
  const options = {
    identities: {
      herdrSession: "default",
      read: () => Promise.resolve({ kind: "ok", records: [] }),
      record: () => Promise.resolve({ kind: "recorded" }),
      forget: () => Promise.resolve(true),
      openCodexThread: () => Promise.resolve({ threadId: "22222222-2222-4222-8222-222222222222", reap: () => Promise.resolve() }),
      archiveCodexThread: () => Promise.resolve(),
      relaunch: unexpected, newClaudeSessionId: unexpected, openMuseSession: unexpected,
    },
    verifySpawnProfile: () => Promise.resolve({
      identity, executable: realpathSync(process.execPath), environment: { CODEX_HOME: root, CODEX_SQLITE_HOME: tmpdir() },
      probeDigest: identity.revision, processHome: root, configArgs: [], pinFlags: () => [], verify: () => undefined,
      journal: () => identity.revision,
    }),
  } satisfies Pick<ActionExecutorOptions, "identities" | "verifySpawnProfile">;
  return {
    kind: "codex" as const,
    options,
    payload: { profileHandoff: { marker, receipt }, cairnAgentId: identity.epoch },
    assertReleased: () => assert.partialDeepStrictEqual(store.profileBinding(pane.pane_id), { receipt, claimed: 0 }),
  };
}

async function proveProbedStart(context: TestContext, scenario: typeof fallbackScenarios[number] | "busy" | "name-taken",
  prepareGit?: (root: string, store: StartAttempts) => Promise<{ githubLaneCommands: string }>) {
  const refusal = scenario === "busy" || scenario === "name-taken" ? scenario : undefined;
  const root = mkdtempSync(join(tmpdir(), "cairn-fallback-"));
  const store = new StartAttempts(root, NODE_ID);
  context.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const attempt = { id: "attempt", terminalId: "term-a" };
  store.consumeCreate(attempt.id, DAEMON_GENERATION);
  store.bind(attempt.id, DAEMON_GENERATION, { paneId: "pane-a", terminalId: attempt.terminalId, workspaceId: "work-a" });
  const client = new FakeDaemonClient();
  let admitted = true;
  const script = scenario.startsWith("script-only Codex") ? await loginShellAgent(root, "codex", "process.exit(0);") : undefined;
  const pane = { pane_id: "pane-a", terminal_id: attempt.terminalId, session_id: "session-a", workspace_id: "work-a" };
  const pinned = scenario === "name-taken" ? preparePinnedStart(client, store, root, pane) : undefined;
  const githubLane = await prepareGit?.(root, store);
  if (refusal !== undefined) {
    const occupant = refusal === "busy" ? pane : { pane_id: "pane-other", terminal_id: "term-other" };
    client.enqueue("agent.list", { result: { agents: [{ ...occupant, workspace_id: "work-a",
      agent: "claude", agent_status: "idle", name: refusal === "busy" ? "other" : "lane" }] } });
  }
  const samples = MAX_WINDOW_SAMPLES + (scenario === "delayed pane.get" ? 2 : 0);
  for (let sample = 0; sample <= samples + 3; sample++) client.enqueue("pane.get", { result: { pane }, afterAdmission: () => {
    if (scenario === "delayed pane.get" && client.calls.filter(call => call.method === "pane.process_info").length === 4) {
      world.clock.advance(READINESS_STABLE_WINDOW_MS + 1);
    }
  } });
  const idleAfterProbe = scenario === "fish" || refusal !== undefined;
  const probeShell = scenario === "fish" ? { ...shellAloneProcessInfo(), foreground_processes: [{ pid: 4242, name: "fish" }] } : shellAloneProcessInfo();
  for (const info of [probeShell, idleAfterProbe ? probeShell : startupChildProcessInfo(), ...Array.from({ length: samples }, shellAloneProcessInfo)])
    client.enqueue("pane.process_info", { result: processInfoResult(info) });
  if (pinned === undefined) client.enqueue("pane.send_input", { result: {}, afterAdmission: () => {
    const path = /'([^']+[\\/]path)'/u.exec(String(client.calls.at(-1)?.params.text))?.[1] ?? assert.fail("Missing executable probe");
    admitted = scenario !== "script-only Codex after admission loss";
    const panePath = (value: string) => value.replaceAll("\\", "/").replace(/^[A-Za-z]:/u, "");
    const executable = refusal !== undefined ? process.execPath : script?.executable ?? "";
    writeFileSync(path, paneProbeFields(panePath(executable), panePath(root), {
      kind: executable === "" ? "absent" : "file",
    }).join("\0"));
  } });
  client.enqueue("agent.start", { result: { agent: pane } });
  const world = actionWorld(client, { platform: "darwin", startAttempts: store, ...pinned?.options,
    githubLane,
    fence: { admit: () => ({ kind: "ok" }), outstandingChanged: () => undefined },
    isAdmittedLink: () => admitted,
    startProcessReader: new AgentProcessReader({ readProcessInfo: () => Promise.resolve(undefined), readStartedAtMs: () => Promise.resolve(undefined) }) });
  world.executor.receive(actionRequest("agent.start", { paneId: "pane-a", name: "lane", kind: pinned?.kind ?? (script ? "codex" : "claude"),
    args: [], workingDirectory: root, attempt, ...pinned?.payload }, "fallback"), world.link);
  const started = () => client.calls.filter(call => call.method === "agent.start" && call.written).length;
  await until(() => started() > 0 || client.calls.filter(call => call.method === "pane.process_info").length === 2 || replies(world.link).length > 0);
  await flushActionWork();
  if (refusal !== undefined) {
    assert.deepEqual(refusalReason(world.link), { code: refusal });
    pinned?.assertReleased();
    return;
  }
  const scriptRefusal = admitted ? "agent-cli-resolved-to-script" : "invalid-payload";
  if (script !== undefined) {
    assert.deepEqual(refusalReason(world.link), { code: scriptRefusal });
    assert.equal(started(), 0);
    await checkScriptRefusalReplay(world, store, attempt.id, admitted);
    return;
  }
  await stepUntilStarted(world, started, scenario === "fish" ? 0 : samples);
  assert.deepEqual([started(), replies(world.link)[0]?.outcome], [1, "ok"]);
}

/** A typed line is followed by at least one sample interval of quiet shell, unless no step is allowed. */
async function stepUntilStarted(world: ActionWorld, started: () => number, steps: number): Promise<void> {
  if (steps > 0) assert.equal(started(), 0, "agent.start ran before the shell settled");
  for (let sample = 0; sample < steps && started() === 0; sample++) {
    world.clock.advance(READINESS_SAMPLE_INTERVAL_MS);
    world.clock.runDueTimers();
    await flushActionWork();
  }
}

async function checkScriptRefusalReplay(world: ActionWorld, store: StartAttempts, attemptId: string, admitted: boolean): Promise<void> {
  const settlement = { kind: "no-write", attemptId } as const;
  assert.deepEqual(store.launchSettlement(attemptId), settlement);
  if (admitted) {
    world.executor.receive(actionRequest("agent.start.attempt", { attemptId, revoke: false }, "script-replay"), world.link);
    await until(() => replies(world.link).length === 2);
    assert.partialDeepStrictEqual(replies(world.link)[1], {
      outcome: "ok", result: { refusal: "agent-cli-resolved-to-script", settlement },
    });
  }
}
for (const scenario of ["clock unavailable", "terminal unread"] as const) {
  void test(`marked start: ${scenario}`, {
    skip: process.platform === "win32", timeout: CONNECTOR_TEST_HANG_CEILING_MS,
  }, async context => {
    const root = mkdtempSync(join(tmpdir(), "cairn-marked-start-"));
    const store = new StartAttempts(root, NODE_ID);
    context.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
    const attempt = { id: "attempt", terminalId: "term-a" };
    const pane = { pane_id: "pane-a", terminal_id: attempt.terminalId, workspace_id: "work-a" };
    store.consumeCreate(attempt.id, DAEMON_GENERATION);
    store.bind(attempt.id, DAEMON_GENERATION, { paneId: pane.pane_id, terminalId: attempt.terminalId, workspaceId: pane.workspace_id });
    const client = new FakeDaemonClient();
    // Two readings of the wait for the shell go without a pane check of their own.
    for (let read = 0; read < 2; read++) client.enqueue("pane.process_info", { result: processInfoResult(shellAloneProcessInfo()) });
    for (let read = 0; read < 3; read++) {
      client.enqueue("pane.get", { result: { pane } });
      client.enqueue("pane.process_info", { result: processInfoResult(shellAloneProcessInfo()) });
    }
    if (scenario === "terminal unread") client.enqueue("pane.get", { result: { pane } });
    client.enqueue("pane.get", { error: new Error("pane read failed") });
    client.enqueue("agent.list", { result: { agents: [] } });
    client.enqueue("pane.send_input", { result: {}, afterAdmission: () => {
      const sent = client.calls.findLast(call => call.method === "pane.send_input");
      const path = /'([^']+[\\/]path)'/u.exec(String(sent?.params.text))?.[1] ?? assert.fail("Missing executable probe");
      writeFileSync(path, paneProbeFields(process.execPath, root).join("\0"));
    } });
    let launcher = "";
    client.enqueue("pane.send_input", { result: {}, afterAdmission: () => {
      const sent = client.calls.findLast(call => call.method === "pane.send_input");
      const path = /'([^']+\/launch)'$/u.exec(String(sent?.params.text))?.[1] ?? assert.fail("missing launcher script");
      launcher = readFileSync(path, "utf8");
    } });
    const diagnostics: string[] = [];
    const world = actionWorld(client, { platform: "darwin", startAttempts: store, diagnostics, ...sampledClock(),
      fence: { admit: () => ({ kind: "ok" }), outstandingChanged: () => undefined },
      isAdmittedLink: () => true,
      launchClock: { readLaunchProcessClockMs: () => Promise.resolve(scenario === "clock unavailable" ? undefined : 0) },
      startProcessReader: new AgentProcessReader({ readProcessInfo: () => Promise.resolve(undefined), readStartedAtMs: () => Promise.resolve(1) }) });
    world.executor.receive(actionRequest("agent.start", { paneId: pane.pane_id, name: "lane", kind: "claude",
      args: [], workingDirectory: root, attempt }, "marked-start"), world.link);
    await until(() => replies(world.link).length > 0, context.signal);
    const writes = client.calls.filter(call => call.written && ["pane.send_input", "agent.start"].includes(call.method));
    if (scenario === "clock unavailable") {
      assert.deepEqual(writes.map(call => call.method), ["pane.send_input"]);
      assert.deepEqual(refusalReason(world.link), { code: "launch-precondition-failed" });
      assert.ok(diagnostics.some(line => line.includes("Managed launch process clock unavailable")), diagnostics.join("\n"));
    } else {
      assert.equal(writes.length, 2, diagnostics.join("\n"));
      const sample = diagnostics.find(line => line.includes("phase=sample"));
      assert.match(sample ?? "", /observation="terminal-unread"/u);
      assert.match(launcher, /^export CAIRN_AGENT_KIND='lane'; unset CLAUDE_CODE_AUTO_COMPACT_WINDOW$/mu);
    }
  });
}

const launchForeground = (pid: number, name: string, ...beside: number[]) => ({ shell_pid: 4242, foreground_process_group_id: pid,
  foreground_processes: [{ pid, name }, ...beside.map(child => ({ pid: child, name: "sleep" }))] });

// Each row ends on a reading of the claimed launcher's stranger, 999; a start that gave up earlier names another pid.
for (const [name, before, claimed] of [
  ["a forked shell without argv", [launchForeground(5001, "zsh")], false],
  ["a hook's subshell beside the shell", [launchForeground(4242, "zsh", 5002)], false],
  ["a hook's program in its own group", [launchForeground(5003, "sleep")], false],
  ["a claim that lands while the shell is read", [launchForeground(4242, "zsh")], true],
  ["a launcher nothing claims before the deadline", [], false],
] as const) {
  void test(`marked start waits past ${name}`, {
    skip: process.platform === "win32", timeout: CONNECTOR_TEST_HANG_CEILING_MS,
  }, async context => {
    const root = mkdtempSync(join(tmpdir(), "cairn-launch-wait-"));
    const store = new StartAttempts(root, NODE_ID);
    context.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
    const attempt = { id: "attempt", terminalId: "term-a" };
    const pane = { pane_id: "pane-a", terminal_id: attempt.terminalId, workspace_id: "work-a" };
    store.consumeCreate(attempt.id, DAEMON_GENERATION);
    store.bind(attempt.id, DAEMON_GENERATION, { paneId: pane.pane_id, terminalId: attempt.terminalId, workspaceId: pane.workspace_id });
    const client = new FakeDaemonClient();
    for (let read = 0; read < 5; read++) client.enqueue("pane.process_info", { result: processInfoResult(shellAloneProcessInfo()) });
    for (let read = 0; read < 5; read++) client.enqueue("pane.get", { result: { pane } });
    client.enqueue("agent.list", { result: { agents: [] } });
    client.enqueue("pane.send_input", { result: {}, afterAdmission: () => {
      const sent = client.calls.findLast(call => call.method === "pane.send_input");
      const path = /'([^']+[\\/]path)'/u.exec(String(sent?.params.text))?.[1] ?? assert.fail("Missing executable probe");
      writeFileSync(path, paneProbeFields(process.execPath, root).join("\0"));
    } });
    let script = "";
    let owner = "";
    client.enqueue("pane.send_input", { result: {}, afterAdmission: () => {
      const sent = client.calls.findLast(call => call.method === "pane.send_input");
      script = readFileSync(/'([^']+\/launch)'$/u.exec(String(sent?.params.text))?.[1] ?? assert.fail("missing launcher script"), "utf8");
      owner = /\/bin\/ln "\$candidate" '([^']+)'/u.exec(script)?.[1] ?? assert.fail("missing claim line");
      // The readings of the wait for the shell that are left over are dropped, so the launch's own come next.
      client.drop("pane.process_info");
      for (const info of before) {
        client.enqueue("pane.process_info", { result: processInfoResult(info),
          ...(claimed ? { afterAdmission: () => { writeFileSync(owner, "5150"); } } : {}) });
      }
      if (before.length === 0) {
        for (let read = 0; read < 200; read++) client.enqueue("pane.process_info", { result: processInfoResult(launchForeground(5001, "zsh")) });
        return;
      }
      client.enqueue("pane.process_info", { result: processInfoResult(launchForeground(999, "other")),
        afterAdmission: () => { writeFileSync(owner, "5150"); } });
      // The reading after the claim is the one that ends the wait.
      client.enqueue("pane.process_info", { result: processInfoResult(launchForeground(999, "other")) });
    } });
    const diagnostics: string[] = [];
    const clock = new FakeClock();
    const world = actionWorld(client, { platform: "darwin", startAttempts: store, diagnostics, clock,
      timer: (callback, delayMs) => {
        const cancel = clock.timer(callback, delayMs);
        if (delayMs <= READINESS_SAMPLE_INTERVAL_MS) setImmediate(() => { clock.advance(delayMs); clock.runDueTimers(); });
        return cancel;
      },
      fence: { admit: () => ({ kind: "ok" }), outstandingChanged: () => undefined }, isAdmittedLink: () => true,
      launchClock: { readLaunchProcessClockMs: () => Promise.resolve(0) },
      startProcessReader: new AgentProcessReader({ readProcessInfo: () => Promise.resolve(undefined), readStartedAtMs: () => Promise.resolve(1) }) });
    world.executor.receive(actionRequest("agent.start", { paneId: pane.pane_id, name: "lane", kind: "claude",
      args: [], workingDirectory: root, attempt }, "launch-wait"), world.link);
    await until(() => replies(world.link).length > 0, context.signal);
    const sample = diagnostics.find(line => line.includes("phase=sample")) ?? "";
    assert.match(sample, before.length === 0 ? /"foregroundPid":5001/u : /"foregroundPid":999/u, diagnostics.join("\n"));
    assert.ok(!diagnostics.some(line => line.includes("read_error")), diagnostics.join("\n"));
    if (before.length > 0) assert.ok(clock.nowMs < 5_000, `${clock.nowMs} ms`);
    if (before.length === 0) {
      assert.ok(clock.nowMs >= 5_000, `${clock.nowMs} ms`);
      // The typed script claims by linking its file to the owner path, which fails once that path is taken or gone.
      assert.ok(existsSync(owner) || !existsSync(dirname(owner)), "the launcher can still claim");
    }
  });
}

void test("the Codex hook inventory uses the pane's exported home", {
  skip: process.platform === "win32", timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async context => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cairn-hook-launch-")));
  const store = new StartAttempts(root, NODE_ID);
  context.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const codex = join(root, "codex");
  symlinkSync(process.execPath, codex);
  for (const [home, exported, plugin, npm] of [
    [".codex", false, false, false], ["custom", true, false, false], ["plugins-only", true, true, false],
    ["npm-wrapper", true, false, true],
  ] as const) {
    if (npm) {
      const platformPackage = `codex-${process.platform}-${process.arch}`;
      const scope = join(root, "lib", "node_modules", "@openai");
      const wrapperPackage = join(scope, "codex");
      const target = `${process.arch === "arm64" ? "aarch64" : "x86_64"}-${process.platform === "darwin" ? "apple-darwin" : "unknown-linux-musl"}`;
      const native = join(scope, platformPackage, "vendor", target, "bin", "codex");
      const wrapper = join(wrapperPackage, "bin", "codex.js");
      mkdirSync(dirname(native), { recursive: true });
      mkdirSync(dirname(wrapper), { recursive: true });
      writeFileSync(join(scope, platformPackage, "package.json"), JSON.stringify({ name: "@openai/codex" }));
      writeFileSync(wrapper, "#!/usr/bin/env node\nthrow new Error('Wrapper must not run');\n", { mode: 0o755 });
      symlinkSync(process.execPath, native);
      rmSync(codex);
      symlinkSync(wrapper, codex);
    }
    const attempt = { id: `hooks-${home}`, terminalId: "term-a" };
    const effectiveHome = join(root, home);
    const sourcePath = join(effectiveHome, "hooks.json");
    mkdirSync(effectiveHome);
    writeFileSync(sourcePath, "{}");
    mkdirSync(join(root, "lane", ".git"), { recursive: true });
    const cwd = join(root, "lane");
    store.consumeCreate(attempt.id, DAEMON_GENERATION);
    store.bind(attempt.id, DAEMON_GENERATION, { paneId: "pane-a", terminalId: attempt.terminalId, workspaceId: "work-a" });
    const client = new FakeDaemonClient();
    client.enqueue("pane.get", { result: { pane: { terminal_id: attempt.terminalId } } });
    client.enqueue("pane.process_info", { result: processInfoResult(shellAloneProcessInfo()) });
    client.enqueue("pane.send_input", {});
    const diagnostics: string[] = [];
    const pluginKey = "example@market:hooks/hooks.json:session_start:0:0";
    const listings = plugin ? [true, false].map(enabled => [{ key: pluginKey, enabled, source: "plugin", sourcePath, trustStatus: "modified" }])
      : [[{ key: `${sourcePath}:session_start:0:0`, enabled: true, source: "user", sourcePath, trustStatus: "untrusted" }]];
    let probedHome: string | undefined;
    let probedExecutable: string | undefined;
    const appServer = fakeThreadServers(standardReply({
      initialize: id => JSON.stringify({ id, result: { userAgent: "codex/0.169.1", codexHome: effectiveHome } }),
      "hooks/list": id => JSON.stringify({ id, result: { data: [{ cwd, hooks: listings.length > 1 ? listings.shift() : listings[0], warnings: [], errors: [] }] } }),
    }), { codexHome: effectiveHome, workingDirectory: cwd });
    const world = actionWorld(client, { platform: "linux", startAttempts: store, diagnostics,
      fence: { admit: () => ({ kind: "ok" }), outstandingChanged() {} }, isAdmittedLink: () => true,
      startProcessReader: new AgentProcessReader({ readProcessInfo: () => Promise.resolve(undefined), readStartedAtMs: () => Promise.resolve(undefined) }),
      identities: { herdrSession: "default", read: () => Promise.resolve({ kind: "ok", records: [] }),
        record: () => assert.fail(), relaunch: () => assert.fail(), forget: () => assert.fail(), newClaudeSessionId: () => assert.fail(),
        openCodexThread: () => assert.fail(), openMuseSession: () => assert.fail(), archiveCodexThread: () => assert.fail(),
        codexHookTrust: (launch, args, signal, budget, clock) => checkCodexHookTrust(launch, args, signal, budget, (config, invocation) => {
          probedHome = invocation.environment.CODEX_HOME;
          probedExecutable = invocation.executable;
          return appServer.startServer(config);
        }, clock),
      },
    });
    world.executor.receive(actionRequest("agent.start", { paneId: "pane-a", name: "lane", kind: "codex", args: [], workingDirectory: cwd, attempt }, attempt.id), world.link);
    await until(() => client.calls.some(call => call.method === "pane.send_input") || replies(world.link).length > 0, context.signal);
    const probe = client.calls.find(call => call.method === "pane.send_input") ?? assert.fail(JSON.stringify({ replies: replies(world.link), diagnostics }));
    const fixture = exported ? `export CODEX_HOME=$HOME/${home}` : 'CODEX_HOME=$HOME/shell-local';
    const run = await systemGitRunner({ HOME: root, PATH: `${root}:/usr/bin:/bin` }, "/bin/sh")(cwd, ["-c", `${fixture}\n${String(probe.params.text)}`], context.signal);
    assert.ok(run.ok, run.ok ? undefined : run.detail);
    probe.complete({});
    await until(() => replies(world.link).length > 0, context.signal);
    assert.equal(probedExecutable, realpathSync(process.execPath), JSON.stringify(replies(world.link)));
    assert.equal(probedHome, effectiveHome);
    assert.equal(appServer.launches[0]?.env.CODEX_HOME, effectiveHome, diagnostics.join("\n"));
    assert.deepEqual(appServer.children[0]?.requests.at(-1)?.params, { cwds: [cwd] });
    // Switching off plugin hooks is not the trust bypass, so unverified workspace trust keeps the decision.
    assert.ok(diagnostics.includes(plugin ? `Codex hook trust: no flag, no hooks need review; switched off plugin hooks needing review: ${pluginKey}`
      : "Codex hook trust: no flag, workspace trust unverified"), diagnostics.join("\n"));
  }
});

const pluginSwitchOff = ["-c", 'hooks.state={"example@market:hooks/hooks.json:session_start:0:0"={enabled=false}}'];

/** Called directly: the pane probe's Windows path parsing cannot name a real file on a POSIX test host. */
async function windowsFallbackHookTrust(context: TestContext, winner: string, waiting?: "review" | "unread" | "bypass" | "changed") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cairn-hook-shim-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, winner);
  // A script winner resolves to a codex.exe, so the two names differ as they do for an npm shim.
  const program = winner.endsWith(".ps1") ? join(root, "codex.exe") : path;
  await copyFile(process.execPath, program);
  if (program !== path) symlinkSync(program, path, "file");
  const decision = waiting === "unread" || waiting === "changed" ? [] : [...pluginSwitchOff, CODEX_HOOK_TRUST_BYPASS_FLAG];
  let hookReads = 0;
  const diagnostics: string[] = [];
  const client = new FakeDaemonClient();
  if (waiting) for (let read = 0; read < 2; read++) client.enqueue("pane.get", { result: { pane: { terminal_id: "terminal-a", cwd: root } } });
  const world = actionWorld(client, { platform: "win32", codexThread: { codexThreadHome: root }, diagnostics, workspaceTrust: { seedTrust: () => Promise.resolve("already-trusted") }, identities: {
    herdrSession: "default", read: () => Promise.resolve({ kind: "ok", records: [] }),
    record: () => assert.fail(), relaunch: () => assert.fail(), forget: () => assert.fail(), newClaudeSessionId: () => assert.fail(),
    openCodexThread: () => assert.fail(), openMuseSession: () => assert.fail(), archiveCodexThread: () => assert.fail(),
    codexHookTrust: () => Promise.resolve({ flags: waiting === "changed" && hookReads++ > 0 ? pluginSwitchOff : decision,
      ...(waiting === "bypass" || waiting === "changed" ? { reviewNotNeeded: true as const } : {}), message: "Codex hook trust: fixture decision" }),
  } });
  const entry = { request: actionRequest("agent.start", { paneId: "pane-a", name: "lane", kind: "codex", args: [], workingDirectory: root,
    ...(waiting ? { waitingStart: { terminalId: "terminal-a" } } : {}) }, "hook-shim"),
    link: world.link, abort: new AbortController(), deadline: Deadline.after(CONNECTOR_TEST_HANG_CEILING_MS, () => 0) };
  const probe = {
    family: "ps", verify: () => Promise.resolve(), reading: { kind: "file", path, cwd: root, home: root, cliHome: waiting ? root : dirname(codexConfigurationPath(homedir())),
      shellPath: root, sqliteHome: "", version: { kind: "not-requested" } },
  } as unknown as Parameters<ActionExecutor["checkFallbackHookTrust"]>[1];
  const pending = entry as unknown as Parameters<ActionExecutor["checkFallbackHookTrust"]>[0];
  const args = await world.executor["checkFallbackHookTrust"](pending, probe, ["--search"], "already-trusted");
  if (waiting === "changed") await world.executor["checkWaitingHookTrust"](pending, probe, ["--search"], args);
  return { args, decision, diagnostics };
}

void test("waiting Codex refuses hooks that ordinary starts can approve", async context => {
  for (const state of ["review", "unread", "bypass", "changed"] as const) {
    await assert.rejects(windowsFallbackHookTrust(context, "codex.exe", state), /Codex hooks need review/u);
  }
});

void test("waiting start checks workspace trust, limits permissions and clears the role", async () => {
  const client = new FakeDaemonClient();
  const folder = join(tmpdir(), "worktree");
  const reads: unknown[] = [];
  const codexHome = tmpdir();
  const world = actionWorld(client, { codexThread: { codexThreadHome: codexHome }, workspaceTrust: { seedTrust: request => {
    reads.push(request);
    return Promise.resolve("seeded");
  } } });
  const request = actionRequest("agent.start", { paneId: "pane-a", name: "switch-new", kind: "codex",
    args: [], workingDirectory: folder, waitingStart: { terminalId: "terminal-a" } }, "waiting-guards");
  assert.ok(request.action === "agent.start");
  const entry = { request, link: world.link, startRole: "director", deadline: Deadline.after(1000, () => 0),
    abort: new AbortController() } as unknown as Parameters<ActionExecutor["checkWaitingTrust"]>[0];
  client.enqueue("pane.get", { result: { pane: { terminal_id: "terminal-a", cwd: folder } } });
  await assert.rejects(world.executor["checkWaitingTrust"](entry, request, codexHome), /workspace trust unconfirmed/u);
  assert.deepEqual(reads, [{ kind: "codex", workingDirectory: folder, checkOnly: true, readTrusted: true, codexHome }]);
  for (const unreadHome of ["", "relative-home"]) {
    client.enqueue("pane.get", { result: { pane: { terminal_id: "terminal-a", cwd: folder } } });
    await assert.rejects(world.executor["checkWaitingTrust"](entry, request, unreadHome), /Codex folders could not be read/u);
    assert.equal(reads.length, 1);
  }
  for (const { kind, flags } of [
    { kind: "codex", flags: ["--sandbox", "read-only", "--ask-for-approval", "on-request"] },
    { kind: "claude", flags: ["--permission-mode", "manual"] },
    { kind: "muse", flags: ["--permission-profile", ":ask-me"] },
  ] as const) {
    assert.deepEqual(world.executor["agentPermissionFlags"]({ ...request, payload: { ...request.payload, kind } }), flags);
  }
  assert.equal(world.executor["startEnvironment"](entry, request.payload).CAIRN_AGENT_KIND, undefined);
});

void test("waiting Windows Codex samples a busy shell again and keeps the busy refusal", async () => {
  const { client, entry, request, world } = waitingWindowsCodexProbe();
  for (let sample = 0; sample < 3; sample++) {
    client.enqueue("pane.process_info", { result: processInfoResult(startupChildProcessInfo()), afterAdmission: () => {
      if (sample === 2) world.clock.advance(5_000);
    } });
  }
  await assert.rejects(world.executor["checkWaitingTrust"](entry, request), { code: "busy", message: "Agent pane remained busy" });
  assert.equal(client.calls.filter(call => call.method === "pane.process_info").length, 3);
  assert.equal(client.calls.some(call => call.method === "pane.send_input"), false);
});

void test("waiting Windows Codex reports the version of an old Codex", async () => {
  const { client, entry, request, world } = waitingWindowsCodexProbe();
  const processInfo = { shell_pid: 4242, foreground_processes: [{ pid: 4242, name: "powershell.exe" }] };
  for (let sample = 0; sample < MAX_WINDOW_SAMPLES * 2 + 4; sample++) {
    client.enqueue("pane.process_info", { result: processInfoResult(processInfo) });
  }
  const oldVersion = "0.1.0";
  client.enqueue("pane.send_input", { result: {}, afterAdmission: () => {
    const path = /WriteAllText\('([^']+)'/u.exec(String(client.calls.find(call => call.method === "pane.send_input")?.params.text))?.[1] ?? assert.fail("Missing Windows version probe");
    writeFileSync(path, paneProbeFields("C:\\fixture\\codex.exe", "C:\\fixture", { status: "0", stdout: "codex-cli " + oldVersion }).join("\0"));
  } });
  await assert.rejects(world.executor["checkWaitingTrust"](entry, request), {
    reason: { code: "codex-version-mismatch", requiredVersion: MANAGED_CODEX_VERSION, found: oldVersion },
  });
});

void test("waiting Windows Codex keeps a cancelled version probe cancelled", async () => {
  const { client, entry, request, world } = waitingWindowsCodexProbe();
  client.enqueue("pane.process_info", { result: processInfoResult(startupChildProcessInfo()), afterAdmission: () => {
    entry.cancelled = true;
  } });
  await assert.rejects(world.executor["checkWaitingTrust"](entry, request), { code: "cancelled" });
  assert.equal(client.calls.some(call => call.method === "pane.send_input"), false);
});

function waitingWindowsCodexProbe() {
  const client = new FakeDaemonClient();
  const world = actionWorld(client, { ...sampledClock(), platform: "win32", isAdmittedLink: () => true });
  const cwd = "C:\\fixture";
  const request = actionRequest("agent.start", { paneId: "pane-a", name: "switch-new", kind: "codex",
    args: [], workingDirectory: cwd, waitingStart: { terminalId: "terminal-a" } }, "waiting-windows-probe");
  assert.ok(request.action === "agent.start");
  for (let sample = 0; sample < MAX_WINDOW_SAMPLES * 2 + 4; sample++) {
    client.enqueue("pane.get", { result: { pane: { terminal_id: "terminal-a", cwd } } });
  }
  const entry = { request, link: world.link, deadline: Deadline.after(CONNECTOR_TEST_HANG_CEILING_MS, world.clock.clock),
    abort: new AbortController() } as unknown as Parameters<ActionExecutor["checkWaitingTrust"]>[0];
  return { client, entry, request, world };
}

function queueWaitingHomeProbe(client: FakeDaemonClient, fields: () => string[], needed: boolean): void {
  if (!needed) return;
  client.enqueue("pane.process_info", { result: processInfoResult(shellAloneProcessInfo()) });
  client.enqueue("pane.send_input", { result: {}, afterAdmission: () => {
    const path = /'([^']+\/path)'/u.exec(String(client.calls.at(-1)?.params.text))?.[1] ?? assert.fail("Missing trust probe");
    writeFileSync(path, fields().join("\0"));
  } });
}

function queueWaitingCodexStart(client: FakeDaemonClient, pane: { terminal_id: string; cwd: string },
  fields: () => string[], hasHooks: boolean, repositoryMatched: boolean): void {
  client.enqueue("pane.get", { result: { pane } });
  if (hasHooks) for (let read = 0; read < 2; read++) client.enqueue("pane.get", { result: { pane } });
  queueWaitingHomeProbe(client, fields, repositoryMatched);
  client.enqueue("agent.list", { result: { agents: [] } });
  client.enqueue("pane.process_info", { result: processInfoResult(shellAloneProcessInfo()) });
  client.enqueue("pane.send_input", { result: { type: "ok" }, afterAdmission: () => {
    const marker = /'([^']+\/ready)'/u.exec(String(client.calls.at(-1)?.params.text))?.[1] ?? assert.fail("Missing setup marker");
    writeFileSync(marker, "");
  } });
  client.enqueue("pane.process_info", { result: processInfoResult(shellAloneProcessInfo()) });
  if (hasHooks) {
    client.enqueue("pane.process_info", { error: new Error("shell unreadable") });
    client.enqueue("pane.process_info", { result: processInfoResult(shellAloneProcessInfo()) });
    for (let probe = 0; probe < 2; probe++) client.enqueue("pane.send_input", { result: {}, afterAdmission: () => {
      const path = /'([^']+\/path)'/u.exec(String(client.calls.at(-1)?.params.text))?.[1] ?? assert.fail("Missing probe");
      writeFileSync(path, fields().join("\0"));
    } });
    client.enqueue("agent.start", { result: { agent: { pane_id: "pane-a", terminal_id: "terminal-a", session_id: "session" } } });
  } else client.enqueue("pane.send_input", { error: new HerdrDaemonResponseError("pane_not_found", "gone") });
}

function waitingHomeRefusedBeforeThread(cause: string, unread: string, mismatch: string, changed: boolean): boolean {
  return cause === unread || (cause === mismatch && !changed);
}

void test("waiting agent.start enforces the repository, workspace and hook checks through receive", {
  skip: process.platform === "win32", timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async context => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cairn-waiting-receive-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  await isolateProbeGit(context, root, "");
  const git = await gitHubFixture(root, context.signal);
  const repo = "example/worktree";
  assert.ok((await git(root, ["remote", "set-url", "origin", `https://${GITHUB_HOST}/${repo}.git`], context.signal)).ok);
  await writeGitRelayConfig(root, 51927);
  const connectorHome = join(root, "connector-codex");
  const otherHome = join(root, "other-codex");
  const unreadHome = join(root, "missing-codex");
  const linkedHome = join(root, "linked-codex");
  mkdirSync(connectorHome);
  mkdirSync(otherHome);
  symlinkSync(connectorHome, linkedHome, "dir");
  const homeMismatch = "Pane and connector use different Codex folders";
  const homeUnread = "Codex folders could not be read";
  for (const row of [
    { cause: "This folder holds another repository.", repo: "example/other", trust: "already-trusted" },
    { cause: "Codex workspace trust unconfirmed", repo, trust: "seeded" },
    { cause: "Codex hooks need review", repo, trust: "already-trusted" },
    { cause: "started", repo, trust: "already-trusted", hooks: "stable" },
    { cause: "started", repo, trust: "already-trusted", hooks: "stable", paneHome: linkedHome },
    { cause: homeMismatch, repo, trust: "already-trusted", paneHome: otherHome },
    { cause: homeUnread, repo, trust: "already-trusted", paneHome: unreadHome },
    { cause: homeUnread, repo, trust: "already-trusted", threadHome: unreadHome },
    { cause: homeUnread, repo, trust: "already-trusted", threadHome: unreadHome, paneHome: unreadHome },
    { cause: homeMismatch, repo, trust: "already-trusted", hooks: "stable", laterHome: otherHome },
    { cause: "Codex workspace trust unconfirmed", repo, trust: "already-trusted", hooks: "stable", laterHome: linkedHome, laterUntrusted: true },
    { cause: "changed", repo, trust: "already-trusted", hooks: "changed" },
  ] as const) {
    const client = new FakeDaemonClient();
    let hookReads = 0;
    let homeReads = 0;
    let threadStarts = 0;
    const threadHome = "threadHome" in row ? row.threadHome : connectorHome;
    const paneHome = "paneHome" in row ? row.paneHome : connectorHome;
    const fields = () => paneProbeFields(process.execPath, root, {
      cliHome: homeReads++ > 0 && "laterHome" in row ? row.laterHome : paneHome,
    });
    const hookHomes: string[] = [];
    const trustReads: Parameters<NonNullable<ActionExecutorOptions["seedTrust"]>>[0][] = [];
    const pane = { terminal_id: "terminal-a", cwd: root };
    queueWaitingCodexStart(client, pane, fields, "hooks" in row, row.repo === repo);
    const diagnostics: string[] = [];
    const unexpected = () => assert.fail("Unexpected provider operation");
    const world = actionWorld(client, { platform: "linux", codexThread: { codexThreadHome: threadHome }, diagnostics,
      identities: { herdrSession: "default", read: () => Promise.resolve({ kind: "ok", records: [] }),
        record: () => Promise.resolve({ kind: "recorded" }), forget: () => Promise.resolve(true),
        openCodexThread: () => {
          threadStarts++;
          return Promise.resolve({ threadId: "22222222-2222-4222-8222-222222222222", reap: () => Promise.resolve() });
        },
        archiveCodexThread: () => Promise.resolve(), relaunch: unexpected, newClaudeSessionId: unexpected, openMuseSession: unexpected,
        ...("hooks" in row ? { codexHookTrust: input => {
          hookHomes.push(input.environment.CODEX_HOME);
          return Promise.resolve({ reviewNotNeeded: true, flags: row.hooks === "changed" && hookReads++ > 0 ? [] : pluginSwitchOff, message: "checked" });
        } } : {}) },
      workspaceTrust: { seedTrust: input => {
        trustReads.push(input);
        return Promise.resolve("laterUntrusted" in row && input.codexHome === linkedHome ? "failed" : row.trust);
      } },
      githubLane: { githubLaneCommands: root, supportsStartRefusalCause: () => true } });
    world.executor.receive(actionRequest("agent.start", { paneId: "pane-a", name: "switch-ready",
      kind: "codex", cairnAgentId: "11111111-1111-4111-8111-111111111111", permissionMode: "default", args: [], workingDirectory: root, expectedRepository: row.repo,
      waitingStart: { terminalId: "terminal-a" } }, "waiting-receive"), world.link);
    await until(() => replies(world.link).length === 1, context.signal);
    const refusedHomeBeforeThread = waitingHomeRefusedBeforeThread(row.cause, homeUnread, homeMismatch, "laterHome" in row);
    assert.equal(threadStarts, Number(!refusedHomeBeforeThread && row.repo === repo && row.trust === "already-trusted"),
      JSON.stringify({ row, diagnostics, calls: client.calls.map(call => call.method) }));
    assert.equal(trustReads.length > 0, row.repo === repo && !refusedHomeBeforeThread);
    assert.ok(trustReads.every(input => input.checkOnly === true && input.readTrusted === true && input.workingDirectory === root));
    assert.deepEqual(trustReads.map(input => input.codexHome), Array.from({ length: trustReads.length }, (_, index) =>
      index > 0 && "laterHome" in row ? row.laterHome : paneHome));
    if ("laterUntrusted" in row) assert.equal(trustReads.length, 2);
    assert.deepEqual(hookHomes, "hooks" in row && !("laterHome" in row)
      ? Array.from({ length: trustReads.length - 1 }, () => paneHome) : []);
    if (row.cause === "started") {
      assert.equal(replies(world.link)[0]?.outcome, "ok", JSON.stringify(diagnostics));
      assert.deepEqual(client.calls.find(call => call.method === "agent.start")?.params.args,
        ["resume", "22222222-2222-4222-8222-222222222222", "-c", "check_for_update_on_startup=false", "-c", "features.plugins=false",
        "--sandbox", "read-only", "--ask-for-approval", "on-request", "-c", "allow_login_shell=false", ...pluginSwitchOff]);
    } else assert.deepEqual(refusalReason(world.link), { code: "launch-precondition-failed", cause: row.cause === "changed" ? "Codex hooks need review" : row.cause }, JSON.stringify({ diagnostics, calls: client.calls.map(call => call.method) }));
    assert.equal(client.calls.some(call => call.method === "agent.start" && call.written), row.cause === "started");
  }
});

void test("a PowerShell fallback whose winner is codex.exe passes the flag and the plugin switch-off", async context => {
  for (const winner of ["codex.exe", "CODEX.EXE"]) {
    const { args, decision, diagnostics } = await windowsFallbackHookTrust(context, winner);
    assert.deepEqual(args, ["--search", ...decision], diagnostics.join("\n"));
  }
});

void test("a PowerShell fallback whose winner is codex.ps1 keeps the prompt and names the shim", async context => {
  const { args, diagnostics } = await windowsFallbackHookTrust(context, "codex.ps1");
  assert.deepEqual(args, ["--search"]);
  assert.ok(diagnostics.includes("Codex hook trust: no flag, the script shim codex.ps1 may strip the plugin hook switch-off quotes"), diagnostics.join("\n"));
});

void test("a PowerShell fallback whose winner has another ending keeps the prompt", async context => {
  for (const winner of ["codex.cmd", "codex", "codex.exe.ps1"]) {
    const { args, diagnostics } = await windowsFallbackHookTrust(context, winner);
    assert.deepEqual(args, ["--search"], diagnostics.join("\n"));
  }
});

const nativeGitHubPane = { skip: process.platform !== "win32", timeout: CONNECTOR_TEST_HANG_CEILING_MS };

/** A fake clock that steps itself through shell samples, so a wait for an idle shell needs no hand stepping. */
function sampledClock(): Readonly<{ clock: FakeClock; timer: ActionTimer }> {
  const clock = new FakeClock();
  return { clock, timer: (callback, delayMs) => {
    const cancel = clock.timer(callback, delayMs);
    if (delayMs > 50 && delayMs <= READINESS_SAMPLE_INTERVAL_MS) {
      setImmediate(() => { clock.advance(delayMs); clock.runDueTimers(); });
    }
    return cancel;
  } };
}

function windowsGitHubStart(directory: string, shell: string, shellPid = 4242,
  read?: NonNullable<ActionExecutorOptions["processTable"]>["read"], cwd?: string, budgetMs = MAX_BUDGET_MILLISECONDS, refusalCause = false,
  diagnostics: string[] = []) {
  const client = new FakeDaemonClient();
  const process = { shell_pid: shellPid, foreground_processes: [{ pid: shellPid, name: shell }] };
  for (const reading of [process, process]) client.enqueue("pane.process_info", { result: processInfoResult(reading) });
  const pane = { pane_id: "pane-a", terminal_id: "term-a", session_id: "session-a" };
  for (const reading of [pane, pane]) client.enqueue("pane.get", { result: { pane: reading } });
  client.enqueue("pane.send_input", { deferAdmission: true });
  client.enqueue("agent.start", { result: { agent: pane } });
  client.enqueue("agent.list", { result: { agents: [] } });
  // A POSIX start waits for its shell after the setup line; these are more readings than that wait takes.
  for (let sample = 0; shell === "-zsh" && sample <= MAX_WINDOW_SAMPLES; sample++) {
    client.enqueue("pane.process_info", { result: processInfoResult({ ...process, foreground_process_group_id: shellPid }) });
    client.enqueue("pane.get", { result: { pane } });
  }
  const world = actionWorld(client, { ...(shell === "-zsh" ? sampledClock() : {}), platform: shell === "-zsh" ? "darwin" : "win32", diagnostics, maxBudgetMilliseconds: Math.max(MAX_BUDGET_MILLISECONDS, budgetMs), sessionLister: {
    list: () => assert.fail("Unexpected session list"), find: () => Promise.resolve(true),
  }, identities: {
    herdrSession: "default", read: () => Promise.resolve({ kind: "unreadable", reason: "fixture" }),
    record: () => assert.fail("Unexpected record"), relaunch: () => assert.fail("Unexpected relaunch"), forget: () => assert.fail("Unexpected forget"),
    newClaudeSessionId: () => assert.fail("Unexpected session ID"), openCodexThread: () => assert.fail("Unexpected Codex thread"),
    openMuseSession: () => assert.fail("Unexpected Muse session"), archiveCodexThread: () => Promise.resolve(),
  }, githubLane: { githubLaneCommands: directory, supportsStartRefusalCause: () => refusalCause,
    processTable: { platform: "windows", identityPlatform: "windows", maxBufferBytes: 4 * 1024 * 1024,
      read: read ?? (() => Promise.resolve({ kind: "ok", durationMs: 0, rows: [
        { kind: "valid", pid: shellPid, parentPid: 100, basename: shell, startedAtMs: 1, state: undefined },
      ] })),
    },
  } });
  world.executor.receive(actionRequest("agent.start", { paneId: "pane-a", name: "lane", kind: "claude", args: [],
    ...(cwd === undefined ? {} : { workingDirectory: cwd, resumeSessionId: "11111111-1111-4111-8111-111111111111" }),
  }, "github-fallback", budgetMs), world.link);
  return world;
}

async function proveWindowsGitHubStart(shell: string, context: TestContext, folder = true) {
  const root = mkdtempSync(join(tmpdir(), "cairn-gh-pane-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, "private bin");
  mkdirSync(directory);
  await Promise.all(["gh.exe", "git.exe"].map(tool => copyFile(process.execPath, join(directory, tool))));
  const overrides = ["GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0", "GIT_ASKPASS", "SSH_ASKPASS",
    "SSH_ASKPASS_REQUIRE", "GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"];
  const env: NodeJS.ProcessEnv = { ...await isolatedGitCredentials(root), ...Object.fromEntries(overrides.map(name => [name, "fixture"])), CLAUDE_CODE_AUTO_COMPACT_WINDOW: "650000" };
  const world = windowsGitHubStart(directory, shell, undefined, undefined, folder ? root : undefined);
  const input = () => world.client.calls.find(call => call.method === "pane.send_input");
  await until(() => input() !== undefined || replies(world.link).length > 0);
  const call = input() ?? assert.fail(`${shell}: the Windows fallback did not send a shell setup command`);
  call.admit();
  await until(() => call.written || replies(world.link).length > 0, context.signal);
  assert.equal(call.written, true);
  const text = String(call.params.text);
  if (shell === "cmd.exe") {
    writeFileSync(join(root, "driver.cmd"), [`@call ${text} || exit /b 1`, ...(folder ? [...overrides.map(name => `@if defined ${name} exit /b 1`),
      "@gh --version", "@git --version"] : []), "@echo %CAIRN_AGENT_KIND% %CLAUDE_CODE_AUTO_COMPACT_WINDOW%", ""].join("\r\n"));
    const result = await systemGitRunner(env, join(env.SystemRoot!, "System32", "cmd.exe"))(root, ["/d", "/c", "driver.cmd"], context.signal);
    assert.ok(result.ok);
    const lines = result.stdout.toString().trim().split(/\r?\n/u);
    assert.deepEqual(folder ? lines : lines.slice(-1), [...(folder ? [process.version, process.version] : []), "lane"]);
  } else {
    const fixture = Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)
      .map(([key, value]) => `[Environment]::SetEnvironmentVariable(${quote(key)}, ${quote(value)}, 'Process')`).join("\n");
    const cleared = overrides.map(name => `!$env:${name}`).join(" -and ");
    const result = await runScript(undefined, "windows-github-fallback-test", `${fixture}\n${text}\nEmit @{ gh = (gh --version); git = (git --version); clean = (${cleared}); kind = $env:CAIRN_AGENT_KIND; window = $env:CLAUDE_CODE_AUTO_COMPACT_WINDOW }`);
    const answer: Record<string, unknown> = "answer" in result && typeof result.answer === "object" && result.answer !== null
      ? { ...result.answer } : assert.fail(JSON.stringify(result));
    const placement = { kind: "lane", window: null };
    if (folder) assert.deepEqual(answer, { gh: process.version, git: process.version, clean: true, ...placement });
    else assert.deepEqual({ kind: answer.kind, window: answer.window }, placement);
  }
  call.complete({});
  await until(() => replies(world.link).length > 0);
  assert.equal(replies(world.link)[0]?.outcome, "ok");
  assert.ok(world.client.calls.find(item => item.method === "agent.start")?.written);
}

void test("native Windows fallback reaches the private GitHub commands and the start's environment in both shells, with and without a working folder", nativeGitHubPane, async context => {
  const outcomes = await Promise.allSettled(["powershell.exe", "cmd.exe"].flatMap(shell => [true, false].map(folder => proveWindowsGitHubStart(shell, context, folder))));
  assert.deepEqual(outcomes.flatMap(result => result.status === "rejected" ? [String(result.reason)] : []), []);
});

void test("native Windows fallback refuses pane input while the shell has a child", nativeGitHubPane, async context => {
  const childReady = Promise.withResolvers<number>();
  const release = Promise.withResolvers<void>();
  const server = createServer(socket => {
    socket.once("data", reading => {
      childReady.resolve(Number(reading.toString()));
      void release.promise.then(() => socket.end());
    });
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  const driver = `const socket=require('node:net').connect(${portOf(server)},'127.0.0.1',()=>socket.write(String(process.ppid)));socket.resume();`;
  const shell = runScript(undefined, "github-fallback-busy-test", `& ${quote(process.execPath)} -e ${quote(driver)}\nEmit @{ finished = $true }`);
  try {
    const shellPid = await Promise.race([childReady.promise, shell.then(() => assert.fail("The fixture shell exited before its child connected"))]);
    assert.ok(Number.isSafeInteger(shellPid) && shellPid > 0);
    await withSharedPowerShell(async () => {
      let sawChild = false;
      const world = windowsGitHubStart("C:\\private bin", "powershell.exe", shellPid, async () => {
        const processTable = await readWindowsProcessTable(CONNECTOR_TEST_HANG_CEILING_MS, 4 * 1024 * 1024, context.signal);
        sawChild = processTable.kind === "ok" && processTable.rows.some(row => row.parentPid === shellPid && row.basename === "node.exe");
        return processTable;
      });
      const input = () => world.client.calls.find(call => call.method === "pane.send_input");
      await until(() => input() !== undefined || replies(world.link).length > 0, context.signal);
      const call = input() ?? assert.fail("The guard ran before the pane input socket connected");
      assert.equal(sawChild, false);
      call.admit();
      await until(() => call.written || replies(world.link).length > 0, context.signal);
      assert.equal(call.written, false);
      assert.deepEqual(replyReason(replies(world.link)[0]), { code: "busy" });
      assert.equal(sawChild, true, "The live process table did not show the child");
    });
  } finally {
    release.resolve();
    const result = await shell;
    await new Promise<void>(resolve => server.close(() => resolve()));
    assert.deepEqual("answer" in result ? result.answer : result, { finished: true });
  }
});

for (const [system, shell, scenario] of [
  ["Windows", "powershell.exe", "confirms after 4 s"], ["Windows", "powershell.exe", "never confirms"],
  ["macOS", "-zsh", "confirms after 4 s"], ["macOS", "-zsh", "never confirms"],
] as const) {
  void test(`a ${system} GitHub shell that ${scenario} is waited for, then refused only when silent`, { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async context => {
    const diagnostics: string[] = [];
    const world = windowsGitHubStart("C:\\private bin", shell, undefined, undefined, undefined, 60_000, true, diagnostics);
    const setupLines = () => diagnostics.filter(line => /setup (confirmed|refused)/u.test(line));
    const input = () => world.client.calls.find(call => call.method === "pane.send_input");
    await until(() => input() !== undefined || replies(world.link).length > 0, context.signal);
    const call = input() ?? assert.fail("No shell setup was sent");
    call.admit();
    await until(() => call.written, context.signal);
    const ready = /(?:WriteAllText\(|: > )'([^']+ready)'/u.exec(String(call.params.text))?.[1] ?? assert.fail("Missing ready marker");
    context.after(() => rmSync(dirname(ready), { recursive: true, force: true }));
    // Time spent before the marker wait starts, which the logged total must include.
    world.clock.advance(1_000);
    call.complete({});
    // The executor registers each poll timer only after a real stat settles. Take the next 50 ms step once it has
    // parked on that timer, and stop when it answers, so fake time never outruns the executor.
    const stepUntilReply = async (limitMs = Infinity) => {
      for (let elapsed = 0; elapsed < limitMs; elapsed += 50) {
        await until(() => replies(world.link).length > 0 || world.clock.hasTimerWithin(50), context.signal);
        if (replies(world.link).length > 0) return;
        world.clock.advance(50);
        world.clock.runDueTimers();
      }
    };
    if (scenario === "confirms after 4 s") {
      await stepUntilReply(4_000);
      assert.equal(replies(world.link).length, 0, "The start was refused before the shell could confirm");
      writeFileSync(ready, "");
    }
    await stepUntilReply();
    if (scenario === "confirms after 4 s") {
      assert.equal(replies(world.link)[0]?.outcome, "ok");
      // The logged time is the setup's own; a POSIX start then waits for a quiet shell.
      const settled = system === "macOS" ? READINESS_SAMPLE_INTERVAL_MS : 0;
      const logged = Number(/^GitHub lane shell setup confirmed after (\d+) ms$/u.exec(setupLines().join())?.[1]);
      return assert.ok(logged >= 5_000 && logged <= world.clock.nowMs - settled, `${setupLines().join()}; done at ${world.clock.nowMs}`);
    }
    assert.deepEqual(setupLines(), [`GitHub lane shell setup refused after ${world.clock.nowMs} ms: GitHub lane shell did not confirm setup.`]);
    assert.partialDeepStrictEqual(parseConnectorFrame(world.link.frames[0]!),
      { outcome: "refused", reason: { code: "daemon-refused", cause: "GitHub lane shell did not confirm setup." } });
    assert.ok(world.clock.nowMs >= GITHUB_LANE_SHELL_CEILING_MS, `Refused after ${world.clock.nowMs} ms`);
    assert.equal(existsSync(dirname(ready)), true, "A late marker write would land on a missing folder");
  });
}

void test("a failed shell setup send logs the client's error code or the error's name, never its message", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async context => {
  for (const [failure, logged] of [
    [new HerdrDaemonClientError("deadline-exceeded", "private detail"), "deadline-exceeded"],
    [new TypeError("private detail"), "TypeError"],
  ] as const) {
    const diagnostics: string[] = [];
    const world = windowsGitHubStart("C:\\private bin", "-zsh", undefined, undefined, undefined, 60_000, true, diagnostics);
    const input = () => world.client.calls.find(call => call.method === "pane.send_input");
    await until(() => input() !== undefined || replies(world.link).length > 0, context.signal);
    (input() ?? assert.fail("No shell setup was sent")).fail(failure);
    await until(() => replies(world.link).length > 0, context.signal);
    assert.deepEqual(diagnostics.filter(line => line.startsWith("GitHub lane shell setup refused")),
      [`GitHub lane shell setup refused after ${world.clock.nowMs} ms: Could not send GitHub lane shell setup. (${logged})`]);
  }
});

void test("Windows lane writes refuse when GitHub readiness drops before admission", async context => {
  const cause = "GitHub lane commands unavailable.";
  for (const action of ["workspace.create", "agent.start"] as const) {
    let ready = true;
    const client = new FakeDaemonClient();
    client.enqueue(action, { deferAdmission: true, beforeAdmission: () => { ready = false; } });
    const diagnostics: string[] = [];
    const world = actionWorld(client, { platform: "win32", diagnostics, githubLane: { githubLaneReady: () => ready, supportsStartRefusalCause: () => true } });
    const payload = action === "workspace.create" ? { workingDirectory: tmpdir(), label: "lane" }
      : { paneId: "pane-a", name: "lane", kind: "claude", args: [] };
    world.executor.receive(actionRequest(action, payload, action), world.link);
    await until(() => client.calls.length > 0 || replies(world.link).length > 0, context.signal);
    const call = client.calls.at(-1);
    assert.equal(call?.method, action);
    call?.admit();
    assert.equal(call?.written, false, action);
    await until(() => replies(world.link).length > 0, context.signal);
    assert.partialDeepStrictEqual(parseConnectorFrame(world.link.frames[0]!), { outcome: "refused", reason: { code: "daemon-refused", ...(action === "agent.start" ? { cause } : {}) } });
    if (action === "agent.start") assert.deepEqual(diagnostics, [`agent.start refused: ${JSON.stringify({ code: "daemon-refused", cause })}`]);
  }
});

void test("a Windows start resets a terminal an ended agent left before it types its own line", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async context => {
  const reset = { code: "daemon-refused", cause: "Could not reset the pane's terminal." };
  const left = 0x200, prompt = 0x1e4;
  for (const [scenario, modes, typed, refusal] of [
    ["left", [left, left, prompt], ["pane.send_text", "pane.send_input"], undefined],
    ["healthy", [prompt], ["pane.send_input"], undefined],
    ["unread once", [undefined, left, left, prompt], ["pane.send_text", "pane.send_input"], undefined],
    ["unread twice", [undefined, undefined], ["pane.send_input"], undefined],
    ["a command began while the processes were read", [left], ["pane.send_text"], { code: "busy" }],
    ["left with a program in front", [left], ["pane.send_text"], { code: "busy" }],
    ["not reset", [left], ["pane.send_text"], reset],
  ] as const) {
    const client = new FakeDaemonClient();
    const shell = { shell_pid: 4242, foreground_processes: [{ pid: 4242, name: "powershell.exe" }] };
    const pane = { pane_id: "pane-a", terminal_id: "term-a" };
    for (let sample = 0; sample < 400; sample++) {
      client.enqueue("pane.process_info", { result: processInfoResult(shell) });
      client.enqueue("pane.get", { result: { pane } });
    }
    client.enqueue("pane.send_text", { deferAdmission: true });
    client.enqueue("pane.send_input", { deferAdmission: true });
    const child = scenario === "left with a program in front";
    const refusedBeforeTyping = refusal?.code === "busy";
    let read = 0;
    let tableRead = false;
    const rows = [4242, ...(child ? [4243] : [])].map(pid => ({
      kind: "valid" as const, pid, parentPid: pid === 4242 ? 100 : 4242, basename: pid === 4242 ? "powershell.exe" : "node.exe", startedAtMs: 1, state: undefined,
    }));
    const diagnostics: string[] = [];
    const world = actionWorld(client, { platform: "win32", maxBudgetMilliseconds: 60_000, diagnostics, githubLane: {
      githubLaneCommands: tmpdir(), supportsStartRefusalCause: () => true,
      terminalReset: { readMode: () => Promise.resolve(scenario === "a command began while the processes were read" && tableRead
        ? 0x208 : modes[Math.min(read++, modes.length - 1)]) },
      processTable: { platform: "windows", identityPlatform: "windows", maxBufferBytes: 1024,
        read: () => { tableRead = true; return Promise.resolve({ kind: "ok", durationMs: 0, rows }); } },
    } });
    world.executor.receive(actionRequest("agent.start", { paneId: "pane-a", name: "lane", kind: "claude", args: [] }, "left-terminal", 60_000), world.link);
    const writes = () => client.calls.filter(call => call.method === "pane.send_text" || call.method === "pane.send_input");
    const stepUntil = async (done: () => boolean) => {
      while (!done() && replies(world.link).length === 0) {
        await until(() => done() || replies(world.link).length > 0 || world.clock.hasTimerWithin(50), context.signal);
        if (!done() && replies(world.link).length === 0) { world.clock.advance(50); world.clock.runDueTimers(); }
      }
    };
    for (const [index, method] of typed.entries()) {
      await stepUntil(() => writes().length > index);
      const call = writes()[index] ?? assert.fail(`${scenario}: ${method} was not sent`);
      assert.equal(call.method, method, scenario);
      call.admit();
      // The last look before a write refuses it, so nothing reaches the pane.
      if (refusedBeforeTyping) {
        await stepUntil(() => call.written);
        assert.equal(call.written, false, scenario);
        continue;
      }
      await until(() => call.written, context.signal);
      if (method === "pane.send_input") call.fail(new TypeError("end of the case"));
      else {
        const line = String(call.params.text);
        assert.ok(line.startsWith("\u0003\u0003") && line.endsWith("\r") && line.includes("SetConsoleMode") && line.includes("[?2004l"), line);
        call.complete({});
      }
    }
    await stepUntil(() => false);
    assert.deepEqual(writes().map(call => call.method), typed, scenario);
    if (refusal !== undefined) assert.partialDeepStrictEqual(parseConnectorFrame(world.link.frames[0]!), { outcome: "refused", reason: refusal }, scenario);
    assert.equal(diagnostics.includes("Reset the terminal an ended agent left in pane pane-a"), scenario === "left" || scenario === "unread once", scenario);
  }
});

// An unmarked start carries its environment only in the GitHub lane setup write, so a start without the commands never launches.
void test("a connector without GitHub lane commands launches no agent", async context => {
  assert.throws(() => windowsGitHubSetupFailure(undefined, () => undefined)(new Error("install failed")), /install failed/u);
  const client = new FakeDaemonClient();
  const diagnostics: string[] = [];
  const world = actionWorld(client, { platform: "win32", diagnostics, githubLane: {
    githubLaneReady: windowsGitHubLaneReadiness(windowsGitHubSetupFailure(() => true, () => undefined)(new Error("install failed")), () => true),
    supportsStartRefusalCause: () => true,
  } });
  world.executor.receive(actionRequest("agent.start", { paneId: "pane-a", name: "lane", kind: "claude", args: [] }, "no-github"), world.link);
  await until(() => replies(world.link).length > 0, context.signal);
  assert.partialDeepStrictEqual(parseConnectorFrame(world.link.frames[0]!),
    { outcome: "refused", reason: { code: "daemon-refused", cause: "GitHub lane commands unavailable." } });
  assert.deepEqual(client.calls.map(call => call.method), []);
  assert.deepEqual(diagnostics.filter(line => line.startsWith("GitHub lane shell setup")), []);
});

void test("reserved busy retries only with proof and seals known exhaustion before replying", async context => {
  for (const scenario of ["lost reply", "wrong reply ID", "busy exhausted", "cutoff crossed at commit", "queued fence raise", "stale before backoff"] as const) {
    const root = mkdtempSync(join(tmpdir(), "cairn-busy-retry-"));
    const store = new StartAttempts(root, NODE_ID);
    context.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
    const attempt = { id: "attempt", terminalId: "terminal-a" };
    const bound = { paneId: "pane-a", terminalId: attempt.terminalId, workspaceId: "workspace-a" };
    store.consumeCreate(attempt.id, DAEMON_GENERATION);
    store.bind(attempt.id, DAEMON_GENERATION, bound);
    const client = new FakeDaemonClient();
    const world = actionWorld(client, { platform: "darwin", startAttempts: store,
      isAdmittedLink: () => true });
    const acknowledgements: number[] = [];
    const fence = new ConnectorFence({ outstanding: world.executor.fenceOutstandingSet, currentLink: () => world.link,
      legId: () => "busy-retry-leg", sendAck: frame => { acknowledgements.push(frame.fence); return true; } });
    world.executor.setFence(fence);
    fence.daemonGenerationChanged(DAEMON_GENERATION);
    const raise = (value: number) => fence.fenceReceived(world.link, { type: "connector.fence", nodeId: NODE_ID, fence: value });
    raise(3);
    if (scenario === "cutoff crossed at commit") {
      const original = store.rearmFallbackWrite.bind(store);
      store.rearmFallbackWrite = (write, expired) => {
        const verdict = original(write, expired);
        world.clock.advance(60_000);
        return verdict;
      };
    }
    const busy = new HerdrDaemonResponseError("agent_pane_busy", "pane busy");
    const ambiguous = ambiguousRetryError(scenario);
    const writes = scenario === "busy exhausted" ? 4 : 2;
    const scripts = ambiguous === undefined ? writes : writes + 1;
    enqueueBusyRetry(client, fence, attempt.terminalId, scenario, scripts, busy, ambiguous);
    const request = actionRequest("agent.start", { paneId: bound.paneId, name: "lane", kind: "claude", args: [], attempt }, "busy-retry");
    world.executor.receive(request, world.link);
    await flushActionWork();
    if (scenario === "stale before backoff" || scenario === "queued fence raise") {
      await assertBusyFenceRefusal(world, store, attempt.id, busy, scenario, raise, acknowledgements);
      continue;
    }
    assert.equal(replies(world.link).length, 0, scenario);
    assert.equal(store.inventoryReason(), "start-unconfirmed", scenario);
    world.executor.receive(request, world.link);
    for (let index = 1; index < scripts; index++) {
      world.clock.advance(READINESS_SAMPLE_INTERVAL_MS);
      world.clock.runDueTimers();
      await flushActionWork();
    }
    assertBusyRetryResult(world, store, attempt.id, bound, scenario === "cutoff crossed at commit" ? 1 : writes, ambiguous !== undefined);
  }
});

void test("a fallback refusal write failure logs its redacted cause and keeps the wire refusal internal", async context => {
  const root = mkdtempSync(join(tmpdir(), "cairn-busy-seal-"));
  const store = new StartAttempts(root, NODE_ID);
  context.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const attempt = { id: "attempt", terminalId: "terminal-a" };
  const pane = { paneId: "pane-a", terminalId: attempt.terminalId, workspaceId: "workspace-a" };
  store.consumeCreate(attempt.id, DAEMON_GENERATION);
  store.bind(attempt.id, DAEMON_GENERATION, pane);
  store.sealFallbackWrite = () => { throw Object.assign(new Error("SQLITE_BUSY secret-val"), { code: "ERR_SQLITE_ERROR" }); };
  const client = new FakeDaemonClient();
  const diagnosticCalls: [message: string, error?: unknown][] = [];
  const world = actionWorld(client, { startAttempts: store, isAdmittedLink: () => true, diagnosticCalls,
    fence: { admit: () => ({ kind: "ok" }), outstandingChanged() {} } });
  const busy = new HerdrDaemonResponseError("agent_pane_busy", "pane busy");
  for (let index = 0; index < 4; index++) {
    client.enqueue("pane.get", { result: { pane: { terminal_id: attempt.terminalId } } });
    client.enqueue("agent.start", { error: busy });
  }

  world.executor.receive(actionRequest("agent.start", { paneId: pane.paneId, name: "lane", kind: "claude", args: [], attempt }, "seal-failure"), world.link);
  await flushActionWork();
  for (let index = 1; index < 4; index++) {
    world.clock.advance(READINESS_SAMPLE_INTERVAL_MS);
    world.clock.runDueTimers();
    await flushActionWork();
  }

  assert.partialDeepStrictEqual(replies(world.link)[0], { outcome: "refused", reason: { code: "internal" } });
  assert.doesNotMatch(world.link.frames.join("\n"), /ERR_SQLITE_ERROR|secret-val/u);
  assert.deepEqual(diagnosticCalls.filter(([line]) => line.startsWith("agent.start settled ")), [
    ["agent.start settled request=seal-failure sent=false outcome=refused:internal cause=Error code=ERR_SQLITE_ERROR"],
  ]);
  assert.doesNotMatch(inspect(diagnosticCalls), /secret-val/u);
});

function ambiguousRetryError(scenario: string): Error | undefined {
  if (scenario === "lost reply") return new Error("reply lost");
  if (scenario === "wrong reply ID") return new HerdrDaemonClientError("malformed-response", "Herdr reply id did not match");
  return undefined;
}

function enqueueBusyRetry(client: FakeDaemonClient, fence: ConnectorFence, terminalId: string, scenario: string,
  scripts: number, busy: Error, ambiguous: Error | undefined) {
  for (let index = 0; index < scripts; index++) {
    client.enqueue("pane.get", { result: { pane: { terminal_id: terminalId } } });
    client.enqueue("agent.start", index === 0 && scenario === "queued fence raise" ? {}
      : { error: index === 1 ? ambiguous ?? busy : busy, afterAdmission: () => {
        if (scenario === "stale before backoff") fence.admit = () => ({ kind: "stale-fence" });
      } });
  }
}

async function assertBusyFenceRefusal(world: ActionWorld, store: StartAttempts, attemptId: string, busy: Error,
  scenario: "stale before backoff" | "queued fence raise", raise: (value: number) => void, acknowledgements: number[]) {
  if (scenario === "queued fence raise") {
    raise(4);
    assert.deepEqual(acknowledgements, [3]);
    world.client.calls.find(call => call.method === "agent.start")!.fail(busy);
    await flushActionWork();
    assert.deepEqual(acknowledgements, [3, 4]);
  }
  assert.deepEqual(replyReason(replies(world.link)[0]), { code: "stale-fence" });
  assert.equal(world.clock.nowMs, 0);
  assert.equal(world.client.calls.filter(call => call.method === "agent.start").length, 1);
  assert.partialDeepStrictEqual(store.read(attemptId, false, DAEMON_GENERATION), { start: "consumed" });
}

function assertBusyRetryResult(world: ActionWorld, store: StartAttempts, attemptId: string,
  bound: { paneId: string; terminalId: string; workspaceId: string }, writes: number, ambiguous: boolean) {
  const reply = replies(world.link)[0];
  const starts = world.client.calls.filter(call => call.method === "agent.start");
  assert.equal(starts[1]?.deadlineAt(), MAX_BUDGET_MILLISECONDS - 250);
  const read = store.read(attemptId, false, DAEMON_GENERATION);
  assert.equal(starts.filter(call => call.written).length, writes);
  if (ambiguous) {
    assert.equal(reply?.outcome, "unknown");
    assert.partialDeepStrictEqual(read, { kind: "bound", start: "consumed" });
    assert.equal(store.inventoryReason(), "start-unconfirmed");
  } else {
    assert.equal(reply?.outcome, "refused");
    assert.deepEqual(replyReason(reply), { code: "busy" });
    assert.deepEqual(read, { kind: "bound", pane: bound, start: "revoked", refusal: "busy" });
    assert.deepEqual(store.launchSettlement(attemptId), { kind: "no-write", attemptId });
    assert.equal(store.inventoryReason(), "coverage-unproven");
  }
}

void test("a pane close sent as soon as a busy retry is refused reaches herdr", async context => {
  const root = mkdtempSync(join(tmpdir(), "cairn-busy-close-"));
  const store = new StartAttempts(root, NODE_ID);
  context.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const attempt = { id: "attempt", terminalId: "terminal-a" };
  const pane = { paneId: "pane-a", terminalId: attempt.terminalId, workspaceId: "workspace-a" };
  store.consumeCreate(attempt.id, DAEMON_GENERATION);
  store.bind(attempt.id, DAEMON_GENERATION, pane);
  const client = new FakeDaemonClient();
  for (let index = 0; index < 2; index++) client.enqueue("pane.get", { result: { pane: { terminal_id: attempt.terminalId } } });
  client.enqueue("agent.start", { error: new HerdrDaemonResponseError("agent_pane_busy", "pane busy") });
  client.enqueue("agent.start", { result: { agent: {} } });
  client.enqueue("pane.close", { result: { type: "ok" } });
  const world = actionWorld(client, { startAttempts: store, isAdmittedLink: () => true,
    fence: { admit: () => ({ kind: "ok" }), outstandingChanged() {} } });
  const send = world.link.send.bind(world.link);
  Object.assign(world.link, { send: (text: string) => {
    send(text);
    const reply = JSON.parse(text) as ConnectorActionReplyFrame;
    if (reply.requestId !== "start") return;
    assert.deepEqual(store.launchSettlement(attempt.id), { kind: "no-write", attemptId: attempt.id });
    world.executor.receive(actionRequest("pane.close", { paneId: pane.paneId }, "close"), world.link);
  } });
  world.executor.receive(actionRequest("agent.start", { paneId: pane.paneId, kind: "claude", name: "lane", args: [], attempt }, "start"), world.link);
  await flushActionWork();
  assert.equal(store.holdSource("move"), true);
  world.clock.advance(READINESS_SAMPLE_INTERVAL_MS);
  world.clock.runDueTimers();
  await flushActionWork();
  assert.deepEqual(replyReason(replies(world.link)[0]), { code: "source-held" });
  assert.equal(replies(world.link).find(reply => reply.requestId === "close")?.outcome, "ok");
  world.executor.receive(actionRequest("agent.start.attempt", { attemptId: attempt.id, revoke: true }, "legacy-recovery"), world.link);
  await flushActionWork();
  const recovery = replies(world.link).find(reply => reply.requestId === "legacy-recovery");
  assert.equal(recovery?.outcome, "ok");
  const outcome = recovery.result as { start: string; settlement?: { kind: string; attemptId: string } };
  const oldSidecarWouldClose = outcome.settlement?.kind === "no-write" && outcome.settlement.attemptId === attempt.id
    || outcome.start === "revoked";
  if (oldSidecarWouldClose) {
    client.enqueue("pane.close", { result: { type: "ok" } });
    world.executor.receive(actionRequest("pane.close", { paneId: pane.paneId }, "legacy-close"), world.link);
  }
  await flushActionWork();
  assert.equal(client.calls.filter(call => call.method === "pane.close" && call.written).length, 1,
    "only the explicit close reaches herdr, not legacy cleanup");
  assert.deepEqual(store.launchSettlement(attempt.id), { kind: "no-write", attemptId: attempt.id });
});

void test("a stalled identity rollback cannot hold the busy refusal past its budget", async context => {
  const root = mkdtempSync(join(tmpdir(), "cairn-busy-rollback-"));
  const store = new StartAttempts(root, NODE_ID);
  const rollback = Promise.withResolvers<boolean>();
  const rollbackStarted = Promise.withResolvers<void>();
  context.after(() => { rollback.resolve(true); store.close(); rmSync(root, { recursive: true, force: true }); });
  const attempt = { id: "attempt", terminalId: "terminal-a" };
  store.consumeCreate(attempt.id, DAEMON_GENERATION);
  store.bind(attempt.id, DAEMON_GENERATION, { paneId: "pane-a", terminalId: attempt.terminalId, workspaceId: "workspace-a" });
  const client = new FakeDaemonClient();
  for (let index = 0; index < 2; index++) client.enqueue("pane.get", { result: { pane: { terminal_id: attempt.terminalId } } });
  client.enqueue("agent.list", { result: { agents: [] } });
  client.enqueue("agent.start", { error: new HerdrDaemonResponseError("agent_pane_busy", "pane busy") });
  client.enqueue("agent.start", {});
  const identityPath = join(root, "identities.json");
  const world = actionWorld(client, { startAttempts: store, isAdmittedLink: () => true, fence: { admit: () => ({ kind: "ok" }), outstandingChanged() {} }, identities: {
    herdrSession: "default", read: () => Promise.resolve({ kind: "ok", records: [] }),
    record: (record, listed) => recordAgentIdentity(identityPath, record, listed), relaunch: request => relaunchAgentIdentity(identityPath, request),
    forget: () => { rollbackStarted.resolve(); return rollback.promise; },
    newClaudeSessionId: () => "00000000-0000-4000-8000-000000000001",
    openCodexThread: () => assert.fail(), openMuseSession: () => assert.fail(), archiveCodexThread: () => assert.fail(),
  } });
  world.executor.receive(actionRequest("agent.start", { paneId: "pane-a", kind: "claude", name: "lane", args: [], attempt,
    cairnAgentId: "00000000-0000-4000-8000-000000000002" }, "held-rollback"), world.link);
  await until(() => store.inventoryReason() === "start-unconfirmed");
  await flushActionWork();
  store.holdSource("move");
  world.clock.advance(READINESS_SAMPLE_INTERVAL_MS);
  world.clock.runDueTimers();
  await rollbackStarted.promise;
  assert.deepEqual(replies(world.link), []);
  world.clock.advance(MAX_BUDGET_MILLISECONDS);
  world.clock.runDueTimers();
  assert.deepEqual(replyReason(replies(world.link)[0]), { code: "source-held" });
  rollback.resolve(true);
  await flushActionWork();
  assert.equal(replies(world.link).length, 1);
});

void test("pane.readiness returns false on a bursty pane and stops before a later shell-alone sample", async () => {
  const client = new FakeDaemonClient();
  client.enqueue("pane.process_info", { result: processInfoResult(shellAloneProcessInfo()) });
  client.enqueue("pane.process_info", { result: processInfoResult(startupChildProcessInfo()) });
  client.enqueue("pane.process_info", { result: processInfoResult(shellAloneProcessInfo()) });
  const world = actionWorld(client);

  world.executor.receive(
    actionRequest("pane.readiness", { paneId: "pane-a" }, "bursty-readiness"),
    world.link,
  );
  await flushActionWork();
  world.clock.advance(READINESS_SAMPLE_INTERVAL_MS);
  world.clock.runDueTimers();
  await flushActionWork();

  assert.deepEqual(replies(world.link), [
    {
      type: "connector.action.reply",
      requestId: "bursty-readiness",
      action: "pane.readiness",
      outcome: "ok",
      result: { ready: false },
    },
  ]);
  assert.equal(client.calls.length, 2, "the failing sample ends this call");
  assert.equal(client.calls[0]?.written, true);
  assert.equal(client.calls[1]?.written, true);
});

void test("pane.readiness returns true only after the shared stable window", async () => {
  const client = new FakeDaemonClient();
  for (let sampleNumber = 0; sampleNumber < MAX_WINDOW_SAMPLES; sampleNumber += 1) {
    client.enqueue("pane.process_info", { result: processInfoResult(shellAloneProcessInfo()) });
  }
  const clock = new FakeClock();
  const world = actionWorld(client, { clock, timer: (callback, delayMs) =>
    clock.timer(callback, delayMs === READINESS_SAMPLE_INTERVAL_MS ? delayMs - 1 : delayMs) });

  await driveReadinessWindow(world, "steady-readiness");

  assert.equal(world.clock.nowMs, READINESS_STABLE_WINDOW_MS);
  assert.deepEqual(replies(world.link), [
    {
      type: "connector.action.reply",
      requestId: "steady-readiness",
      action: "pane.readiness",
      outcome: "ok",
      result: { ready: true },
    },
  ]);
  assert.deepEqual(client.calls.map((call) => call.method), [
    "pane.process_info",
    "pane.process_info",
    "pane.process_info",
    "pane.process_info",
    "pane.process_info",
  ]);
});

void test("pane.readiness treats every non-generation daemon read error as a failing sample", async () => {
  const client = new FakeDaemonClient();
  client.enqueue("pane.process_info", {
    error: new HerdrDaemonResponseError("pane_not_found", "pane not found"),
  });
  const responseDiagnostics: string[] = [];
  const world = actionWorld(client, { diagnostics: responseDiagnostics });

  world.executor.receive(
    actionRequest("pane.readiness", { paneId: "pane-a" }, "failed-readiness"),
    world.link,
  );
  await flushActionWork();

  assert.deepEqual(replies(world.link)[0], {
    type: "connector.action.reply",
    requestId: "failed-readiness",
    action: "pane.readiness",
    outcome: "ok",
    result: { ready: false },
  });
  assert.match(responseDiagnostics.join("\n"), /HerdrDaemonResponseError/u);

  const transportClient = new FakeDaemonClient();
  transportClient.enqueue("pane.process_info", {
    error: new HerdrDaemonClientError("transport", "daemon disconnected"),
  });
  const transportDiagnostics: string[] = [];
  const transportWorld = actionWorld(transportClient, { diagnostics: transportDiagnostics });
  transportWorld.executor.receive(
    actionRequest("pane.readiness", { paneId: "pane-a" }, "transport-readiness"),
    transportWorld.link,
  );
  await flushActionWork();

  assert.deepEqual(replies(transportWorld.link)[0], {
    type: "connector.action.reply",
    requestId: "transport-readiness",
    action: "pane.readiness",
    outcome: "ok",
    result: { ready: false },
  });
  assert.match(transportDiagnostics.join("\n"), /HerdrDaemonClientError/u);
});

void test("pane.readiness rejects malformed and wrong-PID shell samples", async () => {
  const cases = [
    { requestId: "readiness-malformed", processInfo: {} },
    {
      requestId: "readiness-wrong-pid",
      processInfo: {
        shell_pid: 4242,
        foreground_process_group_id: 4242,
        foreground_processes: [{ pid: 5150, name: "zsh" }],
      },
    },
  ] as const;
  for (const readinessCase of cases) {
    const client = new FakeDaemonClient();
    client.enqueue("pane.process_info", { result: processInfoResult(readinessCase.processInfo) });
    const world = actionWorld(client);
    world.executor.receive(
      actionRequest("pane.readiness", { paneId: "pane-a" }, readinessCase.requestId),
      world.link,
    );
    await flushActionWork();

    assert.deepEqual(successfulResult(world.link), { ready: false }, readinessCase.requestId);
    assert.equal(client.calls.length, 1, "a failing sample ends the call");
  }

  const missingProcessInfoClient = new FakeDaemonClient();
  missingProcessInfoClient.enqueue("pane.process_info", {
    result: { type: "pane_process_info" },
  });
  const missingProcessInfoWorld = actionWorld(missingProcessInfoClient);
  missingProcessInfoWorld.executor.receive(
    actionRequest("pane.readiness", { paneId: "pane-a" }, "readiness-missing-process-info"),
    missingProcessInfoWorld.link,
  );
  await flushActionWork();

  assert.deepEqual(successfulResult(missingProcessInfoWorld.link), { ready: false });
  assert.equal(missingProcessInfoClient.calls.length, 1, "a missing sample ends the call");
});

void test("the first readiness daemon write is admitted against the deadline and stale link", async () => {
  for (const code of ["budget-expired", "stale-leg"] as const) {
    const client = new FakeDaemonClient();
    client.enqueue("pane.process_info", { deferAdmission: true, result: processInfoResult(shellAloneProcessInfo()) });
    const world = actionWorld(client);
    world.executor.receive(actionRequest("pane.readiness", { paneId: "pane-a" }, code, 100), world.link);
    await flushActionWork();
    if (code === "budget-expired") {
      world.clock.advance(100);
      world.clock.runDueTimers();
    } else world.setCurrentLink(undefined);
    client.calls[0]?.admit();
    await flushActionWork();
    assert.equal(client.calls[0]?.written, false, code);
    assert.deepEqual(replies(world.link)[0], {
      type: "connector.action.reply", requestId: code, action: "pane.readiness", outcome: "refused", reason: { code },
    });
  }
});

for (const kind of ["claude", "codex"] as const) void test(`agent.start refuses missing ${kind} before daemon writes`, async () => {
  const client = new FakeDaemonClient();
  const diagnostics: string[] = [];
  const world = actionWorld(client, { diagnostics, agentCliPresence: () => ({ claude: kind === "claude" ? "missing" : "present", codex: kind === "codex" ? "missing" : "present" }) });
  world.executor.receive(actionRequest("agent.start", { paneId: "pane-a", name: "agent-a", kind, args: [] }, "missing-cli"), world.link);
  await flushActionWork();
  assert.equal(client.calls.length, 0);
  assert.deepEqual(replies(world.link)[0], { type: "connector.action.reply", requestId: "missing-cli", action: "agent.start", outcome: "refused", reason: { code: `${kind}-cli-missing` } });
  assert.ok(diagnostics.some((message) => message.includes(`${kind} is not installed`)));
});

void test("agent.start refuses only a signed-out agent on a leg that knows the code", async () => {
  const cases = [
    ["claude", true, true, "refused", "claude-signed-out"],
    ["codex", true, true, "refused", "codex-signed-out"],
    ["claude", false, true, "ok"],
    ["claude", true, false, "ok"],
    ["claude", true, undefined, "ok"],
  ] as const;
  for (const [kind, signedOut, admitted, outcome, refusal] of cases) {
    const client = new FakeDaemonClient();
    client.enqueue("agent.start", { result: { type: "agent_started", agent: { terminal_id: "terminal-a", pane_id: "pane-a" } } });
    const world = actionWorld(client, { ...(admitted === undefined ? {} : { isAdmittedLink: () => admitted }), probeAgentSignedOut: () => Promise.resolve(signedOut) });
    world.executor.receive(actionRequest("agent.start", { paneId: "pane-a", name: "agent-a", kind, args: [] }, "sign-in"), world.link);
    await flushActionWork();
    const reply = replies(world.link)[0];
    assert.equal(reply?.outcome, outcome, `${String(signedOut)} at ${String(admitted)}`);
    assert.equal(client.calls.length, outcome === "ok" ? 1 : 0);
    if (reply?.outcome === "refused") assert.deepEqual(reply.reason, { code: refusal });
  }
});

void test("agent.start names a never-opened Claude, after its sign-in, before writing to the daemon", async () => {
  for (const [signedOut, code] of [[false, "claude-never-opened"], [true, "claude-signed-out"]] as const) {
    const client = new FakeDaemonClient();
    const world = actionWorld(client, { isAdmittedLink: () => true,
      probeAgentSignedOut: () => Promise.resolve(signedOut), probeClaudeNeverOpened: () => Promise.resolve(true) });
    world.executor.receive(actionRequest("agent.start", { paneId: "pane-a", name: "agent-a", kind: "claude", args: [] }, code), world.link);
    await flushActionWork();
    assert.partialDeepStrictEqual({ writes: client.calls.length, reply: replies(world.link)[0] }, { writes: 0, reply: { outcome: "refused", reason: { code } } });
  }
});

void test("agent.start refuses an unavailable presence report before daemon writes", async () => {
  const client = new FakeDaemonClient();
  const world = actionWorld(client, { agentCliPresence: () => undefined });
  world.executor.receive(actionRequest("agent.start", { paneId: "pane-a", name: "agent-a", kind: "codex", args: [] }, "unknown-cli"), world.link);
  await flushActionWork();
  assert.equal(client.calls.length, 0);
  assert.deepEqual(replies(world.link)[0], { type: "connector.action.reply", requestId: "unknown-cli", action: "agent.start", outcome: "refused", reason: { code: "agent-presence-unavailable" } });
});

const MUSE_GATEWAY_PORT_URL = "http://127.0.0.1:18317";

const museRoute: NonNullable<ActionExecutorOptions["launchRoute"]> = (_account, kind) => {
  if (kind !== "muse") return { accepted: true, flags: [] };
  const muse = museLaunch(MUSE_GATEWAY_PORT_URL);
  return { accepted: true, flags: muse.flags, muse, managedRoute: { label: "Muse gateway", revision: "a".repeat(64) } };
};

/** What a Muse start needs besides its route: an idle shell that takes the lane setup and confirms it. */
function museLane(client: FakeDaemonClient) {
  client.enqueue("pane.process_info", { result: processInfoResult(shellAloneProcessInfo()) });
  client.enqueue("pane.send_input", { result: {}, afterAdmission: () => {
    const ready = /: > '([^']+ready)'/u.exec(String(client.calls.at(-1)?.params.text))?.[1] ?? assert.fail("No ready marker");
    writeFileSync(ready, "");
  } });
  return { launchRoute: museRoute, platform: "darwin" as const, githubLane: { githubLaneCommands: tmpdir(), supportsStartRefusalCause: () => true } };
}

void test("a muse agent.start without a gateway is refused with the reason and writes nothing", async () => {
  const client = new FakeDaemonClient();
  const world = actionWorld(client, { githubLane: { supportsStartRefusalCause: () => true },
    launchRoute: () => ({ accepted: false, code: "gateway-unreachable", reason: "Model gateway unreachable.", startCause: "Model gateway unreachable.", geminiGateway: true }) });
  world.executor.receive(actionRequest("agent.start", { paneId: "pane-a", name: "agent-a", kind: "muse", args: [] }, "no-gateway"), world.link);
  await flushActionWork();
  assert.equal(client.calls.length, 0);
  assert.partialDeepStrictEqual(replies(world.link)[0], { outcome: "refused", reason: { code: "gateway-unreachable", cause: "Model gateway unreachable." } });
});

void test("a muse start whose route changed, before the start or at the launch, is refused in Muse's words", async () => {
  for (const [expectedRevision, atLaunch] of [["b".repeat(64), undefined], ["a".repeat(64), "Muse gateway route changed."]] as const) {
    const client = new FakeDaemonClient();
    const lane = museLane(client);
    const world = actionWorld(client, { ...lane, agentCliPresence: () => ({ muse: "present" }), launchRoute: (...request) => {
      const route = lane.launchRoute(...request) as Extract<LaunchRouteOutcome, { accepted: true }>;
      return { ...route, verify: () => Promise.resolve(atLaunch) };
    } });
    world.executor.receive(actionRequest("agent.start", { paneId: "pane-a", name: "agent-a", kind: "muse", args: [],
      expectedRoute: { label: "Muse gateway", revision: expectedRevision } }, "muse-changed"), world.link);
    await repliedOnSteppedClock(world);
    assert.equal(client.calls.some(call => call.method === "agent.start"), false);
    assert.partialDeepStrictEqual(replies(world.link)[0], { outcome: "refused", reason: { cause: "Muse gateway route changed." } });
  }
});

void test("a muse start is checked before the pane is typed and before each try", async context => {
  for (const refusedFrom of [1, 3]) {
    const root = mkdtempSync(join(tmpdir(), "cairn-muse-retry-"));
    const store = new StartAttempts(root, NODE_ID);
    context.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
    const attempt = { id: "attempt", terminalId: "terminal-a" };
    store.consumeCreate(attempt.id, DAEMON_GENERATION);
    store.bind(attempt.id, DAEMON_GENERATION, { paneId: "pane-a", terminalId: attempt.terminalId, workspaceId: "workspace-a" });
    const client = new FakeDaemonClient();
    const lane = museLane(client);
    for (let index = 0; index < 6; index++) client.enqueue("pane.get", { result: { pane: { terminal_id: attempt.terminalId } } });
    for (let index = 0; index < 2; index++) client.enqueue("agent.start", { error: new HerdrDaemonResponseError("agent_pane_busy", "pane busy") });
    let checks = 0;
    const world = actionWorld(client, { ...lane, startAttempts: store, isAdmittedLink: () => true,
      fence: { admit: () => ({ kind: "ok" }), outstandingChanged() {} }, agentCliPresence: () => ({ muse: "present" }),
      launchRoute: (...request) => {
        const route = lane.launchRoute(...request) as Extract<LaunchRouteOutcome, { accepted: true }>;
        return { ...route, verify: () => Promise.resolve(++checks >= refusedFrom ? "Muse gateway route changed." as const : undefined) };
      } });
    world.executor.receive(actionRequest("agent.start", { paneId: "pane-a", kind: "muse", name: "lane", args: [], attempt }, "muse-retry"), world.link);
    await repliedOnSteppedClock(world);
    const written = client.calls.filter(call => call.method === "agent.start" && call.written).length;
    assert.equal(written, refusedFrom === 1 ? 0 : 1, `refused from check ${refusedFrom}`);
    assert.equal(client.calls.some(call => call.method === "pane.send_input"), refusedFrom !== 1);
    assert.partialDeepStrictEqual(replies(world.link)[0], { outcome: "refused", reason: { cause: "Muse gateway route changed." } });
  }
});

void test("agent.start refuses missing Muse and missing Gemini before daemon writes", async () => {
  const client = new FakeDaemonClient();
  const diagnostics: string[] = [];
  const world = actionWorld(client, { diagnostics, launchRoute: museRoute, agentCliPresence: () => ({ claude: "present", codex: "missing", muse: "missing", gemini: "missing" }) });
  for (const kind of ["muse", "gemini"]) world.executor.receive(actionRequest("agent.start", { paneId: "pane-a", name: "agent-a", kind, args: [] }, kind), world.link);
  await flushActionWork();
  assert.equal(client.calls.length, 0);
  for (const [requestId, code] of [["muse", "muse-cli-missing"], ["gemini", "gemini-cli-missing"]]) assert.deepEqual(replies(world.link).find(reply => reply.requestId === requestId), { type: "connector.action.reply", requestId, action: "agent.start", outcome: "refused", reason: { code } });
  assert.ok(diagnostics.some((message) => message.includes("muse is not installed")));
  assert.ok(diagnostics.some((message) => message.includes("gemini is not installed")));
});

void test("agent.start re-probes a CLI omitted from a partial presence report", async () => {
  const client = new FakeDaemonClient();
  client.enqueue("agent.start", { result: { type: "agent_started", agent: { terminal_id: "terminal-a", pane_id: "pane-a" } } });
  const probed: string[] = [];
  const world = actionWorld(client, { agentCliPresence: () => ({ codex: "present" }), probeAgentCliPresence: (kind) => { probed.push(kind); return Promise.resolve("present"); } });
  world.executor.receive(actionRequest("agent.start", { paneId: "pane-a", name: "agent-a", kind: "claude", args: [] }, "retry-cli"), world.link);
  await flushActionWork();
  assert.deepEqual(probed, ["claude"]);
  assert.equal(client.calls.length, 1);
  assert.equal(replies(world.link)[0]?.outcome, "ok");
});

void test("agent.start re-probes unreported Muse in a defined presence report", async () => {
  const client = new FakeDaemonClient();
  client.enqueue("agent.start", { result: { type: "agent_started", agent: { terminal_id: "terminal-a", pane_id: "pane-a" } } });
  const probed: string[] = [];
  const world = actionWorld(client, { ...museLane(client), agentCliPresence: () => ({ claude: "present", codex: "missing" }), probeAgentCliPresence: (kind) => { probed.push(kind); return Promise.resolve("present"); } });
  world.executor.receive(actionRequest("agent.start", { paneId: "pane-a", name: "agent-a", kind: "muse", args: [] }, "unreported-muse"), world.link);
  await until(() => replies(world.link).length > 0);
  assert.deepEqual(probed, ["muse"]);
  assert.equal(replies(world.link)[0]?.outcome, "ok");
});

for (const kind of ["claude", "codex"] as const) void test(`agent.start launches present ${kind} while the other CLI is missing`, async () => {
  const client = new FakeDaemonClient();
  client.enqueue("agent.start", { result: { type: "agent_started", agent: { terminal_id: "terminal-a", pane_id: "pane-a" } } });
  const world = actionWorld(client, { githubLane: { supportsStartRefusalCause: () => true }, agentCliPresence: () => ({ claude: kind === "claude" ? "present" : "missing", codex: kind === "codex" ? "present" : "missing" }) });
  world.executor.receive(actionRequest("agent.start", { paneId: "pane-a", name: "agent-a", kind, args: [] }, "present-cli"), world.link);
  await flushActionWork();
  assert.equal(client.calls.length, 1);
  assert.deepEqual(successfulResult(world.link), { agentId: "terminal-a", paneId: "pane-a", sessionId: null });
});

const CORPUS_MCP_HOST = { nodePath: "/opt/node/bin/node", serverPath: "/opt/cairn/packages/mcp/dist/server.mjs" };

function installedCorpusFlags(): readonly string[] {
  const outcome = codexCorpusMcpFlags({ kind: "codex", host: CORPUS_MCP_HOST, registrations: [] });
  return outcome.accepted ? outcome.flags : assert.fail(outcome.reason);
}

for (const scenario of ["timeout", "malformed", "invalid-override"] as const) {
  void test(`agent.start classifies a Codex MCP ${scenario} before launch`, { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async context => {
    const timer = new ManualTimer();
    const root = mkdtempSync(join(tmpdir(), "cairn-mcp-start-"));
    context.after(() => rmSync(root, { recursive: true, force: true }));
    const pidFile = join(root, "codex.pid");
    writeFileSync(join(root, "mcp"), 'require("node:fs").writeFileSync("codex.pid", String(process.pid)); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)');
    const world = actionWorld(new FakeDaemonClient(), { isAdmittedLink: () => true,
      githubLane: { supportsStartRefusalCause: () => true },
      corpusMcpFlags: kind => resolveCorpusMcpFlags({ kind, host: CORPUS_MCP_HOST, readRegistrations: codexMcpRegistrationReader({
        timer, now: () => 0, cwd: root,
        resolveCli: command => Promise.resolve({ found: true, command, directory: root, executable: process.execPath, environment: process.env }),
        ...(scenario === "timeout" ? {} : { run: (_command: string, args: readonly string[]) => Promise.resolve({
          kind: "exited" as const, code: 0,
          stdout: args[1] === "get" ? '{"name":"cairn-aidb","enabled":true,"disabled_tools":["bad\'tool"]}'
            : scenario === "malformed" ? "PRIVATE-STDOUT-CANARY" : '[{"name":"cairn-aidb","enabled":true}]',
        }) }),
      }) }),
    });
    world.executor.receive(actionRequest("agent.start", { paneId: "pane-a", name: "agent-a", kind: "codex", args: [] }, scenario), world.link);
    if (scenario === "timeout") {
      await until(() => (statSync(pidFile, { throwIfNoEntry: false })?.size ?? 0) > 0, context.signal);
      assert.deepEqual(replies(world.link), []);
      timer.runDelay(10_000);
    }
    await until(() => replies(world.link).length > 0, context.signal);
    if (scenario === "timeout" && process.platform === "win32") {
      assert.throws(() => process.kill(Number(readFileSync(pidFile, "utf8")), 0), { code: "ESRCH" }, "fake Codex must exit before the refusal");
    }
    assert.equal(world.client.calls.length, 0);
    const reason = scenario === "invalid-override" ? { code: "invalid-payload", cause: "invalid-payload" }
      : { code: "mcp-list-unavailable", cause: scenario === "timeout" ? "Codex MCP server list timed out" : "Codex MCP server list returned invalid output" };
    assert.partialDeepStrictEqual(parseConnectorFrame(world.link.frames.at(-1) ?? ""), { outcome: "refused", reason });
  });
}

void test("unadmitted starts use the generic MCP list refusal", async () => {
  for (const isAdmittedLink of [() => false, undefined]) {
    const client = new FakeDaemonClient();
    const world = actionWorld(client, { isAdmittedLink,
      corpusMcpFlags: () => ({ accepted: false, code: "mcp-list-unavailable", reason: "Codex MCP server list timed out" }) });
    world.executor.receive(actionRequest("agent.start", { paneId: "pane-a", name: "lane", kind: "codex", args: [] }, "unadmitted-mcp"), world.link);
    await flushActionWork();
    assert.deepEqual(refusalReason(world.link), { code: "invalid-payload" });
    assert.deepEqual(client.calls, []);
  }
});

void test("the durable MCP list refusal can be replayed after rollback", async context => {
  const root = mkdtempSync(join(tmpdir(), "cairn-mcp-receipt-"));
  const store = new StartAttempts(root, NODE_ID);
  context.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const pane = { paneId: "pane-a", terminalId: "term-a", workspaceId: "work-a" };
  const attempt = { id: "mcp-list-refusal", terminalId: pane.terminalId };
  store.consumeCreate(attempt.id, DAEMON_GENERATION);
  store.bind(attempt.id, DAEMON_GENERATION, pane);
  const client = new FakeDaemonClient();
  client.enqueue("pane.get", { result: { pane: { terminal_id: pane.terminalId } } });
  const cause = "Codex MCP server list timed out";
  const world = actionWorld(client, { startAttempts: store, isAdmittedLink: () => true,
    githubLane: { supportsStartRefusalCause: () => true },
    fence: { admit: () => ({ kind: "ok" }), outstandingChanged() {} },
    corpusMcpFlags: () => ({ accepted: false, code: "mcp-list-unavailable", reason: cause, startCause: cause }),
  });
  world.executor.receive(actionRequest("agent.start", { paneId: pane.paneId, name: "lane", kind: "codex", args: [], attempt }, "mcp-launch"), world.link);
  await until(() => replies(world.link).length === 1);
  assert.deepEqual(refusalReason(world.link), { code: "mcp-list-unavailable", cause });
  store.close();
  const reopened = new StartAttempts(root, NODE_ID);
  try {
    // A rolled-back connector replays the stored refusal verbatim.
    assert.deepEqual(reopened.read(attempt.id, false, DAEMON_GENERATION),
      { kind: "bound", pane, start: "revoked", refusal: "invalid-payload" });
  } finally { reopened.close(); }
});

void test("a web-spawned codex agent on a machine with cairn-aidb gets its corpus tools disabled there", async () => {
  const client = new FakeDaemonClient();
  client.enqueue("agent.start", {
    result: { type: "agent_started", agent: { terminal_id: "terminal-a", pane_id: "pane-a" } },
  });
  const registrations = [{ name: "cairn-aidb", enabled: true, disabledTools: [] }];
  const world = actionWorld(client, { corpusMcpFlags: kind => resolveCorpusMcpFlags({
    kind, host: CORPUS_MCP_HOST, readRegistrations: () => Promise.resolve({ read: true, registrations }),
  }) });
  world.executor.receive(actionRequest("agent.start", { paneId: "pane-a", name: "agent-a", kind: "codex", args: [] }, "codex-mcp-aidb"), world.link);
  await flushActionWork();

  assert.deepEqual(client.calls[0]?.params, {
    name: "agent-a",
    kind: "codex",
    pane_id: "pane-a",
    args: [
      "--no-daemon", "-c", "check_for_update_on_startup=false", "-c", "features.plugins=false",
      "-c",
      "mcp_servers.cairn-corpus.command='/opt/node/bin/node'",
      "-c",
      "mcp_servers.cairn-corpus.args=['/opt/cairn/packages/mcp/dist/server.mjs']",
      "-c",
      "mcp_servers.cairn-aidb.disabled_tools=['aidb_backlinks','aidb_conventions','aidb_disposition_lookup',"
        + "'aidb_find_duplicates','aidb_get','aidb_graph','aidb_propose_topic','aidb_recurrence','aidb_search',"
        + "'aidb_suggest_bridges','aidb_suggest_labels','aidb_topics','aidb_update','aidb_write','cockpit_handoff',"
        + "'create_handoff','index_status','knowledge_read','knowledge_record','knowledge_name_topic']",
      "-c",
      "mcp_servers.cairn-corpus.env.HERDR_PANE_ID='pane-a'",
    ],
  });
});

void test("a muse agent.start with no Cairn agent ID launches plain through the daemon", async () => {
  const client = new FakeDaemonClient();
  client.enqueue("agent.start", {
    result: { type: "agent_started", agent: { terminal_id: "terminal-a", pane_id: "pane-a" } },
  });
  const world = actionWorld(client, { ...museLane(client), agentCliPresence: () => ({ claude: "present", codex: "missing", muse: "present" }) });
  world.executor.receive(
    actionRequest("agent.start", { paneId: "pane-a", name: "agent-a", kind: "muse", args: [] }, "muse-start"),
    world.link,
  );
  await until(() => replies(world.link).length > 0);
  const typed = String(client.calls.find(call => call.method === "pane.send_input")?.params.text);
  assert.match(typed, /export META_API_KEY='cairn-gateway-placeholder'; unset META_AI_KEY; export MUSE_NO_AUTO_UPDATE='1'/u);
  assert.doesNotMatch(typed, /unset META_API_KEY/u);
  assert.deepEqual(client.calls.find(call => call.method === "agent.start")?.params, { name: "agent-a", kind: "muse", pane_id: "pane-a",
    args: ["--base-url", `${MUSE_GATEWAY_PORT_URL}/v1`, "-c", "telemetry.enabled=false", "-c", "tui.feedback_enabled=false", "-c", "tui.welcome_shown=true"] });
  assert.partialDeepStrictEqual(replies(world.link)[0], { outcome: "ok", result: { route: "gateway" } });
});

void test("agent.start returns null when the daemon acknowledgement has no session", async () => {
  const client = new FakeDaemonClient();
  client.enqueue("agent.start", {
    result: {
      type: "agent_started",
      agent: { terminal_id: "terminal-a", pane_id: "pane-a" },
    },
  });
  const world = actionWorld(client);
  world.executor.receive(
    actionRequest(
      "agent.start",
      { paneId: "pane-a", name: "agent-a", kind: "codex", args: [] },
      "agent-null-session",
    ),
    world.link,
  );
  await flushActionWork();

  assert.deepEqual(successfulResult(world.link), {
    agentId: "terminal-a",
    paneId: "pane-a",
    sessionId: null,
  });
});

void test("agent.start writes a named parent after the daemon start succeeds", async () => {
  const client = new FakeDaemonClient();
  client.enqueue("agent.start", {
    result: {
      type: "agent_started",
      agent: { terminal_id: "terminal-a", pane_id: "pane-a", session_id: "session-a" },
    },
  });
  const setEntries: unknown[] = [];
  const world = actionWorld(client, {
    rosterMutation: {
      setParent: (entry) => {
        setEntries.push(entry);
        return Promise.resolve();
      },
      clearParent: () => Promise.resolve(),
      forgetAgent: () => Promise.resolve(false),
    },
  });

  world.executor.receive(actionRequest(
    "agent.start",
    {
      paneId: "pane-a",
      name: "lane-a",
      kind: "codex",
      args: [],
      parentName: "fable-cairn-orch",
    },
    "agent-start-parent",
  ), world.link);
  await flushActionWork();

  assert.deepEqual(setEntries, [{
    agentName: "lane-a",
    parentName: "fable-cairn-orch",
    pane: "pane-a",
    parentLabel: "fable-cairn-orch",
  }]);
  assert.equal((successfulResult(world.link) as { groupingStatus?: string }).groupingStatus, "grouped");
});

const TICKETED_AGENT_ID = "f38c371f-1973-4774-bd4c-c35400f756f9";

function recordEarlierTicket(store: StartAttempts): void {
  const earlier = { paneId: "pane-old", terminalId: "terminal-old", workspaceId: "work-a" };
  const earlierReceipt = { result: { paneId: earlier.paneId, agentId: earlier.terminalId, sessionId: null }, cairnAgentId: TICKETED_AGENT_ID };
  store.consumeCreate("earlier", DAEMON_GENERATION);
  store.bind("earlier", DAEMON_GENERATION, earlier);
  store.journalLaunch("earlier", DAEMON_GENERATION, earlier.paneId, "x-5370",
    () => store.consumeStart("earlier", DAEMON_GENERATION, earlier.paneId, earlier.terminalId, earlierReceipt), "earlier");
  store.endLaunchWrite("earlier", true);
  store.settleLaunch("earlier", "ready");
  store.recordTicket("earlier", "CAI-1");
}

function fileIdentities(identityPath: string): NonNullable<ActionExecutorOptions["identities"]> {
  return {
    herdrSession: "default",
    read: async () => await readAgentIdentities(identityPath),
    record: async (record, listed) => await recordAgentIdentity(identityPath, record, listed),
    relaunch: async (request) => await relaunchAgentIdentity(identityPath, request),
    forget: async (agentId, launchId) => await deleteAgentIdentity(identityPath, agentId, launchId),
    newClaudeSessionId: () => "00000000-0000-4000-8000-000000000001",
    openCodexThread: () => Promise.reject(new Error("this fixture launches Claude")),
    openMuseSession: () => Promise.reject(new Error("this fixture launches Claude")),
    archiveCodexThread: () => Promise.resolve(),
  };
}

function launchCopy(context: TestContext, root: string) {
  const directory = mkdtempSync(join(tmpdir(), "cairn-launch-copy-"));
  const store = new LaneCopyStore(join(directory, "launch-copy.sqlite"));
  context.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const attemptId = "own-copy";
  store.write({ id: attemptId, attemptId, phase: "ready", root, startFolder: root, mainCheckout: root,
    repository: "owner/repo", branch: "agent/lane", base: "main", commit: "a".repeat(40),
    createdAt: new Date(0).toISOString(), lane: "lane", ticket: "CAI-2", used: false });
  const unused = () => assert.fail("unexpected Git operation");
  const laneCopies = new LaneCopies({ store, spawnRoot: root, windows: process.platform === "win32", git: unused,
    fetchBase: unused, merges: { pulls: unused, fetchPull: unused } });
  return { laneCopies, used: () => store.read(attemptId)?.used };
}

async function ticketedRelaunch(context: TestContext, refuseTicketWrite: boolean, platform?: "win32", observeBeforeReceipt = false, checkCopy = false) {
  const directory = mkdtempSync(join(tmpdir(), "cairn-lane-ticket-"));
  const store = new StartAttempts(directory, NODE_ID);
  const reader = new LaneTicketReader(directory, NODE_ID);
  context.after(() => { store.close(); reader.close(); rmSync(directory, { recursive: true, force: true }); });
  const identityPath = resolveAgentIdentitiesPath(join(directory, "dispatch-roster.json"));
  const issuedId = TICKETED_AGENT_ID;
  recordEarlierTicket(store);
  const before = reader.read([issuedId]).get(issuedId);
  if (refuseTicketWrite) {
    const database = new DatabaseSync(startAttemptsPath(directory, NODE_ID));
    database.exec("CREATE TRIGGER refuse_ticket BEFORE UPDATE OF ticket ON start_attempts BEGIN SELECT RAISE(ABORT, 'ticket write refused'); END");
    database.close();
  }
  const pane = { paneId: "pane-a", terminalId: "terminal-a", workspaceId: "work-a" };
  const attempt = { id: "relaunch", terminalId: pane.terminalId };
  const readyAgent = {
    name: "x-5370", pane_id: pane.paneId, terminal_id: pane.terminalId, workspace_id: pane.workspaceId,
    agent_status: "idle", interactive_ready: true,
  } as const;
  const journalStates: boolean[] = [];
  if (observeBeforeReceipt) {
    const settleStart = store.settleStart.bind(store);
    store.settleStart = (id, result) => {
      if (journalStates.length === 0) {
        journalStates.push(store.canRetireLauncher("launch-ticket"));
        store.observeLaunches(DAEMON_GENERATION, [readyAgent]);
        journalStates.push(store.canRetireLauncher("launch-ticket"));
      }
      settleStart(id, result);
    };
  }
  store.consumeCreate(attempt.id, DAEMON_GENERATION);
  store.bind(attempt.id, DAEMON_GENERATION, pane);
  const client = new FakeDaemonClient();
  client.enqueue("pane.get", { result: { pane: { terminal_id: pane.terminalId } } });
  client.enqueue("agent.list", { result: { type: "agent_list", agents: [] } });
  client.enqueue("agent.start", { result: { type: "agent_started", agent: { terminal_id: pane.terminalId, pane_id: pane.paneId, session_id: "session-a" } } });
  const copy = checkCopy ? launchCopy(context, directory) : undefined;
  const diagnostics: string[] = [];
  const world = actionWorld(client, {
    ...(copy === undefined ? {} : { workspaceTrust: { laneCopies: copy.laneCopies } }),
    startAttempts: store, diagnostics, isAdmittedLink: () => true,
    fence: { admit: () => ({ kind: "ok" }), outstandingChanged() {} },
    identities: fileIdentities(identityPath), ...(platform === undefined ? {} : { platform }),
  });
  world.executor.receive(actionRequest("agent.start", {
    paneId: pane.paneId, name: "x-5370", kind: "claude", args: [], cairnAgentId: issuedId, ticket: "CAI-2", attempt,
    ...(copy === undefined ? {} : { workingDirectory: directory }),
  }, "launch-ticket"), world.link);
  await until(() => replies(world.link).length > 0, context.signal);
  if (copy !== undefined) assert.equal(copy.used(), true);
  if (observeBeforeReceipt) assert.deepEqual(journalStates, [false, true]);
  if (platform === undefined) store.settleLaunch("launch-ticket", "ready");
  await new Promise<void>(resolve => setImmediate(resolve));
  if (refuseTicketWrite) assert.ok(diagnostics.includes("Lane ticket not recorded; the lane reads Ticket unknown"));
  const after = reader.read([issuedId]).get(issuedId) ?? "unknown";
  if (platform === "win32" && !observeBeforeReceipt) {
    assert.equal(after, "CAI-2");
    assert.equal(store.inventoryReason(), "start-unconfirmed");
    store.observeLaunches(DAEMON_GENERATION, [{ ...readyAgent, interactive_ready: false }]);
    assert.equal(store.inventoryReason(), "start-unconfirmed");
    store.observeLaunches(DAEMON_GENERATION, [{ ...readyAgent, terminal_id: "other-terminal" }]);
    assert.equal(store.inventoryReason(), "start-unconfirmed");
    store.observeLaunches(DAEMON_GENERATION, [readyAgent]);
    assert.equal(store.inventoryReason(), "coverage-unproven");
  }
  return { before, outcome: replies(world.link)[0]?.outcome, daemonStarts: client.calls.filter(call => call.method === "agent.start").length,
    after };
}

void test("an acknowledged unmarked launch records use of its copy", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async context => {
  assert.equal((await ticketedRelaunch(context, false, "win32", false, true)).outcome, "ok");
});

void test("an unmarked Windows start reports its ticket before a matching ready listing clears inventory",
  { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
    assert.deepEqual(await ticketedRelaunch(context, false, "win32"), { before: "CAI-1", outcome: "ok", daemonStarts: 1, after: "CAI-2" });
  });

void test("an unmarked Windows start reports its ticket when a ready listing arrives before its receipt",
  { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
    assert.deepEqual(await ticketedRelaunch(context, false, "win32", true), { before: "CAI-1", outcome: "ok", daemonStarts: 1, after: "CAI-2" });
  });

void test("a relaunch whose ticket write fails still starts through the daemon, and its report clears the older ticket",
  { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
    assert.deepEqual(await ticketedRelaunch(context, true), { before: "CAI-1", outcome: "ok", daemonStarts: 1, after: "unknown" });
  });

void test("a relaunch's ticket is recorded after the daemon write and replaces the older ticket",
  { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
    assert.deepEqual(await ticketedRelaunch(context, false), { before: "CAI-1", outcome: "ok", daemonStarts: 1, after: "CAI-2" });
  });

void test("a pinned Claude resume refused by a move says that the gateways move", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const sessionId = "11111111-1111-4111-8111-111111111111";
  const identity = { hostId: "host", epoch: sessionId, revision: "a".repeat(64) };
  const pane = { pane_id: "pane-a", terminal_id: "terminal-a" };
  const client = new FakeDaemonClient();
  client.enqueue("workspace.create", { result: { type: "workspace_created", workspace: { workspace_id: "workspace-a" }, root_pane: pane } });
  for (let reading = 0; reading < 3; reading++) client.enqueue("pane.get", { result: { type: "pane_info", pane } });
  client.enqueue("agent.list", { result: { type: "agent_list", agents: [] } });
  const diagnostics: string[] = [];
  const world = actionWorld(client, { diagnostics, claudeResume: {
    verify: () => Promise.resolve(identity),
    // What the launch's route check throws.
    launch: () => Promise.reject(new Error("Gateways are moving")),
    launchInPane: () => Promise.reject(new Error("unused")),
  } });
  world.executor.receive(actionRequest("workspace.create", {
    workingDirectory: "/work", label: "lane", profile: null, claudeResume: { sessionId, permissionMode: "default" },
  }, "create"), world.link);
  await until(() => replies(world.link).length === 1, context.signal);
  world.executor.receive(actionRequest("agent.start", {
    paneId: pane.pane_id, name: "lane", kind: "claude", args: [], workingDirectory: "/work", resumeSessionId: sessionId,
  }, "start"), world.link);
  await until(() => replies(world.link).length === 2, context.signal);
  assert.ok(diagnostics.includes('agent.start refused: {"code":"gateway-unreachable","cause":"Gateways are moving"}'), diagnostics.join("\n"));
});

void test("a pinned Claude resume's report clears the older ticket", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "cairn-resume-ticket-")));
  const store = new StartAttempts(directory, NODE_ID);
  const reader = new LaneTicketReader(directory, NODE_ID);
  context.after(() => { store.close(); reader.close(); rmSync(directory, { recursive: true, force: true }); });
  recordEarlierTicket(store);
  const sessionId = "11111111-1111-4111-8111-111111111111";
  const identity = { hostId: "host", epoch: sessionId, revision: "a".repeat(64) };
  const pane = { pane_id: "pane-a", terminal_id: "terminal-a" };
  const attempt = { id: "attempt", terminalId: pane.terminal_id };
  const client = new FakeDaemonClient();
  client.enqueue("workspace.create", { result: { type: "workspace_created", workspace: { workspace_id: "workspace-a" }, root_pane: pane } });
  for (let reading = 0; reading < 3; reading++) client.enqueue("pane.get", { result: { type: "pane_info", pane } });
  client.enqueue("agent.list", { result: { type: "agent_list", agents: [] } });
  client.enqueue("pane.send_input", { result: { type: "ok" } });
  const diagnostics: string[] = [];
  const world = actionWorld(client, {
    diagnostics, startAttempts: store, isAdmittedLink: () => true,
    fence: { admit: () => ({ kind: "ok" }), outstandingChanged() {} },
    identities: fileIdentities(resolveAgentIdentitiesPath(join(directory, "dispatch-roster.json"))),
    claudeResume: {
      verify: () => Promise.resolve(identity),
      launch: async ({ cwd, flags, signal, invoke }) => {
        await invoke({ cwd, env: {}, executable: process.execPath, sha256: identity.revision, flags, signal, verify() {} });
      },
      launchInPane: async (_invocation, binding) => {
        await binding.write("resume");
        return 0;
      },
    },
  });
  world.executor.receive(actionRequest("workspace.create", {
    workingDirectory: directory, label: "lane", profile: null, attemptId: attempt.id, claudeResume: { sessionId, permissionMode: "default" },
  }, "create"), world.link);
  await until(() => replies(world.link).length === 1, context.signal);
  world.executor.receive(actionRequest("agent.start", {
    paneId: pane.pane_id, name: "lane", kind: "claude", args: [], workingDirectory: directory, resumeSessionId: sessionId,
    cairnAgentId: TICKETED_AGENT_ID, attempt,
  }, "resume"), world.link);
  await until(() => replies(world.link).length === 2, context.signal);
  assert.equal(replies(world.link)[1]?.outcome, "ok", diagnostics.join("\n"));
  assert.equal(reader.read([TICKETED_AGENT_ID]).get(TICKETED_AGENT_ID) ?? "unknown", "unknown");
});

for (const identityOutcome of ["recorded", "unrecorded", "store-unreadable"] as const) {
  void test(`a remote lane's ${identityOutcome} roster entry follows the local identity gate`, { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
    const directory = mkdtempSync(join(tmpdir(), "cairn-remote-roster-id-"));
    try {
      const rosterPath = join(directory, "dispatch-roster.json");
      const issuedId = "f38c371f-1973-4774-bd4c-c35400f756f9";
      const identityPath = resolveAgentIdentitiesPath(rosterPath);
      if (identityOutcome === "store-unreadable") writeFileSync(identityPath, "{", "utf8");
      const client = new FakeDaemonClient();
      if (identityOutcome === "recorded") client.enqueue("agent.list", { result: { type: "agent_list", agents: [] } });
      client.enqueue("agent.start", {
        result: {
          type: "agent_started",
          agent: { terminal_id: "terminal-a", pane_id: "pane-a", session_id: "session-a" },
        },
      });
      const world = actionWorld(client, {
        ...(identityOutcome === "unrecorded" ? {} : { identities: {
          herdrSession: "default",
          read: async () => await readAgentIdentities(identityPath),
          record: async (record, listed) => await recordAgentIdentity(identityPath, record, listed),
          relaunch: async (request) => await relaunchAgentIdentity(identityPath, request),
          forget: async (agentId, launchId) => await deleteAgentIdentity(identityPath, agentId, launchId),
          newClaudeSessionId: () => "00000000-0000-4000-8000-000000000001",
          openCodexThread: () => Promise.reject(new Error("this fixture launches Claude")),
          openMuseSession: () => Promise.reject(new Error("this fixture launches Claude")),
          archiveCodexThread: () => Promise.resolve(),
        } satisfies NonNullable<ActionExecutorOptions["identities"]> }),
        rosterMutation: {
          setParent: async (entry) => await setDispatchRosterParent({ rosterPath }, entry),
          clearParent: () => Promise.resolve(),
          forgetAgent: () => Promise.resolve(false),
        },
      });
      world.executor.receive(actionRequest("agent.start", {
        paneId: "pane-a", name: "remote-lane", kind: "claude", args: [],
        parentName: "claude-cairn-orch", parentNode: "mac", cairnAgentId: issuedId,
      }, "remote-lane-roster-id"), world.link);
      await until(() => replies(world.link).length > 0);
      assert.equal((successfulResult(world.link) as { identity?: string }).identity, identityOutcome);
      if (identityOutcome === "recorded") {
        const identities = await readAgentIdentities(identityPath);
        assert.equal(identities.kind, "ok");
        assert.ok(identities.kind === "ok");
        assert.deepEqual(identities.records.map((record) => record.cairnAgentId), [issuedId]);
      }
      assert.equal((successfulResult(world.link) as { groupingStatus?: string }).groupingStatus, "grouped");
      const roster = await readWritableDispatchRoster(rosterPath);
      assert.deepEqual(roster.agents["remote-lane"], {
        parentName: "claude-cairn-orch", parentNode: "mac", pane: "pane-a",
        parentLabel: "claude-cairn-orch",
        ...(identityOutcome === "recorded" ? { cairnAgentId: issuedId } : {}),
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

void test("agent.start reports ungrouped when the post-start roster write fails", async () => {
  const client = new FakeDaemonClient();
  client.enqueue("agent.start", {
    result: {
      type: "agent_started",
      agent: { terminal_id: "terminal-a", pane_id: "pane-a", session_id: "session-a" },
    },
  });
  const diagnostics: string[] = [];
  const world = actionWorld(client, {
    diagnostics,
    rosterMutation: {
      setParent: () => Promise.reject(new Error("roster locked")),
      clearParent: () => Promise.resolve(),
      forgetAgent: () => Promise.resolve(false),
    },
  });

  world.executor.receive(actionRequest(
    "agent.start",
    {
      paneId: "pane-a",
      name: "lane-a",
      kind: "codex",
      args: [],
      parentName: "fable-cairn-orch",
    },
    "agent-start-parent-failed",
  ), world.link);
  await flushActionWork();

  const result = successfulResult(world.link) as {
    groupingStatus?: string;
    groupingReason?: string;
  };
  assert.equal(result.groupingStatus, "ungrouped");
  assert.equal(result.groupingReason, "roster locked");
  assert.match(diagnostics.at(-1) ?? "", /started, not grouped/u);
});

void test("a parentless agent.start clears a same-pane roster link after start", async () => {
  const client = new FakeDaemonClient();
  client.enqueue("agent.start", {
    result: {
      type: "agent_started",
      agent: { terminal_id: "terminal-a", pane_id: "pane-a", session_id: "session-a" },
    },
  });
  const clearedEntries: unknown[] = [];
  const world = actionWorld(client, {
    rosterMutation: {
      setParent: () => Promise.resolve(),
      clearParent: (entry) => {
        clearedEntries.push(entry);
        return Promise.resolve();
      },
      forgetAgent: () => Promise.resolve(false),
    },
  });

  world.executor.receive(actionRequest(
    "agent.start",
    { paneId: "pane-a", name: "lane-a", kind: "codex", args: [] },
    "agent-start-standalone",
  ), world.link);
  await flushActionWork();

  assert.deepEqual(clearedEntries, [{ agentName: "lane-a", pane: "pane-a" }]);
  assert.equal((successfulResult(world.link) as { groupingStatus?: string }).groupingStatus, "standalone");
});

void test("profile admission refuses before a daemon workspace write", async () => {
  const identity = { hostId: "host", epoch: "11111111-1111-4111-8111-111111111111", revision: "a".repeat(64) };
  for (const [profile, code, admitted = true] of [
    [undefined, "profile-missing"],
    [undefined, "stale-leg", false],
    [{ harness: "codex", identity: "malformed" }, "profile-malformed"],
    [{ harness: "claude", identity }, "profile-unsupported"],
    [{ harness: "codex", identity }, "profile-unsupported", false],
    [{ harness: "codex", identity }, "profile-unsupported", null],
    [{ harness: "codex", identity }, "profile-unverified"],
  ] as const) {
    const client = new FakeDaemonClient();
    const observed: unknown[] = [];
    const world = actionWorld(client, { platform: "darwin", ...(admitted === null ? {} : { isAdmittedLink: () => admitted }),
      verifySpawnProfile: (expected, cwd) => {
        observed.push({ expected, cwd });
        return Promise.resolve(undefined);
      } });
    world.executor.receive(actionRequest("workspace.create", { workingDirectory: "/work", label: "lane", profile }, code), world.link);
    await flushActionWork();
    assert.deepEqual(refusalReason(world.link), { code });
    assert.deepEqual(observed, code === "profile-unverified" ? [{ expected: identity, cwd: "/work" }] : []);
    assert.deepEqual(client.calls, []);
  }
});

void test("an unavailable Claude resume refuses before workspace creation", async () => {
  const client = new FakeDaemonClient();
  const sessionId = "11111111-1111-4111-8111-111111111111";
  const checked: unknown[] = [];
  const world = actionWorld(client, { claudeResume: {
    verify: (id, cwd) => {
      checked.push([id, cwd]);
      return Promise.reject(new Error("Pinned staged revision is missing."));
    },
    launch: () => assert.fail("Refused resume attempted to start"),
    launchInPane: () => assert.fail("Refused resume attempted to start in a pane"),
  } });
  world.executor.receive(actionRequest("workspace.create", {
    workingDirectory: "/work", label: "lane", profile: null, claudeResume: { sessionId, permissionMode: "default" },
  }, "resume"), world.link);
  await flushActionWork();
  assert.deepEqual(checked, [[sessionId, "/work"]]);
  assert.deepEqual(refusalReason(world.link), { code: "profile-unverified" });
  assert.deepEqual(client.calls, []);
});

async function seedClaudeIdentity(identitiesPath: string, githubRepo: string, sessionId: string): Promise<void> {
  mkdirSync(dirname(identitiesPath), { recursive: true });
  const outcome = await recordAgentIdentity(identitiesPath, { cairnAgentId: TICKETED_AGENT_ID, herdrSession: "default", agentKind: "claude",
    githubRepo, tuple: { agent: "claude", source: "herdr:claude", kind: "id", value: sessionId } }, []);
  assert.equal(outcome.kind, "recorded");
}

function seedPaidRecord(stateRoot: string, sessionId: string, paidKey: string | undefined): string {
  const records = paidConversationsPath(stateRoot);
  if (paidKey !== undefined) {
    mkdirSync(records);
    writeFileSync(join(records, sessionId), paidKey);
  }
  return records;
}

async function provePinnedClaudeStart(context: TestContext, savedRepo?: string,
  launch: Readonly<{ model?: string; effort?: "high" }> = {}, paidKey?: string) {
  const cwd = mkdtempSync(join(tmpdir(), "cairn-claude-windows-path-"));
  context.after(() => rmSync(cwd, { recursive: true, force: true }));
  const laneBin = savedRepo === undefined ? "C:\\fixture\\lane-bin\\launcher" : join(cwd, "bin", "launcher");
  const nativePath = "C:\\fixture\\native;D:\\fixture\\tools";
  const sessionId = "11111111-1111-4111-8111-111111111111";
  const identity = { hostId: "host", epoch: sessionId, revision: "a".repeat(64) };
  const identitiesPath = resolveAgentIdentitiesPath(join(cwd, "dispatch-roster.json"));
  const records = seedPaidRecord(cwd, sessionId, paidKey);
  if (savedRepo !== undefined) {
    await gitHubFixture(cwd, context.signal);
    mkdirSync(laneBin, { recursive: true });
    for (const directory of [laneBin, dirname(laneBin)]) await writeGitRelayConfig(directory, 51927);
    await seedClaudeIdentity(identitiesPath, savedRepo, sessionId);
  }
  const pane = { pane_id: "pane-a", terminal_id: "term-a" };
  const client = new FakeDaemonClient();
  client.enqueue("workspace.create", { result: { workspace: { workspace_id: "work-a" }, root_pane: pane } });
  for (const reading of [pane, pane]) client.enqueue("pane.get", { result: { pane: reading } });
  const shell = { shell_pid: 4242, foreground_processes: [{ pid: 4242, name: "powershell.exe" }] };
  for (const reading of [shell, shell]) client.enqueue("pane.process_info", { result: processInfoResult(reading) });
  client.enqueue("agent.list", { result: { agents: [] } });
  client.enqueue("pane.send_input", { result: {}, afterAdmission: () => {
    const setup = client.calls.find(call => call.method === "pane.send_input");
    const ready = /WriteAllText\('([^']+ready)'/u.exec(String(setup?.params.text))?.[1];
    assert.ok(ready);
    writeFileSync(ready, "");
  } });
  const unavailable = () => assert.fail("Unreadable identities must never be written");
  const diagnostics: string[] = [];
  const paths: Array<string | undefined> = [];
  const placements: Array<readonly (string | undefined)[]> = [];
  const world = actionWorld(client, { platform: "win32", diagnostics, records: { paidConversationsPath: records }, githubLane: { githubLaneCommands: laneBin,
    processTable: { platform: "windows", identityPlatform: "windows", maxBufferBytes: 4 * 1024 * 1024,
      read: () => Promise.resolve({ kind: "ok", durationMs: 0, rows: [
        { kind: "valid", pid: shell.shell_pid, parentPid: 100, basename: "powershell.exe", startedAtMs: 1, state: undefined },
      ] }),
    },
  }, identities: savedRepo !== undefined ? fileIdentities(identitiesPath) : {
    herdrSession: "default", read: () => Promise.resolve({ kind: "unreadable", reason: "fixture" }),
    record: unavailable, relaunch: unavailable, forget: unavailable, newClaudeSessionId: unavailable,
    openCodexThread: unavailable, openMuseSession: unavailable, archiveCodexThread: unavailable,
  }, claudeResume: {
    verify: () => Promise.resolve(identity),
    launch: async ({ flags, invoke, signal }) => {
      await invoke({ cwd, executable: process.execPath, sha256: identity.revision, flags, signal,
        env: { PATH: `${laneBin};;${nativePath};${laneBin}`, CLAUDE_CODE_AUTO_COMPACT_WINDOW: "650000" }, verify() {} });
    },
    launchInPane: invocation => {
      paths.push(invocation.env.PATH);
      const { CAIRN_AGENT_KIND, CLAUDE_CODE_AUTO_COMPACT_WINDOW } = invocation.env;
      placements.push([CAIRN_AGENT_KIND, CLAUDE_CODE_AUTO_COMPACT_WINDOW]);
      return Promise.resolve(0);
    },
  } });
  world.executor.receive(actionRequest("workspace.create", { workingDirectory: cwd, label: "lane",
    profile: null, claudeResume: { sessionId, permissionMode: "default", ...launch },
  }, "create"), world.link);
  await until(() => replies(world.link).length === 1);
  assert.equal(replies(world.link)[0]?.outcome, "ok");
  world.executor.receive(actionRequest("agent.start", { paneId: pane.pane_id, name: "lane", kind: "claude",
    args: [], workingDirectory: cwd, resumeSessionId: sessionId, agentRole: "director", ...launch,
  }, "resume"), world.link);
  await until(() => replies(world.link).length === 2);
  if (paidKey !== undefined) {
    assert.equal(replies(world.link)[1]?.outcome, "refused");
    assert.deepEqual(paths, [], "the profile's own login was never launched");
    return;
  }
  assert.equal(replies(world.link)[1]?.outcome, "ok", diagnostics.join("\n"));
  assert.deepEqual(paths, [`${laneBin};${nativePath}`]);
  assert.deepEqual(placements, [["director", undefined]]);
  const result = Object(Reflect.get(Object(replies(world.link)[1]), "result")) as object;
  assert.equal(Reflect.get(result, "repository"), savedRepo);
  assert.deepEqual([Reflect.get(result, "model"), Reflect.get(result, "effort")], [launch.model, launch.effort]);
}

void test("pinned Claude resume preserves Windows PATH with the private GitHub launcher and carries the start's role", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, context => provePinnedClaudeStart(context));

void test("a pinned Claude resume replies with the model and effort it starts with", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, context => provePinnedClaudeStart(context, undefined, { model: "opus", effort: "high" }));

void test("a resume held for a pinned profile refuses a conversation on a paid key", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, context => provePinnedClaudeStart(context, undefined, {}, "work"));

void test("a pinned Claude resume reports its recorded repository", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, context => provePinnedClaudeStart(context, "trig-point/cairn"));

void test("an agent.start reports its lane repository only for a recorded decision", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async context => {
  for (const [name, repository] of [["recorded", "trig-point/cairn"], ["resume", "trig-point/cairn"], ["unreadable", undefined], ["none", undefined],
    ["named", "trig-point/cairn"], ["named in relay form", "trig-point/cairn"]] as const) await context.test(name, async nested => {
    const root = mkdtempSync(join(tmpdir(), "cairn-start-repository-"));
    const store = new StartAttempts(join(root, "state"), NODE_ID);
    nested.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
    // Outside a checkout there is no GitHub decision to report.
    const git = name === "none" ? undefined : await gitHubFixture(root, nested.signal);
    if (name === "named in relay form") {
      assert.ok((await git!(root, ["remote", "set-url", "origin", `http://127.0.0.1:51927${GIT_RELAY_PATH}Trig-Point/Cairn.git`], nested.signal)).ok);
    }
    // Windows reads the relay config one folder above the launcher folder, POSIX inside it.
    const laneBin = join(root, "bin", "lane-bin");
    mkdirSync(laneBin, { recursive: true });
    for (const directory of [laneBin, dirname(laneBin)]) await writeGitRelayConfig(directory, 51927);
    const pane = { paneId: "pane-a", terminalId: "term-a", workspaceId: "work-a" };
    const listed = { pane_id: pane.paneId, terminal_id: pane.terminalId };
    const sessionId = "11111111-1111-4111-8111-111111111111";
    const attempt = { id: "attempt", terminalId: pane.terminalId };
    store.consumeCreate(attempt.id, DAEMON_GENERATION);
    store.bind(attempt.id, DAEMON_GENERATION, pane);
    const client = new FakeDaemonClient();
    const shell = { shell_pid: 4242, foreground_processes: [{ pid: 4242, name: "powershell.exe" }] };
    for (let read = 0; read < 3; read += 1) {
      client.enqueue("pane.get", { result: { pane: listed } });
      client.enqueue("pane.process_info", { result: processInfoResult(shell) });
    }
    client.enqueue("agent.list", { result: { agents: [] } });
    client.enqueue("pane.send_input", { result: {}, afterAdmission: () => {
      const ready = /WriteAllText\('([^']+ready)'/u.exec(String(client.calls.find(call => call.method === "pane.send_input")?.params.text))?.[1];
      if (ready !== undefined) writeFileSync(ready, "");
    } });
    const agent = { ...listed, session_id: sessionId, name: "lane" };
    client.enqueue("agent.start", { result: { type: "agent_started", agent } });
    client.enqueue("agent.list", { result: { agents: [{ ...agent, agent_status: "idle", interactive_ready: true }] } });
    let provisional: ReturnType<StartAttempts["read"]> | undefined;
    const settleStart = store.settleStart.bind(store);
    store.settleStart = (id, result) => {
      provisional ??= store.read(id, false, DAEMON_GENERATION);
      settleStart(id, result);
    };
    const identitiesPath = resolveAgentIdentitiesPath(join(root, "state", "dispatch-roster.json"));
    if (name === "resume") await seedClaudeIdentity(identitiesPath, "trig-point/cairn", sessionId);
    const identities = fileIdentities(identitiesPath);
    const diagnostics: string[] = [];
    const diagnosticCalls: [string, unknown?][] = [];
    const world = actionWorld(client, { platform: "win32", diagnostics, diagnosticCalls, startAttempts: store, isAdmittedLink: () => true,
      fence: { admit: () => ({ kind: "ok" }), outstandingChanged() {} },
      sessionLister: { list: () => assert.fail("Unexpected session list"), find: () => Promise.resolve(true) },
      identities: name === "unreadable" ? { ...identities, read: () => Promise.resolve({ kind: "unreadable", reason: "fixture" }) } : identities,
      githubLane: { githubLaneCommands: laneBin, processTable: { platform: "windows", identityPlatform: "windows",
        maxBufferBytes: 4 * 1024 * 1024, read: () => Promise.resolve({ kind: "ok", durationMs: 0, rows: [
          { kind: "valid", pid: shell.shell_pid, parentPid: 100, basename: "powershell.exe", startedAtMs: 1, state: undefined },
        ] }) } },
    });
    world.executor.receive(actionRequest("agent.start", { paneId: pane.paneId, name: agent.name, kind: "claude", args: [],
      workingDirectory: root, attempt, cairnAgentId: TICKETED_AGENT_ID,
      ...(name.startsWith("named") ? { expectedRepository: "trig-point/cairn" } : {}),
      ...(name === "resume" || name === "unreadable" ? { resumeSessionId: sessionId } : {}),
    }, name), world.link);
    await until(() => replies(world.link).length > 0, nested.signal);
    const reply = replies(world.link)[0];
    assert.equal(reply?.outcome, "ok", [JSON.stringify(reply), ...diagnostics, String(diagnosticCalls.map(([, error]) => error)), client.calls.map(call => call.method).join()].join("\n"));
    assert.equal(Reflect.get(Object(successfulResult(world.link)), "repository"), repository);
    const settled = store.read(attempt.id, false, DAEMON_GENERATION);
    for (const read of [provisional, settled]) {
      assert.ok(read?.kind === "bound" && read.receipt !== undefined);
      assert.equal(read.receipt.result.repository, repository);
    }
  });
});

void test("an agent.start that names another repository than its folder holds is refused before anything changes", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async context => {
  const root = mkdtempSync(join(tmpdir(), "cairn-expected-repository-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const checkout = join(root, "checkout");
  const plain = join(root, "plain");
  const laneBin = join(root, "bin", "lane-bin");
  for (const directory of [checkout, plain, laneBin]) mkdirSync(directory, { recursive: true });
  const git = await gitHubFixture(checkout, context.signal);
  for (const directory of [laneBin, dirname(laneBin)]) await writeGitRelayConfig(directory, 51927);
  // The lane setup's own probe would remove this include from the primary checkout.
  const include = join(process.platform === "win32" ? dirname(laneBin) : laneBin, "gitconfig");
  assert.ok((await git(checkout, ["config", "--local", "extensions.worktreeConfig", "true"], context.signal)).ok);
  assert.ok((await git(checkout, ["config", "--worktree", "include.path", include], context.signal)).ok);
  const setUp = { githubLaneCommands: laneBin };
  const other = "This folder holds another repository.";
  const noAddress = "This checkout has no GitHub address.";
  const notCheckout = "This folder is not a Git checkout.";
  const own = `https://${GITHUB_HOST}/trig-point/cairn.git`;
  const secret = "fixture-token";
  const noLaneSetup = "GitHub lanes are not set up on this machine.";
  for (const { name, url = own, cwd = checkout, githubLane = setUp, expected = "trig-point/cairn", route = 51927, cause } of [
    { name: "another repository", expected: "example/other", cause: other },
    { name: "a plain folder", cwd: plain, cause: notCheckout },
    { name: "no folder", cwd: "", cause: notCheckout },
    { name: "an SSH address", url: `git@${GITHUB_HOST}:trig-point/cairn.git`, cause: noAddress },
    { name: "an address with a token", url: `https://${secret}@${GITHUB_HOST}/trig-point/cairn.git`, cause: noAddress },
    { name: "no lane setup", githubLane: {}, cause: noLaneSetup },
    { name: "a retired relay route", route: "retired" as const, cause: noLaneSetup },
  ]) await context.test(name, async nested => {
    for (const directory of [laneBin, dirname(laneBin)]) await writeGitRelayConfig(directory, route);
    assert.ok((await git(checkout, ["remote", "set-url", "origin", url], nested.signal)).ok);
    const configs = () => ["config", "config.worktree"].map(file => readFileSync(join(checkout, ".git", file), "utf8"));
    const before = configs();
    const client = new FakeDaemonClient();
    const diagnostics: string[] = [];
    const unexpected = () => assert.fail("A refused start went past the repository check");
    const world = actionWorld(client, { diagnostics, githubLane: { ...githubLane, supportsStartRefusalCause: () => true },
      workspaceTrust: { seedTrust: unexpected }, launchRoute: unexpected, corpusMcpFlags: unexpected,
      identities: { herdrSession: "default", read: unexpected, record: unexpected, relaunch: unexpected, forget: unexpected,
        newClaudeSessionId: unexpected, openCodexThread: unexpected, openMuseSession: unexpected, archiveCodexThread: unexpected },
    });
    world.executor.receive(actionRequest("agent.start", { paneId: "pane-a", name: "lane", kind: "claude", args: [],
      expectedRepository: expected, ...(cwd === "" ? {} : { workingDirectory: cwd }),
    }, name), world.link);
    await until(() => replies(world.link).length > 0, nested.signal);
    assert.deepEqual(refusalReason(world.link), { code: "launch-precondition-failed", cause }, diagnostics.join("\n"));
    assert.deepEqual(client.calls, []);
    assert.deepEqual(configs(), before);
    assert.equal(diagnostics.join("\n").includes(secret), false);
  });
});

void test("an agent.start that names a repository is refused when the lane setup then finds none", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async context => {
  const root = mkdtempSync(join(tmpdir(), "cairn-expected-resume-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  await gitHubFixture(root, context.signal);
  const laneBin = join(root, "bin", "lane-bin");
  mkdirSync(laneBin, { recursive: true });
  for (const directory of [laneBin, dirname(laneBin)]) await writeGitRelayConfig(directory, 51927);
  const sessionId = "11111111-1111-4111-8111-111111111111";
  const client = new FakeDaemonClient();
  client.enqueue("agent.list", { result: { agents: [] } });
  const unexpected = () => assert.fail("A refused start went on to launch");
  // A resumed session with no recorded repository gets no GitHub access.
  const world = actionWorld(client, { githubLane: { githubLaneCommands: laneBin, supportsStartRefusalCause: () => true },
    sessionLister: { list: unexpected, find: () => Promise.resolve(true) },
    identities: { herdrSession: "default", read: () => Promise.resolve({ kind: "ok", records: [] }), record: unexpected,
      relaunch: unexpected, forget: unexpected, newClaudeSessionId: unexpected, openCodexThread: unexpected,
      openMuseSession: unexpected, archiveCodexThread: unexpected },
  });
  world.executor.receive(actionRequest("agent.start", { paneId: "pane-a", name: "lane", kind: "claude", args: [],
    workingDirectory: root, resumeSessionId: sessionId, expectedRepository: "trig-point/cairn",
  }, "resume"), world.link);
  await until(() => replies(world.link).length > 0, context.signal);
  assert.deepEqual(refusalReason(world.link), { code: "launch-precondition-failed", cause: "This folder holds another repository." });
  assert.deepEqual(client.calls.map(call => call.method).filter(method => method !== "agent.list"), []);
});

void test("pinned Claude resume seeds workspace trust only inside the spawn root", async (context) => {
  const homeDirectory = realpathSync.native(mkdtempSync(join(tmpdir(), "cairn-resume-trust-")));
  const stores: StartAttempts[] = [];
  context.after(() => {
    for (const store of stores) store.close();
    rmSync(homeDirectory, { recursive: true, force: true });
  });
  const realRoot = join(homeDirectory, "Spawn");
  const spawnRoot = join(homeDirectory, "spawn-link");
  const claudeConfig = join(homeDirectory, "claude-config");
  const customHook = join(claudeConfig, "custom-env");
  const environment = { HOME: homeDirectory, USERPROFILE: homeDirectory, CLAUDE_CONFIG_DIR: claudeConfig, CLAUDE_ENV_FILE: customHook };
  const defaultTrustFile = join(homeDirectory, ".claude.json");
  const trustFile = join(claudeConfig, ".claude.json");
  const originalTrust = JSON.stringify({ projects: {} });
  const aliasType = process.platform === "win32" ? "junction" : "dir";
  mkdirSync(realRoot);
  mkdirSync(claudeConfig);
  symlinkSync(realRoot, spawnRoot, aliasType);
  writeFileSync(defaultTrustFile, originalTrust);
  writeFileSync(trustFile, originalTrust);
  const sessionId = "11111111-1111-4111-8111-111111111111";
  const identity = { hostId: "host", epoch: sessionId, revision: "a".repeat(64) };
  const pane = { pane_id: "pane-a", terminal_id: "terminal-a" };
  const readProjects = () => (JSON.parse(readFileSync(trustFile, "utf8")) as {
    projects: Record<string, { hasTrustDialogAccepted?: boolean }>;
  }).projects;

  for (const parentDirectory of [homeDirectory, realRoot]) {
    const canonicalTarget = join(parentDirectory, "Project");
    const workingDirectory = join(spawnRoot, parentDirectory === realRoot ? "project-link" : "escape-link");
    mkdirSync(canonicalTarget);
    symlinkSync(canonicalTarget, workingDirectory, aliasType);
    const attempt = { id: "attempt", terminalId: pane.terminal_id };
    const store = new StartAttempts(join(parentDirectory, "state"), NODE_ID);
    stores.push(store);
    const readAttempt = () => store.read(attempt.id, false, DAEMON_GENERATION);
    let provisional: ReturnType<typeof readAttempt> | undefined;
    const client = new FakeDaemonClient();
    client.enqueue("workspace.create", { result: { type: "workspace_created", workspace: { workspace_id: "workspace-a" }, root_pane: pane } });
    client.enqueue("pane.get", { result: { type: "pane_info", pane } });
    client.enqueue("pane.get", { result: { type: "pane_info", pane } });
    client.enqueue("agent.list", { result: { type: "agent_list", agents: [] } });
    const githubLane = process.platform === "win32" ? undefined : { githubLaneCommands: join(homeDirectory, "lane-bin") };
    if (githubLane !== undefined) {
      client.enqueue("pane.process_info", { result: processInfoResult(shellAloneProcessInfo()) });
      client.enqueue("pane.send_input", { result: { type: "ok" }, afterAdmission: () => {
        const ready = /'([^']+\/ready)'/u.exec(String(client.calls.at(-1)?.params.text))?.[1] ?? assert.fail("Missing setup receipt");
        writeFileSync(ready, "");
      } });
      client.enqueue("pane.get", { result: { type: "pane_info", pane } });
    }
    client.enqueue("pane.send_input", { result: { type: "ok" } });
    const diagnostics: string[] = [];
    const world = actionWorld(client, {
      diagnostics, startAttempts: store, isAdmittedLink: () => true, ...(githubLane === undefined ? {} : { githubLane }),
      fence: { admit: () => ({ kind: "ok" }), outstandingChanged() {} },
      workspaceTrust: { seedTrust: request => {
        assert.equal(request.pinnedClaudeEnvironment, environment);
        assert.equal(request.workingDirectory, canonicalTarget);
        return seedClaudePolicyTrust(request.pinnedClaudeEnvironment, { ...request, spawnRoot });
      } },
      claudeResume: {
        verify: () => Promise.resolve(identity),
        launch: async ({ cwd, flags, seedTrust, signal, invoke }) => {
          const canonical = await canonicalClaudeDirectory(cwd);
          await seedTrust(canonical, environment);
          const { trustKey } = await resolvePinnedClaudeTrustKey(canonical);
          if (readProjects()[claudeTrustStorageKey(trustKey)]?.hasTrustDialogAccepted !== true) {
            throw new Error("Claude workspace trust is unverified.");
          }
          await invoke({ cwd: canonical, env: environment, executable: process.execPath,
            sha256: identity.revision, flags, signal, verify() {} });
        },
        launchInPane: async (invocation, binding) => {
          assert.equal(invocation.env.CLAUDE_ENV_FILE, customHook);
          await binding.write("resume");
          provisional = readAttempt();
          return 0;
        },
      },
    });
    world.executor.receive(actionRequest("workspace.create", {
      workingDirectory, label: "lane", profile: null, attemptId: attempt.id, claudeResume: { sessionId, permissionMode: "default" },
    }, "create"), world.link);
    await until(() => replies(world.link).length === 1);
    assert.equal(replies(world.link)[0]?.outcome, "ok");
    world.executor.receive(actionRequest("agent.start", {
      paneId: pane.pane_id, name: "lane", kind: "claude", args: [], workingDirectory, resumeSessionId: sessionId, attempt,
    }, "resume"), world.link);
    await until(() => replies(world.link).length === 2);
    const reply = replies(world.link)[1];
    if (parentDirectory === realRoot) {
      assert.equal(reply?.outcome, "ok", diagnostics.join("\n"));
      assert.deepEqual(readProjects(), { [claudeTrustStorageKey(canonicalTarget)]: { hasTrustDialogAccepted: true } });
      const result = { agentId: pane.terminal_id, paneId: pane.pane_id, sessionId, trustSeeded: "seeded", verifiedClaudeResume: true };
      assert.deepEqual(reply.result, result);
      assert.deepEqual(provisional?.kind === "bound" && provisional.receipt, {
        result: { agentId: pane.terminal_id, paneId: pane.pane_id, sessionId: null, trustSeeded: "seeded" }, expectedSessionId: sessionId,
      });
      const settled = readAttempt();
      assert.deepEqual(settled.kind === "bound" && settled.receipt, { result, expectedSessionId: sessionId });
    } else {
      assert.deepEqual(reply?.outcome === "refused" && reply.reason, { code: "profile-unverified" });
      assert.equal(readFileSync(trustFile, "utf8"), originalTrust);
      assert.equal(provisional, undefined);
      assert.ok(diagnostics.some(message => message.includes("workspace trust: outside-spawn-root")));
    }
  }
  assert.equal(readFileSync(defaultTrustFile, "utf8"), originalTrust);
});

void test("verified profile passes its pane environment and a stalled verifier expires before writes", async context => {
  const root = mkdtempSync(join(tmpdir(), "cairn-profile-admission-"));
  const store = new StartAttempts(root, NODE_ID);
  context.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const identity = { hostId: "host", epoch: "11111111-1111-4111-8111-111111111111", revision: "a".repeat(64) };
  const environment = { HOME: "/work", PATH: "/opt", SHELL: "/bin/sh", CODEX_HOME: "/work/.codex/pin", CODEX_SQLITE_HOME: "/work/.codex" };
  const payload = { workingDirectory: "/work", label: "lane", profile: { harness: "codex", identity } };
  for (const ready of [true, false]) {
    const client = new FakeDaemonClient();
    let granted = false;
    client.enqueue("workspace.create", { result: { type: "workspace_created", workspace: { workspace_id: "workspace-a" },
      root_pane: { pane_id: "pane-a", terminal_id: "terminal-a" } } });
    const world = actionWorld(client, { platform: "darwin", startAttempts: store, isAdmittedLink: () => true,
      authorizeSpawnProfile: (_link, requestId, approved) => {
        assert.deepEqual({ requestId, approved }, { requestId: "workspace", approved: identity });
        granted = true;
        return Promise.resolve(true);
      },
      verifySpawnProfile: () => ready ? Promise.resolve({ identity, environment, configArgs: [], executable: "/opt/codex",
        probeDigest: "a".repeat(64), processHome: "/pin-home", pinFlags: () => [], verify: () => assert.ok(granted), journal: () => assert.fail("workspace only") }) : new Promise(() => undefined) });
    world.executor.receive(actionRequest("workspace.create", payload, "workspace"), world.link);
    if (!ready) {
      world.clock.advance(MAX_BUDGET_MILLISECONDS / 2);
      world.clock.runDueTimers();
    }
    await flushActionWork();
    if (ready) {
      assert.equal(replies(world.link)[0]?.outcome, "ok");
      assert.deepEqual(client.calls[0]?.params.env, environment);
    } else {
      assert.deepEqual(refusalReason(world.link), { code: "profile-unverified" });
      assert.deepEqual(client.calls, []);
    }
  }
});

void test("an oversized Codex config is named in the connector's own log", async () => {
  const client = new FakeDaemonClient();
  const diagnostics: string[] = [];
  const identity = { hostId: "host", epoch: "11111111-1111-4111-8111-111111111111", revision: "a".repeat(64) };
  const world = actionWorld(client, { platform: "darwin", isAdmittedLink: () => true, diagnostics,
    verifySpawnProfile: () => Promise.reject(new CodexProfileFileTooLargeError("/codex/config.toml", 2_000_000, 1_048_576)) });
  world.executor.receive(actionRequest("workspace.create", { workingDirectory: "/work", label: "lane", profile: { harness: "codex", identity } }, "workspace"), world.link);
  await flushActionWork();
  assert.deepEqual(refusalReason(world.link), { code: "profile-unverified" });
  assert.ok(diagnostics.includes('Managed profile verification failed: Codex profile file "/codex/config.toml" is 2000000 bytes, over the limit of 1048576.'));
});

void test("Codex pane verification writes no paths and refuses a changed environment", async context => {
  const root = mkdtempSync(join(tmpdir(), "cairn-profile-admission-"));
  const store = new StartAttempts(root, NODE_ID);
  context.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const client = new FakeDaemonClient();
  const executable = join(root, "codex");
  writeFileSync(executable, Buffer.from("7f454c46", "hex"));
  const attempt = { id: "attempt", terminalId: "terminal-a" };
  const workingDirectory = "/private-fixture/checkout";
  const environment = { CODEX_HOME: "/private-fixture/pinned", CODEX_SQLITE_HOME: "/private-fixture/shared" };
  client.enqueue("workspace.create", { result: { type: "workspace_created", workspace: { workspace_id: "workspace-a" },
    root_pane: { pane_id: "pane-a", terminal_id: "terminal-a" } } });
  const pane = { terminal_id: attempt.terminalId, workspace_id: "workspace-a" };
  client.enqueue("pane.get", { result: { pane } });
  client.enqueue("workspace.list", { result: { workspaces: [{ workspace_id: pane.workspace_id, label: "lane" }] } });
  client.enqueue("pane.get", { result: { pane } });
  client.enqueue("pane.process_info", { result: processInfoResult(shellAloneProcessInfo()) });
  client.enqueue("pane.send_input", { result: { type: "ok" }, afterAdmission: () => {
    const command = client.calls.at(-1)?.params.text;
    assert.equal(typeof command, "string");
    assert.doesNotMatch(String(command), /\/private-fixture|\/checkout|\/pinned/u);
    assert.match(String(command), /process\.env/u);
    const nonce = /'[a-f0-9]{32}'/u.exec(String(command))?.[0]?.slice(1, -1);
    assert.ok(nonce);
    client.enqueue("pane.read", { result: { type: "pane_read", read: { text: `${nonce}:refused\n` } } });
  } });
  const identity = { hostId: "host", epoch: "11111111-1111-4111-8111-111111111111", revision: "a".repeat(64) };
  const world = actionWorld(client, { platform: "darwin", startAttempts: store, isAdmittedLink: () => true,
    fence: { admit: () => ({ kind: "ok" }), outstandingChanged() {} },
    startProcessReader: new AgentProcessReader({ readProcessInfo: () => Promise.resolve(undefined), readStartedAtMs: () => Promise.resolve(undefined) }),
    authorizeSpawnProfile: () => Promise.resolve(true), verifySpawnProfile: () => Promise.resolve({
      identity, executable, environment, configArgs: [], verify: () => undefined,
      probeDigest: "a".repeat(64), processHome: "/pin-home", pinFlags: () => [], journal: () => assert.fail("unverified shell") }) });
  world.executor.receive(actionRequest("workspace.create", { workingDirectory, label: "lane", attemptId: attempt.id, profile: { harness: "codex", identity } }, "create"), world.link);
  await until(() => replies(world.link).length === 1);
  const created = replies(world.link)[0];
  assert.ok(created?.action === "workspace.create" && created.outcome === "ok" && created.result.profileReceipt);
  const profileHandoff = { marker: "lane", receipt: created.result.profileReceipt };
  world.executor.receive(actionRequest("agent.start", { paneId: "pane-a", name: "lane", kind: "codex", args: [], workingDirectory, attempt, profileHandoff }, "start"), world.link);
  await until(() => replies(world.link).length === 2);
  const reply = replies(world.link)[1];
  assert.equal(reply?.outcome, "refused");
  assert.deepEqual(reply?.outcome === "refused" && reply.reason, { code: "profile-unverified" });
  assert.deepEqual(client.calls.map(call => call.method), ["workspace.create", "pane.get", "workspace.list", "pane.get", "pane.process_info", "pane.send_input", "pane.read"]);
});

void test("Codex resume refuses when only its identity digest survives", async () => {
  const client = new FakeDaemonClient();
  const sessionId = "11111111-1111-4111-8111-111111111111";
  const unexpected = () => assert.fail("resume must not change state");
  const world = actionWorld(client, { codexResumeIsLegacy: () => Promise.resolve(true), identities: {
    herdrSession: "default", read: () => Promise.resolve({ kind: "ok", records: [{
      cairnAgentId: "22222222-2222-4222-8222-222222222222", herdrSession: "default", agentKind: "codex",
      tuple: { agent: "codex", kind: "id", source: "herdr:codex", value: sessionId }, codexProfileDigest: "a".repeat(64),
    }] }), record: unexpected, relaunch: unexpected, forget: unexpected, newClaudeSessionId: unexpected,
    openCodexThread: unexpected, openMuseSession: unexpected, archiveCodexThread: unexpected,
  } });
  world.executor.receive(actionRequest("agent.start", { paneId: "pane-a", name: "lane", kind: "codex", args: [],
    workingDirectory: "/work", resumeSessionId: sessionId }, "resume"), world.link);
  await until(() => replies(world.link).length === 1);
  assert.deepEqual(refusalReason(world.link), { code: "profile-unverified" });
  assert.deepEqual(client.calls, []);
});

void test("Codex legacy verification requires a readable identity store", async () => {
  const sessionId = "11111111-1111-4111-8111-111111111111";
  const unavailable = () => assert.fail("Unverified resume changed state");
  let legacyChecks = 0;
  const identities = {
    herdrSession: "default", read: () => Promise.resolve({ kind: "unreadable" as const, reason: "fixture" }),
    record: unavailable, relaunch: unavailable, forget: unavailable, newClaudeSessionId: unavailable,
    openCodexThread: unavailable, openMuseSession: unavailable, archiveCodexThread: unavailable,
  };
  for (const store of [undefined, identities]) {
    const client = new FakeDaemonClient();
    const world = actionWorld(client, { identities: store, codexResumeIsLegacy: () => {
      legacyChecks++;
      return Promise.resolve(true);
    } });
    world.executor.receive(actionRequest("agent.start", { paneId: "pane-a", name: "lane", kind: "codex", args: [],
      workingDirectory: "/work", resumeSessionId: sessionId }, "resume"), world.link);
    await until(() => replies(world.link).length === 1);
    assert.deepEqual(refusalReason(world.link), { code: "profile-unverified" });
    assert.deepEqual(client.calls, []);
  }
  assert.equal(legacyChecks, 0);
});

void test("Codex resume requires a verified preflight and a durable pane receipt", async context => {
  const root = mkdtempSync(join(tmpdir(), "cairn-receipt-"));
  const stores: StartAttempts[] = [];
  // After hooks run in registration order, and Windows cannot remove an open SQLite file.
  context.after(() => { for (const open of stores) open.close(); rmSync(root, { recursive: true, force: true }); });
  const client = new FakeDaemonClient();
  const sessionId = "11111111-1111-4111-8111-111111111111";
  const digest = "a".repeat(64);
  const identity = { hostId: "host", epoch: sessionId, revision: digest };
  const workingDirectory = "/work";
  const marker = "cairn-spawn test";
  const pane = { paneId: "pane-a", terminalId: "term-a", workspaceId: "work-a" };
  const unexpected = () => assert.fail("resume changed the provider pin");
  let pinAvailable = false;
  const args = ["--no-daemon", "resume", sessionId, "-c", "check_for_update_on_startup=false", "-c", "features.plugins=false"];
  const options = { platform: "darwin" as const, isAdmittedLink: () => true,
    refreshProfileEpoch: () => Promise.resolve(true),
    observesProfileEpoch: () => true, codexResumeIsLegacy: () => Promise.resolve(false),
    sessionLister: { find: () => Promise.resolve(true), list: unexpected },
    identities: { herdrSession: "default", read: () => Promise.resolve({ kind: "ok" as const, records: [{
      cairnAgentId: sessionId, herdrSession: "default", agentKind: "codex" as const,
      tuple: { agent: "codex" as const, kind: "id" as const, source: "herdr:codex", value: sessionId }, codexProfileDigest: digest,
    }] }), record: unexpected, relaunch: ({ expectedCodexProfileDigest }: { expectedCodexProfileDigest?: string }) => {
      if (expectedCodexProfileDigest !== undefined) assert.equal(expectedCodexProfileDigest, digest);
      return Promise.resolve({ kind: "relaunched" as const, previous: { herdrSession: "default" } });
    }, forget: unexpected, newClaudeSessionId: unexpected,
    openCodexThread: unexpected, openMuseSession: unexpected, archiveCodexThread: unexpected },
    verifySpawnProfile: (source: unknown) => {
      assert.deepEqual(source, { sessionId, digest });
      return Promise.resolve(pinAvailable ? { executable: "/codex", environment: { CODEX_HOME: "/pin-a", CODEX_SQLITE_HOME: "/codex-home" },
        identity, resumeFlags: args, probeDigest: digest, processHome: "/pin-home", pinFlags: () => [], configArgs: [], verify: () => undefined, journal: unexpected } : undefined);
    } };
  const store = new StartAttempts(root, NODE_ID);
  stores.push(store);
  const create = actionWorld(client, { ...options, startAttempts: store });
  const preflight = { workingDirectory, label: marker, profile: null, resumeSessionId: sessionId };
  create.executor.receive(actionRequest("workspace.create", preflight, "missing-pin"), create.link);
  await until(() => replies(create.link).length === 1);
  assert.deepEqual(refusalReason(create.link), { code: "profile-unverified" });
  assert.equal(client.calls.length, 0);
  pinAvailable = true;
  for (let index = 0; index < PROFILE_BINDING_LIMIT; index += 1) {
    store.bindProfile({ ...pane, paneId: `closed-${index}` }, marker, workingDirectory, identity, 1);
  }
  client.enqueue("pane.list", { result: { panes: [] } });
  client.enqueue("workspace.create", { result: { workspace: { workspace_id: pane.workspaceId },
    root_pane: { pane_id: pane.paneId, terminal_id: pane.terminalId } } });
  create.executor.receive(actionRequest("workspace.create", preflight, "verified-pin"), create.link);
  await until(() => replies(create.link).length === 2);
  const created = replies(create.link)[1];
  assert.ok(created?.action === "workspace.create" && created.outcome === "ok" && created.result.profileReceipt);
  assert.deepEqual(store.profilePanes(), [pane.paneId]);
  assert.deepEqual(client.calls[1]?.params.env, { CODEX_HOME: "/pin-a", CODEX_SQLITE_HOME: "/codex-home" });
  store.close();
  const restarted = new StartAttempts(root, NODE_ID);
  stores.push(restarted);
  const diagnostics: string[] = [];
  const start = actionWorld(client, { ...options, startAttempts: restarted, diagnostics });
  const terminal = { workspace_id: pane.workspaceId, terminal_id: pane.terminalId };
  const payload = { paneId: pane.paneId, workingDirectory, name: "lane", kind: "codex", args: [], resumeSessionId: sessionId, cairnAgentId: sessionId };
  client.enqueue("pane.get", { result: { pane: terminal } });
  start.executor.receive(actionRequest("agent.start", payload, "missing-receipt"), start.link);
  await until(() => replies(start.link).length === 1);
  assert.deepEqual(refusalReason(start.link), { code: "profile-unverified" });
  const profileHandoff = { marker, receipt: created.result.profileReceipt };
  start.executor.receive(actionRequest("agent.start", { ...payload, profileHandoff: { ...profileHandoff, marker: "other" } }, "wrong-marker"), start.link);
  await until(() => replies(start.link).length === 2);
  const wrongMarker = replies(start.link)[1];
  assert.deepEqual(wrongMarker?.outcome === "refused" && wrongMarker.reason, { code: "profile-unverified" });
  const writes = client.calls.length;
  start.executor.receive(actionRequest("agent.start", { ...payload, profileHandoff }, "unmarked-launch"), start.link);
  await until(() => replies(start.link).length === 3);
  const unmarked = replies(start.link).at(-1);
  assert.deepEqual(unmarked?.outcome === "refused" && unmarked.reason, { code: "profile-unverified" }, JSON.stringify(diagnostics));
  assert.equal(client.calls.length, writes);
  client.enqueue("pane.get", { result: { pane: { ...terminal, terminal_id: "term-reused" } } });
  client.enqueue("agent.start", { result: { agent: { pane_id: pane.paneId, terminal_id: "term-reused" } } });
  start.executor.receive(actionRequest("agent.start", { paneId: pane.paneId, name: "other", kind: "claude", args: [] }, "recycled-pane"), start.link);
  await until(() => replies(start.link).length === 4);
  assert.equal(replies(start.link).at(-1)?.outcome, "ok");
  assert.deepEqual(restarted.profilePanes(), []);
});

void test("a pin saved before plugins were turned off resumes; any other flag difference still refuses", () => {
  const sessionId = "11111111-1111-4111-8111-111111111111";
  const flags = ["-c", "check_for_update_on_startup=false", "-c", "features.plugins=false", "-m", "gpt-6.2-sol"];
  const pinSaving = (resumeFlags: readonly string[]) => ({ configArgs: [], resumeFlags }) as never;
  const verify = (resumeFlags: readonly string[]) =>
    verifyCodexInvocation(pinSaving(resumeFlags), [], flags, { sessionId } as never);
  const resumeLine = ["--no-daemon", "resume", sessionId];
  verify([...resumeLine, ...flags]);
  verify([...resumeLine, "-c", "check_for_update_on_startup=false", "-m", "gpt-6.2-sol"]);
  for (const changed of [
    [...resumeLine, "-c", "check_for_update_on_startup=false", "-m", "other-model"],
    [...resumeLine, "-c", "check_for_update_on_startup=false", "-c", "features.plugins=true", "-m", "gpt-6.2-sol"],
    [...resumeLine, "-m", "gpt-6.2-sol"],
  ]) {
    assert.throws(() => verify(changed), { message: "Codex resume flags changed." });
  }
});

void test("Windows workspace creation prefixes the verified Node environment", async () => {
  const client = new FakeDaemonClient();
  const preparation: { directory: string; signal: AbortSignal; initiallyAborted: boolean }[] = [];
  client.enqueue("workspace.create", { result: { type: "workspace_created", workspace: { workspace_id: "workspace-a" },
    root_pane: { pane_id: "pane-a", terminal_id: "terminal-a" } } });
  const world = actionWorld(client, { workspaceEnvironment: (directory, signal) => {
    preparation.push({ directory, signal, initiallyAborted: signal.aborted });
    return Promise.resolve({ kind: "ready", environment: { PATH: "pinned;machine" } });
  } });
  world.executor.receive(actionRequest("workspace.create", { workingDirectory: "C:\\repo", label: "lane" }, "workspace"), world.link);
  await flushActionWork();
  assert.deepEqual(preparation.map((call) => call.directory), ["C:\\repo"]);
  assert.ok(preparation[0]?.signal instanceof AbortSignal);
  assert.equal(preparation[0]?.initiallyAborted, false);
  assert.deepEqual(client.calls[0]?.params, { cwd: "C:\\repo", label: "lane", focus: false, env: { PATH: "pinned;machine" } });
});

void test("missing pinned Windows Node refuses before any workspace is created", async () => {
  const client = new FakeDaemonClient();
  const preparation: { directory: string; signal: AbortSignal; initiallyAborted: boolean }[] = [];
  const world = actionWorld(client, { isAdmittedLink: () => true,
    workspaceEnvironment: (directory, signal) => {
      preparation.push({ directory, signal, initiallyAborted: signal.aborted });
      return Promise.resolve({ kind: "refused", requiredNodeVersion: "22.23.4" });
    } });
  world.executor.receive(actionRequest("workspace.create", { workingDirectory: "C:\\repo", label: "lane", profile: null }, "workspace"), world.link);
  await flushActionWork();
  assert.deepEqual(preparation.map((call) => call.directory), ["C:\\repo"]);
  assert.ok(preparation[0]?.signal instanceof AbortSignal);
  assert.equal(preparation[0]?.initiallyAborted, false);
  assert.equal(client.calls.length, 0);
  assert.deepEqual(refusalReason(world.link),
    { code: "node-version-unavailable", requiredNodeVersion: "22.23.4" });
});

void test("an unavailable repository pin is named before creation on an admitted link", async () => {
  for (const admitted of [true, false, undefined]) {
    const client = new FakeDaemonClient();
    const world = actionWorld(client, { ...(admitted === undefined ? {} : { isAdmittedLink: () => admitted }),
      workspaceEnvironment: () => Promise.resolve({ kind: "refused" }) });
    world.executor.receive(actionRequest("workspace.create", { workingDirectory: "C:\\repo", label: "lane", profile: null }, "workspace"), world.link);
    await flushActionWork();
    assert.equal(client.calls.length, 0);
    assert.deepEqual(refusalReason(world.link), { code: admitted ? "node-pin-unavailable" : "daemon-refused" });
  }
});

void test("workspace, occupancy, input, keys, and close use the daemon methods and typed results", async () => {
  const client = new FakeDaemonClient();
  client.enqueue("workspace.create", {
    result: {
      type: "workspace_created",
      workspace: { workspace_id: "workspace-a" },
      root_pane: { pane_id: "pane-a", terminal_id: "terminal-a" },
    },
  });
  client.enqueue("agent.get", { result: { type: "agent_info" } });
  client.enqueue("pane.read", {
    result: { type: "pane_read", read: { text: "visible pane text", truncated: false } },
  });
  client.enqueue("pane.send_text", { result: { type: "ok" } });
  client.enqueue("pane.send_keys", { result: { type: "ok" } });
  client.enqueue("pane.close", { result: { type: "ok" } });
  const world = actionWorld(client);
  const requests: readonly ConnectorActionRequestFrame[] = [
    actionRequest("workspace.create", { workingDirectory: "/work", label: "label-a" }, "workspace"),
    actionRequest("pane.occupancy", { paneId: "pane-a" }, "occupancy"),
    actionRequest("pane.read", { paneId: "pane-a", source: "visible", lines: 80 }, "read"),
    actionRequest("pane.input", { paneId: "pane-a", text: "hello" }, "input"),
    actionRequest("pane.keys", { paneId: "pane-a", keys: ["ctrl+c"] }, "keys"),
    actionRequest("pane.close", { paneId: "pane-a" }, "close"),
  ];
  for (const request of requests) {
    world.executor.receive(request, world.link);
    await flushActionWork();
  }

  assert.deepEqual(client.calls.map((call) => ({ method: call.method, params: call.params })), [
    { method: "workspace.create", params: { cwd: "/work", label: "label-a", focus: false } },
    { method: "agent.get", params: { target: "pane-a" } },
    {
      method: "pane.read",
      // Test contract corrected because: the read asks for ansi so Codex's syntax highlighting
      // reaches the parser, which separates a rendered code line from a question (CAI-1881).
      params: { pane_id: "pane-a", source: "visible", lines: 80, format: "ansi" },
    },
    { method: "pane.send_text", params: { pane_id: "pane-a", text: "hello" } },
    { method: "pane.send_keys", params: { pane_id: "pane-a", keys: ["ctrl+c"] } },
    { method: "pane.close", params: { pane_id: "pane-a" } },
  ]);
  assert.deepEqual(replies(world.link).map((reply) => ({
    requestId: reply.requestId,
    action: reply.action,
    result: reply.outcome === "ok" ? reply.result : undefined,
  })), [
    {
      requestId: "workspace",
      action: "workspace.create",
      result: { workspaceId: "workspace-a", paneId: "pane-a", terminalId: "terminal-a" },
    },
    {
      requestId: "occupancy",
      action: "pane.occupancy",
      result: { status: "occupied", agentRecord: "present" },
    },
    { requestId: "read", action: "pane.read", result: { text: "visible pane text", truncated: false } },
    { requestId: "input", action: "pane.input", result: { accepted: true } },
    { requestId: "keys", action: "pane.keys", result: { accepted: true } },
    { requestId: "close", action: "pane.close", result: { accepted: true } },
  ]);
});

void test("pane.read preserves an empty daemon text result", async () => {
  const client = new FakeDaemonClient();
  client.enqueue("pane.read", {
    result: { type: "pane_read", read: { text: "", truncated: false } },
  });
  const world = actionWorld(client);

  world.executor.receive(
    actionRequest("pane.read", { paneId: "pane-a", source: "visible", lines: 80 }, "empty-read"),
    world.link,
  );
  await flushActionWork();

  assert.deepEqual(replies(world.link), [{
    type: "connector.action.reply",
    requestId: "empty-read",
    action: "pane.read",
    outcome: "ok",
    result: { text: "", truncated: false },
  }]);
});

void test("pane.read trims a daemon reply longer than its source's cap to the newest rows and marks it truncated", async () => {
  const rows = (count: number) => Array.from({ length: count }, (_unused, index) => `row ${String(index + 1)}`);
  const client = new FakeDaemonClient();
  client.enqueue("pane.read", {
    result: { type: "pane_read", read: { text: `${rows(1_001).join("\r\n")}\r\n`, truncated: false } },
  });
  client.enqueue("pane.read", {
    result: { type: "pane_read", read: { text: rows(201).join("\n"), truncated: false } },
  });
  client.enqueue("pane.read", {
    result: { type: "pane_read", read: { text: rows(1_000).join("\n"), truncated: false } },
  });
  client.enqueue("pane.get", { result: { type: "pane_info", pane: { scroll: { viewport_rows: 40 } } } });
  client.enqueue("pane.get", { result: { type: "pane_info", pane: { scroll: { viewport_rows: 40 } } } });
  const world = actionWorld(client);

  for (const [requestId, source, lines] of [
    ["recent-over", "recent", 1_000],
    ["visible-over", "visible", 200],
    ["recent-at-cap", "recent", 1_000],
  ] as const) {
    world.executor.receive(actionRequest("pane.read", { paneId: "pane-a", source, lines }, requestId), world.link);
    await flushActionWork(40);
  }

  const results = replies(world.link).map((reply) => [
    reply.requestId,
    reply.outcome === "ok" ? reply.result : reply.outcome,
  ]);
  assert.deepEqual(results, [
    ["recent-over", { text: `${rows(1_001).slice(1).join("\r\n")}\r\n`, truncated: true, coverage: "limit-reached" }],
    ["visible-over", { text: rows(201).slice(1).join("\n"), truncated: true }],
    // Test contract corrected because: a recent reply that fills the request cannot prove the pane holds
    // no more, whatever herdr's flag says, so it reads as truncated (CAI-2093).
    ["recent-at-cap", { text: rows(1_000).join("\n"), truncated: true, coverage: "limit-reached" }],
  ]);
});

type HeldPane = Readonly<{
  heldRows: number;
  viewportRows: number;
  // Whether a read taller than the screen collapses to it, as herdr 0.9.1 does at random on agent
  // panes at any size above the screen, not only above the held count (CAI-2134).
  collapses: () => boolean;
  // Clock time each pane.read takes, by its zero-based index and requested lines; the fake fails a
  // read that would pass its deadline, as the real client does.
  readMs?: (readIndex: number, lines: number) => number;
  // The rows held when each pane.read runs, for a pane that grows or clears between reads.
  heldAtRead?: (readIndex: number) => number;
  reportsViewport?: boolean;
  // Whether pane.get names an agent in the pane; a shell pane has none.
  agent?: boolean;
  // Runs before each daemon call is answered, so a test can resize the screen between calls.
  beforeCall?: (method: string, client: HeldPaneDaemonClient) => void;
}>;

const heldRow = (rowNumber: number): string => `row ${String(rowNumber)}`;

function newestHeldRows(heldRows: number, count: number): string {
  const rows = Array.from({ length: count }, (_unused, index) => heldRow(heldRows - count + index + 1));
  return rows.length === 0 ? "" : `${rows.join("\n")}\n`;
}

/** Answers pane.read and pane.get from a pane holding `heldRows` rows, as herdr 0.9.1 does. */
class HeldPaneDaemonClient extends FakeDaemonClient {
  public readonly pane: HeldPane;
  private readonly clock: FakeClock | undefined;
  private readCount = 0;
  public readonly heldByRead: number[] = [];
  public readonly collapsedByRead: boolean[] = [];
  public viewportNow: number;

  public constructor(pane: HeldPane, clock?: FakeClock) {
    super();
    this.pane = pane;
    this.clock = clock;
    this.viewportNow = pane.viewportRows;
  }

  public override request(
    nodeId: string,
    method: string,
    params: Readonly<Record<string, unknown>>,
    expectedResultType: string,
    options: DaemonRequestOptions = {},
  ): Promise<DaemonResult> {
    this.pane.beforeCall?.(method, this);
    if (method === "pane.get") {
      const scroll = this.pane.reportsViewport === false ? {} : { viewport_rows: this.viewportNow };
      const agent = this.pane.agent === false ? {} : { agent: "claude" };
      this.enqueue(method, { result: { type: "pane_info", pane: { ...agent, scroll } } });
    } else if (method === "pane.read") {
      const lines = params.lines as number;
      const readMs = this.pane.readMs?.(this.readCount, lines) ?? 0;
      const heldRows = this.pane.heldAtRead?.(this.readCount) ?? this.pane.heldRows;
      this.heldByRead.push(heldRows);
      this.readCount += 1;
      const deadlineAtMs = options.deadline?.atMs;
      if (this.clock !== undefined && deadlineAtMs !== undefined && this.clock.nowMs + readMs > deadlineAtMs) {
        const clock = this.clock;
        this.collapsedByRead.push(false);
        // The read is sent, then herdr outlasts its deadline, as a real slow read does.
        this.enqueue(method, {
          afterAdmission: () => clock.advance(Math.max(0, deadlineAtMs - clock.nowMs)),
          error: new HerdrDaemonClientError("deadline-exceeded", "fake read passed its deadline"),
        });
        return super.request(nodeId, method, params, expectedResultType, options);
      }
      this.clock?.advance(readMs);
      const collapsed = lines > this.viewportNow && this.pane.collapses();
      this.collapsedByRead.push(collapsed);
      const rows = Math.min(heldRows, collapsed ? this.viewportNow : lines);
      this.enqueue(method, {
        result: {
          type: "pane_read",
          // herdr 0.9.1's measured flag: true only when a read reached scrollback and filled, false on a collapse.
          read: { text: newestHeldRows(heldRows, rows), truncated: !collapsed && lines > this.viewportNow && lines <= heldRows },
        },
      });
    }
    return super.request(nodeId, method, params, expectedResultType, options);
  }
}

type RecentReadOutcome = Readonly<{
  result: unknown;
  reply: ConnectorActionReplyFrame | undefined;
  client: HeldPaneDaemonClient;
  diagnostics: readonly string[];
}>;

/**
 * Cairn pane.resize actions against a held pane: each applies its rows the moment it is sent and
 * settles when `finishOldest` runs, optionally after herdr restores the earlier height.
 */
class CairnResizes {
  public world: ActionWorld | undefined;
  private readonly client: HeldPaneDaemonClient;
  private readonly plans: boolean[] = [];
  private readonly running: Array<() => void> = [];
  private started = 0;

  public constructor(client: HeldPaneDaemonClient) {
    this.client = client;
  }

  public readonly resizePane: NonNullable<ActionExecutorOptions["resizePane"]> = async (request) => {
    const reverts = this.plans.shift() ?? false;
    const previousRows = this.client.viewportNow;
    this.client.viewportNow = request.rows;
    await new Promise<void>((resolve) => {
      this.running.push(() => {
        if (reverts) {
          this.client.viewportNow = previousRows;
        }
        resolve();
      });
    });
    return { kind: reverts ? "reverted" : "applied", geometry: { columns: 80, rows: this.client.viewportNow } };
  };

  public get runningCount(): number {
    return this.running.length;
  }

  public start(rows: number, reverts: boolean): void {
    assert.ok(this.world !== undefined);
    this.plans.push(reverts);
    this.started += 1;
    this.world.executor.receive(
      actionRequest("pane.resize", { paneId: "pane-a", columns: 80, rows }, `resize-${String(this.started)}`),
      this.world.link,
    );
  }

  public finishOldest(): void {
    this.running.shift()?.();
  }
}

async function readRecent(
  pane: HeldPane,
  lines: number,
  clock?: FakeClock,
  budgetMs = MAX_BUDGET_MILLISECONDS,
  withResizes?: (resizes: CairnResizes) => void,
): Promise<RecentReadOutcome> {
  const client = new HeldPaneDaemonClient(pane, clock);
  const resizes = new CairnResizes(client);
  const diagnostics: string[] = [];
  const world = actionWorld(client, {
    diagnostics,
    maxBudgetMilliseconds: Math.max(MAX_BUDGET_MILLISECONDS, budgetMs),
    ...(clock === undefined ? {} : { clock }),
    wallClock: () => new Date("2026-09-28T18:05:00.000Z"),
    resizePane: resizes.resizePane,
  });
  resizes.world = world;
  withResizes?.(resizes);
  world.executor.receive(
    actionRequest("pane.read", { paneId: "pane-a", source: "recent", lines }, "held-read", budgetMs),
    world.link,
  );
  await flushActionWork(400);
  while (resizes.runningCount > 0) {
    resizes.finishOldest();
  }
  await flushActionWork(40);
  const reply = replies(world.link).find((frame) => frame.requestId === "held-read");
  return {
    result: reply?.outcome === "ok" ? reply.result : undefined,
    reply,
    client,
    diagnostics: diagnostics.filter((line) => !line.includes("pane.resize")),
  };
}

const readLines = (client: HeldPaneDaemonClient): unknown[] =>
  client.calls.filter((call) => call.method === "pane.read").map((call) => call.params.lines);

// About 2.5 ms per row asked above the screen, and a collapse costs as much as a full read: wM6:p9D
// on the Mac, 2026-09-28 (reports/2026-09-27-gap-review/cai-2134/measure-raw.jsonl).
const measuredReadMs = (heldRows: number, viewportRows: number) => (_readIndex: number, lines: number): number =>
  lines <= viewportRows ? 100 : 2.5 * Math.min(lines, heldRows) + 200;

void test("a Cairn resize that grows the screen and is reverted inside one read cannot pass a collapse off as complete", async () => {
  let resizesRef: CairnResizes | undefined;
  const { result } = await readRecent(
    {
      heldRows: 883,
      viewportRows: 4,
      collapses: () => true,
      beforeCall: (method, daemon) => {
        if (method === "pane.read" && daemon.heldByRead.length === 0) {
          resizesRef?.start(34, true);
        } else if (method === "pane.get" && daemon.heldByRead.length === 1) {
          resizesRef?.finishOldest();
        }
      },
    },
    549,
    undefined,
    MAX_BUDGET_MILLISECONDS,
    (resizes) => {
      resizesRef = resizes;
    },
  );

  // The tallest reply was the 34-row transient screen, taller than any screen sampled, so unconfirmed.
  assert.deepEqual(result, { text: newestHeldRows(883, 34), truncated: true, coverage: "unconfirmed" });
});

void test("a long agent pane whose first read collapses returns its held history within the budget", async () => {
  // wM6:p9D: 606 rows on an 89-row screen; the first 1,000-row read returned only the screen.
  let reads = 0;
  const clock = new FakeClock();
  const { result, client } = await readRecent(
    { heldRows: 606, viewportRows: 89, collapses: () => (reads += 1) === 1, readMs: measuredReadMs(606, 89) },
    1_000,
    clock,
    15_000,
  );

  assert.deepEqual(result, { text: newestHeldRows(606, 606), truncated: false, coverage: "complete" });
  assert.deepEqual(readLines(client), [1_000, 1_000]);
  assert.ok(clock.nowMs <= 15_000);
});

void test("a pane whose every read collapses, even at 90 rows, is never marked complete", async () => {
  // The repro's silent success: 90-row reads of wM6:p9D returned the 89-row screen with herdr's flag false.
  const { result, client } = await readRecent({ heldRows: 606, viewportRows: 89, collapses: () => true }, 1_000);

  assert.deepEqual(result, { text: newestHeldRows(606, 89), truncated: true, coverage: "screen-only" });
  assert.deepEqual(readLines(client), [1_000, 1_000, 1_000]);
});

void test("a screen that shrinks after a collapsed read cannot pass the collapse off as the whole history", async () => {
  // A browser opening the agent page refits the pane from 89 to 70 rows while the read is in flight.
  const { result } = await readRecent(
    {
      heldRows: 606,
      viewportRows: 89,
      collapses: () => true,
      beforeCall: (method, daemon) => {
        if (method === "pane.get" && daemon.heldByRead.length === 1) {
          daemon.viewportNow = 70;
        }
      },
    },
    1_000,
  );

  const reply = result as Readonly<{ text: string; truncated: boolean }>;
  assert.equal(reply.truncated, true);
  assert.equal(reply.text, newestHeldRows(606, 89));
});

void test("a first read slower than the budget refuses as budget-expired, never unknown", async () => {
  const clock = new FakeClock();
  const { reply, diagnostics } = await readRecent(
    { heldRows: 606, viewportRows: 89, collapses: () => false, readMs: () => 20_000 },
    1_000,
    clock,
    15_000,
  );

  assert.equal(reply?.outcome, "refused");
  assert.deepEqual(reply?.outcome === "refused" ? reply.reason : undefined, { code: "budget-expired" });
  assert.ok(clock.nowMs < 15_000, `settled at ${String(clock.nowMs)} ms`);
  assert.match(diagnostics.join("\n"), /pane\.read settled pane=pane-a source=recent lines=1000 outcome=refused:budget-expired cause=ActionRefusalError:budget-expired .* reads=0 /u);
});

void test("a Codex pane that returns more than a screen reads in one daemon read as complete", async () => {
  const { result, client } = await readRecent({ heldRows: 170, viewportRows: 40, collapses: () => false }, 1_000);

  assert.deepEqual(result, { text: newestHeldRows(170, 170), truncated: false, coverage: "complete" });
  assert.deepEqual(client.calls.map((call) => call.method), ["pane.get", "pane.read", "pane.get"]);
});

void test("pane.occupancy falls back to process_info only after agent_not_found, and says the record is absent", async context => {
  const client = new FakeDaemonClient();
  client.enqueue("agent.get", {
    error: new HerdrDaemonResponseError("agent_not_found", "not found"),
  });
  client.enqueue("pane.process_info", { result: processInfoResult(shellAloneProcessInfo()) });
  const world = actionWorld(client);

  world.executor.receive(
    actionRequest("pane.occupancy", { paneId: "pane-a" }, "occupancy-empty"),
    world.link,
  );
  await flushActionWork();

  assert.deepEqual(successfulResult(world.link), {
    status: "empty",
    agentRecord: "absent",
  });

  await context.test("foreground work that starts after occupancy survives a conditional pane close", async () => {
    client.enqueue("pane.close", { result: { type: "ok" }, beforeAdmission: () => {
      client.enqueue("agent.get", { error: new HerdrDaemonResponseError("agent_not_found", "not found") });
      client.enqueue("pane.process_info", { result: processInfoResult(startupChildProcessInfo()) });
    } });
    const frame = actionRequest("pane.close", { paneId: "pane-a", requireEmpty: true }, "guarded-close");
    const close = parseSidecarFrame(JSON.stringify(frame));
    assert.equal(close.type, "connector.action.request");
    world.executor.receive(close, world.link);
    await flushActionWork();
    assert.equal(client.calls.some(call => call.method === "pane.close" && call.written), false, "foreground pane was closed");
    assert.deepEqual(replyReason(replies(world.link)[1]), { code: "busy" });
  });

  const occupiedClient = new FakeDaemonClient();
  occupiedClient.enqueue("agent.get", {
    error: new HerdrDaemonResponseError("agent_not_found", "not found"),
  });
  occupiedClient.enqueue("pane.process_info", {
    result: processInfoResult(startupChildProcessInfo()),
  });
  const occupiedWorld = actionWorld(occupiedClient);
  occupiedWorld.executor.receive(
    actionRequest("pane.occupancy", { paneId: "pane-a" }, "occupancy-child"),
    occupiedWorld.link,
  );
  await flushActionWork();

  assert.deepEqual(successfulResult(occupiedWorld.link), {
    status: "occupied",
    agentRecord: "absent",
  });

  const unreadableClient = new FakeDaemonClient();
  unreadableClient.enqueue("agent.get", {
    error: new HerdrDaemonResponseError("agent_not_found", "not found"),
  });
  unreadableClient.enqueue("pane.process_info", {
    result: processInfoResult({ shell_pid: 42, foreground_processes: [] }),
  });
  const unreadableWorld = actionWorld(unreadableClient);
  unreadableWorld.executor.receive(
    actionRequest("pane.occupancy", { paneId: "pane-a" }, "occupancy-unreadable"),
    unreadableWorld.link,
  );
  await flushActionWork();

  assert.deepEqual(successfulResult(unreadableWorld.link), {
    status: "unknown",
    detail: "pane.process_info did not identify a shell or foreground process",
    agentRecord: "absent",
  });

  const refusedClient = new FakeDaemonClient();
  refusedClient.enqueue("agent.get", {
    error: new HerdrDaemonResponseError("permission_denied", "not allowed"),
  });
  const refusedWorld = actionWorld(refusedClient);
  refusedWorld.executor.receive(
    actionRequest("pane.occupancy", { paneId: "pane-a" }, "occupancy-refused"),
    refusedWorld.link,
  );
  await flushActionWork();

  assert.deepEqual(replies(refusedWorld.link)[0], {
    type: "connector.action.reply",
    requestId: "occupancy-refused",
    action: "pane.occupancy",
    outcome: "unknown",
  });
  assert.equal(refusedClient.calls.length, 1, "a non-not-found error does not fall back");
});

void test("the daemon no-effect refusal table covers each action-specific code", async () => {
  const cases = [
    {
      action: "agent.start",
      method: "agent.start",
      payload: { paneId: "pane-a", name: "agent-a", kind: "codex", args: [] },
      daemonCode: "agent_pane_busy",
      refusalCode: "busy",
    },
    {
      action: "agent.start",
      method: "agent.start",
      payload: { paneId: "pane-a", name: "agent-a", kind: "codex", args: [] },
      daemonCode: "agent_name_taken",
      refusalCode: "name-taken",
    },
    {
      action: "agent.start",
      method: "agent.start",
      payload: { paneId: "pane-a", name: "agent-a", kind: "codex", args: [] },
      daemonCode: "invalid_agent_name",
      refusalCode: "invalid-name",
    },
    {
      action: "agent.start",
      method: "agent.start",
      payload: { paneId: "pane-a", name: "agent-a", kind: "codex", args: [] },
      daemonCode: "unsupported_agent_kind",
      refusalCode: "daemon-refused",
    },
    {
      action: "agent.start",
      method: "agent.start",
      payload: { paneId: "pane-a", name: "agent-a", kind: "codex", args: [] },
      daemonCode: "invalid_agent_argument",
      refusalCode: "daemon-refused",
    },
    {
      action: "agent.start",
      method: "agent.start",
      payload: { paneId: "pane-a", name: "agent-a", kind: "codex", args: [] },
      daemonCode: "invalid_agent_timeout",
      refusalCode: "daemon-refused",
    },
    {
      action: "pane.occupancy",
      method: "agent.get",
      payload: { paneId: "pane-a" },
      daemonCode: "pane_not_found",
      refusalCode: "not-found",
    },
    {
      action: "pane.read",
      method: "pane.read",
      payload: { paneId: "pane-a", source: "visible", lines: 80 },
      daemonCode: "pane_not_found",
      refusalCode: "not-found",
    },
    {
      action: "pane.input",
      method: "pane.send_text",
      payload: { paneId: "pane-a", text: "hello" },
      daemonCode: "pane_not_found",
      refusalCode: "not-found",
    },
    {
      action: "pane.keys",
      method: "pane.send_keys",
      payload: { paneId: "pane-a", keys: ["enter"] },
      daemonCode: "pane_not_found",
      refusalCode: "not-found",
    },
    {
      action: "pane.keys",
      method: "pane.send_keys",
      payload: { paneId: "pane-a", keys: ["enter"] },
      daemonCode: "invalid_key",
      refusalCode: "invalid-payload",
    },
    {
      action: "pane.close",
      method: "pane.close",
      payload: { paneId: "pane-a" },
      daemonCode: "pane_not_found",
      refusalCode: "not-found",
    },
    {
      action: "pane.close",
      method: "pane.close",
      payload: { paneId: "pane-a" },
      daemonCode: "confirmation_required",
      refusalCode: "daemon-refused",
    },
  ] as const;
  for (const daemonCase of cases) {
    const client = new FakeDaemonClient();
    client.enqueue(daemonCase.method, {
      error: new HerdrDaemonResponseError(daemonCase.daemonCode, "scripted daemon error"),
    });
    const world = actionWorld(client);
    world.executor.receive(
      actionRequest(daemonCase.action, daemonCase.payload, `daemon-${daemonCase.daemonCode}`),
      world.link,
    );
    await flushActionWork();

    assert.deepEqual(refusalReason(world.link), { code: daemonCase.refusalCode }, daemonCase.daemonCode);
    assert.equal(client.calls[0]?.written, true, "the table applies after the daemon write");
  }

  const unknownClient = new FakeDaemonClient();
  unknownClient.enqueue("pane.close", {
    error: new HerdrDaemonResponseError("future_daemon_failure", "scripted daemon error"),
  });
  const unknownWorld = actionWorld(unknownClient);
  unknownWorld.executor.receive(
    actionRequest("pane.close", { paneId: "pane-a" }, "daemon-future"),
    unknownWorld.link,
  );
  await flushActionWork();
  assert.deepEqual(replies(unknownWorld.link)[0], {
    type: "connector.action.reply",
    requestId: "daemon-future",
    action: "pane.close",
    outcome: "unknown",
  });
});

void test("a prompt to a Gemini agent rests on the proof already made, not on one its own short time can't hold", async () => {
  const client = new FakeDaemonClient();
  const reused: unknown[] = [];
  // Stands for a Windows proof that outlasts the prompt: only the kept one answers in time.
  const unroutedGemini = { tracks: () => true, refusal: (...args: readonly unknown[]) => {
    reused.push(args[6]);
    return Promise.resolve(args[6] === true ? undefined : "agy-could-not-check" as const);
  } };
  const world = actionWorld(client, { unroutedGemini: unroutedGemini as unknown as NonNullable<ActionExecutorOptions["unroutedGemini"]> });
  client.enqueue("agent.prompt", { result: { type: "agent_prompted" } });
  world.executor.receive(actionRequest("agent.prompt", { paneId: "pane-a", text: "hello" }, "gemini-prompt"), world.link);
  await flushActionWork();
  assert.deepEqual(reused, [true]);
  assert.equal(client.calls[0]?.written, true);
});

void test("agent.prompt refuses pre-input rejections while preserving later handler errors as unknown", async () => {
  for (const [daemonCode, message, refusalCode] of [
    ["agent_not_found", "agent target pane-a not found", "not-found"],
    ["agent_blocked", "agent pane-a is blocked and requires interactive input", "daemon-refused"],
  ] as const) {
    const client = new FakeDaemonClient();
    const world = actionWorld(client);
    client.enqueue("agent.prompt", { error: new HerdrDaemonResponseError(daemonCode, message) });
    world.executor.receive(actionRequest("agent.prompt", { paneId: "pane-a", text: "/model" }, daemonCode), world.link);
    await flushActionWork();
    assert.deepEqual(refusalReason(world.link), { code: refusalCode }, daemonCode);
    assert.equal(client.calls[0]?.written, true);
  }
  for (const daemonCode of ["agent_not_found", "agent_prompt_stalled", "timeout"]) {
    const client = new FakeDaemonClient();
    client.enqueue("agent.prompt", { error: new HerdrDaemonResponseError(daemonCode, "agent prompt handler could not find the active agent") });
    const world = actionWorld(client);
    world.executor.receive(actionRequest("agent.prompt", { paneId: "pane-a", text: "/model" }, daemonCode), world.link);
    await flushActionWork();
    assert.deepEqual(replies(world.link)[0], {
      type: "connector.action.reply", requestId: daemonCode, action: "agent.prompt", outcome: "unknown",
    });
  }
});

void test("directory.list returns its typed result and refuses an unconfigured root", async () => {
  const listing: DirectoryListingPort & Readonly<{ hasConfiguredRoot(): boolean }> = {
    hasConfiguredRoot: () => true,
    list: (message): Promise<ServerMessage> => Promise.resolve({
        type: "directory.listing",
        requestId: message.requestId,
        nodeId: message.nodeId,
        relativePath: message.relativePath,
        absolutePath: "/configured/src",
        directories: [{ name: "child", relativePath: "child" }],
        truncated: false,
      }),
  };
  const client = new FakeDaemonClient();
  const world = actionWorld(client, { directoryListing: listing });
  world.executor.receive(
    actionRequest("directory.list", { relativePath: "src" }, "directory"),
    world.link,
  );
  await flushActionWork();
  assert.deepEqual(successfulResult(world.link), {
    relativePath: "src",
    absolutePath: "/configured/src",
    directories: [{ name: "child", relativePath: "child" }],
    truncated: false,
  });
  assert.equal(client.calls.length, 0, "directory access is local to the connector");

  const noRootListing: DirectoryListingPort & Readonly<{ hasConfiguredRoot(): boolean }> = {
    hasConfiguredRoot: () => false,
    list: () => Promise.reject(new Error("the no-root refusal must happen before listing")),
  };
  const noRootWorld = actionWorld(new FakeDaemonClient(), { directoryListing: noRootListing });
  noRootWorld.executor.receive(
    actionRequest("directory.list", { relativePath: "" }, "directory-no-root"),
    noRootWorld.link,
  );
  await flushActionWork();
  assert.deepEqual(replies(noRootWorld.link)[0], {
    type: "connector.action.reply",
    requestId: "directory-no-root",
    action: "directory.list",
    outcome: "refused",
    reason: { code: "no-root-configured" },
  });
});

void test("directory.list maps its typed path errors to refusal codes", async () => {
  const directoryErrorCases = [
    { code: "path-outside-root", expectedCode: "path-outside-root" },
    { code: "not-found", expectedCode: "not-found" },
    { code: "machine-not-local", expectedCode: "not-found" },
    { code: "internal", expectedCode: "internal" },
  ] as const;
  for (const directoryErrorCase of directoryErrorCases) {
    const client = new FakeDaemonClient();
    const listing: DirectoryListingPort & Readonly<{ hasConfiguredRoot(): boolean }> = {
      hasConfiguredRoot: () => true,
      list: (message): Promise<ServerMessage> => Promise.resolve({
        type: "error",
        requestId: message.requestId,
        code: directoryErrorCase.code,
        message: "directory failure",
      }),
    };
    const world = actionWorld(client, { directoryListing: listing });
    world.executor.receive(
      actionRequest("directory.list", { relativePath: "src" }, `directory-${directoryErrorCase.code}`),
      world.link,
    );
    await flushActionWork();

    assert.deepEqual(refusalReason(world.link), { code: directoryErrorCase.expectedCode });
    assert.equal(client.calls.length, 0, "directory errors do not reach the daemon");
  }
});

void test("unsupported, over-budget, duplicate, foreign-node, and full outstanding requests do not write", async () => {
  const unsupportedClient = new FakeDaemonClient();
  const unsupportedWorld = actionWorld(unsupportedClient, { supportedActions: ["pane.input"] });
  unsupportedWorld.executor.receive(
    actionRequest("pane.keys", { paneId: "pane-a", keys: ["enter"] }, "unsupported"),
    unsupportedWorld.link,
  );
  await flushActionWork();
  assert.equal(unsupportedClient.calls.length, 0);
  assert.deepEqual(replies(unsupportedWorld.link)[0], {
    type: "connector.action.reply",
    requestId: "unsupported",
    action: "pane.keys",
    outcome: "unsupported",
    reason: { code: "unsupported-action" },
  });

  const overBudgetClient = new FakeDaemonClient();
  const overBudgetWorld = actionWorld(overBudgetClient, { maxBudgetMilliseconds: 100 });
  overBudgetWorld.executor.receive(
    actionRequest("pane.input", { paneId: "pane-a", text: "x" }, "over-budget", 101),
    overBudgetWorld.link,
  );
  await flushActionWork();
  assert.equal(overBudgetClient.calls.length, 0);
  assert.deepEqual(replies(overBudgetWorld.link)[0], {
    type: "connector.action.reply",
    requestId: "over-budget",
    action: "pane.input",
    outcome: "refused",
    reason: { code: "budget-too-large" },
  });

  const boundedClient = new FakeDaemonClient();
  boundedClient.enqueue("pane.send_text", { deferAdmission: true });
  const boundedDiagnostics: string[] = [];
  const boundedWorld = actionWorld(boundedClient, {
    maxOutstandingActions: 1,
    diagnostics: boundedDiagnostics,
  });
  const firstRequest = actionRequest("pane.input", { paneId: "pane-a", text: "first" }, "first");
  boundedWorld.executor.receive(firstRequest, boundedWorld.link);
  await flushActionWork();
  boundedWorld.executor.receive(
    actionRequest("pane.input", { paneId: "pane-a", text: "second" }, "second"),
    boundedWorld.link,
  );
  boundedWorld.executor.receive(firstRequest, boundedWorld.link);
  await flushActionWork();
  assert.equal(boundedClient.calls.length, 1);
  assert.deepEqual(replies(boundedWorld.link), [
    {
      type: "connector.action.reply",
      requestId: "second",
      action: "pane.input",
      outcome: "refused",
      reason: { code: "busy" },
    },
  ]);
  const firstCall = boundedClient.calls[0];
  assert.ok(firstCall !== undefined);
  firstCall.admit();
  firstCall.complete({ type: "ok" });
  await flushActionWork();
  boundedWorld.executor.receive(firstRequest, boundedWorld.link);
  await flushActionWork();
  assert.equal(boundedClient.calls.length, 1);
  assert.deepEqual(replies(boundedWorld.link), [
    {
      type: "connector.action.reply",
      requestId: "second",
      action: "pane.input",
      outcome: "refused",
      reason: { code: "busy" },
    },
    {
      type: "connector.action.reply",
      requestId: "first",
      action: "pane.input",
      outcome: "ok",
      result: { accepted: true },
    },
  ]);
  assert.match(boundedDiagnostics.join("\n"), /dropping duplicate action request first/u);

  const foreignClient = new FakeDaemonClient();
  const foreignWorld = actionWorld(foreignClient);
  foreignWorld.executor.receive(
    { ...actionRequest("pane.input", { paneId: "pane-a", text: "x" }, "foreign"), nodeId: "node-b" },
    foreignWorld.link,
  );
  await flushActionWork();
  assert.equal(foreignClient.calls.length, 0);
  assert.deepEqual(replies(foreignWorld.link)[0], {
    type: "connector.action.reply",
    requestId: "foreign",
    action: "pane.input",
    outcome: "refused",
    reason: { code: "not-authorized" },
  });
});

void test("cancel refuses an unsent action and cannot interrupt a written action", async () => {
  const unsentClient = new FakeDaemonClient();
  unsentClient.enqueue("pane.send_text", { deferAdmission: true });
  const unsentWorld = actionWorld(unsentClient);
  unsentWorld.executor.receive(
    actionRequest("pane.input", { paneId: "pane-a", text: "unsent" }, "unsent"),
    unsentWorld.link,
  );
  await flushActionWork();
  unsentWorld.executor.receive(
    actionRequest("cancel", { targetRequestId: "unsent" }, "cancel-unsent"),
    unsentWorld.link,
  );
  await flushActionWork();
  assert.deepEqual(replies(unsentWorld.link).map((reply) => ({ requestId: reply.requestId, outcome: reply.outcome })), [
    { requestId: "unsent", outcome: "refused" },
    { requestId: "cancel-unsent", outcome: "ok" },
  ]);
  assert.equal(unsentClient.calls[0]?.written, false);

  const writtenClient = new FakeDaemonClient();
  writtenClient.enqueue("pane.send_text", { deferAdmission: true });
  const writtenWorld = actionWorld(writtenClient);
  writtenWorld.executor.receive(
    actionRequest("pane.input", { paneId: "pane-a", text: "written" }, "written"),
    writtenWorld.link,
  );
  await flushActionWork();
  const writtenCall = writtenClient.calls[0];
  assert.ok(writtenCall !== undefined);
  writtenCall.admit();
  await flushActionWork();
  writtenWorld.executor.receive(
    actionRequest("cancel", { targetRequestId: "written" }, "cancel-written"),
    writtenWorld.link,
  );
  await flushActionWork();
  assert.deepEqual(replies(writtenWorld.link).at(-1), {
    type: "connector.action.reply",
    requestId: "cancel-written",
    action: "cancel",
    outcome: "ok",
    result: { targetRequestId: "written", cancelled: false },
  });
  writtenCall.complete({ type: "ok" });
  await flushActionWork();
  assert.deepEqual(replies(writtenWorld.link).filter((reply) => reply.requestId === "written"), [
    {
      type: "connector.action.reply",
      requestId: "written",
      action: "pane.input",
      outcome: "ok",
      result: { accepted: true },
    },
  ]);
});

void test("daemon disconnect settles unsent as refused and sent as unknown exactly once", async () => {
  const unsentClient = new FakeDaemonClient();
  unsentClient.enqueue("pane.send_text", { deferAdmission: true });
  const unsentWorld = actionWorld(unsentClient);
  unsentWorld.executor.receive(
    actionRequest("pane.input", { paneId: "pane-a", text: "unsent" }, "daemon-unsent"),
    unsentWorld.link,
  );
  await flushActionWork();
  unsentClient.calls[0]?.fail(new HerdrDaemonClientError("transport", "daemon closed"));
  await flushActionWork();
  assert.deepEqual(refusalReason(unsentWorld.link), {
    code: "transport-failed",
  });

  const sentClient = new FakeDaemonClient();
  sentClient.enqueue("pane.send_text", { deferAdmission: true });
  const sentWorld = actionWorld(sentClient);
  sentWorld.executor.receive(
    actionRequest("pane.input", { paneId: "pane-a", text: "sent" }, "daemon-sent"),
    sentWorld.link,
  );
  await flushActionWork();
  const sentCall = sentClient.calls[0];
  assert.ok(sentCall !== undefined);
  sentCall.admit();
  sentCall.fail(new HerdrDaemonClientError("transport", "daemon closed"));
  sentCall.complete({ type: "ok" });
  await flushActionWork();
  assert.deepEqual(replies(sentWorld.link).filter((reply) => reply.requestId === "daemon-sent"), [
    {
      type: "connector.action.reply",
      requestId: "daemon-sent",
      action: "pane.input",
      outcome: "unknown",
    },
  ]);
});

void test("a reply after control-link replacement is dropped from the stale originating link", async () => {
  const client = new FakeDaemonClient();
  client.enqueue("pane.send_text", { deferAdmission: true });
  const world = actionWorld(client);
  world.executor.receive(
    actionRequest("pane.input", { paneId: "pane-a", text: "late" }, "late-reply"),
    world.link,
  );
  await flushActionWork();
  const call = client.calls[0];
  assert.ok(call !== undefined);
  call.admit();
  world.setCurrentLink({ send: () => undefined });
  call.complete({ type: "ok" });
  await flushActionWork();

  assert.deepEqual(replies(world.link), []);
  assert.equal(world.executor.outstandingCount, 0);
});

void test("refusals preserve replay history and evictions log one counted summary per minute", async () => {
  const client = new FakeDaemonClient();
  const diagnostics: string[] = [];
  const world = actionWorld(client, { diagnostics });
  const originalRequest = actionRequest(
    "pane.input",
    { paneId: "pane-a", text: "original" },
    "refused-burst-original",
  );

  client.enqueue("pane.send_text", { result: { type: "ok" } });
  world.executor.receive(originalRequest, world.link);
  await flushActionWork();
  assert.equal(client.calls.length, 1);
  assert.equal(replayHorizonRequestIdCount(world.executor), 1);

  for (let requestNumber = 0; requestNumber < 1_023; requestNumber += 1) {
    world.executor.receive(
      actionRequest(
        "pane.input",
        { paneId: "pane-a", text: "refused" },
        `refused-${String(requestNumber)}`,
        0,
      ),
      world.link,
    );
  }
  assert.equal(replayHorizonRequestIdCount(world.executor), 1);

  world.executor.receive(originalRequest, world.link);
  await flushActionWork();
  assert.equal(client.calls.length, 1, "1,023 refused ids do not evict the settled id");
  assert.equal(replies(world.link).filter((reply) => reply.requestId === originalRequest.requestId).length, 1);
  assert.equal(diagnostics.filter((message) => message.includes("replay horizon")).length, 0);

  world.executor.receive(
    actionRequest("pane.input", { paneId: "pane-a", text: "refused" }, "refused-1023", 0),
    world.link,
  );
  world.executor.receive(originalRequest, world.link);
  await flushActionWork();
  assert.equal(client.calls.length, 1, "1,024 refused ids still do not evict the settled id");
  assert.equal(replies(world.link).filter((reply) => reply.requestId === originalRequest.requestId).length, 1);
  assert.equal(replayHorizonRequestIdCount(world.executor), 1);

  for (let requestNumber = 0; requestNumber < REPLAY_HORIZON_SIZE + 7; requestNumber += 1) {
    client.enqueue("pane.send_text", { result: { type: "ok" } });
    const admitted = actionRequest("pane.input", { paneId: "pane-a", text: "admitted" }, `admitted-${requestNumber}`);
    world.executor.receive(admitted, world.link);
    await flushActionWork();
  }
  assert.equal(replayHorizonRequestIdCount(world.executor), REPLAY_HORIZON_SIZE);

  assert.equal(diagnostics.filter((message) => message.includes("replay horizon")).length, 0);
  world.clock.advance(60_000);
  client.enqueue("pane.send_text", { result: { type: "ok" } });
  world.executor.receive(originalRequest, world.link);
  await flushActionWork();
  assert.equal(client.calls.length, REPLAY_HORIZON_SIZE + 9);
  assert.equal(replies(world.link).filter((reply) => reply.requestId === originalRequest.requestId).length, 2);
  assert.deepEqual(diagnostics.filter((message) => message.includes("replay horizon")), [
    "action replay horizon dropped 9 oldest request ids for one control leg",
  ]);
});

/**
 * Every way an entry can stop being runnable while the debounce window is open. Each verdict is
 * read at the far end of the window, so none of them reaches the daemon.
 */
const RESIZE_WINDOW_REFUSALS = [
  { label: "a cancel", stale: (world: ActionWorld) => {
    world.executor.receive(
      actionRequest("cancel", { targetRequestId: "resize" }, "cancel"),
      world.link,
    );
  } },
  { label: "a replaced leg", stale: (world: ActionWorld) => {
    world.setCurrentLink(undefined);
  } },
  { label: "an expired budget", stale: (world: ActionWorld) => {
    world.clock.advance(MAX_BUDGET_MILLISECONDS + 1);
  } },
  { label: "a fence raise", fenceVerdict: "stale-fence" },
  { label: "a newer daemon generation", fenceVerdict: "stale-daemon-generation" },
] as const satisfies readonly Readonly<{
  label: string;
  stale?: (world: ActionWorld) => void;
  fenceVerdict?: string;
}>[];

for (const refusal of RESIZE_WINDOW_REFUSALS) {
  void test(`${refusal.label} inside the resize debounce window refuses without opening a connection`, async () => {
    const client = new FakeDaemonClient();
    let connectionsOpened = 0;
    const timerState: { fire: (() => void) | undefined } = { fire: undefined };
    const fenceState = { verdict: "ok" as string };
    const debouncer = new PaneResizeDebouncer({
      apply: () => {
        connectionsOpened += 1;
        return Promise.resolve({
          kind: "applied" as const,
          geometry: { columns: 180, rows: 50 },
        });
      },
      timer: (callback) => {
        timerState.fire = callback;
        return () => {
          timerState.fire = undefined;
        };
      },
    });
    const world = actionWorld(client, {
      resizePane: (request, admission) => debouncer.resize(request, admission),
      fence: {
        admit: () => ({ kind: fenceState.verdict }),
        outstandingChanged: () => undefined,
      },
    });

    world.executor.receive(
      actionRequest("pane.resize", { paneId: "pane-a", columns: 180, rows: 50 }, "resize"),
      world.link,
    );
    await flushActionWork();
    assert.equal(connectionsOpened, 0, "the window has not settled yet");

    // The entry stops being runnable only now, while the window is open.
    if ("stale" in refusal && refusal.stale !== undefined) {
      refusal.stale(world);
    }
    if ("fenceVerdict" in refusal && refusal.fenceVerdict !== undefined) {
      fenceState.verdict = refusal.fenceVerdict;
    }
    await flushActionWork();

    timerState.fire?.();
    await flushActionWork();
    assert.equal(connectionsOpened, 0, `${refusal.label} must never reach the daemon`);
  });
}

void test("a resize admitted through the whole window does open exactly one connection", () => {
  // The control for the five refusals above: with nothing stale, the same path reaches the daemon.
  return (async () => {
    const client = new FakeDaemonClient();
    let connectionsOpened = 0;
    const timerState: { fire: (() => void) | undefined } = { fire: undefined };
    const debouncer = new PaneResizeDebouncer({
      apply: () => {
        connectionsOpened += 1;
        return Promise.resolve({
          kind: "applied" as const,
          geometry: { columns: 180, rows: 50 },
        });
      },
      timer: (callback) => {
        timerState.fire = callback;
        return () => {
          timerState.fire = undefined;
        };
      },
    });
    const world = actionWorld(client, {
      resizePane: (request, admission) => debouncer.resize(request, admission),
    });
    world.executor.receive(
      actionRequest("pane.resize", { paneId: "pane-a", columns: 180, rows: 50 }, "resize"),
      world.link,
    );
    await flushActionWork();
    timerState.fire?.();
    await flushActionWork();
    assert.equal(connectionsOpened, 1);
    const reply = replies(world.link).find((entry) => entry.requestId === "resize");
    assert.equal(reply?.outcome, "ok");
  })();
});

type Occupant = Readonly<{ terminalId: string; sessionId: string | null }>;

// One debounce window on a stepped timer, with the pane's occupant readable and changeable.
function occupantWindow(initial: Occupant | undefined): Readonly<{
  world: ReturnType<typeof actionWorld>;
  applied: Readonly<{ columns: number; rows: number }>[];
  setOccupant: (occupant: Occupant | undefined | Error) => void;
  closeWindow: () => Promise<void>;
}> {
  const applied: Readonly<{ columns: number; rows: number }>[] = [];
  let current: Occupant | undefined | Error = initial;
  let fire: (() => void) | undefined;
  const debouncer = new PaneResizeDebouncer({
    apply: (request) => {
      applied.push({ columns: request.columns, rows: request.rows });
      return Promise.resolve({ kind: "applied" as const, geometry: { columns: request.columns, rows: request.rows } });
    },
    readOccupant: () => (current instanceof Error ? Promise.reject(current) : Promise.resolve(current)),
    timer: (callback) => {
      fire = callback;
      return () => {
        fire = undefined;
      };
    },
  });
  const world = actionWorld(new FakeDaemonClient(), {
    resizePane: (request, admission) => debouncer.resize(request, admission),
  });
  return {
    world,
    applied,
    setOccupant: (occupant) => {
      current = occupant;
    },
    closeWindow: async () => {
      await flushActionWork();
      fire?.();
      await flushActionWork();
    },
  };
}

function replyReason(reply: ConnectorActionReplyFrame | undefined): unknown {
  return reply?.outcome === "refused" ? reply.reason : undefined;
}

const firstAgent: Occupant = { terminalId: "term-1", sessionId: "session-1" };
const replacementAgent: Occupant = { terminalId: "term-2", sessionId: "session-2" };

void test("the occupant check writes only what still matches the pane", async (testContext) => {
  await testContext.test("the same agent through the window is written", async () => {
    const window = occupantWindow(firstAgent);
    window.world.executor.receive(
      actionRequest("pane.resize", { paneId: "w1:p1", columns: 120, rows: 40, occupant: firstAgent }, "same"),
      window.world.link,
    );
    await window.closeWindow();
    assert.deepEqual(window.applied, [{ columns: 120, rows: 40 }]);
    assert.equal(replies(window.world.link).find((entry) => entry.requestId === "same")?.outcome, "ok");
  });

  await testContext.test("a new session on the same terminal is another agent", async () => {
    const window = occupantWindow(firstAgent);
    window.world.executor.receive(
      actionRequest("pane.resize", { paneId: "w1:p1", columns: 120, rows: 40, occupant: firstAgent }, "resumed"),
      window.world.link,
    );
    window.setOccupant({ terminalId: "term-1", sessionId: "session-other" });
    await window.closeWindow();
    assert.deepEqual(window.applied, []);
    assert.deepEqual(replyReason(replies(window.world.link).find((entry) => entry.requestId === "resumed")), { code: "not-found" });
  });

  await testContext.test("in one window, the old agent's size is dropped and the new agent's is written", async () => {
    const window = occupantWindow(firstAgent);
    window.world.executor.receive(
      actionRequest("pane.resize", { paneId: "w1:p1", columns: 120, rows: 40, occupant: firstAgent }, "old"),
      window.world.link,
    );
    await flushActionWork();
    window.setOccupant(replacementAgent);
    window.world.executor.receive(
      actionRequest("pane.resize", { paneId: "w1:p1", columns: 90, rows: 30, occupant: replacementAgent }, "new"),
      window.world.link,
    );
    await flushActionWork();
    // The newer request lands last, so an old size written anyway would be the one that is lost.
    window.world.executor.receive(
      actionRequest("pane.resize", { paneId: "w1:p1", columns: 150, rows: 50, occupant: firstAgent }, "old-late"),
      window.world.link,
    );
    await window.closeWindow();
    assert.deepEqual(window.applied, [{ columns: 90, rows: 30 }]);
    const byRequest = new Map(replies(window.world.link).map((entry) => [entry.requestId, entry]));
    assert.equal(byRequest.get("new")?.outcome, "ok");
    assert.deepEqual(replyReason(byRequest.get("old")), { code: "not-found" });
    assert.deepEqual(replyReason(byRequest.get("old-late")), { code: "not-found" });
  });
});

const CLAUDE_ROUTE_FILE = "/srv/routes/teamclaude-settings.json";

function claudeRoute(_account: string | null, kind: string): ReturnType<NonNullable<ActionExecutorOptions["launchRoute"]>> {
  return kind === "claude"
    ? { accepted: true, flags: ["--settings", CLAUDE_ROUTE_FILE] }
    : { accepted: true, flags: ["-c", "model_provider='codex-lb'"] };
}

void test("a launch route comes first on the agent.start line, ahead of the payload args and the connector's flags", async () => {
  const client = new FakeDaemonClient();
  client.enqueue("agent.start", {
    result: { type: "agent_started", agent: { terminal_id: "terminal-a", pane_id: "pane-a" } },
  });
  const world = actionWorld(client, {
    launchRoute: claudeRoute,
    corpusMcpFlags: (kind) => codexCorpusMcpFlags({ kind, host: CORPUS_MCP_HOST, registrations: [] }),
  });

  world.executor.receive(
    actionRequest("agent.start", {
      paneId: "pane-a",
      name: "agent-a",
      kind: "codex",
      args: ["--sandbox", "read-only", "-a", "never"],
      model: "gpt-6.2-sol",
    }, "routed-codex"),
    world.link,
  );
  await flushActionWork();

  assert.deepEqual(client.calls[0]?.params.args, [
    "--no-daemon",
    "-c",
    "model_provider='codex-lb'",
    "--sandbox",
    "read-only",
    "-a",
    "never",
    "-c", "check_for_update_on_startup=false", "-c", "features.plugins=false",
    "-m",
    "gpt-6.2-sol",
    "-c",
    `mcp_servers.cairn-corpus.command='${CORPUS_MCP_HOST.nodePath}'`,
    "-c",
    `mcp_servers.cairn-corpus.args=['${CORPUS_MCP_HOST.serverPath}']`,
    "-c",
    "mcp_servers.cairn-corpus.env.HERDR_PANE_ID='pane-a'",
  ]);
});

void test("a quote in the pane ID leaves the pane setting out, and a Codex start without Cairn's server is unchanged", async () => {
  const usual = ["-c", "check_for_update_on_startup=false", "-c", "features.plugins=false"];
  const corpusFlags = installedCorpusFlags();
  for (const [paneId, flags, expected] of [
    ["pane'a", corpusFlags, ["--no-daemon", ...usual, ...corpusFlags]],
    ["pane-a", [], usual],
  ] as const) {
    const client = new FakeDaemonClient();
    client.enqueue("agent.start", { result: { type: "agent_started", agent: { terminal_id: "terminal-a", pane_id: paneId } } });
    const world = actionWorld(client, { corpusMcpFlags: () => ({ accepted: true, flags }) });
    world.executor.receive(actionRequest("agent.start", { paneId, name: "agent-a", kind: "codex", args: [] }, "own-pane"), world.link);
    await until(() => replies(world.link).length > 0);
    assert.deepEqual(client.calls[0]?.params.args, expected, paneId);
  }
});

void test("a claude launch route passes its settings file and nothing else is added", async () => {
  const client = new FakeDaemonClient();
  client.enqueue("agent.start", {
    result: { type: "agent_started", agent: { terminal_id: "terminal-a", pane_id: "pane-a" } },
  });
  let routedDirectory: string | undefined;
  const world = actionWorld(client, { launchRoute: (account, kind, _paneId, _waitMs, workingDirectory) => {
    routedDirectory = workingDirectory;
    return claudeRoute(account, kind);
  } });

  world.executor.receive(
    actionRequest("agent.start", { paneId: "pane-a", name: "agent-a", kind: "claude", args: [], workingDirectory: "/work/project" }, "routed-claude"),
    world.link,
  );
  await flushActionWork();

  assert.equal(routedDirectory, "/work/project");
  assert.deepEqual(client.calls[0]?.params.args, ["--settings", CLAUDE_ROUTE_FILE]);
});

void test("an errno before agent.start admission logs structured fields and keeps the wire refusal internal", async () => {
  const error = Object.assign(new Error("EBUSY: bearer example-private-credential-12345 /private/path"), { code: "EBUSY", syscall: "lstat" });
  const { diagnosticCalls, frames } = await failStartBeforeAdmission(error, "errno-start");

  assert.doesNotMatch(frames.join("\n"), /EBUSY|lstat|bearer|example-private-credential-12345|\/private\/path/u);
  assert.deepEqual(diagnosticCalls.filter(([line]) => line.startsWith("agent.start settled ")), [
    ["agent.start settled request=errno-start sent=false outcome=refused:internal cause=Error code=EBUSY syscall=lstat"],
  ]);
});

void test("a plain error before agent.start admission logs only its class", async () => {
  const { diagnosticCalls } = await failStartBeforeAdmission(new TypeError("secret-token-xyz"), "plain-start");

  assert.deepEqual(diagnosticCalls.filter(([line]) => line.startsWith("agent.start settled ")), [
    ["agent.start settled request=plain-start sent=false outcome=refused:internal cause=TypeError"],
  ]);
});

async function failStartBeforeAdmission(error: Error, requestId: string) {
  const client = new FakeDaemonClient();
  client.enqueue("agent.start", { beforeAdmission: () => { throw error; } });
  const diagnosticCalls: [message: string, error?: unknown][] = [];
  const world = actionWorld(client, { diagnosticCalls });

  world.executor.receive(
    actionRequest("agent.start", { paneId: "pane-a", name: "agent-a", kind: "claude", args: [] }, requestId),
    world.link,
  );
  await flushActionWork();

  const reply = replies(world.link)[0];
  assert.equal(reply?.outcome, "refused");
  assert.equal(reply.reason.code, "internal");
  return { diagnosticCalls, frames: world.link.frames };
}

void test("a launch whose daemon call fails before the line is written releases the route; an admitted or started one keeps it", async () => {
  const client = new FakeDaemonClient();
  client.enqueue("agent.start", { beforeAdmission: () => { throw new Error("the daemon socket closed before the write"); } });
  client.enqueue("agent.start", { error: new Error("the daemon answered after admitting the start") });
  client.enqueue("agent.start", {
    result: { type: "agent_started", agent: { terminal_id: "terminal-b", pane_id: "pane-b" } },
  });
  const released: string[] = [];
  const world = actionWorld(client, {
    launchRoute: (_account, _kind, paneId) => ({ accepted: true, flags: ["--settings", `/state/${paneId}.json`], release: () => released.push(paneId) }),
  });

  world.executor.receive(
    actionRequest("agent.start", { paneId: "pane-a", name: "agent-a", kind: "claude", args: [] }, "failed-start"),
    world.link,
  );
  await flushActionWork();
  world.executor.receive(
    actionRequest("agent.start", { paneId: "pane-c", name: "agent-c", kind: "claude", args: [] }, "admitted-then-failed"),
    world.link,
  );
  await flushActionWork();
  world.executor.receive(
    actionRequest("agent.start", { paneId: "pane-b", name: "agent-b", kind: "claude", args: [] }, "started"),
    world.link,
  );
  await flushActionWork();

  assert.deepEqual(released, ["pane-a"]);
  assert.deepEqual(client.calls.map((call) => call.params.args).slice(-2), [["--settings", "/state/pane-c.json"], ["--settings", "/state/pane-b.json"]]);
});

void test("a start the daemon refuses with no effect releases the route; a start that may have run settles it instead", async () => {
  const client = new FakeDaemonClient();
  client.enqueue("agent.start", { error: new HerdrDaemonResponseError("agent_name_taken", "agent name taken") });
  client.enqueue("agent.start", { error: new HerdrDaemonResponseError("agent_pane_busy", "pane busy") });
  client.enqueue("agent.start", { error: new Error("the daemon answered after admitting the start") });
  const started = { type: "agent_started", agent: { terminal_id: "terminal-d", pane_id: "pane-d" } };
  client.enqueue("agent.start", { result: started });
  const outcomes: string[] = [];
  const diagnostics: string[] = [];
  const world = actionWorld(client, {
    diagnostics,
    launchRoute: (_account, _kind, paneId) => ({
      accepted: true,
      flags: ["--settings", `/state/${paneId}.json`],
      release: () => outcomes.push(`released ${paneId}`),
      settle: () => outcomes.push(`settled ${paneId}`),
    }),
  });
  for (const [paneId, name] of [["pane-a", "taken"], ["pane-b", "busy"], ["pane-c", "unknown"], ["pane-d", "started"]] as const) {
    world.executor.receive(actionRequest("agent.start", { paneId, name, kind: "claude", args: [] }, name), world.link);
    await flushActionWork();
  }
  assert.deepEqual(outcomes, ["released pane-a", "released pane-b", "settled pane-c", "settled pane-d"]);
  assert.equal(client.calls.length, 4);
  assert.ok(diagnostics.includes("agent.start settled request=taken sent=true outcome=refused:name-taken cause=HerdrDaemonResponseError:agent_name_taken"));
});

void test("a second start refused on an occupied pane leaves the running Claude agent's settings file untouched", { skip: process.platform === "win32" ? "POSIX owner and mode checks" : false }, async () => {
  const root = mkdtempSync(join(tmpdir(), "cairn-busy-route-"));
  try {
    const keyPath = join(root, "gateway-client-key");
    const caPath = join(root, "teamclaude-ca.pem");
    writeFileSync(keyPath, "clk-gateway-key-first-0001\n", { mode: 0o600 });
    writeFileSync(caPath, "-----BEGIN CERTIFICATE-----\n");
    const route = new GatewayLaunchRoute({
      ports: { claude: 18456 }, clientKeyPath: keyPath, claudeCaCertPath: caPath, routeDirectory: join(root, "routes"),
      claudeHome: root,
    });
    const client = new FakeDaemonClient();
    client.enqueue("agent.start", { result: { type: "agent_started", agent: { terminal_id: "terminal-a", pane_id: "pane-a" } } });
    client.enqueue("agent.start", { error: new HerdrDaemonResponseError("agent_pane_busy", "pane busy") });
    const world = actionWorld(client, { launchRoute: async (_account, kind, paneId) => await route.launchArgs(null, kind as "claude", paneId) });
    world.executor.receive(actionRequest("agent.start", { paneId: "pane-a", name: "first", kind: "claude", args: [] }, "first"), world.link);
    await until(() => replies(world.link).some((reply) => reply.requestId === "first"));
    assert.equal(replies(world.link).find((reply) => reply.requestId === "first")?.outcome, "ok");
    const [runningFile] = readdirSync(join(root, "routes"));
    const runningSettings = readFileSync(join(root, "routes", runningFile ?? ""), "utf8");
    writeFileSync(keyPath, "clk-gateway-key-rotated-0002\n", { mode: 0o600 });
    world.executor.receive(actionRequest("agent.start", { paneId: "pane-a", name: "second", kind: "claude", args: [] }, "second"), world.link);
    await until(() => replies(world.link).some((reply) => reply.requestId === "second"));
    const refused = replies(world.link).find((reply) => reply.requestId === "second");
    assert.equal(refused?.outcome, "refused");
    assert.deepEqual(replyReason(refused), { code: "busy" });
    assert.equal(client.calls.length, 2, "both starts reached the daemon");
    const files = readdirSync(join(root, "routes"));
    assert.deepEqual(files, [runningFile], "the refused start removed only its own settings file");
    assert.equal(readFileSync(join(root, "routes", files[0] ?? ""), "utf8"), runningSettings, "the running agent's file is untouched");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

async function assertLaunchRouteRefusal(launchRoute: ActionExecutorOptions["launchRoute"], code: string, cause: string) {
  const client = new FakeDaemonClient();
  const diagnostics: string[] = [];
  const world = actionWorld(client, {
    diagnostics,
    launchRoute, githubLane: { supportsStartRefusalCause: () => true },
  });
  world.executor.receive(
    actionRequest("agent.start", { paneId: "pane-a", name: "agent-a", kind: "claude", args: [] }, "unusable-route"),
    world.link,
  );
  await flushActionWork();
  assert.equal(client.calls.length, 0);
  assert.deepEqual(refusalReason(world.link), { code, cause });
  assert.deepEqual(diagnostics, [`agent.start refused: ${JSON.stringify({ code, cause })}`]);
}

void test("an unusable launch route refuses agent.start before any daemon call and logs the reason code alone", () =>
  assertLaunchRouteRefusal(() => ({ accepted: false, reason: "the claude launch route is unusable: route-target-missing" }),
    "invalid-payload", "the claude launch route is unusable: route-target-missing"));

void test("an unreachable model gateway refuses agent.start with gateway-unreachable before any daemon call", () =>
  assertLaunchRouteRefusal(() => ({ accepted: false, code: "gateway-unreachable", reason: "model gateway unreachable: relay (refused)" }),
    "gateway-unreachable", "Model gateway unreachable."));

void test("missing gateway route and fleet mode mismatch name different causes", async () => {
  const recordPath = join(tmpdir(), "unused-fleet-mode.json");
  const record = { mode: "gateway", relayUrl: "wss://127.0.0.1:8443/relay", gatewayNodeId: "gateway-test" } as const;
  for (const [route, cause] of [
    [undefined, "Gateway route missing."],
    [{ mode: "client", relayUrl: "wss://127.0.0.1:8444/relay", clientKeyPath: recordPath }, "Gateway route does not match fleet mode."],
  ] as const) {
    const follower = new FleetGatewayFollower({ route, recordPath, readRecord: () => ({ kind: "record", record }), onDiagnostic: () => undefined });
    await assertLaunchRouteRefusal(follower.launchRoute(() => assert.fail("Refused route cannot prepare a launch")), "gateway-unreachable", cause);
  }
});

void test("with a short budget and a relay that never answers, agent.start refuses gateway-unreachable before its budget", async () => {
  const root = mkdtempSync(join(tmpdir(), "cairn-executor-gateway-"));
  const relaySockets: Socket[] = [];
  const silentRelay = createServer((socket) => {
    relaySockets.push(socket);
    socket.on("error", () => undefined);
    socket.resume();
  });
  silentRelay.listen(0, "127.0.0.1");
  await once(silentRelay, "listening");
  try {
    const keyPath = join(root, "gateway-client-key");
    writeFileSync(keyPath, "clk-executor-key\n", { mode: 0o600 });
    const caPath = join(root, "teamclaude-ca.pem");
    writeFileSync(caPath, "-----BEGIN CERTIFICATE-----\n");
    const probeClock = new StepClock();
    const gateway = new ModelGateway({
      config: {
        mode: "client",
        relayUrl: `ws://127.0.0.1:${String(portOf(silentRelay))}`,
        clientKeyPath: keyPath,
        claude: { port: await freePort(), caCertPath: caPath },
        codex: { port: await freePort() },
      },
      secret: "executor-test-secret",
      nodeId: NODE_ID,
      stateRoot: join(root, "state"),
      clock: probeClock,
      onDiagnostic: () => undefined,
    });
    const table = new LaunchRouteTable({});
    const client = new FakeDaemonClient();
    const world = actionWorld(client, {
      launchRoute: (account, kind, paneId, waitMs) => launchArgsWith(account, table, gateway, kind, paneId, waitMs, gateway.route),
    });

    world.executor.receive(
      actionRequest("agent.start", { paneId: "pane-a", name: "agent-a", kind: "claude", args: [] }, "silent-relay", 1_000),
      world.link,
    );
    await until(() => relaySockets.length === 1);
    probeClock.advance(750);
    await until(() => world.link.frames.length > 0);

    assert.deepEqual(refusalReason(world.link), { code: "gateway-unreachable" });
    assert.equal(client.calls.length, 0);
    assert.equal(probeClock.pending(), 0);
  } finally {
    for (const socket of relaySockets) socket.destroy();
    await new Promise<void>((resolve) => silentRelay.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});

const refusedPayloadArgs: ReadonlyArray<readonly string[]> = [
  ["--json"],
  ["--"],
  ["--sandbox"],
  ["resume"],
  ["--settings", "/tmp/other.json"],
  ["-c", "model_provider=\"openai\""],
  ["--profile", "probe"],
  ["--oss"],
];

void test("payload args off the allowlist refuse agent.start with zero daemon calls, for both kinds", async () => {
  for (const kind of ["claude", "codex"]) {
    for (const args of refusedPayloadArgs) {
      const client = new FakeDaemonClient();
      const world = actionWorld(client, { launchRoute: claudeRoute });
      world.executor.receive(
        actionRequest("agent.start", { paneId: "pane-a", name: "agent-a", kind, args }, `refused-${kind}`),
        world.link,
      );
      await flushActionWork();
      assert.equal(client.calls.length, 0, `${kind} ${args.join(" ")}`);
      assert.deepEqual(refusalReason(world.link), { code: "invalid-payload" }, `${kind} ${args.join(" ")}`);
    }
  }
});
function roundWriteFixture(context: { after(cleanup: () => void): void }, operations?: DurableWriteOperations, existing = false) {
  // The writer refuses a folder below one that everybody can write to, so this needs the account's real home.
  const root = mkdtempSync(join(userInfo().homedir, ".round-approval-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, "state", "tokens");
  if (existing) mkdirSync(directory, { recursive: true, mode: 0o700 });
  const destination = reviewRoundDestination(directory);
  assert.equal(destination.kind, "resolved");
  const receipt = vector.record.reviewRound;
  const world = actionWorld(new FakeDaemonClient(), {
    isAdmittedLink: () => true,
    reviewRoundWrite: reviewRoundWriter(directory, operations, process.platform, root),
    wallClock: () => new Date(receipt.answeredAt + 1000),
  });
  const fence = new ConnectorFence({ outstanding: world.executor.fenceOutstandingSet, currentLink: () => world.link,
    legId: () => "round-approval-leg", sendAck: () => true });
  world.executor.setFence(fence);
  fence.daemonGenerationChanged(DAEMON_GENERATION);
  fence.fenceReceived(world.link, { type: "connector.fence", nodeId: NODE_ID, fence: 3 });
  const write = async (next = receipt, target = destination.digest, fence = 3) => {
    const attempt = replies(world.link).length + 1;
    const request = actionRequest("review-round.write", { destination: target, receipt: next }, `round-attempt-${attempt}`);
    const frame = parseSidecarFrame(JSON.stringify({ ...request, fence }));
    assert.equal(frame.type, "connector.action.request"); world.executor.receive(frame, world.link);
    await until(() => replies(world.link).length === attempt);
    const reply = replies(world.link).at(-1)!;
    return reply.outcome === "ok" ? reply.result : "reason" in reply ? reply.reason : reply.outcome;
  };
  return { root, directory, path: join(directory, vector.basename), receipt, digest: destination.digest, write, restart: () => reviewRoundWriter(directory, operations, process.platform, root) };
}
void test("review round writes require an admitted link", async () => {
  for (const isAdmittedLink of [() => false, undefined]) {
    const client = new FakeDaemonClient();
    const world = actionWorld(client, { platform: "darwin", isAdmittedLink,
      reviewRoundWrite: () => assert.fail("Unadmitted round write reached the writer") });
    const receipt = vector.record.reviewRound;
    world.executor.receive(actionRequest("review-round.write", { destination: "ignored", receipt }, "unadmitted-round"), world.link);
    await flushActionWork();
    assert.deepEqual(refusalReason(world.link), { code: "unsupported-action" });
    assert.deepEqual(client.calls, []);
  }
});

void test("start attempt reads require an admitted link", async context => {
  const root = mkdtempSync(join(tmpdir(), "cairn-unadmitted-attempt-"));
  const store = new StartAttempts(root, NODE_ID);
  context.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  for (const isAdmittedLink of [() => false, undefined]) {
    const client = new FakeDaemonClient();
    const world = actionWorld(client, { isAdmittedLink, startAttempts: store,
      fence: { admit: () => ({ kind: "ok" }), outstandingChanged() {} } });
    world.executor.receive(actionRequest("agent.start.attempt", { attemptId: "attempt", revoke: false }, "unadmitted-attempt"), world.link);
    await flushActionWork();
    assert.deepEqual(refusalReason(world.link), { code: "unsupported-action" });
    assert.deepEqual(client.calls, []);
  }
});

void test("round approval writes the pinned PR 114 round 7 receipt", { skip: process.platform === "win32" }, async (context) => {
  const { directory, path, receipt, write } = roundWriteFixture(context);
  mkdirSync(directory, { recursive: true, mode: 0o755 });
  for (const unsafe of [dirname(directory), directory]) {
    chmodSync(unsafe, 0o1777);
    assert.deepEqual(await write(), { state: "not-saved", reason: "use-owned-private-token-directory" });
    chmodSync(unsafe, 0o755);
  }
  assert.deepEqual(await write(receipt, undefined, 2), { code: "stale-fence" });
  assert.deepEqual(await write(), { state: "saved" });
  assert.deepEqual([statSync(directory).mode & 0o777, readdirSync(directory)], [0o700, [vector.basename]]);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), vector.record);
  assert.deepEqual(await write({ ...receipt, round: receipt.round - 1 }), { state: "not-saved" });
  assert.deepEqual(await write({ ...receipt, checkpoint: receipt.checkpoint - 1 }), { state: "not-saved" });
});
void test("round approval leaves other PRs and a newer same-PR receipt intact", { skip: process.platform === "win32" }, async (context) => {
  const flushed: string[] = [];
  const { directory, path, receipt, digest, restart, write } = roundWriteFixture(context, { ...SYSTEM_DURABLE_WRITE_OPERATIONS,
    syncDirectory(path) { SYSTEM_DURABLE_WRITE_OPERATIONS.syncDirectory(path); flushed.push(path); } });
  assert.deepEqual(await write(), { state: "saved" });
  assert.deepEqual(await write({ ...receipt, askId: "competitor", answeredAt: receipt.answeredAt + 1 }), { state: "not-saved" });
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), vector.record);
  const receiptInode = statSync(path).ino;
  const canonical = realpathSync.native(directory); flushed.length = 0;
  assert.deepEqual(restart()({ destination: digest, receipt }, () => receipt.answeredAt + 1000), { state: "saved" });
  assert.equal(statSync(path).ino, receiptInode);
  assert.deepEqual(flushed, [canonical, dirname(canonical), dirname(dirname(canonical))]);
  const neighbors = [reviewRoundBasename(receipt.repository, 121), reviewRoundBasename("example/other", 114)];
  for (const name of neighbors) writeFileSync(join(directory, name), name, { mode: 0o600 });
  const changedCheckpoint = { ...receipt, askId: "same-round", checkpoint: receipt.checkpoint + 1 };
  assert.deepEqual(await write(changedCheckpoint), { state: "not-saved" });
  const newer = { ...changedCheckpoint, askId: "newer", round: receipt.round + 1 };
  assert.deepEqual(await write(newer), { state: "saved" });
  assert.deepEqual(await write(), { state: "not-saved" });
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { reviewRound: newer });
  for (const name of neighbors) assert.equal(readFileSync(join(directory, name), "utf8"), name);
});
void test("round approval distinguishes obstruction and lost rename proof", { skip: process.platform === "win32" }, async (context) => {
  const activity = { syncs: 0, failAt: 2, opens: 0 };
  const { directory, path, receipt, write } = roundWriteFixture(context, {
    ...SYSTEM_DURABLE_WRITE_OPERATIONS,
    open(path, mode) { activity.opens += 1; return SYSTEM_DURABLE_WRITE_OPERATIONS.open(path, mode); },
    syncDirectory(path) {
      if (++activity.syncs === activity.failAt) throw new Error("EIO");
      SYSTEM_DURABLE_WRITE_OPERATIONS.syncDirectory(path);
    },
  }, true);
  symlinkSync(join(directory, "missing"), path);
  assert.deepEqual(await write(), { state: "not-saved" });
  rmSync(path); assert.deepEqual(await write(receipt, "0".repeat(64)), { state: "not-saved" });
  assert.deepEqual(await write(), { state: "not-saved", reason: "sync-token-directory", directoryLevel: 1 });
  assert.deepEqual([activity.opens, readdirSync(directory)], [0, []]);
  activity.failAt = activity.syncs + 4; assert.deepEqual(await write(), { state: "unconfirmed" });
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), vector.record);
  activity.failAt = activity.syncs + 2; assert.deepEqual(await write(), { state: "unconfirmed", reason: "sync-token-directory", directoryLevel: 1 });
  assert.deepEqual(await write(), { state: "saved" });
});
void test("round approval accepts expired legacy receipts and rejects mixed or stale input", { skip: process.platform === "win32" }, async (context) => {
  const { path, receipt, digest, restart, write } = roundWriteFixture(context, undefined, true);
  writeFileSync(path, JSON.stringify({ ...vector.record, ...vector.legacy }), { mode: 0o600 });
  assert.deepEqual(await write(), { state: "not-saved" });
  writeFileSync(path, JSON.stringify(vector.legacy));
  assert.deepEqual(await write({ ...receipt, checkpoint: 0, answeredAt: receipt.answeredAt - 86_400_000 }), { state: "not-saved" });
  assert.deepEqual(await write(), { state: "saved" });
  const maximum = { ...receipt, repository: `${"a".repeat(39)}/${"z".repeat(100)}`, askId: "a".repeat(128) };
  assert.deepEqual(await write(maximum), { state: "saved" });
  assert.deepEqual(restart()({ destination: digest, receipt: { ...maximum, repository: maximum.repository + "z".repeat(4096) } }, () => receipt.answeredAt + 1000), { state: "not-saved" });
});
void test("round approval advertises only destinations the writer can use", { skip: process.platform === "win32" }, (context) => {
  const { root, directory } = roundWriteFixture(context, undefined, true);
  assert.deepEqual(reviewRoundDestination(directory, "win32"), { kind: "refused", reason: "windows-destination-unsupported" });
  const { executor } = actionWorld(new FakeDaemonClient(), { reviewRoundWrite: configuredReviewRoundWriter(directory, { HOME: root }) });
  assert.equal(executor.advertisedHelloActions(true).reviewRoundWrite, true);
  chmodSync(directory, 0o775);
  assert.equal(executor.advertisedHelloActions(true).reviewRoundWrite, false);
  rmSync(dirname(directory), { recursive: true }); symlinkSync(dirname(root), dirname(directory));
  assert.equal(executor.advertisedHelloActions(true).reviewRoundWrite, false);
});

void test("checkpoint queries return gate evidence or a typed refusal", { skip: process.platform === "win32", timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const home = mkdtempSync(join(realpathSync(process.cwd()), ".cairn-checkpoint-"));
  context.after(() => rmSync(home, { recursive: true, force: true }));
  const gate = join(home, "review-round-gate.mts"), directory = join(home, "tokens");
  const { repository, pr } = vector.record.reviewRound, request = { repository, pr };
  const gateCaptures = JSON.parse(readFileSync(new URL("./fixtures/review-round-gate-checkpoints.json", import.meta.url), "utf8")) as { checkoutIndependentGate: { stdout: string }; checkoutRequiredGate: { exitCode: number; stderr: string } };
  const captured = JSON.parse(gateCaptures.checkoutIndependentGate.stdout) as { round: number; checkpoint: number };
  const destination = reviewRoundDestination(directory);
  assert.equal(destination.kind, "resolved");
  const clock = new StepClock();
  const checkpoint = configuredReviewRoundCheckpoint(directory, { HOME: home }, relative(process.cwd(), gate), clock)!;
  const query = (payload: unknown = request) => checkpoint(payload, 5_000, context.signal);
  const { exitCode, stderr } = gateCaptures.checkoutRequiredGate;
  const gateOutput = (round: number, checkpoint: number, receiptPath = join(directory, vector.basename)) =>
    `console.log(${JSON.stringify(JSON.stringify({ round, checkpoint, receiptPath }))});`;
  const verifyInvocation = `if (JSON.stringify(process.argv.slice(2)) !== ${JSON.stringify(JSON.stringify(["--checkpoint", repository, String(pr)]))} || process.cwd() !== process.env.HOME) process.exit(2);`;
  for (const [program, expected] of [
    [undefined, { refused: "gate-missing", detail: "Review round gate is not installed" }],
    [gateOutput(captured.round, captured.checkpoint), { round: 4, checkpoint: 1796359237659, destinationDigest: destination.digest, scope: request }],
    [`process.stderr.write(${JSON.stringify(stderr)}); process.exitCode = ${exitCode};`, { refused: "gate-failed", detail: `exit code 1: ${stderr.trimEnd()}` }],
    ["console.error('Could not read review runs\\nprivate detail'); process.exitCode = 1;", { refused: "gate-failed", detail: "exit code 1: Could not read review runs" }],
    ["console.error('private detail'); process.exitCode = 1;", { refused: "gate-failed", detail: "exit code 1" }],
    ["console.log('unparseable');", { refused: "gate-failed", detail: "unreadable output" }],
    [gateOutput(7, 1_700_000_000_000) + "console.log();", { refused: "gate-failed", detail: "unreadable output" }],
    [gateOutput(7, 1_700_000_000_000, join(home, "other", vector.basename)), { refused: "not-review-member", detail: "Gate receipt destination does not match the review round writer" }],
    [gateOutput(1, 0), { round: 1, checkpoint: 0, destinationDigest: destination.digest, scope: request }],
  ] as const) {
    if (program !== undefined) writeFileSync(gate, verifyInvocation + "\n" + program);
    assert.deepEqual(await query(), expected);
  }
  for (const payload of [{ ...request, pr: 0 }, null]) assert.deepEqual(await query(payload), { refused: "invalid-request", detail: "Expected owner/repo and a positive PR number" });
  const world = actionWorld(new FakeDaemonClient(), { isAdmittedLink: () => true, reviewRoundCheckpoint: checkpoint });
  world.executor.receive(actionRequest("review-round.checkpoint", request, "checkpoint"), world.link);
  await until(() => replies(world.link).length === 1, context.signal);
  assert.deepEqual(successfulResult(world.link), { round: 1, checkpoint: 0, destinationDigest: destination.digest, nodeId: NODE_ID, scope: request });
  assert.throws(() => statSync(directory), { code: "ENOENT" });
  const receipt = vector.record.reviewRound;
  const lookup = { ...request, receipt: { round: receipt.round, checkpoint: receipt.checkpoint, askId: receipt.askId, answeredAt: receipt.answeredAt, destinationDigest: destination.digest } };
  assert.partialDeepStrictEqual(await query(lookup), { receiptState: "absent", scope: request });
  mkdirSync(directory, { mode: 0o700 });
  const path = join(directory, vector.basename);
  writeFileSync(path, JSON.stringify(vector.record), { mode: 0o600 });
  const inode = statSync(path).ino;
  const reconcile = parseSidecarFrame(JSON.stringify(actionRequest("review-round.checkpoint", lookup, "reconcile")));
  assert.equal(reconcile.type, "connector.action.request");
  world.executor.receive(reconcile, world.link);
  await until(() => replies(world.link).length === 2, context.signal);
  assert.partialDeepStrictEqual(parseConnectorFrame(world.link.frames.at(-1)!), { requestId: "reconcile", outcome: "ok",
    result: { receiptState: "saved", scope: request },
  });
  assert.equal(statSync(path).ino, inode);
  for (const changed of [{ askId: "different-ask" }, { answeredAt: receipt.answeredAt + 1 }]) {
    assert.partialDeepStrictEqual(await query({ ...lookup, receipt: { ...lookup.receipt, ...changed } }), { refused: "runs-unreadable" });
  }
  assert.partialDeepStrictEqual(await query({ ...lookup, receipt: { ...lookup.receipt, checkpoint: receipt.checkpoint - 1 } }), { refused: "runs-unreadable" });
  writeFileSync(path, "corrupt");
  assert.partialDeepStrictEqual(await query(lookup), { refused: "runs-unreadable" });
  const loop = join(home, "loop");
  symlinkSync(loop, loop);
  assert.deepEqual(await configuredReviewRoundCheckpoint(directory, { HOME: home, OVERSIZE: "x".repeat(1_048_576) }, gate)!(request, 5_000), { refused: "gate-failed", detail: "Could not run review round gate (E2BIG)" });
  assert.deepEqual(await configuredReviewRoundCheckpoint(directory, { HOME: home }, loop)!(request, 5_000), { refused: "gate-failed", detail: "Could not access review round gate (ELOOP)" });
  await context.test("checkpoint timeout respects the gate cap and shorter caller budget", async (timeoutTest) => {
    const state = join(home, "child-state");
    writeFileSync(gate, "import { watch, writeFileSync } from 'node:fs'; process.on('SIGTERM', () => writeFileSync('child-state', 'term')); watch('.', () => {}); writeFileSync('child-state', String(process.pid));");
    for (const [budgetMs, expectedMs] of [[60_000, 20_000], [5_000, 5_000]] as const) {
      const answer = checkpoint(request, budgetMs, timeoutTest.signal);
      await until(() => existsSync(state) && readFileSync(state, "utf8").length > 0, timeoutTest.signal);
      const childPid = Number(readFileSync(state, "utf8"));
      timeoutTest.after(() => { if (existsSync(state)) clock.advance(1_000); });
      clock.advance(expectedMs);
      const notified = until(() => readFileSync(state, "utf8") === "term", timeoutTest.signal).then(() => "SIGTERM");
      assert.equal(await Promise.race([notified, answer]), "SIGTERM");
      clock.advance(1_000);
      assert.deepEqual(await answer, { refused: "gate-failed", detail: `timed out after ${expectedMs} ms` });
      assert.throws(() => process.kill(childPid, 0), { code: "ESRCH" });
      rmSync(state);
    }
  });
});

void test("Gemini gateway refusals send no launch even when Herdr can start an Own-login agy", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async context => {
  const root = mkdtempSync(join(tmpdir(), "cairn-agy-refusals-"));
  const existingPath = process.env.CAIRN_AGY_PATH;
  context.after(() => {
    if (existingPath === undefined) delete process.env.CAIRN_AGY_PATH;
    else process.env.CAIRN_AGY_PATH = existingPath;
    rmSync(root, { recursive: true, force: true });
  });
  const script = join(root, "agy");
  writeFileSync(script, "#!/bin/sh\n", { mode: 0o700 });
  const managedRoute = { label: "Gemini gateway", revision: "revision" };
  const requestOptions = { paneId: "pane-a", name: "lane", kind: "gemini", args: [] };
  const current = { accepted: true, flags: [], managedRoute, childEnv: geminiChildEnvironment("http://127.0.0.1:18470"),
    verify: () => Promise.resolve(undefined) } as const;
  const own = { accepted: true, flags: [] } as const;
  const attempt = { id: "attempt", terminalId: "term-a" };
  const cases = [
    { label: "route missing", result: own, payload: { expectedRoute: managedRoute }, cause: "Gateway route missing." },
    { label: "unserved model", result: current, payload: { attempt, model: "gemini-2.5-pro", expectedRoute: managedRoute }, cause: "Gemini is not served by the gateway." },
    { label: "unserved Helium level", result: current, payload: { attempt, model: "gemini-helium-max", expectedRoute: managedRoute }, cause: "Gemini is not served by the gateway." },
    { label: "model missing from installed agy", result: current, payload: { attempt, model: "gemini-3.1-flash-lite-preview", expectedRoute: managedRoute },
      listedModels: ["gemini-4-neon-high"], cause: "Installed agy does not list gemini-3.1-flash-lite-preview." },
    { label: "unadmitted link", result: current, payload: { attempt }, admitted: false, cause: "Gemini gateway marked launch unavailable" },
    { label: "absent native path", result: current, payload: { attempt }, executable: join(root, "absent"), cause: "Gemini gateway agy executable unavailable" },
    { label: "script", result: current, payload: { attempt }, executable: script, cause: "Gemini gateway agy resolved to a script" },
    { label: "restore changed", result: { ...current, verify: () => Promise.resolve("Herdr still restores agents itself." as const) },
      payload: { attempt }, executable: process.execPath, cause: "Herdr still restores agents itself." },
  ];
  for (const [index, row] of cases.entries()) {
    if (process.platform === "win32" && row.admitted !== false) continue;
    process.env.CAIRN_AGY_PATH = row.executable ?? process.execPath;
    const store = new StartAttempts(root, "gemini-" + index);
    try {
      const client = new FakeDaemonClient();
      store.consumeCreate(attempt.id, DAEMON_GENERATION);
      store.bind(attempt.id, DAEMON_GENERATION, { paneId: "pane-a", workspaceId: "work-a", terminalId: attempt.terminalId });
      let admitted = true;
      client.enqueue("pane.get", { result: { pane: { pane_id: "pane-a", terminal_id: attempt.terminalId, workspace_id: "work-a" } },
        afterAdmission: () => { admitted = row.admitted ?? true; } });
      const world = actionWorld(client, { launchRoute: () => row.result, startAttempts: store, platform: "darwin",
        geminiModels: () => Promise.resolve(row.listedModels),
        fence: { admit: () => ({ kind: "ok" }), outstandingChanged: () => undefined },
        githubLane: { supportsStartRefusalCause: () => true },
        isAdmittedLink: () => admitted,
        startProcessReader: new AgentProcessReader({ readProcessInfo: () => Promise.resolve(undefined), readStartedAtMs: () => Promise.resolve(undefined) }),
      });
      world.executor.receive(actionRequest("agent.start", { ...requestOptions, ...row.payload }, "gemini"), world.link);
      await until(() => replies(world.link).length > 0);
      assert.deepEqual(refusalReason(world.link), { code: "launch-precondition-failed", cause: row.cause }, row.label);
      assert.deepEqual(client.calls.filter(call => call.written && call.method !== "pane.get"), [], row.label);
    } finally { store.close(); }
  }
  const client = new FakeDaemonClient();
  client.enqueue("agent.start", { result: { agent: { pane_id: "pane-a", terminal_id: "term-a" } } });
  const world = actionWorld(client, { launchRoute: () => own, agentCliPresence: () => ({ gemini: "present" }) });
  world.executor.receive(actionRequest("agent.start", requestOptions, "own-login"), world.link);
  await until(() => replies(world.link).length > 0);
  assert.equal(replies(world.link)[0]?.outcome, "ok");
  assert.deepEqual(client.calls.map(({ method, params }) => [method, params.kind]), [["agent.start", "agy"]]);
  assert.equal((replies(world.link)[0] as { result?: { route?: string } }).result?.route, "own-login");
});

void test("a local Gemini gateway resume verifies the marked child and checks the pane and route at the write", {
  skip: process.platform === "win32", timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async context => {
  const root = mkdtempSync(join(tmpdir(), "cairn-agy-resume-"));
  const priorPath = process.env.CAIRN_AGY_PATH;
  process.env.CAIRN_AGY_PATH = process.execPath;
  context.after(() => {
    if (priorPath === undefined) delete process.env.CAIRN_AGY_PATH;
    else process.env.CAIRN_AGY_PATH = priorPath;
    rmSync(root, { recursive: true, force: true });
  });
  const target = { type: "session.resume", kind: "gemini", name: "gemini-lane", paneId: "pane-a",
    terminalId: "term-a", cwd: root, sessionId: "22222222-2222-4222-8222-222222222222" } as const;
  const settings = join(root, "agy-gateway-settings.json");
  const childEnv = geminiChildEnvironment("http://127.0.0.1:18470");
  const pane = { pane_id: target.paneId, terminal_id: target.terminalId, workspace_id: "work-a", cwd: root };
  const cause = "Herdr still restores agents itself." as const;
  for (const changed of ["neither", "route", "pane", "before lookup"] as const) {
    let connected = false;
    let readEnvironment = false;
    const client = new FakeDaemonClient();
    for (let read = 0; read < 12; read++) {
      const reading = read === 3 && changed === "pane" ? { ...pane, cwd: join(root, "changed") } : pane;
      client.enqueue("pane.get", { result: { pane: reading } });
    }
    for (let read = 0; read < 2; read++) client.enqueue("agent.list", { result: { agents: [] } });
    client.enqueue("pane.process_info", { result: processInfoResult(shellAloneProcessInfo()) });
    client.enqueue("pane.send_input", { result: {}, beforeAdmission: () => { connected = true; }, afterAdmission: () => {
      const command = String(client.calls.find(call => call.method === "pane.send_input")?.params.text);
      const path = /'([^']+\/launch)'$/u.exec(command)?.[1] ?? assert.fail(command);
      const script = readFileSync(path, "utf8");
      const invocation = /^exec '([^']+\/agy)' '--settings' '([^']+)' '--conversation' '([^']+)'$/mu.exec(script);
      assert.ok(invocation, "the marked launcher must pass exactly one route settings file and the conversation id");
      const [, executable, passedSettings, conversation] = invocation;
      assert.deepEqual([passedSettings, conversation], [settings, target.sessionId]);
      assert.match(script, /export GEMINI_API_KEY='cairn-gateway-placeholder'/u);
      assert.match(script, /^export CAIRN_AGENT_KIND='lane'; unset CLAUDE_CODE_AUTO_COMPACT_WINDOW$/mu);
      writeFileSync(join(dirname(executable!), "pid"), "5150");
      const argv = [executable, "--settings", passedSettings, "--conversation", conversation];
      const foreground = { ...startupChildProcessInfo(), foreground_process_group_id: 5150, foreground_processes: [{ pid: 5150, argv }] };
      for (let read = 0; read < 14; read++) client.enqueue("pane.process_info", { result: processInfoResult(foreground) });
      for (let list = 0; list < 4; list++) client.enqueue("agent.list", { result: { agents: [{ ...pane, agent: "agy", name: target.name,
        agent_status: "idle", interactive_ready: true, state_change_seq: 1,
        agent_session: { agent: "agy", source: "herdr:antigravity_cli", kind: "id", value: target.sessionId } }] } });
    } });
    client.enqueue("agent.start", { result: { agent: pane } });
    const route = { accepted: true, flags: ["--settings", settings], childEnv,
      managedRoute: { label: "Gemini gateway", revision: "fixture" },
      verify: () => Promise.resolve(changed === "before lookup" || (connected && changed === "route") ? cause : undefined) } as const;
    const startAttempts = new StartAttempts(root, `resume-${changed}`);
    context.after(() => startAttempts.close());
    const world = actionWorld(client, { startAttempts, ...settlingClock(),
      fence: { admit: () => ({ kind: "ok" }), outstandingChanged: () => undefined },
      isAdmittedLink: () => true,
      launchClock: { readLaunchProcessClockMs: () => Promise.resolve(1), hasGeminiChildEnvironment: (pid, expected) => {
        readEnvironment = true;
        assert.equal(pid, 5150);
        assert.deepEqual(expected, childEnv);
        return Promise.resolve(true);
      } },
      startProcessReader: new AgentProcessReader({ readProcessInfo: () => Promise.resolve(undefined), readStartedAtMs: () => Promise.resolve(2) }),
      sessionLister: { list: () => assert.fail(), find: request => {
        assert.notEqual(changed, "before lookup");
        assert.equal(request.gatewayRoute, route);
        return Promise.resolve(true);
      } },
      launchRoute: () => route,
    });
    const resumed = world.executor.resumeInPane(target, 3);
    if (changed === "neither") {
      // Nothing was recorded for this conversation, and the resume says so.
      assert.equal(await resumed, "launch-settings-unavailable");
      assert.equal(readEnvironment, true);
    } else {
      await assert.rejects(resumed, { message: changed === "pane" ? "Session resume refused (not-authorized)." : cause });
      assert.equal(connected, changed !== "before lookup");
    }
    assert.deepEqual(client.calls.filter(call => call.written && ["pane.send_input", "agent.start"].includes(call.method))
      .map(call => call.method), changed === "neither" ? ["pane.send_input"] : []);
  }
});

function checkManagedGeminiStart(context: TestContext, catalog: "unused" | "listed" | "unread"): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "cairn-gateway-acp-"));
  const store = new StartAttempts(root, NODE_ID);
  context.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const attempt = { id: "create-session", terminalId: "term-a" };
  const pane = { pane_id: "pane-a", workspace_id: "work-a", terminal_id: attempt.terminalId };
  store.consumeCreate(attempt.id, DAEMON_GENERATION);
  store.bind(attempt.id, DAEMON_GENERATION, { paneId: pane.pane_id, workspaceId: pane.workspace_id, terminalId: pane.terminal_id });
  const route = { accepted: true, flags: ["--settings", join(root, "agy.json")],
    childEnv: geminiChildEnvironment("http://127.0.0.1:18470"),
    managedRoute: { label: "Gemini gateway", revision: "fixture" },
    verify: () => { verified = true; return Promise.resolve(undefined); } } as const;
  let verified = false;
  const unexpected = () => assert.fail("unexpected identity operation");
  const client = new FakeDaemonClient();
  client.enqueue("pane.get", { result: { pane } });
  const model = "gemini-3.1-flash-lite-preview";
  const diagnostics: string[] = [];
  let modelReads = 0;
  const world = actionWorld(client, {
    diagnostics,
    geminiModels: () => { modelReads++; return Promise.resolve(catalog === "listed" ? [model] : undefined); },
    startAttempts: store,
    isAdmittedLink: () => true,
    fence: { admit: () => ({ kind: "ok" }), outstandingChanged: () => undefined },
    githubLane: { supportsStartRefusalCause: () => true },
    launchRoute: () => route,
    identities: {
      herdrSession: "default", read: () => Promise.resolve({ kind: "ok", records: [] }),
      record: unexpected, relaunch: unexpected, forget: unexpected, newClaudeSessionId: unexpected,
      openCodexThread: unexpected, openMuseSession: unexpected, archiveCodexThread: unexpected,
      openGeminiSession: request => {
        assert.equal(verified, true);
        assert.equal(request.gatewayRoute, route);
        return Promise.reject(new GeminiGatewayAcpRefusal());
      },
    },
  });
  world.executor.receive(actionRequest("agent.start", { kind: "gemini", name: "lane", paneId: pane.pane_id,
    ...(catalog === "unused" ? {} : { model, expectedRoute: route.managedRoute }), args: [], attempt, workingDirectory: root, cairnAgentId: "22222222-2222-4222-8222-222222222222" }, "create-acp"), world.link);
  return until(() => replies(world.link).length > 0).then(() => {
    assert.deepEqual(refusalReason(world.link), { code: "launch-precondition-failed", cause: "Gemini gateway ACP unavailable" });
    assert.deepEqual(client.calls.map(call => call.method), ["pane.get"]);
    assert.equal(modelReads, catalog === "unused" ? 0 : 1);
    assert.equal(diagnostics.some(line => line.includes("agy models unavailable")), catalog === "unread");
  });
}

void test("a managed Gemini start passes its admitted route to ACP session creation",
  context => checkManagedGeminiStart(context, "unused"));

void test("a listed gateway Gemini model reaches ACP session creation",
  context => checkManagedGeminiStart(context, "listed"));

void test("an unread agy catalog is diagnosed and lets a gateway Gemini start reach ACP",
  context => checkManagedGeminiStart(context, "unread"));

// Test contract corrected because: a gateway start must never tell anyone to sign in to Google.
void test("an agy authentication error asks for a Google sign-in only off the gateway", async context => {
  const refused = { code: "launch-precondition-failed", cause: "Gateway refused the Gemini start." } as const;
  // Test contract corrected because: every gateway start that is not made says why in a table sentence.
  for (const [rpcCode, gateway, reason, failure, expectedRevision] of [
    [-32000, true, refused],
    [-32000, false, { code: "gemini-signed-out" }],
    [-32603, true, refused],
    [undefined, true, refused, new MuseSessionError("eof", "agy ended")],
    [undefined, true, refused, new MuseSessionError("malformed-reply", "no conversation id")],
    [-32603, false, { code: "internal" }],
    [undefined, true, { code: "launch-precondition-failed", cause: "Gemini gateway route changed" }, undefined, "earlier"],
  ] as const) {
  const root = mkdtempSync(join(tmpdir(), "cairn-gateway-acp-"));
  const store = new StartAttempts(root, NODE_ID);
  context.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const attempt = { id: "create-session", terminalId: "term-a" };
  const pane = { pane_id: "pane-a", workspace_id: "work-a", terminal_id: attempt.terminalId };
  store.consumeCreate(attempt.id, DAEMON_GENERATION);
  store.bind(attempt.id, DAEMON_GENERATION, { paneId: pane.pane_id, workspaceId: pane.workspace_id, terminalId: pane.terminal_id });
  const route = gateway ? { accepted: true, flags: ["--settings", join(root, "agy.json")],
    childEnv: geminiChildEnvironment("http://127.0.0.1:18470"),
    managedRoute: { label: "Gemini gateway", revision: "fixture" },
    verify: () => Promise.resolve(undefined) } as const : { accepted: true, flags: [] } as const;
  const unexpected = () => assert.fail("unexpected identity operation");
  const client = new FakeDaemonClient();
  client.enqueue("pane.get", { result: { pane } });
  const world = actionWorld(client, {
    startAttempts: store,
    isAdmittedLink: () => true,
    fence: { admit: () => ({ kind: "ok" }), outstandingChanged: () => undefined },
    githubLane: { supportsStartRefusalCause: () => true },
    agentCliPresence: () => ({ claude: "present", codex: "present", muse: "present", gemini: "present" }),
    launchRoute: () => route,
    identities: {
      herdrSession: "default", read: () => Promise.resolve({ kind: "ok", records: [] }),
      record: unexpected, relaunch: unexpected, forget: unexpected, newClaudeSessionId: unexpected,
      openCodexThread: unexpected, openMuseSession: unexpected, archiveCodexThread: unexpected,
      openGeminiSession: () => Promise.reject(failure ?? new MuseSessionError("rpc-error", "agy refused the request", rpcCode)),
    },
  });
  world.executor.receive(actionRequest("agent.start", { kind: "gemini", name: "lane", paneId: pane.pane_id,
    args: [], attempt, ...(expectedRevision === undefined ? {} : { expectedRoute: { label: "Gemini gateway", revision: expectedRevision } }), workingDirectory: root, cairnAgentId: "22222222-2222-4222-8222-222222222222" }, "create-acp"), world.link);
  await until(() => replies(world.link).length > 0);
  assert.partialDeepStrictEqual(refusalReason(world.link), reason, String(rpcCode));
  assert.deepEqual(client.calls.map(call => call.method), ["pane.get"], String(rpcCode));
  }
});

void test("a marked gateway launch saves the pane's folder", {
  skip: process.platform === "win32", timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async context => {
  const { options, queue, cwd } = geminiResumeFixture(context);
  const store = new StartAttempts(cwd, NODE_ID);
  context.after(() => store.close());
  const attempt = { id: "create-marked", terminalId: "term-a" };
  const paneFolder = join(cwd, "pane-folder");
  const pane = { pane_id: "pane-a", workspace_id: "work-a", terminal_id: attempt.terminalId, cwd: paneFolder };
  store.consumeCreate(attempt.id, DAEMON_GENERATION);
  store.bind(attempt.id, DAEMON_GENERATION, { paneId: pane.pane_id, workspaceId: pane.workspace_id, terminalId: pane.terminal_id });
  const client = new FakeDaemonClient();
  for (let count = 0; count < 4; count++) client.enqueue("pane.get", { result: { pane } });
  queue(client, 0);
  client.enqueue("pane.process_info", { result: processInfoResult(shellAloneProcessInfo()) });
  let saved: unknown;
  client.enqueue("pane.send_input", { result: {}, afterAdmission: () => {
    const database = new DatabaseSync(startAttemptsPath(cwd, NODE_ID), { readOnly: true });
    try { saved = database.prepare("SELECT json_extract(result, '$.launch.folder') AS folder FROM start_receipts").get()?.folder; }
    finally { database.close(); }
  } });
  const unexpected = () => assert.fail("unexpected identity operation");
  const world = actionWorld(client, { ...options, startAttempts: store,
    githubLane: { supportsStartRefusalCause: () => true },
    launchRoute: () => ({ accepted: true, flags: ["--settings", join(cwd, "agy.json")],
      managedRoute: { label: "Gemini gateway", revision: "fixture" },
      childEnv: geminiChildEnvironment("http://127.0.0.1:18470"), verify: () => Promise.resolve(undefined) }),
    identities: {
      herdrSession: "default", read: () => Promise.resolve({ kind: "ok", records: [] }),
      record: () => Promise.resolve({ kind: "recorded" as const }), relaunch: unexpected, forget: () => Promise.resolve(true),
      newClaudeSessionId: unexpected, openCodexThread: unexpected, openMuseSession: unexpected, archiveCodexThread: unexpected,
      openGeminiSession: () => Promise.resolve({ sessionId: "33333333-3333-4333-8333-333333333333", reap: () => Promise.resolve() }),
    },
  });
  world.executor.receive(actionRequest("agent.start", { kind: "gemini", name: "lane", paneId: pane.pane_id, args: [], attempt,
    workingDirectory: cwd, cairnAgentId: "22222222-2222-4222-8222-222222222222" }, "create-marked"), world.link);
  await until(() => saved !== undefined || replies(world.link).length > 0);
  assert.equal(saved, paneFolder, JSON.stringify(replies(world.link)));
});

void test("a Gemini resume whose pane cannot be read is refused by name", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async context => {
  const root = mkdtempSync(join(tmpdir(), "cairn-gemini-unread-"));
  const store = new StartAttempts(root, NODE_ID);
  context.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  store.consumeCreate("unsaved", DAEMON_GENERATION);
  store.bind("unsaved", DAEMON_GENERATION, { paneId: "pane-b", workspaceId: "work-a", terminalId: "term-b" });
  store.consumeStart("unsaved", DAEMON_GENERATION, "pane-b", "term-b", { result: { sessionId: null },
    launch: { childEnv: { set: {}, unset: [] }, folder: "/work/repo" } } as unknown as Parameters<StartAttempts["consumeStart"]>[4]);
  const client = new FakeDaemonClient();
  client.enqueue("pane.get", { error: new Error("pane unavailable") });
  const world = actionWorld(client, { startAttempts: store });
  world.executor.receive(actionRequest("agent.start", { kind: "gemini", name: "lane", paneId: "pane-a", args: [],
    workingDirectory: "/work/repo", resumeSessionId: "22222222-2222-4222-8222-222222222222" }, "unread"), world.link);
  await until(() => replies(world.link).length > 0, context.signal);
  assert.deepEqual(refusalReason(world.link), { code: "not-authorized" });
});

/** A gateway launch settles ready only after time passes, so each launch poll steps the clock past it. */
function settlingClock() {
  const clock = new FakeClock();
  const timer: ActionTimer = (callback, delayMs) => {
    if (delayMs > 50) return clock.timer(callback, delayMs);
    clock.advance(1_000);
    setImmediate(callback);
    return () => {};
  };
  return { clock, timer };
}

void test("every Gemini gateway refusal reads as its own sentence to a new start and to a resume", async context => {
  const { target, options, queue, cwd } = geminiResumeFixture(context);
  for (const reason of Object.keys(GEMINI_GATEWAY_REFUSALS) as GeminiGatewayRefusalReason[]) {
    const sentence = GEMINI_GATEWAY_REFUSALS[reason];
    const client = new FakeDaemonClient();
    queue(client, 8);
    const world = actionWorld(client, { ...options, githubLane: { supportsStartRefusalCause: () => true },
      launchRoute: () => geminiRefusal(reason) });
    world.executor.receive(actionRequest("agent.start", { kind: "gemini", name: "lane", paneId: target.paneId, args: [],
      workingDirectory: cwd, expectedRoute: { label: "Gemini gateway", revision: "fixture" } }, `start-${reason}`), world.link);
    await until(() => replies(world.link).length > 0);
    assert.partialDeepStrictEqual(refusalReason(world.link), { cause: sentence }, reason);
    await assert.rejects(world.executor.resumeInPane(target, 0), { message: sentence }, reason);
  }
});

function geminiResumeFixture(context: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "cairn-gemini-resume-"));
  const previous = process.env.CAIRN_AGY_PATH;
  process.env.CAIRN_AGY_PATH = process.execPath;
  context.after(() => {
    if (previous === undefined) delete process.env.CAIRN_AGY_PATH;
    else process.env.CAIRN_AGY_PATH = previous;
    rmSync(cwd, { recursive: true, force: true });
  });
  const target = { type: "session.resume", kind: "gemini", name: "gemini-lane", paneId: "pane-a", terminalId: "term-a",
    cwd, sessionId: "22222222-2222-4222-8222-222222222222" } satisfies LocalResume;
  const pane = { pane_id: target.paneId, terminal_id: target.terminalId, workspace_id: "work-a", cwd };
  const startProcessReader = new AgentProcessReader({
    readProcessInfo: () => Promise.resolve(undefined), readStartedAtMs: () => Promise.resolve(2),
  });
  const startAttempts = new StartAttempts(cwd, "fixture");
  context.after(() => startAttempts.close());
  const options = {
    fence: { admit: () => ({ kind: "ok" as const }), outstandingChanged: () => undefined },
    isAdmittedLink: () => true, startProcessReader, startAttempts, ...settlingClock(),
    launchClock: { readLaunchProcessClockMs: () => Promise.resolve(1), hasGeminiChildEnvironment: () => Promise.resolve(true) },
  } satisfies Parameters<typeof actionWorld>[1];
  const queue = (client: FakeDaemonClient, paneReads: number, lists = 2) => {
    for (let count = 0; count < paneReads; count++) client.enqueue("pane.get", { result: { pane } });
    for (let count = 0; count < lists; count++) client.enqueue("agent.list", { result: { agents: [] } });
    client.enqueue("pane.process_info", { result: processInfoResult(shellAloneProcessInfo()) });
  };
  return { target, pane, options, queue, cwd };
}

async function checkGeminiResumeJournal(context: TestContext, checkCopy = false) {
  const { target, pane, options, queue, cwd } = geminiResumeFixture(context);
  const store = new StartAttempts(cwd, NODE_ID);
  context.after(() => store.close());
  const client = new FakeDaemonClient();
  const settings = join(cwd, "agy.json");
  const copy = checkCopy ? launchCopy(context, cwd) : undefined;
  const world = actionWorld(client, { ...options, startAttempts: store,
    ...(copy === undefined ? {} : { workspaceTrust: { laneCopies: copy.laneCopies } }),
    launchRoute: () => ({ accepted: true, flags: ["--settings", settings], managedRoute: { label: "Gemini gateway", revision: "fixture" },
      childEnv: geminiChildEnvironment("http://127.0.0.1:18470"), verify: () => Promise.resolve(undefined) }),
    sessionLister: { list: () => assert.fail(), find: () => Promise.resolve(true) },
  });
  const ownerPid = 5150;
  let ownerExited = true;
  const kill = process.kill.bind(process);
  context.mock.method(process, "kill", (pid: number, signal?: number | NodeJS.Signals) => {
    if (pid === ownerPid && signal === 0) {
      if (ownerExited) throw Object.assign(new Error("process exited"), { code: "ESRCH" });
      return true;
    }
    return kill(pid, signal);
  });
  for (const result of ["exited", "disarmed", "ready", "live"] as const) {
    ownerExited = result !== "live";
    client.reset();
    queue(client, result === "ready" ? 14 : 5);
    // After a ready launch, the next resume first reads whether that lane's terminal is free.
    if (result === "live") client.enqueue("pane.process_info", { result: processInfoResult(shellAloneProcessInfo()) });
    client.enqueue("pane.send_input", { result: {}, afterAdmission: () => {
      assert.equal(store.inventoryReason(), "start-in-flight");
      const command = String(client.calls.findLast(call => call.method === "pane.send_input")?.params.text);
      const scriptPath = /'([^']+\/launch)'$/u.exec(command)?.[1] ?? assert.fail(command);
      const link = /^exec '([^']+\/agy)'/mu.exec(readFileSync(scriptPath, "utf8"))?.[1] ?? assert.fail("missing launch link");
      if (result !== "disarmed") writeFileSync(join(dirname(link), "pid"), String(ownerPid));
      if (result !== "ready") {
        client.enqueue("pane.process_info", { result: processInfoResult(result === "disarmed" ? {} : shellAloneProcessInfo()) });
        return;
      }
      const argv = [link, "--settings", settings, "--conversation", target.sessionId];
      const foreground = { shell_pid: 4242, foreground_process_group_id: ownerPid, foreground_processes: [{ pid: ownerPid, argv }] };
      for (let count = 0; count < 14; count++) client.enqueue("pane.process_info", { result: processInfoResult(foreground) });
      for (let count = 0; count < 4; count++) client.enqueue("agent.list", { result: { agents: [{ ...pane, agent: "agy", name: target.name,
        agent_status: "idle", state_change_seq: 1, interactive_ready: true,
        agent_session: { agent: "agy", source: "herdr:antigravity_cli", kind: "id", value: target.sessionId } }] } });
    } });
    if (result === "ready") await world.executor.resumeInPane(target, 3);
    else await assert.rejects(world.executor.resumeInPane(target, 3), { message: "Session resume is unconfirmed." }, result);
    if (copy !== undefined) assert.equal(copy.used(), result === "ready" || result === "live", result);
    // A launcher that may still run stays journaled, as for any managed start.
    const database = new DatabaseSync(startAttemptsPath(cwd, NODE_ID), { readOnly: true });
    try {
      // Only a launcher seen ending after it ran is marked; one fenced before it ran made no conversation.
      assert.equal(database.prepare("SELECT json_extract(result, '$.launch.ran') AS ran FROM start_receipts ORDER BY rowid DESC LIMIT 1").get()?.ran,
        result === "exited" ? 1 : null, result);
      assert.equal(database.prepare("SELECT count(*) AS rows FROM unresolved_launches").get()?.rows,
        result === "live" ? 1 : 0, result);
    } finally { database.close(); }
  }
  assert.equal(client.calls.filter(call => call.method === "pane.send_input" && call.written).length, 4);
}

void test("a Gemini resume journals an unconfirmed launch and clears a disarmed or ready one", {
  skip: process.platform === "win32", timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async context => {
  await checkGeminiResumeJournal(context);
});

void test("a sampled marked launch records use of its copy", {
  skip: process.platform === "win32", timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async context => {
  await checkGeminiResumeJournal(context, true);
});

void test("a Gemini resume refuses a rotated gateway key before lookup or the daemon write", {
  skip: process.platform === "win32", timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async context => {
  const { target, options, queue, cwd } = geminiResumeFixture(context);
  const configPath = join(cwd, "herdr.toml");
  const clientKeyPath = join(cwd, "client-key");
  writeFileSync(configPath, "[session]\nresume_agents_on_restore = false\n");
  const gate = new HerdrRestoreGate(() => ({ configPath, executable: process.execPath, installConfigDirectory: cwd }),
    (path) => Promise.resolve({ path }), () => Promise.resolve(true));
  const gateway = new GatewayLaunchRoute({ ports: { gemini: 1 }, clientKeyPath, routeDirectory: join(cwd, "routes"),
    geminiIngressPortPath: join(cwd, "port"), geminiRestoreGate: gate });
  context.after(() => gateway.stop());
  gate.generationChanged(DAEMON_GENERATION);
  await gateway.startGeminiIngress();
  for (const phase of ["write", "lookup"] as const) {
    writeFileSync(clientKeyPath, "before-key", { mode: 0o600 });
    const route = await gateway.launchArgs(null, "gemini", target.paneId);
    assert.ok(route.accepted && route.childEnv !== undefined);
    const rotate = () => {
      writeFileSync(clientKeyPath, "after-key");
      assert.notEqual(gateway.managedRoute("gemini")?.revision, route.managedRoute.revision);
    };
    const client = new FakeDaemonClient();
    queue(client, 4);
    client.enqueue("pane.send_input", { result: {}, beforeAdmission: rotate });
    let lookups = 0;
    const world = actionWorld(client, { ...options,
      launchRoute: () => { if (phase === "lookup") rotate(); return route; },
      sessionLister: { list: () => assert.fail(), find: () => { lookups++; return Promise.resolve(true); } },
    });
    await assert.rejects(world.executor.resumeInPane(target, 3), { message: "Gemini gateway route changed" });
    assert.equal(lookups, phase === "lookup" ? 0 : 1);
    assert.equal(client.calls.some(call => call.method === "pane.send_input"), phase === "write");
    assert.equal(client.calls.some(call => (call.method === "pane.send_input" || call.method === "agent.start") && call.written), false);
  }
});

void test("shutdown drains a pending Gemini resume and a journal read failure cannot skip disarm", {
  skip: process.platform === "win32", timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async context => {
  const { target, options, queue, cwd } = geminiResumeFixture(context);
  for (const phase of ["shutdown", "read failure"] as const) {
    const store = new StartAttempts(cwd, phase);
    context.after(() => store.close());
    if (phase === "read failure") {
      context.mock.method(store, "canRetireLauncher", () => { throw new Error("fixture journal read failure"); });
    }
    const client = new FakeDaemonClient();
    const world = actionWorld(client, { ...options, startAttempts: store,
      launchRoute: () => ({ accepted: true, flags: ["--settings", join(cwd, "agy.json")],
        managedRoute: { label: "Gemini gateway", revision: "fixture" },
        childEnv: geminiChildEnvironment("http://127.0.0.1:18470"), verify: () => Promise.resolve(undefined) }),
      sessionLister: { list: () => assert.fail(), find: () => Promise.resolve(true) },
    });
    queue(client, 6);
    client.enqueue("pane.process_info", { result: processInfoResult({}) });
    const wrote = Promise.withResolvers<void>();
    client.enqueue("pane.send_input", { afterAdmission: () => wrote.resolve() });
    const resumed = world.executor.resumeInPane(target, 3);
    const refused = assert.rejects(resumed, { message: "Session resume is unconfirmed." });
    await wrote.promise;
    const send = client.calls.find(call => call.method === "pane.send_input") ?? assert.fail("resume did not write");
    const script = /'([^']+\/launch)'$/u.exec(String(send.params.text))?.[1] ?? assert.fail("missing launcher script");
    const link = /^exec '([^']+\/agy)'/mu.exec(readFileSync(script, "utf8"))?.[1] ?? assert.fail("missing launch link");
    try {
      if (phase === "shutdown") world.executor.stop();
    } finally {
      send.complete({});
      await refused;
    }
    assert.equal(existsSync(script), false, phase);
    assert.equal(existsSync(link), false, phase);
    if (phase === "shutdown") assert.equal(store.canRetireLauncher("unknown"), false, "closed store");
    else store.close();
    const database = new DatabaseSync(startAttemptsPath(cwd, phase), { readOnly: true });
    try { assert.deepEqual(database.prepare("SELECT id FROM unresolved_launches").all(), [], phase); }
    finally { database.close(); }
  }
});

const EARLIER_AGENT_ID = "11111111-1111-4111-8111-111111111111";

/** A gemini pane whose conversation has an earlier gateway lane, with the identity store on. */
async function endedGatewayLane(context: TestContext, overrides: Partial<Parameters<typeof actionWorld>[1]> = {}) {
  const { target, pane, options, cwd } = geminiResumeFixture(context);
  const store = new StartAttempts(cwd, NODE_ID);
  context.after(() => store.close());
  const settings = join(cwd, "agy.json");
  const childEnv = geminiChildEnvironment("http://127.0.0.1:18470");
  const session = { agent: "agy", kind: "id", source: "herdr:antigravity_cli", value: target.sessionId };
  const identities = fileIdentities(resolveAgentIdentitiesPath(join(cwd, "dispatch-roster.json")));
  await identities.record({ cairnAgentId: EARLIER_AGENT_ID, agentKind: "gemini", herdrSession: "default",
    tuple: { agent: session.agent, source: session.source, kind: "id", value: session.value },
    launchPaneId: pane.pane_id, launchTerminalId: "term-ended", launchId: randomUUID(), launchedAtMs: 1 }, []);
  const lane = (id: string, ticket: string, ready: boolean, { agent = EARLIER_AGENT_ID, journal = true }: { agent?: string | null; journal?: boolean } = {}) => {
    store.consumeCreate(id, DAEMON_GENERATION);
    store.bind(id, DAEMON_GENERATION, { paneId: pane.pane_id, workspaceId: pane.workspace_id, terminalId: pane.terminal_id });
    const journaled = () => {
      store.journalLaunch(`launch-${id}`, DAEMON_GENERATION, pane.pane_id, target.name, () => store.consumeStart(id, DAEMON_GENERATION,
        pane.pane_id, pane.terminal_id, { result: { paneId: pane.pane_id, agentId: pane.terminal_id, sessionId: target.sessionId },
          ...(agent === null ? {} : { cairnAgentId: agent }), launch: { childEnv, folder: cwd } } as unknown as
          Parameters<StartAttempts["consumeStart"]>[4]), id);
      if (ready) store.settleLaunch(`launch-${id}`, "ready");
      store.recordTicket(id, ticket);
    };
    if (journal) journaled();
    return journaled;
  };
  const client = new FakeDaemonClient();
  const unroutedGemini = new UnroutedGemini({
    attempts: store, clock: () => 0, timer: () => () => {}, generation: () => DAEMON_GENERATION, processStartResolutionMs: 1_000,
    coverage: () => ({ served: true, baseUrl: "http://127.0.0.1:18470" }), daemonIdentity: () => "daemon",
    listedAgent: () => undefined, readBirth: () => Promise.resolve(undefined), diagnose: () => {},
    read: method => Promise.resolve(method === "pane.get" ? { pane: { ...pane, agent_session: session } }
      : { process_info: shellAloneProcessInfo() }),
  });
  const world = actionWorld(client, { ...options, startAttempts: store, unroutedGemini, identities,
    rosterMutation: { clearParent: () => Promise.resolve(), setParent: () => Promise.resolve() } as unknown as ActionRosterMutation,
    launchRoute: () => ({ accepted: true, flags: ["--no-server", "--settings", settings],
      managedRoute: { label: "Gemini gateway", revision: "fixture" }, childEnv, verify: () => Promise.resolve(undefined) }),
    sessionLister: { list: () => assert.fail(), find: () => Promise.resolve(true) },
    githubLane: { processTable: { platform: "linux", identityPlatform: "linux", maxBufferBytes: 1024,
      read: () => Promise.resolve({ kind: "ok", rows: [{ kind: "valid", pid: 4242, parentPid: 1, basename: "bash" }] }) } as never },
    ...overrides,
  });
  context.mock.method(process, "kill", () => true);
  let ownerPid = 5150;
  const launchesAs = () => {
    ownerPid += 1;
    client.reset();
    for (let count = 0; count < 24; count++) client.enqueue("pane.get", { result: { pane } });
    for (let count = 0; count < 4; count++) client.enqueue("agent.list", { result: { agents: [] } });
    for (let count = 0; count < 2; count++) client.enqueue("pane.process_info", { result: processInfoResult(shellAloneProcessInfo()) });
    client.enqueue("pane.send_input", { result: {}, afterAdmission: () => {
      const command = String(client.calls.findLast(call => call.method === "pane.send_input")?.params.text);
      const script = readFileSync(/'([^']+\/launch)'$/u.exec(command)?.[1] ?? assert.fail(command), "utf8");
      const link = /^exec '([^']+\/agy)' '--no-server' '--settings'/mu.exec(script)?.[1] ?? assert.fail(script);
      writeFileSync(join(dirname(link), "pid"), String(ownerPid));
      const argv = [link, "--no-server", "--settings", settings, "--conversation", target.sessionId];
      const foreground = { shell_pid: 4242, foreground_process_group_id: ownerPid, foreground_processes: [{ pid: ownerPid, argv }] };
      for (let count = 0; count < 14; count++) client.enqueue("pane.process_info", { result: processInfoResult(foreground) });
      for (let count = 0; count < 4; count++) client.enqueue("agent.list", { result: { agents: [{ ...pane, agent: "agy",
        name: target.name, agent_status: "idle", state_change_seq: 1, interactive_ready: true, agent_session: session }] } });
    } });
  };
  const reopen = async (requestId: string) => {
    const before = replies(world.link).length;
    world.executor.receive(actionRequest("agent.start", { kind: "gemini", name: target.name, paneId: target.paneId, args: [],
      workingDirectory: cwd, resumeSessionId: target.sessionId, cairnAgentId: "33333333-3333-4333-8333-333333333333" }, requestId), world.link);
    await until(() => replies(world.link).length > before, context.signal);
    return replies(world.link).at(-1);
  };
  const newest = async () => {
    // The ticket is written off the reply path, one turn later.
    await new Promise(resolve => setImmediate(resolve));
    const database = new DatabaseSync(startAttemptsPath(cwd, NODE_ID), { readOnly: true });
    try {
      return database.prepare(`
        SELECT id, workspace, pane, terminal, started, ticket, json_extract(result, '$.expectedSessionId') AS session,
          json_extract(result, '$.launch.childEnv') IS NOT NULL AS gateway
        FROM start_attempts JOIN start_receipts USING (id) ORDER BY start_attempts.rowid DESC LIMIT 1
      `).get();
    } finally { database.close(); }
  };
  return { cwd, target, pane, store, world, lane, launchesAs, reopen, newest };
}

void test("a gateway start without a host attempt records a full one and reuses its ended terminal", {
  skip: process.platform === "win32", timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async context => {
  const { cwd, target, pane, world, lane, launchesAs, reopen, newest } = await endedGatewayLane(context);
  lane("earlier", "CAI-7", true);
  for (const phase of ["local resume", "reopen"] as const) {
    launchesAs();
    if (phase === "local resume") await world.executor.resumeInPane(target, 3);
    else assert.equal((await reopen("reopen"))?.outcome, "ok", JSON.stringify(replies(world.link)));
    const row = await newest();
    assert.ok(row !== undefined && row.id !== "earlier", phase);
    if (phase === "reopen") {
      assert.equal(row.id, "reopen");
      // A replay answers from this receipt, so it holds what the reply said.
      const reply = replies(world.link).at(-1) as { result?: unknown };
      const database = new DatabaseSync(startAttemptsPath(cwd, NODE_ID), { readOnly: true });
      const saved = database.prepare("SELECT json_extract(result, '$.result') AS saved FROM start_receipts WHERE id = 'reopen'").get();
      database.close();
      assert.deepEqual(JSON.parse(String(saved?.saved)), JSON.parse(JSON.stringify(reply.result)));
    }
    assert.deepEqual({ ...row, id: "" }, { id: "", workspace: pane.workspace_id, pane: pane.pane_id, terminal: pane.terminal_id,
      started: 1, ticket: "CAI-7", session: target.sessionId, gateway: 1 }, phase);
  }
});

void test("a link replaced after the launch leaves a running start a success", {
  skip: process.platform === "win32", timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async context => {
  let admitted = true;
  const { lane, launchesAs, reopen } = await endedGatewayLane(context, {
    isAdmittedLink: () => admitted,
    rosterMutation: { clearParent: () => { admitted = false; return Promise.resolve(); } } as unknown as ActionRosterMutation,
  });
  lane("earlier", "CAI-7", true);
  launchesAs();
  assert.equal((await reopen("reopen"))?.outcome, "ok");
});

void test("a resume that names no ticket takes the newest earlier launch's, as it reads then", {
  skip: process.platform === "win32", timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async context => {
  for (const [row, expected] of [["kept", "CAI-1"], ["changed", "CAI-2"], ["removed", null], ["newest unconfirmed", null],
    ["newest fenced", "CAI-1"], ["journaled last", "CAI-1"], ["newest without an agent ID", "CAI-1"]] as const) {
    await context.test(row, async nested => {
      const { store, world, lane, launchesAs, reopen, newest } = await endedGatewayLane(nested);
      const other = "44444444-4444-4444-8444-444444444444";
      if (row === "journaled last") {
        // Created first and journaled last, so it is the newer launch.
        const first = lane("first", "CAI-1", true, { journal: false });
        lane("second", "CAI-3", true, { agent: other });
        first();
      } else lane("first", "CAI-1", true);
      if (row === "newest without an agent ID") lane("second", "CAI-3", true, { agent: null });
      if (row === "newest fenced") {
        lane("second", "CAI-3", false, { agent: other });
        store.settleLaunch("launch-second", "fenced");
      }
      if (row === "changed") store.setLaneTicket(EARLIER_AGENT_ID, "CAI-2");
      if (row === "removed") store.setLaneTicket(EARLIER_AGENT_ID, "");
      if (row === "newest unconfirmed") lane("second", "CAI-3", false);
      launchesAs();
      assert.equal((await reopen("reopen"))?.outcome, "ok", JSON.stringify(replies(world.link)));
      const written = await newest();
      assert.deepEqual([written?.id, written?.ticket ?? null], ["reopen", expected]);
    });
  }
});

void test("a gateway start whose record cannot be bound releases its pane and name", {
  skip: process.platform === "win32", timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async context => {
  const { store, world, launchesAs, reopen } = await endedGatewayLane(context);
  const bind = context.mock.method(store, "bind", () => { throw new Error("database is full"); });
  for (const requestId of ["first", "second"]) {
    launchesAs();
    const reply = await reopen(requestId);
    assert.deepEqual([reply?.outcome, bind.mock.callCount()], ["refused", requestId === "first" ? 1 : 2], JSON.stringify(reply));
  }
  assert.equal(replies(world.link).length, 2);
});

void test("a disposable launch preserves the reserved roster entry and identity bytes on success and failure", async context => {
  const root = mkdtempSync(join(tmpdir(), "cairn-canary-"));
  const name = "cairn-lane-canary";
  const identityPath = resolveAgentIdentitiesPath(join(root, "dispatch-roster.json"));
  const startupRow = { name, pane_id: "pane-a", terminal_id: "terminal-a", workspace_id: "work-a", agent: "claude" };
  const store = new StartAttempts(root, NODE_ID);
  context.after(() => store.close());
  // Hooks run in registration order; Windows refuses to delete the open SQLite file.
  context.after(() => rmSync(root, { recursive: true, force: true }));
  for (const outcome of ["ready", "refused"]) {
    const client = new FakeDaemonClient();
    const requestId = `canary-${outcome}`;
    const roster = new Map([[name, "existing-parent"]]);
    const identityBytes = outcome === "ready" ? "{\"records\":[]}\n" : undefined;
    if (identityBytes !== undefined) writeFileSync(identityPath, identityBytes);
    else rmSync(identityPath, { force: true });
    if (outcome === "ready") {
      client.enqueue("agent.start", { result: { type: "agent_started", agent: { ...startupRow, session_id: "session-a" } } });
      client.enqueue("agent.list", { result: { type: "agent_list", agents: [{ ...startupRow, agent_status: "idle", interactive_ready: true }] } });
    } else client.enqueue("agent.start", { error: new HerdrDaemonResponseError("agent_name_taken", "name taken") });
    const world = actionWorld(client, { startAttempts: store, identities: fileIdentities(identityPath), rosterMutation: {
      setParent: () => assert.fail("unexpected roster write"),
      clearParent: entry => { roster.delete(entry.agentName); return Promise.resolve(); },
      forgetAgent: () => assert.fail("unexpected roster write"),
    } });
    world.executor.receive(actionRequest("agent.start", { name, kind: "claude", paneId: "pane-a", args: [] }, requestId), world.link);
    await until(() => replies(world.link).length > 0, context.signal);
    assert.equal(replies(world.link)[0]?.outcome, outcome === "ready" ? "ok" : "refused");
    assert.deepEqual([...roster], [[name, "existing-parent"]]);
    assert.equal(existsSync(identityPath) ? readFileSync(identityPath, "utf8") : undefined, identityBytes);
    assert.deepEqual(client.calls.map(call => call.method), outcome === "ready" ? ["agent.start", "agent.list"] : ["agent.start"]);
    if (outcome === "ready") assert.equal(store.canRetireLauncher(requestId), true);
    const database = new DatabaseSync(startAttemptsPath(root, NODE_ID));
    try { assert.deepEqual(database.prepare("SELECT * FROM start_attempts").all(), []); }
    finally { database.close(); }
  }
});

const terminalPane = { pane_id: "pane-t", terminal_id: "term-a", workspace_id: "ws-t" };
const createdTerminal = { result: { type: "workspace_created", workspace: { workspace_id: "ws-t" }, tab: { tab_id: "tab-own" }, root_pane: terminalPane } };

void test("terminal.open succeeds with the relay down and starts held, while an agent workspace is still refused", async context => {
  const root = mkdtempSync(join(tmpdir(), "cairn-terminal-hold-"));
  const store = new StartAttempts(root, NODE_ID);
  context.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  assert.equal(store.holdSource("move"), true);
  const client = new FakeDaemonClient();
  client.enqueue("workspace.create", createdTerminal);
  client.enqueue("workspace.create", createdTerminal);
  let relayReady = false;
  const world = actionWorld(client, { startAttempts: store, githubLane: { githubLaneReady: () => relayReady } });
  world.executor.receive(actionRequest("terminal.open", { id: "one", workingDirectory: "/work" }, "open"), world.link);
  await flushActionWork();
  assert.deepEqual(successfulResult(world.link), { workspaceId: "ws-t", paneId: "pane-t", terminalId: "term-a" });
  assert.deepEqual(client.calls[0]?.params, { cwd: "/work", label: "cairn-terminal-one", focus: false });
  world.executor.receive(actionRequest("workspace.create", { workingDirectory: "/work", label: "lane" }, "agent"), world.link);
  await flushActionWork();
  relayReady = true;
  world.executor.receive(actionRequest("workspace.create", { workingDirectory: "/work", label: "lane" }, "held"), world.link);
  await flushActionWork();
  const refusals = replies(world.link).slice(1).map(reply => reply.outcome === "refused" ? reply.reason.code : reply.outcome);
  assert.deepEqual(refusals, ["daemon-refused", "source-held"]);
  assert.equal(client.calls.filter(call => call.written).length, 1);
});

const changedPaneWrites = [
  ["pane.input", { paneId: "pane-t", text: "ls" }, "pane.send_text"],
  ["pane.keys", { paneId: "pane-t", keys: ["enter"] }, "pane.send_keys"],
  ["pane.read", { paneId: "pane-t", source: "visible", lines: 10 }, "pane.read"],
  ["pane.close", { paneId: "pane-t" }, "pane.close"],
  ["pane.resize", { paneId: "pane-t", columns: 100, rows: 30 }, "pane.resize"],
] as const;

void test("a pane whose terminal_id changed is never written to", async () => {
  for (const [action, payload, write] of changedPaneWrites) {
    const client = new FakeDaemonClient();
    client.enqueue("pane.get", { result: { pane: { ...terminalPane, terminal_id: "term-b" } } });
    client.enqueue(write, { result: { type: "ok", read: { text: "", truncated: false } } });
    let applied = 0;
    let flush = (): void => undefined;
    const resize = new PaneResizeDebouncer({
      apply: () => { applied += 1; return Promise.resolve({ kind: "applied" }); },
      readTerminalId: () => Promise.resolve("term-b"),
      timer: (callback) => { flush = callback; return () => undefined; },
    });
    const world = actionWorld(client, { resizePane: (request, admission) => resize.resize(request, admission) });
    world.executor.receive(actionRequest(action, { ...payload, expectedTerminalId: "term-a" }, action), world.link);
    await flushActionWork();
    flush();
    await flushActionWork();
    assert.deepEqual(refusalReason(world.link), { code: "not-found" }, action);
    assert.deepEqual(client.calls.filter(call => call.written && call.method !== "pane.get"), [], action);
    assert.equal(applied, 0, action);
  }
});

void test("input and keys read a pane's terminal once until the pane ends", async () => {
  const client = new FakeDaemonClient();
  for (let index = 0; index < 2; index += 1) client.enqueue("pane.get", { result: { pane: terminalPane } });
  for (let index = 0; index < 2; index += 1) client.enqueue("pane.send_text", { result: { type: "ok" } });
  client.enqueue("pane.send_keys", { result: { type: "ok" } });
  const checkedTerminals = new Map<string, string>();
  const world = actionWorld(client, { terminals: { checkedTerminals } });
  const expected = { paneId: "pane-t", expectedTerminalId: "term-a" };
  const send = async (action: "pane.input" | "pane.keys", requestId: string): Promise<void> => {
    world.executor.receive(actionRequest(action, action === "pane.input" ? { ...expected, text: "a" } : { ...expected, keys: ["enter"] }, requestId), world.link);
    await flushActionWork();
  };
  await send("pane.input", "first");
  await send("pane.keys", "cached");
  checkedTerminals.delete("pane-t");
  await send("pane.input", "reread");
  assert.deepEqual(client.calls.map(call => call.method), ["pane.send_text", "pane.get", "pane.send_keys", "pane.send_text", "pane.get"]);
});

const claudeStopFixture = (name: string): string =>
  stripVTControlCharacters(readFileSync(new URL(`fixtures/claude-input/${name}.txt`, import.meta.url), "utf8"));
const codexStopFixture = (name: string, directory = "prompt"): string =>
  stripVTControlCharacters(readFileSync(new URL(`../../sidecar/test/fixtures/${directory}/${name}.txt`, import.meta.url), "utf8"));
const claudeWorking = claudeStopFixture("turn-running-ansi");
const codexWorking = codexStopFixture("codex-0.174.0-working-ansi");
const codexApproval = codexStopFixture("codex-windows-approval-visible");
const codexDraft = codexStopFixture("codex-0.174.0-draft-ansi");
const codexFolded = codexStopFixture("codex-0.162.1-queued-question-collapsed-plain");
const draftLine = codexDraft.split(/\r?\n/u).find((line) => line.startsWith("›")) ?? "";
const codexWorkingWithDraft = codexWorking.replace(/^›.*$/mu,
  [draftLine, ...Array.from({ length: 5 }, () => "  draft continuation")].join("\n"));
const stopCases = [
  { title: "Claude sends one Esc", kind: "claude", screen: claudeWorking, writes: true },
  { title: "Claude stops while a prompt is queued", kind: "claude", screen: claudeStopFixture("queued-while-busy"), writes: true },
  { title: "Claude stops with bare composer rules", kind: "claude", screen: claudeStopFixture("bare-composer-rules"), writes: true },
  { title: "Codex sends one Esc", kind: "codex", screen: codexWorking, writes: true, after: codexApproval, notice: "An approval is open" },
  { title: "Codex stops during the hollow spinner frame", kind: "codex", screen: codexStopFixture("codex-0.179.0-working-plain", "stop"), writes: true },
  { title: "Codex stops while the composer shows the stream interrupt hint", kind: "codex", screen: codexStopFixture("codex-0.179.0-streaming-plain", "stop"), writes: true },
  { title: "Codex stops with a changing status heading", kind: "codex", screen: codexWorking.replace("• Working", "◦ Mapping the app structure"), writes: true },
  { title: "Codex transcript marker receives no key", kind: "codex", screen: "• Working (2s • esc to interrupt)\n\n• A later assistant message\n\n› Ask Codex to do anything", refusal: "daemon-refused" },
  { title: "Codex stops with a multiline draft", kind: "codex", screen: codexWorkingWithDraft, writes: true },
  { title: "Claude approval stays open", kind: "claude", screen: "Do you want to proceed?\nEsc to cancel", refusal: "stop-approval-open" },
  { title: "Claude question stays open", kind: "claude", screen: "Which option?\nEnter to select", refusal: "stop-question-open" },
  { title: "Codex approval stays open", kind: "codex", screen: codexApproval, refusal: "stop-approval-open" },
  { title: "Codex question stays open", kind: "codex", screen: "Which option?\nEnter to submit answer", refusal: "stop-question-open" },
  { title: "Codex folded question stays open", kind: "codex", screen: codexFolded, refusal: "stop-question-open" },
  { title: "Codex protects a folded question with no visible composer", kind: "codex", screen: codexFolded.slice(0, codexFolded.lastIndexOf("\n›")), refusal: "stop-question-open" },
  { title: "Codex stops with a queued message", kind: "codex", screen: codexFolded.replace(/ {2}\? 1 question[^\n]*\n[^\n]+/u, "  A queued message"), writes: true },
  { title: "Codex protects two folded questions behind a queued message", kind: "codex", screen: codexFolded.replace("? 1 question", "A queued message\n  ? 2 questions"), refusal: "stop-question-open" },
  { title: "Codex stops with a clipped status", kind: "codex", screen: codexWorking.replace(/(esc to interrupt\))[^\n]*/u, "$1…"), writes: true },
  ...["", "…", " …", " ·…", " · background work"].map((suffix) => ({
    title: `Codex accepts the status suffix ${JSON.stringify(suffix)}`, kind: "codex", writes: true,
    screen: codexWorking.replace(/(esc to interrupt\))[^\n]*/u, `$1${suffix}`),
  })),
  { title: "Codex rejects an ellipsis inside a status row", kind: "codex", screen: codexWorking.replace(/(esc to interrupt\))[^\n]*/u, "$1… more text"), refusal: "daemon-refused" },
  ...[
    { title: "Codex protects a wrapped approval footer", footer: "Press enter to confirm\n  or esc to cancel", refusal: "stop-approval-open" },
    { title: "Codex protects a wrapped queue footer", footer: "enter submit ctrl+] skip\n  shift+→ main prompt", refusal: "stop-question-open" },
    { title: "Codex protects a wrapped question footer", footer: "enter to submit\n  answer", refusal: "stop-question-open" },
  ].map((scenario) => ({ ...scenario, kind: "codex", screen: `› Draft\n\n  Dialog footer\n  ${scenario.footer}\n  esc to interrupt` })),
  { title: "Stop refuses a replacement session on the same pane", kind: "claude", screen: claudeWorking, session: "session-new", refusal: "daemon-refused" },
  { title: "Codex menu stays open", kind: "codex", screen: `${codexWorking}\n› 1. Model\n2. Effort`, refusal: "stop-menu-open" },
  { title: "Idle agent receives no key", kind: "claude", screen: claudeWorking, status: "idle", refusal: "daemon-refused" },
  { title: "Unclear screen receives no key", kind: "codex", screen: "", refusal: "daemon-refused" },
] as const;

for (const scenario of stopCases) {
  void test(scenario.title, async () => {
    const client = new FakeDaemonClient();
    const order: string[] = [];
    client.enqueue("agent.get", { result: { agent: {
      agent: scenario.kind, agent_session: { agent: scenario.kind, value: "session" in scenario ? scenario.session : "session-a" },
      agent_status: "status" in scenario ? scenario.status : "working",
    } } });
    client.enqueue("pane.read", { result: { read: { text: scenario.screen } }, afterAdmission: () => { order.push("read"); } });
    client.enqueue("pane.send_keys", { result: { type: "ok" }, afterAdmission: () => { order.push("key"); } });
    if ("writes" in scenario) client.enqueue("pane.read", {
      result: { read: { text: "after" in scenario ? scenario.after : "" } }, afterAdmission: () => { order.push("read"); },
    });
    const world = actionWorld(client);
    world.executor.receive(actionRequest("pane.keys", { paneId: "pane-a", keys: ["escape"], stopSessionId: "session-a" }, "stop"), world.link);
    await flushActionWork();
    const written = client.calls.filter((call) => call.written);
    if ("refusal" in scenario) {
      assert.deepEqual(refusalReason(world.link), { code: scenario.refusal });
      assert.deepEqual(written.map((call) => call.method), "session" in scenario ? ["agent.get"] : ["agent.get", "pane.read"]);
    } else {
      assert.deepEqual(order, ["read", "key", "read"]);
      assert.deepEqual(written.filter((call) => call.method === "pane.send_keys").map((call) => call.params), [
        { pane_id: "pane-a", keys: ["escape"] },
      ]);
      assert.equal(written.find((call) => call.method === "pane.send_keys")?.options.writeWithConnect, true);
      assert.deepEqual(successfulResult(world.link), { accepted: true, ...("notice" in scenario ? { stopNotice: scenario.notice } : {}) });
    }
  });
}

void test("terminal.list joins marked workspaces with their panes and reports each asked pane", async () => {
  const client = new FakeDaemonClient();
  client.enqueue("workspace.list", { result: { workspaces: [{ workspace_id: "ws-t", label: "cairn-terminal-one" }, { workspace_id: "ws-l", label: "lane" }, { workspace_id: "ws-o", label: "cairn-terminal-my notes" }] } });
  client.enqueue("pane.list", { result: { panes: [terminalPane, { pane_id: "pane-l", terminal_id: "term-l", workspace_id: "ws-l" }, { pane_id: "pane-o", terminal_id: "term-o", workspace_id: "ws-o" }] } });
  const world = actionWorld(client);
  world.executor.receive(actionRequest("terminal.list", { panes: [
    { paneId: "pane-t", terminalId: "term-a" }, { paneId: "pane-l", terminalId: "term-old" }, { paneId: "pane-x", terminalId: "term-x" },
  ] }, "list"), world.link);
  await flushActionWork();
  assert.deepEqual(successfulResult(world.link), {
    terminals: [{ id: "one", workspaceId: "ws-t", paneId: "pane-t", terminalId: "term-a" }],
    panes: [{ paneId: "pane-t", state: "live" }, { paneId: "pane-l", state: "replaced" }, { paneId: "pane-x", state: "gone" }],
  });
});

void test("terminal.list says where a moved terminal runs, and a close there ends nothing", async () => {
  const moved = { pane_id: "pane-new", terminal_id: "term-a", workspace_id: "ws-l" };
  const panes = [moved, { pane_id: "pane-s", terminal_id: "term-s", workspace_id: "ws-t" }];
  const workspaces = [{ workspace_id: "ws-t", label: "cairn-terminal-one" }, { workspace_id: "ws-l", label: "repo" }];
  const client = listedClient(workspaces, panes);
  listedClient(workspaces, panes, client);
  const world = actionWorld(client);
  world.executor.receive(actionRequest("terminal.list", { panes: [{ paneId: "pane-t", terminalId: "term-a" }, { paneId: "pane-x", terminalId: "term-x" }] }, "list"), world.link);
  await flushActionWork();
  const reply = parseConnectorFrame(serializeFrame(replies(world.link)[0]!));
  assert.deepEqual(reply.type === "connector.action.reply" && reply.outcome === "ok" && (reply.result as TerminalListActionResult).panes, [
    { paneId: "pane-t", state: "gone", movedTo: { paneId: "pane-new", workspaceId: "ws-l" } },
    { paneId: "pane-x", state: "gone" },
  ]);
  world.executor.receive(actionRequest("terminal.close", { id: "one", paneId: "pane-new", expectedTerminalId: "term-a" }, "close"), world.link);
  await flushActionWork();
  assert.equal(replies(world.link).at(-1)?.outcome, "refused");
  assert.equal(client.calls.some(call => call.method === "workspace.close"), false);
});

const closeTerminal = { id: "one", paneId: "pane-t", expectedTerminalId: "term-a" };
const splitPane = { pane_id: "pane-s", terminal_id: "term-s", workspace_id: "ws-t" };
const otherPane = { pane_id: "pane-o", terminal_id: "term-o", workspace_id: "ws-o" };
const markedWorkspaces = [{ workspace_id: "ws-t", label: "cairn-terminal-one" }, { workspace_id: "ws-o", label: "cairn-terminal-two" }];

function listedClient(workspaces: readonly unknown[], panes: readonly unknown[], client = new FakeDaemonClient()): FakeDaemonClient {
  client.enqueue("pane.list", { result: { panes } });
  client.enqueue("workspace.list", { result: { workspaces } });
  return client;
}

void test("terminal.close ends a split terminal's workspace and drops each pane's typing check", async () => {
  const client = listedClient(markedWorkspaces, [terminalPane, splitPane, otherPane]);
  listedClient(markedWorkspaces, [terminalPane, splitPane, otherPane], client);
  client.enqueue("workspace.close", { result: { type: "ok" } });
  const checkedTerminals = new Map([["pane-t", "a"], ["pane-s", "b"], ["pane-o", "c"]]);
  const world = actionWorld(client, { terminals: { checkedTerminals } });
  world.executor.receive(actionRequest("terminal.close", closeTerminal, "close"), world.link);
  await flushActionWork();
  assert.deepEqual(successfulResult(world.link), { alreadyGone: false });
  assert.deepEqual(client.calls.filter(call => call.method === "workspace.close").map(call => call.params), [{ workspace_id: "ws-t" }]);
  assert.deepEqual([...checkedTerminals.keys()], ["pane-o"]);
});

void test("terminal.close closes nothing when the pane or its terminal does not match", async () => {
  const lane = [{ workspace_id: "ws-t", label: "lane" }];
  const rows: [string, readonly unknown[], readonly unknown[]][] = [
    ["another terminal holds the pane", markedWorkspaces, [{ ...terminalPane, terminal_id: "term-b" }]],
    ["moved to an unmarked workspace", lane, [terminalPane]],
    ["moved into another terminal's workspace", markedWorkspaces, [{ ...terminalPane, workspace_id: "ws-o" }]],
    ["moved and renumbered", markedWorkspaces, [{ ...terminalPane, pane_id: "pane-new", workspace_id: "ws-o" }]],
    ["first pane gone, split still running", markedWorkspaces, [splitPane]],
  ];
  for (const [name, workspaces, panes] of rows) {
    const client = listedClient(workspaces, panes);
    const world = actionWorld(client);
    world.executor.receive(actionRequest("terminal.close", closeTerminal, name), world.link);
    await flushActionWork();
    assert.deepEqual(refusalReason(world.link), { code: "not-found" }, name);
    assert.deepEqual(client.calls.map(call => call.method), ["pane.list", "workspace.list"], name);
  }
});

void test("terminal.close rechecks the pane's workspace as it writes", async () => {
  const listed = [terminalPane, splitPane];
  const rows: [string, readonly unknown[], readonly unknown[]][] = [
    ["the named pane moved", markedWorkspaces, [{ ...terminalPane, workspace_id: "ws-o" }, splitPane]],
    ["a sibling moved away", markedWorkspaces, [terminalPane, { ...splitPane, pane_id: "pane-new", workspace_id: "ws-o" }]],
    ["a pane was split in", markedWorkspaces, [...listed, { ...splitPane, pane_id: "pane-n", terminal_id: "term-n" }]],
    ["the workspace was renamed", [{ workspace_id: "ws-t", label: "notes" }], listed],
  ];
  for (const [name, workspaces, panes] of rows) {
    const client = listedClient(workspaces, panes, listedClient(markedWorkspaces, listed));
    client.enqueue("pane.get", { result: { pane: terminalPane } });
    client.enqueue("workspace.close", { result: { type: "ok" } });
    const world = actionWorld(client);
    world.executor.receive(actionRequest("terminal.close", closeTerminal, name), world.link);
    await flushActionWork();
    assert.deepEqual(refusalReason(world.link), { code: "not-found" }, name);
    assert.equal(client.calls.some(call => call.method === "workspace.close" && call.written), false, name);
  }
});

void test("terminal.close answers a pane that vanishes before the write as a first look would", async () => {
  const vanished = async (name: string, left: readonly unknown[]): Promise<ActionWorld> => {
    const client = listedClient(markedWorkspaces, left, listedClient(markedWorkspaces, [terminalPane]));
    client.enqueue("pane.get", { error: new HerdrDaemonResponseError("pane_not_found", "gone") });
    client.enqueue("workspace.close", { result: { type: "ok" } });
    const world = actionWorld(client);
    world.executor.receive(actionRequest("terminal.close", closeTerminal, name), world.link);
    await flushActionWork();
    return world;
  };
  assert.deepEqual(successfulResult((await vanished("nothing left", [otherPane])).link), { alreadyGone: true });
  assert.deepEqual(refusalReason((await vanished("a split still runs", [splitPane])).link), { code: "not-found" });
});

void test("terminal.close of a terminal that is already gone succeeds and says so", async () => {
  const gone = listedClient([markedWorkspaces[1]], [otherPane]);
  const raced = listedClient(markedWorkspaces, [terminalPane]);
  listedClient(markedWorkspaces, [terminalPane], raced);
  raced.enqueue("workspace.close", { error: new HerdrDaemonResponseError("workspace_not_found", "gone") });
  for (const [name, client] of [["closed earlier", gone], ["closed as it was written", raced]] as const) {
    const world = actionWorld(client);
    world.executor.receive(actionRequest("terminal.close", closeTerminal, name), world.link);
    await flushActionWork();
    assert.deepEqual(successfulResult(world.link), { alreadyGone: true }, name);
  }
});

void test("GH_CONFIG_DIR is set only when the pane would miss the Windows login", async context => {
  const root = mkdtempSync(join(tmpdir(), "cairn-terminal-gh-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const [bare, ownGh, appData, noLogin] = ["bare", "own", "appdata", "empty"].map(name => join(root, name)) as [string, string, string, string];
  for (const directory of [bare, join(ownGh, "gh"), join(appData, "GitHub CLI"), noLogin]) mkdirSync(directory, { recursive: true });
  const login = join(appData, "GitHub CLI");
  const rows: [string, NodeJS.Platform, NodeJS.ProcessEnv, Record<string, string> | undefined][] = [
    ["missing", "win32", { XDG_CONFIG_HOME: bare, APPDATA: appData }, { GH_CONFIG_DIR: login }],
    ["own gh folder", "win32", { XDG_CONFIG_HOME: ownGh, APPDATA: appData }, undefined],
    ["already set", "win32", { XDG_CONFIG_HOME: bare, APPDATA: appData, GH_CONFIG_DIR: "/mine" }, undefined],
    ["no login", "win32", { XDG_CONFIG_HOME: bare, APPDATA: noLogin }, undefined],
    ["no XDG", "win32", { APPDATA: appData }, undefined],
    ["macOS", "darwin", { XDG_CONFIG_HOME: bare, APPDATA: appData }, undefined],
  ];
  for (const [name, platform, environment, expected] of rows) {
    const client = new FakeDaemonClient();
    client.enqueue("workspace.create", createdTerminal);
    const world = actionWorld(client, { platform, terminals: { environment } });
    world.executor.receive(actionRequest("terminal.open", { id: "one", workingDirectory: "/work" }, name), world.link);
    await flushActionWork();
    assert.deepEqual(client.calls[0]?.params.env, expected, name);
  }
});

void test("a terminal for a command answers with the shell that replaced the person's own, in the same folder and environment", async context => {
  const root = mkdtempSync(join(tmpdir(), "cairn-command-shell-"));
  context.after(() => { rmSync(root, { recursive: true, force: true }); });
  const login = join(root, "GitHub CLI");
  mkdirSync(login);
  for (const [platform, commandShell, env] of [["darwin", ["/bin/zsh", "-l"], undefined], ["win32", ["powershell.exe"], { GH_CONFIG_DIR: login }]] as const) {
    const client = new FakeDaemonClient();
    client.enqueue("workspace.create", createdTerminal);
    client.enqueue("layout.apply", { result: { type: "layout_apply", layout: { workspace_id: "ws-t", tab_id: "tab-new", root: { type: "pane", pane_id: "pane-new" } } } });
    client.enqueue("pane.get", { result: { pane: { ...terminalPane, pane_id: "pane-new", terminal_id: "term-new" } } });
    const world = actionWorld(client, { platform, terminals: { commandShell, environment: { XDG_CONFIG_HOME: join(root, "xdg"), APPDATA: root } } });
    world.executor.receive(actionRequest("terminal.open", { id: "one", workingDirectory: "/work", forCommand: true }, platform), world.link);
    await flushActionWork();
    assert.deepEqual(successfulResult(world.link), { workspaceId: "ws-t", paneId: "pane-new", terminalId: "term-new" }, platform);
    const replaced = client.calls.find(call => call.method === "layout.apply")?.params;
    assert.deepEqual(replaced, { tab_id: "tab-own", focus: false,
      root: { type: "pane", cwd: "/work", command: commandShell, ...(env === undefined ? {} : { env }) } }, platform);
    assert.deepEqual(client.calls[0]?.params.env, env, platform);
  }
});

void test("a command's shell that does not start refuses the open, and an ordinary terminal keeps the person's shell", async () => {
  for (const forCommand of [true, undefined]) {
    const client = new FakeDaemonClient();
    client.enqueue("workspace.create", createdTerminal);
    const failure = new HerdrDaemonResponseError("layout_apply_failed", "no such file");
    client.enqueue("layout.apply", { error: failure });
    const diagnosticCalls: [message: string, error?: unknown][] = [];
    const world = actionWorld(client, { platform: "darwin", diagnosticCalls });
    world.executor.receive(actionRequest("terminal.open", { id: "one", workingDirectory: "/work", ...(forCommand === undefined ? {} : { forCommand }) }, "open"), world.link);
    await flushActionWork();
    if (forCommand === true) assert.deepEqual([refusalReason(world.link), diagnosticCalls], [{ code: "daemon-refused" }, [["The command's shell did not start: layout_apply_failed", failure]]]);
    else assert.deepEqual([successfulResult(world.link), client.calls.length], [{ workspaceId: "ws-t", paneId: "pane-t", terminalId: "term-a" }, 1]);
  }
});

void test("a matching terminal_id lets read, close and resize through", async () => {
  for (const [action, payload, write] of changedPaneWrites.slice(2)) {
    const client = new FakeDaemonClient();
    client.enqueue("pane.get", { result: { pane: terminalPane } });
    client.enqueue(write, { result: { type: "ok", read: { text: "", truncated: false } } });
    let flush = (): void => undefined;
    const size = { columns: 100, rows: 30 };
    const resize = new PaneResizeDebouncer({ apply: () => Promise.resolve({ kind: "applied", geometry: size, requested: size }),
      readTerminalId: () => Promise.resolve("term-a"), timer: (callback) => { flush = callback; return () => undefined; } });
    const world = actionWorld(client, { resizePane: (request, admission) => resize.resize(request, admission) });
    world.executor.receive(actionRequest(action, { ...payload, expectedTerminalId: "term-a" }, action), world.link);
    await flushActionWork();
    flush();
    await flushActionWork();
    assert.equal(replies(world.link)[0]?.outcome, "ok", action);
  }
});

void test("a Windows close refuses a replaced pane before reading its process tree", async () => {
  const client = new FakeDaemonClient();
  client.enqueue("pane.get", { result: { pane: { ...terminalPane, terminal_id: "term-b" } } });
  let tableReads = 0;
  const processTable = { platform: "windows", identityPlatform: "windows",
    read: () => { tableReads += 1; return Promise.reject(new Error("unread")); } } as unknown as NonNullable<ActionExecutorOptions["processTable"]>;
  const world = actionWorld(client, { platform: "win32", githubLane: { processTable } });
  world.executor.receive(actionRequest("pane.close", { paneId: "pane-t", expectedTerminalId: "term-a" }, "close"), world.link);
  await flushActionWork();
  assert.deepEqual(refusalReason(world.link), { code: "not-found" });
  assert.deepEqual([client.calls.map(call => call.method), tableReads], [["pane.get"], 0]);
});

void test("a pane that ends while its terminal is read is read again", async () => {
  const client = new FakeDaemonClient();
  const checkedTerminals = new Map<string, string>();
  client.enqueue("pane.send_text", { result: { type: "ok" } });
  client.enqueue("pane.get", { result: { pane: terminalPane }, beforeAdmission: () => checkedTerminals.delete("pane-t") });
  client.enqueue("pane.send_text", { result: { type: "ok" } });
  client.enqueue("pane.get", { result: { pane: terminalPane } });
  const world = actionWorld(client, { terminals: { checkedTerminals } });
  for (const requestId of ["during", "after"]) {
    world.executor.receive(actionRequest("pane.input", { paneId: "pane-t", text: "a", expectedTerminalId: "term-a" }, requestId), world.link);
    await flushActionWork();
  }
  assert.equal(client.calls.filter(call => call.method === "pane.get").length, 2);
});

void test("only a key that names a terminal is written with the connect, with its terminal check", async () => {
  const client = new FakeDaemonClient();
  client.enqueue("pane.send_text", { result: { type: "ok" } });
  client.enqueue("pane.get", { result: { pane: terminalPane } });
  client.enqueue("pane.send_text", { result: { type: "ok" } });
  client.enqueue("pane.send_keys", { result: { type: "ok" } });
  client.enqueue("pane.get", { result: { pane: terminalPane } });
  const world = actionWorld(client);
  for (const request of [
    actionRequest("pane.input", { paneId: "pane-a", text: "a" }, "agent"),
    actionRequest("pane.input", { paneId: "pane-t", text: "a", expectedTerminalId: "term-a" }, "plain"),
    actionRequest("pane.keys", { paneId: "pane-k", keys: ["ctrl+c"], expectedTerminalId: "term-a" }, "keys"),
  ]) {
    world.executor.receive(request, world.link);
    await flushActionWork();
  }
  assert.deepEqual(client.calls.map(call => [call.method, call.options.writeWithConnect === true]), [
    ["pane.send_text", false],
    ["pane.send_text", true],
    ["pane.get", true],
    ["pane.send_keys", false],
    ["pane.get", false],
  ]);
});

const runPayload = { paneId: "pane-t", expectedTerminalId: "term-a", folder: "/work", command: "echo SECRET", nonce: "abc123def456" };
const canonicalRefusal = new HerdrDaemonResponseError("pane_send_failed",
  "input contains a 4053-byte line but the terminal is in canonical mode with a 1024-byte limit; wait for the shell prompt and retry");

function shellClient(name: string, foregroundPid = 4242, client = new FakeDaemonClient()): FakeDaemonClient {
  const info = { shell_pid: 4242, foreground_process_group_id: foregroundPid, foreground_processes: [{ pid: foregroundPid, name }] };
  client.enqueue("pane.process_info", { result: processInfoResult(info) });
  return client;
}

/** One try: the wait's look, then the terminal and the shell read again right before the write. */
function sendTry(client: FakeDaemonClient, script: FakeDaemonScript, terminalId = "term-a"): FakeDaemonClient {
  shellClient("zsh", 4242, client);
  client.enqueue("pane.get", { result: { pane: { ...terminalPane, terminal_id: terminalId } } });
  shellClient("zsh", 4242, client);
  client.enqueue("pane.send_input", script);
  return client;
}

async function runUntilReply(world: ActionWorld): Promise<void> {
  // Bounded by stepped time, not real time: each round advances past one poll.
  for (let round = 0; round < 1_000 && replies(world.link).length === 0; round += 1) {
    await flushActionWork();
    world.clock.advance(50);
    world.clock.runDueTimers();
  }
  await flushActionWork();
}

const written = (client: FakeDaemonClient, method: string): number => client.calls.filter(call => call.method === method && call.written).length;

void test("terminal.run repeats a refused send and not an unknown one, and logs no command", async () => {
  const sends = [
    ["refused once", [canonicalRefusal, undefined], "ok", 2],
    ["outcome unknown", [new HerdrDaemonResponseError("pane_send_failed", "could not write echo SECRET")], "unknown", 1],
  ] as const;
  for (const [name, errors, outcome, count] of sends) {
    const client = new FakeDaemonClient();
    for (const error of errors) sendTry(client, error === undefined ? { result: { type: "ok" } } : { error });
    const diagnostics: unknown[] = [];
    const world = actionWorld(client, { platform: "darwin", diagnosticCalls: diagnostics as [string, unknown?][] });
    world.executor.receive(actionRequest("terminal.run", runPayload, "run"), world.link);
    await runUntilReply(world);
    assert.equal(replies(world.link)[0]?.outcome, outcome, name);
    assert.equal(written(client, "pane.send_input"), count, name);
    assert.doesNotMatch(inspect(diagnostics, { depth: 8 }), /SECRET/u, name);
  }
});

void test("terminal.run refuses a shell with no line by name and types nothing", async () => {
  for (const [platform, name, shell] of [["win32", "pwsh.exe", "pwsh"], ["win32", "cmd.exe", "cmd"], ["darwin", "-bash", "bash"], ["darwin", "fish", "fish"]] as const) {
    const client = shellClient(name);
    const world = actionWorld(client, { platform });
    world.executor.receive(actionRequest("terminal.run", runPayload, name), world.link);
    await runUntilReply(world);
    assert.deepEqual(successfulResult(world.link), { sent: false, shell }, name);
    assert.equal(written(client, "pane.send_input"), 0, name);
  }
});

void test("terminal.run types nothing into another terminal or a shell that stays busy", async () => {
  const budget = 2_000;
  const replaced = sendTry(new FakeDaemonClient(), { result: { type: "ok" } }, "term-b");
  const busy = new FakeDaemonClient();
  for (let index = 0; index < 500; index += 1) shellClient("sleep", 5150, busy);
  // Idle at the wait's look, then busy from the look before the write on.
  const started = shellClient("sleep", 5150, shellClient("zsh"));
  for (let index = 0; index < 500; index += 1) shellClient("sleep", 5150, started);
  started.enqueue("pane.get", { result: { pane: terminalPane } });
  started.enqueue("pane.send_input", { result: { type: "ok" } });
  for (const [client, code, waits] of [[replaced, "not-found", false], [busy, "busy", true], [started, "busy", true]] as const) {
    const world = actionWorld(client, { platform: "darwin", maxBudgetMilliseconds: budget });
    world.executor.receive(actionRequest("terminal.run", runPayload, code, budget), world.link);
    await runUntilReply(world);
    assert.deepEqual(refusalReason(world.link), { code });
    assert.equal(written(client, "pane.send_input"), 0, code);
    // Another terminal is refused on the first step of the clock; a busy shell only when the time is nearly gone.
    assert.ok(waits ? world.clock.nowMs > budget / 2 : world.clock.nowMs <= 50, `${code} at ${String(world.clock.nowMs)} ms`);
  }
});

void test("terminal.run waits for a shell that left the prompt before the write, and types the line once", async () => {
  const client = shellClient("sleep", 5150, shellClient("zsh"));
  client.enqueue("pane.send_input", { result: { type: "ok" } });
  sendTry(client, { result: { type: "ok" } });
  const world = actionWorld(client, { platform: "darwin" });
  world.executor.receive(actionRequest("terminal.run", runPayload, "run"), world.link);
  await runUntilReply(world);
  assert.deepEqual(successfulResult(world.link), { sent: true });
  assert.equal(written(client, "pane.send_input"), 1);
});

void test("terminal.run on Windows answers busy while the shell has a child", async () => {
  const client = new FakeDaemonClient();
  for (let index = 0; index < 500; index += 1) shellClient("powershell.exe", 4242, client);
  const row = { kind: "valid", state: undefined } as const;
  const clock = new FakeClock();
  // Like the real reader, a table read takes time and fails when it is given less.
  const read = (timeoutMs: number): Promise<ProcessTableRead> => {
    clock.advance(Math.min(600, timeoutMs));
    return Promise.resolve(timeoutMs < 600 ? { kind: "failed", durationMs: timeoutMs } as unknown as ProcessTableRead : { kind: "ok", durationMs: 600, rows: [
      { ...row, pid: 4242, parentPid: 100, basename: "powershell.exe", startedAtMs: 1 },
      { ...row, pid: 5150, parentPid: 4242, basename: "ping.exe", startedAtMs: 2 },
    ] });
  };
  const world = actionWorld(client, { platform: "win32", clock, maxBudgetMilliseconds: 2_000,
    githubLane: { processTable: { platform: "windows", identityPlatform: "windows", maxBufferBytes: 1024, read } } });
  world.executor.receive(actionRequest("terminal.run", runPayload, "child", 2_000), world.link);
  await runUntilReply(world);
  assert.deepEqual(refusalReason(world.link), { code: "busy" });
  assert.equal(written(client, "pane.send_input"), 0);
});

void test("terminal.run.read asks for fewer unwrapped rows when the reply is too large", async () => {
  const client = new FakeDaemonClient();
  client.enqueue("pane.get", { result: { pane: terminalPane } });
  client.enqueue("pane.read", { error: new HerdrDaemonClientError("reply-too-large", "too large") });
  client.enqueue("pane.read", { result: { read: { text: `abc123def456:start:\nhi\n\nabc123def456:done:0:\n`, truncated: false } } });
  const world = actionWorld(client, { platform: "darwin" });
  const { paneId, expectedTerminalId, nonce } = runPayload;
  world.executor.receive(actionRequest("terminal.run.read", { paneId, expectedTerminalId, nonce }, "read"), world.link);
  await flushActionWork();
  assert.deepEqual(successfulResult(world.link), { ended: true, exitCode: 0, output: "hi" });
  assert.deepEqual(client.calls.filter(call => call.method === "pane.read").map(call => [call.params.source, call.params.lines]),
    [["recent_unwrapped", 1000], ["recent_unwrapped", 500]]);
});

void test("the terminalRun hello flag stands for both actions and no capability names them", () => {
  const { terminals, capabilities } = actionWorld(new FakeDaemonClient()).executor.advertisedHelloActions(true);
  assert.equal(terminals.terminalRun, true);
  assert.deepEqual(capabilities.filter(name => name.startsWith("terminal.")), []);
});

void test("a machine without a shell for commands opens terminals and offers no command", () => {
  const world = actionWorld(new FakeDaemonClient(), { terminals: { commandShell: undefined } });
  assert.deepEqual(world.executor.advertisedHelloActions(true).terminals, { terminals: true, terminalClose: true });
});

void test("a pinned Codex resume with no model is left to its pin, not refused for the missing model", async context => {
  const root = mkdtempSync(join(tmpdir(), "cairn-pinned-modelless-"));
  const store = new StartAttempts(root, NODE_ID);
  context.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const sessionId = "11111111-1111-4111-8111-111111111111";
  const digest = "a".repeat(64);
  const identity = { hostId: "host", epoch: sessionId, revision: digest };
  const unexpected = () => assert.fail("resume changed the provider pin");
  const resumeFlags = ["--no-daemon", "resume", sessionId, "-c", "check_for_update_on_startup=false", "-c", "features.plugins=false"];
  const client = new FakeDaemonClient();
  const diagnostics: string[] = [];
  const sessionReads: string[] = [];
  const world = actionWorld(client, { diagnostics, platform: "darwin", startAttempts: store, isAdmittedLink: () => true,
    sessionSettings: target => { sessionReads.push(target.sessionId); return Promise.resolve({ model: "gpt-changed" }); },
    refreshProfileEpoch: () => Promise.resolve(true), observesProfileEpoch: () => true, codexResumeIsLegacy: () => Promise.resolve(false),
    sessionLister: { find: () => Promise.resolve(true), list: unexpected },
    identities: { herdrSession: "default", read: () => Promise.resolve({ kind: "ok" as const, records: [{
      cairnAgentId: sessionId, herdrSession: "default", agentKind: "codex" as const,
      tuple: { agent: "codex" as const, kind: "id" as const, source: "herdr:codex", value: sessionId }, codexProfileDigest: digest,
    }] }), record: unexpected, relaunch: () => Promise.resolve({ kind: "relaunched" as const, previous: { herdrSession: "default" } }),
    forget: unexpected, newClaudeSessionId: unexpected, openCodexThread: unexpected, openMuseSession: unexpected, archiveCodexThread: unexpected },
    verifySpawnProfile: () => Promise.resolve({ executable: "/codex", environment: { CODEX_HOME: "/pin-a", CODEX_SQLITE_HOME: "/codex-home" }, identity, resumeFlags, probeDigest: digest,
      processHome: "/pin-home", pinFlags: () => [], configArgs: [], verify: () => undefined, journal: unexpected }),
  });
  client.enqueue("workspace.create", { result: { workspace: { workspace_id: "work-a" }, root_pane: { pane_id: "pane-a", terminal_id: "term-a" } } });
  world.executor.receive(actionRequest("workspace.create", { workingDirectory: "/work", label: "cairn-spawn test", profile: null, resumeSessionId: sessionId }, "create"), world.link);
  await until(() => replies(world.link).length === 1);
  const created = replies(world.link)[0];
  assert.ok(created?.action === "workspace.create" && created.outcome === "ok" && created.result.profileReceipt, JSON.stringify(created) + diagnostics.join("\n"));
  client.enqueue("pane.get", { result: { pane: { workspace_id: "work-a", terminal_id: "term-a" } } });
  world.executor.receive(actionRequest("agent.start", { paneId: "pane-a", workingDirectory: "/work", name: "lane", kind: "codex", args: [],
    resumeSessionId: sessionId, cairnAgentId: sessionId, profileHandoff: { marker: "cairn-spawn test", receipt: created.result.profileReceipt } }, "start"), world.link);
  await until(() => replies(world.link).length === 2);
  // The unmarked fake launch is refused further on; the point is which check refuses it.
  const reply = replies(world.link)[1];
  assert.deepEqual(reply?.outcome === "refused" && reply.reason, { code: "profile-unverified" });
  assert.deepEqual(sessionReads, [], "a pinned session is never read for changed settings");
});

// The two texts agent-config's installer writes, spelled out here so the product's pattern is not its own oracle.
const quotedPath = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
const installedShim = (kind: "claude" | "codex") =>
  `#!/bin/sh\nexec ${quotedPath(process.execPath)} ${quotedPath(`/opt/o'neil/shim/bin/${kind}-launch-shim.mts`)} "$@"\n`;
const installedUnmarkedClaudeShim = '#!/bin/sh\nexec node "$(dirname "$0")/claude-launch-shim.mts" "$@"\n';

/** A marked start whose pane probes run in a real shell with `folders` first on PATH. */
async function startThroughShell(context: TestContext, kind: "claude" | "codex",
  folders: readonly (string | Readonly<{ name: string; script: string }>)[], gateway = true,
  paneVariables?: Readonly<Record<string, string>>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cairn-shim-start-")));
  const store = new StartAttempts(root, NODE_ID);
  context.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const paths = folders.map(folder => {
    if (typeof folder === "string" && folder !== "real") return folder;
    const directory = join(root, folder === "real" ? "real" : folder.name);
    mkdirSync(directory, { recursive: true });
    const program = join(directory, kind);
    if (!existsSync(program)) {
      if (folder === "real") symlinkSync(process.execPath, program);
      else writeFileSync(program, folder.script, { mode: 0o755 });
    }
    return directory;
  });
  const attempt = { id: "attempt", terminalId: "term-a" };
  const pane = { pane_id: "pane-a", terminal_id: attempt.terminalId, workspace_id: "work-a", cwd: root };
  store.consumeCreate(attempt.id, DAEMON_GENERATION);
  store.bind(attempt.id, DAEMON_GENERATION, { paneId: pane.pane_id, terminalId: attempt.terminalId, workspaceId: pane.workspace_id });
  const client = new FakeDaemonClient();
  let started: string | undefined;
  let childVariables: readonly string[] = [];
  const seen = join(root, "child-variables.json");
  const preload = join(root, "report-environment.cjs");
  // The real program is Node, so a preload stands for Claude and records the names it was started with.
  writeFileSync(preload, `require("node:fs").writeFileSync(${JSON.stringify(seen)}, JSON.stringify(Object.keys(process.env))); process.exit(0);\n`);
  const shell = systemGitRunner({ HOME: root, PATH: [...paths, "/usr/bin", "/bin"].join(":"),
    ...(paneVariables === undefined ? {} : { ...paneVariables, HERDR_PANE_ID: "pane-a", NODE_OPTIONS: `--require=${preload}` }) }, "/bin/sh");
  const type = async () => {
    const text = String(client.calls.findLast(call => call.method === "pane.send_input")?.params.text);
    const launcher = /'([^']+\/launch)'$/u.exec(text)?.[1];
    if (launcher !== undefined) {
      const link = /^\[ -x '([^']+)' \]/mu.exec(readFileSync(launcher, "utf8"))?.[1] ?? assert.fail("Missing launcher link");
      const program = realpathSync(link);
      if (paneVariables !== undefined) {
        const launch = await shell(root, ["-c", text], context.signal);
        assert.ok(launch.ok, launch.ok ? undefined : launch.detail);
        childVariables = JSON.parse(readFileSync(seen, "utf8")) as string[];
      }
      started = program;
      return;
    }
    const run = await shell(root, ["-c", text], context.signal);
    assert.ok(run.ok, run.ok ? undefined : run.detail);
    // The real program here is Node, so only its reported version is stubbed.
    // A probe of any other program keeps its own failing answer.
    if (!text.includes(`$(${quotedPath(realpathSync(process.execPath))} --version </dev/null`)) return;
    const output = /> '([^']+)'\) 2>\/dev\/null$/u.exec(text)?.[1] ?? assert.fail("Missing version probe");
    const fields = readFileSync(output, "utf8").split("\0");
    fields[7] = "0";
    fields[8] = `codex-cli ${MANAGED_CODEX_VERSION}`;
    writeFileSync(output, fields.join("\0"));
  };
  for (let read = 0; read < 100; read++) {
    client.enqueue("pane.get", { result: { pane } });
    client.enqueue("pane.process_info", { result: processInfoResult(shellAloneProcessInfo()) });
  }
  for (let write = 0; write < 4; write++) client.enqueue("pane.send_input", { afterAdmission: () => {
    const call = client.calls.findLast(made => made.method === "pane.send_input")!;
    void type().finally(() => { call.complete({}); });
  } });
  client.enqueue("agent.list", { result: { agents: [] } });
  const diagnostics: string[] = [];
  const world = actionWorld(client, { platform: "darwin", startAttempts: store, diagnostics, maxBudgetMilliseconds: CONNECTOR_TEST_HANG_CEILING_MS,
    launchRoute: () => ({ accepted: true, flags: [], ...(gateway ? { gateway: true as const } : {}) }),
    fence: { admit: () => ({ kind: "ok" }), outstandingChanged: () => undefined },
    isAdmittedLink: () => true,
    launchClock: { readLaunchProcessClockMs: () => Promise.resolve(0) },
    startProcessReader: new AgentProcessReader({ readProcessInfo: () => Promise.resolve(undefined), readStartedAtMs: () => Promise.resolve(1) }) });
  world.executor.receive(actionRequest("agent.start", { paneId: pane.pane_id, name: "lane", kind, args: [], workingDirectory: root, attempt },
    "shim-start", CONNECTOR_TEST_HANG_CEILING_MS), world.link);
  await until(() => {
    if (started !== undefined || replies(world.link).length > 0) return true;
    // Time moves only while the product sleeps on a poll, so its file work cannot use up a probe deadline.
    if (world.clock.hasTimerWithin(500)) { world.clock.advance(50); world.clock.runDueTimers(); }
    return false;
  }, context.signal);
  return { started, childVariables, diagnostics, reply: JSON.stringify(replies(world.link)[0] ?? null), program: (name: string) => join(root, name, kind) };
}

const shimFolder = (kind: "claude" | "codex", script = installedShim(kind), name = "shim") => ({ name, script });
const otherScript = { name: "other", script: "#!/bin/sh\nexit 0\n" };

// Spelled out from agent-config's shim, not read from the product's list.
const shimRemoves = ["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN",
  "TC_ACCT", "TEAMCLAUDE_LAUNCHED_ACCOUNT_PIN", "NODE_TLS_REJECT_UNAUTHORIZED"];

for (const row of [
  { label: "a start past the shim gives Claude nothing the shim removes", folders: [shimFolder("claude"), "real"], kept: [] },
  { label: "a start without a shim keeps the pane's variables", folders: ["real"], kept: shimRemoves },
] as const) {
  void test(`launch shim environment: ${row.label}`, { skip: process.platform === "win32", timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async context => {
    const variables = Object.fromEntries(shimRemoves.map(name => [name, "dummy"]));
    const { childVariables, reply } = await startThroughShell(context, "claude", row.folders, true, variables);
    assert.ok(childVariables.includes("HERDR_PANE_ID"), reply);
    assert.deepEqual(shimRemoves.filter(name => childVariables.includes(name)), row.kept);
  });
}

for (const row of [
  { label: "claude starts the program after the shim", kind: "claude", folders: [shimFolder("claude"), "real"] },
  { label: "codex starts the program after the shim", kind: "codex", folders: [shimFolder("codex"), "real"] },
  { label: "claude starts past the shim written without a gateway marker", kind: "claude",
    folders: [shimFolder("claude", installedUnmarkedClaudeShim), "real"] },
  { label: "a repeated shim folder and empty or relative entries are skipped", kind: "claude",
    folders: [shimFolder("claude"), "", "relative", shimFolder("claude"), "real"] },
] as const) {
  void test(`launch shim: ${row.label}`, { skip: process.platform === "win32", timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async context => {
    const { started, reply } = await startThroughShell(context, row.kind, row.folders);
    assert.equal(started, realpathSync(process.execPath), reply);
  });
}

for (const row of [
  { label: "only the shim on PATH", folders: [shimFolder("claude")], named: "shim" },
  { label: "another script first", folders: [otherScript, "real"], named: "other" },
  { label: "another script after the shim", folders: [shimFolder("claude"), otherScript, "real"], named: "other" },
  { label: "a second shim after the shim", folders: [shimFolder("claude"), shimFolder("claude", undefined, "second"), "real"], named: "second" },
  { label: "a shim without a gateway route", folders: [shimFolder("claude"), "real"], named: "shim", gateway: false },
  { label: "a script one word from the shim", folders: [shimFolder("claude", installedShim("claude").replace("exec ", "command ")), "real"], named: "shim" },
  { label: "the unmarked text under codex", kind: "codex", folders: [shimFolder("codex", installedUnmarkedClaudeShim), "real"], named: "shim" },
] as const) {
  void test(`launch shim refused: ${row.label}`, { skip: process.platform === "win32", timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async context => {
    const kind = "kind" in row ? row.kind : "claude";
    const { started, reply, diagnostics, program } = await startThroughShell(context, kind, row.folders, !("gateway" in row));
    assert.equal(started, undefined);
    assert.ok(reply.includes("agent-cli-resolved-to-script"), reply);
    assert.ok(diagnostics.includes(`Agent CLI resolved to a script: ${program(row.named)}`), diagnostics.join("\n"));
  });
}

void test("a Codex profile saved before the pane setting resumes with one --no-daemon and the pane it resumes into", {
  skip: process.platform === "win32", timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async context => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cairn-saved-profile-")));
  const store = new StartAttempts(root, NODE_ID);
  context.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const sessionId = "11111111-1111-4111-8111-111111111111";
  const digest = "a".repeat(64);
  const attempt = { id: "attempt", terminalId: "term-a" };
  const pane = { pane_id: "pane-a", terminal_id: attempt.terminalId, workspace_id: "work-a" };
  store.consumeCreate(attempt.id, DAEMON_GENERATION);
  store.bind(attempt.id, DAEMON_GENERATION, { paneId: pane.pane_id, terminalId: pane.terminal_id, workspaceId: pane.workspace_id });
  const client = new FakeDaemonClient();
  const pinned = preparePinnedStart(client, store, root, pane, { sessionId, digest });
  for (let read = 0; read < 6; read++) client.enqueue("pane.get", { result: { pane } });
  // Two more readings for the wait for the shell after the pane probe.
  for (let read = 0; read < 4; read++) client.enqueue("pane.process_info", { result: processInfoResult(shellAloneProcessInfo()) });
  client.enqueue("agent.list", { result: { agents: [] } });
  client.enqueue("workspace.list", { result: { workspaces: [{ workspace_id: pane.workspace_id, label: pinned.payload.profileHandoff.marker }] } });
  let launched = "";
  client.enqueue("pane.send_input", { result: {}, afterAdmission: () => {
    const sent = client.calls.findLast(call => call.method === "pane.send_input");
    const path = /'([^']+\/launch)'$/u.exec(String(sent?.params.text))?.[1] ?? assert.fail("missing launcher script");
    launched = readFileSync(path, "utf8").split("\n").find(line => line.startsWith("exec ")) ?? "";
  } });
  const corpusFlags = installedCorpusFlags();
  const saved = ["--no-daemon", "resume", sessionId, "-c", "check_for_update_on_startup=false", "-c", "features.plugins=false", ...corpusFlags];
  const profile = await pinned.options.verifySpawnProfile();
  const diagnostics: string[] = [];
  const world = actionWorld(client, { ...pinned.options, diagnostics, platform: "darwin", startAttempts: store, isAdmittedLink: () => true,
    ...sampledClock(), refreshProfileEpoch: () => Promise.resolve(true), observesProfileEpoch: () => true, codexResumeIsLegacy: () => Promise.resolve(false),
    sessionLister: { find: () => Promise.resolve(true), list: () => assert.fail("a resume lists no sessions") },
    verifySpawnProfile: () => Promise.resolve({ ...profile, resumeFlags: saved }),
    identities: { ...pinned.options.identities, relaunch: () => Promise.resolve({ kind: "relaunched", previous: { herdrSession: "default" } }),
      read: () => Promise.resolve({ kind: "ok", records: [{ cairnAgentId: sessionId, herdrSession: "default", agentKind: "codex",
        tuple: { agent: "codex", kind: "id", source: "herdr:codex", value: sessionId }, codexProfileDigest: digest }] }) },
    corpusMcpFlags: () => ({ accepted: true, flags: corpusFlags }),
    fence: { admit: () => ({ kind: "ok" }), outstandingChanged: () => undefined },
    launchClock: { readLaunchProcessClockMs: () => Promise.resolve(0) },
    startProcessReader: new AgentProcessReader({ readProcessInfo: () => Promise.resolve(undefined), readStartedAtMs: () => Promise.resolve(1) }) });
  world.executor.receive(actionRequest("agent.start", { paneId: pane.pane_id, name: "lane", kind: "codex", args: [], workingDirectory: root,
    attempt, resumeSessionId: sessionId, ...pinned.payload }, "saved-profile"), world.link);
  await until(() => replies(world.link).length > 0, context.signal);
  assert.equal(launched.replace(/^exec '[^']+' /u, ""), shellArguments([...saved, "-c", "mcp_servers.cairn-corpus.env.HERDR_PANE_ID='pane-a'"]),
    diagnostics.join("\n"));
});

void test("Muse usage requires limits and sends nothing while gateways move", async () => {
  let probes = 0, moving = true;
  let reading = true;
  const unused = () => Promise.reject(new Error("unused"));
  const clock = new FakeClock();
  const world = actionWorld(new FakeDaemonClient(), { clock, accounts: { providerAccounts: { gemini: {
    list: unused, usage: unused, write: unused, signIn: unused,
    museUsage: (_signal, remainingMs) => {
      const before = remainingMs?.();
      assert.ok(before !== undefined && before < MAX_BUDGET_MILLISECONDS);
      clock.advance(10);
      assert.equal(remainingMs?.(), before - 10);
      probes += 1;
      return Promise.resolve(reading ? "reading" : "no-account");
    },
  } }, gatewaysMoving: () => Promise.resolve(moving) } });
  const payload = { balancer: "gemini", op: "muse-usage", limits: true } as const;
  assert.equal(providerAccountsRequestSchema.safeParse({ balancer: "gemini", op: "muse-usage" }).success, false);
  for (const [id, calls] of [["moving", 0], ["reading", 1], ["no-account", 2]] as const) {
    world.executor.receive(actionRequest("balancer.accounts", payload, id), world.link);
    await flushActionWork();
    const reply = replies(world.link).at(-1);
    assert.equal(reply?.outcome, "ok");
    assert.deepEqual(reply.result, moving ? { status: "unavailable", reason: "moving" }
      : { status: "muse-usage", muse: { status: "unavailable", reason: id } });
    assert.equal(probes, calls);
    if (!moving) reading = false;
    moving = false;
  }
});

void test("cancelling a balancer account list aborts the read", async () => {
  let signal: AbortSignal | undefined;
  const world = actionWorld(new FakeDaemonClient(), { accounts: { providerAccounts: { codex: { signIn: () => Promise.reject(new Error("unused")), write: () => Promise.reject(new Error("unused")), list: (given) => {
    signal = given;
    return new Promise((_resolve, reject) => { given.addEventListener("abort", () => reject(new Error("aborted")), { once: true }); });
  } } } } });
  world.executor.receive(actionRequest("balancer.accounts", { balancer: "codex", op: "list" }, "list"), world.link);
  await flushActionWork();
  assert.equal(signal?.aborted, false);
  world.executor.receive(actionRequest("cancel", { targetRequestId: "list" }, "cancel-list"), world.link);
  await flushActionWork();
  assert.equal(signal?.aborted, true);
});

void test("a Claude account list reaches the Claude port, and reads not in the gateway without one", async (context) => {
  const unused = () => Promise.reject(new Error("unused"));
  const listed = { status: "unavailable", reason: "unsupported" } as const;
  for (const [claude, result] of [[{ list: () => Promise.resolve(listed), signIn: unused, write: unused }, listed], [undefined, { status: "unavailable", reason: "not-in-gateway" }]] as const) {
    const world = actionWorld(new FakeDaemonClient(), { accounts: { providerAccounts: {
      codex: { list: unused, write: unused, signIn: unused }, ...(claude === undefined ? {} : { claude }) } } });
    world.executor.receive(actionRequest("balancer.accounts", { balancer: "claude", op: "list" }, "claude-list"), world.link);
    await until(() => replies(world.link).length > 0, context.signal);
    assert.partialDeepStrictEqual(replies(world.link)[0], { outcome: "ok", result });
  }
});

void test("a balancer sign-in reaches the sign-in port and not the writes", async (context) => {
  const asked: unknown[] = [];
  const unused = () => Promise.reject(new Error("unused"));
  const world = actionWorld(new FakeDaemonClient(), { accounts: { providerAccounts: { codex: { list: unused, write: unused,
    signIn: (request) => { asked.push(request); return Promise.resolve({ status: "pending" }); } } } } });
  world.executor.receive(actionRequest("balancer.accounts", { balancer: "codex", op: "add" }, "add"), world.link);
  await until(() => replies(world.link).length > 0, context.signal);
  assert.deepEqual(asked, [{ balancer: "codex", op: "add" }]);
});

void test("a Claude account change reaches the Claude port and not codex-lb", async (context) => {
  const asked: unknown[] = [];
  const unused = () => Promise.reject(new Error("unused"));
  const world = actionWorld(new FakeDaemonClient(), { accounts: { providerAccounts: { codex: { list: unused, write: unused, signIn: unused },
    claude: { list: unused, signIn: unused, write: (request) => { asked.push(request.op); return Promise.resolve({ status: "done" }); } } } } });
  world.executor.receive(actionRequest("balancer.accounts", { balancer: "claude", op: "remove", handle: "a".repeat(43) }, "claude-remove"), world.link);
  await until(() => replies(world.link).length > 0, context.signal);
  assert.deepEqual(asked, ["remove"]);
});

void test("the gateway's state picks a new start's route and leaves a conversation on its own", async () => {
  const gatewayAsked: (boolean | undefined)[] = [];
  const resumed = "22222222-2222-4222-8222-222222222222";
  const served = { route: "gateway" } as const;
  const own = { route: "own-sign-in" } as const;
  const unknown = { route: "refused", reason: "choice-unknown" } as const;
  const gateway = { label: "Gemini gateway", revision: "fixture" };
  const rows = [
    { start: served, asked: true }, { start: own, asked: false },
    { start: served, asked: false, resumeSessionId: resumed, conversation: "own-login" },
    { start: own, asked: true, resumeSessionId: resumed, conversation: "gateway" },
    { start: unknown, asked: undefined, cause: "Fleet gateway choice is not known." },
    { start: served, asked: undefined, expectedRoute: { label: "Own login", revision: "fixture" }, cause: "Gemini gateway route changed" },
    { start: own, asked: true, expectedRoute: gateway, cause: undefined },
  ] as const;
  for (const [index, row] of rows.entries()) {
    const client = new FakeDaemonClient();
    client.enqueue("pane.get", { result: { pane: { pane_id: "pane-a", terminal_id: "term-a", workspace_id: "work-a" } } });
    const before = gatewayAsked.length;
    const conversation = "conversation" in row ? row.conversation : "own-login";
    const world = actionWorld(client, {
      newGeminiStart: () => row.start,
      startAttempts: { geminiConversationRoute: () => conversation, geminiFolderDecides: () => false, hasGeminiGatewayLane: () => false } as unknown as StartAttempts,
      launchRoute: (_account, _kind, _paneId, _waitMs, _folder, _managed, requireGateway) => {
        gatewayAsked.push(requireGateway);
        return { accepted: false, reason: "route stop" };
      },
      githubLane: { supportsStartRefusalCause: () => true },
    });
    world.executor.receive(actionRequest("agent.start", { paneId: "pane-a", name: "lane", kind: "gemini", args: [],
      ...("resumeSessionId" in row ? { resumeSessionId: row.resumeSessionId } : {}),
      ...("expectedRoute" in row ? { expectedRoute: row.expectedRoute } : {}) }, `route-${index}`), world.link);
    await until(() => replies(world.link).length > 0);
    assert.deepEqual(gatewayAsked.slice(before), row.asked === undefined ? [] : [row.asked], String(index));
    if ("cause" in row && row.cause !== undefined) assert.equal((refusalReason(world.link) as { cause?: string } | undefined)?.cause, row.cause);
  }
});

void test("a restart ends the launches only this connector settles, unless their process still runs", context => {
  const root = mkdtempSync(join(tmpdir(), "cairn-own-launch-"));
  const first = new StartAttempts(root, NODE_ID);
  const rows = [
    { name: "never ran", owner: undefined, own: true, ticket: "CAI-7" },
    { name: "unreadable", owner: null, own: true, ticket: undefined },
    { name: "link in the root", owner: undefined, own: true, ticket: undefined },
    { name: "fenced", owner: "fenced:claim\n", own: true, ticket: "CAI-7" },
    { name: "exited", owner: "999999999\n", own: true, ticket: "CAI-7" },
    { name: "running", owner: `${process.pid}\n`, own: true, ticket: undefined },
    { name: "host attempt", owner: "999999999\n", own: false, ticket: undefined },
  ].map((row, index) => ({ ...row, agent: randomUUID(), pane: `pane-${index}b`,
    ran: row.name === "exited" || row.name === "running" || row.name === "host attempt" || row.name === "unreadable" || row.name === "link in the root",
    folder: row.name === "link in the root" ? first.launcherRoot : join(first.launcherRoot, `cairn-agent-${randomUUID()}`) }));
  const launch = (row: typeof rows[number], id: string, pane: string, ready: boolean) => {
    const request = row.own ? id : `request-${id}`;
    first.consumeCreate(id, DAEMON_GENERATION);
    first.bind(id, DAEMON_GENERATION, { paneId: pane, workspaceId: "work-a", terminalId: "term-a" });
    first.journalLaunch(request, DAEMON_GENERATION, pane, "lane", () => first.consumeStart(id, DAEMON_GENERATION, pane, "term-a",
      { result: { paneId: pane, agentId: "term-a", sessionId: null }, cairnAgentId: row.agent,
        launch: { link: join(row.folder, "agy"), childEnv: {} } } as unknown as Parameters<StartAttempts["consumeStart"]>[4]), id);
    if (ready) first.settleLaunch(request, "ready");
  };
  for (const [index, row] of rows.entries()) {
    launch(row, `earlier-${index}`, `pane-${index}a`, true);
    first.recordTicket(`earlier-${index}`, "CAI-7");
    mkdirSync(row.folder, { recursive: true });
    // A directory where the claim goes can be neither written nor read.
    if (row.owner === null) mkdirSync(join(row.folder, "pid"));
    else if (row.owner !== undefined) writeFileSync(join(row.folder, "pid"), row.owner);
    launch(row, `later-${index}`, `pane-${index}b`, false);
  }
  first.close();
  const reported: string[] = [];
  const restarted = new StartAttempts(root, NODE_ID, undefined, message => reported.push(message));
  context.after(() => { restarted.close(); rmSync(root, { recursive: true, force: true }); });
  restarted.sourceHold();
  const database = new DatabaseSync(startAttemptsPath(root, NODE_ID), { readOnly: true });
  const tickets = readLaneTickets(database, rows.map(row => row.agent));
  database.close();
  for (const row of rows) {
    assert.equal(tickets.get(row.agent), row.ticket, row.name);
    assert.equal(existsSync(row.folder), row.ticket === undefined, row.name);
    // Only a launch that never ran can have made no conversation.
    assert.equal(restarted.geminiConversationRoute("unknown-conversation", row.pane), row.ran ? "unrecorded" : "own-login", row.name);
  }
  assert.deepEqual(reported, ["An unfinished launch could not be ended at start."]);
});

void test("a Gemini start passes its trusted folder in the launch's own settings file, and a check's agent the one tool it may call", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async context => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cairn-agy-trust-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const settings = join(root, "agy.json");
  writeFileSync(settings, JSON.stringify({ modelProvider: "gemini" }));
  const start = async (flags: readonly string[], requestId: string, name = "lane") => {
    const client = new FakeDaemonClient();
    client.enqueue("agent.start", { result: { agent: { pane_id: "pane-a", terminal_id: "term-a" } } });
    const world = actionWorld(client, { agentCliPresence: () => ({ gemini: "present" }),
      launchRoute: () => ({ accepted: true, flags }), workspaceTrust: { seedTrust: () => Promise.resolve("seeded") } });
    world.executor.receive(actionRequest("agent.start",
      { paneId: "pane-a", name, kind: "gemini", args: [], workingDirectory: root }, requestId), world.link);
    await until(() => replies(world.link).length > 0);
    const reply = replies(world.link)[0] as { result?: { trustSeeded?: string } };
    return { args: client.calls.find(call => call.method === "agent.start")?.params.args as string[], trust: reply.result?.trustSeeded };
  };

  const carried = await start(["--settings", settings], "carried");
  assert.equal(carried.trust, "seeded");
  assert.equal(carried.args.filter(flag => flag === "--settings").length, 1);
  assert.deepEqual(JSON.parse(readFileSync(carried.args[1]!, "utf8")), { modelProvider: "gemini", trustedWorkspaces: [root] });
  assert.equal(readFileSync(settings, "utf8"), JSON.stringify({ modelProvider: "gemini" }));

  const check = `setup-check-${"0".repeat(20)}`, checked = await start(["--settings", settings], "checked", check);
  assert.deepEqual(JSON.parse(readFileSync(checked.args[1]!, "utf8")),
    { modelProvider: "gemini", permissions: { allow: ["mcp(cairn-corpus/index_status)"] }, trustedWorkspaces: [root] });

  assert.deepEqual(await start([], "nowhere"), { args: [], trust: "failed" });
  assert.deepEqual(await start([], "nowhere-checked", check), { args: undefined, trust: undefined });
});

for (const kind of ["gemini", "claude", "codex"] as const) {
  void test(`a ${kind} resume under a setup check name has no tool permission`, {
    timeout: CONNECTOR_TEST_HANG_CEILING_MS,
  }, async context => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cairn-check-resume-")));
    context.after(() => rmSync(root, { recursive: true, force: true }));
    const settings = join(root, "agy.json");
    writeFileSync(settings, JSON.stringify({ modelProvider: "gemini" }));
    const sessionId = "11111111-1111-4111-8111-111111111111";
    const client = new FakeDaemonClient();
    client.enqueue("agent.list", { result: { agents: [] } });
    client.enqueue("agent.start", { result: { agent: { pane_id: "pane-a", terminal_id: "term-a" } } });
    const world = actionWorld(client, {
      platform: "darwin",
      agentCliPresence: () => ({ [kind]: "present" }),
      launchRoute: () => ({ accepted: true, flags: kind === "gemini" ? ["--settings", settings] : [] }),
      workspaceTrust: { seedTrust: () => Promise.resolve("seeded") },
      sessionLister: { list: () => assert.fail("unexpected list"), find: () => Promise.resolve(true) },
    });
    world.executor.receive(actionRequest("agent.start", {
      paneId: "pane-a", name: `setup-check-${"0".repeat(20)}`, kind, args: [], workingDirectory: root, resumeSessionId: sessionId,
    }, "check-resume"), world.link);
    await until(() => replies(world.link).length > 0, context.signal);
    assert.equal(replies(world.link)[0]?.outcome, "ok", JSON.stringify(replies(world.link)[0]));
    const args = client.calls.find(call => call.method === "agent.start")?.params.args as string[];
    assert.ok(args.includes(sessionId));
    assert.equal(args.some(flag => flag.includes("index_status") || flag.startsWith("--allowedTools")), false);
    if (kind === "gemini") {
      assert.deepEqual(JSON.parse(readFileSync(args[args.lastIndexOf("--settings") + 1]!, "utf8")),
        { modelProvider: "gemini", trustedWorkspaces: [root] });
    }
  });
}

/** A Windows pane whose typed line runs the real starter, with this Node standing in for agy. */
function windowsGeminiStart(context: TestContext, shellName: string, sendFails = false, instead?: () => void,
  protect: (path: string) => void = path => { mkdirSync(path, { recursive: true }); },
  also: Readonly<{ prefix?: string; laneCommands?: boolean; running?: string; diagnostics?: string[]; recordLate?: boolean;
    startsAfterMs?: number; proofMs?: number; slowStartReads?: number;
    gateway?: (root: string) => Pick<ActionExecutorOptions, "launchRoute" | "identities" | "windowsPrivacy" | "unroutedGemini"> }> = {}) {
  const root = mkdtempSync(join(tmpdir(), also.prefix ?? "cairn-gemini-windows-"));
  const previous = process.env.CAIRN_AGY_PATH;
  // Only the installed agy is accepted, so this Node is linked under that spelling.
  const agy = join(root, "AppData", "Local", "agy", "bin", "agy.exe");
  mkdirSync(dirname(agy), { recursive: true });
  copyFileSync(process.execPath, agy);
  process.env.CAIRN_AGY_PATH = agy;
  const store = new StartAttempts(root, NODE_ID);
  context.after(() => {
    if (previous === undefined) delete process.env.CAIRN_AGY_PATH;
    else process.env.CAIRN_AGY_PATH = previous;
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const pane = { pane_id: "pane-a", workspace_id: "work-a", terminal_id: "term-a", cwd: root };
  const launches = join(root, "gemini-windows");
  const typed: string[] = [];
  let ran: { argv: string[]; record: { processId: number; clockBeforeStartMs: number } } | undefined;
  let processReads = 0;
  const shell = { pid: 4242, name: shellName };
  const front = also.running === undefined ? shell : { pid: 4343, name: also.running };
  let hidden: string | undefined;
  let agyReads = 0;
  let slowStartReads = also.slowStartReads ?? 0;
  let writeLimitMs: number | undefined;
  const foreground = () => ran === undefined
    ? { shell_pid: shell.pid, foreground_process_group_id: front.pid, foreground_processes: [front] }
    : { shell_pid: shell.pid, foreground_process_group_id: ran.record.processId,
      foreground_processes: [{ pid: ran.record.processId, name: "agy.exe", argv: ran.argv }] };
  const launch = async (line: string) => {
    const argumentsFile = /'([^']+\.args\.json)'$/u.exec(line)?.[1] ?? assert.fail(line);
    const request = JSON.parse(readFileSync(argumentsFile, "utf8")) as { executable: string; args: string[] };
    await runGeminiStarter(argumentsFile, process.env, () => {});
    ran = { argv: [request.executable, ...request.args],
      record: JSON.parse(readFileSync(argumentsFile.replace(/args\.json$/u, "record.json"), "utf8")) as { processId: number; clockBeforeStartMs: number } };
    // agy shows in the pane before its starter has written the record.
    if (also.recordLate === true) {
      hidden = argumentsFile.replace(/args\.json$/u, "record.json");
      renameSync(hidden, `${hidden}.held`);
    }
  };
  let shellOnlyReads = 0;
  let launching: Promise<void> | undefined;
  let child: string | undefined;
  const client = new FakeDaemonClient();
  const clock = new FakeClock();
  client.request = async (_node, method, params, _type, options = {}) => {
    if (method === "pane.send_input") {
      if (sendFails) throw new Error("the connection to Herdr is gone");
      await options.beforeWrite?.();
      assert.equal(options.admission?.admit().kind ?? "ok", "ok");
      typed.push(String(params.text));
      options.onAdmitted?.(DAEMON_GENERATION);
      writeLimitMs = options.deadline?.remainingMs();
      if (instead === undefined) launching = launch(typed.at(-1)!);
      else instead();
      return {};
    }
    if (method === "pane.get") return { pane };
    if (method === "agent.list") return { agents: [] };
    // One read sees only the shell, as before the starter has run.
    if (ran !== undefined || (launching !== undefined && processReads++ > 0)) await launching;
    else if (launching !== undefined && shellOnlyReads++ === 0) clock.advance(also.startsAfterMs ?? 0);
    const result = processInfoResult(foreground());
    // The record lands after the read that first saw agy.
    // Late enough that a proof made without waiting for the record finds none.
    if (ran !== undefined && hidden !== undefined && ++agyReads === 3) { const path = hidden; hidden = undefined; queueMicrotask(() => renameSync(`${path}.held`, path)); }
    return result;
  };
  const world = actionWorld(client, {
    platform: "win32", startAttempts: store, isAdmittedLink: () => true, clock,
    // Longer than the sampling window, so that the window is what a slow start meets.
    maxBudgetMilliseconds: 60_000,
    // A poll steps the clock only once the launch has run, so a slow child never spends the deadline.
    timer: (callback, delayMs) => {
      if (delayMs > 50) return clock.timer(callback, delayMs);
      void Promise.resolve(launching).then(() => setImmediate(() => { clock.advance(delayMs); callback(); }));
      return () => {};
    },
    windowsPrivacy: { fileIsPrivate: () => { clock.advance(also.proofMs ?? 0); return Promise.resolve(true); },
      makePrivateDirectory: path => { protect(path); return Promise.resolve(true); } },
    ...(also.diagnostics === undefined ? {} : { diagnostics: also.diagnostics }),
    sessionLister: { list: () => assert.fail(), find: () => Promise.resolve(true) },
    fence: { admit: () => ({ kind: "ok" }), outstandingChanged: () => undefined },
    launchClock: { readLaunchProcessClockMs: () => Promise.resolve(1) },
    startProcessReader: new AgentProcessReader({ readProcessInfo: () => Promise.resolve(undefined),
      // A start time past its read limit comes back as none.
      readStartedAtMs: pid => Promise.resolve(pid === shell.pid ? 1
        : slowStartReads-- > 0 ? undefined : ran?.record.clockBeforeStartMs ?? 1) }),
    githubLane: { supportsStartRefusalCause: () => true,
      ...(also.laneCommands === true ? { githubLaneCommands: join(root, "lane-commands") } : {}), processTable: { platform: "windows", identityPlatform: "windows",
      maxBufferBytes: 1_000_000, read: () => Promise.resolve({ kind: "ok", durationMs: 1, rows: [
        { kind: "valid", pid: 5, parentPid: 1, startedAtMs: 1, state: undefined, basename: "herdr.exe" },
        { kind: "valid", pid: shell.pid, parentPid: 5, startedAtMs: 2, state: undefined, basename: shellName },
        ...(child === undefined ? [] : [{ kind: "valid" as const, pid: 50, parentPid: shell.pid, startedAtMs: 3, state: undefined, basename: child }])] }) } },
    launchRoute: () => ({ accepted: true, flags: ["--no-server"], childEnv: geminiChildEnvironment("http://127.0.0.1:18470"),
      managedRoute: { label: "Gemini gateway", revision: "fixture" }, verify: () => Promise.resolve(undefined), launchRoot: launches }),
    ...also.gateway?.(root),
  });
  // Stands for the protection the launch route makes of the folder it names.
  protect(launches);
  const run = async (ticket: Readonly<Record<string, unknown>> = {}) => {
    world.executor.receive(actionRequest("agent.start", { paneId: pane.pane_id, name: "gemini-lane", kind: "gemini", args: [], ...ticket }, "gemini-windows-start", 60_000),
      world.link);
    while (replies(world.link).length === 0) await new Promise(setImmediate);
    return world.link.frames.map(frame => JSON.parse(frame) as { outcome?: string; reason?: { cause?: string } }).at(-1)!;
  };
  const begin = (name: string) => { child = name; };
  /** What the next connector does as it opens its records. */
  const restart = () => {
    const next = new StartAttempts(root, NODE_ID);
    next.hasGeminiGatewayLane(pane.pane_id);
    next.close();
  };
  const resume = () => world.executor.resumeInPane({ type: "session.resume", kind: "gemini", name: "gemini-lane",
    paneId: pane.pane_id, terminalId: pane.terminal_id, cwd: root, sessionId: "22222222-2222-4222-8222-222222222222" }, 3);
  /** The pane is back at its shell, as after agy and its starter have ended. */
  const ended = () => { ran = undefined; launching = undefined; processReads = 0; };
  return { restart, world, typed, pane, run, resume, ended, store, begin, writeLimit: () => writeLimitMs, sampled: () => ran !== undefined,
    left: () => existsSync(launches) ? readdirSync(launches) : [] };
}

const windowsStarts = { skip: process.platform !== "win32", timeout: CONNECTOR_TEST_HANG_CEILING_MS };

void test("one Windows gateway start with an agent ID makes three PowerShell starts and two for each proof of agy", windowsStarts, async context => {
  const counted: string[] = [];
  // Each of these is one PowerShell start on a real machine.
  const windowsPrivacy = {
    fileIsPrivate: (path: string) => { counted.push(`check ${basename(path)}`); return Promise.resolve(true); },
    makePrivateDirectory: (path: string) => { counted.push(`protect ${basename(path)}`); mkdirSync(path, { recursive: true }); return Promise.resolve(true); },
    writePrivateFile: () => assert.fail("a Gemini start writes no file through PowerShell"),
  };
  let route!: GatewayLaunchRoute;
  const restore = { ready: Promise.resolve() };
  const unexpected = () => assert.fail("a Gemini start used another identity operation");
  const { run, store, pane, world, typed } = windowsGeminiStart(context, "powershell.exe", false, undefined, undefined, { gateway: root => {
    const configPath = join(root, "herdr.toml");
    const clientKeyPath = join(root, "client-key");
    writeFileSync(configPath, "[session]\nresume_agents_on_restore = false\n");
    writeFileSync(clientKeyPath, "fixture-key", { mode: 0o600 });
    // The folder of `agy acp` already stands, as after this machine's first start.
    const acp = join(root, ".gemini", "antigravity-cli", "cairn-acp");
    mkdirSync(acp, { recursive: true });
    writeFileSync(join(acp, "settings.json"), `${JSON.stringify({ modelProvider: "gemini" })}\n`);
    const gate = new HerdrRestoreGate(() => ({ configPath, executable: process.execPath, installConfigDirectory: root }),
      path => Promise.resolve({ path }), () => Promise.resolve(true));
    route = new GatewayLaunchRoute({ ports: { gemini: 1 }, clientKeyPath, routeDirectory: join(root, "gateway-routes"),
      geminiIngressPortPath: join(root, "port"), geminiRestoreGate: gate, platform: "win32", windowsPrivacy });
    context.after(() => route.stop());
    gate.generationChanged(DAEMON_GENERATION);
    restore.ready = route.prepare().then(() => route.startGeminiIngress()).then(() => undefined);
    return {
      launchRoute: (_account, _kind, paneId) => route.launchArgs(null, "gemini", paneId),
      windowsPrivacy,
      identities: { herdrSession: "default", read: () => Promise.resolve({ kind: "ok", records: [] }),
        record: () => Promise.resolve({ kind: "recorded" as const }), forget: () => Promise.resolve(true), relaunch: unexpected,
        newClaudeSessionId: unexpected, openCodexThread: unexpected, openMuseSession: unexpected, archiveCodexThread: unexpected,
        openGeminiSession: async request => {
          await createGeminiAcpClient(root, () => {}, { HOME: root, USERPROFILE: root }, request.gatewayRoute, {
            windowsPrivacy, resolveAgy: () => Promise.resolve(process.env.CAIRN_AGY_PATH),
            readHelp: () => Promise.resolve("--cli_dir_name") });
          return { sessionId: "33333333-3333-4333-8333-333333333333", reap: () => Promise.resolve() };
        } },
    };
  } });
  await restore.ready;
  // The gateway key is checked once for each connector run, not for each start.
  await route.launchArgs(null, "gemini", "pane-b");
  counted.length = 0;
  const attempt = { id: "attempt", terminalId: pane.terminal_id };
  store.consumeCreate(attempt.id, DAEMON_GENERATION);
  store.bind(attempt.id, DAEMON_GENERATION, { paneId: pane.pane_id, workspaceId: pane.workspace_id, terminalId: pane.terminal_id });
  // Readiness proves agy again until Herdr lists it, which this fake never does; the count ends at the first proof.
  let sample!: Promise<Readonly<{ proven: boolean; starts: readonly string[] }>>;
  const real = world.executor["sampleMarkedStart"].bind(world.executor);
  world.executor["sampleMarkedStart"] = (...args: Parameters<typeof real>) => {
    const found = real(...args);
    sample = found.then(value => ({ proven: value !== undefined, starts: [...counted] }));
    return found;
  };
  const reply = await run({ attempt, cairnAgentId: "22222222-2222-4222-8222-222222222222", workingDirectory: pane.cwd });
  assert.equal(typed.length, 1, JSON.stringify(reply));
  const { proven, starts } = await sample;
  assert.equal(proven, true);
  // Three to type the line: the route's folder, then the settings before the conversation and before the line.
  // Two once per connector for agy's ACP folder, whose settings stood already. Two for the proof of agy.
  assert.deepEqual(starts.map(name => name.replace(/[0-9a-f-]{36}/u, "launch")), ["protect gemini-windows",
    "check agy-gateway-settings.json", "protect cairn-acp", "check settings.json", "check agy-gateway-settings.json", "protect gemini-windows", "check launch.record.json"]);
});

void test("a Windows Gemini launch types the launcher's line and samples the process of its record", windowsStarts, async context => {
  const { typed, run, left } = windowsGeminiStart(context, "powershell.exe");
  const reply = await run();
  assert.equal(typed.length, 1, JSON.stringify(reply));
  assert.match(typed[0]!, /^& '[^']*node\.exe' '[^']*gemini-starter\.ts' '[^']*\.args\.json'$/u);
  assert.ok(left().some(name => name.endsWith(".record.json.started")));
});

void test("a Windows Gemini launch whose files can't be prepared is refused by name", windowsStarts, async context => {
  // The folder is reported protected and is not there, so the launch's files can be neither listed nor written.
  const { typed, run } = windowsGeminiStart(context, "powershell.exe", false, undefined, () => {});
  const reply = await run();
  assert.equal(reply.reason?.cause, "Gemini gateway marked launch unavailable", JSON.stringify(reply));
  assert.deepEqual(typed, []);
});

void test("a Windows pane whose shell can't be quoted gets a named refusal and nothing is typed", windowsStarts, async context => {
  const { typed, run, left } = windowsGeminiStart(context, "bash.exe");
  const reply = await run();
  assert.equal(reply.reason?.cause, GEMINI_GATEWAY_REFUSALS["pane-shell-unsupported"], JSON.stringify(reply));
  assert.deepEqual(typed, []);
  assert.deepEqual(left(), []);
});

void test("a Windows Gemini launch whose line is never sent leaves nothing to run", windowsStarts, async context => {
  const { typed, run, left } = windowsGeminiStart(context, "powershell.exe", true);
  await run();
  assert.deepEqual(typed, []);
  assert.deepEqual(left(), []);
});

/** Waits for the sample that follows the write, which logs a line only when it proves nothing. */
async function sampleOutcome(also: NonNullable<Parameters<typeof windowsGeminiStart>[5]>, context: TestContext) {
  const diagnostics: string[] = [];
  const launch = windowsGeminiStart(context, "powershell.exe", false, undefined, undefined, { ...also, diagnostics });
  let sample!: Promise<unknown>;
  const real = launch.world.executor["sampleMarkedStart"].bind(launch.world.executor);
  launch.world.executor["sampleMarkedStart"] = (...args: Parameters<typeof real>) => { const found = real(...args); sample = found; return found; };
  await launch.run();
  return { ...launch, proven: await sample !== undefined, diagnostics };
}

void test("a Windows start that takes longer than the POSIX five seconds is still proven", windowsStarts, async context => {
  const { proven, diagnostics } = await sampleOutcome({ startsAfterMs: 6_000 }, context);
  assert.equal(proven, true, diagnostics.join("\n"));
});

void test("a Windows proof that lands after the sampling window does not count", windowsStarts, async context => {
  const { proven } = await sampleOutcome({ proofMs: 20_000 }, context);
  assert.equal(proven, false);
});

void test("a Windows agy seen before its record is written is waited for", windowsStarts, async context => {
  const { proven, diagnostics } = await sampleOutcome({ recordLate: true }, context);
  assert.equal(proven, true, diagnostics.join("\n"));
});

void test("a Windows record that can't be looked at is waited for and said", windowsStarts, async context => {
  const look = fsPromises.stat;
  let blocked = 0;
  const held = context.mock.method(fsPromises, "stat", async (path: string) => {
    if (path.endsWith(".record.json") && blocked++ === 0) throw Object.assign(new Error("held"), { code: "EPERM" });
    return await look(path);
  });
  syncBuiltinESMExports();
  context.after(() => { held.mock.restore(); syncBuiltinESMExports(); });
  const { proven, diagnostics } = await sampleOutcome({}, context);
  assert.equal(proven, true, diagnostics.join("\n"));
  assert.ok(diagnostics.some(line => line.includes("Gemini launch record could not be read")), diagnostics.join("\n"));
});

void test("a Windows refusal for the pane's shell or path comes before the lane setup types", windowsStarts, async context => {
  for (const [shell, prefix] of [["bash.exe", "cairn-gemini-windows-"], ["cmd.exe", "cairn-gemini-100%-"]] as const) {
    const { typed, run } = windowsGeminiStart(context, shell, false, undefined, undefined, { laneCommands: true, prefix });
    const reply = await run();
    assert.equal(reply.reason?.cause, GEMINI_GATEWAY_REFUSALS["pane-shell-unsupported"], shell);
    assert.deepEqual(typed, [], shell);
  }
});

void test("a Windows pane that runs a program is refused as busy, not as an unsupported shell", windowsStarts, async context => {
  const { typed, run } = windowsGeminiStart(context, "powershell.exe", false, undefined, undefined, { running: "python.exe" });
  const reply = await run();
  assert.equal((reply.reason as { code?: string } | undefined)?.code, "busy", JSON.stringify(reply));
  assert.deepEqual(typed, []);
});

void test("the write of a Windows Gemini line has the lane setup's time for its process table read", windowsStarts, async context => {
  const { run, writeLimit } = windowsGeminiStart(context, "powershell.exe");
  await run();
  assert.ok((writeLimit() ?? 0) > 2_000, String(writeLimit()));
});

void test("one unreadable start time of a Windows Gemini launch is read again inside the window", windowsStarts, async context => {
  const { world, run, sampled } = windowsGeminiStart(context, "powershell.exe", false, undefined, undefined, { slowStartReads: 1 });
  let sample!: Promise<unknown>;
  const real = world.executor["sampleMarkedStart"].bind(world.executor);
  world.executor["sampleMarkedStart"] = (...args: Parameters<typeof real>) => (sample = real(...args));
  await run();
  assert.notEqual(await sample, undefined);
  assert.equal(sampled(), true);
});

void test("the running Herdr is identified within what the action has left", windowsStarts, async context => {
  const { world, run } = windowsGeminiStart(context, "powershell.exe");
  let identified!: number;
  let sample!: Promise<unknown>;
  const read = world.executor["readWindowsHerdrIdentity"].bind(world.executor);
  world.executor["readWindowsHerdrIdentity"] = (generation: number, paneId: string, deadline: Deadline, signal?: AbortSignal) => {
    identified = deadline.remainingMs();
    return read(generation, paneId, deadline, signal);
  };
  const real = world.executor["sampleMarkedStart"].bind(world.executor);
  world.executor["sampleMarkedStart"] = (...args: Parameters<typeof real>) => {
    // The action has one second left when the launch is proven.
    args[5] = Deadline.after(1_000, world.clock.clock);
    return (sample = real(...args));
  };
  await run();
  await sample;
  assert.ok(identified <= 1_000, String(identified));
});

void test("a Windows gateway terminal is released only when the shell has no child", windowsStarts, async context => {
  const { world, begin } = windowsGeminiStart(context, "powershell.exe");
  const ended = () => world.executor["agyHasEnded"]({ request: actionRequest("agent.start", {}, "release"), link: world.link,
    abort: new AbortController(), deadline: Deadline.after(2_000, world.clock.clock), executionDurationMs: 0 } as never, "pane-a");
  world.executor["assertRunnable"] = () => {};
  assert.equal(await ended(), true);
  // The starter is the shell's child. agy is below it, and Herdr lists neither.
  begin("node.exe");
  assert.equal(await ended(), false);
});

void test("a restart cancels a Windows launch of the connector's own whose line never ran", windowsStarts, async context => {
  let atRestart: string[] = [];
  // The next connector opens the records as the line reaches the shell, before anything has run it.
  const { typed, run, left, restart } = windowsGeminiStart(context, "powershell.exe", false, () => { restart(); atRestart = left(); });
  await run();
  assert.equal(typed.length, 1);
  assert.deepEqual(atRestart, []);
});

void test("a Windows agy outside its own AppData folder is refused by name", windowsStarts, async context => {
  const { typed, run, left } = windowsGeminiStart(context, "powershell.exe");
  process.env.CAIRN_AGY_PATH = process.execPath;
  const reply = await run();
  assert.equal(reply.reason?.cause, GEMINI_GATEWAY_REFUSALS["agy-location-unsupported"], JSON.stringify(reply));
  assert.deepEqual(typed, []);
  assert.deepEqual(left(), []);
});

void test("a Windows gateway start leaves the list's proof made before it answers, so its first prompt is not refused", windowsStarts, async context => {
  const asked: unknown[] = [];
  const unroutedGemini = { tracks: () => false, observe: (agents: unknown) => agents,
    refusal: (...args: readonly unknown[]) => { asked.push([args[0], args[6]]); return Promise.resolve(undefined); } };
  const { run, pane } = windowsGeminiStart(context, "powershell.exe", false, undefined, undefined,
    { gateway: () => ({ unroutedGemini: unroutedGemini as unknown as NonNullable<ActionExecutorOptions["unroutedGemini"]> }) });
  await run();
  assert.deepEqual(asked, [[pane.pane_id, true]]);
});

void test("a Windows gateway resume types nothing while the old starter still runs under the shell", windowsStarts, async context => {
  const { typed, run, resume, ended, begin, store, pane } = windowsGeminiStart(context, "powershell.exe");
  await run();
  // agy has left the front of the pane, and its starter is still the shell's child.
  ended();
  const lane = store.geminiGatewayLane({ paneId: pane.pane_id, workspaceId: pane.workspace_id, terminalId: pane.terminal_id }, "windows:5:1")!;
  assert.equal(store.recordGeminiGatewayConversation(lane.id, "22222222-2222-4222-8222-222222222222"), true);
  begin("node.exe");
  await assert.rejects(resume(), { message: /busy|running a program|unsupported/iu });
  assert.equal(typed.length, 1);
});

void test("a Windows gateway resume with no attempt saves its receipt before the line is typed", windowsStarts, async context => {
  const { typed, run, resume, ended, store, pane } = windowsGeminiStart(context, "powershell.exe");
  await run();
  ended();
  const lane = store.geminiGatewayLane({ paneId: pane.pane_id, workspaceId: pane.workspace_id, terminalId: pane.terminal_id }, "windows:5:1")!;
  assert.equal(store.recordGeminiGatewayConversation(lane.id, "22222222-2222-4222-8222-222222222222"), true);
  const typedAtReceipt: number[] = [];
  const save = store.consumeStart.bind(store);
  store.consumeStart = (...args: Parameters<typeof save>) => { typedAtReceipt.push(typed.length); return save(...args); };
  await assert.rejects(resume(), { message: "Session resume is unconfirmed." });
  assert.deepEqual(typedAtReceipt, [1]);
  assert.equal(typed.length, 2);
});

void test("a Windows pane with an ended gateway launch is typed into again for a resume", windowsStarts, async context => {
  const { typed, run, resume, ended, store, pane } = windowsGeminiStart(context, "powershell.exe");
  await run();
  ended();
  // The conversation that agy held is the gateway's, as capture records it.
  const lane = store.geminiGatewayLane({ paneId: pane.pane_id, workspaceId: pane.workspace_id, terminalId: pane.terminal_id }, "windows:5:1")!;
  assert.equal(store.recordGeminiGatewayConversation(lane.id, "22222222-2222-4222-8222-222222222222"), true);
  // The lister finds the conversation, so the resume types; nothing here reports it back, so it cannot be confirmed.
  await assert.rejects(resume(), { message: "Session resume is unconfirmed." });
  assert.equal(typed.length, 2);
  assert.notEqual(typed[1], typed[0]);
  assert.match(typed[1]!, /\.args\.json'$/u);
});

const boxScreen = (rows: readonly string[]): string =>
  ["─".repeat(60), ...rows.map((row, index) => `${index === 0 ? "❯\u00a0" : "  "}${row}`), "─".repeat(60)].join("\n");
const SHOWN = ["SECRET first row of the draft", "second row", "third row"];
const claudeHolder = (sessionId: string): FakeDaemonScript => ({ result: { agent: {
  agent: "claude", agent_session: { agent: "claude", value: sessionId }, terminal_id: "term-a", pane_id: "pane-a",
} } });
const screenRead = (rows: readonly string[]): FakeDaemonScript => ({ result: { read: { text: boxScreen(rows) } } });
/** One press: the look before the key, the key, and the reads after it. */
const press = (before: readonly string[], ...after: (readonly string[])[]) => ({ before, after, session: "session-a", afterSession: "session-a" });
const clearLineCases: readonly Readonly<{
  title: string; presses: readonly ReturnType<typeof press>[]; keys: number;
  budgetMs?: number; failedRead?: Error; unread?: true; result?: unknown; outcome?: string; code?: string; shown?: readonly string[];
}>[] = [
  { title: "Clear line empties a wrapped row with four Ctrl+U", keys: 4, result: { rows: [] }, presses: [
    press(SHOWN, SHOWN.slice(0, 2)), press(SHOWN.slice(0, 2), [SHOWN[0]!, ""]),
    press([SHOWN[0]!, ""], [SHOWN[0]!]), press([SHOWN[0]!], [""])] },
  { title: "Clear line on an empty line presses nothing", keys: 0, result: { rows: [] }, presses: [press([""])] },
  { title: "Clear line leaves a changed line alone", keys: 0, result: { rows: ["typed since"] }, presses: [press(["typed since"])] },
  { title: "Clear line stops when the line changes between presses", keys: 1, result: { rows: ["typed since"] }, presses: [
    press(SHOWN, SHOWN.slice(0, 2)), press(["typed since"])] },
  { title: "Clear line stops when the line stops getting shorter", keys: 1, result: { rows: SHOWN }, presses: [
    press(SHOWN, ...Array.from({ length: 10 }, () => SHOWN))] },
  { title: "Clear line stops when the time is up", keys: 1, budgetMs: 300, result: { rows: SHOWN.slice(0, 2) }, presses: [
    press(SHOWN, SHOWN.slice(0, 2))] },
  { title: "Clear line says tooLong for rows that do not fit", keys: 0, result: { tooLong: true }, presses: [
    press(Array.from({ length: 201 }, (_, index) => `row ${String(index)}`))] },
  { title: "Clear line is unknown when the connection is lost after a key", keys: 1, failedRead: new HerdrDaemonClientError("transport", "socket closed"), outcome: "unknown", presses: [press(SHOWN)] },
  { title: "Clear line is unknown when the pane is gone after a key", keys: 1, outcome: "unknown", presses: [press(SHOWN)],
    failedRead: new HerdrDaemonResponseError("pane_not_found", "gone") },
  { title: "Clear line is unknown when the session changes between keys", keys: 1, outcome: "unknown", presses: [
    press(SHOWN, SHOWN.slice(0, 2)), { ...press(SHOWN.slice(0, 2)), session: "session-new" }] },
  { title: "Clear line is unknown when another session holds the pane after a key", keys: 1, outcome: "unknown", presses: [
    { ...press(SHOWN, [""]), afterSession: "session-new" }] },
  { title: "Clear line refuses another session", keys: 0, outcome: "refused", code: "not-found", presses: [{ ...press(SHOWN), session: "session-new" }] },
  { title: "Clear line refuses an unreadable screen", keys: 0, unread: true, outcome: "refused", code: "prompt-composer-unconfirmed", presses: [press(SHOWN)] },
];

for (const scenario of clearLineCases) {
  void test(scenario.title, async () => {
    const client = new FakeDaemonClient();
    for (const { before, after, session, afterSession } of scenario.presses) {
      client.enqueue("agent.get", claudeHolder(session));
      client.enqueue("pane.read", scenario.unread === true ? { result: { read: { text: "no box here" } } } : screenRead(before));
      client.enqueue("pane.send_keys", { result: { type: "ok" } });
      for (const rows of after) client.enqueue("pane.read", screenRead(rows));
      // A failed read leaves this unasked; it is there so that a swallowed failure would reach an answer.
      if (after.length > 0 || scenario.failedRead !== undefined) client.enqueue("agent.get", claudeHolder(afterSession));
    }
    if (scenario.failedRead !== undefined) client.enqueue("pane.read", { error: scenario.failedRead });
    const clock = new FakeClock();
    const diagnostics: [message: string, error?: unknown][] = [];
    const world = actionWorld(client, { clock, diagnosticCalls: diagnostics, timer: (callback, delayMs) => {
      const cancel = clock.timer(callback, delayMs);
      // Only the pauses between a key and its reads pass by themselves.
      if (delayMs === 100) setImmediate(() => { clock.advance(delayMs); clock.runDueTimers(); });
      return cancel;
    } });
    world.executor.receive(actionRequest("pane.keys", { paneId: "pane-a", keys: ["ctrl+u"], expectedTerminalId: "term-a",
      clearLine: { sessionId: "session-a", rows: scenario.shown ?? SHOWN } }, "clear", scenario.budgetMs), world.link);
    await flushActionWork(400);
    const reply = replies(world.link)[0];
    assert.equal(reply?.outcome, scenario.outcome ?? "ok");
    if (scenario.code !== undefined) assert.deepEqual(refusalReason(world.link), { code: scenario.code });
    if (scenario.result !== undefined) {
      assert.deepEqual(successfulResult(world.link), { accepted: true, inputLine: scenario.result });
      // The waits for Claude's redraw are execution time, not the connection's.
      const pauses = scenario.presses.reduce((sum, { after }) => sum + after.length, 0);
      assert.equal(reply?.outcome === "ok" ? reply.executionDurationMs ?? 0 : undefined, pauses * 100);
    }
    const keys = client.calls.filter((call) => call.method === "pane.send_keys" && call.written);
    assert.deepEqual(keys.map((call) => call.params), Array.from({ length: scenario.keys }, () => ({ pane_id: "pane-a", keys: ["ctrl+u"] })));
    assert.doesNotMatch(inspect(diagnostics, { depth: 8 }), /SECRET/u);
  });
}

void test("agent.start hides configured skills for Claude and Codex lanes outside kept repositories and keeps them for other roles, Gemini, and kept repositories", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async (context) => {
  const root = mkdtempSync(join(tmpdir(), "cairn-lane-hidden-skills-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const plain = join(root, "plain");
  const keptRepoDir = join(root, "kept-repo");
  const otherRepoDir = join(root, "other-repo");
  const laneBin = join(root, "bin", "lane-bin");
  for (const directory of [plain, keptRepoDir, otherRepoDir, laneBin]) mkdirSync(directory, { recursive: true });
  for (const directory of [laneBin, dirname(laneBin)]) await writeGitRelayConfig(directory, 51927);
  const keptGit = await gitHubFixture(keptRepoDir, context.signal);
  assert.ok((await keptGit(keptRepoDir, ["remote", "set-url", "origin", `https://${GITHUB_HOST}/Example/Kept-Repo.git`], context.signal)).ok);
  const otherGit = await gitHubFixture(otherRepoDir, context.signal);
  assert.ok((await otherGit(otherRepoDir, ["remote", "set-url", "origin", `https://${GITHUB_HOST}/Example/Other-Repo.git`], context.signal)).ok);

  const setting = { skills: ["alpha-skill", "beta-skill"], keepInRepositories: ["example/kept-repo"] };
  const runStart = async (input: Readonly<{
    kind: "claude" | "codex" | "gemini"; role?: "lane" | "orchestrator" | "director" | null; name?: string;
    parentAgentId?: string | null; cwd: string;
    laneHiddenSkills?: ActionExecutorOptions["laneHiddenSkills"]; id: string; withGithubCommands?: boolean;
  }>) => {
    const client = new FakeDaemonClient();
    const recordSession = input.kind !== "gemini";
    const threadId = randomUUID();
    const cairnAgentId = recordSession ? randomUUID() : undefined;
    const shell = { shell_pid: 4242, foreground_processes: [{ pid: 4242, name: "zsh" }] };
    if (recordSession) client.enqueue("agent.list", { result: { agents: [] } });
    client.enqueue("pane.process_info", { result: processInfoResult(shell) });
    client.enqueue("pane.send_input", { result: {}, afterAdmission: () => {
      const ready = /'([^']+[\\/]ready)'/u.exec(String(client.calls.at(-1)?.params.text))?.[1];
      if (input.withGithubCommands !== false) assert.ok(ready !== undefined, "Missing ready marker");
      if (ready !== undefined) writeFileSync(ready, "");
    } });
    for (let index = 0; index < 8; index += 1) {
      client.enqueue("pane.process_info", { result: processInfoResult(shell) });
    }
    client.enqueue("agent.start", { result: { agent: { pane_id: "pane-a", terminal_id: "term-a" } } });
    if (recordSession) {
      client.enqueue("pane.report_agent_session", { result: { type: "ok" } });
      client.enqueue("pane.get", { result: { pane: { pane_id: "pane-a", terminal_id: "term-a", agent_session: { value: threadId } } } });
    }
    const routeCalls: unknown[] = [];
    const diagnostics: string[] = [];
    const identitiesPath = resolveAgentIdentitiesPath(join(root, `claude-settings-${input.id}`, "dispatch-roster.json"));
    const files = new ClaudeSettingsFiles({
      routeDirectory: join(root, `claude-settings-${input.id}`),
      windowsPrivacy: {
        fileIsPrivate: () => Promise.resolve(true),
        makePrivateDirectory: (directory) => { mkdirSync(directory, { recursive: true }); return Promise.resolve(true); },
        writePrivateFile: (target, text) => { writeFileSync(target, text, { flag: "wx" }); return Promise.resolve(true); },
      },
    });
    const table = new LaunchRouteTable(undefined);
    const identities = {
      ...fileIdentities(identitiesPath),
      newClaudeSessionId: () => threadId,
      openCodexThread: () => Promise.resolve({ threadId, reap: () => Promise.resolve() }),
    };
    const world = actionWorld(client, {
      ...sampledClock(),
      diagnostics,
      platform: "darwin",
      laneHiddenSkills: input.laneHiddenSkills,
      agentCliPresence: () => ({ claude: "present", codex: "present", muse: "present", gemini: "present" }),
      ...(input.withGithubCommands === false ? {} : { githubLane: { githubLaneCommands: laneBin } }),
      ...(recordSession ? {
        sessionLister: { list: () => assert.fail("unexpected list"), find: () => Promise.resolve(true) },
        identities,
      } : {}),
      launchRoute: (account, kind, paneId, waitMs, workingDirectory, managed, requireGateway, extraSettings) => {
        routeCalls.push(extraSettings);
        return launchArgsWith(account, table, undefined, kind, paneId, waitMs, files, root, workingDirectory, undefined, undefined, managed, requireGateway, extraSettings);
      },
    });
    world.executor.receive(actionRequest("agent.start", {
      paneId: "pane-a", name: input.name ?? (input.role === "orchestrator" ? "orch" : "lane"), kind: input.kind, args: [],
      workingDirectory: input.cwd,
      ...(cairnAgentId === undefined ? {} : { cairnAgentId }),
      ...(input.role === undefined ? {} : { agentRole: input.role }),
      ...(input.parentAgentId === undefined ? {} : { parentAgentId: input.parentAgentId }),
    }, input.id), world.link);
    await until(() => replies(world.link).length > 0, context.signal);
    const reply = replies(world.link)[0];
    assert.equal(reply?.outcome, "ok", `${JSON.stringify(reply)}\n${diagnostics.join("\n")}`);
    const args = (client.calls.find((call) => call.method === "agent.start")?.params.args ?? []) as string[];
    const settingsIndex = args.indexOf("--settings");
    const settings = settingsIndex >= 0 ? JSON.parse(readFileSync(args[settingsIndex + 1]!, "utf8")) as Record<string, unknown> : undefined;
    const rawStored = recordSession && existsSync(identitiesPath)
      ? (JSON.parse(readFileSync(identitiesPath, "utf8")) as { records: Record<string, Record<string, unknown>> }).records[cairnAgentId!]
      : undefined;
    return { args, settings, routeCalls, rawStored, identitiesPath, cairnAgentId, threadId, diagnostics };
  };

  const claudePlain = await runStart({ kind: "claude", role: null, parentAgentId: "term-orch", cwd: plain, laneHiddenSkills: setting, id: "claude-plain" });
  assert.deepEqual(claudePlain.settings?.skillOverrides, { "alpha-skill": "off", "beta-skill": "off" });
  assert.deepEqual(claudePlain.rawStored?.hiddenSkills, ["alpha-skill", "beta-skill"]);

  const codexPlain = await runStart({ kind: "codex", role: null, parentAgentId: "term-orch", cwd: plain, laneHiddenSkills: setting, id: "codex-plain" });
  assert.ok(codexPlain.args.includes("skills.config=[{name='alpha-skill',enabled=false},{name='beta-skill',enabled=false}]"), JSON.stringify(codexPlain.args));
  assert.deepEqual(codexPlain.rawStored?.hiddenSkills, ["alpha-skill", "beta-skill"]);

  const codexUnknownParent = await runStart({ kind: "codex", role: null, cwd: plain, laneHiddenSkills: setting, id: "codex-unknown-parent" });
  assert.ok(codexUnknownParent.args.includes("skills.config=[{name='alpha-skill',enabled=false},{name='beta-skill',enabled=false}]"));

  const claudeOther = await runStart({ kind: "claude", role: "lane", cwd: otherRepoDir, laneHiddenSkills: setting, id: "claude-other" });
  assert.deepEqual(claudeOther.settings?.skillOverrides, { "alpha-skill": "off", "beta-skill": "off" });

  const codexOther = await runStart({ kind: "codex", role: "lane", cwd: otherRepoDir, laneHiddenSkills: setting, id: "codex-other" });
  assert.ok(codexOther.args.includes("skills.config=[{name='alpha-skill',enabled=false},{name='beta-skill',enabled=false}]"));

  const claudeKept = await runStart({ kind: "claude", role: null, parentAgentId: "term-orch", cwd: keptRepoDir, laneHiddenSkills: setting, id: "claude-kept" });
  assert.equal(claudeKept.settings?.skillOverrides, undefined);
  assert.equal(Object.hasOwn(claudeKept.rawStored!, "hiddenSkills"), false);

  const codexKept = await runStart({ kind: "codex", role: "lane", cwd: keptRepoDir, laneHiddenSkills: setting, id: "codex-kept" });
  assert.equal(codexKept.args.some((arg) => arg.includes("skills.config")), false);
  assert.equal(Object.hasOwn(codexKept.rawStored!, "hiddenSkills"), false);

  const claudeNoCommands = await runStart({ kind: "claude", role: "lane", cwd: keptRepoDir, laneHiddenSkills: setting, id: "claude-no-commands", withGithubCommands: false });
  assert.deepEqual(claudeNoCommands.settings?.skillOverrides, { "alpha-skill": "off", "beta-skill": "off" });

  const claudeColon = await runStart({
    kind: "claude", role: null, parentAgentId: "term-orch", cwd: plain,
    laneHiddenSkills: { skills: ["alpha-skill", "plugin:gamma"], keepInRepositories: [] }, id: "claude-colon",
  });
  assert.ok(claudeColon.diagnostics.some((line) => line.includes("plugin:gamma") && line.includes("skillOverrides")));

  for (const [label, params] of [
    ["orchestrator role", { kind: "codex" as const, role: "orchestrator" as const, cwd: plain, laneHiddenSkills: setting, id: "codex-orch" }],
    ["director role", { kind: "claude" as const, role: "director" as const, cwd: plain, laneHiddenSkills: setting, id: "claude-dir" }],
    ["null role with -orch name", { kind: "codex" as const, role: null, name: "team-orch", parentAgentId: "term-dir", cwd: plain, laneHiddenSkills: setting, id: "codex-null-orch" }],
    ["null role with -director name", { kind: "claude" as const, role: null, name: "cairn-director", cwd: plain, laneHiddenSkills: setting, id: "claude-null-dir" }],
    ["null role standalone parent null", { kind: "codex" as const, role: null, name: "solo-agent", parentAgentId: null, cwd: plain, laneHiddenSkills: setting, id: "codex-standalone" }],
    ["gemini lane", { kind: "gemini" as const, role: null, parentAgentId: "term-orch", cwd: plain, laneHiddenSkills: setting, id: "gemini-lane" }],
    ["empty skills", { kind: "codex" as const, role: "lane" as const, cwd: plain, laneHiddenSkills: { skills: [], keepInRepositories: [] }, id: "codex-empty" }],
    ["unset setting", { kind: "claude" as const, role: "lane" as const, cwd: plain, id: "claude-unset" }],
  ] as const) {
    const outcome = await runStart(params);
    assert.equal(outcome.settings?.skillOverrides, undefined, label);
    assert.equal(outcome.args.some((arg) => arg.includes("skills.config")), false, label);
    assert.deepEqual(outcome.routeCalls, [undefined], label);
    if (outcome.rawStored !== undefined) assert.equal(Object.hasOwn(outcome.rawStored, "hiddenSkills"), false, label);
  }
});

void test("resuming a lane keeps the hidden skills from its start even when machine settings change or saved role is missing", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async (context) => {
  const root = mkdtempSync(join(tmpdir(), "cairn-resume-hidden-skills-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const threadOne = "11111111-1111-4111-8111-111111111111";
  const threadTwo = "22222222-2222-4222-8222-222222222222";
  const threadNoRoleWithSkills = "33333333-3333-4333-8333-333333333333";
  const identitiesPath = resolveAgentIdentitiesPath(join(root, "dispatch-roster.json"));
  const baseIdentities = fileIdentities(identitiesPath);

  const codexStart = async (input: Readonly<{
    id: string; session?: string; cairnAgentId?: string; role?: "lane" | null; parentAgentId?: string | null; threadToMint?: string;
    laneHiddenSkills?: ActionExecutorOptions["laneHiddenSkills"];
  }>) => {
    const client = new FakeDaemonClient();
    client.enqueue("agent.list", { result: { agents: [] } });
    client.enqueue("agent.start", { result: { agent: { pane_id: "pane-a", terminal_id: "term-a" } } });
    client.enqueue("pane.report_agent_session", { result: { type: "ok" } });
    client.enqueue("pane.get", { result: { pane: { pane_id: "pane-a", terminal_id: "term-a", agent_session: { value: input.session ?? input.threadToMint } } } });
    const world = actionWorld(client, {
      platform: "darwin",
      laneHiddenSkills: input.laneHiddenSkills,
      sessionLister: { list: () => assert.fail("unexpected list"), find: () => Promise.resolve(true) },
      identities: {
        ...baseIdentities,
        openCodexThread: () => Promise.resolve({ threadId: input.threadToMint!, reap: () => Promise.resolve() }),
      },
    });
    world.executor.receive(actionRequest("agent.start", {
      paneId: "pane-a", name: "lane", kind: "codex", args: [], workingDirectory: root,
      ...(input.cairnAgentId === undefined ? {} : { cairnAgentId: input.cairnAgentId }),
      ...(input.role === undefined ? {} : { agentRole: input.role }),
      ...(input.parentAgentId === undefined ? {} : { parentAgentId: input.parentAgentId }),
      ...(input.session === undefined ? {} : { resumeSessionId: input.session }),
    }, input.id), world.link);
    await until(() => replies(world.link).length > 0, context.signal);
    assert.equal(replies(world.link)[0]?.outcome, "ok", JSON.stringify(replies(world.link)[0]));
    return (client.calls.find((call) => call.method === "agent.start")?.params.args ?? []) as string[];
  };

  const agentOne = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const startArgs = await codexStart({
    id: "start-one", cairnAgentId: agentOne, role: null, parentAgentId: "term-orch", threadToMint: threadOne,
    laneHiddenSkills: { skills: ["alpha-skill"], keepInRepositories: [] },
  });
  assert.ok(startArgs.includes("skills.config=[{name='alpha-skill',enabled=false}]"));

  const resumedChanged = await codexStart({
    id: "resume-changed", cairnAgentId: agentOne, session: threadOne,
    laneHiddenSkills: { skills: ["beta-skill"], keepInRepositories: [] },
  });
  assert.ok(resumedChanged.includes("skills.config=[{name='alpha-skill',enabled=false}]"), JSON.stringify(resumedChanged));
  assert.equal(resumedChanged.some((arg) => arg.includes("beta-skill")), false);

  const resumedSecond = await codexStart({
    id: "resume-second", cairnAgentId: agentOne, session: threadOne,
    laneHiddenSkills: { skills: ["gamma-skill"], keepInRepositories: [] },
  });
  assert.ok(resumedSecond.includes("skills.config=[{name='alpha-skill',enabled=false}]"), JSON.stringify(resumedSecond));

  const resumedAsOrchClient = new FakeDaemonClient();
  resumedAsOrchClient.enqueue("agent.list", { result: { agents: [] } });
  resumedAsOrchClient.enqueue("agent.start", { result: { agent: { pane_id: "pane-a", terminal_id: "term-a" } } });
  resumedAsOrchClient.enqueue("pane.report_agent_session", { result: { type: "ok" } });
  resumedAsOrchClient.enqueue("pane.get", { result: { pane: { pane_id: "pane-a", terminal_id: "term-a", agent_session: { value: threadOne } } } });
  const orchWorld = actionWorld(resumedAsOrchClient, {
    platform: "darwin",
    laneHiddenSkills: { skills: ["beta-skill"], keepInRepositories: [] },
    sessionLister: { list: () => assert.fail("unexpected list"), find: () => Promise.resolve(true) },
    identities: baseIdentities,
  });
  orchWorld.executor.receive(actionRequest("agent.start", {
    paneId: "pane-a", name: "team-orch", kind: "codex", args: [], workingDirectory: root,
    cairnAgentId: agentOne, agentRole: null, resumeSessionId: threadOne,
  }, "resume-as-orch"), orchWorld.link);
  await until(() => replies(orchWorld.link).length > 0, context.signal);
  assert.equal(replies(orchWorld.link)[0]?.outcome, "ok", JSON.stringify(replies(orchWorld.link)[0]));
  const orchArgs = (resumedAsOrchClient.calls.find((call) => call.method === "agent.start")?.params.args ?? []) as string[];
  assert.equal(orchArgs.some((arg) => arg.includes("skills.config")), false);
  const storedAfterOrch = JSON.parse(readFileSync(identitiesPath, "utf8")) as { records: Record<string, { hiddenSkills?: string[] }> };
  assert.deepEqual(storedAfterOrch.records[agentOne]?.hiddenSkills, ["alpha-skill"]);

  const resumedBackAsLaneNoRole = await codexStart({
    id: "resume-back-as-lane", cairnAgentId: agentOne, session: threadOne,
    laneHiddenSkills: { skills: ["beta-skill"], keepInRepositories: [] },
  });
  assert.ok(resumedBackAsLaneNoRole.includes("skills.config=[{name='alpha-skill',enabled=false}]"), JSON.stringify(resumedBackAsLaneNoRole));

  const agentTwo = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const startEmpty = await codexStart({ id: "start-empty", cairnAgentId: agentTwo, role: "lane", threadToMint: threadTwo });
  assert.equal(startEmpty.some((arg) => arg.includes("skills.config")), false);

  const resumedEmptyAfterSetting = await codexStart({
    id: "resume-empty", cairnAgentId: agentTwo, session: threadTwo,
    laneHiddenSkills: { skills: ["alpha-skill"], keepInRepositories: [] },
  });
  assert.equal(resumedEmptyAfterSetting.some((arg) => arg.includes("skills.config")), false);

  const agentNoRole = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  assert.equal((await recordAgentIdentity(identitiesPath, {
    cairnAgentId: agentNoRole, herdrSession: "default", agentKind: "codex",
    tuple: { agent: "codex", source: "herdr:codex", kind: "id", value: threadNoRoleWithSkills },
    launchSettings: { permissionMode: "default" },
    hiddenSkills: ["alpha-skill"],
  }, [])).kind, "recorded");
  const resumedMissingRoleWithSaved = await codexStart({
    id: "resume-no-role", cairnAgentId: agentNoRole, session: threadNoRoleWithSkills,
    laneHiddenSkills: { skills: ["beta-skill"], keepInRepositories: [] },
  });
  assert.ok(resumedMissingRoleWithSaved.includes("skills.config=[{name='alpha-skill',enabled=false}]"));
});

void test("resuming a lane without saved hiddenSkills ignores current machine settings for Claude and Codex and logs unreadable store", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async (context) => {
  const root = mkdtempSync(join(tmpdir(), "cairn-resume-no-hidden-skills-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const setting = { skills: ["alpha-skill"], keepInRepositories: [] };
  const codexSession = "55555555-5555-4555-8555-555555555555";
  const claudeSession = "66666666-6666-4666-8666-666666666666";
  const codexUnrecorded = "77777777-7777-4777-8777-777777777777";
  const identitiesPath = resolveAgentIdentitiesPath(join(root, "dispatch-roster.json"));
  assert.equal((await recordAgentIdentity(identitiesPath, {
    cairnAgentId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", herdrSession: "default", agentKind: "codex",
    tuple: { agent: "codex", source: "herdr:codex", kind: "id", value: codexSession },
    launchSettings: { permissionMode: "default", agentRole: "lane" },
  }, [])).kind, "recorded");
  assert.equal((await recordAgentIdentity(identitiesPath, {
    cairnAgentId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", herdrSession: "default", agentKind: "claude",
    tuple: { agent: "claude", source: "herdr:claude", kind: "id", value: claudeSession },
    launchSettings: { permissionMode: "default", agentRole: "lane" },
  }, [])).kind, "recorded");

  const runResume = async (input: Readonly<{
    id: string; kind: "claude" | "codex"; sessionId: string; cairnAgentId?: string; unreadable?: true;
  }>) => {
    const client = new FakeDaemonClient();
    client.enqueue("agent.list", { result: { agents: [] } });
    client.enqueue("agent.start", { result: { agent: { pane_id: "pane-a", terminal_id: "term-a" } } });
    if (input.cairnAgentId !== undefined) {
      client.enqueue("pane.report_agent_session", { result: { type: "ok" } });
      client.enqueue("pane.get", { result: { pane: { pane_id: "pane-a", terminal_id: "term-a", agent_session: { value: input.sessionId } } } });
    }
    const routeCalls: unknown[] = [];
    const diagnostics: string[] = [];
    const files = new ClaudeSettingsFiles({
      routeDirectory: join(root, `claude-${input.id}`),
      windowsPrivacy: {
        fileIsPrivate: () => Promise.resolve(true),
        makePrivateDirectory: (directory) => { mkdirSync(directory, { recursive: true }); return Promise.resolve(true); },
        writePrivateFile: (target, text) => { writeFileSync(target, text, { flag: "wx" }); return Promise.resolve(true); },
      },
    });
    const table = new LaunchRouteTable(undefined);
    const base = fileIdentities(identitiesPath);
    const world = actionWorld(client, {
      diagnostics,
      platform: "darwin",
      laneHiddenSkills: setting,
      sessionLister: { list: () => assert.fail("unexpected list"), find: () => Promise.resolve(true) },
      identities: input.unreadable === true ? { ...base, read: () => Promise.resolve({ kind: "unreadable", reason: "fixture" }) } : base,
      launchRoute: (account, kind, paneId, waitMs, workingDirectory, managed, requireGateway, extraSettings) => {
        routeCalls.push(extraSettings);
        return launchArgsWith(account, table, undefined, kind, paneId, waitMs, files, root, workingDirectory, undefined, undefined, managed, requireGateway, extraSettings);
      },
    });
    world.executor.receive(actionRequest("agent.start", {
      paneId: "pane-a", name: "lane", kind: input.kind, args: [], workingDirectory: root,
      resumeSessionId: input.sessionId, agentRole: "lane",
      ...(input.cairnAgentId === undefined ? {} : { cairnAgentId: input.cairnAgentId }),
    }, input.id), world.link);
    await until(() => replies(world.link).length > 0, context.signal);
    assert.equal(replies(world.link)[0]?.outcome, "ok", JSON.stringify(replies(world.link)[0]));
    const args = (client.calls.find((call) => call.method === "agent.start")?.params.args ?? []) as string[];
    const settingsIndex = args.indexOf("--settings");
    const settings = settingsIndex >= 0 ? JSON.parse(readFileSync(args[settingsIndex + 1]!, "utf8")) as Record<string, unknown> : undefined;
    return { args, settings, routeCalls, diagnostics };
  };

  const codexResumed = await runResume({ id: "codex-legacy", kind: "codex", sessionId: codexSession, cairnAgentId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" });
  assert.equal(codexResumed.args.some((arg) => arg.includes("skills.config")), false);

  const claudeResumed = await runResume({ id: "claude-legacy", kind: "claude", sessionId: claudeSession, cairnAgentId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee" });
  assert.equal(claudeResumed.settings?.skillOverrides, undefined);
  assert.deepEqual(claudeResumed.routeCalls, [undefined]);

  const codexMissing = await runResume({ id: "codex-unrecorded", kind: "codex", sessionId: codexUnrecorded });
  assert.equal(codexMissing.args.some((arg) => arg.includes("skills.config")), false);

  const codexUnreadable = await runResume({ id: "codex-unreadable", kind: "codex", sessionId: codexSession, unreadable: true });
  assert.equal(codexUnreadable.args.some((arg) => arg.includes("skills.config")), false);
  assert.ok(codexUnreadable.diagnostics.some((line) => line.includes("Hidden skills unavailable") && line.includes("fixture")));

  const transientSession = "55555555-5555-4555-8555-555555555555";
  const transientId = "98989898-9898-4898-8898-989898989898";
  assert.equal((await recordAgentIdentity(identitiesPath, {
    cairnAgentId: transientId, herdrSession: "default", agentKind: "claude",
    tuple: { agent: "claude", source: "herdr:claude", kind: "id", value: transientSession },
    launchSettings: { permissionMode: "default", agentRole: "lane" },
    hiddenSkills: ["alpha-skill"],
  }, [])).kind, "recorded");
  const baseTransient = fileIdentities(identitiesPath);
  const runTransientResume = async (id: string, failSecondRead: boolean) => {
    const client = new FakeDaemonClient();
    client.enqueue("agent.list", { result: { agents: [] } });
    client.enqueue("agent.start", { result: { agent: { pane_id: "pane-a", terminal_id: "term-a" } } });
    client.enqueue("pane.report_agent_session", { result: { type: "ok" } });
    client.enqueue("pane.get", { result: { pane: { pane_id: "pane-a", terminal_id: "term-a", agent_session: { value: transientSession } } } });
    const diagnostics: string[] = [];
    const files = new ClaudeSettingsFiles({
      routeDirectory: join(root, `claude-${id}`),
      windowsPrivacy: {
        fileIsPrivate: () => Promise.resolve(true),
        makePrivateDirectory: (directory) => { mkdirSync(directory, { recursive: true }); return Promise.resolve(true); },
        writePrivateFile: (target, text) => { writeFileSync(target, text, { flag: "wx" }); return Promise.resolve(true); },
      },
    });
    const table = new LaunchRouteTable(undefined);
    let reads = 0;
    const world = actionWorld(client, {
      diagnostics, platform: "darwin", laneHiddenSkills: setting,
      sessionLister: { list: () => assert.fail("unexpected list"), find: () => Promise.resolve(true) },
      identities: {
        ...baseTransient,
        read: () => failSecondRead && ++reads === 2
          ? Promise.resolve({ kind: "unreadable", reason: "transient" })
          : baseTransient.read(),
      },
      launchRoute: (account, kind, paneId, waitMs, workingDirectory, managed, requireGateway, extraSettings) =>
        launchArgsWith(account, table, undefined, kind, paneId, waitMs, files, root, workingDirectory, undefined, undefined, managed, requireGateway, extraSettings),
    });
    world.executor.receive(actionRequest("agent.start", {
      paneId: "pane-a", name: "lane", kind: "claude", args: [], workingDirectory: root,
      resumeSessionId: transientSession, agentRole: null, cairnAgentId: transientId, settingsFinal: true,
    }, id), world.link);
    await until(() => replies(world.link).length > 0, context.signal);
    assert.equal(replies(world.link)[0]?.outcome, "ok", JSON.stringify(replies(world.link)[0]));
    const args = (client.calls.find((call) => call.method === "agent.start")?.params.args ?? []) as string[];
    const settingsIndex = args.indexOf("--settings");
    const settings = settingsIndex >= 0 ? JSON.parse(readFileSync(args[settingsIndex + 1]!, "utf8")) as Record<string, unknown> : undefined;
    return { settings, diagnostics };
  };
  const firstTransient = await runTransientResume("transient-1", true);
  assert.equal(firstTransient.settings?.skillOverrides, undefined);
  assert.ok(firstTransient.diagnostics.some((line) => line.includes("Hidden skills unavailable") && line.includes("transient")));
  const afterHealthy = await runTransientResume("transient-2", false);
  assert.deepEqual(afterHealthy.settings?.skillOverrides, { "alpha-skill": "off" });
});

void test("pinned Claude resume for a lane includes skillOverrides in its verified settings", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async (context) => {
  const cwd = mkdtempSync(join(tmpdir(), "cairn-pinned-lane-skills-"));
  context.after(() => rmSync(cwd, { recursive: true, force: true }));
  const sessionId = "44444444-4444-4444-8444-444444444444";
  const identitiesPath = resolveAgentIdentitiesPath(join(cwd, "dispatch-roster.json"));
  assert.equal((await recordAgentIdentity(identitiesPath, {
    cairnAgentId: "ffffffff-ffff-4fff-8fff-ffffffffffff", herdrSession: "default", agentKind: "claude",
    tuple: { agent: "claude", source: "herdr:claude", kind: "id", value: sessionId },
    launchSettings: { permissionMode: "default", agentRole: "lane" },
    hiddenSkills: ["alpha-skill"],
  }, [])).kind, "recorded");
  const identity = { hostId: "host", epoch: sessionId, revision: "a".repeat(64) };
  const pane = { pane_id: "pane-a", terminal_id: "term-a" };
  const client = new FakeDaemonClient();
  client.enqueue("workspace.create", { result: { workspace: { workspace_id: "work-a" }, root_pane: pane } });
  client.enqueue("pane.get", { result: { pane } });
  client.enqueue("agent.list", { result: { agents: [] } });
  client.enqueue("pane.report_agent_session", { result: { type: "ok" } });
  client.enqueue("pane.get", { result: { pane: { ...pane, agent_session: { value: sessionId } } } });
  const observedOverrides: unknown[] = [];
  const world = actionWorld(client, {
    platform: "darwin",
    identities: fileIdentities(identitiesPath),
    sessionLister: { list: () => assert.fail("unexpected list"), find: () => Promise.resolve(true) },
    claudeResume: {
      verify: () => Promise.resolve(identity),
      launch: async ({ flags, skillOverrides, invoke, signal }) => {
        observedOverrides.push(skillOverrides);
        await invoke({ cwd, executable: process.execPath, sha256: identity.revision, flags, signal, env: {}, verify() {} });
      },
      launchInPane: () => Promise.resolve(0),
    },
  });
  world.executor.receive(actionRequest("workspace.create", {
    workingDirectory: cwd, label: "lane", profile: null, claudeResume: { sessionId, permissionMode: "default" },
  }, "create"), world.link);
  await until(() => replies(world.link).length === 1);
  world.executor.receive(actionRequest("agent.start", {
    paneId: pane.pane_id, name: "lane", kind: "claude", args: [], workingDirectory: cwd,
    resumeSessionId: sessionId, agentRole: "lane", cairnAgentId: "ffffffff-ffff-4fff-8fff-ffffffffffff",
  }, "resume"), world.link);
  await until(() => replies(world.link).length === 2);
  assert.equal(replies(world.link)[1]?.outcome, "ok", JSON.stringify(replies(world.link)[1]));

  client.enqueue("workspace.create", { result: { workspace: { workspace_id: "work-b" }, root_pane: { pane_id: "pane-b", terminal_id: "term-b" } } });
  client.enqueue("pane.get", { result: { pane: { pane_id: "pane-b", terminal_id: "term-b" } } });
  client.enqueue("agent.list", { result: { agents: [] } });
  client.enqueue("pane.report_agent_session", { result: { type: "ok" } });
  client.enqueue("pane.get", { result: { pane: { pane_id: "pane-b", terminal_id: "term-b", agent_session: { value: sessionId } } } });
  world.executor.receive(actionRequest("workspace.create", {
    workingDirectory: cwd, label: "lane-2", profile: null, claudeResume: { sessionId, permissionMode: "default" },
  }, "create-2"), world.link);
  await until(() => replies(world.link).length === 3);
  world.executor.receive(actionRequest("agent.start", {
    paneId: "pane-b", name: "lane", kind: "claude", args: [], workingDirectory: cwd,
    resumeSessionId: sessionId, agentRole: "lane", cairnAgentId: "ffffffff-ffff-4fff-8fff-ffffffffffff",
  }, "resume-2"), world.link);
  await until(() => replies(world.link).length === 4);
  assert.equal(replies(world.link)[3]?.outcome, "ok", JSON.stringify(replies(world.link)[3]));
  assert.deepEqual(observedOverrides, [{ "alpha-skill": "off" }, { "alpha-skill": "off" }]);
  const builtSettings = claudeProfileLaunchSettings(["WebFetch"], [{ tool: "WebFetch", command: "node hook.js" }],
    observedOverrides[0] as Record<string, "off">);
  assert.deepEqual(builtSettings.skillOverrides, { "alpha-skill": "off" });
  assert.equal(Object.hasOwn(claudeProfileLaunchSettings(["WebFetch"], [{ tool: "WebFetch", command: "node hook.js" }]), "skillOverrides"), false);
});

class ListReader implements TranscriptReader {
  public read(): ReturnType<TranscriptReader["read"]> { return Promise.resolve({ entries: [], cursor: "", reachedEnd: true }); }
}
const SEND = "a".repeat(32);
const SECOND = "b".repeat(32);
const mine = { content: "", sendId: SEND };
const foreign = { content: "", sendId: undefined };
const taken = (sendId: string | undefined) => ({ sendId, at: Number.MAX_SAFE_INTEGER });
const stillWaiting = { waiting: [mine], popped: [], taken: [] };
const THIRTY = Array.from({ length: 30 }, (_, index) => `row ${String(index)}`);
const LONG = Array.from({ length: 201 }, (_, index) => `row ${String(index)}`);
const NONE = { rows: [] };
for (const [title, waiting, told] of [
  ["a newest page says that nothing waits with an empty list", [], []],
  ["a newest page says nothing about a queue that holds something foreign", [SEND, undefined], undefined],
] as const) {
  void test(title, async () => {
    class PageReader extends ListReader {
      public override read(): ReturnType<TranscriptReader["read"]> { return Promise.resolve({ entries: [], cursor: "c", reachedEnd: true, waiting }); }
    }
    const world = actionWorld(new FakeDaemonClient(), { reading: { transcripts: { registry: new TranscriptReaderRegistry({ claude: new PageReader() }), inlineClipBytes: 1_024, replyFrameBytes: 65_536 }, controlBufferedBytes: () => 0 } });
    world.executor.receive(actionRequest("transcript.read", { vendor: "claude", sessionId: "session-a", direction: "before", limit: 10 }, "page"), world.link);
    await flushActionWork(100);
    assert.deepEqual((successfulResult(world.link) as { waiting?: unknown }).waiting, told);
  });
}
const cancelCases: Readonly<{
  title: string; queues: readonly WaitingQueue[];
  /** What the read just before the key finds, when it differs from the first. */
  beforeKey?: WaitingQueue; kind?: "agy"; raw?: readonly string[]; took?: readonly string[]; sends?: readonly string[]; maxMs?: number; budgetMs?: number; screens: readonly (readonly string[] | "no box")[]; keys: readonly string[]; result: unknown;
}>[] = [
  { title: "Cancel clears the line only after popAll names the send", keys: ["up", "ctrl+u"],
    queues: [stillWaiting, { waiting: [], popped: [taken(SEND)], taken: [] }],
    screens: [[""], ["take me"], ["take me"], [""]], result: { accepted: true, cancel: "canceled", inputLine: NONE } },
  { title: "Cancel presses nothing while something foreign waits", keys: [], queues: [{ waiting: [mine, foreign], popped: [], taken: [] }],
    screens: [[""]], result: { accepted: true, cancel: "refused", inputLine: NONE } },
  { title: "Cancel says already received when the record shows the agent took it", keys: [], queues: [{ waiting: [], popped: [], taken: [SEND] }],
    screens: [[""]], result: { accepted: true, cancel: "already-received", inputLine: NONE } },
  { title: "Cancel says canceled again for a send an earlier press took back", keys: [], queues: [{ waiting: [], popped: [taken(SEND)], taken: [] }],
    screens: [[""]], result: { accepted: true, cancel: "canceled", inputLine: NONE } },
  { title: "Cancel says unknown when the record shows neither", keys: [], queues: [{ waiting: [], popped: [], taken: [] }],
    screens: [[""]], result: { accepted: true, cancel: "unknown", inputLine: NONE } },
  { title: "Cancel leaves text in the input line alone", keys: [], queues: [stillWaiting], screens: [["half a draft"]],
    result: { accepted: true, cancel: "refused", inputLine: { rows: ["half a draft"] } } },
  { title: "Cancel leaves the line when more came back than was asked", keys: ["up"],
    queues: [stillWaiting, { waiting: [], popped: [taken(SEND), taken(undefined)], taken: [] }],
    screens: [[""], ["take me", "typed elsewhere"]],
    result: { accepted: true, cancel: "partly", inputLine: { rows: ["take me", "typed elsewhere"] } } },
  { title: "Cancel closes the typed history when the agent was quicker", keys: ["up", "down"],
    queues: [stillWaiting, { waiting: [], popped: [], taken: [SEND] }], screens: [[""], ["an older prompt"], [""]],
    result: { accepted: true, cancel: "already-received", inputLine: NONE } },
  { title: "Cancel presses no Down on a screen it cannot read", keys: ["up"],
    queues: [stillWaiting, { waiting: [], popped: [], taken: [SEND] }], screens: [[""], "no box"],
    result: { accepted: true, cancel: "already-received", inputLine: { unread: true } } },
  { title: "Cancel says the line is unread when no screen after popAll shows it", keys: ["up"],
    queues: [stillWaiting, { waiting: [], popped: [taken(SEND)], taken: [] }],
    screens: [[""], ...Array.from({ length: 12 }, () => "no box" as const)],
    result: { accepted: true, cancel: "canceled", inputLine: { unread: true } } },
  { title: "Cancel passes on that the rows left standing are too long to send", keys: ["up"],
    queues: [stillWaiting, { waiting: [], popped: [taken(SEND), taken(undefined)], taken: [] }],
    screens: [[""], LONG], result: { accepted: true, cancel: "partly", inputLine: { tooLong: true } } },
  { title: "Cancel clears a thirty row take-back to the end", keys: ["up", ...THIRTY.map(() => "ctrl+u")],
    queues: [stillWaiting, { waiting: [], popped: [taken(SEND)], taken: [] }],
    screens: [[""], THIRTY, ...THIRTY.flatMap((_, index) => [THIRTY.slice(0, THIRTY.length - index), index === THIRTY.length - 1 ? [""] : THIRTY.slice(0, THIRTY.length - index - 1)])],
    result: { accepted: true, cancel: "canceled", inputLine: NONE } },
  { title: "Cancel still answers canceled when the line cannot be cleared after popAll", keys: ["up"],
    queues: [stillWaiting, { waiting: [], popped: [taken(SEND)], taken: [] }],
    screens: [[""], ["take me"], "no box", ["take me"]], result: { accepted: true, cancel: "canceled", inputLine: { rows: ["take me"] } } },
  { title: "Cancel reads again when popAll is recorded before the box shows the text", keys: ["up", "ctrl+u"],
    queues: [stillWaiting, { waiting: [], popped: [taken(SEND)], taken: [] }],
    screens: [[""], [""], ["take me"], ["take me"], [""]], result: { accepted: true, cancel: "canceled", inputLine: NONE } },
  { title: "Cancel presses nothing when something foreign joins between the reading and the key", keys: [], queues: [stillWaiting],
    beforeKey: { waiting: [mine, foreign], popped: [], taken: [] }, screens: [[""]], result: { accepted: true, cancel: "refused", inputLine: NONE } },
  { title: "Cancel stops waiting once each send is popped or taken", keys: ["up"], sends: [SEND, SECOND], maxMs: 500,
    queues: [{ waiting: [mine, { content: "", sendId: SECOND }], popped: [], taken: [] }, { waiting: [], popped: [taken(SEND)], taken: [SECOND] }],
    screens: [[""], ["take me"]], result: { accepted: true, cancel: "partly", inputLine: { rows: ["take me"] } } },
  { title: "Cancel gives a silent record only a short wait", keys: ["up"], maxMs: 3_000,
    queues: [stillWaiting, { waiting: [], popped: [], taken: [] }], screens: [[""], [""]], result: { accepted: true, cancel: "unknown", inputLine: NONE } },
  { title: "Cancel says an unreadable line was not read, with no key", keys: [], queues: [stillWaiting], screens: ["no box"],
    result: { accepted: true, cancel: "refused", inputLine: { unread: true } } },
  { title: "Cancel reads the line for a refusal it gives without a key", keys: [], queues: [{ waiting: [mine, foreign], popped: [], taken: [] }],
    screens: [["typed since"]], result: { accepted: true, cancel: "refused", inputLine: { rows: ["typed since"] } } },
  { title: "Cancel leaves the line when another take-back reaches the record before the clear", keys: ["up"],
    queues: [stillWaiting, { waiting: [], popped: [taken(SEND)], taken: [] }, { waiting: [], popped: [taken(SEND), taken(undefined)], taken: [] }],
    screens: [[""], ["take me"], ["take me"]], result: { accepted: true, cancel: "partly", inputLine: { rows: ["take me"] } } },
];

/** agy's box between its two rules, with the footer it shows while a message is queued. */
const agyScreen = (rows: readonly string[], queued = true): string => ["─".repeat(80), `> ${rows[0] ?? ""}`, ...rows.slice(1).map((row) => `  ${row}`), "─".repeat(80),
  queued ? "  Press up to edit queued messages" : "  ? for shortcuts"].join("\n");
const agyWaiting = { waiting: [{ content: "take me", sendId: SEND }], popped: [], taken: [] };
const agyDelivered = { waiting: [], popped: [], taken: [SEND] };
const agyScrolledRows = ["\u2191 3 more lines", "take me"];
cancelCases.push(
  { title: "a Gemini Cancel clears the line once it holds the asked texts and none was delivered", kind: "agy", keys: ["up", "ctrl+u"], queues: [agyWaiting],
    screens: [], raw: [agyScreen([""]), agyScreen(["take me"]), agyScreen(["take me"]), agyScreen([""])], took: [SEND],
    result: { accepted: true, cancel: "canceled", inputLine: NONE } },
  { title: "a Gemini Cancel presses no Up without the queued footer", kind: "agy", keys: [], queues: [agyWaiting], screens: [], raw: [agyScreen([""], false)],
    result: { accepted: true, cancel: "unknown", inputLine: NONE } },
  { title: "a Gemini Cancel leaves a shortened line alone", kind: "agy", keys: ["up"], queues: [agyWaiting], screens: [],
    raw: [agyScreen([""]), agyScreen(["↑ 3 more lines", "take me"]), agyScreen(["↑ 3 more lines", "take me"])],
    took: [SEND], result: { accepted: true, cancel: "partly", inputLine: { rows: ["↑ 3 more lines", "take me"] } } },
  { title: "Gemini Cancel preserves a scrolled draft even when its rows match the queued text", kind: "agy",
    keys: ["up"], queues: [{ ...agyWaiting, waiting: [{ ...agyWaiting.waiting[0]!, content: agyScrolledRows.join("\n") }] }],
    screens: [], raw: [agyScreen([""]), agyScreen(agyScrolledRows), agyScreen(agyScrolledRows), agyScreen([""])],
    took: [SEND], result: { accepted: true, cancel: "partly", inputLine: { rows: agyScrolledRows } } },
  { title: "a Gemini Cancel that was too late closes the typed history", kind: "agy", keys: ["up", "down"], queues: [agyWaiting, agyDelivered], screens: [],
    raw: [agyScreen([""]), agyScreen(["take me"]), agyScreen(["take me"]), agyScreen([""])], result: { accepted: true, cancel: "already-received", inputLine: NONE } },
  { title: "a Gemini Cancel reads no footer in an answer that quotes it", kind: "agy", keys: [], queues: [agyWaiting], screens: [],
    raw: [`Press up to edit queued messages\n${agyScreen([""], false)}`], result: { accepted: true, cancel: "unknown", inputLine: NONE } },
  { title: "a Gemini Cancel clears only the text it compared", kind: "agy", keys: ["up"], queues: [agyWaiting], screens: [],
    raw: [agyScreen([""]), agyScreen(["take me"]), agyScreen(["take me, edited"]), agyScreen(["take me, edited"])], took: [SEND], result: { accepted: true, cancel: "partly", inputLine: { rows: ["take me, edited"] } } },
  { title: "a Gemini Cancel clears nothing when a space was added after Up", kind: "agy", keys: ["up"], queues: [agyWaiting], screens: [],
    raw: [agyScreen([""]), agyScreen(["take me"]), agyScreen(["take  me"]), agyScreen(["take  me"])], took: [SEND],
    result: { accepted: true, cancel: "partly", inputLine: { rows: ["take  me"] } } },
  { title: "a Gemini Cancel says unknown for a line emptied after Up", kind: "agy", keys: ["up"], queues: [agyWaiting], screens: [],
    raw: [agyScreen([""]), agyScreen(["take me"]), agyScreen([""]), agyScreen([""])], result: { accepted: true, cancel: "unknown", inputLine: NONE } },
  { title: "a Gemini Cancel waits for agy's record before it says canceled", kind: "agy", keys: ["up", "down"], queues: [agyWaiting, agyWaiting, agyDelivered], screens: [],
    raw: [agyScreen([""]), agyScreen(["take me"]), agyScreen(["take me"]), agyScreen([""])], result: { accepted: true, cancel: "already-received", inputLine: NONE } },
  { title: "a Gemini Cancel says unknown when its time runs out before agy's record was watched", kind: "agy", keys: ["up"], queues: [agyWaiting], screens: [], budgetMs: 1_200,
    raw: [agyScreen([""]), agyScreen(["take me"]), agyScreen(["take me"])], result: { accepted: true, cancel: "unknown", inputLine: { rows: ["take me"] } } },
  { title: "a Gemini Cancel presses nothing while another agent's message waits", kind: "agy", keys: [],
    queues: [{ waiting: [...agyWaiting.waiting, { content: "from another agent", sendId: undefined }], popped: [], taken: [] }], screens: [], raw: [agyScreen([""])],
    result: { accepted: true, cancel: "refused", inputLine: NONE } },
);

void test("Clear line presses a Gemini row once more when one Ctrl+U changes nothing", async () => {
  const client = new FakeDaemonClient();
  for (let index = 0; index < 20; index += 1) client.enqueue("agent.get", { result: { agent: { agent: "agy", pane_id: "pane-a", terminal_id: "term-a", agent_session: { kind: "id", value: "session-a" } } } });
  // Before the key, then eleven reads that show no change, before the second key, and after it.
  for (const rows of [...Array.from({ length: 13 }, () => ["left over"]), [""]]) client.enqueue("pane.read", { result: { read: { text: agyScreen(rows, false) } } });
  for (let index = 0; index < 3; index += 1) client.enqueue("pane.send_keys", { result: { type: "ok" } });
  const clock = new FakeClock();
  const world = actionWorld(client, { clock, timer: (callback, delayMs) => {
    const cancel = clock.timer(callback, delayMs);
    if (delayMs === 100) setImmediate(() => { clock.advance(delayMs); clock.runDueTimers(); });
    return cancel;
  } });
  world.executor.receive(actionRequest("pane.keys", { paneId: "pane-a", keys: ["ctrl+u"], expectedTerminalId: "term-a",
    clearLine: { sessionId: "session-a", rows: ["left over"] } }, "clear"), world.link);
  await flushActionWork(4_000);
  assert.deepEqual(successfulResult(world.link), { accepted: true, inputLine: NONE });
  assert.equal(client.calls.filter((call) => call.method === "pane.send_keys" && call.written).length, 2);
});

void test("Gemini Clear Line accepts matching scrolled rows and rejects different rows", async () => {
  for (const [shown, keys] of [[agyScrolledRows, 1], [agyScrolledRows.slice(1), 0]] as const) {
    const client = new FakeDaemonClient();
    const agent = { agent: "agy", pane_id: "pane-a", terminal_id: "term-a", agent_session: { kind: "id", value: "session-a" } };
    for (let read = 0; read < 3; read += 1) client.enqueue("agent.get", { result: { agent } });
    for (const rows of [agyScrolledRows, [""]]) client.enqueue("pane.read", { result: { read: { text: agyScreen(rows, false) } } });
    client.enqueue("pane.send_keys", { result: { type: "ok" } });
    const clock = new FakeClock();
    const world = actionWorld(client, { clock, timer: (callback, delayMs) => {
      const cancel = clock.timer(callback, delayMs);
      if (delayMs === 100) setImmediate(() => { clock.advance(delayMs); clock.runDueTimers(); });
      return cancel;
    } });
    world.executor.receive(actionRequest("pane.keys", { paneId: "pane-a", keys: ["ctrl+u"], expectedTerminalId: "term-a",
      clearLine: { sessionId: "session-a", rows: shown } }, "clear-scrolled"), world.link);
    await flushActionWork(50);
    assert.deepEqual(successfulResult(world.link), { accepted: true, inputLine: keys === 1 ? NONE : { rows: agyScrolledRows } });
    assert.equal(client.calls.filter(call => call.method === "pane.send_keys" && call.written).length, keys);
  }
});

void test("Gemini switch recognizes only a complete plain exit command", async () => {
  const client = new FakeDaemonClient();
  client.enqueue("agent.get", { deferAdmission: true, error: new Error("end fixture action") });
  const world = actionWorld(client);
  world.executor.receive(actionRequest("agent.prompt", { paneId: "pane-a", text: "fixture", delivery: "queue" }, "switch-exit"), world.link);
  await flushActionWork();
  const entry = world.executor["pending"].get("switch-exit")!;
  for (const [rows, matches] of [
    [["/exit"], true], [["\u2191 1 more line", "/exit"], false], [["/exit", "\u2193 1 more line"], false], [[">/exit"], false],
  ] as const) {
    client.enqueue("pane.read", { result: { read: { text: agyScreen(rows, false) } } });
    assert.equal(await world.executor["holdsExitText"](entry, "pane-a", "gemini", Deadline.after(500, world.clock.clock)),
      matches, rows.join("\n"));
  }
  client.calls[0]!.admit();
  await flushActionWork();
});

for (const [title, reply] of [["Cancel never says Not sent once the Up may have gone out", "up"]] as const) {
  void test(title, async () => {
    const client = new FakeDaemonClient();
    for (let index = 0; index < 8; index += 1) client.enqueue("agent.get", claudeHolder("session-a"));
    client.enqueue("pane.read", screenRead([""]));
    client.enqueue("pane.send_keys", { error: new Error(`the reply to ${reply} was lost`) });
    client.enqueue("pane.send_keys", { result: { type: "ok" } });
    class QueueReader extends ListReader {
      public readQueue(): Promise<WaitingQueue> { return Promise.resolve(stillWaiting); }
    }
    const world = actionWorld(client, { reading: { transcripts: { registry: new TranscriptReaderRegistry({ claude: new QueueReader() }), inlineClipBytes: 1_024, replyFrameBytes: 65_536 } } });
    world.executor.receive(actionRequest("pane.keys", { paneId: "pane-a", keys: ["up"], expectedTerminalId: "term-a",
      cancelWaiting: { sessionId: "session-a", sendIds: [SEND] } }, "cancel"), world.link);
    await flushActionWork(200);
    assert.notEqual(replies(world.link)[0]?.outcome, "refused");
    assert.equal(replies(world.link).length, 1);
    assert.doesNotMatch(JSON.stringify(replies(world.link)), /Not sent/u);
  });
}

void test("Cancel answers unknown when the record is unreadable and the pane is gone", async () => {
  const client = new FakeDaemonClient();
  client.enqueue("agent.get", { error: new Error("no agent in that pane") });
  class QueueReader extends ListReader {
    public readQueue(): Promise<WaitingQueue | undefined> { return Promise.resolve(undefined); }
  }
  const world = actionWorld(client, { reading: { transcripts: { registry: new TranscriptReaderRegistry({ claude: new QueueReader() }), inlineClipBytes: 1_024, replyFrameBytes: 65_536 } } });
  world.executor.receive(actionRequest("pane.keys", { paneId: "pane-a", keys: ["up"], expectedTerminalId: "term-a",
    cancelWaiting: { sessionId: "session-a", sendIds: [SEND] } }, "cancel"), world.link);
  await flushActionWork(200);
  assert.deepEqual(successfulResult(world.link), { accepted: true, cancel: "unknown", inputLine: { unread: true } });
});

for (const scenario of cancelCases) {
  void test(scenario.title, async () => {
    const client = new FakeDaemonClient();
    const holder = scenario.kind === undefined ? claudeHolder("session-a")
      : { result: { agent: { agent: "agy", pane_id: "pane-a", terminal_id: "term-a", agent_session: { kind: "id", value: "session-a" } } } };
    for (let index = 0; index < 80; index += 1) client.enqueue("agent.get", holder);
    for (const text of scenario.raw ?? []) client.enqueue("pane.read", { result: { read: { text } } });
    for (const rows of scenario.screens) client.enqueue("pane.read", rows === "no box" ? { result: { read: { text: "no box here" } } } : screenRead(rows));
    // One spare: the fake asks for a script before the check that may stop the key.
    for (let index = 0; index <= scenario.keys.length; index += 1) client.enqueue("pane.send_keys", { result: { type: "ok" } });
    const queues = [scenario.queues[0]!, scenario.beforeKey ?? scenario.queues[0]!, ...scenario.queues.slice(1)];
    class QueueReader extends ListReader {
      public readQueue(): Promise<WaitingQueue> { return Promise.resolve(queues.length > 1 ? queues.shift()! : queues[0]!); }
      public tookBack(_sessionId: string, sendIds: readonly string[]): void { tookBack.push(...sendIds); }
    }
    const tookBack: string[] = [];
    const clock = new FakeClock();
    const world = actionWorld(client, { clock, reading: { transcripts: { registry: new TranscriptReaderRegistry({ claude: scenario.kind === undefined ? new QueueReader() : new ListReader(), gemini: new QueueReader() }), inlineClipBytes: 1_024, replyFrameBytes: 65_536 } },
      timer: (callback, delayMs) => {
        const cancel = clock.timer(callback, delayMs);
        if (delayMs === 100) setImmediate(() => { clock.advance(delayMs); clock.runDueTimers(); });
        return cancel;
      } });
    world.executor.receive(actionRequest("pane.keys", { paneId: "pane-a", keys: ["up"], expectedTerminalId: "term-a",
      cancelWaiting: { sessionId: "session-a", sendIds: scenario.sends ?? [SEND] } }, "cancel", scenario.budgetMs), world.link);
    await flushActionWork(4_000);
    assert.deepEqual(successfulResult(world.link), scenario.result);
    assert.deepEqual(tookBack, scenario.took ?? []);
    if (scenario.maxMs !== undefined) assert.ok(clock.nowMs <= scenario.maxMs, `waited ${String(clock.nowMs)} ms`);
    const keys = client.calls.filter((call) => call.method === "pane.send_keys" && call.written);
    assert.deepEqual(keys.map((call) => (call.params as { keys: string[] }).keys[0]), scenario.keys);
  });
}

const ansiFixture = (name: string): string => readFileSync(new URL(`fixtures/claude-input/${name}.txt`, import.meta.url), "utf8");
const sidecarPromptFixture = (name: string): string => readFileSync(new URL(`../../sidecar/test/fixtures/prompt/${name}.txt`, import.meta.url), "utf8");
const UNCLEAR_SCREEN = "mid-redraw, no box";
const lineCases: readonly Readonly<{
  title: string; screens: readonly string[]; rows?: readonly string[]; reads?: number; kind?: string; sessionKind?: string; lateMs?: number; failed?: true; unmarked?: true; clearable?: false;
}>[] = [
  { title: "a marked prompt is refused over one row of text", screens: [boxScreen(["half a draft"])], rows: ["half a draft"] },
  { title: "a marked prompt is refused over wrapped text", screens: [ansiFixture("input-line-wrapped-ansi")], rows: [
    "[cairn-sender: your-operator id=0123456789abcdef0123456789abcdef]",
    "Write the numbers one to three hundred in words, one per line, without", "tools."] },
  { title: "a marked prompt is refused over a pasted text placeholder", screens: [ansiFixture("input-line-pasted-ansi")], rows: ["[Pasted text #9 +30 lines]"] },
  { title: "a marked prompt is refused over an image marker", screens: [boxScreen(["[Image #1]"])], rows: ["[Image #1]"] },
  { title: "a marked prompt is refused over text during a turn", rows: ["half a typed draft"],
    screens: [ansiFixture("turn-running-ansi").replace(/❯\u00a0.*/u, "❯\u00a0half a typed draft")] },
  { title: "a marked prompt is typed over the queued messages hint", screens: [ansiFixture("input-line-queued-ansi")] },
  { title: "a marked prompt is typed over a grey suggestion", screens: [ansiFixture("input-line-suggestion-ansi")] },
  { title: "a marked prompt reads an unclear screen again", screens: [UNCLEAR_SCREEN, boxScreen(["left over"])], rows: ["left over"], reads: 2 },
  { title: "a marked prompt is typed after a late unclear read", screens: [UNCLEAR_SCREEN], lateMs: 800 },
  { title: "a marked prompt is typed when the read fails", screens: [], failed: true },
  { title: "a marked prompt to another kind is typed unread", screens: [], kind: "pi", reads: 0 },
  { title: "a marked prompt to a mismatched session is typed unread", kind: "codex", sessionKind: "claude", screens: [ansiFixture("codex-0.179.0-twoline-ansi")], reads: 0 },
  { title: "a plain marked Codex prompt sends over an empty box", kind: "codex", screens: [ansiFixture("codex-0.179.0-empty-ansi")] },
  { title: "a plain marked Codex prompt refuses a draft", kind: "codex", screens: [ansiFixture("codex-0.179.0-twoline-ansi")], rows: ["first line draft", "second line draft"], clearable: false },
  { title: "a plain marked Codex prompt sends after an unclear read", kind: "codex", screens: [UNCLEAR_SCREEN], lateMs: 800 },
  { title: "a plain marked Codex prompt sends when the read fails", kind: "codex", screens: [], failed: true },
  { title: "a plain marked Gemini prompt sends over an empty box", kind: "agy", screens: [ansiFixture("agy-1.6.4-empty-ansi")] },
  { title: "a plain marked Gemini prompt refuses a draft", kind: "agy", screens: [ansiFixture("agy-1.6.4-twoline-ansi")], rows: ["first line draft", "second line draft"] },
  { title: "a plain marked Gemini prompt sends after an unclear read", kind: "agy", screens: [UNCLEAR_SCREEN], lateMs: 800 },
  { title: "a plain marked Gemini prompt sends when the read fails", kind: "agy", screens: [], failed: true },
  { title: "an unmarked prompt is typed unread", screens: [], unmarked: true, reads: 0 },
];

function lineClient(lineCase: (typeof lineCases)[number], kind: string, clock: FakeClock): FakeDaemonClient {
  const client = new FakeDaemonClient();
  client.enqueue("agent.get", { result: { agent: { agent: kind, agent_session: { agent: lineCase.sessionKind ?? kind, value: "session-a" }, terminal_id: "term-a", pane_id: "pane-a" } } });
  for (const text of lineCase.screens) {
    client.enqueue("pane.read", { result: { read: { text } }, afterAdmission: () => clock.advance(lineCase.lateMs ?? 0) });
  }
  if (lineCase.failed === true) client.enqueue("pane.read", { error: new Error("SECRET read failed") });
  client.enqueue("agent.prompt", { result: { type: "agent_prompted", agent: {} } });
  return client;
}

for (const lineCase of lineCases) {
  void test(lineCase.title, async () => {
    const clock = new FakeClock();
    const diagnostics: string[] = [];
    const kind = lineCase.kind ?? "claude";
    const client = lineClient(lineCase, kind, clock);
    const world = actionWorld(client, { clock, diagnostics, timer: (callback, delayMs) => {
      const cancel = clock.timer(callback, delayMs);
      if (delayMs === 100) setImmediate(() => { clock.advance(delayMs); clock.runDueTimers(); });
      return cancel;
    } });
    world.executor.receive(actionRequest("agent.prompt",
      { paneId: "pane-a", text: "do the thing", ...(lineCase.unmarked === true ? {} : { inputLineCheck: true }) }, "marked"), world.link);
    await flushActionWork(400);

    const typed = client.calls.filter((call) => call.method === "agent.prompt" && call.written);
    assert.equal(typed.length, lineCase.rows === undefined ? 1 : 0);
    assert.equal(client.calls.filter((call) => call.method === "pane.read").length,
      lineCase.reads ?? Math.max(1, lineCase.screens.length));
    if (lineCase.rows !== undefined) {
      assert.deepEqual(refusalReason(world.link), { code: "prompt-draft-present", inputLine: { rows: lineCase.rows, ...(lineCase.clearable === false ? { clearable: false } : {}) } });
    } else assert.equal(replies(world.link)[0]?.outcome, "ok");
    const checks = diagnostics.filter((line) => line.includes("input-line request="));
    assert.equal(checks.length, lineCase.unmarked === true || kind === "pi" || lineCase.sessionKind !== undefined ? 0 : 1);
    assert.doesNotMatch(checks.join(), /draft|left over|Pasted/u);
  });
}

const AGY_RULE = "─".repeat(40);
void test("a strict notice refuses a draft on the receiver before writing", async () => {
  const muse = [`── Voice input (Alt+V to start) ${"─".repeat(40)}`, "❯", "─".repeat(40), "Muse · model · tokens · Normal"].join("\n");
  for (const [kind, draft, empty] of [
    ["claude", boxScreen(["half a draft"]), boxScreen([""])],
    ["codex", ansiFixture("codex-0.179.0-twoline-ansi"), ansiFixture("codex-0.179.0-empty-ansi")],
    ["agy", ansiFixture("agy-1.6.4-twoline-ansi"), ansiFixture("agy-1.6.4-empty-ansi")],
    ["muse", muse.replace("❯", "❯ half a draft"), muse],
  ] as const) {
    for (const [outcome, screen] of [["refused", draft], ["ok", empty]] as const) {
      const client = lineClient({ title: kind, screens: [screen] }, kind, new FakeClock());
      const world = actionWorld(client);
      world.executor.receive(actionRequest("agent.prompt",
        { paneId: "pane-a", text: "notice", requireEmptyInputLine: true }, "guarded"), world.link);
      await flushActionWork(400);
      assert.equal(replies(world.link)[0]?.outcome, outcome, kind);
      assert.equal(client.calls.filter(call => call.method === "agent.prompt" && call.written).length, outcome === "ok" ? 1 : 0, kind);
    }
  }
});

for (const [name, text, code] of [
  ["a question", "Requesting permission for:\n   ping\nRun this command?\n> 1. Yes, run command\n  4. No, cancel", "prompt-menu-open"],
  ["typed text", `  done\n${AGY_RULE}\n> half a draft\n${AGY_RULE}\n? for shortcuts`, "prompt-draft-present"],
] as const) {
  void test(`a guarded prompt types nothing into agy over ${name}`, async () => {
    const client = lineClient({ title: name, screens: [text] }, "agy", new FakeClock());
    // The composer guard, the line check and the strict read each ask which agent is there.
    for (let ask = 0; ask < 2; ask += 1) client.enqueue("agent.get", { result: { agent: { agent: "agy",
      agent_session: { agent: "agy", value: "session-a" }, terminal_id: "term-a", pane_id: "pane-a" } } });
    const world = actionWorld(client);
    world.executor.receive(actionRequest("agent.prompt",
      { paneId: "pane-a", text: "wrap up", inputLineCheck: true, composerGuard: true }, "marked"), world.link);
    await flushActionWork(400);
    assert.equal(client.calls.filter((call) => call.method === "agent.prompt" && call.written).length, 0);
    assert.equal((refusalReason(world.link) as { code?: string } | undefined)?.code, code);
  });
}

void test("a guarded prompt types nothing into agy when the next read of the agent fails", async () => {
  const client = lineClient({ title: "failed read", screens: [`  done\n${AGY_RULE}\n>\n${AGY_RULE}\n? for shortcuts`] }, "agy", new FakeClock());
  client.enqueue("agent.get", { error: new Error("read failed") });
  const world = actionWorld(client);
  world.executor.receive(actionRequest("agent.prompt",
    { paneId: "pane-a", text: "wrap up", inputLineCheck: true, composerGuard: true }, "marked"), world.link);
  await flushActionWork(400);
  assert.equal(client.calls.filter((call) => call.method === "agent.prompt" && call.written).length, 0);
  assert.equal(replies(world.link)[0]?.outcome, "refused");
});

void test("a marked session command shows the rows ahead of a busy agent", async () => {
  const client = new FakeDaemonClient();
  client.enqueue("agent.get", { result: { agent: { agent: "claude", agent_status: "working",
    agent_session: { agent: "claude", value: "session-a" }, terminal_id: "term-a", pane_id: "pane-a" } } });
  client.enqueue("pane.read", { result: { read: { text: boxScreen(["half a draft"]) } } });
  client.enqueue("agent.prompt", { result: { type: "agent_prompted", agent: {} } });
  const diagnostics: string[] = [];
  const world = actionWorld(client, { diagnostics, commands: { commandProof: { mark: () => Promise.resolve(0), read: () => Promise.resolve(undefined), compact: () => Promise.resolve({ state: "pending" }) } } });

  world.executor.receive(actionRequest("agent.prompt", { paneId: "pane-a", text: "/model", inputLineCheck: true,
    expectedAgent: { sessionId: "session-a", terminalId: "term-a" },
    requireIdleEmpty: { claudeSessionId: "session-a", sessionCommand: true } }, "marked-command"), world.link);
  await flushActionWork(100);

  assert.deepEqual(refusalReason(world.link), { code: "prompt-draft-present", inputLine: { rows: ["half a draft"] } });
  assert.equal(client.calls.filter((call) => call.method === "agent.prompt" && call.written).length, 0);
  const checks = diagnostics.filter((line) => line.includes("input-line request="));
  assert.equal(checks.length, 1);
  assert.doesNotMatch(checks.join(), /draft/u);
});

function asking(world: ActionWorld, signal: AbortSignal) {
  return async (action: ConnectorActionRequestFrame["action"], payload: unknown) => {
    const before = replies(world.link).length;
    world.executor.receive(actionRequest(action, payload, `ask-${before}`), world.link);
    await until(() => replies(world.link).length > before, signal);
    return replies(world.link)[before];
  };
}

void test("a machine that doesn't carry the gateways reads and changes no store of them, and still stores its own key", async (context) => {
  const reached: string[] = [];
  const port = (name: string, result: unknown) => () => { reached.push(name); return Promise.resolve(result as never); };
  const world = actionWorld(new FakeDaemonClient(), { accounts: {
    gatewaysClosed: () => true,
    providerAccounts: { codex: { list: port("list", {}), write: port("write", {}), signIn: port("sign-in", {}) },
      gemini: { list: port("google-list", {}), usage: port("usage", {}), write: port("google-write", {}), signIn: port("google-sign-in", {}) } },
    providerEndpoints: { list: port("endpoints-list", {}), write: port("endpoints-write", {}) },
    providerKeys: { codex: { list: port("keys-list", {}), add: port("keys-add", {}), remove: port("keys-remove", {}) } },
    gatewayKeys: { stop: () => Promise.resolve(), serves: () => true, keyReport: () => ({ state: "missing" }), issue: port("issue", { kind: "ok", value: "made-up" }),
      store: port("store", "a".repeat(64)), reconcile: port("reconcile", { kind: "ok", value: {} }) },
  } });
  const ask = asking(world, context.signal);
  // The host reads each reply with this parser, and closes the connection on one it can't read.
  const read = (reply: unknown) => parseConnectorFrame(JSON.stringify(reply));
  for (const [action, payload] of [["balancer.accounts", { balancer: "codex", op: "list" }], ["balancer.accounts", { balancer: "gemini", op: "usage" }],
    ["balancer.gatewayEndpoints", { balancer: "endpoints", op: "list" }], ["balancer.providerKeys", { balancer: "codex", op: "list" }]] as const) {
    assert.partialDeepStrictEqual(read(await ask(action, payload)), { outcome: "ok", result: { status: "unavailable", reason: "container-stopped" } });
  }
  assert.partialDeepStrictEqual(read(await ask("gateway.key.issue", { nodeId: "alpha" })), { outcome: "refused" });
  assert.partialDeepStrictEqual(await ask("gateway.key.store", { key: "made-up-key" }), { outcome: "ok" });
  assert.deepEqual(reached, ["store"]);
});

void test("agent.prompt delivery sends bracketed paste, measured keys, and checks pre-type, pre-key, and post-key screens across all six ways", async () => {
  const RULE = "─".repeat(60);
  const geminiHome = mkdtempSync(join(tmpdir(), "cairn-gemini-home-"));
  writeFileSync(join(geminiHome, "settings.json"), JSON.stringify({ colorScheme: "dark" }), "utf8");
  const claudeEmpty = ansiFixture("idle-suggestion-ansi");
  const coloredRule = `\u001b[0m\u001b[38;2;136;136;136m${RULE}`;
  const codexEmpty = [RULE, " \u001b[1m›\u001b[0m \u001b[2mAsk Codex to do anything\u001b[0m", RULE].join("\n");
  const geminiEmpty = [RULE, " \u001b[38;2;138;180;248m>\u001b[0m", RULE].join("\n");
  const multiline = "/slashLead\r\nline2\tcol2\n!bangEnd\u001b[201~spoof";
  const draftLines = ["/slashLead", "  line2\tcol2", "  !bangEnd[201~spoof"];

  try {
    for (const scenario of [
      { kind: "claude", delivery: "now" as const, expectedKeys: ["ctrl+x", "ctrl+s"], emptyScreen: claudeEmpty, draftScreen: [coloredRule, `❯\u00a0${draftLines[0]}`, ...draftLines.slice(1), coloredRule].join("\n") },
      { kind: "claude", delivery: "queue" as const, expectedKeys: ["ctrl+x", "enter"], emptyScreen: claudeEmpty, draftScreen: [coloredRule, `❯\u00a0${draftLines[0]}`, ...draftLines.slice(1), coloredRule].join("\n") },
      { kind: "codex", delivery: "now" as const, expectedKeys: ["right", "enter"], emptyScreen: codexEmpty, draftScreen: [RULE, ` \u001b[1m›\u001b[0m ${draftLines[0]}`, ...draftLines.slice(1), RULE].join("\n") },
      { kind: "codex", delivery: "now" as const, platform: "darwin" as const, expectedKeys: ["enter"], emptyScreen: codexEmpty, draftScreen: [RULE, ` \u001b[1m›\u001b[0m ${draftLines[0]}`, ...draftLines.slice(1), RULE].join("\n") },
      { kind: "codex", delivery: "queue" as const, expectedKeys: ["tab"], emptyScreen: codexEmpty, draftScreen: [RULE, ` \u001b[1m›\u001b[0m ${draftLines[0]}`, ...draftLines.slice(1), RULE].join("\n") },
      { kind: "agy", delivery: "now" as const, expectedKeys: ["alt+m"], emptyScreen: geminiEmpty, draftScreen: [RULE, ` > ${draftLines[0]}`, ...draftLines.slice(1), RULE].join("\n") },
      { kind: "agy", delivery: "queue" as const, expectedKeys: ["enter"], emptyScreen: geminiEmpty, draftScreen: [RULE, ` > ${draftLines[0]}`, ...draftLines.slice(1), RULE].join("\n") },
    ]) {
      const client = new FakeDaemonClient();
      const agent = { agent: scenario.kind, agent_status: "working",
        agent_session: { agent: scenario.kind, value: "session-a" }, terminal_id: "term-a", pane_id: "pane-a" };
      client.enqueue("agent.get", { result: { agent } });
      if (scenario.kind === "agy") {
        client.enqueue("pane.process_info", { result: { process_info: {
          foreground_process_group_id: 1,
          foreground_processes: [{ pid: 1, cwd: geminiHome, argv: ["agy.exe"] }],
        } } });
      }
      client.enqueue("agent.get", { result: { agent } });
      client.enqueue("pane.read", { result: { read: { text: scenario.emptyScreen } } });
      client.enqueue("pane.send_text", { result: { type: "ok" } });
      client.enqueue("agent.get", { result: { agent } });
      client.enqueue("pane.read", { result: { read: { text: scenario.draftScreen } } });
      // Test contract corrected because: CAI-7400 Point 1 runs a final pre-key check in beforeWrite of pane.send_keys.
      client.enqueue("agent.get", { result: { agent } });
      client.enqueue("pane.read", { result: { read: { text: scenario.draftScreen } } });
      client.enqueue("pane.send_keys", { result: { type: "ok" } });
      client.enqueue("agent.get", { result: { agent } });
      client.enqueue("pane.read", { result: { read: { text: scenario.emptyScreen } } });

      const clock = new FakeClock();
      const world = actionWorld(client, {
        clock,
        platform: "platform" in scenario ? scenario.platform : "win32",
        geminiHome,
        timer: (callback, delayMs) => {
          const cancel = clock.timer(callback, delayMs);
          if (delayMs <= 2_000) setImmediate(() => { clock.advance(delayMs); clock.runDueTimers(); });
          return cancel;
        },
      });
      world.executor.receive(actionRequest("agent.prompt", {
        paneId: "pane-a",
        text: multiline,
        delivery: scenario.delivery,
      }, `delivery-${scenario.kind}-${scenario.delivery}-${"platform" in scenario ? scenario.platform : "win32"}`), world.link);
      while (replies(world.link).length === 0) await new Promise(setImmediate);
      assert.equal(replies(world.link)[0]?.outcome, "ok", `${scenario.kind} ${scenario.delivery}`);
      assert.equal((successfulResult(world.link) as { submission?: string }).submission, "confirmed");
      const sentTexts = client.calls.filter((call) => call.method === "pane.send_text" && call.written);
      const sentKeys = client.calls.filter((call) => call.method === "pane.send_keys" && call.written);
      assert.deepEqual(sentTexts.map((call) => call.params.text), [wrapBracketedPaste(multiline)]);
      assert.deepEqual(sentKeys.map((call) => call.params.keys), [scenario.expectedKeys]);
      const reads = client.calls.filter((call) => call.method === "pane.read");
      assert.equal(reads.length, 4, "pre-type, draft-wait, beforeWrite pre-key, and post-key pane.read must all run");
    }
  } finally {
    rmSync(geminiHome, { recursive: true, force: true });
  }
});

void test("Windows Codex delivery flushes the paste before Enter if the turn ends and refuses to append behind a held send", async (context) => {
  const rule = "─".repeat(60);
  const screen = (body: string) => [rule, `\u001b[1m›\u001b[0m ${body}`, rule].join("\n");
  const empty = screen("\u001b[2mAsk Codex to do anything\u001b[0m");
  const text = "first message";
  const draft = screen(text);
  const agent = { agent: "codex", agent_status: "working", agent_session: { agent: "codex", value: "session-a" },
    terminal_id: "term-a", pane_id: "pane-a" };
  for (const scenario of ["turn ends before key", "held then plain", "held then image"] as const) {
    const client = new FakeDaemonClient();
    const addRead = (visible: string, occupant = agent) => {
      client.enqueue("agent.get", { result: { agent: occupant } });
      client.enqueue("pane.read", { result: { read: { text: visible } } });
    };
    const atRest = scenario === "turn ends before key";
    client.enqueue("agent.get", { result: { agent } });
    addRead(empty);
    client.enqueue("pane.send_text", { result: { type: "ok" } });
    addRead(draft);
    addRead(draft, atRest ? { ...agent, agent_status: "done" } : agent);
    client.enqueue("pane.send_keys", { result: { type: "ok" } });
    for (const visible of atRest ? [empty] : [draft, draft, draft]) addRead(visible);
    const clock = new FakeClock();
    const world = actionWorld(client, { clock, platform: "win32",
      attachments: { promptAttachments: { write: () => Promise.resolve(["C:\\tmp\\image.png"]),
        remove: () => Promise.resolve(), forgetPane: () => Promise.resolve() } },
      timer: (callback, delayMs) => {
        const cancel = clock.timer(callback, delayMs);
        if (delayMs <= 2_000) setImmediate(() => { clock.advance(delayMs); clock.runDueTimers(); });
        return cancel;
      },
    });
    const send = asking(world, context.signal);
    assert.partialDeepStrictEqual(await send("agent.prompt", { paneId: "pane-a", text, delivery: "queue" }),
      { outcome: "ok", result: { submission: atRest ? "confirmed" : "held" } });
    if (!atRest) {
      if (scenario === "held then image") client.enqueue("agent.get", { result: { agent } });
      addRead(draft);
      client.enqueue("agent.prompt", { result: { type: "agent_prompted", agent } });
      assert.partialDeepStrictEqual(await send("agent.prompt", { paneId: "pane-a", text: "next message",
        ...(scenario === "held then image" ? { attachments: [{ data: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString("base64") }] } : {}),
      }), { outcome: "refused", reason: { code: "prompt-draft-present" } });
    }
    assert.deepEqual(client.calls.filter(call => call.written && call.method === "pane.send_keys").map(call => call.params.keys),
      atRest ? [["right", "enter"]] : [["tab"]]);
    assert.deepEqual(client.calls.filter(call => call.written && ["pane.send_text", "agent.prompt"].includes(call.method))
      .map(call => call.params.text), [wrapBracketedPaste(text)]);
  }
});

void test("Windows Codex sends an image with the checked key path and recognizes a partial paste before and after the key", async (context) => {
  const rule = "─".repeat(60);
  const screen = (body: string) => [rule, `\u001b[1m›\u001b[0m ${body}`, rule].join("\n");
  const empty = screen("\u001b[2mAsk Codex to do anything\u001b[0m");
  const agent = { agent: "codex", agent_status: "working", agent_session: { agent: "codex", value: "session-a" },
    terminal_id: "term-a", pane_id: "pane-a" };
  const path = "C:\\tmp\\image.png";
  const prefix = "example ".repeat(140);
  const caption = prefix + "caption";
  const delivered = `${caption}\n\nAttached image: ${path}`;
  const partial = screen(`[Pasted Content ${prefix.length} chars]caption\n  Attached image: ${path}`);
  const client = new FakeDaemonClient();
  const readAgent = () => client.enqueue("agent.get", { result: { agent } });
  const addRead = (visible: string) => {
    readAgent();
    client.enqueue("pane.read", { result: { read: { text: visible } } });
  };
  readAgent();
  readAgent();
  client.enqueue("pane.send_text", { result: { type: "ok" } });
  addRead(empty);
  addRead(partial);
  addRead(partial);
  client.enqueue("pane.send_keys", { result: { type: "ok" } });
  for (const visible of [partial, partial, partial]) addRead(visible);
  const clock = new FakeClock();
  const world = actionWorld(client, { clock, platform: "win32",
    attachments: { promptAttachments: { write: () => Promise.resolve([path]),
      remove: () => Promise.resolve(), forgetPane: () => Promise.resolve() } },
    timer: (callback, delayMs) => {
      const cancel = clock.timer(callback, delayMs);
      if (delayMs <= 2_000) setImmediate(() => { clock.advance(delayMs); clock.runDueTimers(); });
      return cancel;
    },
  });
  const send = asking(world, context.signal);
  const result = await send("agent.prompt", { paneId: "pane-a", text: caption, delivery: "now",
    attachments: [{ data: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString("base64") }] });
  assert.deepEqual(client.calls.slice(0, 5).map(call => call.method),
    ["agent.get", "agent.get", "pane.send_text", "agent.get", "pane.read"]);
  assert.deepEqual(client.calls.filter(call => call.written && call.method === "pane.send_text").map(call => call.params.text),
    [wrapBracketedPaste(delivered)]);
  assert.deepEqual(client.calls.filter(call => call.written && call.method === "pane.send_keys").map(call => call.params.keys),
    [["right", "enter"]]);
  assert.partialDeepStrictEqual(result, { outcome: "ok", result: { submission: "held", attachmentPaths: [path] } });

  readAgent();
  readAgent();
  client.enqueue("pane.send_text", { result: { type: "ok" } });
  addRead(empty);
  addRead(partial);
  addRead(partial);
  client.enqueue("pane.send_keys", { result: { type: "ok" } });
  addRead(empty);
  assert.partialDeepStrictEqual(await send("agent.prompt", { paneId: "pane-a", text: caption, delivery: "queue",
    attachments: [{ data: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString("base64") }] }),
  { outcome: "ok", result: { submission: "confirmed", attachmentPaths: [path] } });
  assert.deepEqual(client.calls.filter(call => call.written && call.method === "pane.send_keys").map(call => call.params.keys),
    [["right", "enter"], ["tab"]]);
});

void test("Windows Codex checks the composer again before releasing a held draft", async (context) => {
  const rule = "─".repeat(60);
  const screen = (body: string) => [rule, `\u001b[1m›\u001b[0m ${body}`, rule].join("\n");
  const empty = screen("\u001b[2mAsk Codex to do anything\u001b[0m");
  const draft = screen("first message");
  const agent = { agent: "codex", agent_status: "working", agent_session: { agent: "codex", value: "session-a" },
    terminal_id: "term-a", pane_id: "pane-a" };
  for (const scenario of [
    { name: "an unclear frame followed by an empty composer releases the guard", screen: empty },
    { name: "an unclear frame followed by a draft refuses the follow-up", screen: draft, refusal: "prompt-draft-present" },
    { name: "an unclear frame followed by a menu refuses the follow-up",
      screen: sidecarPromptFixture("codex-windows-approval-ansi"), refusal: "prompt-menu-open" },
    { name: "an unclear frame followed by a failed read refuses the follow-up",
      error: new Error("screen read failed"), refusal: "prompt-pane-unread" },
  ] as const) {
    const client = new FakeDaemonClient();
    const readAgent = () => client.enqueue("agent.get", { result: { agent } });
    const addRead = (visible: string) => {
      readAgent();
      client.enqueue("pane.read", { result: { read: { text: visible } } });
    };
    readAgent();
    addRead(empty);
    client.enqueue("pane.send_text", { result: { type: "ok" } });
    addRead(draft);
    addRead(draft);
    client.enqueue("pane.send_keys", { result: { type: "ok" } });
    for (const visible of [draft, draft, draft]) addRead(visible);
    addRead("mid-redraw");
    const settledRead = "error" in scenario ? { error: scenario.error } : { result: { read: { text: scenario.screen } } };
    client.enqueue("pane.read", settledRead);
    client.enqueue("agent.prompt", { result: { type: "agent_prompted", agent } });
    client.enqueue("agent.prompt", { result: { type: "agent_prompted", agent } });
    const clock = new FakeClock();
    const world = actionWorld(client, { clock, platform: "win32", timer: (callback, delayMs) => {
      const cancel = clock.timer(callback, delayMs);
      if (delayMs <= 2_000) setImmediate(() => { clock.advance(delayMs); clock.runDueTimers(); });
      return cancel;
    } });
    const send = asking(world, context.signal);
    assert.partialDeepStrictEqual(await send("agent.prompt", { paneId: "pane-a", text: "first message", delivery: "queue" }),
      { outcome: "ok", result: { submission: "held" } });
    const before = client.calls.length;
    const result = await send("agent.prompt", { paneId: "pane-a", text: "next message" });
    if ("refusal" in scenario) {
      assert.partialDeepStrictEqual(result, { outcome: "refused", reason: { code: scenario.refusal } }, scenario.name);
    } else {
      assert.partialDeepStrictEqual(result, { outcome: "ok" }, scenario.name);
      assert.partialDeepStrictEqual(await send("agent.prompt", { paneId: "pane-a", text: "another message" }), { outcome: "ok" });
    }
    const followUpCalls = client.calls.slice(before);
    assert.equal(followUpCalls.filter(call => call.method === "pane.read").length, 2, scenario.name);
    assert.equal(followUpCalls.filter(call => call.method === "agent.prompt" && call.written).length, "refusal" in scenario ? 0 : 2);
  }
});

void test("Rule A refuses captured permission screens, blocked status, failed reads, and unclear screens with nothing typed", async () => {
  type PermissionCase = Readonly<{
    name: string;
    kind: "claude" | "agy" | "codex";
    code: string;
    screen?: string;
    lateMs?: number;
    readError?: Error;
    status?: string;
  }>;
  const permissionCases: readonly PermissionCase[] = [
    { name: "claude-permission", kind: "claude", screen: ansiFixture("bash-permission-prompt"), code: "prompt-menu-open" },
    { name: "agy-permission", kind: "agy", screen: sidecarPromptFixture("agy-1.5.27-approval-plain"), code: "prompt-menu-open" },
    { name: "codex-permission", kind: "codex", screen: sidecarPromptFixture("codex-windows-approval-ansi"), code: "prompt-menu-open" },
    { name: "unclear-screen", kind: "codex", screen: "mid-redraw, no box", code: "prompt-composer-unconfirmed" },
    { name: "late-unclear", kind: "claude", screen: "mid-redraw, no box", lateMs: 800, code: "prompt-composer-unconfirmed" },
    { name: "failed-read", kind: "claude", readError: new Error("pane.read failed"), code: "prompt-pane-unread" },
    { name: "blocked-status", kind: "agy", status: "blocked", code: "daemon-refused" },
  ];

  const geminiHome = mkdtempSync(join(tmpdir(), "cairn-gemini-rule-a-"));
  try {
    for (const scenario of permissionCases) {
      const clock = new FakeClock();
      const client = new FakeDaemonClient();
      const agent = {
        agent: scenario.kind,
        agent_status: scenario.status ?? "working",
        agent_session: { agent: scenario.kind, value: "session-a" },
        terminal_id: "term-a",
        pane_id: "pane-a",
      };
      client.enqueue("agent.get", { result: { agent } });
      if (scenario.kind === "agy" && scenario.status === undefined) {
        client.enqueue("pane.send_text", { result: { type: "ok" } });
        client.enqueue("pane.process_info", { result: { process_info: {
          foreground_process_group_id: 1,
          foreground_processes: [{ pid: 1, cwd: geminiHome, argv: ["agy.exe"] }],
        } } });
      }
      client.enqueue("agent.get", { result: { agent } });
      if (scenario.readError !== undefined) {
        client.enqueue("pane.read", { error: scenario.readError });
      } else if (scenario.screen !== undefined) {
        const lateMs = scenario.lateMs;
        for (let read = 0; read < 12; read += 1) {
          client.enqueue("pane.read", {
            result: { read: { text: scenario.screen } },
            ...(lateMs === undefined ? {} : { afterAdmission: () => clock.advance(lateMs) }),
          });
        }
      }
      const world = actionWorld(client, {
        clock,
        platform: "win32",
        geminiHome,
        timer: (callback, delayMs) => {
          const cancel = clock.timer(callback, delayMs);
          if (delayMs <= 2_000) setImmediate(() => { clock.advance(delayMs); clock.runDueTimers(); });
          return cancel;
        },
      });
      world.executor.receive(actionRequest("agent.prompt", {
        paneId: "pane-a", text: "must not approve", delivery: "queue",
      }, scenario.name), world.link);
      while (replies(world.link).length === 0) await new Promise(setImmediate);
      assert.equal((refusalReason(world.link) as { code?: string } | undefined)?.code, scenario.code, scenario.name);
      assert.equal(client.calls.filter((call) => call.method === "pane.send_text" && call.written).length, 0, scenario.name);
      assert.equal(client.calls.filter((call) => call.method === "pane.send_keys" && call.written).length, 0, scenario.name);
    }
  } finally {
    rmSync(geminiHome, { recursive: true, force: true });
  }
});

void test("Rule A pre-key holds without sending key on blocked status, permission screen, occupant swap, or missing draft", async () => {
  const RULE = "─".repeat(60);
  const codexEmpty = [RULE, " \u001b[1m›\u001b[0m \u001b[2mAsk Codex to do anything\u001b[0m", RULE].join("\n");
  const claudeEmpty = [RULE, "❯\u00a0", RULE].join("\n");
  const claudeAgent = { agent: "claude", agent_status: "working", agent_session: { agent: "claude", value: "session-a" }, terminal_id: "term-a", pane_id: "pane-a" };
  const codexAgent = { agent: "codex", agent_status: "working", agent_session: { agent: "codex", value: "session-a" }, terminal_id: "term-a", pane_id: "pane-a" };

  // 1. Codex queue leaving draft held NEVER sends Enter fallback (idle or working)
  const idleCodexClient = new FakeDaemonClient();
  const codexDraft = [RULE, " \u001b[1m›\u001b[0m queue me", RULE].join("\n");
  idleCodexClient.enqueue("agent.get", { result: { agent: codexAgent } });
  idleCodexClient.enqueue("agent.get", { result: { agent: codexAgent } });
  idleCodexClient.enqueue("pane.read", { result: { read: { text: codexEmpty } } });
  idleCodexClient.enqueue("pane.send_text", { result: { type: "ok" } });
  idleCodexClient.enqueue("agent.get", { result: { agent: codexAgent } });
  idleCodexClient.enqueue("pane.read", { result: { read: { text: codexDraft } } });
  idleCodexClient.enqueue("agent.get", { result: { agent: codexAgent } });
  idleCodexClient.enqueue("pane.read", { result: { read: { text: codexDraft } } });
  idleCodexClient.enqueue("pane.send_keys", { result: { type: "ok" } });
  for (let count = 0; count < 3; count += 1) {
    idleCodexClient.enqueue("agent.get", { result: { agent: codexAgent } });
    idleCodexClient.enqueue("pane.read", { result: { read: { text: codexDraft } } });
  }
  const idleClock = new FakeClock();
  const idleWorld = actionWorld(idleCodexClient, { clock: idleClock, platform: "win32", timer: (callback, delayMs) => {
    const cancel = idleClock.timer(callback, delayMs);
    if (delayMs <= 2_000) setImmediate(() => { idleClock.advance(delayMs); idleClock.runDueTimers(); });
    return cancel;
  } });
  idleWorld.executor.receive(actionRequest("agent.prompt", { paneId: "pane-a", text: "queue me", delivery: "queue" }, "codex-no-enter"), idleWorld.link);
  while (replies(idleWorld.link).length === 0) await new Promise(setImmediate);
  assert.deepEqual(idleCodexClient.calls.filter((call) => call.method === "pane.send_keys" && call.written).map((call) => call.params.keys), [["tab"]]);
  assert.equal((successfulResult(idleWorld.link) as { submission?: string }).submission, "held");

  // 2. Pre-key agent becomes blocked, occupant switches, or permission prompt appears -> 0 keys, held
  for (const preKeyCase of [
    { name: "pre-key-blocked-status", preKeyAgent: { ...claudeAgent, agent_status: "blocked" }, preKeyScreen: claudeEmpty },
    { name: "pre-key-permission-screen", preKeyAgent: claudeAgent, preKeyScreen: ansiFixture("bash-permission-prompt") },
    { name: "pre-key-occupant-changed", preKeyAgent: { ...claudeAgent, agent_session: { agent: "claude", value: "session-other" } }, preKeyScreen: claudeEmpty },
  ]) {
    const client = new FakeDaemonClient();
    client.enqueue("agent.get", { result: { agent: claudeAgent } });
    client.enqueue("agent.get", { result: { agent: claudeAgent } });
    client.enqueue("pane.read", { result: { read: { text: claudeEmpty } } });
    client.enqueue("pane.send_text", { result: { type: "ok" } });
    client.enqueue("agent.get", { result: { agent: preKeyCase.preKeyAgent } });
    client.enqueue("pane.read", { result: { read: { text: preKeyCase.preKeyScreen } } });
    const world = actionWorld(client, { platform: "win32" });
    world.executor.receive(actionRequest("agent.prompt", { paneId: "pane-a", text: "still here", delivery: "now" }, preKeyCase.name), world.link);
    while (replies(world.link).length === 0) await new Promise(setImmediate);
    assert.equal(replies(world.link)[0]?.outcome, "ok", preKeyCase.name);
    assert.equal((successfulResult(world.link) as { submission?: string }).submission, "held", preKeyCase.name);
    assert.equal(client.calls.filter((call) => call.method === "pane.send_keys" && call.written).length, 0, preKeyCase.name);
  }

  // 3. Claude 5k paste waits past 2s for Codex and skips Tab if unseen before deadline
  const fiveK = `${"a".repeat(4980)}\nEND5K`;
  const codexWaitClient = new FakeDaemonClient();
  codexWaitClient.enqueue("agent.get", { result: { agent: codexAgent } });
  codexWaitClient.enqueue("agent.get", { result: { agent: codexAgent } });
  codexWaitClient.enqueue("pane.read", { result: { read: { text: codexEmpty } } });
  codexWaitClient.enqueue("pane.send_text", { result: { type: "ok" } });
  codexWaitClient.enqueue("agent.get", { result: { agent: codexAgent } });
  for (let count = 0; count < 25; count += 1) {
    codexWaitClient.enqueue("pane.read", { result: { read: { text: [RULE, " \u001b[1m›\u001b[0m aaaa", RULE].join("\n") } } });
  }
  codexWaitClient.enqueue("pane.read", { result: { read: { text: [RULE, " \u001b[1m›\u001b[0m [Pasted Content 4986 chars]", RULE].join("\n") } } });
  codexWaitClient.enqueue("agent.get", { result: { agent: codexAgent } });
  codexWaitClient.enqueue("pane.read", { result: { read: { text: [RULE, " \u001b[1m›\u001b[0m [Pasted Content 4986 chars]", RULE].join("\n") } } });
  codexWaitClient.enqueue("pane.send_keys", { result: { type: "ok" } });
  codexWaitClient.enqueue("agent.get", { result: { agent: codexAgent } });
  codexWaitClient.enqueue("pane.read", { result: { read: { text: codexEmpty } } });
  const waitClock = new FakeClock();
  const waitWorld = actionWorld(codexWaitClient, { maxBudgetMilliseconds: 30_000, clock: waitClock, platform: "win32", timer: (callback, delayMs) => {
    const cancel = waitClock.timer(callback, delayMs);
    if (delayMs <= 2_000) setImmediate(() => { waitClock.advance(delayMs); waitClock.runDueTimers(); });
    return cancel;
  } });
  waitWorld.executor.receive(actionRequest("agent.prompt", { paneId: "pane-a", text: fiveK, delivery: "queue" }, "codex-5k", 30_000), waitWorld.link);
  while (replies(waitWorld.link).length === 0) await new Promise(setImmediate);
  assert.equal(replies(waitWorld.link)[0]?.outcome, "ok");
  assert.equal((successfulResult(waitWorld.link) as { submission?: string }).submission, "confirmed");
  assert.deepEqual(codexWaitClient.calls.filter((call) => call.method === "pane.send_keys" && call.written).map((call) => call.params.keys), [["tab"]]);

  const codexTimeoutClient = new FakeDaemonClient();
  codexTimeoutClient.enqueue("agent.get", { result: { agent: codexAgent } });
  codexTimeoutClient.enqueue("agent.get", { result: { agent: codexAgent } });
  codexTimeoutClient.enqueue("pane.read", { result: { read: { text: codexEmpty } } });
  codexTimeoutClient.enqueue("pane.send_text", { result: { type: "ok" } });
  codexTimeoutClient.enqueue("agent.get", { result: { agent: codexAgent } });
  for (let count = 0; count < 40; count += 1) {
    codexTimeoutClient.enqueue("pane.read", { result: { read: { text: [RULE, " \u001b[1m›\u001b[0m other text", RULE].join("\n") } } });
  }
  const timeoutClock = new FakeClock();
  const timeoutWorld = actionWorld(codexTimeoutClient, { clock: timeoutClock, platform: "win32", timer: (callback, delayMs) => {
    const cancel = timeoutClock.timer(callback, delayMs);
    if (delayMs <= 2_000) setImmediate(() => { timeoutClock.advance(delayMs); timeoutClock.runDueTimers(); });
    return cancel;
  } });
  timeoutWorld.executor.receive(actionRequest("agent.prompt", { paneId: "pane-a", text: "never seen", delivery: "queue" }, "codex-timeout", 5_000), timeoutWorld.link);
  while (replies(timeoutWorld.link).length === 0) await new Promise(setImmediate);
  assert.equal(replies(timeoutWorld.link)[0]?.outcome, "ok");
  assert.equal((successfulResult(timeoutWorld.link) as { submission?: string }).submission, "held");
  assert.equal(codexTimeoutClient.calls.filter((call) => call.method === "pane.send_keys" && call.written).length, 0);
});

void test("delivery re-verifies agent after staging images and holds without key when pre-key is blocked", async () => {
  const RULE = "─".repeat(60);
  const claudeEmpty = [RULE, "❯\u00a0", RULE].join("\n");
  const claudeAgent = { agent: "claude", agent_status: "working", agent_session: { agent: "claude", value: "session-a" }, terminal_id: "term-a", pane_id: "pane-a" };

  // 1. Agent switches after writePromptImages -> nothing is typed and images are removed
  const removedPaths: string[] = [];
  const switchedClient = new FakeDaemonClient();
  switchedClient.enqueue("agent.get", { result: { agent: claudeAgent } });
  switchedClient.enqueue("agent.get", { result: { agent: { agent: "codex", agent_status: "working", agent_session: { agent: "codex", value: "session-b" }, terminal_id: "term-b", pane_id: "pane-a" } } });
  const switchedWorld = actionWorld(switchedClient, {
    platform: "win32",
    attachments: { promptAttachments: { write: () => Promise.resolve(["C:\\tmp\\img1.png"]), remove: (paths) => { removedPaths.push(...paths); return Promise.resolve(); }, forgetPane: () => Promise.resolve() } },
  });
  switchedWorld.executor.receive(actionRequest("agent.prompt", {
    paneId: "pane-a", text: "look",
    attachments: [{ data: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString("base64") }],
    delivery: "queue",
  }, "switched-post-image"), switchedWorld.link);
  while (replies(switchedWorld.link).length === 0) await new Promise(setImmediate);
  assert.equal((refusalReason(switchedWorld.link) as { code?: string } | undefined)?.code, "not-found");
  assert.deepEqual(removedPaths, ["C:\\tmp\\img1.png"]);
  assert.equal(switchedClient.calls.filter((call) => call.method === "pane.send_text" && call.written).length, 0);

  // 2. Pre-key photo blocked refuses key and holds draft
  const photoBlockedClient = new FakeDaemonClient();
  photoBlockedClient.enqueue("agent.get", { result: { agent: claudeAgent } });
  photoBlockedClient.enqueue("agent.get", { result: { agent: claudeAgent } });
  photoBlockedClient.enqueue("agent.get", { result: { agent: claudeAgent } });
  photoBlockedClient.enqueue("pane.read", { result: { read: { text: claudeEmpty } } });
  photoBlockedClient.enqueue("pane.send_text", { result: { type: "ok" } });
  photoBlockedClient.enqueue("pane.read", { result: { read: { text: [RULE, "❯\u00a0[Image #1]", RULE].join("\n") } } });
  photoBlockedClient.enqueue("pane.send_text", { result: { type: "ok" } });
  photoBlockedClient.enqueue("agent.get", { result: { agent: { ...claudeAgent, agent_status: "blocked" } } });
  const photoBlockedWorld = actionWorld(photoBlockedClient, {
    maxBudgetMilliseconds: 30_000,
    platform: "win32",
    attachments: { promptAttachments: { write: () => Promise.resolve(["C:\\tmp\\img1.png"]), remove: () => Promise.resolve(), forgetPane: () => Promise.resolve() } },
  });
  photoBlockedWorld.executor.receive(actionRequest("agent.prompt", {
    paneId: "pane-a", text: "look",
    attachments: [{ data: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString("base64") }],
    delivery: "queue",
  }, "photo-prekey-blocked", 30_000), photoBlockedWorld.link);
  while (replies(photoBlockedWorld.link).length === 0) await new Promise(setImmediate);
  assert.equal((successfulResult(photoBlockedWorld.link) as { submission?: string }).submission, "held");
  assert.equal(photoBlockedClient.calls.filter((call) => call.method === "pane.send_keys" && call.written).length, 0);
});

void test("an image answer stays held on screen and never confirms a replacement agent", async (context) => {
  const empty = ansiFixture("codex-0.179.0-empty-ansi");
  const rule = "─".repeat(60);
  const imagePath = "C:\\Fixture\\Example User\\prompt-images\\answer.png";
  const draft = [rule, " › See this.", "", "  Attached image: C:\\Fixture\\Example User\\",
    "  prompt-images\\answer.png", rule].join("\n");
  const agent = { agent: "codex", agent_status: "working",
    agent_session: { agent: "codex", value: "session-a" }, terminal_id: "term-a", pane_id: "pane-a" };
  for (const scenario of [
    { title: "draft remains", submission: "held", after: agent, screen: draft, reads: 3 },
    { title: "a missing space changes the path", submission: "unconfirmed",
      after: agent, screen: draft.replace("Example User", "ExampleUser"), reads: 3 },
    { title: "replacement has an empty composer", submission: "unconfirmed",
      after: { ...agent, agent_session: { agent: "codex", value: "session-b" } }, screen: empty, reads: 1 },
  ]) {
    const client = new FakeDaemonClient();
    const screen = (text: string) => client.enqueue("pane.read", { result: { read: { text } } });
    const occupant = (current = agent) => client.enqueue("agent.get", { result: { agent: current } });
    occupant();
    occupant();
    screen(empty);
    client.enqueue("pane.send_text", { result: { type: "ok" } });
    occupant();
    screen(draft);
    occupant();
    screen(draft);
    client.enqueue("pane.send_keys", { result: { type: "ok" } });
    for (let read = 0; read < scenario.reads; read += 1) {
      occupant(scenario.after);
      screen(scenario.screen);
    }
    const clock = new FakeClock();
    const world = actionWorld(client, { clock, platform: "win32",
      attachments: { promptAttachments: { write: () => Promise.resolve([imagePath]),
        remove: () => Promise.resolve(), forgetPane: () => Promise.resolve() } },
      timer: (callback, delayMs) => {
        const cancel = clock.timer(callback, delayMs);
        if (delayMs <= 400) setImmediate(() => { clock.advance(delayMs); clock.runDueTimers(); });
        return cancel;
      },
    });
    const ask = asking(world, context.signal);
    const reply = await ask("agent.prompt", { paneId: "pane-a", text: "See this.", verifySubmission: true,
      attachments: [{ data: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString("base64") }] });
    assert.equal(reply?.outcome, "ok", scenario.title);
    assert.equal((successfulResult(world.link) as { submission?: string }).submission, scenario.submission, scenario.title);
    assert.deepEqual(client.calls.filter(call => call.method === "pane.send_keys" && call.written)
      .map(call => call.params.keys), [["right", "enter"]], scenario.title);
  }
});

void test("Rule B unifies queued Claude photos across 100/200/400 ms reads and retains panesWithImageDrafts unless confirmed", async () => {
  const RULE = "─".repeat(60);
  const claudeEmpty = [RULE, "❯\u00a0", RULE].join("\n");
  const claudeAgent = { agent: "claude", agent_status: "working", agent_session: { agent: "claude", value: "session-a" }, terminal_id: "term-a", pane_id: "pane-a" };

  type PhotoCase = Readonly<{
    name: string;
    caption: string;
    stagedScreen: string;
    postScreens?: readonly string[];
    postError?: Error;
    keyError?: Error;
    expected: string;
    keepsDraft: boolean;
  }>;
  const photoCases: readonly PhotoCase[] = [
    {
      name: "collapsed-paste-held",
      caption: "line1\nline2\nline3",
      stagedScreen: [RULE, "❯\u00a0[Image #1][Pasted text #2 +2 lines]", "  Attached image:", RULE].join("\n"),
      postScreens: [
        [RULE, "❯\u00a0[Image #1][Pasted text #2 +2 lines]", "  Attached image:", RULE].join("\n"),
        [RULE, "❯\u00a0[Image #1][Pasted text #2 +2 lines]", "  Attached image:", RULE].join("\n"),
        [RULE, "❯\u00a0[Image #1][Pasted text #2 +2 lines]", "  Attached image:", RULE].join("\n"),
      ],
      expected: "held",
      keepsDraft: true,
    },
    {
      name: "slow-redraw-confirmed",
      caption: "look",
      stagedScreen: [RULE, "❯\u00a0[Image #1]look", "  Attached image:", RULE].join("\n"),
      postScreens: ["mid-redraw, no box", claudeEmpty],
      expected: "confirmed",
      keepsDraft: false,
    },
    {
      name: "post-read-unclear",
      caption: "look",
      stagedScreen: [RULE, "❯\u00a0[Image #1]look", "  Attached image:", RULE].join("\n"),
      postScreens: ["mid-redraw, no box", "mid-redraw, no box", "mid-redraw, no box"],
      expected: "unconfirmed",
      keepsDraft: true,
    },
    {
      name: "post-read-error",
      caption: "look",
      stagedScreen: [RULE, "❯\u00a0[Image #1]look", "  Attached image:", RULE].join("\n"),
      postError: new Error("screen read failed"),
      expected: "unconfirmed",
      keepsDraft: true,
    },
    {
      name: "key-refused",
      caption: "look",
      stagedScreen: [RULE, "❯\u00a0[Image #1]look", "  Attached image:", RULE].join("\n"),
      keyError: new HerdrDaemonResponseError("pane_not_found", "pane gone"),
      expected: "held",
      keepsDraft: true,
    },
    {
      name: "key-lost",
      caption: "look",
      stagedScreen: [RULE, "❯\u00a0[Image #1]look", "  Attached image:", RULE].join("\n"),
      keyError: new HerdrDaemonClientError("transport", "socket closed"),
      expected: "unconfirmed",
      keepsDraft: true,
    },
  ];

  for (const scenario of photoCases) {
    const client = new FakeDaemonClient();
    client.enqueue("agent.get", { result: { agent: claudeAgent } });
    client.enqueue("agent.get", { result: { agent: claudeAgent } });
    client.enqueue("agent.get", { result: { agent: claudeAgent } });
    client.enqueue("pane.read", { result: { read: { text: claudeEmpty } } });
    client.enqueue("pane.send_text", { result: { type: "ok" } });
    client.enqueue("pane.read", { result: { read: { text: [RULE, "❯\u00a0[Image #1]", RULE].join("\n") } } });
    client.enqueue("pane.send_text", { result: { type: "ok" } });
    client.enqueue("agent.get", { result: { agent: claudeAgent } });
    client.enqueue("pane.read", { result: { read: { text: scenario.stagedScreen } } });
    client.enqueue("agent.get", { result: { agent: claudeAgent } });
    client.enqueue("pane.read", { result: { read: { text: scenario.stagedScreen } } });
    if (scenario.keyError !== undefined) {
      client.enqueue("pane.send_keys", { error: scenario.keyError });
    } else {
      client.enqueue("pane.send_keys", { result: { type: "ok" } });
      if (scenario.postError !== undefined) {
        client.enqueue("agent.get", { result: { agent: claudeAgent } });
        client.enqueue("pane.read", { error: scenario.postError });
      } else if (scenario.postScreens !== undefined) {
        for (const postScreen of scenario.postScreens) {
          client.enqueue("agent.get", { result: { agent: claudeAgent } });
          client.enqueue("pane.read", { result: { read: { text: postScreen } } });
        }
      }
    }
    const clock = new FakeClock();
    const world = actionWorld(client, {
      maxBudgetMilliseconds: 30_000,
      clock,
      platform: "win32",
      timer: (callback, delayMs) => {
        const cancel = clock.timer(callback, delayMs);
        if (delayMs <= 400) setImmediate(() => { clock.advance(delayMs); clock.runDueTimers(); });
        return cancel;
      },
      attachments: {
        promptAttachments: {
          write: () => Promise.resolve(["C:\\tmp\\img1.png"]),
          remove: () => Promise.resolve(),
          forgetPane: () => Promise.resolve(),
        },
      },
    });
    world.executor.receive(actionRequest("agent.prompt", {
      paneId: "pane-a",
      text: scenario.caption,
      attachments: [{ data: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString("base64") }],
      delivery: "queue",
    }, `queued-photo-${scenario.name}`, 30_000), world.link);
    while (replies(world.link).length === 0) await new Promise(setImmediate);
    assert.equal(replies(world.link)[0]?.outcome, "ok", scenario.name);
    assert.equal((successfulResult(world.link) as { submission?: string }).submission, scenario.expected, scenario.name);

    // Next plain prompt sees held-image refusal ONLY when the draft was not confirmed.
    client.enqueue("agent.get", { result: { agent: claudeAgent } });
    client.enqueue("pane.read", { result: { read: { text: [RULE, "❯\u00a0[Image #1]", RULE].join("\n") } } });
    client.enqueue("agent.prompt", { result: { type: "agent_prompted", agent: {} } });
    world.executor.receive(actionRequest("agent.prompt", { paneId: "pane-a", text: "follow up" }, `follow-${scenario.name}`), world.link);
    while (replies(world.link).length < 2) await new Promise(setImmediate);
    if (scenario.keepsDraft) {
      assert.equal((replies(world.link)[1] as { reason?: { code?: string } }).reason?.code, "prompt-image-draft-held", scenario.name);
    } else {
      assert.equal(replies(world.link)[1]?.outcome, "ok", scenario.name);
    }
  }
});

void test("Rule B text checks key loss, unclear 100/200/400ms retries, and slow redraw resolution", async () => {
  const RULE = "─".repeat(60);
  const claudeEmpty = [RULE, "❯\u00a0", RULE].join("\n");
  const draftScreen = [RULE, "❯\u00a0hello there", RULE].join("\n");
  const claudeAgent = { agent: "claude", agent_status: "working", agent_session: { agent: "claude", value: "session-a" }, terminal_id: "term-a", pane_id: "pane-a" };

  for (const scenario of [
    { name: "key-lost", keyError: new HerdrDaemonClientError("transport", "socket closed"), expected: "unconfirmed" },
    { name: "key-refused", keyError: new HerdrDaemonResponseError("invalid_key", "bad key"), expected: "held" },
    { name: "unclear-three-times", postScreens: ["mid-redraw", "mid-redraw", "mid-redraw"], expected: "unconfirmed" },
    { name: "slow-redraw-confirmed-at-400", postScreens: ["mid-redraw", draftScreen, claudeEmpty], expected: "confirmed" },
    { name: "slow-redraw-held-at-400", postScreens: ["mid-redraw", draftScreen, draftScreen], expected: "held" },
  ] as const) {
    const client = new FakeDaemonClient();
    client.enqueue("agent.get", { result: { agent: claudeAgent } });
    client.enqueue("agent.get", { result: { agent: claudeAgent } });
    client.enqueue("pane.read", { result: { read: { text: claudeEmpty } } });
    client.enqueue("pane.send_text", { result: { type: "ok" } });
    client.enqueue("agent.get", { result: { agent: claudeAgent } });
    client.enqueue("pane.read", { result: { read: { text: draftScreen } } });
    client.enqueue("agent.get", { result: { agent: claudeAgent } });
    client.enqueue("pane.read", { result: { read: { text: draftScreen } } });
    if ("keyError" in scenario && scenario.keyError !== undefined) {
      client.enqueue("pane.send_keys", { error: scenario.keyError });
    } else {
      client.enqueue("pane.send_keys", { result: { type: "ok" } });
      for (const postScreen of scenario.postScreens) {
        client.enqueue("agent.get", { result: { agent: claudeAgent } });
        client.enqueue("pane.read", { result: { read: { text: postScreen } } });
      }
    }
    const clock = new FakeClock();
    const world = actionWorld(client, { clock, platform: "win32", timer: (callback, delayMs) => {
      const cancel = clock.timer(callback, delayMs);
      if (delayMs <= 400) setImmediate(() => { clock.advance(delayMs); clock.runDueTimers(); });
      return cancel;
    } });
    world.executor.receive(actionRequest("agent.prompt", { paneId: "pane-a", text: "hello there", delivery: "now" }, scenario.name), world.link);
    while (replies(world.link).length === 0) await new Promise(setImmediate);
    assert.equal(replies(world.link)[0]?.outcome, "ok", scenario.name);
    assert.equal((successfulResult(world.link) as { submission?: string }).submission, scenario.expected, scenario.name);
  }
});

void test("delivery enforces agy pane settings, accepts only agy for Gemini, and refuses standing Codex/agy drafts", async () => {
  const geminiHome = mkdtempSync(join(tmpdir(), "cairn-gemini-configured-"));
  const paneSettingsDir = mkdtempSync(join(tmpdir(), "cairn-gemini-pane-"));
  const paneSettingsFile = join(paneSettingsDir, "pane-settings.json");
  const relativeSettingsFile = "relative-settings.json";
  writeFileSync(paneSettingsFile, JSON.stringify({ modelProvider: "gemini" }), "utf8");
  writeFileSync(join(paneSettingsDir, relativeSettingsFile), JSON.stringify({ queuedMessages: "send-immediately" }), "utf8");
  writeFileSync(
    join(geminiHome, "settings.json"),
    readFileSync(new URL("fixtures/claude-input/agy-1.6.4-queued-messages-settings.json", import.meta.url), "utf8"),
    "utf8",
  );
  const overrideSettingsFile = join(paneSettingsDir, "queue-override.json");
  writeFileSync(overrideSettingsFile, JSON.stringify({ queuedMessages: "queue" }), "utf8");

  try {
    // 1. Codex draft with delivery + inputLineCheck refuses with clearable: false using real twoline fixture
    const codexClient = new FakeDaemonClient();
    const codexAgent = { agent: "codex", agent_status: "working", agent_session: { agent: "codex", value: "session-a" }, terminal_id: "term-a", pane_id: "pane-a" };
    codexClient.enqueue("agent.get", { result: { agent: codexAgent } });
    codexClient.enqueue("agent.get", { result: { agent: codexAgent } });
    codexClient.enqueue("pane.read", { result: { read: { text: ansiFixture("codex-0.179.0-twoline-ansi") } } });
    const codexWorld = actionWorld(codexClient, { platform: "win32" });
    codexWorld.executor.receive(actionRequest("agent.prompt", {
      paneId: "pane-a", text: "new", delivery: "queue", inputLineCheck: true,
    }, "codex-draft-check"), codexWorld.link);
    while (replies(codexWorld.link).length === 0) await new Promise(setImmediate);
    assert.deepEqual(refusalReason(codexWorld.link), {
      code: "prompt-draft-present",
      inputLine: { rows: ["first line draft", "second line draft"], clearable: false },
    });

    // 2. agy draft with delivery + inputLineCheck is clearable when home settings allow Queue
    const defaultGeminiHome = mkdtempSync(join(tmpdir(), "cairn-gemini-default-"));
    try {
      const geminiDraftClient = new FakeDaemonClient();
      const agyAgent = { agent: "agy", agent_status: "working", agent_session: { agent: "agy", value: "session-a" }, terminal_id: "term-a", pane_id: "pane-a" };
      geminiDraftClient.enqueue("agent.get", { result: { agent: agyAgent } });
      geminiDraftClient.enqueue("pane.process_info", { result: { process_info: {
        foreground_process_group_id: 99,
        foreground_processes: [{ pid: 99, cwd: paneSettingsDir, argv: ["agy.exe"] }],
      } } });
      geminiDraftClient.enqueue("agent.get", { result: { agent: agyAgent } });
      geminiDraftClient.enqueue("pane.read", { result: { read: { text: ansiFixture("agy-1.6.4-twoline-ansi") } } });
      geminiDraftClient.enqueue("pane.send_text", { result: { type: "ok" } });
      const geminiDraftWorld = actionWorld(geminiDraftClient, { platform: "win32", geminiHome: defaultGeminiHome });
      geminiDraftWorld.executor.receive(actionRequest("agent.prompt", {
        paneId: "pane-a", text: "new", delivery: "now", inputLineCheck: true,
      }, "gemini-draft-check"), geminiDraftWorld.link);
      while (replies(geminiDraftWorld.link).length === 0) await new Promise(setImmediate);
      assert.deepEqual(refusalReason(geminiDraftWorld.link), {
        code: "prompt-draft-present",
        inputLine: { rows: ["first line draft", "second line draft"] },
      });
      assert.equal(geminiDraftClient.calls.some(call => call.method === "pane.send_text" && call.written), false);
    } finally {
      rmSync(defaultGeminiHome, { recursive: true, force: true });
    }

    // 3. Pane --settings sets nothing while home (captured agy-1.6.4-queued-messages-settings.json) sets send-immediately -> refused
    const agyAgent = { agent: "agy", agent_status: "working", agent_session: { agent: "agy", value: "session-a" }, terminal_id: "term-a", pane_id: "pane-a" };
    const paneUnsetClient = new FakeDaemonClient();
    paneUnsetClient.enqueue("agent.get", { result: { agent: agyAgent } });
    paneUnsetClient.enqueue("pane.process_info", { result: { process_info: {
      foreground_process_group_id: 100,
      foreground_processes: [{ pid: 100, cwd: paneSettingsDir, argv: ["agy.exe", "--settings", paneSettingsFile] }],
    } } });
    const paneUnsetWorld = actionWorld(paneUnsetClient, { platform: "win32", geminiHome });
    paneUnsetWorld.executor.receive(actionRequest("agent.prompt", { paneId: "pane-a", text: "now", delivery: "now" }, "gemini-home-fixture"), paneUnsetWorld.link);
    while (replies(paneUnsetWorld.link).length === 0) await new Promise(setImmediate);
    assert.equal((refusalReason(paneUnsetWorld.link) as { code?: string } | undefined)?.code, "prompt-delivery-setting-changed");

    // 4. Relative pane --settings resolved against cwd overrides home and refuses
    const relativePaneClient = new FakeDaemonClient();
    relativePaneClient.enqueue("agent.get", { result: { agent: agyAgent } });
    relativePaneClient.enqueue("pane.process_info", { result: { process_info: {
      foreground_process_group_id: 101,
      foreground_processes: [{ pid: 101, cwd: paneSettingsDir, argv: ["agy.exe", `--settings=${relativeSettingsFile}`] }],
    } } });
    const emptyGeminiHome = mkdtempSync(join(tmpdir(), "cairn-gemini-empty-"));
    try {
      const relativeWorld = actionWorld(relativePaneClient, { platform: "win32", geminiHome: emptyGeminiHome });
      relativeWorld.executor.receive(actionRequest("agent.prompt", { paneId: "pane-a", text: "now", delivery: "now" }, "gemini-relative"), relativeWorld.link);
      while (replies(relativeWorld.link).length === 0) await new Promise(setImmediate);
      assert.equal((refusalReason(relativeWorld.link) as { code?: string } | undefined)?.code, "prompt-delivery-setting-changed");
    } finally {
      rmSync(emptyGeminiHome, { recursive: true, force: true });
    }

    // 5. Pane --settings explicitly setting queue overrides home send-immediately -> allowed
    const paneOverrideClient = new FakeDaemonClient();
    const geminiEmpty = ansiFixture("agy-1.6.4-empty-ansi");
    const geminiDraft = ansiFixture("agy-1.6.4-twoline-ansi");
    paneOverrideClient.enqueue("agent.get", { result: { agent: agyAgent } });
    paneOverrideClient.enqueue("pane.process_info", { result: { process_info: {
      foreground_process_group_id: 102,
      foreground_processes: [{ pid: 102, cwd: paneSettingsDir, argv: ["agy.exe", "--settings", overrideSettingsFile] }],
    } } });
    paneOverrideClient.enqueue("agent.get", { result: { agent: agyAgent } });
    paneOverrideClient.enqueue("pane.read", { result: { read: { text: geminiEmpty } } });
    paneOverrideClient.enqueue("pane.send_text", { result: { type: "ok" } });
    paneOverrideClient.enqueue("agent.get", { result: { agent: agyAgent } });
    paneOverrideClient.enqueue("pane.read", { result: { read: { text: geminiDraft } } });
    paneOverrideClient.enqueue("agent.get", { result: { agent: agyAgent } });
    paneOverrideClient.enqueue("pane.read", { result: { read: { text: geminiDraft } } });
    paneOverrideClient.enqueue("pane.send_keys", { result: { type: "ok" } });
    paneOverrideClient.enqueue("agent.get", { result: { agent: agyAgent } });
    paneOverrideClient.enqueue("pane.read", { result: { read: { text: geminiEmpty } } });
    const overrideClock = new FakeClock();
    const paneOverrideWorld = actionWorld(paneOverrideClient, { clock: overrideClock, platform: "win32", geminiHome, timer: (callback, delayMs) => {
      const cancel = overrideClock.timer(callback, delayMs);
      if (delayMs <= 400) setImmediate(() => { overrideClock.advance(delayMs); overrideClock.runDueTimers(); });
      return cancel;
    } });
    paneOverrideWorld.executor.receive(actionRequest("agent.prompt", { paneId: "pane-a", text: "first line draft\nsecond line draft", delivery: "now" }, "gemini-override"), paneOverrideWorld.link);
    while (replies(paneOverrideWorld.link).length === 0) await new Promise(setImmediate);
    assert.equal(replies(paneOverrideWorld.link)[0]?.outcome, "ok");
    assert.equal((successfulResult(paneOverrideWorld.link) as { submission?: string }).submission, "confirmed");

    // 6. Herdr agent "gemini" (distinct from measured "agy") is refused as unproven
    const geminiCliClient = new FakeDaemonClient();
    geminiCliClient.enqueue("agent.get", { result: { agent: { agent: "gemini", agent_status: "working",
      agent_session: { agent: "gemini", value: "session-a" }, terminal_id: "term-a", pane_id: "pane-a" } } });
    const geminiCliWorld = actionWorld(geminiCliClient, { platform: "win32" });
    geminiCliWorld.executor.receive(actionRequest("agent.prompt", { paneId: "pane-a", text: "wait", delivery: "queue" }, "gemini-cli-kind"), geminiCliWorld.link);
    while (replies(geminiCliWorld.link).length === 0) await new Promise(setImmediate);
    assert.equal((refusalReason(geminiCliWorld.link) as { code?: string } | undefined)?.code, "prompt-delivery-not-proven");

    // 7. Unproven platform (Claude queue on linux) & unproven photo delivery (Codex photo with delivery on darwin)
    const linuxClient = new FakeDaemonClient();
    linuxClient.enqueue("agent.get", { result: { agent: { agent: "claude", agent_status: "working",
      agent_session: { agent: "claude", value: "session-a" }, terminal_id: "term-a", pane_id: "pane-a" } } });
    const linuxWorld = actionWorld(linuxClient, { platform: "linux" });
    linuxWorld.executor.receive(actionRequest("agent.prompt", { paneId: "pane-a", text: "wait", delivery: "queue" }, "unproven-os"), linuxWorld.link);
    while (replies(linuxWorld.link).length === 0) await new Promise(setImmediate);
    assert.equal((refusalReason(linuxWorld.link) as { code?: string } | undefined)?.code, "prompt-delivery-not-proven");

    const photoClient = new FakeDaemonClient();
    photoClient.enqueue("agent.get", { result: { agent: { agent: "codex", agent_status: "working",
      agent_session: { agent: "codex", value: "session-a" }, terminal_id: "term-a", pane_id: "pane-a" } } });
    const photoWorld = actionWorld(photoClient, {
      platform: "darwin",
      attachments: {
        promptAttachments: {
          write: () => Promise.resolve(["C:\\tmp\\img.png"]),
          remove: () => Promise.resolve(),
          forgetPane: () => Promise.resolve(),
        },
      },
    });
    photoWorld.executor.receive(actionRequest("agent.prompt", {
      paneId: "pane-a", text: "look",
      attachments: [{ data: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString("base64") }],
      delivery: "now",
    }, "unproven-photo"), photoWorld.link);
    while (replies(photoWorld.link).length === 0) await new Promise(setImmediate);
    assert.equal((refusalReason(photoWorld.link) as { code?: string } | undefined)?.code, "prompt-delivery-not-proven");
    assert.equal(photoClient.calls.filter((call) => call.written && call.method !== "agent.get").length, 0);
  } finally {
    rmSync(geminiHome, { recursive: true, force: true });
    rmSync(paneSettingsDir, { recursive: true, force: true });
  }
});

void test("mid-turn delivery stops pane.send_keys in beforeWrite as held when blocked or permission opens right before key", async () => {
  const RULE = "─".repeat(60);
  const claudeEmpty = [RULE, "❯\u00a0", RULE].join("\n");
  const draftScreen = [RULE, "❯\u00a0hello there", RULE].join("\n");
  const permissionScreen = readFileSync(new URL("fixtures/claude-input/bash-permission-prompt.txt", import.meta.url), "utf8");
  const claudeWorking = { agent: "claude", agent_status: "working", agent_session: { agent: "claude", value: "session-a" }, terminal_id: "term-a", pane_id: "pane-a" };
  const claudeBlocked = { ...claudeWorking, agent_status: "blocked" };

  for (const scenario of [
    { name: "beforeWrite-blocked-status", beforeAgent: claudeBlocked, beforeScreen: undefined },
    { name: "beforeWrite-permission-screen", beforeAgent: claudeWorking, beforeScreen: permissionScreen },
  ] as const) {
    const client = new FakeDaemonClient();
    client.enqueue("agent.get", { result: { agent: claudeWorking } });
    client.enqueue("agent.get", { result: { agent: claudeWorking } });
    client.enqueue("pane.read", { result: { read: { text: claudeEmpty } } });
    client.enqueue("pane.send_text", { result: { type: "ok" } });
    client.enqueue("agent.get", { result: { agent: claudeWorking } });
    client.enqueue("pane.read", { result: { read: { text: draftScreen } } });
    // Final beforeWrite check on pane.send_keys runs after connection admission and refuses key send.
    client.enqueue("pane.send_keys", { result: { type: "ok" } });
    client.enqueue("agent.get", { result: { agent: scenario.beforeAgent } });
    if (scenario.beforeScreen !== undefined) {
      client.enqueue("pane.read", { result: { read: { text: scenario.beforeScreen } } });
    }
    const world = actionWorld(client, { platform: "win32" });
    world.executor.receive(actionRequest("agent.prompt", { paneId: "pane-a", text: "hello there", delivery: "now" }, scenario.name), world.link);
    while (replies(world.link).length === 0) await new Promise(setImmediate);
    assert.equal(replies(world.link)[0]?.outcome, "ok", scenario.name);
    assert.equal((successfulResult(world.link) as { submission?: string }).submission, "held", scenario.name);
    assert.equal(client.calls.filter((call) => call.method === "pane.send_keys" && call.written).length, 0, scenario.name);
  }
});

void test("delivery with firstClaudeBrief never invokes submitHeldFirstBrief", async () => {
  const RULE = "─".repeat(60);
  const claudeEmpty = [RULE, "❯\u00a0", RULE].join("\n");
  const draftScreen = [RULE, "❯\u00a0queued brief", RULE].join("\n");
  const claudeWorking = { agent: "claude", agent_status: "working", agent_session: { agent: "claude", value: "session-a" }, terminal_id: "term-a", pane_id: "pane-a" };
  const client = new FakeDaemonClient();
  client.enqueue("agent.get", { result: { agent: claudeWorking } });
  // prepareExecutePromptGuard reads pane for composerGuard.
  client.enqueue("pane.read", { result: { read: { text: claudeEmpty } } });
  client.enqueue("agent.get", { result: { agent: claudeWorking } });
  client.enqueue("pane.read", { result: { read: { text: claudeEmpty } } });
  client.enqueue("pane.send_text", { result: { type: "ok" } });
  client.enqueue("agent.get", { result: { agent: claudeWorking } });
  client.enqueue("pane.read", { result: { read: { text: draftScreen } } });
  client.enqueue("agent.get", { result: { agent: claudeWorking } });
  client.enqueue("pane.read", { result: { read: { text: draftScreen } } });
  client.enqueue("pane.send_keys", { result: { type: "ok" } });
  for (let readIndex = 0; readIndex < 3; readIndex += 1) {
    client.enqueue("agent.get", { result: { agent: claudeWorking } });
    client.enqueue("pane.read", { result: { read: { text: draftScreen } } });
  }
  // If submitHeldFirstBrief wrongly runs with delivery, these queued replies let it send plain enter.
  client.enqueue("agent.get", { result: { agent: claudeWorking } });
  client.enqueue("pane.read", { result: { read: { text: draftScreen } } });
  client.enqueue("pane.send_keys", { result: { type: "ok" } });
  const clock = new FakeClock();
  const world = actionWorld(client, { maxBudgetMilliseconds: 60_000, clock, platform: "win32", timer: (callback, delayMs) => {
    const cancel = clock.timer(callback, delayMs);
    if (delayMs <= 400) setImmediate(() => { clock.advance(delayMs); clock.runDueTimers(); });
    return cancel;
  } });
  world.executor.receive(actionRequest("agent.prompt", {
    paneId: "pane-a",
    text: "queued brief",
    delivery: "queue",
    composerGuard: true,
    firstClaudeBrief: { sessionId: "session-a", terminalId: "term-a" },
  }, "delivery-no-first-brief-enter"), world.link);
  while (replies(world.link).length === 0) await new Promise(setImmediate);
  assert.equal(replies(world.link)[0]?.outcome, "ok");
  assert.equal((successfulResult(world.link) as { submission?: string }).submission, "held");
  const sentKeys = client.calls.filter((call) => call.method === "pane.send_keys").map((call) => call.params.keys);
  assert.deepEqual(sentKeys, [["ctrl+x", "enter"]]);
});

void test("confirmDeliveryPostKey returns unconfirmed when deadline cuts short the planned post-key reads", async () => {
  const RULE = "─".repeat(60);
  const claudeEmpty = [RULE, "❯\u00a0", RULE].join("\n");
  const draftScreen = [RULE, "❯\u00a0hello there", RULE].join("\n");
  const claudeWorking = { agent: "claude", agent_status: "working", agent_session: { agent: "claude", value: "session-a" }, terminal_id: "term-a", pane_id: "pane-a" };
  const client = new FakeDaemonClient();
  client.enqueue("agent.get", { result: { agent: claudeWorking } });
  client.enqueue("agent.get", { result: { agent: claudeWorking } });
  client.enqueue("pane.read", { result: { read: { text: claudeEmpty } } });
  client.enqueue("pane.send_text", { result: { type: "ok" } });
  client.enqueue("agent.get", { result: { agent: claudeWorking } });
  client.enqueue("pane.read", { result: { read: { text: draftScreen } } });
  client.enqueue("agent.get", { result: { agent: claudeWorking } });
  client.enqueue("pane.read", { result: { read: { text: draftScreen } } });
  client.enqueue("pane.send_keys", { result: { type: "ok" } });
  // Only the first post-key read (after 100ms) fits inside the 450ms budget before reply reserve.
  client.enqueue("agent.get", { result: { agent: claudeWorking } });
  client.enqueue("pane.read", { result: { read: { text: draftScreen } } });
  const clock = new FakeClock();
  const world = actionWorld(client, { maxBudgetMilliseconds: 60_000, clock, platform: "win32", timer: (callback, delayMs) => {
    const cancel = clock.timer(callback, delayMs);
    if (delayMs <= 400) setImmediate(() => { clock.advance(delayMs); clock.runDueTimers(); });
    return cancel;
  } });
  world.executor.receive(actionRequest("agent.prompt", { paneId: "pane-a", text: "hello there", delivery: "now" }, "short-post-key", 450), world.link);
  while (replies(world.link).length === 0) await new Promise(setImmediate);
  assert.equal(replies(world.link)[0]?.outcome, "ok");
  assert.equal((successfulResult(world.link) as { submission?: string }).submission, "unconfirmed");
});

void test("delivery to agy refuses with prompt-delivery-setting-changed when process_info lacks argv", async () => {
  const agyAgent = { agent: "agy", agent_status: "working", agent_session: { agent: "agy", value: "session-a" }, terminal_id: "term-a", pane_id: "pane-a" };
  const client = new FakeDaemonClient();
  client.enqueue("agent.get", { result: { agent: agyAgent } });
  client.enqueue("pane.process_info", { result: { process_info: {} } });
  const world = actionWorld(client, { platform: "win32" });
  world.executor.receive(actionRequest("agent.prompt", { paneId: "pane-a", text: "hello", delivery: "now" }, "agy-missing-argv"), world.link);
  while (replies(world.link).length === 0) await new Promise(setImmediate);
  assert.equal((refusalReason(world.link) as { code?: string } | undefined)?.code, "prompt-delivery-setting-changed");
  assert.equal(client.calls.filter((call) => call.method === "pane.send_text" && call.written).length, 0);
});

void test("mid-turn Codex delivery waits beyond 2s for a 5000-char brief inside PROMPT_DELIVERY_DEADLINE_MILLISECONDS", async () => {
  const { PROMPT_DELIVERY_DEADLINE_MILLISECONDS } = await import("@cairn/contract/fleet");
  const RULE = "─".repeat(60);
  const codexEmpty = [RULE, " › ", RULE].join("\n");
  const codexDraft = [RULE, " › [Pasted Content 5000 chars]", RULE].join("\n");
  const codexWorking = { agent: "codex", agent_status: "working", agent_session: { agent: "codex", value: "session-a" }, terminal_id: "term-a", pane_id: "pane-a" };
  const client = new FakeDaemonClient();
  client.enqueue("agent.get", { result: { agent: codexWorking } });
  client.enqueue("agent.get", { result: { agent: codexWorking } });
  client.enqueue("pane.read", { result: { read: { text: codexEmpty } } });
  client.enqueue("pane.send_text", { result: { type: "ok" } });
  // Simulate 25 x 100ms polls (2.5s > plain 2s deadline) before the 5000-char paste marker appears.
  for (let poll = 0; poll < 25; poll += 1) {
    if (poll === 0) client.enqueue("agent.get", { result: { agent: codexWorking } });
    client.enqueue("pane.read", { result: { read: { text: codexEmpty } } });
  }
  client.enqueue("pane.read", { result: { read: { text: codexDraft } } });
  client.enqueue("agent.get", { result: { agent: codexWorking } });
  client.enqueue("pane.read", { result: { read: { text: codexDraft } } });
  client.enqueue("pane.send_keys", { result: { type: "ok" } });
  client.enqueue("agent.get", { result: { agent: codexWorking } });
  client.enqueue("pane.read", { result: { read: { text: codexEmpty } } });

  const clock = new FakeClock();
  const world = actionWorld(client, { maxBudgetMilliseconds: 60_000, clock, platform: "win32", timer: (callback, delayMs) => {
    const cancel = clock.timer(callback, delayMs);
    if (delayMs <= 400) setImmediate(() => { clock.advance(delayMs); clock.runDueTimers(); });
    return cancel;
  } });
  world.executor.receive(actionRequest("agent.prompt", {
    paneId: "pane-a",
    text: "x".repeat(5_000),
    delivery: "queue",
  }, "codex-5k-wait", PROMPT_DELIVERY_DEADLINE_MILLISECONDS), world.link);
  while (replies(world.link).length === 0) await new Promise(setImmediate);
  assert.equal(replies(world.link)[0]?.outcome, "ok");
  assert.equal((successfulResult(world.link) as { submission?: string }).submission, "confirmed");
});

void test("the old gateway machine refuses every change by its own record, however late, and still reads and stores its own key", async (context) => {
  const reached: string[] = [];
  const port = (name: string, result: unknown) => () => { reached.push(name); return Promise.resolve(result as never); };
  const done = { status: "done" };
  let moving = true;
  const world = actionWorld(new FakeDaemonClient(), { accounts: {
    gatewaysMoving: () => Promise.resolve(moving),
    providerAccounts: { codex: { list: port("list", done), write: port("write", done), signIn: port("sign-in", done) } },
    providerEndpoints: { list: port("endpoints-list", done), write: port("endpoints-write", done) },
    providerKeys: { codex: { list: port("keys-list", done), add: port("keys-add", done), remove: port("keys-remove", done) } },
    gatewayKeys: { stop: () => Promise.resolve(), serves: () => true, keyReport: () => ({ state: "missing" }), issue: port("issue", { kind: "ok", value: "made-up" }),
      store: port("store", "a".repeat(64)), reconcile: port("reconcile", { kind: "ok", value: {} }) },
  } });
  const handle = "a".repeat(43);
  const ask = asking(world, context.signal);
  for (const [action, payload] of [["balancer.accounts", { balancer: "codex", op: "add" }], ["balancer.accounts", { balancer: "codex", op: "remove", handle }],
    ["balancer.gatewayEndpoints", { balancer: "endpoints", op: "off", name: "local", revision: handle }],
    ["balancer.providerKeys", { balancer: "codex", op: "remove", name: "work" }]] as const) {
    assert.partialDeepStrictEqual(await ask(action, payload), { outcome: "ok", result: { status: "unavailable", reason: "moving" } });
  }
  assert.partialDeepStrictEqual(await ask("gateway.key.issue", { nodeId: "alpha" }), { outcome: "refused" });
  assert.partialDeepStrictEqual(await ask("gateway.keys.reconcile", { admitted: ["alpha"] }), { outcome: "refused" });
  assert.deepEqual(reached, []);
  await ask("gateway.key.store", { key: "made-up-key-0000000000000000" });
  await ask("balancer.accounts", { balancer: "codex", op: "list" });
  assert.deepEqual(reached, ["store", "list"]);
  moving = false;
  assert.partialDeepStrictEqual(await ask("balancer.providerKeys", { balancer: "codex", op: "add", name: "grok", key: ["sk", "made", "up", "test", "key"].join("-") }),
    { outcome: "ok", result: { status: "unavailable", reason: "name-taken" } });
  await ask("balancer.accounts", { balancer: "codex", op: "remove", handle });
  assert.deepEqual(reached, ["store", "list", "write"]);
});

void test("Gemini connector changes check each saved update and return a refusal before dispatch", async context => {
  const root = mkdtempSync(join(tmpdir(), "cairn-update-admission-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const record = join(root, "install.json");
  const id = "a".repeat(64);
  const image = "fixture/gateway:1";
  const update = { kind: "gemini", step: "starting", oldId: id, oldImage: image, oldDigest: image,
    newImage: image, newDigest: image, accounts: [], keyRequired: true };
  const save = (move: unknown) => fsPromises.writeFile(record, JSON.stringify({ version: 1, modelGateway: { move } }));
  const done = { status: "done" } as const;
  const success = () => Promise.resolve(done);
  const read = () => Promise.resolve({ status: "available" as const, accounts: [], observedAt: "2027-01-02T00:00:00Z" });
  const keyRead = () => Promise.resolve({ status: "available" as const, fingerprints: [] });
  const keyAdd = () => Promise.resolve({ status: "added" as const, fingerprint: id });
  const world = actionWorld(new FakeDaemonClient(), { accounts: {
    geminiUpdateRefusal: (signal) => readGeminiUpdateRefusal(record, signal),
    providerAccounts: { gemini: { list: read, usage: read, write: success, signIn: success }, codex: { list: read, write: success, signIn: success },
      grok: { open: () => Promise.resolve({ list: read, claim: success, remove: success }) } },
    providerEndpoints: { list: () => Promise.resolve({ status: "available", endpoints: [] }), write: success },
    providerKeys: { gemini: { add: keyAdd, list: keyRead }, claude: { add: keyAdd, list: keyRead },
      codex: { add: keyAdd, remove: () => Promise.resolve({ status: "removed" }), list: keyRead } },
  } });
  const ask = asking(world, context.signal);
  const key = "fixture".repeat(5);
  const handle = "a".repeat(43);
  const gemini = { balancer: "gemini" };
  const endpoint = { balancer: "endpoints", name: "local", revision: handle };
  const rows = [
    ...(["add", "sign-in", "sign-in-code", "remove", "claim-grok", "remove-grok"] as const).map(op => ["balancer.accounts", { ...gemini, op: op === "remove-grok" ? "remove" : op,
      ...(op === "remove-grok" ? { account: "grok", handle } : op === "sign-in-code" ? { attemptId: handle, code: "a".repeat(80) } : op === "sign-in" || op === "remove" ? { handle } : {}) }, "busy", op] as const),
    ...(["rename", "on", "off", "remove"] as const).map(op => ["balancer.gatewayEndpoints", { ...endpoint, op, ...(op === "rename" ? { newName: "new" } : {}) }, "gateway-update-open", op] as const),
    ["balancer.providerKeys", { ...gemini, op: "add", key }, "gateway-update-open", "Gemini add"],
    ["balancer.providerKeys", { balancer: "codex", op: "add", name: "work", key: ["sk", "made", "up", "test", "key"].join("-") }, "gateway-update-open", "paid add"],
    ["balancer.providerKeys", { balancer: "codex", op: "remove", name: "work" }, "gateway-update-open", "paid remove"],
  ] as const;
  for (const [action, payload, reason, label] of rows) {
    await context.test(`refuses ${action} ${label} during a Gemini update`, async () => {
      await save(update);
      assert.partialDeepStrictEqual(await ask(action, payload), { outcome: "ok", result: { status: "unavailable", reason } });
    });
  }
  for (const [title, move, action, payload, result] of [
    ["reads accounts during a Gemini update", update, "balancer.accounts", { ...gemini, op: "list" }, { status: "available" }],
    ["admits Codex sign-in during a Gemini update", update, "balancer.accounts", { balancer: "codex", op: "add" }, done],
    ["admits Gemini sign-in during a Claude update", { ...update, kind: undefined }, "balancer.accounts", { ...gemini, op: "add" }, done],
    ["admits Gemini sign-in after update acceptance", { ...update, step: "accepted" }, "balancer.accounts", { ...gemini, op: "add" }, done],
    ["refuses Gemini sign-in with a malformed update", { ...update, oldId: null }, "balancer.accounts", { ...gemini, op: "add" }, { status: "unavailable", reason: "read-failed" }],
  ] as const) {
    await context.test(title, async () => {
      await save(move);
      assert.partialDeepStrictEqual(await ask(action, payload), { outcome: "ok", result });
    });
  }
});

void test("Grok removal waits for a new request while a claim is in flight", async (context) => {
  const done = { status: "done" } as const;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<typeof done>();
  const world = actionWorld(new FakeDaemonClient(), { accounts: { providerAccounts: {
    grok: { open: () => Promise.resolve({
      list: () => Promise.resolve(done), remove: () => Promise.resolve(done),
      claim: () => { entered.resolve(); return release.promise; },
    }) },
  } } });
  world.executor.receive(actionRequest("balancer.accounts", { balancer: "gemini", op: "claim-grok" }, "claim"), world.link);
  await entered.promise;
  try {
    const reply = await asking(world, context.signal)("balancer.accounts", { balancer: "gemini", op: "remove", account: "grok", handle: "a".repeat(43) });
    assert.partialDeepStrictEqual(reply, { outcome: "ok", result: { status: "unavailable", reason: "busy" } });
  } finally { release.resolve(done); }
  await until(() => replies(world.link).length === 2, context.signal);
});

void test("a lane copy goes only from a folder no terminal stands in, and a Codex copy needs its trust entry", async () => {
  const copy = { root: "/copies/a", startFolder: "/copies/a/sub", mainCheckout: "/main", branch: "agent/a" };
  const laneCopies = {
    make: () => Promise.resolve({ kind: "copy", copy }),
    others: () => [],
    remove: async (_attemptId: string, inUse: (root: string) => Promise<string | undefined>) => {
      removals += 1;
      if (removalFails) throw new Error("locked");
      const kept = await inUse(copy.root);
      return kept === undefined ? { removed: true } : { removed: false, kept, root: copy.root };
    },
  } as unknown as NonNullable<ActionExecutorOptions["laneCopies"]>;
  const trusted: string[] = [];
  let removals = 0;
  let removalFails = false;
  const ask = async (payload: unknown, panes: unknown) => {
    const client = new FakeDaemonClient();
    client.enqueue("pane.list", { result: { panes } });
    const world = actionWorld(client, { fence: { admit: () => ({ kind: verdict }), outstandingChanged: () => undefined },
      isAdmittedLink: () => true, workspaceTrust: { laneCopies, seedTrust: request => {
        trusted.push(request.workingDirectory);
        return Promise.resolve("failed");
      } } });
    world.executor.receive(actionRequest("lane.copy", payload, "copy-1"), world.link);
    await flushActionWork();
    return successfulResult(world.link);
  };
  let verdict: "ok" | "stale-fence" = "ok";
  const remove = { op: "remove", attemptId: "start-1" };
  assert.deepEqual(await ask(remove, []), { kind: "removed" });
  assert.deepEqual(await ask(remove, [{ pane_id: "p", cwd: "/elsewhere", foreground_cwd: copy.startFolder }]),
    { kind: "kept", line: "A terminal is still open there.", folder: copy.root });
  const make = { op: "make", attemptId: "start-1", lane: "a", ticket: "ABC-1", kind: "codex", workingDirectory: "/main/sub" };
  const before = removals;
  assert.deepEqual(await ask(make, []), { kind: "refused", line: "Codex trust for the copy could not be written." });
  assert.equal(removals, before + 1);
  removalFails = true;
  assert.deepEqual(await ask(make, []), { kind: "refused", line: `Codex trust for the copy could not be written. Own copy may remain: ${copy.root}` });
  assert.deepEqual(trusted, [copy.startFolder, copy.startFolder]);
  verdict = "stale-fence";
  assert.equal(await ask(remove, []), undefined);
});

void test("a failed lane copy removal says so, and nothing goes once the host was refused", async () => {
  const lines: string[] = [];
  const asked: (string | undefined)[] = [];
  let failing = true;
  const listed = Promise.withResolvers<void>();
  const laneCopies = {
    remove: async (_attemptId: string, inUse: (root: string) => Promise<string | undefined>) => {
      if (failing) throw new Error("fatal: Git's own text");
      listed.resolve();
      await gate.promise;
      asked.push(await inUse("/copies/a").catch((error: Error) => `threw: ${error.message}`));
      return { removed: true };
    },
  } as unknown as NonNullable<ActionExecutorOptions["laneCopies"]>;
  const gate = Promise.withResolvers<void>();
  const client = new FakeDaemonClient();
  client.enqueue("pane.list", { result: { panes: [] } });
  let current = true;
  const world = actionWorld(client, { diagnostics: lines, workspaceTrust: { laneCopies }, isAdmittedLink: () => true,
    fence: { admit: () => ({ kind: current ? "ok" : "stale-fence" }), outstandingChanged: () => undefined } });
  world.executor.receive(actionRequest("lane.copy", { op: "remove", attemptId: "start-1" }, "copy-1"), world.link);
  await flushActionWork();
  assert.deepEqual(successfulResult(world.link), { kind: "refused", line: "Could not take the copy away." });
  failing = false;
  world.executor.receive(actionRequest("lane.copy", { op: "remove", attemptId: "start-1" }, "copy-2"), world.link);
  await listed.promise;
  current = false;
  gate.resolve();
  await flushActionWork();
  assert.deepEqual(asked, ["The host no longer waits for this."]);
});

void test("a lane copy stays where an agent may have started", async () => {
  const laneCopies = {
    remove: async (_attemptId: string, inUse: (root: string) => Promise<string | undefined>) => ({ removed: false, kept: await inUse("/copies/a"), root: "/copies/a" }),
  } as unknown as NonNullable<ActionExecutorOptions["laneCopies"]>;
  const client = new FakeDaemonClient();
  client.enqueue("pane.list", { result: { panes: [] } });
  const world = actionWorld(client, { workspaceTrust: { laneCopies }, isAdmittedLink: () => true,
    fence: { admit: () => ({ kind: "ok" }), outstandingChanged: () => undefined },
    // The copy's own ID names no launch; only the start's ID does.
    startAttempts: { launchMayBeWritten: (id: string) => id === "start-1" } as unknown as NonNullable<ActionExecutorOptions["startAttempts"]> });
  world.executor.receive(actionRequest("lane.copy", { op: "remove", attemptId: "copy-of-start-1", startId: "start-1" }, "copy-1"), world.link);
  await flushActionWork();
  assert.deepEqual(successfulResult(world.link), { kind: "kept", line: "An agent may have started there.", folder: "/copies/a" });
});

void test("after the last look a lane copy call is never answered as refused", async () => {
  for (const late of ["deadline", "fence", "failure"] as const) {
    const looked = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const laneCopies = {
      remove: async (_attemptId: string, inUse: (root: string) => Promise<string | undefined>) => {
        await inUse("/copies/a");
        looked.resolve();
        await gate.promise;
        if (late === "failure") throw new Error("removal cut off");
        return { removed: true };
      },
    } as unknown as NonNullable<ActionExecutorOptions["laneCopies"]>;
    const client = new FakeDaemonClient();
    client.enqueue("pane.list", { result: { panes: [] } });
    let current = true;
    const world = actionWorld(client, { workspaceTrust: { laneCopies }, isAdmittedLink: () => true,
      fence: { admit: () => ({ kind: current ? "ok" : "stale-fence" }), outstandingChanged: () => undefined } });
    world.executor.receive(actionRequest("lane.copy", { op: "remove", attemptId: "start-1" }, "copy-1"), world.link);
    await looked.promise;
    if (late === "deadline") world.clock.advance(MAX_BUDGET_MILLISECONDS + 1);
    if (late === "fence") current = false;
    gate.resolve();
    await flushActionWork();
    assert.equal(replies(world.link)[0]?.outcome, late === "fence" ? "ok" : "unknown", late);
  }
});

void test("only an effort key that reached its pane is reported", async () => {
  const client = new FakeDaemonClient();
  client.enqueue("pane.send_keys", { result: { type: "ok" } });
  client.enqueue("pane.send_keys", { result: { type: "ok" } });
  client.enqueue("pane.send_keys", { error: new HerdrDaemonResponseError("pane_not_found", "pane not found") });
  const sent: string[] = [];
  const world = actionWorld(client, { terminals: { onEffortKey: (paneId) => sent.push(paneId) } });
  world.executor.receive(actionRequest("pane.keys", { paneId: "pane-a", keys: ["enter"] }, "enter"), world.link);
  await flushActionWork();
  world.executor.receive(actionRequest("pane.keys", { paneId: "pane-b", keys: ["shift+down"] }, "effort"), world.link);
  await flushActionWork();
  world.executor.receive(actionRequest("pane.keys", { paneId: "pane-c", keys: ["shift+up"] }, "gone"), world.link);
  await flushActionWork();
  assert.deepEqual(sent, ["pane-b"]);
});

void test("agent.prompt with delivery falls back to plain send when agent is at rest before typing or before picking keys", async () => {
  const RULE = "─".repeat(60);
  const codexEmpty = [RULE, " \u001b[1m›\u001b[0m \u001b[2mAsk Codex to do anything\u001b[0m", RULE].join("\n");
  const claudeEmpty = [RULE, "❯\u00a0", RULE].join("\n");
  const claudeDraft = [RULE, "❯\u00a0finished mid-paste", RULE].join("\n");

  // 1. Agent already idle before typing -> plain agent.prompt, zero pane.send_text or mid-turn pane.send_keys
  const idleClient = new FakeDaemonClient();
  const idleAgent = { agent: "codex", agent_status: "idle", agent_session: { agent: "codex", value: "session-a" }, terminal_id: "term-a", pane_id: "pane-a" };
  idleClient.enqueue("agent.get", { result: { agent: idleAgent } });
  idleClient.enqueue("agent.get", { result: { agent: idleAgent } });
  idleClient.enqueue("pane.read", { result: { read: { text: codexEmpty } } });
  idleClient.enqueue("agent.prompt", { result: { type: "agent_prompted", agent: idleAgent } });
  const idleWorld = actionWorld(idleClient, { platform: "win32" });
  idleWorld.executor.receive(actionRequest("agent.prompt", { paneId: "pane-a", text: "plain at rest", delivery: "queue" }, "idle-plain"), idleWorld.link);
  while (replies(idleWorld.link).length === 0) await new Promise(setImmediate);
  assert.equal(replies(idleWorld.link)[0]?.outcome, "ok");
  assert.equal(idleClient.calls.filter((call) => call.method === "agent.prompt" && call.written).length, 1);
  assert.equal(idleClient.calls.filter((call) => call.method === "pane.send_text" && call.written).length, 0);
  assert.equal(idleClient.calls.filter((call) => call.method === "pane.send_keys" && call.written).length, 0);

  // 2. Agent working at admission, finishes to "done" while pasting -> pre-key check picks ["enter"] instead of mid-turn keys
  const raceClient = new FakeDaemonClient();
  const claudeWorking = { agent: "claude", agent_status: "working", agent_session: { agent: "claude", value: "session-a" }, terminal_id: "term-a", pane_id: "pane-a" };
  const claudeDone = { ...claudeWorking, agent_status: "done" };
  raceClient.enqueue("agent.get", { result: { agent: claudeWorking } });
  raceClient.enqueue("agent.get", { result: { agent: claudeWorking } });
  raceClient.enqueue("pane.read", { result: { read: { text: claudeEmpty } } });
  raceClient.enqueue("pane.send_text", { result: { type: "ok" } });
  raceClient.enqueue("agent.get", { result: { agent: claudeWorking } });
  raceClient.enqueue("pane.read", { result: { read: { text: claudeDraft } } });
  raceClient.enqueue("agent.get", { result: { agent: claudeDone } });
  raceClient.enqueue("pane.read", { result: { read: { text: claudeDraft } } });
  raceClient.enqueue("pane.send_keys", { result: { type: "ok" } });
  raceClient.enqueue("agent.get", { result: { agent: claudeDone } });
  raceClient.enqueue("pane.read", { result: { read: { text: claudeEmpty } } });
  const raceClock = new FakeClock();
  const raceWorld = actionWorld(raceClient, {
    clock: raceClock,
    platform: "win32",
    timer: (callback, delayMs) => {
      const cancel = raceClock.timer(callback, delayMs);
      if (delayMs <= 2_000) setImmediate(() => { raceClock.advance(delayMs); raceClock.runDueTimers(); });
      return cancel;
    },
  });
  raceWorld.executor.receive(actionRequest("agent.prompt", { paneId: "pane-a", text: "finished mid-paste", delivery: "now" }, "rest-before-key"), raceWorld.link);
  while (replies(raceWorld.link).length === 0) await new Promise(setImmediate);
  assert.equal(replies(raceWorld.link)[0]?.outcome, "ok");
  assert.deepEqual(raceClient.calls.filter((call) => call.method === "pane.send_keys" && call.written).map((call) => call.params.keys), [["enter"]]);

  // 3. Done/idle at waitForDeliveryDraftBeforeKey, working at beforeWrite -> last look picks delivery.spec.keys, not ["enter"]
  const reverseClient = new FakeDaemonClient();
  const codexWorking = { agent: "codex", agent_status: "working", agent_session: { agent: "codex", value: "session-a" }, terminal_id: "term-a", pane_id: "pane-a" };
  const codexDone = { ...codexWorking, agent_status: "done" };
  const codexDraft = [RULE, " \u001b[1m›\u001b[0m reversed", RULE].join("\n");
  reverseClient.enqueue("agent.get", { result: { agent: codexWorking } });
  reverseClient.enqueue("agent.get", { result: { agent: codexWorking } });
  reverseClient.enqueue("pane.read", { result: { read: { text: codexEmpty } } });
  reverseClient.enqueue("pane.send_text", { result: { type: "ok" } });
  reverseClient.enqueue("agent.get", { result: { agent: codexDone } });
  reverseClient.enqueue("pane.read", { result: { read: { text: codexDraft } } });
  reverseClient.enqueue("agent.get", { result: { agent: codexWorking } });
  reverseClient.enqueue("pane.read", { result: { read: { text: codexDraft } } });
  reverseClient.enqueue("pane.send_keys", { result: { type: "ok" } });
  reverseClient.enqueue("agent.get", { result: { agent: codexWorking } });
  reverseClient.enqueue("pane.read", { result: { read: { text: codexEmpty } } });
  const reverseClock = new FakeClock();
  const reverseWorld = actionWorld(reverseClient, {
    clock: reverseClock,
    platform: "win32",
    timer: (callback, delayMs) => {
      const cancel = reverseClock.timer(callback, delayMs);
      if (delayMs <= 2_000) setImmediate(() => { reverseClock.advance(delayMs); reverseClock.runDueTimers(); });
      return cancel;
    },
  });
  reverseWorld.executor.receive(actionRequest("agent.prompt", { paneId: "pane-a", text: "reversed", delivery: "queue" }, "working-before-key"), reverseWorld.link);
  while (replies(reverseWorld.link).length === 0) await new Promise(setImmediate);
  assert.equal(replies(reverseWorld.link)[0]?.outcome, "ok");
  assert.deepEqual(reverseClient.calls.filter((call) => call.method === "pane.send_keys" && call.written).map((call) => call.params.keys), [["tab"]]);

  // 4. Finished before connector's first look with verifySubmission: true -> runs plain text submission check (reports held when draft remains in Claude box)
  const plainCheckClient = new FakeDaemonClient();
  const claudeIdle = { agent: "claude", agent_status: "idle", agent_session: { agent: "claude", value: "session-a" }, terminal_id: "term-a", pane_id: "pane-a" };
  const claudeStuckDraft = [RULE, "❯\u00a0still in line", RULE].join("\n");
  plainCheckClient.enqueue("agent.get", { result: { agent: claudeIdle } });
  plainCheckClient.enqueue("agent.get", { result: { agent: claudeIdle } });
  plainCheckClient.enqueue("pane.read", { result: { read: { text: claudeEmpty } } });
  plainCheckClient.enqueue("agent.get", { result: { agent: claudeIdle } });
  plainCheckClient.enqueue("pane.read", { result: { read: { text: claudeEmpty } } });
  plainCheckClient.enqueue("agent.prompt", { result: { type: "agent_prompted", agent: claudeIdle } });
  for (let check = 0; check < 3; check += 1) {
    plainCheckClient.enqueue("agent.get", { result: { agent: claudeIdle } });
    plainCheckClient.enqueue("pane.read", { result: { read: { text: claudeStuckDraft } } });
  }
  const plainClock = new FakeClock();
  const plainWorld = actionWorld(plainCheckClient, {
    clock: plainClock,
    platform: "win32",
    timer: (callback, delayMs) => {
      const cancel = plainClock.timer(callback, delayMs);
      if (delayMs <= 2_000) setImmediate(() => { plainClock.advance(delayMs); plainClock.runDueTimers(); });
      return cancel;
    },
  });
  plainWorld.executor.receive(actionRequest("agent.prompt", { paneId: "pane-a", text: "still in line", delivery: "queue", verifySubmission: true }, "rest-plain-verify"), plainWorld.link);
  while (replies(plainWorld.link).length === 0) await new Promise(setImmediate);
  assert.equal(replies(plainWorld.link)[0]?.outcome, "ok");
  assert.equal((successfulResult(plainWorld.link) as { submission?: string }).submission, "held");
});

void test("agy delivery sends Enter for +lines and CRLF/LF chars paste placeholders instead of aborting", async () => {
  const RULE = "─".repeat(60);
  const agyEmpty = ansiFixture("agy-1.6.4-empty-ansi");
  const agyWorking = {
    agent: "agy",
    agent_status: "working",
    agent_session: { agent: "agy", value: "session-a" },
    terminal_id: "term-a",
    pane_id: "pane-a",
  };
  const agyPlaceholderScreen = (placeholder: string) => [
    RULE,
    `\u001b[38;2;138;180;248m>\u001b[0m ${placeholder}`,
    RULE,
    "  Gemini 4 Neon · high",
  ].join("\n");

  const multiLine28 = Array.from({ length: 28 }, (_, index) => `line ${String(index + 1)}`).join("\n");
  const crlfLong = `${"a".repeat(550)}\r\n${"b".repeat(553)}`;
  const cases = [
    { id: "agy-multiline-paste", text: multiLine28, placeholder: "[Pasted text #1 +27 lines]" },
    { id: "agy-total-lines-paste", text: multiLine28, placeholder: "[Pasted text #1 +28 lines]" },
    { id: "agy-crlf-chars-paste", text: crlfLong, placeholder: "[Pasted text #1 1105 chars]" },
    { id: "agy-too-few-lines", text: multiLine28, placeholder: "[Pasted text #1 +26 lines]", refused: true },
    { id: "agy-too-many-lines", text: multiLine28, placeholder: "[Pasted text #1 +29 lines]", refused: true },
    { id: "agy-single-line", text: "one line", placeholder: "[Pasted text #1 +1 line]", refused: true },
  ] as const;

  const geminiHome = mkdtempSync(join(tmpdir(), "cairn-gemini-paste-"));
  try {
    for (const testCase of cases) {
      const client = new FakeDaemonClient();
      const draftScreen = agyPlaceholderScreen(testCase.placeholder);
      client.enqueue("agent.get", { result: { agent: agyWorking } });
      client.enqueue("pane.process_info", { result: { process_info: {
        foreground_process_group_id: 101,
        foreground_processes: [{ pid: 101, cwd: geminiHome, argv: ["agy"] }],
      } } });
      client.enqueue("agent.get", { result: { agent: agyWorking } });
      client.enqueue("pane.read", { result: { read: { text: agyEmpty } } });
      client.enqueue("pane.send_text", { result: { type: "ok" } });
      client.enqueue("agent.get", { result: { agent: agyWorking } });
      client.enqueue("pane.read", { result: { read: { text: draftScreen } } });
      if ("refused" in testCase) {
        for (let attempt = 0; attempt < 40; attempt += 1) {
          client.enqueue("agent.get", { result: { agent: agyWorking } });
          client.enqueue("pane.read", { result: { read: { text: draftScreen } } });
        }
      } else {
        client.enqueue("agent.get", { result: { agent: agyWorking } });
        client.enqueue("pane.read", { result: { read: { text: draftScreen } } });
        client.enqueue("pane.send_keys", { result: { type: "ok" } });
        client.enqueue("agent.get", { result: { agent: agyWorking } });
        client.enqueue("pane.read", { result: { read: { text: agyEmpty } } });
      }
      const clock = new FakeClock();
      const world = actionWorld(client, {
        clock,
        platform: "darwin",
        geminiHome,
        timer: (callback, delayMs) => {
          const cancel = clock.timer(callback, delayMs);
          if (delayMs <= 400) setImmediate(() => { clock.advance(delayMs); clock.runDueTimers(); });
          return cancel;
        },
      });
      world.executor.receive(actionRequest("agent.prompt", { paneId: "pane-a", text: testCase.text, delivery: "queue" }, testCase.id), world.link);
      while (replies(world.link).length === 0) await new Promise(setImmediate);
      assert.equal(replies(world.link)[0]?.outcome, "ok", testCase.id);
      assert.equal((successfulResult(world.link) as { submission?: string }).submission, "refused" in testCase ? "held" : "confirmed", testCase.id);
      assert.deepEqual(
        client.calls.filter((call) => call.method === "pane.send_keys" && call.written).map((call) => call.params.keys),
        "refused" in testCase ? [] : [["enter"]],
        testCase.id,
      );
    }
  } finally {
    rmSync(geminiHome, { recursive: true, force: true });
  }
});

const deliveryFailures = [
  { mode: "changed", title: "Gemini rechecks the occupant before writing Enter", stage: "before-write", reason: "occupant-changed", agentReads: 4, screenReads: 2 },
  { mode: "hidden-below", title: "Gemini reports hidden rows below the composer and writes no Enter", stage: "wait", reason: "scrolled-up", agentReads: 3 },
  { mode: "no-poll-budget", title: "Gemini reserves the final check and reply before its first poll", stage: "wait", reason: "deadline-exceeded", agentReads: 2, screenReads: 1 },
  { mode: "last-poll", title: "Gemini stops before a pause that would spend the remaining poll budget", stage: "wait", reason: "screen-empty",
    agentReads: 3, screenReads: 2, stop: "deadline-exceeded" },
  { mode: "poll-agent-timeout", title: "Gemini stops polling when the occupant read spends the wait budget", stage: "wait", reason: "deadline-exceeded", agentReads: 3, screenReads: 1 },
  { mode: "final-agent-timeout", title: "Gemini stops the final check when its occupant read spends the budget", stage: "before-write", reason: "deadline-exceeded", agentReads: 4, screenReads: 2 },
  { mode: "local-deadline", title: "Gemini treats a local poll deadline as a timeout", stage: "wait", reason: "deadline-exceeded", agentReads: 3, screenReads: 2,
    errorKind: "deadline-exceeded" },
  { mode: "transport", title: "Gemini reports a transport failure without exposing diagnostic sentinels", stage: "before-write", reason: "herdr-error",
    agentReads: 4, screenReads: 3, errorKind: "transport" },
] as const;

function geminiPasteFixture(context: TestContext, initialSession: string | undefined) {
  const home = mkdtempSync(join(tmpdir(), "cairn-gemini-paste-guard-"));
  context.after(() => rmSync(home, { recursive: true, force: true }));
  const client = new FakeDaemonClient();
  const clock = new FakeClock();
  const world = actionWorld(client, { clock, platform: "darwin", geminiHome: home, timer: (callback, delayMs) => {
    const cancel = clock.timer(callback, delayMs);
    if (delayMs <= 400) setImmediate(() => { clock.advance(delayMs); clock.runDueTimers(); });
    return cancel;
  } });
  const agent = { agent: "agy", agent_status: "working", pane_id: "pane-a", terminal_id: "term-a" };
  client.enqueue("agent.get", { result: { agent: { ...agent, agent_session: { agent: "agy", value: initialSession } } } });
  for (let read = 0; read < 4; read += 1) {
    client.enqueue("agent.get", { result: { agent: { ...agent, agent_session: { agent: "agy", value: "session-a" } } } });
  }
  client.enqueue("pane.process_info", { result: { process_info: { foreground_process_group_id: 101,
    foreground_processes: [{ pid: 101, cwd: home, argv: ["agy"] }] } } });
  return { client, submit: async (text: string) => {
    world.executor.receive(actionRequest("agent.prompt", { paneId: "pane-a", text, delivery: "queue" }, "gemini-paste-guard"), world.link);
    await until(() => replies(world.link).length > 0, context.signal);
    return refusalReason(world.link);
  } };
}

void test("Gemini refuses a draft typed before paste admission", async context => {
  const { client, submit } = geminiPasteFixture(context, "session-a");
  const read = { text: agyScreen([""], false) };
  client.enqueue("pane.read", { result: { read } });
  client.enqueue("pane.send_text", { result: { type: "ok" }, beforeAdmission: () => { read.text = agyScreen(["operator draft"], false); } });
  assert.deepEqual(await submit("new prompt"), { code: "prompt-draft-present", inputLine: { rows: ["operator draft"] } });
  assert.equal(client.calls.some(call => call.method === "pane.send_text" && call.written), false);
});

void test("Gemini refuses scrolled delivery when the initial session is missing", async context => {
  const { client, submit } = geminiPasteFixture(context, undefined);
  const suffix = ["visible first draft row ".repeat(3).trim(), "visible second draft row ".repeat(3).trim()];
  const empty = agyScreen([""], false);
  const scrolled = agyScreen(["\u2191 1 more line", ...suffix], false);
  for (const text of [empty, scrolled, scrolled, empty]) client.enqueue("pane.read", { result: { read: { text } } });
  for (const method of ["pane.send_text", "pane.send_keys"]) client.enqueue(method, { result: { type: "ok" } });
  assert.equal((await submit(["hidden prefix", ...suffix].join("\n")) as { code?: string } | undefined)?.code, "not-found");
  assert.equal(client.calls.some(call => (call.method === "pane.send_text" || call.method === "pane.send_keys") && call.written), false);
});

function scriptGeminiDeliveryScreens(client: FakeDaemonClient, mode: typeof deliveryFailures[number]["mode"] | "success",
  outcome: "held" | "confirmed", screens: Readonly<{ empty: string; scrolled: string; scrolledUp: string }>, errorSentinel: string): void {
  const enqueue = (screen: string) => client.enqueue("pane.read", { result: { read: { text: screen } } });
  enqueue(screens.empty);
  switch (mode) {
    case "hidden-below":
      enqueue(screens.scrolledUp);
      return;
    case "last-poll":
      enqueue(screens.empty);
      return;
    case "local-deadline":
      client.enqueue("pane.read", { error: new HerdrDaemonClientError("deadline-exceeded", errorSentinel) });
      return;
    default:
      break;
  }
  if (outcome === "confirmed") {
    for (let read = 0; read < 30; read += 1) enqueue(screens.empty);
  }
  enqueue(screens.scrolled);
  if (mode === "transport") {
    client.enqueue("pane.read", { error: new HerdrDaemonClientError("transport", errorSentinel) });
    return;
  }
  enqueue(screens.scrolled);
  for (let read = 0; read < 3; read += 1) enqueue(outcome === "held" ? screens.scrolled : screens.empty);
}

function assertGeminiDeliveryHold(scenario: typeof deliveryFailures[number], client: FakeDaemonClient,
  diagnosticCalls: readonly [message: string, error?: unknown][], clock: FakeClock): void {
  assert.equal(client.calls.filter(call => call.method === "agent.get").length, scenario.agentReads);
  if ("screenReads" in scenario) assert.equal(client.calls.filter(call => call.method === "pane.read").length, scenario.screenReads);
  const stops = diagnosticCalls.filter(([message]) => message.includes("stage="));
  assert.equal(stops.length, 1);
  assert.equal(stops[0]!.length, 1);
  const [message] = stops[0]!;
  assert.match(message, new RegExp(`stage=${scenario.stage} reason=${scenario.reason}\\b`, "u"));
  if ("errorKind" in scenario) assert.ok(message.includes(`herdrKind=${scenario.errorKind}`));
  if (scenario.mode === "hidden-below") assert.match(message, /hiddenBelow=2\b/u);
  if ("stop" in scenario) {
    assert.ok(message.includes(`stop=${scenario.stop}`));
    assert.equal(clock.nowMs, 0);
  }
}

for (const scenario of [
  { title: "Gemini waits past two seconds for a scrolled suffix and submits it", outcome: "confirmed" },
  { title: "Gemini reports a matching scrolled suffix still standing after Enter as held", outcome: "held" },
  ...deliveryFailures,
] as const) {
  void test(scenario.title, async context => {
    const home = mkdtempSync(join(tmpdir(), "cairn-gemini-delivery-"));
    context.after(() => rmSync(home, { recursive: true, force: true }));
    const client = new FakeDaemonClient();
    const clock = new FakeClock();
    const diagnosticCalls: [message: string, error?: unknown][] = [];
    const promptSentinel = "synthetic-private-prompt";
    const screenSentinel = "synthetic-private-screen";
    const errorSentinel = "synthetic-private-error";
    const suffix = ["visible first draft row ".repeat(3).trim(), "visible second draft row ".repeat(3).trim()];
    const text = [promptSentinel, ...suffix].join("\n");
    const agent = { agent: "agy", agent_status: "working", pane_id: "pane-a", terminal_id: "term-a",
      agent_session: { agent: "agy", value: "session-a" } };
    const mode = "mode" in scenario ? scenario.mode : "success";
    const outcome = "outcome" in scenario ? scenario.outcome : "held";
    const budgetMs = mode === "no-poll-budget" ? 1_000 : mode === "last-poll" ? 1_050 : 8_000;
    client.enqueue("pane.process_info", { result: { process_info: { foreground_process_group_id: 101,
      foreground_processes: [{ pid: 101, cwd: home, argv: ["agy"] }] } } });
    for (let read = 1; read <= 7; read += 1) {
      client.enqueue("agent.get", { result: { agent: mode === "changed" && read === 4
        ? { ...agent, agent_session: { ...agent.agent_session, value: "different-session" } } : agent },
      afterAdmission: () => {
        if (mode === "poll-agent-timeout" && read === 3) clock.advance(5_000);
        if (mode === "final-agent-timeout" && read === 4) clock.advance(750);
      } });
    }
    scriptGeminiDeliveryScreens(client, mode, outcome, {
      empty: agyScreen([""], false),
      scrolled: `${screenSentinel}\n${agyScreen(["\u2191 1 more line", ...suffix], false)}`,
      scrolledUp: agyScreen([screenSentinel, ...suffix, "\u2193 2 more lines"], false),
    }, errorSentinel);
    client.enqueue("pane.send_text", { result: { type: "ok" } });
    client.enqueue("pane.send_keys", { result: { type: "ok" } });
    const world = actionWorld(client, { clock, platform: "darwin", geminiHome: home, diagnosticCalls,
      maxBudgetMilliseconds: budgetMs, timer: (callback, delayMs) => {
        const cancel = clock.timer(callback, delayMs);
        if (delayMs <= 400) setImmediate(() => { clock.advance(delayMs); clock.runDueTimers(); });
        return cancel;
      } });
    world.executor.receive(actionRequest("agent.prompt", { paneId: "pane-a", text, delivery: "queue" }, "gemini-delivery", budgetMs), world.link);
    await until(() => replies(world.link).length > 0, context.signal);
    assert.deepEqual(successfulResult(world.link), { accepted: true, submission: outcome });
    assert.deepEqual(client.calls.filter(call => call.method === "pane.send_keys" && call.written).map(call => call.params.keys),
      "outcome" in scenario ? [["enter"]] : []);
    if ("outcome" in scenario) assert.equal(client.calls.find(call => call.method === "pane.send_keys")?.deadlineAt(), budgetMs - 250);
    if ("reason" in scenario) assertGeminiDeliveryHold(scenario, client, diagnosticCalls, clock);
    const detail = inspect(diagnosticCalls, { depth: null });
    for (const sentinel of [promptSentinel, screenSentinel, errorSentinel]) assert.ok(!detail.includes(sentinel));
  });
}
