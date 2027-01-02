import { AgentProcessReader } from "../src/agent-process-reader.ts";
import { museLaunch } from "../src/muse-launch-env.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { paidConversationsPath } from "../src/paid-conversations.ts";
import { closeSync, openSync, readFileSync, realpathSync, renameSync } from "node:fs";
import { mkdir, symlink, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { inspect } from "node:util";
import fc from "fast-check";
import { AGENT_SWITCH_REFUSALS, parseConnectorFrame, parseSidecarFrame, type ConnectorActionReplyFrame, type TrustSeedOutcome } from "@cairn/contract/fleet";
import { HerdrDaemonClientError, HerdrDaemonResponseError, type DaemonRequestOptions } from "@cairn/herdr-client";

import {
  AgentIdentityCache,
  deleteAgentIdentity,
  rewriteIdentityHints,
  readAgentIdentities,
  recordAgentIdentity,
  recordSessionRotations,
  saveAgentSwitch,
  relaunchAgentIdentity,
  resolveAgentIdentitiesPath,
  type AgentIdentityRecord,
  completeAgentSwitch,
  cancelAgentSwitch,
  updateAgentSwitch,
} from "../src/agent-identities.ts";
import { stampFeedEvent } from "../src/agent-identity-binder.ts";
import { isolatedGitCredentials } from "../../../test-support/isolated-git-credentials.mts";
import { systemGitRunner } from "../src/corpus/publication-collector.ts";
import { GitHubWorktreeRefusal, probeGitHubWorktree, writeGitRelayConfig } from "../src/github-lane-environment.ts";
import { ActionExecutor, type ActionControlLink, type AgentIdentityPort } from "../src/actions/executor.ts";
import { codexCorpusMcpFlags, type LaunchFlagOutcome } from "../src/actions/launch-flags.ts";
import { profileDigest } from "../src/agent-profile.ts";
import { createSessionSettingsReader, type SessionSettingsReader } from "../src/session-settings.ts";
import { writeClaudeProfileFile } from "../src/claude-profile-selection.ts";
import { FleetGatewayFollower } from "../src/fleet-gateway-follower.ts";
import { LaunchRouteTable } from "../src/launch-routes.ts";
import { StartAttempts } from "../src/actions/start-attempts.ts";
import { UnroutedGemini } from "../src/actions/unrouted-gemini.ts";
import { geminiRefusalVerdict } from "../src/gemini-restart.ts";
import { HerdrRun } from "../src/herdr-run.ts";
import { LocalResumeRefusal, parseLocalResume, requestLocalResume } from "../src/local-resume.ts";
import { checkRunTrust } from "../src/trust/muse-trust.ts";
import { seedCodexTrust } from "../src/trust/codex-trust.ts";
import { RestartSweep } from "../src/restart-sweep.ts";
import { deriveLaneStartKey } from "../src/local-socket.ts";
import { launchArgsWith } from "../src/model-gateway/index.ts";
import { ClaudeSettingsFiles } from "../src/model-gateway/claude-settings-files.ts";
import { GatewayLaunchRoute } from "../src/model-gateway/launch-route.ts";
import { startSpawnRelayListener } from "../src/spawn-relay.ts";
import { GITHUB_HOST, resolveSpawnRelaySocketPath, type CairnConfig } from "@cairn/contract/config";
import { createTrustSeeder } from "../src/bin.ts";
import { FleetConnector, readLegacyLaunchSettings } from "../src/index.ts";
import type { FleetConnectorOptions } from "../src/connector.ts";
import { claudeProjectKey } from "../src/sessions/claude.ts";
import { CodexSessionElsewhere, createSessionLister, SessionListRefusal, type SessionLister } from "../src/sessions/index.ts";
import { clearDispatchRosterParent, forgetDispatchRosterAgent, readWritableDispatchRoster, restoreDispatchRosterParent, setDispatchRosterParent } from "../src/roster-mutation.ts";
import { fakeObservations } from "./support/fake-observation.mts";
import { fakeSocket } from "./support/fake-socket.mts";
import { READINESS_SAMPLE_INTERVAL_MS } from "@cairn/contract/config";
import { checkCodexHookTrust } from "../src/actions/codex-hook-trust.ts";
import { CodexAppServerError } from "../src/transcript/codex/app-server.ts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { isolateProbeGit } from "./support/probe-git-isolation.mts";
import { waitUntil } from "./support/settle.mts";

const NODE_ID = "connector-node";
const MINTED_ID = "7b0e3c1a-4d5f-4a6b-8c7d-9e0f1a2b3c4d";
const SECOND_MINTED_ID = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const KEPT_ID = "5d1c2b3a-6e7f-4a8b-9c0d-1e2f3a4b5c6d";
const SESSION = "2186538d-088b-422f-986e-e12c20b01aaf";
const THREAD = "01a0edd0-1c70-7811-96b6-2015f4e5bb85";
const UUID_TOKEN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/u;

async function until(condition: () => boolean, what: string): Promise<void> {
  assert.equal(await waitUntil(condition, CONNECTOR_TEST_HANG_CEILING_MS), true, `waited for ${what}`);
}

type ListedAgent = Readonly<{ terminal_id: string; pane_id: string; agent: string; agent_session?: Readonly<Record<string, string>> }>;

function listedSession(kind: "claude" | "codex", value: string, terminalId = "term-other", paneId = "w9:p1"): ListedAgent {
  return { terminal_id: terminalId, pane_id: paneId, agent: kind, agent_session: { agent: kind, source: `herdr:${kind}`, kind: "id", value } };
}

/** herdr for these tests: each pane's terminal is `term-<pane>`, and every call is logged. */
class ResumeDaemon {
  workspaceId: string | undefined;
  agyArgv: readonly string[] | undefined;
  shellChildren: readonly string[] = [];
  shellName = "bash";
  readonly prompts: unknown[] = [];
  readonly keys: unknown[] = [];

  private processInfo() {
    const [pid, only] = this.agyArgv === undefined ? [4242, { name: this.shellName }] as const : [5151, { argv: this.agyArgv }] as const;
    return { type: "pane_process_info", process_info: {
      shell_pid: 4242, foreground_process_group_id: pid, foreground_processes: [{ pid, ...only }],
    } };
  }
  public readonly log: string[];
  public readonly starts: Readonly<Record<string, unknown>>[] = [];
  public listed: readonly ListedAgent[] = [];
  public cwd: string | undefined;
  public terminalId: string | undefined;
  public beforeShellSetup: (() => void | Promise<void>) | undefined;
  public shellSetups = 0;
  public readonly shellInputs: string[] = [];
  public runShellSetup?: (text: string) => Promise<void>;
  public runStart?: () => Promise<void>;
  public workspaceEnvironment?: unknown;
  public refuseStartBeforeWrite = false;
  public startAgentSession?: Readonly<Record<string, unknown>>;
  public readonly sessionReports: Readonly<Record<string, unknown>>[] = [];

  public constructor(log: string[]) {
    this.log = log;
  }

  /** Keys and text sent to a pane are kept; anything else is a request this daemon does not serve. */
  private keyed(method: string, params: Readonly<Record<string, unknown>>): Promise<Readonly<Record<string, unknown>>> {
    if (method !== "pane.send_text" && method !== "pane.send_keys") return Promise.reject(new Error(`unexpected ${method}`));
    this.keys.push([method, params.text ?? params.keys]);
    return Promise.resolve({ type: "ok" });
  }

  public async request(
    _nodeId: string,
    method: string,
    params: Readonly<Record<string, unknown>>,
    _expected: string,
    options?: DaemonRequestOptions,
  ): Promise<Readonly<Record<string, unknown>>> {
    this.log.push(method);
    if (method === "agent.list") {
      options?.onAdmitted?.(0);
      return Promise.resolve({ type: "agent_list", agents: this.listed });
    }
    // As the real client does: every request it sends is admitted, a read too.
    if (method === "pane.get" || method === "pane.process_info") options?.onAdmitted?.(0);
    if (method === "pane.get") {
      const reported = this.sessionReports.at(-1);
      return Promise.resolve({
        type: "pane_info",
        pane: {
          pane_id: String(params.pane_id),
          ...(this.workspaceId === undefined ? {} : { workspace_id: this.workspaceId }),
          ...(this.agyArgv === undefined ? {} : { agent: "agy" }),
          cwd: this.cwd,
          terminal_id: this.terminalId ?? `term-${String(params.pane_id)}`,
          ...(reported === undefined
            ? {}
            : { agent_session: { agent: reported.agent, source: reported.source, kind: "id", value: reported.agent_session_id } }),
        },
      });
    }
    if (method === "pane.report_agent_session") {
      this.sessionReports.push(params);
      return Promise.resolve({ type: "ok" });
    }
    if (method === "agent.prompt") {
      await options?.beforeWrite?.();
      this.prompts.push(params);
      return { type: "agent_prompted", agent: { agent: "agy" } };
    }
    if (method === "pane.process_info") return this.processInfo();
    if (method === "workspace.create") {
      this.workspaceEnvironment = params.env;
      return { workspace: { workspace_id: "work" }, root_pane: { pane_id: "w1:p1", terminal_id: "term-w1:p1" } };
    }
    if (method === "pane.send_input") {
      await this.beforeShellSetup?.();
      await options?.beforeWrite?.();
      this.shellSetups++;
      this.shellInputs.push(String(params.text));
      const ready = /'([^']+[\\/]ready)'/u.exec(String(params.text))?.[1] ?? assert.fail("Missing shell setup receipt");
      if (this.runShellSetup === undefined) await writeFile(ready, "");
      else await this.runShellSetup(String(params.text));
      return { type: "ok" };
    }
    if (method !== "agent.start") return await this.keyed(method, params);
    if (this.refuseStartBeforeWrite) {
      return Promise.reject(new HerdrDaemonClientError("feed-unavailable", "generation moved before the write"));
    }
    await options?.beforeWrite?.();
    options?.onAdmitted?.(0);
    await this.runStart?.();
    this.starts.push(params);
    // As herdr does: the new agent lists at once, and its session only later.
    this.listed = [...this.listed, { terminal_id: `term-${String(params.pane_id)}`, pane_id: String(params.pane_id), agent: String(params.kind) }];
    return Promise.resolve({
      type: "agent_started",
      agent: {
        terminal_id: `term-${String(params.pane_id)}`,
        pane_id: String(params.pane_id),
        ...(this.startAgentSession === undefined ? {} : { agent_session: this.startAgentSession }),
      },
    });
  }
}

type FindAnswer = boolean | SessionListRefusal | HerdrDaemonClientError | CodexSessionElsewhere;

function startRecords(directory: string, daemon: ResumeDaemon, options: Readonly<{ startAttempts?: true; socketIdentity?: string | undefined }>,
  clock: () => number, diagnostics: string[]) {
  const attempts = options.startAttempts === true ? new StartAttempts(join(directory, "starts"), NODE_ID) : undefined;
  if (attempts !== undefined) {
    daemon.workspaceId = "work";
  }
  const unrouted = attempts === undefined ? undefined : new UnroutedGemini({
    attempts, coverage: () => ({ served: true, baseUrl: "http://127.0.0.1:18470" }), daemonIdentity: () => "socketIdentity" in options ? options.socketIdentity : "daemon-a",
    read: async (method, params, type) => await daemon.request(NODE_ID, method, params, type),
    listedAgent: () => ({ agent: "agy" }), generation: () => 0, readBirth: () => Promise.resolve(undefined),
    processStartResolutionMs: 1, clock: clock, timer: () => undefined, diagnose: message => diagnostics.push(message),
  });
  return { attempts, unrouted };
}

function admission(options: Readonly<{ admitted?: true; startAttempts?: true }>, unanswered: () => boolean) {
  if (options.admitted !== true) return {};
  const fence = { admit: () => ({ kind: "ok" as const }), outstandingChanged: () => undefined };
  return { isAdmittedLink: unanswered, ...(options.startAttempts === true ? { fence } : {}) };
}

/** The executor's clock and timers, stepped by hand. */
function steppedClock(timers: Map<() => void, number>, now: () => number, move: (stepMs: number) => void) {
  return {
    now,
    /** True once the executor is parked on a timer that falls due within the step. */
    parked: (stepMs: number) => [...timers.values()].some(dueMs => dueMs <= now() + stepMs),
    advance: (stepMs: number) => {
      move(stepMs);
      for (const [fire, dueMs] of [...timers]) if (dueMs <= now() && timers.delete(fire)) fire();
    },
  };
}

function hookTrustPort(codexHookTrust: AgentIdentityPort["codexHookTrust"]) {
  return codexHookTrust === undefined ? {} : { codexHookTrust };
}

const paidGemini = (options: Readonly<{ paidCodex?: true; balancerPort?: number }>) =>
  options.paidCodex === true ? { gemini: { port: options.balancerPort ?? 14446 } } : {};
const paidModelPort = (gateway: GatewayLaunchRoute | undefined) => gateway === undefined ? {} : {
  readPaidModel: (name: string, model: string, _waitMs: number, signal: AbortSignal) => gateway.readPaidModel(name, model, signal),
};
const fleetBalancers = (options: Readonly<{ paidCodex?: true; geminiGateway?: boolean }>) => {
  if (options.paidCodex === true) return { balancers: ["claude" as const, "codex" as const, "gemini" as const] };
  return options.geminiGateway === true ? { balancers: ["gemini" as const] } : {};
};
const stopAfter = (context: test.TestContext, gateway: GatewayLaunchRoute | undefined) => context.after(() => gateway?.stop());
const sessionRoutePort = (codexSessionRoute: ConstructorParameters<typeof ActionExecutor>[0]["codexSessionRoute"]) =>
  codexSessionRoute === undefined ? {} : { codexSessionRoute };

function switchRouteOption(switchRoute: ConstructorParameters<typeof ActionExecutor>[0]["switchRoute"]) {
  return switchRoute === undefined ? {} : { switchRoute };
}

function givenMachine({ platform, museProof }: Readonly<{ platform?: NodeJS.Platform | undefined;
  museProof?: ConstructorParameters<typeof ActionExecutor>[0]["museProof"] }>) {
  return { ...(platform === undefined ? {} : { platform }), ...(museProof === undefined ? {} : { museProof }) };
}

function switchIdentityPort(path: string, reader: AgentProcessReader | undefined): Partial<AgentIdentityPort> {
  return reader === undefined ? {} : {
    saveSwitch: (candidate, checks) => saveAgentSwitch(path, candidate, checks),
    cancelSwitch: (key, assertWanted, unmark, keepClosed) => cancelAgentSwitch(path, key, assertWanted, unmark, keepClosed),
    updateSwitch: (key, change) => updateAgentSwitch(path, key, change),
  };
}

async function world(t: test.TestContext, options: Readonly<{
  find?: FindAnswer;
  lister?: "absent";
  gatewayMember?: "missing" | "configured";
  ownLogins?: true;
  geminiGateway?: boolean;
  corpusMcpFlags?: LaunchFlagOutcome;
  startAttempts?: true;
  socketIdentity?: string | undefined;
  admitted?: true;
  gatewayFailureDetail?: string;
  githubLane?: true;
  githubLaneReady?: () => boolean;
  readGithubWithoutRepository?: () => Promise<string | undefined>;
  causes?: true;
  paidCodex?: true;
  /** Where the paid port finds the balancer that lists the paid models. */
  balancerPort?: number;
  codexSessionRoute?: ConstructorParameters<typeof ActionExecutor>[0]["codexSessionRoute"];
  identities?: "absent";
  codexHookTrust?: AgentIdentityPort["codexHookTrust"];
  relaunch?: typeof relaunchAgentIdentity;
  forget?: typeof deleteAgentIdentity;
  allowBypass?: boolean;
  platform?: NodeJS.Platform;
  museProof?: ConstructorParameters<typeof ActionExecutor>[0]["museProof"];
  staleLeg?: true;
  newCodexThread?: string;
  trustWorkspace?: true | TrustSeedOutcome;
  seedTrust?: ConstructorParameters<typeof ActionExecutor>[0]["seedTrust"];
  claudeLister?: true;
  sessionSettings?: SessionSettingsReader;
  switchRoute?: ConstructorParameters<typeof ActionExecutor>[0]["switchRoute"];
  budgetMs?: number;
  consumedBeforeStartMs?: number;
  windowsLane?: typeof windowsLaneOptions;
  recordRoster?: boolean;
  museRoute?: "absent" | "unverified";
  switchReader?: AgentProcessReader;
  museOpen?: () => Promise<{ sessionId: string; reap: () => Promise<void> }>;
  geminiOpen?: () => Promise<{ sessionId: string; reap: () => Promise<void> }>;
}> = {}) {
  let nowMs = 0;
  const directory = await mkdtemp(join(await realpath(tmpdir()), "cairn-resume-start-"));
  const stores: StartAttempts[] = [];
  // Windows cannot remove a folder that holds an open SQLite file, so the stores close first.
  t.after(async () => {
    for (const store of stores) store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const rosterPath = join(directory, "dispatch-roster.json");
  const path = resolveAgentIdentitiesPath(rosterPath);
  const log: string[] = [];
  const diagnostics: string[] = [];
  const daemon = new ResumeDaemon(log);
  const laneBin = join(directory, "lane-bin");
  if (options.githubLane ?? options.windowsLane !== undefined) await mkdir(laneBin);
  const finds: Array<Readonly<{ kind: string; sessionId: string; resolvedDirectory: string; aliases: readonly string[] }>> = [];
  const identityCache = new AgentIdentityCache(path, () => undefined);
  const identities: AgentIdentityPort = {
    herdrSession: "default", peek: () => identityCache.current(),
    ...hookTrustPort(options.codexHookTrust),
    ...switchIdentityPort(path, options.switchReader),
    read: async () => await readAgentIdentities(path),
    record: async (record, listed) => {
      log.push("record");
      const outcome = await recordAgentIdentity(path, record, listed);
      diagnostics.push(`record ${record.launchPaneId}: ${JSON.stringify(outcome)}`);
      return outcome;
    },
    relaunch: async (request) => {
      log.push("relaunch");
      const pane = request.launch.launchPaneId;
      try {
        const outcome = await (options.relaunch ?? relaunchAgentIdentity)(path, request);
        diagnostics.push(`relaunch ${pane}: ${JSON.stringify(outcome)}`);
        return outcome;
      } catch (error) {
        diagnostics.push(`relaunch ${pane}: ${inspect(error)}`);
        throw error;
      }
    },
    forget: async (cairnAgentId, launchId) => {
      log.push("forget");
      return await (options.forget ?? deleteAgentIdentity)(path, cairnAgentId, launchId);
    },
    newClaudeSessionId: () => {
      log.push("new-claude-session");
      return "00000000-0000-4000-8000-000000000001";
    },
    archiveCodexThread: ({ threadId }) => {
      log.push(`archive ${threadId}`);
      return Promise.resolve();
    },
    openMuseSession: async () => {
      log.push("muse-open");
      if (options.museOpen === undefined) throw new Error("no muse session in this test");
      return await options.museOpen();
    },
    openGeminiSession: async () => {
      log.push("gemini-open");
      if (options.geminiOpen === undefined) throw new Error("no gemini session in this test");
      return await options.geminiOpen();
    },
    openCodexThread: () => {
      log.push("thread-open");
      return options.newCodexThread === undefined ? Promise.reject(new Error("a resume never opens a thread"))
        : Promise.resolve({ threadId: options.newCodexThread, reap: () => { log.push("thread-reap"); return Promise.resolve(); } });
    },
  };
  const claudeHome = join(directory, "claude");
  const sessionLister: SessionLister = options.claudeLister === true ? createSessionLister({
    claudeHome, codexServer: { call: () => Promise.reject(new Error("Expected a Claude lookup")) },
  }) : {
    list: () => Promise.reject(new Error("not listed in these tests")),
    find: async (request) => {
      log.push("find");
      nowMs += options.consumedBeforeStartMs ?? 0;
      finds.push({ kind: request.kind, sessionId: request.sessionId, resolvedDirectory: request.resolvedDirectory, aliases: request.aliases });
      const answer = options.find ?? true;
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
    },
  };
  const frames: string[] = [];
  const link: ActionControlLink = { send: (text: string) => frames.push(text) };
  const timers = new Map<() => void, number>();
  const relayUrl = "wss://localhost";
  const claudeCaCertPath = join(directory, "gateway-ca.pem");
  const route = options.gatewayMember === "configured" ? {
    mode: "client" as const, relayUrl, clientKeyPath: join(directory, "client-key"), codex: { port: 14444 }, claude: { port: 14445, caCertPath: claudeCaCertPath },
    ...paidGemini(options),
  } : undefined;
  const follower = new FleetGatewayFollower({ route, recordPath: join(directory, "fleet-mode.json"), onDiagnostic: () => undefined,
    inspectCa: () => ({ kind: "ok", bundle: "", gatewayNodeId: "gateway-node" }) });
  if (options.gatewayMember !== undefined) follower.acknowledged({ mode: "gateway", gatewayNodeId: "gateway-node", relayUrl,
    ...(fleetBalancers(options)) });
  if (route !== undefined) await writeFile(claudeCaCertPath, "");
  if (options.ownLogins === true) follower.acknowledged({ mode: "own-logins" });
  const gateway = route === undefined ? undefined : new GatewayLaunchRoute({
    ports: { codex: route.codex.port, claude: route.claude.port, ...(route.gemini === undefined ? {} : { gemini: route.gemini.port }) },
    claudeCaCertPath, routeDirectory: directory, paidCodexIngressPortPath: join(directory, "paid-codex-ingress-port"),
    clientKeyPath: route.clientKeyPath, readKey: () => ({ kind: "read", key: "sample", identity: "fixture" }),
    paidConversationsPath: paidConversationsPath(directory), onDiagnostic: message => diagnostics.push(message),
    windowsPrivacy: { fileIsPrivate: () => Promise.resolve(true), makePrivateDirectory: () => Promise.resolve(true), writePrivateFile: () => Promise.resolve(true) },
  });
  gateway?.geminiUpstreamBound();
  stopAfter(t, gateway);
  const { attempts, unrouted } = startRecords(directory, daemon, options, () => nowMs, diagnostics);
  if (attempts !== undefined) stores.push(attempts);
  const launchTable = new LaunchRouteTable(undefined);
  const settings = new ClaudeSettingsFiles({ routeDirectory: directory });
  const executor = new ActionExecutor({
    agentProfileStateRoot: directory,
    paidConversationsPath: paidConversationsPath(directory),
    ...paidModelPort(gateway),
    ownSignIn: () => follower.usesOwnSignIn(),
    ...sessionRoutePort(options.codexSessionRoute),
    supportsStartRefusalCause: () => options.causes === true,
    corpusMcpFlags: () => options.corpusMcpFlags ?? { accepted: true, flags: [] },
    ...(attempts === undefined ? {} : { startAttempts: attempts, unroutedGemini: unrouted, supportsStartRefusalCause: () => true,
      processTable: shellProcessTable(daemon) }),
    launchRoute: withMuseRoute(follower.launchRoute((account, kind, paneId, wait, cwd, managed, requireGateway) => gateway === undefined ? { accepted: true, flags: [],
        ...(kind === "gemini" ? { managedRoute: { label: "Own login", revision: "fixture", native: "gemini" as const } } : {}) }
      : launchArgsWith(account, launchTable, {
        route: gateway,
        probe: () => Promise.resolve(options.gatewayFailureDetail === undefined ? { reachable: true }
          : { reachable: false, hop: "relay", detail: options.gatewayFailureDetail }),
      }, kind, paneId, wait, settings, directory, cwd, undefined, undefined, managed, requireGateway)), options.museRoute),
    ...(options.githubLane === true ? { githubLaneCommands: laneBin, platform: "linux" as const, supportsStartRefusalCause: () => true } : {}),
    ...givenMachine(options),
    startProcessReader: options.switchReader,
    ...(options.museProof?.back === undefined ? {} : { museRead: true, environment: { XDG_DATA_HOME: directory } }),
    githubLaneReady: options.githubLaneReady,
    readGithubWithoutRepository: options.readGithubWithoutRepository,
    ...options.windowsLane?.(laneBin),
    currentLaunchConnection: () => ({ link, generation: 0 }),
    agentCliPresence: () => ({ claude: "present", codex: "present", muse: "present", gemini: "present" }),
    onDiagnostic: (message, error) => diagnostics.push(error === undefined ? message : `${message}: ${inspect(error)}`),
    clock: () => nowMs,
    ...(options.trustWorkspace !== undefined ? { seedTrust: () => {
      log.push("trust");
      return Promise.resolve(options.trustWorkspace === true ? ("already-trusted" as const) : options.trustWorkspace!);
    } } : {}),
    ...(options.seedTrust === undefined ? {} : { seedTrust: options.seedTrust }),
    nodeId: NODE_ID,
    client: daemon,
    maxBudgetMilliseconds: 600_000,
    maxOutstandingActions: 8,
    isCurrentLink: (candidate) => options.staleLeg !== true && candidate === link,
    // Only the workspace create is admitted: an admitted agent.start would need a real pane shell.
    ...admission(options, () => frames.length === 0),
    timer: (callback, delayMs) => {
      timers.set(callback, nowMs + delayMs);
      // A shell sample steps the clock by itself, so a start that waits for its shell needs no hand stepping.
      if (delayMs > POLL_STEP_MS && delayMs <= READINESS_SAMPLE_INTERVAL_MS) setImmediate(() => {
        if (!timers.delete(callback)) return;
        nowMs += delayMs;
        callback();
      });
      return () => timers.delete(callback);
    },
    ...(options.identities === "absent" ? {} : { identities }),
    ...(options.recordRoster === true ? { rosterMutation: {
      setParent: async (entry) => await setDispatchRosterParent({ rosterPath }, entry),
      clearParent: async (entry) => await clearDispatchRosterParent({ rosterPath }, entry),
      restoreParent: async (entry) => await restoreDispatchRosterParent({ rosterPath }, entry),
      forgetAgent: async (entry) => await forgetDispatchRosterAgent({ rosterPath }, entry),
    } } : {}),
    ...(options.lister === "absent" ? {} : { sessionLister }),
    ...(options.sessionSettings === undefined ? {} : { sessionSettings: options.sessionSettings }),
    ...(options.allowBypass === undefined ? {} : { allowBypass: options.allowBypass }),
    ...switchRouteOption(options.switchRoute),
  });
  const receive = (payload: Readonly<Record<string, unknown>>, requestId = "resume-1", action = "agent.start" as "agent.start" | "workspace.create" | "bulk-move.hold") => {
    executor.receive({
      type: "connector.action.request",
      requestId,
      nodeId: NODE_ID,
      budgetMs: options.budgetMs ?? 5_000,
      fence: 0,
      daemonGeneration: 0,
      action,
      payload: payload as never,
    }, link);
  };
  const reply = (index = 0) => JSON.parse(frames[index] ?? "{}") as {
    requestId?: string;
    outcome?: string;
    reason?: Extract<ConnectorActionReplyFrame, { reason: unknown }>["reason"];
    result?: Record<string, unknown>;
  };
  const records = async (): Promise<readonly AgentIdentityRecord[]> => {
    const read = await readAgentIdentities(path);
    return read.kind === "ok" ? read.records : [];
  };
  const passDeadline = () => { nowMs += 600_000; for (const fire of [...timers.keys()]) fire(); };
  const clock = steppedClock(timers, () => nowMs, stepMs => { nowMs += stepMs; });
  const replied = async (count = 1): Promise<void> => await until(() => frames.length >= count, `${String(count)} replies`);
  const launchedKeys = async (): Promise<unknown[]> => (await readdir(directory)).filter((name) => /^claude-.*\.json$/u.test(name))
    .map((name) => (JSON.parse(readFileSync(join(directory, name), "utf8")) as { cairnPaidKey?: unknown }).cairnPaidKey);
  return { clock, directory, gateway, launchedKeys, laneBin, path, rosterPath, log, diagnostics, daemon, finds, frames, receive, reply, records, replied, passDeadline, executor,
    claudeHome, attempts, unrouted, resume: executor.resumeInPane.bind(executor), fenceOutstanding: executor.fenceOutstandingSet };
}

function shellProcessTable(daemon: ResumeDaemon) {
  const shell = { kind: "valid" as const, pid: 4242, parentPid: 1, startedAtMs: 1, state: "S", basename: "bash" };
  return { platform: "posix" as const, identityPlatform: "mac" as const, maxBufferBytes: 1_000_000,
    read: () => Promise.resolve({ kind: "ok" as const, durationMs: 0, rows: [shell, ...daemon.shellChildren.map((basename, index) =>
      ({ ...shell, pid: 6000 + index, parentPid: 4242, state: "T", basename }))] }),
    readStatuses: () => assert.fail("no status read") };
}

const MUSE_LAUNCH = museLaunch("http://127.0.0.1:18317");

/** Muse's route is the gateway's own; its checks are the gateway route's tests. */
function withMuseRoute(inner: NonNullable<ConstructorParameters<typeof ActionExecutor>[0]["launchRoute"]>,
  mode: "absent" | "unverified" | undefined): typeof inner {
  return (...args) => args[1] === "muse"
    ? { accepted: true, flags: MUSE_LAUNCH.flags, managedRoute: { label: "Muse gateway", revision: "fixture" },
      ...(mode === "absent" ? {} : { muse: MUSE_LAUNCH }),
      ...(mode === "unverified" ? {} : { verify: () => Promise.resolve(undefined) }) }
    : inner(...args);
}

function startPayload(kind: "claude" | "codex" | "muse" | "gemini", extra: Readonly<Record<string, unknown>> = {}) {
  return {
    paneId: "w1:p1",
    name: `resume-${kind}`,
    kind,
    args: [],
    workingDirectory: "/spawn/project",
    cairnAgentId: MINTED_ID,
    ...extra,
  };
}

function resumePayload(kind: "claude" | "codex" | "muse" | "gemini", extra: Readonly<Record<string, unknown>> = {}) {
  return startPayload(kind, { resumeSessionId: kind === "codex" ? THREAD : SESSION, ...extra });
}

function tupleOf(kind: "claude" | "codex" | "muse", value: string) {
  return { agent: kind, source: `herdr:${kind}`, kind: "id", value };
}

const previousPane = { launchPaneId: "w0:p1", launchTerminalId: "term-old" };
function keptIdentity(kind: "claude" | "codex" | "muse", launch: Partial<AgentIdentityRecord> = {}): AgentIdentityRecord {
  return { cairnAgentId: KEPT_ID, herdrSession: "default", agentKind: kind,
    tuple: tupleOf(kind, kind === "codex" ? THREAD : SESSION), ...launch };
}

function restoreTarget(cwd: string) {
  return { type: "session.resume", kind: "codex", name: "restore", cwd,
    paneId: "w1:p1", terminalId: "term-w1:p1", sessionId: THREAD } as const;
}

const ATTACHED = { cwd: "/srv/work" } as const;

async function recordLaunch(path: string, kind: "claude" | "codex", paidKey: string | undefined,
  over: Readonly<Record<string, unknown>> = {}): Promise<void> {
  await recordAgentIdentity(path, keptIdentity(kind, { launchPaneId: "w1:p1", launchTerminalId: "term-old", launchId: KEPT_ID,
    launchedAtMs: 1, attached: ATTACHED,
    launchSettings: { permissionMode: "default", ...(paidKey === undefined ? {} : { paidKey }) }, ...over }), []);
}

async function savedKey(path: string): Promise<string | undefined> {
  const stored = JSON.parse(await readFile(path, "utf8")) as { records: Record<string, { launchSettings?: { paidKey?: string } }> };
  return Object.values(stored.records)[0]?.launchSettings?.paidKey;
}

const laneRepo = "trig-point/cairn";

/** What the feed sends for the conversation when the resumed pane's terminal lists it. */
async function sentRepository(path: string, sessionId: string): Promise<string | undefined> {
  const agent = { terminal_id: "term-w1:p1", pane_id: "w1:p1", agent: "claude", agent_session: tupleOf("claude", sessionId) };
  const stamped = stampFeedEvent({ event: "agent.list", agents: [agent] } as never, await readAgentIdentities(path), "default");
  assert.ok(stamped.event.event === "agent.list");
  return stamped.event.agents[0]?.github_repo;
}
const posixLane = { skip: process.platform === "win32", timeout: CONNECTOR_TEST_HANG_CEILING_MS };

async function githubWorld(context: test.TestContext, kind: "claude" | "muse" = "claude", globalConfig = "",
  without: Readonly<{ readGithubWithoutRepository?: () => Promise<string | undefined>; githubLaneReady?: () => boolean }> = {}) {
  const harness = await world(context, { githubLane: true, gatewayMember: "configured", trustWorkspace: true, ...without,
    ...(kind === "muse" ? { museOpen: () => Promise.resolve({ sessionId: SESSION, reap: () => Promise.resolve() }) } : {}) });
  await isolateProbeGit(context, harness.directory, globalConfig);
  const checkout = join(harness.directory, "checkout");
  const cwd = join(harness.directory, "lane");
  await mkdir(checkout);
  await writeGitRelayConfig(harness.laneBin, 51927);
  const git = systemGitRunner(await isolatedGitCredentials(harness.directory));
  const setOrigin = async (repo: string) => {
    assert.ok((await git(cwd, ["config", "--local", "remote.origin.url", `https://${GITHUB_HOST}/${repo}.git`], context.signal)).ok);
  };
  assert.ok((await git(checkout, ["init", "--quiet", "--initial-branch=fixture-base"], context.signal)).ok);
  assert.ok((await git(checkout, ["-c", "user.name=Fixture", "-c", "user.email=fixture@invalid",
    "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "fixture"], context.signal)).ok);
  assert.ok((await git(checkout, ["worktree", "add", "--quiet", "-b", "fixture-lane", cwd], context.signal)).ok);
  for (const [key, value] of [["user.name", "Fixture"], ["user.email", "fixture@example.invalid"], ["core.longpaths", "true"]] as const) {
    assert.ok((await git(checkout, ["config", "--local", key, value], context.signal)).ok);
  }
  await setOrigin(laneRepo);
  const gitDir = await git(cwd, ["rev-parse", "--absolute-git-dir"], context.signal);
  assert.ok(gitDir.ok);
  const worktreeConfig = join(gitDir.stdout.toString().trim(), "config.worktree");
  const extension = async () => await git(cwd, ["config", "--local", "--get", "extensions.worktreeConfig"], context.signal);
  const include = async () => await git(cwd, ["config", "--worktree", "--get", "include.path"], context.signal);
  const start = async (extra: Record<string, unknown> = {}) => {
    const index = harness.frames.length;
    harness.receive(startPayload(kind, { workingDirectory: cwd, ...extra }), "github-" + index);
    await harness.replied(index + 1);
    harness.daemon.listed = [];
    return harness.reply(index);
  };
  return { ...harness, cwd, checkout, worktreeConfig, extension, git, include, start, setOrigin };
}

async function launchWithoutWorktreeIdentity(context: test.TestContext, unset: readonly string[], globalConfig = "") {
  const harness = await githubWorld(context, "claude", globalConfig);
  for (const key of unset) assert.ok((await harness.git(harness.cwd, ["config", "--local", "--unset", key], context.signal)).ok);
  return { harness, result: await harness.start() };
}

void test("with the cairn setting a start or resume without a repository gets Cairn's GitHub setup and records none", posixLane, async context => {
  const harness = await githubWorld(context, "claude", "", { readGithubWithoutRepository: () => Promise.resolve("cairn") });
  const outside = await harness.start({ workingDirectory: harness.directory });
  assert.equal(outside.outcome, "ok", JSON.stringify(outside));
  assert.equal(outside.result?.repository, undefined);
  const store = await readAgentIdentities(harness.path);
  assert.ok(store.kind === "ok");
  assert.deepEqual(store.records.map(record => record.githubRepo), [undefined]);
  assert.equal((await harness.start({ name: "no-id", workingDirectory: harness.directory, cairnAgentId: undefined })).outcome, "ok");
  // A resume that recorded no repository takes none from the folder, a GitHub checkout here.
  const resumed = await harness.start({ name: "resumed", resumeSessionId: store.records[0]!.tuple.value });
  assert.equal(resumed.outcome, "ok", JSON.stringify(resumed));
  assert.equal(resumed.result?.repository, undefined);
  const afterResume = await readAgentIdentities(harness.path);
  assert.ok(afterResume.kind === "ok");
  assert.ok(afterResume.records.every(record => record.githubRepo === undefined));
  assert.equal(harness.daemon.shellInputs.length, 3);
  for (const input of harness.daemon.shellInputs) {
    assert.match(input, /export CAIRN_GITHUB_REPO=''/u);
    assert.doesNotMatch(input, /relay on/u);
  }
});

void test("an unknown or unreadable setting refuses a start without a repository and names the setting", posixLane, async context => {
  let read = (): Promise<string | undefined> => Promise.resolve("carin");
  const harness = await githubWorld(context, "claude", "", { readGithubWithoutRepository: async () => await read() });
  const causes: unknown[] = [Reflect.get(Object((await harness.start({ workingDirectory: harness.directory })).reason), "cause")];
  read = () => Promise.reject(new Error("fixture"));
  causes.push(Reflect.get(Object((await harness.start({ workingDirectory: harness.directory })).reason), "cause"));
  assert.deepEqual(causes, [
    'connector.githubForAgentsWithoutRepository must be "machine" or "cairn".',
    "Could not read connector.githubForAgentsWithoutRepository from the Cairn config.",
  ]);
  assert.equal(harness.daemon.shellSetups, 0);
  assert.equal((await harness.start()).outcome, "ok", "an agent with a repository never reads the setting");
});

void test("with the cairn setting a start is refused when the GitHub relay route is retired", posixLane, async context => {
  const harness = await githubWorld(context, "claude", "", { readGithubWithoutRepository: () => Promise.resolve("cairn") });
  await writeGitRelayConfig(harness.laneBin, "retired");
  const reply = await harness.start({ workingDirectory: harness.directory });
  assert.equal(Reflect.get(Object(reply.reason), "cause"), "GitHub Git relay unavailable.");
  assert.equal(harness.daemon.shellSetups, 0);
});

void test("a broken relay stops every start but one without a repository on the machine setting", posixLane, async context => {
  let setting = "machine";
  const harness = await githubWorld(context, "claude", "",
    { readGithubWithoutRepository: () => Promise.resolve(setting), githubLaneReady: () => false });
  const outcomes = [(await harness.start({ workingDirectory: harness.directory })).outcome, (await harness.start()).outcome];
  setting = "cairn";
  outcomes.push((await harness.start({ workingDirectory: harness.directory })).outcome);
  assert.deepEqual(outcomes, ["ok", "refused", "refused"]);
  assert.equal(harness.daemon.shellSetups, 1);
});

void test("a broken Windows relay still types a machine-login setup into the pane", async context => {
  const harness = await world(context, { windowsLane: windowsLaneOptions, ownLogins: true, trustWorkspace: true, githubLaneReady: () => false });
  harness.daemon.shellName = "powershell.exe";
  harness.daemon.runShellSetup = async text => {
    await writeFile(/WriteAllText\('([^']+ready)'/u.exec(text)?.[1] ?? assert.fail("No setup marker"), "");
  };
  harness.receive(startPayload("claude", { workingDirectory: harness.directory }));
  await harness.replied();
  assert.equal(harness.reply().outcome, "ok", JSON.stringify(harness.reply()) + harness.diagnostics.join("\n"));
  assert.match(harness.daemon.shellInputs[0] ?? "", /\$env:CAIRN_GITHUB_REPO = \$null/u);
});

void test("a relay that dies during a machine-login start doesn't stop it", async context => {
  let reads = 0;
  const harness = await world(context, { windowsLane: windowsLaneOptions, ownLogins: true, trustWorkspace: true,
    githubLaneReady: () => reads++ === 0 });
  harness.daemon.shellName = "powershell.exe";
  harness.daemon.runShellSetup = async text => {
    await writeFile(/WriteAllText\('([^']+ready)'/u.exec(text)?.[1] ?? assert.fail("No setup marker"), "");
  };
  harness.receive(startPayload("claude", { workingDirectory: harness.directory }));
  await harness.replied();
  assert.equal(harness.reply().outcome, "ok", JSON.stringify(harness.reply()) + harness.diagnostics.join("\n"));
});

void test("a restart into another folder types a one-time claude for that session alone", posixLane, async context => {
  const harness = await world(context, { gatewayMember: "configured", githubLane: true, trustWorkspace: true });
  const startFolder = join(harness.directory, "w t'$x");
  await mkdir(startFolder);
  harness.daemon.cwd = harness.directory;
  await harness.resume({ ...restoreTarget(harness.directory), kind: "claude", sessionId: SESSION, startFolder }, 0);
  const quoted = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
  const define = `claude() { unset -f claude; case " $* " in *' ${SESSION} '*) (cd ${quoted(startFolder)} || echo 'Cairn: cannot enter that folder; starting here'; exec claude "$@");; *) command claude "$@";; esac; }`;
  const line = `case "$(command -v claude)" in /*) eval ${quoted(define)};; *) echo 'Cairn: claude is an alias or function here; starting in this folder';; esac; `;
  assert.equal(harness.daemon.shellInputs[0]?.slice(0, line.length), line);
});

void test("lane launch names both Git commands when worktree identity is unset", posixLane, async context => {
  const { harness, result } = await launchWithoutWorktreeIdentity(context, ["user.email"]);
  assert.equal(result.outcome, "refused");
  assert.equal(result.reason?.code, "launch-precondition-failed");
  assert.equal(result.reason?.cause,
    'Git identity unset. Run git config --global user.name "Your Name" and git config --global user.email "Your Email".');
  assert.equal(harness.daemon.shellSetups, 0);
});

void test("lane launch names both Git commands when no Git identity is set anywhere", posixLane, async context => {
  const { harness, result } = await launchWithoutWorktreeIdentity(context, ["user.name", "user.email"]);
  assert.equal(result.outcome, "refused");
  assert.equal(result.reason?.code, "launch-precondition-failed");
  assert.equal(result.reason?.cause,
    'Git identity unset. Run git config --global user.name "Your Name" and git config --global user.email "Your Email".');
  assert.equal(harness.daemon.shellSetups, 0);
});

void test("lane launch uses the global Git identity when the worktree sets none", posixLane, async context => {
  const { result } = await launchWithoutWorktreeIdentity(context, ["user.name", "user.email"],
    "[user]\n\tname = Global\n\temail = global@example.invalid\n");
  assert.equal(result.outcome, "ok");
});

void test("a qualifying default fresh start records the repository across resumes, upgrade and rollback", posixLane, async context => {
  const harness = await githubWorld(context);
  const fresh = await harness.start();
  assert.equal(fresh.outcome, "ok");
  const [started] = await harness.records();
  assert.ok(started);
  assert.equal(started.githubRepo, laneRepo);
  assert.equal(started.githubRepoVerified, true);
  assert.equal((await harness.include()).ok, true);
  assert.match(harness.daemon.shellInputs[0] ?? "", /GitHub relay on for trig-point\/cairn/u);
  const sessionId = started.tuple.value;
  for (const name of ["lane-resumed", "lane-resumed-twice", "permission-restart"]) {
    assert.equal((await harness.start({ name, resumeSessionId: sessionId })).outcome, "ok");
    assert.equal((await harness.records())[0]?.githubRepo, laneRepo);
    assert.equal((await harness.records())[0]?.githubRepoVerified, true, name);
    assert.equal(await sentRepository(harness.path, sessionId), laneRepo, name);
  }
  harness.daemon.cwd = harness.cwd;
  await harness.resume({ ...restoreTarget(harness.cwd), kind: "claude", sessionId, duringUpgrade: true,
    priorTerminalId: "term-w1:p1" }, 0);
  harness.daemon.listed = [];
  // A record saved before the mark existed still has to hold the resume to its repository.
  const store = JSON.parse(await readFile(harness.path, "utf8")) as { records: Record<string, { githubRepoVerified?: true }> };
  for (const record of Object.values(store.records)) delete record.githubRepoVerified;
  await writeFile(harness.path, JSON.stringify(store));
  const beforeRollback = await harness.records();
  assert.equal(beforeRollback[0]?.githubRepo, laneRepo);
  assert.equal(beforeRollback[0]?.githubRepoVerified, undefined);
  const setupCount = harness.daemon.shellSetups;
  const outside = await harness.start({ resumeSessionId: sessionId, workingDirectory: harness.directory });
  assert.equal(outside.outcome, "refused");
  assert.equal(harness.daemon.shellSetups, setupCount);
  assert.ok(harness.diagnostics.some(message => message.includes(laneRepo) && message.includes("Git checkout")));
  assert.deepEqual(await harness.records(), beforeRollback);
  const includeArgs = ["config", "--worktree", "--unset", "include.path"];
  assert.ok((await harness.git(harness.cwd, includeArgs, context.signal)).ok);
  harness.daemon.refuseStartBeforeWrite = true;
  harness.daemon.beforeShellSetup = async () => {
    const installed = await harness.include();
    assert.ok(installed.ok);
    assert.equal(installed.stdout.toString().trim(), join(harness.laneBin, "gitconfig"));
  };
  assert.notEqual((await harness.start({ resumeSessionId: sessionId })).outcome, "ok");
  assert.equal(harness.daemon.shellSetups, setupCount + 1);
  assert.equal((await harness.include()).ok, false);
  assert.deepEqual(await harness.records(), beforeRollback);
  await harness.setOrigin("trig-point/other");
  assert.notEqual((await harness.start({ resumeSessionId: sessionId })).outcome, "ok");
  assert.equal((await harness.include()).ok, false);
  assert.deepEqual(await harness.records(), beforeRollback);
});

void test("a qualifying Muse fresh start records the repository", posixLane, async context => {
  const harness = await githubWorld(context, "muse");
  assert.equal((await harness.start()).outcome, "ok");
  assert.equal((await harness.records())[0]?.githubRepo, laneRepo);
});

void test("a qualifying fresh start with a failed record write leaves Git config untouched", posixLane, async context => {
  const harness = await githubWorld(context);
  harness.receive({ label: "fresh", workingDirectory: harness.cwd, profile: null }, "fresh-workspace", "workspace.create");
  await harness.replied();
  assert.equal(harness.reply().outcome, "ok");
  await mkdir(harness.path + ".lock");
  assert.notEqual((await harness.start()).outcome, "ok");
  assert.equal((await harness.extension()).ok, false);
  assert.equal((await harness.include()).ok, false);
  await rm(harness.path + ".lock", { recursive: true });
  harness.daemon.refuseStartBeforeWrite = true;
  assert.notEqual((await harness.start()).outcome, "ok");
  assert.equal((await harness.include()).ok, false);
  assert.equal((await harness.extension()).ok, false);
  const rawInclude = await harness.git(harness.cwd, ["config", "--file", harness.worktreeConfig, "--get", "include.path"], context.signal);
  assert.equal(rawInclude.ok, false);
  assert.deepEqual(await harness.records(), []);
  assert.ok((await harness.git(harness.cwd, ["config", "--local", "extensions.worktreeConfig", "false"], context.signal)).ok);
  assert.notEqual((await harness.start()).outcome, "ok");
  const restored = await harness.extension();
  assert.equal(restored.ok && restored.stdout.toString().trim(), "false");
  assert.ok((await harness.git(harness.cwd, ["config", "--local", "extensions.worktreeConfig", "true"], context.signal)).ok);
  assert.notEqual((await harness.start()).outcome, "ok");
  const existing = await harness.extension();
  assert.equal(existing.ok && existing.stdout.toString().trim(), "true");
  assert.equal((await harness.include()).ok, false);
});

void test("a blocked worktree include removal still restores the extension flag", posixLane, async context => {
  const harness = await githubWorld(context);
  const worktree = await probeGitHubWorktree(harness.cwd, harness.laneBin, context.signal);
  const finish = await worktree?.install();
  assert.ok(finish);
  assert.equal((await harness.include()).ok, true);
  await writeFile(harness.worktreeConfig + ".lock", "");
  await assert.rejects(async () => await finish(false), /config.worktree/u);
  assert.equal((await harness.extension()).ok, false);
});

void test("a Git setup refusal keeps its type and cause when flag restoration fails", posixLane, async context => {
  const harness = await githubWorld(context);
  const env = await isolatedGitCredentials(await mkdtemp(join(harness.directory, "git-env-")));
  const shell = systemGitRunner(env, "/bin/sh");
  const git = await shell(harness.cwd, ["-c", "command -v git"], context.signal);
  assert.ok(git.ok);
  const realGit = git.stdout.toString().trim();
  const gitBin = join(harness.directory, "git-bin");
  await mkdir(gitBin);
  await writeFile(join(gitBin, "git"), [
    "#!/bin/sh",
    `case "$*" in 'config --local extensions.worktreeConfig true')`,
    `  "${realGit}" "$@" || exit $?`,
    '  : > "$CAIRN_TEST_COMMON_CONFIG_LOCK"; exit 0 ;;',
    "esac",
    `exec "${realGit}" "$@"`,
  ].join("\n"), { mode: 0o700 });
  const alternate = `https://${GITHUB_HOST}/trig-point/other.git`;
  assert.ok((await harness.git(harness.cwd, ["config", "--file", harness.worktreeConfig, "remote.origin.pushurl", alternate], context.signal)).ok);
  const worktree = await probeGitHubWorktree(harness.cwd, harness.laneBin, context.signal, undefined, {
    ...env, PATH: `${gitBin}:${env.PATH}`, CAIRN_TEST_COMMON_CONFIG_LOCK: join(harness.checkout, ".git", "config.lock"),
  });
  assert.ok(worktree);
  await assert.rejects(async () => await worktree.install(), (error: unknown) => {
    assert.ok(error instanceof GitHubWorktreeRefusal);
    assert.equal(error.message, "Remove the conflicting GitHub URL rewrite.");
    assert.ok(error.cause instanceof Error);
    assert.match(error.cause.message, /could not lock config file/u);
    return true;
  });
});

void test("worktree Git restrictions refuse before session identity or trust writes", posixLane, async context => {
  const harness = await githubWorld(context);
  assert.ok((await harness.git(harness.cwd, ["config", "--local", "core.worktree", harness.cwd], context.signal)).ok);
  assert.equal((await harness.start()).outcome, "refused");
  assert.ok(!harness.log.includes("record"));
  assert.ok(!harness.log.includes("trust"));
  assert.equal((await harness.extension()).ok, false);
  assert.equal((await harness.include()).ok, false);
});

void test("a Git setup claim rechecks fetch and push URLs before installing an include", posixLane, async context => {
  const harness = await githubWorld(context);
  const alternate = `https://${GITHUB_HOST}/trig-point/other.git`;
  for (const key of ["remote.origin.url", "remote.origin.pushurl"]) {
    const pending = await probeGitHubWorktree(harness.cwd, harness.laneBin, context.signal);
    assert.equal(pending?.repo, laneRepo);
    assert.ok((await harness.git(harness.cwd, ["config", "--local", key, alternate], context.signal)).ok);
    await assert.rejects(async () => await pending?.install(), /GitHub|repository/u);
    assert.equal((await harness.include()).ok, false);
    assert.equal((await harness.extension()).ok, false);
    await harness.setOrigin(laneRepo);
  }
});

void test("adoption and web restart skip GitHub setup in a polluted HTTPS checkout", posixLane, async context => {
  const harness = await githubWorld(context);
  const native = join(harness.directory, "native");
  const customHook = join(native, "custom-env");
  await mkdir(native);
  await Promise.all([native, harness.laneBin].map(directory =>
    writeFile(join(directory, "gh"), `#!/bin/sh\nprintf '%s\\n' "$0"\n`, { mode: 0o700 })));
  const results: string[] = [];
  const notices: string[] = [];
  let paneEnv: NodeJS.ProcessEnv = {};
  harness.daemon.runShellSetup = async text => {
    const env = { PATH: `${harness.laneBin}::${native}:${harness.laneBin}:/usr/bin:/bin:`,
      CAIRN_GITHUB_REPO: "stale/repo", CLAUDE_ENV_FILE: notices.length === 0 ? customHook : join(harness.laneBin, "claude-env") };
    const snapshot = join(harness.directory, "pane-env.json");
    const run = await systemGitRunner(env, "/bin/sh")(harness.cwd, ["-c",
      text + `\n'${process.execPath}' -e 'console.log(JSON.stringify(process.env))' > '${snapshot}'`], context.signal);
    assert.ok(run.ok);
    notices.push(run.stdout.toString().trim());
    paneEnv = JSON.parse(await readFile(snapshot, "utf8")) as NodeJS.ProcessEnv;
  };
  harness.daemon.runStart = async () => {
    const run = await systemGitRunner(paneEnv, "/bin/sh")(harness.cwd,
      ["-c", 'gh; printf "%s|%s|%s\\n" "$CAIRN_GITHUB_REPO" "$CLAUDE_ENV_FILE" "$PATH"'], context.signal);
    assert.ok(run.ok);
    results.push(run.stdout.toString());
  };
  await recordAgentIdentity(harness.path, keptIdentity("claude", {
    tuple: tupleOf("claude", SECOND_MINTED_ID), launchPaneId: "w1:p1", githubRepo: laneRepo,
  }), []);
  harness.receive({ label: "adopt", workingDirectory: harness.cwd, profile: null }, "workspace", "workspace.create");
  await harness.replied();
  assert.equal(harness.reply().outcome, "ok");
  assert.equal(harness.daemon.workspaceEnvironment, undefined);
  for (const name of ["adopt", "web-restart"]) {
    assert.equal((await harness.start({ name, resumeSessionId: SESSION })).outcome, "ok");
    assert.equal((await harness.include()).ok, false);
    const adopted = (await harness.records()).find(record => record.tuple.value === SESSION);
    assert.ok(adopted);
    assert.equal(adopted.githubRepo, undefined);
  }
  assert.deepEqual(notices, ["GitHub lane setup skipped", "GitHub lane setup skipped"]);
  assert.deepEqual(results, [customHook, ""].map(hook => `${native}/gh\n|${hook}|${native}:/usr/bin:/bin\n`));
});

void test("a resume that checks no repository sends none and keeps the saved one", async (context) => {
  const harness = await world(context);
  await recordAgentIdentity(harness.path, keptIdentity("claude", {
    launchPaneId: "w1:p1", launchTerminalId: "term-w1:p1", githubRepo: laneRepo, githubRepoVerified: true,
  }), []);
  assert.equal(await sentRepository(harness.path, SESSION), laneRepo);
  harness.receive(resumePayload("claude"));
  await harness.replied();
  assert.equal(harness.reply().outcome, "ok", JSON.stringify(harness.reply()));
  assert.equal((await harness.records())[0]?.githubRepo, laneRepo);
  assert.equal(await sentRepository(harness.path, SESSION), undefined);
});

void test("an unreadable identity store keeps lane GitHub setup on resume", posixLane, async context => {
  const harness = await githubWorld(context);
  const record = keptIdentity("claude", { githubRepo: "invalid/repo/value" });
  const invalid = JSON.stringify({ version: 1, records: { [record.cairnAgentId]: record } });
  const marker = "bogus-fixt";
  const setups: string[] = [];
  harness.daemon.runShellSetup = async text => {
    setups.push(text);
    const ready = /'([^']+\/ready)'/u.exec(text)?.[1] ?? assert.fail();
    await writeFile(ready, "");
  };
  for (const store of [marker, invalid]) {
    await writeFile(harness.path, store);
    assert.equal((await harness.start({ resumeSessionId: SESSION })).outcome, "ok");
    assert.equal(await readFile(harness.path, "utf8"), store);
  }
  assert.equal(setups.length, 2);
  assert.ok(setups.every(text => text.includes("export CAIRN_GITHUB_REPO=''")));
  assert.ok(harness.diagnostics.some(message => message.includes(SESSION) && message.includes("unreadable")));
  assert.ok(!harness.log.includes("record"));
  const origin = await harness.git(harness.cwd, ["remote", "get-url", "--push", "origin"], context.signal);
  assert.ok(origin.ok);
  assert.deepEqual({
    relayed: /\/cairn-github\/trig-point\/cairn\.git/u.test(origin.stdout.toString()),
    leaked: harness.diagnostics.join("\n").includes(marker),
  }, { relayed: true, leaked: false });
});

void test("member upgrade resume requests replay the matched Cairn launch settings", async (context) => {
  for (const [kind, settings] of [
    ["claude", { model: "opus", effort: "high", permissionMode: "bypass" }],
    ["codex", { model: "gpt-6.2-sol", effort: "high", permissionMode: "bypass" }],
    ["claude", { model: "sonnet", effort: "low", permissionMode: "default" }],
    ["codex", undefined],
  ] as const) {
    const harness = await world(context, { gatewayMember: "configured", allowBypass: true, newCodexThread: THREAD });
    const priorTerminalId = "term-before-upgrade";
    const paneId = "w1:p1";
    let sessionId = THREAD;
    if (settings?.permissionMode !== "bypass") {
      sessionId = kind === "claude" ? SESSION : THREAD;
      const evidence = settings === undefined ? { permissionMode: "bypass" as const } : { launchSettings: settings };
      assert.equal((await recordAgentIdentity(harness.path, keptIdentity(kind, {
        launchPaneId: paneId, launchId: KEPT_ID, launchTerminalId: priorTerminalId, ...evidence,
      }), [])).kind, "recorded");
    } else {
      harness.daemon.terminalId = priorTerminalId;
      harness.receive(startPayload(kind, { ...settings, workingDirectory: harness.directory }));
      await harness.replied();
      assert.equal(harness.reply().outcome, "ok", JSON.stringify(harness.reply()));
      const [record] = await harness.records();
      assert.ok(record);
      sessionId = record.tuple.value;
    }
    const target = { ...restoreTarget(harness.directory), kind, sessionId, duringUpgrade: true, priorTerminalId } as const;
    harness.daemon.terminalId = target.terminalId;
    harness.daemon.cwd = target.cwd;
    harness.daemon.listed = [];

    const requests: unknown[] = [];
    context.mock.method(harness.executor, "receive", (...[request, link]: Parameters<ActionExecutor["receive"]>) => {
      requests.push(request.payload);
      ActionExecutor.prototype.receive.call(harness.executor, request, link);
    });
    await assert.rejects(harness.resume(target, 0), /not-authorized/u);
    assert.equal(requests.length, 1);
    const { model, effort, permissionMode } = requests[0] as Record<string, unknown>;
    assert.deepEqual({ model, effort, permissionMode }, {
      model: settings?.model, effort: settings?.effort, permissionMode: settings === undefined ? undefined : "default",
    });
    if (settings === undefined) assert.ok(harness.diagnostics.some(message => message.includes("Launch settings unavailable")));
  }
});

void test("a legacy Claude upgrade restores model and effort with default permissions", async (context) => {
  for (const [executable, startedInBypass] of [["claude", true], ["/install/claude/versions/2.1.287", false]] as const) {
    const harness = await world(context, { gatewayMember: "configured", allowBypass: true, trustWorkspace: true });
    const bypass = "--dangerously-skip-permissions";
    const flags = ["--model", "opus", "--effort", "high"];
    const argv = [executable, ...flags, "--settings", "/old", "--session-id", SESSION, ...(startedInBypass ? [bypass] : []), "--", bypass];
    const processInfo = { pane_id: "w1:p1", shell_pid: 4242, foreground_process_group_id: 5150,
      foreground_processes: [{ pid: 5150, argv }] };
    assert.equal(readLegacyLaunchSettings("claude", processInfo, { paneId: "w1:p1", sessionId: THREAD }), undefined);
    assert.equal(readLegacyLaunchSettings("claude", processInfo, { paneId: "w2:p1", sessionId: SESSION }), undefined);
    const other = { ...processInfo, foreground_processes: [{ pid: 5150, argv: ["other-agent", ...argv.slice(1)] }] };
    assert.equal(readLegacyLaunchSettings("claude", other, { paneId: "w1:p1", sessionId: SESSION }), undefined);
    const legacySettings = readLegacyLaunchSettings("claude", processInfo, { paneId: "w1:p1", sessionId: SESSION });
    assert.ok(legacySettings);
    const target = { ...restoreTarget(harness.directory), kind: "claude", sessionId: SESSION,
      duringUpgrade: true, priorTerminalId: "previous", legacySettings } as const;
    harness.daemon.cwd = target.cwd;
    assert.equal(await harness.resume(target, 0), "permission-defaulted");
    const args = harness.daemon.starts[0]?.args;
    assert.ok(Array.isArray(args) && args[0] === "--settings");
    assert.deepEqual(args.slice(2), [...flags, "--resume", SESSION]);
  }
});

function bypassRestoreTarget(directory: string, priorProcess: { pid: number; startedAtMs: number },
  observed?: "bypass" | "default", mismatch?: "" | "pid" | "start", platform?: "win32") {
  return { ...restoreTarget(directory), kind: "claude", sessionId: SESSION,
    duringUpgrade: true, priorTerminalId: "previous",
    ...(observed === undefined ? {} : { legacySettings: { permissionMode: observed } }),
    ...(observed === undefined && platform === undefined ? {} : { priorProcess: {
      pid: mismatch === "pid" ? 8181 : priorProcess.pid, startedAtMs: mismatch === "start" ? 101 : priorProcess.startedAtMs,
    } }),
  } as const;
}

void test("saved bypass needs matching live evidence and current policy", async (context) => {
  const priorProcess = { pid: 5150, startedAtMs: 100 };
  for (const [observed, allowBypass, mismatch, platform] of [
    ["bypass", false], [undefined, true], ["default", true], ["bypass", true, "pid"], ["bypass", true, "start"], ["bypass", true],
    [undefined, true, "", "win32"], [undefined, true, "pid", "win32"], [undefined, true, "start", "win32"],
    [undefined, false, "", "win32"], ["default", true, "", "win32"],
  ] as const) {
    const harness = await world(context, { gatewayMember: "configured", allowBypass, trustWorkspace: true, ...(platform === undefined ? {} : { platform }) });
    const target = bypassRestoreTarget(harness.directory, priorProcess, observed, mismatch, platform);
    const launchSettings = { model: "opus", effort: "high", permissionMode: "bypass" } as const;
    await recordAgentIdentity(harness.path, keptIdentity("claude", { launchPaneId: target.paneId,
      launchTerminalId: target.priorTerminalId, launchId: KEPT_ID, launchProcess: priorProcess, permissionMode: "bypass", launchSettings }), []);
    harness.daemon.cwd = target.cwd;
    const bypass = (observed === "bypass" || platform === "win32" && observed === undefined) && allowBypass && !mismatch;
    assert.equal(await harness.resume(target, 0), bypass ? undefined : allowBypass ? "permission-defaulted" : "bypass-denied");
    const args = harness.daemon.starts[0]?.args;
    assert.ok(Array.isArray(args));
    assert.deepEqual(args.slice(2), ["--model", "opus", "--effort", "high",
      ...(bypass ? ["--dangerously-skip-permissions"] : []), "--resume", SESSION]);
  }
});

void test("a gemini member upgrade resumes with its saved bypass, model and effort under the production trust seeder", async (context) => {
  const seedTrust = createTrustSeeder({ connector: { paths: { spawnRoot: tmpdir() }, daemon: { protocolVersion: 20 } } } as unknown as CairnConfig);
  const harness = await world(context, { gatewayMember: "configured", allowBypass: true, seedTrust, platform: "win32" });
  const priorProcess = { pid: 5150, startedAtMs: 100 };
  const flags = ["--model", "gemini-4-neon", "--effort", "high", "--dangerously-skip-permissions"];
  const processInfo = { pane_id: "w1:p1", shell_pid: 4242, foreground_process_group_id: 5150,
    foreground_processes: [{ pid: 5150, argv: ["/opt/agy/bin/agy", ...flags, "--conversation", SESSION] }] };
  const legacySettings = readLegacyLaunchSettings("gemini", processInfo, { paneId: "w1:p1", sessionId: SESSION });
  assert.deepEqual(legacySettings, { permissionMode: "bypass" });
  await recordAgentIdentity(harness.path, { cairnAgentId: KEPT_ID, herdrSession: "default", agentKind: "gemini",
    tuple: { agent: "agy", source: "herdr:antigravity_cli", kind: "id", value: SESSION },
    launchPaneId: "w1:p1", launchTerminalId: "previous", launchId: KEPT_ID, launchProcess: priorProcess, permissionMode: "bypass",
    launchSettings: { model: "gemini-4-neon", effort: "high", permissionMode: "bypass" } }, []);
  harness.daemon.cwd = harness.directory;
  const target = { ...restoreTarget(harness.directory), kind: "gemini", sessionId: SESSION,
    duringUpgrade: true, priorTerminalId: "previous", priorProcess } as const;
  assert.equal(await harness.resume(target, 0), undefined);
  assert.equal(harness.daemon.starts[0]?.kind, "agy");
  const args = harness.daemon.starts[0]?.args as string[];
  const settings = args[4]!;
  assert.deepEqual(args, ["--model", "gemini-4-neon-high", "--dangerously-skip-permissions", "--settings", settings, "--conversation", SESSION]);
  assert.equal(dirname(settings), harness.directory);
  assert.deepEqual(JSON.parse(await readFile(settings, "utf8")),
    { showFeedbackSurvey: false, trustedWorkspaces: [...new Set([resolve(harness.directory), realpathSync.native(harness.directory)])] });
});

void test("a Codex or Claude upgrade resume outside the spawn root starts nothing under the production trust seeder", async (context) => {
  const spawnRoot = await mkdtemp(join(await realpath(tmpdir()), "cairn-spawn-root-"));
  context.after(async () => await rm(spawnRoot, { recursive: true, force: true }));
  const productionSeeder = createTrustSeeder({ connector: { paths: { spawnRoot }, daemon: { protocolVersion: 20 } } } as unknown as CairnConfig);
  for (const kind of ["codex", "claude"] as const) {
    const outcomes: TrustSeedOutcome[] = [];
    const seedTrust: typeof productionSeeder = async (request) => {
      const outcome = await productionSeeder(request);
      outcomes.push(outcome);
      return outcome;
    };
    const harness = await world(context, { gatewayMember: "configured", seedTrust });
    harness.daemon.cwd = harness.directory;
    const target = { ...restoreTarget(harness.directory), kind, sessionId: kind === "claude" ? SESSION : THREAD,
      duringUpgrade: true, priorTerminalId: "previous" } as const;
    await assert.rejects(harness.resume(target, 0), /not-authorized/u, kind);
    assert.deepEqual(outcomes, ["outside-spawn-root"], kind);
    assert.deepEqual(harness.daemon.starts, [], kind);
  }
});

void test("a deploy restore refuses a changed pane before sending shell setup", async (context) => {
  const shellSetups: number[] = [];
  for (const changed of ["terminal", "directory"]) {
    const harness = await world(context, { gatewayMember: "configured", githubLane: true });
    harness.daemon.cwd = harness.directory;
    harness.daemon.beforeShellSetup = () => {
      if (changed === "terminal") harness.daemon.terminalId = "replacement";
      else harness.daemon.cwd = join(harness.directory, "different");
    };
    await assert.rejects(harness.resume(restoreTarget(harness.directory), 0), /not-authorized/u);
    assert.deepEqual(harness.daemon.starts, []);
    shellSetups.push(harness.daemon.shellSetups);
  }
  assert.deepEqual(shellSetups, [0, 0]);
});

void test("a member upgrade refuses a resume without workspace trust", async (context) => {
  const harness = await world(context, { gatewayMember: "configured" });
  harness.daemon.cwd = harness.directory;
  await assert.rejects(harness.resume({ ...restoreTarget(harness.directory), duringUpgrade: true }, 0), /not-authorized/u);
  assert.deepEqual(harness.daemon.starts, []);
});

void test("a switch's start launches a conversation filed under another folder's key", async (context) => {
  const harness = await world(context, { gatewayMember: "configured", claudeLister: true });
  const folder = join(harness.claudeHome, "projects", claudeProjectKey(`${harness.directory}-worktree`));
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, `${SESSION}.jsonl`), `${JSON.stringify({ type: "user", sessionId: SESSION, cwd: harness.directory })}\n`);
  harness.daemon.cwd = harness.directory;
  harness.receive(resumePayload("claude", { workingDirectory: harness.directory }));
  await harness.replied();
  assert.equal(harness.reply().outcome, "ok", JSON.stringify(harness.reply().reason));
  const args = harness.daemon.starts[0]?.args;
  assert.ok(Array.isArray(args));
  assert.deepEqual(args.slice(-2), ["--resume", SESSION]);
});

void test("a switch saved on the own login does not start through a route configured since", async (context) => {
  // Own logins, so no start gets a managed route: only the configured one says the sign-in changed.
  const harness = await world(context, { ownLogins: true, claudeLister: true,
    switchRoute: () => ({ managed: undefined, current: { route: "configured", label: "Gateway" } }) });
  const folder = join(harness.claudeHome, "projects", claudeProjectKey(harness.directory));
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, `${SESSION}.jsonl`), `${JSON.stringify({ type: "user", sessionId: SESSION, cwd: harness.directory })}\n`);
  harness.daemon.cwd = harness.directory;
  const target = { ...restoreTarget(harness.directory), kind: "claude", sessionId: SESSION } as const;
  await assert.rejects(harness.resume({ ...target, ownLogin: true }, 0), { refusalCause: AGENT_SWITCH_REFUSALS.routeChanged });
  assert.deepEqual(harness.daemon.starts, []);
  // Any other start without an expected route goes on as before.
  await harness.resume(target, 0);
  assert.equal(harness.daemon.starts.length, 1);
});

void test("a switch saved on the own login is refused when its start gets a managed route, and a paid one still starts", async (context) => {
  // The route read before the start showed none configured; the start's own route is managed.
  const harness = await world(context, { gatewayMember: "configured", claudeLister: true });
  const folder = join(harness.claudeHome, "projects", claudeProjectKey(harness.directory));
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, `${SESSION}.jsonl`), `${JSON.stringify({ type: "user", sessionId: SESSION, cwd: harness.directory })}\n`);
  harness.daemon.cwd = harness.directory;
  const target = { ...restoreTarget(harness.directory), kind: "claude", sessionId: SESSION } as const;
  await assert.rejects(harness.resume({ ...target, ownLogin: true }, 0), { refusalCause: AGENT_SWITCH_REFUSALS.routeChanged });
  assert.deepEqual(harness.daemon.starts, []);
  const paid = await paidWorld(context);
  await recordLaunch(paid.path, "claude", "work");
  await paid.resume({ ...claudeResumeTarget(paid.directory), ownLogin: true }, 0);
  assert.deepEqual(await paid.launchedKeys(), ["work"]);
});

void test("a saved switch starts on its route under a new revision, and not on another route", async (context) => {
  // A connector started again signs the same way in with a new key, so the saved revision no longer matches.
  const harness = await world(context, { gatewayMember: "configured", claudeLister: true });
  const folder = join(harness.claudeHome, "projects", claudeProjectKey(harness.directory));
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, `${SESSION}.jsonl`), `${JSON.stringify({ type: "user", sessionId: SESSION, cwd: harness.directory })}\n`);
  harness.daemon.cwd = harness.directory;
  const target = { ...restoreTarget(harness.directory), kind: "claude", sessionId: SESSION } as const;
  const saved = (label: string) => ({ ...target, expectedRoute: { label, revision: "e".repeat(64) } });
  await assert.rejects(harness.resume(saved("Another route"), 0), { code: "invalid-payload" });
  assert.deepEqual(harness.daemon.starts, []);
  await harness.resume(saved("model gateway"), 0);
  assert.equal(harness.daemon.starts.length, 1);
});

void test("only a resume that asks for it names the default mode", async (context) => {
  for (const asked of [{ sayDefaultMode: true as const }, {}]) {
    const harness = await world(context, { gatewayMember: "configured", trustWorkspace: true });
    const target = claudeResumeTarget(harness.directory);
    harness.daemon.cwd = harness.directory;
    await harness.resume({ ...target, ...asked, permissionMode: "default" }, 0);
    assert.equal(JSON.stringify(harness.daemon.starts).includes("--permission-mode"), "sayDefaultMode" in asked);
  }
  for (const [permissionMode, sayDefaultMode, flag] of [["default", true, "--ask-for-approval on-request --sandbox workspace-write"],
    ["default", false, ""], ["bypass", false, "--dangerously-bypass-approvals-and-sandbox"]] as const) {
    const harness = await world(context, { gatewayMember: "configured", trustWorkspace: true, allowBypass: true });
    harness.daemon.cwd = harness.directory;
    await harness.resume({ ...restoreTarget(harness.directory), switchId: "switch-1", permissionMode, ...(sayDefaultMode ? { sayDefaultMode: true as const } : {}) }, 0);
    const args = (harness.daemon.starts[0]?.args as readonly string[] | undefined)?.join(" ") ?? "";
    assert.deepEqual([args.includes("--ask-for-approval on-request --sandbox workspace-write"), args.includes("--dangerously-bypass-approvals-and-sandbox")],
      [flag.startsWith("--ask"), flag.startsWith("--danger")], `${permissionMode}:${sayDefaultMode}`);
  }
});

void test("every start Cairn makes of a conversation switched to default names the mode", async (context) => {
  for (const [way, extra] of [["restart sweep", { unasked: true as const, name: "lane" }], ["upgrade", { duringUpgrade: true as const, priorTerminalId: "term-old" }],
    ["cairn lane resume", {}], ["ordinary default record", {}]] as const) {
    const harness = await world(context, { gatewayMember: "configured", trustWorkspace: true });
    const saved = way === "ordinary default record" ? {} : { switch: { id: "switch-1", permissionMode: "default", state: "starting", sessionId: SESSION,
      process: { pid: 1, startedAtMs: 1 }, deadlineAtMs: 1, home: { paneId: "w1:p1", terminalId: "term-old", cwd: harness.directory } } };
    await recordLaunch(harness.path, "claude", undefined, saved);
    await completeAgentSwitch(harness.path, "switch-1", { paneId: "w1:p1", terminalId: "term-old", process: { pid: 2, startedAtMs: 2 } });
    harness.daemon.cwd = harness.directory;
    await harness.resume({ ...claudeResumeTarget(harness.directory), ...extra }, 0);
    assert.equal(JSON.stringify(harness.daemon.starts).includes("--permission-mode"), way !== "ordinary default record", way);
  }
});

const AGY_RECORD = { cairnAgentId: KEPT_ID, herdrSession: "default", agentKind: "gemini",
  tuple: { agent: "agy", source: "herdr:antigravity_cli", kind: "id", value: SESSION },
  launchPaneId: "w1:p1", launchTerminalId: "term-old", launchId: KEPT_ID, attached: ATTACHED,
  launchSettings: { permissionMode: "default" } } as const;
const agyTarget = (directory: string) => ({ ...restoreTarget(directory), kind: "gemini" as const, sessionId: SESSION,
  unasked: true as const, name: "lane" });

void test("a model switch's start names its pair alone and leaves the record on the old one", async (context) => {
  const old = { model: "gemini-4-neon", effort: "low", permissionMode: "default" } as const;
  for (const [launch, named] of [
    [{ model: "gemini-4-neon", effort: "high" }, ["--model", "gemini-4-neon-high"]],
    [{ model: "gemini-3.8-flash", effort: null }, ["--model", "gemini-3.8-flash"]],
  ] as const) {
    const harness = await world(context, { gatewayMember: "configured", trustWorkspace: true });
    await recordAgentIdentity(harness.path, { ...AGY_RECORD, launchSettings: old }, []);
    harness.daemon.cwd = harness.directory;
    await harness.resume({ ...agyTarget(harness.directory), launch }, 0);
    const args = harness.daemon.starts.flatMap((start) => (start as { args?: readonly string[] }).args ?? []);
    assert.deepEqual([args.slice(args.indexOf("--model"), args.indexOf("--model") + 2), args.includes("--effort")], [named, false]);
    const stored = await readAgentIdentities(harness.path);
    assert.partialDeepStrictEqual(stored.kind === "ok" && stored.records.map((entry) => entry.launchSettings), [old]);
  }
});

void test("a Gemini record that says default was chosen resumes without Claude's mode option", async (context) => {
  const harness = await world(context, { gatewayMember: "configured", trustWorkspace: true });
  await recordAgentIdentity(harness.path, { ...AGY_RECORD, defaultModeSession: SESSION }, []);
  harness.daemon.cwd = harness.directory;
  await harness.resume(agyTarget(harness.directory), 0);
  assert.equal(harness.daemon.starts.length, 1);
  assert.equal(JSON.stringify(harness.daemon.starts).includes("--permission-mode"), false);
});

void test("a Gemini switched to default, to bypass and to default again records no chosen mode and starts without it", async (context) => {
  const harness = await world(context, { gatewayMember: "configured", trustWorkspace: true, allowBypass: true });
  await recordAgentIdentity(harness.path, AGY_RECORD, []);
  for (const [id, permissionMode] of [["switch-1", "default"], ["switch-2", "bypass"], ["switch-3", "default"]] as const) {
    await saveAgentSwitch(harness.path, { ...AGY_RECORD, switch: { id, permissionMode, state: "starting", sessionId: SESSION,
      process: { pid: 1, startedAtMs: 1 }, deadlineAtMs: 1, home: { paneId: "w1:p1", terminalId: "term-old", cwd: harness.directory } } });
    await completeAgentSwitch(harness.path, id, { paneId: "w1:p1", terminalId: "term-old", process: { pid: 2, startedAtMs: 2 } });
  }
  const stored = await readAgentIdentities(harness.path);
  assert.deepEqual(stored.kind === "ok" && stored.records.map((entry) => entry.defaultModeSession), [undefined]);
  harness.daemon.cwd = harness.directory;
  await harness.resume(agyTarget(harness.directory), 0);
  const args = JSON.stringify(harness.daemon.starts);
  assert.deepEqual([harness.daemon.starts.length, args.includes("--permission-mode"), args.includes("--dangerously-skip-permissions")], [1, false, false]);
});

void test("a deploy restore carries its parent and ticket to the restored pane", async (context) => {
  const harness = await world(context, { gatewayMember: "configured", recordRoster: true });
  const target = restoreTarget(harness.directory);
  harness.daemon.cwd = target.cwd;
  const grouping = { parentName: "parent-orch", parentNode: "mac", parentLabel: "Parent", ticket: "CAI-5123" };
  await setDispatchRosterParent({ rosterPath: harness.rosterPath }, { ...grouping, agentName: target.name, pane: "w0:p1" });
  await harness.resume(target, 0);
  const roster = await readWritableDispatchRoster(harness.rosterPath);
  assert.partialDeepStrictEqual(roster.agents[target.name], { ...grouping, pane: target.paneId });
});

void test("a deploy restore distinguishes a gateway outage from missing configuration without exposing credentials", async (context) => {
  const detail = "proxy http://fixture-user:fixture-key@localhost token=fixture-token";
  const refusals: string[] = [];
  for (const gatewayMember of ["configured", "missing"] as const) {
    const harness = await world(context, { gatewayMember, gatewayFailureDetail: detail });
    harness.daemon.cwd = harness.directory;
    await assert.rejects(harness.resume(restoreTarget(harness.directory), 0), (error: Error) => {
      refusals.push(error.message);
      // What the restart sweep reads to tell waiting from final.
      assert.ok(error instanceof LocalResumeRefusal);
      assert.deepEqual([error.code, error.unwritten, error.routeMissing], ["gateway-unreachable", true, gatewayMember === "missing"]);
      return true;
    });
    assert.doesNotMatch(harness.diagnostics.join("\n"), /fixture-user|fixture-key|fixture-token/u);
    assert.deepEqual(harness.daemon.starts, []);
  }
  assert.deepEqual(refusals, ["Codex gateway unavailable", "Codex gateway route missing or invalid"]);
});

void test("a resume refused before it is admitted says nothing reached the pane", async (context) => {
  const harness = await world(context, { staleLeg: true });
  harness.daemon.cwd = harness.directory;
  await assert.rejects(harness.resume(restoreTarget(harness.directory), 0), (error: Error) => {
    assert.ok(error instanceof LocalResumeRefusal);
    assert.deepEqual([error.code, error.unwritten], ["stale-leg", true]);
    return true;
  });
  assert.deepEqual(harness.daemon.starts, []);
});

// Test contract corrected because: a resume of a conversation the gateway never held runs on the machine's own login.
void test("a Gemini restore of an unrecorded conversation launches on a member with no gateway route", async context => {
  const harness = await world(context, { gatewayMember: "missing", geminiGateway: true });
  harness.daemon.cwd = harness.directory;
  await harness.resume({ ...restoreTarget(harness.directory), kind: "gemini", sessionId: SESSION }, 0);
  assert.equal(harness.daemon.starts.length, 1);
});

void test("a Gemini resume is not typed once its conversation is held, and its refusal reads as one that passes or not", async context => {
  const target = (directory: string, free: boolean) => ({ ...restoreTarget(directory), kind: "gemini", sessionId: SESSION,
    stillFree: () => Promise.resolve(free) } as const);
  for (const free of [false, true]) {
    const harness = await world(context, { gatewayMember: "missing", geminiGateway: true });
    harness.daemon.cwd = harness.directory;
    const refusal = await harness.resume(target(harness.directory, free), 0).then(() => undefined, (error: unknown) => error as LocalResumeRefusal);
    assert.deepEqual([harness.daemon.starts.length, refusal?.code], free ? [1, undefined] : [0, "source-held"]);
  }
  const unrouted = await world(context, { startAttempts: true });
  unrouted.daemon.cwd = unrouted.directory;
  recordStart(unrouted.attempts, undefined, true, "w9:p9", "term-w9:p9", unrouted.directory);
  const refusal = await unrouted.resume(target(unrouted.directory, true), 0).then(() => undefined, (error: unknown) => error as LocalResumeRefusal);
  assert.deepEqual(geminiRefusalVerdict(refusal!.code, refusal!.refusalCause), { retry: false, reason: "Gateway conversation was not recorded." });
});

void test("a restart refused for an unlisted agy model keeps the model name", () => {
  const cause = "Installed agy does not list gemini-3.1-flash-lite-preview.";
  assert.deepEqual(geminiRefusalVerdict("launch-precondition-failed", cause), { retry: false, reason: cause });
});

function recordStart(attempts: StartAttempts | undefined, conversation: string | undefined, gateway = true, paneId = "w1:p1",
  terminalId = `term-${paneId}`, folder?: string): void {
  assert.ok(attempts);
  const id = `start-${paneId}-${String(gateway)}`;
  attempts.consumeCreate(id, 0);
  attempts.bind(id, 0, { workspaceId: "work", paneId, terminalId });
  assert.equal(attempts.consumeStart(id, 0, paneId, terminalId, {
    result: { sessionId: conversation ?? null }, daemonIdentity: "daemon-a", launch: gateway ? { childEnv: { set: {}, unset: [] }, folder } : {},
  } as unknown as Parameters<StartAttempts["consumeStart"]>[4]), true);
}

async function refusedResume(harness: Awaited<ReturnType<typeof world>>, extra: Readonly<Record<string, unknown>> = {}) {
  harness.receive(resumePayload("gemini", extra));
  await harness.replied();
  assert.deepEqual(harness.daemon.starts, []);
  assert.equal(harness.log.includes("find") || harness.log.includes("gemini-open"), false, "ACP is never started");
  return harness.reply().reason;
}

const refused = (cause: string) => ({ code: "launch-precondition-failed", cause });

void test("a gateway conversation recorded in another pane keeps the gateway", async context => {
  const harness = await world(context, { startAttempts: true });
  recordStart(harness.attempts, SESSION, true, "w9:p9");
  assert.deepEqual(await refusedResume(harness), { code: "gateway-unreachable", cause: "Gateway route missing." });
});

void test("a recorded gateway conversation is refused once the member loses its Gemini port", async context => {
  const harness = await world(context, { startAttempts: true, gatewayMember: "configured", geminiGateway: true });
  recordStart(harness.attempts, SESSION);
  assert.deepEqual(await refusedResume(harness), { code: "gateway-unreachable", cause: "Gateway route missing." });
});

void test("a gateway conversation is not moved to an asked-for native route", async context => {
  const harness = await world(context, { startAttempts: true });
  recordStart(harness.attempts, SESSION);
  assert.deepEqual(await refusedResume(harness, { expectedRoute: { label: "Native", revision: "fixture" } }),
    refused("Conversation runs on the gateway."));
});

void test("a Gemini resume is refused when the start records cannot be read", async context => {
  const harness = await world(context, { startAttempts: true });
  recordStart(harness.attempts, THREAD, true, "w9:p9");
  const database = new (process.getBuiltinModule("node:sqlite").DatabaseSync)(harness.attempts!["path"]);
  database.exec("UPDATE start_receipts SET result = 'not a receipt'");
  database.close();
  assert.deepEqual(await refusedResume(harness), refused("Conversation records cannot be read."));
});

void test("a Gemini resume is refused over a terminal whose gateway conversation was never recorded", async context => {
  const harness = await world(context, { startAttempts: true });
  recordStart(harness.attempts, undefined);
  assert.deepEqual(await refusedResume(harness), refused("Gateway conversation was not recorded."));
});

void test("an unsaved gateway start refuses an unknown resume from its folder in any pane", async context => {
  const harness = await world(context, { startAttempts: true });
  // The other case and separators of the folder the resume names.
  const folder = harness.directory.toUpperCase().replaceAll("\\", "/") + "/";
  recordStart(harness.attempts, undefined, true, "w9:p9", "term-w9:p9", folder);
  assert.deepEqual(await refusedResume(harness, { workingDirectory: harness.directory }), refused("Gateway conversation was not recorded."));
});

void test("a resume that names no folder is matched by the pane's own", async context => {
  const harness = await world(context, { startAttempts: true });
  harness.daemon.cwd = harness.directory;
  recordStart(harness.attempts, undefined, true, "w9:p9", "term-w9:p9", harness.directory);
  assert.deepEqual(await refusedResume(harness, { workingDirectory: undefined }), refused("Gateway conversation was not recorded."));
});

void test("an unsaved gateway start from another folder leaves an unknown resume on the own login", async context => {
  const harness = await world(context, { startAttempts: true });
  recordStart(harness.attempts, undefined, true, "w9:p9", "term-w9:p9", join(harness.directory, "elsewhere"));
  harness.receive(resumePayload("gemini", { workingDirectory: harness.directory }));
  await harness.replied();
  assert.equal(harness.reply().outcome, "ok", JSON.stringify(harness.reply()));
});

void test("a resume asking for the gateway does not move an own-login conversation", async context => {
  const harness = await world(context, { startAttempts: true, gatewayMember: "configured", geminiGateway: true });
  recordStart(harness.attempts, SESSION, false);
  assert.deepEqual(await refusedResume(harness, { expectedRoute: { label: "Gemini gateway", revision: "fixture" } }),
    refused("Conversation runs on its own sign-in."));
});

void test("a Gemini resume with no start store runs on the own login", async context => {
  const harness = await world(context, { startAttempts: true });
  harness.receive(resumePayload("gemini"));
  await harness.replied();
  assert.equal(harness.reply().outcome, "ok", JSON.stringify(harness.reply()));
});

for (const socket of ["daemon-a", undefined]) void test(`an own-login start takes a former gateway terminal, reads ready and takes a prompt (socket ${String(socket)})`, async context => {
  const harness = await world(context, { startAttempts: true, socketIdentity: socket });
  recordStart(harness.attempts, THREAD);
  harness.daemon.agyArgv = ["C:\\fixture\\agy\\bin\\AGY.EXE"];
  harness.receive(resumePayload("gemini"), "resume-running");
  await harness.replied();
  assert.equal(harness.reply().outcome, "refused", JSON.stringify(harness.reply()));
  assert.equal(harness.attempts!.hasGeminiGatewayLane("w1:p1"), true, "a running agy keeps the terminal");
  harness.daemon.agyArgv = undefined;
  harness.receive(resumePayload("gemini"));
  await harness.replied(2);
  assert.equal(harness.reply(1).outcome, "ok", JSON.stringify(harness.reply(1)));
  harness.daemon.agyArgv = ["/usr/local/bin/agy", "--conversation", SESSION];
  const listed = [{ pane_id: "w1:p1", workspace_id: "work", terminal_id: "term-w1:p1", agent: "agy", interactive_ready: true }];
  assert.equal(harness.unrouted!.observe(listed as unknown as Parameters<UnroutedGemini["observe"]>[0], 0)[0]?.interactive_ready, true);
  harness.receive({ paneId: "w1:p1", text: "hello" }, "prompt-1", "agent.prompt" as "agent.start");
  await harness.replied(3);
  assert.equal(harness.reply(2).outcome, "ok", JSON.stringify(harness.reply(2)));
  assert.equal(harness.daemon.prompts.length, 1);
});

void test("reading a gateway pane leaves a later expiry a plain refusal", async context => {
  const harness = await world(context, { startAttempts: true, find: new HerdrDaemonClientError("deadline-exceeded", "late") });
  recordStart(harness.attempts, THREAD);
  harness.receive(resumePayload("gemini"));
  await harness.replied();
  assert.equal(harness.reply().outcome, "refused", JSON.stringify(harness.reply()));
});

void test("a suspended agy keeps its gateway terminal", async context => {
  const harness = await world(context, { startAttempts: true });
  recordStart(harness.attempts, THREAD);
  harness.daemon.shellChildren = ["agy"];
  harness.receive(resumePayload("gemini"));
  await harness.replied();
  assert.equal(harness.reply().outcome, "refused", JSON.stringify(harness.reply()));
  assert.equal(harness.attempts!.hasGeminiGatewayLane("w1:p1"), true);
  assert.deepEqual(harness.daemon.starts, []);
});

void test("a released shell that still reports the gateway conversation takes another own-login start", async context => {
  const harness = await world(context, { startAttempts: true });
  recordStart(harness.attempts, THREAD);
  harness.daemon.sessionReports.push({ agent: "agy", source: "herdr:antigravity_cli", agent_session_id: THREAD });
  harness.receive(resumePayload("gemini"));
  await harness.replied();
  assert.equal(harness.reply().outcome, "ok", JSON.stringify(harness.reply()));
  assert.equal(harness.attempts!.geminiGatewayConversation(THREAD), true);
});

void test("an unrecorded gateway conversation is refused on an upgrade restore and on the command printed after it", async context => {
  const harness = await world(context, { startAttempts: true });
  recordStart(harness.attempts, undefined, true, "w1:p1", "term-prior");
  harness.daemon.cwd = harness.directory;
  const target = { ...restoreTarget(harness.directory), kind: "gemini" as const, sessionId: SESSION };
  const refusal = { message: "Gateway conversation was not recorded." };
  await assert.rejects(harness.resume({ ...target, duringUpgrade: true, priorTerminalId: "term-prior" }, 0), refusal);
  await assert.rejects(harness.resume(target, 0), refusal);
  assert.deepEqual(harness.daemon.starts, []);
});

void test("an unrecorded gateway conversation stays refused after an own-login start takes the terminal back", async context => {
  const harness = await world(context, { startAttempts: true,
    geminiOpen: () => Promise.resolve({ sessionId: THREAD, reap: () => Promise.resolve() }) });
  recordStart(harness.attempts, undefined);
  harness.receive(startPayload("gemini"), "fresh");
  await harness.replied();
  assert.equal(harness.reply().outcome, "ok", JSON.stringify(harness.reply()));
  harness.receive(resumePayload("gemini"));
  await harness.replied(2);
  assert.deepEqual(harness.reply(1).reason, refused("Gateway conversation was not recorded."));
});

void test("a conversation recorded on the own login resumes in a pane with an unrecorded gateway start", async context => {
  const harness = await world(context, { startAttempts: true });
  recordStart(harness.attempts, undefined);
  recordStart(harness.attempts, SESSION, false);
  harness.receive(resumePayload("gemini"));
  await harness.replied();
  assert.equal(harness.reply().outcome, "ok", JSON.stringify(harness.reply()));
});

for (const kind of ["claude", "codex"] as const) void test(`a raw ${kind} resume on a gateway member refuses missing gateway settings`, async context => {
  const harness = await world(context, { gatewayMember: "missing" });
  harness.receive(resumePayload(kind));
  await harness.replied();
  assert.equal(harness.reply().reason?.code, "gateway-unreachable");
  assert.ok(harness.diagnostics.includes('agent.start refused: {"code":"gateway-unreachable","cause":"Gateway route missing."}'));
  assert.equal(harness.daemon.starts.length, 0);
});

void test("a deploy restore resumes Codex in its bound pane through the gateway", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const harness = await world(context, { gatewayMember: "configured", githubLane: true });
  const cwd = harness.directory;
  harness.daemon.cwd = cwd;
  const socketPath = resolveSpawnRelaySocketPath(cwd);
  const key = deriveLaneStartKey("resume-test-secret");
  const listener = await startSpawnRelayListener({ socketPath, key, privateWindowsPipe: {},
    relay: () => assert.fail("restore ran through remote placement"),
    resumeInPane: target => harness.resume(target, 0),
  });
  try {
    const target = restoreTarget(cwd);
    const signal = AbortSignal.timeout(CONNECTOR_TEST_HANG_CEILING_MS);
    await assert.rejects(requestLocalResume(socketPath, key, { ...target, terminalId: "different" }, signal), /not-authorized/u);
    assert.equal(harness.daemon.starts.length, 0);
    await requestLocalResume(socketPath, key, target, signal);
    assert.equal(harness.daemon.shellSetups, 1);
    const [started] = harness.daemon.starts;
    assert.equal(harness.daemon.starts.length, 1);
    assert.equal(started?.pane_id, target.paneId);
    assert.deepEqual((started?.args as string[]).slice(0, 2), ["resume", THREAD]);
    assert.ok((started?.args as string[]).includes("model_provider='cairn-gateway'"));
    assert.equal(harness.daemon.sessionReports.at(-1)?.agent_session_id, THREAD);
    assert.deepEqual(harness.frames, []);
  } finally { await listener.close(); }
});

void test("a Claude resume uses its session and pane with only the requested launch controls", async context => {
  for (const route of ["own-login", "gateway", "gateway-bypass"] as const) {
    const gateway = route !== "own-login", bypass = route === "gateway-bypass";
    const harness = await world(context, { ...(gateway ? { gatewayMember: "configured" } : {}), allowBypass: true });
    harness.receive(resumePayload("claude", { ...(gateway ? { model: "opus", effort: "high" } : {}), ...(bypass ? { permissionMode: "bypass" } : {}) }));
    await harness.replied();
    assert.equal(harness.reply().outcome, "ok", JSON.stringify(harness.reply()));
    assert.deepEqual(harness.log, ["find", "agent.list", "pane.get", "record", "agent.start", "pane.report_agent_session", "pane.get"]);
    const [{ args, pane_id: paneId } = {}] = harness.daemon.starts;
    assert.equal(paneId, "w1:p1");
    assert.ok(Array.isArray(args));
    if (gateway) assert.ok(args[0] === "--settings" && typeof args[1] === "string");
    assert.deepEqual(args.slice(gateway ? 2 : 0), [...(gateway ? ["--model", "opus", "--effort", "high"] : []),
      ...(bypass ? ["--dangerously-skip-permissions"] : []), "--resume", SESSION]);
    const { result } = harness.reply();
    assert.deepEqual([result?.identity, result?.cairnAgentId], ["recorded", undefined]);
    assert.deepEqual(harness.finds, [{ kind: "claude", sessionId: SESSION, resolvedDirectory: "/spawn/project", aliases: harness.finds[0]?.aliases }]);
    assert.ok(harness.finds[0]?.aliases.includes("/spawn/project"));
    const [record] = await harness.records();
    assert.deepEqual([record?.cairnAgentId, record?.tuple, record?.launchPaneId, record?.launchTerminalId, record?.permissionMode],
      [MINTED_ID, tupleOf("claude", SESSION), "w1:p1", "term-w1:p1", bypass ? "bypass" : undefined]);
  }
});

void test("a raw Claude resume refuses a recorded profile before any daemon writes", async context => {
  const harness = await world(context, { gatewayMember: "configured", allowBypass: true });
  writeClaudeProfileFile(join(harness.directory, "claude-profile-sessions", profileDigest(NODE_ID), SESSION),
    JSON.stringify({ hostId: "host", epoch: KEPT_ID, revision: "a".repeat(64) }));
  harness.receive(resumePayload("claude", { permissionMode: "bypass" }));
  await harness.replied();
  assert.equal(harness.reply().reason?.code, "unsupported-action");
  assert.deepEqual(harness.log, []);
});

void test("Codex resumes with resume <id> first, opens no thread, and adds yolo mode only in bypass", async (t) => {
  for (const [mode, expected] of [
    ["default", ["resume", THREAD, "-c", "check_for_update_on_startup=false", "-c", "features.plugins=false"]],
    ["bypass", ["resume", THREAD, "-c", "check_for_update_on_startup=false", "-c", "features.plugins=false", "--dangerously-bypass-approvals-and-sandbox"]],
  ] as const) {
    const harness = await world(t, { allowBypass: true });
    harness.receive(resumePayload("codex", { permissionMode: mode }));
    await harness.replied();

    assert.equal(harness.reply().outcome, "ok", `${mode}: ${JSON.stringify(harness.reply())}`);
    assert.deepEqual(harness.daemon.starts[0]?.args, expected, mode);
    assert.equal(harness.log.includes("thread-open"), false, mode);
    assert.deepEqual((await harness.records())[0]?.tuple, tupleOf("codex", THREAD), mode);
  }
});

void test("a Codex resume whose flags define Cairn's server runs in its own process and names the pane it resumes into", async (context) => {
  const corpusMcpFlags = codexCorpusMcpFlags({ kind: "codex", registrations: [],
    host: { nodePath: "/usr/local/bin/node", serverPath: "/opt/cairn/mcp/server.mjs" } });
  assert.ok(corpusMcpFlags.accepted);
  const harness = await world(context, { corpusMcpFlags });
  harness.receive(resumePayload("codex"));
  await harness.replied();
  assert.equal(harness.reply().outcome, "ok", JSON.stringify(harness.reply()));
  assert.deepEqual(harness.daemon.starts[0]?.args, ["--no-daemon", "resume", THREAD,
    "-c", "check_for_update_on_startup=false", "-c", "features.plugins=false", ...corpusMcpFlags.flags,
    "-c", "mcp_servers.cairn-corpus.env.HERDR_PANE_ID='w1:p1'"]);
});

async function assertResumeReport(context: test.TestContext, kind: "claude" | "codex", sessionId: string) {
  const harness = await world(context);
  harness.receive(resumePayload(kind));
  await harness.replied();
  assert.equal(harness.reply().outcome, "ok", JSON.stringify(harness.reply()));
  const reports = harness.daemon.sessionReports.map((report) => [report.pane_id, report.source, report.agent, report.agent_session_id]);
  assert.deepEqual(reports, [["w1:p1", `herdr:${kind}`, kind, sessionId]]);
  assert.deepEqual(harness.log.slice(-3), ["agent.start", "pane.report_agent_session", "pane.get"]);
  assert.equal(harness.reply().result?.sessionId, sessionId);
}

void test("a Codex resume reports the resumed conversation to herdr after the start (CAI-2769)",
  context => assertResumeReport(context, "codex", THREAD));

void test("a Claude resume reports the resumed conversation to herdr after the start (CAI-3227)",
  context => assertResumeReport(context, "claude", SESSION));

void test("property: a resume's argv names the chosen session id exactly once and no other session id", async (t) => {
  await fc.assert(fc.asyncProperty(
    fc.constantFrom("claude" as const, "codex" as const),
    fc.constantFrom("default" as const, "bypass" as const),
    fc.uuid({ version: [4, 7] }),
    fc.option(fc.constantFrom("sonnet", "gpt-6-luna"), { nil: undefined }),
    fc.option(fc.constantFrom("low", "high"), { nil: undefined }),
    async (kind, mode, sessionId, model, effort) => {
      const harness = await world(t, { allowBypass: true });
      harness.receive(resumePayload(kind, {
        permissionMode: mode,
        resumeSessionId: sessionId,
        ...(model === undefined ? {} : { model }),
        ...(effort === undefined ? {} : { effort }),
      }));
      await harness.replied();
      const args = (harness.daemon.starts[0]?.args ?? []) as readonly string[];
      assert.equal(harness.reply().outcome, "ok", JSON.stringify(harness.reply()));
      assert.deepEqual(args.filter((arg) => UUID_TOKEN.test(arg)), [sessionId]);
      assert.equal(args.includes("--session-id"), false);
      assert.deepEqual(kind === "codex" ? args.slice(0, 2) : args.slice(-2), kind === "codex" ? ["resume", sessionId] : ["--resume", sessionId]);
    },
  ), { numRuns: 40 });
});

void test("a conversation Cairn knew keeps its Cairn agent ID: the record is relaunched in place and the ID is echoed", async (t) => {
  const harness = await world(t);
  await recordAgentIdentity(harness.path, keptIdentity("claude", {
    ...previousPane, launchProcess: { pid: 4_242, startedAtMs: 1_791_300_000_000 }, permissionMode: "bypass",
  }), []);
  harness.receive(resumePayload("claude"));
  await harness.replied();

  assert.equal(harness.reply().outcome, "ok", JSON.stringify(harness.reply()));
  assert.equal(harness.reply().result?.identity, "kept");
  assert.equal(harness.reply().result?.cairnAgentId, KEPT_ID);
  assert.deepEqual(harness.log, ["find", "agent.list", "pane.get", "relaunch", "agent.start", "pane.report_agent_session", "pane.get"]);
  const records = await harness.records();
  assert.deepEqual(records.map((record) => record.cairnAgentId), [KEPT_ID], "the minted ID is never recorded");
  assert.deepEqual(
    [records[0]?.launchPaneId, records[0]?.launchTerminalId, records[0]?.permissionMode, records[0]?.launchProcess],
    ["w1:p1", "term-w1:p1", undefined, undefined],
  );
  const parsed = parseConnectorFrame(harness.frames[0] ?? "");
  assert.equal(parsed.type, "connector.action.reply", "the kept reply parses on the sidecar's side");
});

void test("a parented resume records the kept conversation ID returned in its reply", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const harness = await world(context, { recordRoster: true });
  await recordAgentIdentity(harness.path, keptIdentity("claude", previousPane), []);
  harness.receive(resumePayload("claude", { parentName: "parent-orch", parentNode: "mac" }));
  await harness.replied();
  assert.equal(harness.reply().outcome, "ok");
  assert.equal(harness.reply().result?.cairnAgentId, KEPT_ID);
  const roster = await readWritableDispatchRoster(harness.rosterPath);
  assert.deepEqual(roster.agents["resume-claude"], {
    parentName: "parent-orch", parentNode: "mac", pane: "w1:p1",
    parentLabel: "parent-orch", cairnAgentId: KEPT_ID,
  });
  assert.equal(roster.agents["resume-claude"]?.cairnAgentId, harness.reply().result?.cairnAgentId);
});

void test("a kept record whose resume never reached herdr gets its prior launch back, and is never deleted", async (t) => {
  const harness = await world(t);
  const prior = keptIdentity("claude", {
    ...previousPane, launchProcess: { pid: 4_242, startedAtMs: 1_791_300_000_000 }, permissionMode: "bypass",
  });
  await recordAgentIdentity(harness.path, prior, []);
  harness.daemon.refuseStartBeforeWrite = true;
  harness.receive(resumePayload("claude"));
  await harness.replied();

  assert.notEqual(harness.reply().outcome, "ok");
  assert.equal(harness.log.includes("forget"), false);
  assert.deepEqual(await harness.records(), [prior]);
});

void test("an unknown conversation whose resume never reached herdr leaves no record", async (t) => {
  const harness = await world(t);
  harness.daemon.refuseStartBeforeWrite = true;
  harness.receive(resumePayload("codex"));
  await harness.replied();

  assert.notEqual(harness.reply().outcome, "ok");
  assert.deepEqual(await harness.records(), []);
});

async function stepResumeCleanup(context: test.TestContext, scenario: "claim" | "refuse" | "launch", known: boolean) {
  const cleanupStarted = Promise.withResolvers<void>();
  const releaseCleanup = Promise.withResolvers<void>();
  const cleanupFinished = Promise.withResolvers<void>();
  const secondCleanup = Promise.withResolvers<void>();
  let cleanups = 0;
  async function cleanup<TResult>(write: () => Promise<TResult>): Promise<TResult> {
    if (++cleanups > 1) {
      try { return await write(); } finally { secondCleanup.resolve(); }
    }
    cleanupStarted.resolve();
    await releaseCleanup.promise;
    try { return await write(); } finally { cleanupFinished.resolve(); }
  }
  let claims = 0;
  const harness = await world(context, { gatewayMember: "configured", githubLane: true,
    relaunch: async (path, request) => {
      const write = () => relaunchAgentIdentity(path, request);
      if (request.launch.launchId === undefined) return await cleanup(write);
      if (++claims === 2 && scenario === "claim") { releaseCleanup.resolve(); await cleanupFinished.promise; }
      return await write();
    },
    forget: (path, id, launchId) => cleanup(() => deleteAgentIdentity(path, id, launchId)),
  });
  const target = restoreTarget(harness.directory);
  const previous = known ? [keptIdentity(target.kind, previousPane)] : [];
  if (previous[0] !== undefined) await recordAgentIdentity(harness.path, previous[0], []);
  harness.daemon.cwd = target.cwd;
  let setups = 0;
  harness.daemon.beforeShellSetup = async () => {
    if (++setups > 1) {
      if (scenario !== "refuse") return;
      releaseCleanup.resolve();
      await cleanupFinished.promise;
    }
    assert.equal(harness.fenceOutstanding.refuseUnissued(2, "stale-fence"), 1);
  };
  const resume = (fence: number) => harness.resume(target, fence).then(() => "launched", (error: Error) => error.message);
  let firstReply: string | undefined;
  const first = resume(0).then(reply => { firstReply = reply; return reply; });
  await cleanupStarted.promise;
  const refused = await harness.records();
  let overlap: string;
  let replyBeforeCleanup: string | undefined;
  try { overlap = await resume(1); replyBeforeCleanup = firstReply; } finally { releaseCleanup.resolve(); }
  await cleanupFinished.promise;
  assert.match(await first, /stale-fence/u);
  if (scenario === "refuse") {
    const second = /busy/u.test(overlap) ? await resume(1) : overlap;
    assert.match(second, /stale-fence/u);
    await secondCleanup.promise;
    assert.deepEqual(await harness.records(), previous, "both refusals settled with no unlaunched identity");
    assert.deepEqual(harness.daemon.starts, []);
    assert.match(overlap, /busy/u);
    return;
  }
  assert.match(overlap, /busy/u, "the overlapping request cannot read or claim the record");
  assert.equal(replyBeforeCleanup, undefined, "the refusal was not delivered before cleanup");
  assert.deepEqual(await harness.records(), previous);
  assert.equal(await resume(1), "launched");
  const [saved] = await harness.records();
  assert.deepEqual(harness.daemon.starts.map(start => start.pane_id), [target.paneId]);
  assert.equal(saved?.launchTerminalId, target.terminalId);
  assert.ok(saved?.launchId);
  const refusedId = refused[0]?.launchId;
  assert.ok(refusedId);
  assert.notEqual(saved.launchId, refusedId);
  if (known) {
    assert.equal(saved.cairnAgentId, KEPT_ID);
    const rolledBack = await relaunchAgentIdentity(harness.path, { cairnAgentId: saved.cairnAgentId, tuple: saved.tuple,
      expectedLaunchTerminalId: saved.launchTerminalId, expectedLaunchId: refusedId, launch: { herdrSession: saved.herdrSession, ...previousPane } });
    assert.equal(rolledBack.kind, "changed");
  } else assert.equal(await deleteAgentIdentity(harness.path, saved.cairnAgentId, refusedId), false);
  assert.deepEqual(await harness.records(), [saved]);
}

void test("a retry cannot read the identity while a refused resume is rolling it back", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  await stepResumeCleanup(context, "claim", true);
});

void test("two pre-launch refusals leave no unlaunched identity", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  await stepResumeCleanup(context, "refuse", false);
});

void test("a successful retry waits for delayed cleanup and keeps its identity", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  for (const known of [true, false]) await stepResumeCleanup(context, "launch", known);
});

void test("a conversation listed live in any pane is refused session-live before anything is recorded or started", async (t) => {
  for (const kind of ["claude", "codex"] as const) {
    const harness = await world(t);
    harness.daemon.listed = [listedSession(kind, kind === "claude" ? SESSION : THREAD)];
    harness.receive(resumePayload(kind));
    await harness.replied();

    assert.equal(harness.reply().outcome, "refused", kind);
    assert.equal(harness.reply().reason?.code, "session-live", kind);
    assert.equal(harness.daemon.starts.length, 0, kind);
    assert.deepEqual(await harness.records(), [], kind);
  }
});

void test("two resumes of one conversation at once start exactly one agent; the other is refused session-live", async (t) => {
  const modes = process.platform === "win32" ? ["new", "known", "held-read"] : ["new", "known"];
  for (const mode of modes) {
    const known = mode !== "new";
    const bothPrepared = Promise.withResolvers<void>();
    let prepared = 0;
    let blockedRename: { pane: string | undefined; error: unknown } | undefined;
    const harness = await world(t, mode !== "held-read" ? {} : {
      relaunch: async (path, request) => {
        if (++prepared === 2) bothPrepared.resolve();
        await bothPrepared.promise;
        return await relaunchAgentIdentity(path, request, {
          renameFile: (source, target) => {
            if (blockedRename !== undefined) return renameSync(source, target);
            const reader = openSync(target, "r");
            try {
              renameSync(source, target);
            } catch (error) {
              blockedRename = { pane: request.launch.launchPaneId, error };
              throw error;
            } finally {
              closeSync(reader);
            }
          },
          wait: () => Promise.resolve(),
        });
      },
    });
    if (known) {
      const seeded = await recordAgentIdentity(harness.path, keptIdentity("claude"), []);
      assert.deepEqual(seeded, { kind: "recorded" });
    }
    harness.receive(resumePayload("claude", { paneId: "w1:p1" }), "resume-a");
    harness.receive(resumePayload("claude", { paneId: "w2:p1", cairnAgentId: SECOND_MINTED_ID }), "resume-b");
    await harness.replied(2);

    const replies = harness.frames.map((_, index) => harness.reply(index));
    const outcomes = replies.map((reply) => reply.outcome === "ok" ? "ok" : reply.reason?.code).sort();
    const stored = await harness.records();
    const starts = harness.daemon.starts.map((start) => start.pane_id);
    const evidence = JSON.stringify({ mode, replies, starts, stored, blockedRename, diagnostics: harness.diagnostics });
    assert.deepEqual(replies.map((reply) => reply.requestId).sort(), ["resume-a", "resume-b"], evidence);
    assert.deepEqual(outcomes, ["ok", "session-live"], evidence);
    assert.equal(starts.length, 1, evidence);
    const winner = replies.find((reply) => reply.outcome === "ok");
    const pane = winner?.requestId === "resume-a" ? "w1:p1" : "w2:p1";
    assert.deepEqual(starts, [pane], evidence);
    assert.equal(stored.length, 1, evidence);
    const minted = pane === "w1:p1" ? MINTED_ID : SECOND_MINTED_ID;
    assert.equal(stored[0]?.cairnAgentId, known ? KEPT_ID : minted, evidence);
    assert.equal(stored[0]?.launchPaneId, pane, evidence);
    assert.equal(stored[0]?.launchTerminalId, `term-${pane}`, evidence);
    if (mode === "held-read") {
      assert.equal((blockedRename?.error as NodeJS.ErrnoException | undefined)?.syscall, "rename", evidence);
      assert.equal((blockedRename?.error as NodeJS.ErrnoException | undefined)?.code, "EPERM", evidence);
      assert.equal(blockedRename?.pane, pane, evidence);
    }
    t.diagnostic(`${mode}: one start, one session-live refusal, saved identity matches the start${mode === "held-read" ? " after EPERM at rename" : ""}`);
  }
});

void test("a conversation the machine cannot find is refused session-not-found, and an unreadable store reader-unavailable", async (t) => {
  for (const [find, code] of [
    [false, "session-not-found"],
    [new SessionListRefusal("Claude Code conversations could not be read"), "reader-unavailable"],
  ] as const) {
    const harness = await world(t, { find });
    harness.receive(resumePayload("claude"));
    await harness.replied();

    assert.equal(harness.reply().reason?.code, code);
    assert.deepEqual(harness.log, ["find"], "nothing reaches herdr or the store");
  }
});

void test("a Codex conversation recorded elsewhere is refused with its folder, which the connector neither stores nor logs", async (t) => {
  for (const [folder, lastFolder] of [["/srv/work/elsewhere", "/srv/work/elsewhere"], ["/srv/work/two\nlines", undefined]] as const) {
    const harness = await world(t, { startAttempts: true, admitted: true, find: new CodexSessionElsewhere(folder) });
    const pane = { workspaceId: "work", paneId: "w1:p1", terminalId: "term-w1:p1" };
    harness.attempts!.consumeCreate("elsewhere", 0);
    harness.attempts!.bind("elsewhere", 0, pane);
    harness.receive(resumePayload("codex", { attempt: { id: "elsewhere", terminalId: pane.terminalId } }));
    await harness.replied();

    assert.deepEqual(harness.reply().reason,
      { code: "session-not-found", cause: "session-not-found", ...(lastFolder === undefined ? {} : { lastFolder }) });
    assert.deepEqual(harness.daemon.starts, []);
    assert.deepEqual(harness.attempts!.read("elsewhere", false, 0), { kind: "bound", pane, start: "revoked", refusal: "session-not-found" });
    assert.equal(harness.diagnostics.some(line => line.includes("/srv/work/")), false, harness.diagnostics.join("\n"));
  }
});

void test("a resume id that is not a lowercase UUID is refused at the connector before any argv is built", async (t) => {
  for (const malformed of ["--resume=x", `${SESSION} --fork-session`, "2186538d 088b 422f 986e e12c20b01aaf", SESSION.toUpperCase()]) {
    const harness = await world(t);
    harness.receive(resumePayload("claude", { resumeSessionId: malformed }));
    await harness.replied();

    assert.equal(harness.reply().reason?.code, "invalid-payload", malformed);
    assert.deepEqual(harness.log, [], malformed);
  }
});

void test("a connector that cannot look sessions up refuses a resume rather than starting a new conversation", async (t) => {
  const harness = await world(t, { lister: "absent" });
  harness.receive(resumePayload("claude"));
  await harness.replied();

  assert.equal(harness.reply().reason?.code, "unsupported-action");
  assert.equal(harness.daemon.starts.length, 0);
});

function helloConnector(sessionLister: SessionLister | undefined, windowsPrivacy?: FleetConnectorOptions["windowsPrivacy"]) {
  const socket = fakeSocket();
  const connector = new FleetConnector({
    ...(windowsPrivacy === undefined ? {} : { windowsPrivacy }),
    uplinkUrl: "ws://127.0.0.1:1/connector",
    credential: { nodeId: NODE_ID, secret: "resume-secret-value-here" },
    daemon: {
      clientSocketPath: "/unused",
      protocolVersion: 20,
      forkCommit: "8504e5cf",
      helloTimeoutMs: 1_000,
      maxFrameBytes: 4_194_304,
    },
    session: {
      defaultGeometry: { width: 120, height: 40 },
      maxPendingFrames: 8,
      maxPendingBytes: 65_536,
      reobserveBudget: 4,
      reobserveWindowMs: 60_000,
      baselineTimeoutMs: 1_000,
    },
    feedSource: { nodeId: NODE_ID, subscribe: () => () => undefined },
    reconnectInitialDelayMs: 60_000,
    reconnectMaxDelayMs: 60_000,
    socketFactory: () => socket,
    observationFactory: fakeObservations().factory,
    daemonClient: { request: async () => await Promise.reject(new Error("no daemon in this test")) },
    ...(sessionLister === undefined ? {} : { sessionLister }),
  });
  return { connector, socket };
}

void test("the unrouted check of a Windows connector reads the pane shell's table, with no reader registered", {
  skip: process.platform !== "win32", timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async context => {
  const windowsPrivacy = { fileIsPrivate: () => Promise.resolve(true), makePrivateDirectory: () => Promise.resolve(true) };
  const { connector } = helloConnector(undefined, windowsPrivacy);
  context.after(() => connector.stop());
  const table = { kind: "ok" as const, durationMs: 1, rows: [] };
  Object.assign(connector["options"], { geminiGatewayCoverage: () => ({ served: true, baseUrl: undefined }) });
  connector["readPaneShellTable"] = () => Promise.resolve(table);
  const detector = connector["createGeminiDetector"]({} as never, {} as never);
  assert.equal(await detector?.["options"].readTable?.(), table);
});

void test("the connector hands its executor the proof of who may read a Windows launch", () => {
  const windowsPrivacy = { fileIsPrivate: () => Promise.resolve(true), makePrivateDirectory: () => Promise.resolve(true) };
  const { connector } = helloConnector(undefined, windowsPrivacy);
  try {
    assert.equal(connector["actionExecutor"]?.["windowsPrivacy"], windowsPrivacy);
  } finally {
    void connector.stop();
  }
});

function helloResume(sessionLister: SessionLister | undefined): unknown {
  const { connector, socket } = helloConnector(sessionLister);
  try {
    connector.start();
    socket.open();
    const hello = parseConnectorFrame(socket.sent[0] ?? "");
    assert.ok(hello.type === "connector.hello");
    return hello.resume;
  } finally {
    void connector.stop();
  }
}

void test("the hello offers resume exactly when this connector can look sessions up", () => {
  const lister: SessionLister = { list: () => Promise.reject(new Error("unused")), find: () => Promise.resolve(false) };
  assert.equal(helloResume(lister), true);
  assert.equal(helloResume(undefined), undefined);
});

void test("muse resumes with resume <id> first and records the minted ID under the herdr:muse tuple", async (t) => {
  const harness = await world(t, { githubLane: true });
  harness.receive(resumePayload("muse", { workingDirectory: harness.directory }));
  await harness.replied();
  assert.equal(harness.reply().outcome, "ok", JSON.stringify(harness.reply()));
  assert.deepEqual(harness.finds.map((find) => [find.kind, find.sessionId]), [["muse", SESSION]]);
  assert.deepEqual(harness.daemon.starts[0]?.args, ["resume", SESSION, ...MUSE_LAUNCH.flags]);
  assert.deepEqual(harness.daemon.shellInputs.filter(text => text.includes("export META_API_KEY='cairn-gateway-placeholder'")).length, 1);
  assert.equal(harness.log.includes("muse-open"), false, "a resume never creates a session");
  const [record] = await harness.records();
  assert.deepEqual(
    [record?.cairnAgentId, record?.tuple, record?.launchPaneId, record?.launchTerminalId],
    [MINTED_ID, { agent: "muse", source: "herdr:muse", kind: "id", value: SESSION }, "w1:p1", "term-w1:p1"],
  );
});

void test("a muse resume is refused on macOS while its conversation is held or cannot be checked", async (t) => {
  for (const [held, platform, refused] of [[true, "darwin", true], [undefined, "darwin", true], [false, "darwin", false],
    [true, "linux", false], [true, "win32", false]] as const) {
    const harness = await world(t, { githubLane: true, platform, museProof: { held: () => Promise.resolve(held), paneRuns: () => Promise.resolve(false) } });
    await recordAgentIdentity(harness.path, keptIdentity("muse", { launchPaneId: "w1:p1", launchTerminalId: "term-old",
      launchId: KEPT_ID, launchedAtMs: 1 }), []);
    const saved = await harness.records();
    assert.equal(saved.length, 1);
    harness.receive(resumePayload("muse", { workingDirectory: harness.directory }));
    // On macOS the lane shell is polled on the hand-stepped clock.
    while (harness.frames.length === 0) {
      await until(() => harness.frames.length > 0 || harness.clock.parked(1_000), "the shell's next poll");
      if (harness.frames.length === 0) harness.clock.advance(1_000);
    }
    const reply = harness.reply();
    const what = `held ${String(held)} on ${platform}`;
    if (!refused) {
      assert.equal(JSON.stringify(reply).includes("session-live"), false, what);
      continue;
    }
    assert.equal(reply.outcome, "refused", what);
    assert.match(JSON.stringify(reply), /session-live/u, what);
    assert.equal(harness.daemon.starts.length, 0, what);
    assert.deepEqual(await harness.records(), saved, what);
  }
});

void test("a fresh muse launch at the executor resumes the created session and records no pane terminal", async (t) => {
  const harness = await world(t, {
    githubLane: true,
    museOpen: () => Promise.resolve({ sessionId: SESSION, reap: () => Promise.resolve() }),
  });
  harness.receive(startPayload("muse", { workingDirectory: harness.directory, name: "fresh-muse" }));
  await harness.replied();
  assert.equal(harness.reply().outcome, "ok", harness.diagnostics.join("\n"));
  assert.deepEqual(harness.daemon.starts[0]?.args, ["resume", SESSION, ...MUSE_LAUNCH.flags]);
  const [record] = await harness.records();
  assert.deepEqual(
    [record?.tuple, record?.launchPaneId, record?.launchTerminalId, record?.permissionMode],
    [{ agent: "muse", source: "herdr:muse", kind: "id", value: SESSION }, "w1:p1", undefined, undefined],
  );
});

void test("a fresh muse start saves its model and effort, and its resume starts with them", async (t) => {
  const harness = await world(t, {
    githubLane: true,
    museOpen: () => Promise.resolve({ sessionId: SESSION, reap: () => Promise.resolve() }),
  });
  harness.receive(startPayload("muse", { name: "saved-muse", workingDirectory: harness.directory, model: "muse-spark-1.3", effort: "xhigh" }));
  await harness.replied();
  assert.equal(harness.reply().outcome, "ok", JSON.stringify(harness.reply()));
  const [record] = await harness.records();
  assert.deepEqual(record?.launchSettings, { permissionMode: "default", model: "muse-spark-1.3", effort: "xhigh", startedRole: "lane" });

  harness.receive(resumePayload("muse", { workingDirectory: harness.directory }), "resume-2");
  await harness.replied(2);
  assert.equal(harness.reply(1).outcome, "ok", JSON.stringify(harness.reply(1)));
  assert.equal(harness.daemon.starts.length, 2);
  assert.deepEqual(harness.daemon.starts.at(-1)?.args,
    ["resume", SESSION, ...MUSE_LAUNCH.flags, "--model", "muse-spark-1.3", "--reasoning-effort", "xhigh"]);
});

void test("a muse resume takes the model and effort changed inside Muse over the saved pair", async (t) => {
  const museHome = await mkdtemp(join(await realpath(tmpdir()), "cairn-muse-resume-"));
  t.after(() => rm(museHome, { recursive: true, force: true }));
  const folder = join(museHome, "sessions", "2026", "12", "27", SESSION);
  await mkdir(folder, { recursive: true });
  const harness = await world(t, {
    githubLane: true,
    museOpen: () => Promise.resolve({ sessionId: SESSION, reap: () => Promise.resolve() }),
    sessionSettings: createSessionSettingsReader({ claudeHome: museHome, codexHome: museHome, codexServer: undefined, museHome }),
  });
  harness.receive(startPayload("muse", { name: "changed-muse", workingDirectory: harness.directory, model: "muse-spark-1.3", effort: "xhigh" }));
  await harness.replied();
  // Muse stamps each record in microseconds; these are after the launch above.
  const recordedAt = (Date.now() + 60_000) * 1_000;
  await writeFile(join(folder, "session.jsonl"), [
    { payload_type: "runtime.session.metadata", recorded_at: recordedAt, payload: { record: { model_id: "muse-wonder-full-1.0" } } },
    { payload_type: "runtime.reasoning_effort_reconfigure", recorded_at: recordedAt, payload: { record: { effective: "low" } } },
  ].map((record) => `${JSON.stringify(record)}\n`).join(""));

  harness.receive(resumePayload("muse", { workingDirectory: harness.directory }), "resume-2");
  await harness.replied(2);
  assert.equal(harness.reply(1).outcome, "ok", JSON.stringify(harness.reply(1)));
  assert.equal(harness.daemon.starts.length, 2);
  assert.deepEqual(harness.daemon.starts.at(-1)?.args,
    ["resume", SESSION, ...MUSE_LAUNCH.flags, "--model", "muse-wonder-full-1.0", "--reasoning-effort", "low"]);
});

void test("muse fresh and resumed launches pass --trust-workspace only when trustSeeded is seeded", async (context) => {
  const freshTrusted = await world(context, {
    githubLane: true, trustWorkspace: "seeded",
    museOpen: () => Promise.resolve({ sessionId: SESSION, reap: () => Promise.resolve() }),
  });
  freshTrusted.receive(startPayload("muse", { workingDirectory: freshTrusted.directory, name: "trusted-muse", model: "muse-wonder-full-1.0" }));
  await freshTrusted.replied();
  assert.equal(freshTrusted.reply().outcome, "ok", JSON.stringify(freshTrusted.reply()));
  assert.equal(freshTrusted.reply().result?.trustSeeded, "seeded");
  assert.deepEqual(freshTrusted.daemon.starts[0]?.args, ["resume", SESSION, ...MUSE_LAUNCH.flags, "--model", "muse-wonder-full-1.0", "--trust-workspace"]);

  const resumedTrusted = await world(context, { githubLane: true, trustWorkspace: "seeded" });
  resumedTrusted.receive(resumePayload("muse", { workingDirectory: resumedTrusted.directory }));
  await resumedTrusted.replied();
  assert.equal(resumedTrusted.reply().outcome, "ok", JSON.stringify(resumedTrusted.reply()));
  assert.equal(resumedTrusted.reply().result?.trustSeeded, "seeded");
  assert.deepEqual(resumedTrusted.daemon.starts[0]?.args, ["resume", SESSION, ...MUSE_LAUNCH.flags, "--trust-workspace"]);

  for (const untrustedOutcome of ["outside-spawn-root", "not-applicable", "failed"] as const) {
    const untrusted = await world(context, {
      githubLane: true, trustWorkspace: untrustedOutcome,
      museOpen: () => Promise.resolve({ sessionId: SESSION, reap: () => Promise.resolve() }),
    });
    untrusted.receive(startPayload("muse", { workingDirectory: untrusted.directory, name: `untrusted-${untrustedOutcome}` }));
    await untrusted.replied();
    assert.equal(untrusted.reply().outcome, "ok", JSON.stringify(untrusted.reply()));
    assert.equal(untrusted.reply().result?.trustSeeded, untrustedOutcome);
    assert.deepEqual(untrusted.daemon.starts[0]?.args, ["resume", SESSION, ...MUSE_LAUNCH.flags]);
  }
});

void test("a fresh gemini bypass launch invokes Herdr kind agy with --conversation and reports herdr:antigravity_cli", async (context) => {
  const harness = await world(context, {
    allowBypass: true,
    geminiOpen: () => Promise.resolve({ sessionId: SESSION, reap: () => Promise.resolve() }),
  });
  harness.receive(startPayload("gemini", { name: "fresh-agy", model: "gemini-4-neon", effort: "high", permissionMode: "bypass" }));
  await harness.replied();
  assert.equal(harness.reply().outcome, "ok", JSON.stringify(harness.reply()));
  assert.equal(harness.daemon.starts[0]?.kind, "agy");
  assert.deepEqual(harness.daemon.starts[0]?.args, ["--model", "gemini-4-neon-high", "--dangerously-skip-permissions",
    "--settings", join(harness.directory, "agy-settings.json"), "--conversation", SESSION]);
  assert.partialDeepStrictEqual(harness.daemon.sessionReports[0], {
    pane_id: "w1:p1", agent: "agy", source: "herdr:antigravity_cli", agent_session_id: SESSION,
  });
  const [record] = await harness.records();
  assert.deepEqual(
    [record?.agentKind, record?.tuple, record?.launchPaneId, record?.launchTerminalId, record?.permissionMode],
    ["gemini", { agent: "agy", source: "herdr:antigravity_cli", kind: "id", value: SESSION }, "w1:p1", "term-w1:p1", "bypass"],
  );
});

void test("a gemini start whose settings file cannot be written refuses, logs the file, and starts nothing in Herdr", async (context) => {
  const harness = await world(context, {
    allowBypass: true,
    geminiOpen: () => Promise.resolve({ sessionId: SESSION, reap: () => Promise.resolve() }),
  });
  // A directory where the file belongs makes the rename fail on every platform.
  const settingsPath = join(harness.directory, "agy-settings.json");
  await mkdir(settingsPath);
  harness.receive(startPayload("gemini", { name: "fresh-agy", model: "gemini-4-neon", effort: "high", permissionMode: "bypass" }));
  await harness.replied();
  const reply = harness.reply();
  assert.equal(reply.outcome, "refused", JSON.stringify(reply));
  assert.equal(reply.reason?.code, "launch-precondition-failed");
  assert.ok(harness.diagnostics.some(line => line.includes("fresh-agy refused") && line.includes(settingsPath)), harness.diagnostics.join("\n"));
  assert.deepEqual(harness.daemon.starts, []);
});

void test("gemini resumes with Herdr kind agy, --conversation <id>, and keeps its Cairn agent ID", async (context) => {
  const harness = await world(context);
  await recordAgentIdentity(harness.path, {
    cairnAgentId: KEPT_ID, herdrSession: "default", agentKind: "gemini",
    tuple: { agent: "agy", source: "herdr:antigravity_cli", kind: "id", value: SESSION },
    launchPaneId: "w9:p1", launchTerminalId: "term-old", launchId: "11111111-1111-4111-8111-111111111111",
  }, []);
  harness.receive(resumePayload("gemini"));
  await harness.replied();
  assert.equal(harness.reply().outcome, "ok", JSON.stringify(harness.reply()));
  assert.equal(harness.reply().result?.cairnAgentId, KEPT_ID);
  assert.deepEqual(harness.finds.map((find) => [find.kind, find.sessionId]), [["gemini", SESSION]]);
  assert.equal(harness.daemon.starts[0]?.kind, "agy");
  assert.deepEqual(harness.daemon.starts[0]?.args, ["--settings", join(harness.directory, "agy-settings.json"), "--conversation", SESSION]);
  assert.equal(harness.log.includes("gemini-open"), false, "a resume never creates a conversation");
  assert.partialDeepStrictEqual(harness.daemon.sessionReports[0], {
    pane_id: "w1:p1", agent: "agy", source: "herdr:antigravity_cli", agent_session_id: SESSION,
  });
});

void test("Gemini resumes a conversation with the agy bypass flag", async (context) => {
  const harness = await world(context, { allowBypass: true });
  harness.receive(resumePayload("gemini", { permissionMode: "bypass" }));
  await harness.replied();
  assert.equal(harness.reply().outcome, "ok", JSON.stringify(harness.reply()));
  assert.equal(harness.daemon.starts[0]?.kind, "agy");
  assert.deepEqual(harness.daemon.starts[0]?.args, [
    "--dangerously-skip-permissions", "--settings", join(harness.directory, "agy-settings.json"), "--conversation", SESSION,
  ]);
});

void test("Gemini resumes the conversation from an uppercase Herdr rotation", async (context) => {
  const harness = await world(context, { gatewayMember: "configured", trustWorkspace: true });
  harness.daemon.cwd = harness.directory;
  const launchTerminalId = "term-old";
  const launchProcess = { pid: process.pid, startedAtMs: 1 };
  const fromTuple = { ...AGY_RECORD.tuple, value: THREAD };
  const tuple = { ...fromTuple, value: SESSION.toUpperCase() };
  assert.deepEqual(await recordAgentIdentity(harness.path, { ...AGY_RECORD, launchTerminalId, launchProcess, tuple: fromTuple }, []),
    { kind: "recorded" });
  const before = await readAgentIdentities(harness.path);
  const stamped = stampFeedEvent({ event: "agent.list", agents: [{
    agent: "agy", name: "gem", agent_status: "idle", agent_session: tuple,
    pane_id: AGY_RECORD.launchPaneId, workspace_id: "w1", terminal_id: launchTerminalId,
  }] }, before, AGY_RECORD.herdrSession, () => ({ process: launchProcess, listedSession: tuple.value }));
  assert.equal(stamped.sessionRotations.length, 1);
  await recordSessionRotations(harness.path, stamped.sessionRotations.map(rotation => ({ ...rotation, heldNow: () => SESSION })));
  const read = await readAgentIdentities(harness.path);
  assert.ok(read.kind === "ok");
  const [record] = read.records;
  assert.ok(record);
  await harness.resume({ ...restoreTarget(harness.directory), kind: "gemini", sessionId: record.tuple.value }, 0);
  assert.deepEqual(harness.finds.map(find => [find.kind, find.sessionId]), [["gemini", SESSION]]);
  const args = harness.daemon.starts[0]?.args;
  assert.ok(Array.isArray(args));
  assert.deepEqual(args.slice(-2), ["--conversation", SESSION]);
  assert.equal(record.tuple.value, SESSION);
});

void test("Gemini resumes a previously stored uppercase conversation UUID", async (context) => {
  const harness = await world(context, { gatewayMember: "configured", trustWorkspace: true });
  harness.daemon.cwd = harness.directory;
  const sessionId = SESSION.toUpperCase();
  assert.deepEqual(await recordAgentIdentity(harness.path, { ...AGY_RECORD, launchPaneId: "w9:p1",
    tuple: { ...AGY_RECORD.tuple, value: sessionId } }, []),
    { kind: "recorded" });
  await harness.resume({ ...restoreTarget(harness.directory), kind: "gemini", sessionId }, 0);
  assert.deepEqual(harness.finds.map(find => [find.kind, find.sessionId]), [["gemini", SESSION]]);
  const args = harness.daemon.starts[0]?.args;
  assert.ok(Array.isArray(args));
  assert.deepEqual(args.slice(-2), ["--conversation", SESSION]);
  assert.ok(harness.log.includes("relaunch"));
});

void test("gemini resume reads a daemon-returned agy antigravity_cli agent_session", async (context) => {
  const harness = await world(context, { gatewayMember: "configured" });
  harness.daemon.cwd = harness.directory;
  harness.daemon.startAgentSession = { agent: "agy", source: "herdr:antigravity_cli", kind: "id", value: SESSION };
  await harness.resume({
    type: "session.resume", kind: "gemini", name: "resume-agy", cwd: harness.directory,
    paneId: "w1:p1", terminalId: "term-w1:p1", sessionId: SESSION,
  }, 0);
  assert.equal(harness.daemon.sessionReports.length, 0);
});

type RoleRow = Readonly<{ saved: "unrecorded" | "no settings" | Readonly<Record<string, unknown>>; wire: Readonly<Record<string, unknown>>;
  kind: string; record: Readonly<Record<string, unknown>>; diagnostic?: string }>;
const ROLE_MODEL = { model: "opus", effort: "high" } as const;
// Written by hand from the CAI-6301 role rule: a wire role wins, an absent one takes the saved role, and unknown uses the name rule.
const roleRows: ReadonlyArray<readonly [string, RoleRow]> = [
  ["a wire role wins over the saved one", { saved: { agentRole: "orchestrator" }, wire: { agentRole: "director" }, kind: "director",
    record: { agentRole: "director" } }],
  ["a resume with a new role replaces the role the session was started with", { saved: { agentRole: "lane", startedRole: "lane" },
    wire: { agentRole: "orchestrator" }, kind: "orchestrator", record: { agentRole: "orchestrator" } }],
  ["a null wire role is none and uses the name rule", { saved: { agentRole: "director" }, wire: { agentRole: null }, kind: "lane",
    record: { agentRole: null } }],
  ["an absent wire role takes the saved one", { saved: { agentRole: "director" }, wire: {}, kind: "director", record: { agentRole: "director" } }],
  ["a saved none role uses the name rule and says none was recorded", { saved: { agentRole: null }, wire: {}, kind: "lane", record: { agentRole: null },
    diagnostic: "No role was recorded for resume-claude at launch. Using the role its name implies." }],
  ["a director name with a saved none role leaves the kind unset", { saved: { agentRole: null }, wire: { name: "cairn-director" }, kind: "unset",
    record: { agentRole: null }, diagnostic: "No role was recorded for cairn-director at launch. Using the role its name implies." }],
  ["saved settings without a role are unknown", { saved: {}, wire: {}, kind: "lane", record: {},
    diagnostic: "Saved role unavailable for resume-claude (not saved). Using the role its name implies." }],
  ["a record without settings is unknown", { saved: "no settings", wire: {}, kind: "lane", record: {},
    diagnostic: "Saved role unavailable for resume-claude (no settings). Using the role its name implies." }],
  ["an unrecorded conversation is unknown", { saved: "unrecorded", wire: {}, kind: "lane", record: {},
    diagnostic: "Saved role unavailable for resume-claude (unrecorded). Using the role its name implies." }],
];

for (const [title, row] of roleRows) {
  void test(`resume role: ${title}`, async (context) => {
    const harness = await world(context, { gatewayMember: "configured", githubLane: true });
    if (row.saved !== "unrecorded") {
      const settings = row.saved === "no settings" ? {} : { launchSettings: { permissionMode: "default", ...row.saved } };
      assert.equal((await recordAgentIdentity(harness.path, keptIdentity("claude", {
        launchPaneId: "w1:p1", launchId: KEPT_ID, launchTerminalId: "term-before", ...settings,
      } as Partial<AgentIdentityRecord>), [])).kind, "recorded");
    }
    harness.receive(startPayload("claude", { workingDirectory: harness.directory, resumeSessionId: SESSION, ...ROLE_MODEL, ...row.wire }));
    await harness.replied();
    assert.equal(harness.reply().outcome, "ok", JSON.stringify(harness.reply()));
    const script = harness.daemon.shellInputs.join("\n");
    const kind = /export CAIRN_AGENT_KIND='?([\w-]*)'?;/u.exec(script)?.[1] ?? (/\bunset CAIRN_AGENT_KIND;/u.test(script) ? "unset" : undefined);
    const [record] = await harness.records();
    assert.deepEqual({ kind, settings: record?.launchSettings, diagnostics: harness.diagnostics.filter(line => /^(?:Saved role|No role was recorded)/u.test(line)) },
      { kind: row.kind, settings: { permissionMode: "default", ...ROLE_MODEL, ...row.record, ...(row.kind === "unset" ? {} : { startedRole: row.kind }) }, diagnostics: row.diagnostic === undefined ? [] : [row.diagnostic] });
  });
}

async function resumedKind(context: test.TestContext, kind: "claude" | "codex", saved: "lane" | "orchestrator",
  wire: Readonly<Record<string, unknown>>) {
  const harness = await world(context, { gatewayMember: "configured", githubLane: true });
  assert.equal((await recordAgentIdentity(harness.path, keptIdentity(kind, { launchPaneId: "w1:p1", launchId: KEPT_ID,
    launchTerminalId: "term-before", launchSettings: { permissionMode: "default", agentRole: saved } }), [])).kind, "recorded");
  harness.receive(startPayload(kind, { workingDirectory: harness.directory, resumeSessionId: kind === "codex" ? THREAD : SESSION, ...ROLE_MODEL, ...wire }));
  await harness.replied();
  assert.equal(harness.reply().outcome, "ok", JSON.stringify(harness.reply()));
  return (await harness.records())[0]?.launchSettings?.startedRole;
}

void test("a resume takes the role set for the agent its conversation is recorded to", async (context) => {
  const set = { resumeRoles: { [KEPT_ID]: "orchestrator" } };
  assert.equal(await resumedKind(context, "claude", "lane", set), "orchestrator");
  assert.equal(await resumedKind(context, "codex", "lane", set), "orchestrator");
  assert.equal(await resumedKind(context, "claude", "lane", { ...set, agentRole: "director" }), "orchestrator");
});

void test("a role taken back is gone for a resume", async (context) => {
  assert.equal(await resumedKind(context, "claude", "orchestrator", { resumeRoles: { [MINTED_ID]: "orchestrator" } }), "lane");
  assert.equal(await resumedKind(context, "claude", "lane", { resumeRoles: { [MINTED_ID]: "director" }, agentRole: "orchestrator" }), "orchestrator");
});

const savedLaunch = { model: "gpt-saved", effort: "low", permissionMode: "default" } as const;

async function resumeSaved(context: test.TestContext, saved: AgentIdentityRecord["launchSettings"],
  extra: Readonly<Record<string, unknown>> = {}, pane: "created-for-resume" | "existing" = "created-for-resume") {
  const harness = await world(context, { ...(pane === "existing" ? {} : { admitted: true }), trustWorkspace: true, platform: "linux" });
  await recordAgentIdentity(harness.path, keptIdentity("codex", { ...previousPane,
    ...(saved === undefined ? {} : { launchId: "launch-old", launchSettings: saved }) }), []);
  if (pane === "created-for-resume") {
    harness.receive({ label: "lane", workingDirectory: harness.directory, profile: null, resumeSessionId: THREAD }, "create-1", "workspace.create");
    await harness.replied();
    assert.equal(harness.reply().outcome, "ok", harness.diagnostics.join("\n"));
  }
  const at = harness.frames.length;
  harness.receive(resumePayload("codex", { workingDirectory: harness.directory, ...extra }));
  await harness.replied(at + 1);
  return { harness, reply: harness.reply(at), args: JSON.stringify(harness.daemon.starts[0]?.args ?? []) };
}

void test("a resume takes each missing model or effort from the saved record and keeps it saved", async (context) => {
  for (const row of [
    { given: {}, model: "gpt-saved", effort: "low" },
    { given: { model: "gpt-typed" }, model: "gpt-typed", effort: "low" },
    { given: { effort: "high" }, model: "gpt-saved", effort: "high" },
  ]) {
    const { harness, reply, args } = await resumeSaved(context, savedLaunch, row.given);
    assert.equal(reply.outcome, "ok", harness.diagnostics.join("\n"));
    assert.ok(args.includes(`"-m","${row.model}"`) && args.includes(`"model_reasoning_effort=${row.effort}"`), args);
    assert.deepEqual([reply.result?.model, reply.result?.effort], [row.model, row.effort]);
    const launch = (await harness.records())[0]?.launchSettings;
    assert.deepEqual([launch?.model, launch?.effort], [row.model, row.effort]);
  }
});

void test("a Codex resume in a new pane with no model is refused, and a pane that was already there is not", async (context) => {
  const refused = await resumeSaved(context, undefined);
  assert.equal(refused.reply.reason?.code, "resume-model-unknown", refused.harness.diagnostics.join("\n"));
  assert.equal(refused.harness.daemon.starts.length, 0);
  const at = refused.harness.frames.length;
  refused.harness.receive(resumePayload("codex", { workingDirectory: refused.harness.directory }), "resume-again");
  await refused.harness.replied(at + 1);
  assert.equal(refused.harness.reply(at).outcome, "ok", refused.harness.diagnostics.join("\n"));
  const given = await resumeSaved(context, undefined, { model: "gpt-typed" });
  assert.equal(given.reply.outcome, "ok", given.harness.diagnostics.join("\n"));
  const existing = await resumeSaved(context, undefined, {}, "existing");
  assert.equal(existing.reply.outcome, "ok", existing.harness.diagnostics.join("\n"));
});

void test("a lane resume into a pane an earlier resume left behind is not refused", async (context) => {
  const harness = await world(context, { admitted: true, gatewayMember: "configured", platform: "linux" });
  harness.daemon.cwd = harness.directory;
  harness.receive({ label: "lane", workingDirectory: harness.directory, profile: null, resumeSessionId: THREAD }, "create-1", "workspace.create");
  await harness.replied();
  await harness.resume(restoreTarget(harness.directory), 0);
  assert.equal(harness.daemon.starts.length, 1);
});

void test("a member upgrade over a record saved without a terminal takes the running process's settings", async (context) => {
  const harness = await world(context, { trustWorkspace: true, gatewayMember: "configured", platform: "linux" });
  await recordAgentIdentity(harness.path, keptIdentity("claude", { launchSettings: savedLaunch }), []);
  harness.daemon.cwd = harness.directory;
  await harness.resume({ ...restoreTarget(harness.directory), kind: "claude", sessionId: SESSION, duringUpgrade: true, priorTerminalId: "previous",
    legacySettings: { model: "gpt-running", effort: "high", permissionMode: "default" } }, 0);
  const args = JSON.stringify(harness.daemon.starts[0]?.args);
  assert.ok(args.includes('"--model","gpt-running"') && args.includes('"--effort","high"'), args);
});

void test("a Gemini resume names the model and effort that start when the model name carries an effort", async (context) => {
  for (const row of [
    { saved: undefined, given: { model: "gemini-4-neon-high" }, flags: ["gemini-4-neon-high"], launch: ["gemini-4-neon", "high"] },
    { saved: "gemini-4-neon-high", given: { effort: "low" }, flags: ["gemini-4-neon-low"], launch: ["gemini-4-neon", "low"] },
    { saved: undefined, given: { model: "gemini-4-neon", effort: "medium" }, flags: ["gemini-4-neon-medium"], launch: ["gemini-4-neon", "medium"] },
    { saved: undefined, given: { model: "gemini-4-carbon-high" }, flags: ["gemini-4-carbon-high"], launch: ["gemini-4-carbon-high", undefined] },
    { saved: "gemini-4-carbon-high", given: {}, flags: ["gemini-4-carbon-high"], launch: ["gemini-4-carbon-high", undefined] },
    { saved: undefined, given: { model: "gemini-4-carbon-high", effort: "low" }, flags: ["gemini-4-carbon", "--effort", "low"], launch: ["gemini-4-carbon", "low"] },
  ] as const) {
    const harness = await world(context);
    await recordAgentIdentity(harness.path, { cairnAgentId: KEPT_ID, herdrSession: "default", agentKind: "gemini",
      tuple: { agent: "agy", source: "herdr:antigravity_cli", kind: "id", value: SESSION },
      ...(row.saved === undefined ? {} : { launchSettings: { model: row.saved, permissionMode: "default" } }) }, []);
    harness.receive(resumePayload("gemini", row.given));
    await harness.replied();
    assert.equal(harness.reply().outcome, "ok", harness.diagnostics.join("\n"));
    const args = JSON.stringify(harness.daemon.starts[0]?.args);
    assert.ok(args.includes(`${JSON.stringify(["--model", ...row.flags]).slice(1, -1)},`), args);
    const launch = (await harness.records())[0]?.launchSettings;
    for (const named of [harness.reply().result, launch]) assert.deepEqual([named?.model, named?.effort], row.launch);
  }
});

void test("a member upgrade takes no saved effort from a record saved without a terminal", async (context) => {
  const harness = await world(context, { trustWorkspace: true, gatewayMember: "configured", platform: "linux" });
  await recordAgentIdentity(harness.path, keptIdentity("claude", { launchSettings: savedLaunch }), []);
  harness.daemon.cwd = harness.directory;
  await harness.resume({ ...restoreTarget(harness.directory), kind: "claude", sessionId: SESSION, duringUpgrade: true, priorTerminalId: "previous",
    legacySettings: { model: "gpt-running", permissionMode: "default" } }, 0);
  const args = JSON.stringify(harness.daemon.starts[0]?.args);
  assert.ok(args.includes('"--model","gpt-running"') && !args.includes("--effort"), args);
  assert.deepEqual((await harness.records())[0]?.launchSettings, { model: "gpt-running", permissionMode: "default", startedRole: "lane" });
});

const paneSettings = { permissionMode: "bypass", model: "opus", effort: "high" } as const;

async function paneAtShell(context: test.TestContext, machine: Parameters<typeof world>[1]) {
  const harness = await world(context, { trustWorkspace: true, platform: "linux", ...machine });
  harness.daemon.cwd = harness.directory;
  return harness;
}

/** A pane at its shell whose Claude conversation has a record holding these settings. */
async function paneWithRecord(context: test.TestContext, machine: Parameters<typeof world>[1], saved: AgentIdentityRecord["launchSettings"],
  launched: Pick<AgentIdentityRecord, "launchedAtMs"> = {}) {
  const harness = await paneAtShell(context, machine);
  // In the store's own key order, so a record put back compares byte for byte.
  const { agentKind, tuple, herdrSession, ...held } = keptIdentity("claude", { ...previousPane, ...launched,
    ...(saved === undefined ? {} : { launchId: "launch-old", launchSettings: saved, ...(saved.permissionMode === "bypass" ? { permissionMode: "bypass" } : {}) }) });
  await recordAgentIdentity(harness.path, { agentKind, tuple, herdrSession, ...held }, []);
  return harness;
}

/** `cairn lane resume` of that conversation. */
function resumeInPane(harness: Awaited<ReturnType<typeof world>>) {
  return harness.resume({ type: "session.resume", kind: "claude", name: "resume-claude", cwd: harness.directory,
    paneId: "w1:p1", terminalId: "term-w1:p1", sessionId: SESSION }, 0);
}

/** An open switch of the recorded conversation, at home in w1:p1. */
async function saveOpenSwitch(harness: Awaited<ReturnType<typeof world>>) {
  const outcome = await saveAgentSwitch(harness.path, { ...keptIdentity("claude"), switch: { id: "switch-1", permissionMode: "default",
    state: "waiting", sessionId: SESSION, process: { pid: 11, startedAtMs: 100 }, deadlineAtMs: 900_000,
    home: { paneId: "w1:p1", terminalId: "term-w1:p1", cwd: harness.directory } } });
  assert.equal(outcome.kind, "saved");
}

void test("an open switch refuses every other start in its pane or of its conversation, and lets its own through", async (context) => {
  const harness = await paneWithRecord(context, { ownLogins: true, causes: true }, undefined);
  await saveOpenSwitch(harness);
  harness.receive(startPayload("claude", { workingDirectory: harness.directory }), "same-pane");
  await harness.replied(1);
  harness.receive(resumePayload("claude", { workingDirectory: harness.directory, paneId: "w2:p1" }), "same-conversation");
  await harness.replied(2);
  assert.deepEqual([harness.reply(0).reason?.code, harness.reply(1).reason?.code], ["source-held", "source-held"]);
  assert.deepEqual([harness.reply(0).reason, harness.reply(1).reason].map((reason) => reason !== undefined && "cause" in reason && reason.cause),
    ["A switch is already open", "A switch is already open"]);
  await assert.rejects(resumeInPane(harness), /^Error: A switch is already open/u);
  assert.equal(harness.daemon.starts.length, 0);
  await harness.resume({ type: "session.resume", kind: "claude", name: "resume-claude", cwd: harness.directory,
    paneId: "w1:p1", terminalId: "term-w1:p1", sessionId: SESSION, switchId: "switch-1" }, 0);
  assert.equal(harness.daemon.starts.length, 1, harness.diagnostics.join("\n"));
});

void test("a move whose time ran out while the switches were read holds nothing", async (context) => {
  const harness = await world(context, { admitted: true, startAttempts: true });
  const executor = harness.executor as unknown as { openSwitches(): Promise<unknown> };
  const read = executor.openSwitches.bind(executor);
  context.mock.method(executor, "openSwitches", async () => {
    const open = await read();
    harness.passDeadline();
    return open;
  });
  harness.receive({ operationId: "move-1" }, "move-1", "bulk-move.hold");
  await harness.replied(1);
  // The reply goes out at the deadline; what follows the read runs on before the next turn of the loop.
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(harness.attempts?.sourceHold(), null);
});

void test("an open switch answers a move as refused and holds nothing, and an unreadable record lets no move through", async (context) => {
  const machine = { admitted: true, startAttempts: true } as const;
  const harness = await world(context, machine);
  await saveOpenSwitch(harness);
  harness.receive({ operationId: "move-1" }, "move-1", "bulk-move.hold");
  await harness.replied(1);
  assert.deepEqual(harness.reply(0).result, { operationId: "move-1", inventory: { kind: "unknown", reason: "switch-open" } });
  assert.equal(harness.attempts?.sourceHold(), null);
  await writeFile(harness.path, "not json");
  harness.receive({ operationId: "move-1" }, "move-2", "bulk-move.hold");
  await harness.replied(2);
  assert.equal(harness.reply(1).outcome, "refused");
  for (const [index, requestId] of ["start-unreadable", "start-unreadable-again"].entries()) {
    harness.receive(startPayload("claude", { paneId: `w${String(index + 1)}:p1`, name: requestId }), requestId);
    await harness.replied(3 + index);
  }
  assert.equal(harness.diagnostics.filter((line) => line.includes("without checking for an open switch")).length, 1);
  assert.deepEqual([harness.reply(2).outcome, harness.reply(3).outcome], ["ok", "ok"]);
  const other = await paneWithRecord(context, { ownLogins: true }, undefined);
  await writeFile(other.path, "not json");
  await resumeInPane(other);
  assert.equal(harness.attempts?.sourceHold(), null);
});

void test("a resume in a pane starts in the recorded mode, model and effort and keeps them recorded", async (context) => {
  for (const [machine, login] of [[{ gatewayMember: "configured" }, "gateway"], [{ ownLogins: true }, "own logins"]] as const) {
    const harness = await paneWithRecord(context, { ...machine, allowBypass: true }, paneSettings);
    assert.equal(await resumeInPane(harness), undefined, `${login}: ${harness.diagnostics.join("\n")}`);
    const args = JSON.stringify(harness.daemon.starts[0]?.args ?? []);
    for (const flag of ['"--dangerously-skip-permissions"', '"--model","opus"', '"--effort","high"']) assert.ok(args.includes(flag), `${login}: ${args}`);
    assert.partialDeepStrictEqual((await harness.records())[0], { permissionMode: "bypass", launchSettings: paneSettings }, login);
  }
});

void test("a resume given a mode starts in it instead of the recorded one, and bypass still needs the machine's own setting", async (context) => {
  for (const [allowBypass, chosen, saved, bypasses] of [[true, "default", paneSettings, false], [true, "bypass", { ...paneSettings, permissionMode: "default" }, true]] as const) {
    const harness = await paneWithRecord(context, { gatewayMember: "configured", allowBypass }, saved);
    await harness.resume({ type: "session.resume", kind: "claude", name: "resume-claude", cwd: harness.directory,
      paneId: "w1:p1", terminalId: "term-w1:p1", sessionId: SESSION, permissionMode: chosen }, 0);
    assert.equal(JSON.stringify(harness.daemon.starts[0]?.args ?? []).includes('"--dangerously-skip-permissions"'), bypasses, chosen);
  }
  const refused = await paneWithRecord(context, { gatewayMember: "configured", allowBypass: false }, { ...paneSettings, permissionMode: "default" });
  await assert.rejects(refused.resume({ type: "session.resume", kind: "claude", name: "resume-claude", cwd: refused.directory,
    paneId: "w1:p1", terminalId: "term-w1:p1", sessionId: SESSION, permissionMode: "bypass" }, 0), /bypass/iu);
  assert.equal(refused.daemon.starts.length, 0);
});

void test("a resume that names no folder runs in the pane's", posixLane, async (context) => {
  const trusted: string[] = [];
  const harness = await paneWithRecord(context, { gatewayMember: "configured", allowBypass: true,
    seedTrust: ({ workingDirectory }) => { trusted.push(workingDirectory); return Promise.resolve("already-trusted" as const); } }, paneSettings);
  harness.daemon.cwd = join(harness.directory, "pane");
  await mkdir(harness.daemon.cwd);
  await harness.resume({ type: "session.resume", kind: "claude", name: "resume-claude",
    paneId: "w1:p1", terminalId: "term-w1:p1", sessionId: SESSION }, 0);
  assert.deepEqual([harness.daemon.starts.length, trusted], [1, [harness.daemon.cwd]], harness.diagnostics.join("\n"));
});

/** Changes the stored record after the resume read it for its settings, before the launch writes it. */
function changeAtFirstPaneRead(harness: Awaited<ReturnType<typeof world>>, change: () => Promise<void>): void {
  const request = harness.daemon.request.bind(harness.daemon);
  let pending = true;
  harness.daemon.request = async (...args) => {
    if (pending && args[1] === "pane.get") { pending = false; await change(); }
    return await request(...args);
  };
}

void test("a resume in a pane is refused, and starts nothing, where its recorded mode or login cannot be had", async (context) => {
  for (const [row, machine, refusal, fail] of [
    ["bypass is not allowed here", { gatewayMember: "configured" }, /\(bypass-not-allowed\)\.$/u, undefined],
    ["the gateway route is missing", { allowBypass: true }, /gateway route missing or invalid$/u, undefined],
    ["Herdr refuses the start", { ownLogins: true, allowBypass: true }, /\(name-taken\)\.$/u, "herdr-refuses"],
    ["the record moves to another conversation", { ownLogins: true, allowBypass: true }, /\(session-live\)\.$/u, "record-moves"],
    ["the record cannot be put back", { ownLogins: true, allowBypass: true },
      /\(name-taken\)\. Its saved record could not be restored\.$/u, "write-back-fails"],
    ["the first write of the record fails", { ownLogins: true, allowBypass: true }, /\(bypass-unrecorded\)\.$/u, "first-write-fails"],
    ["the record cannot be put back after the deadline", { ownLogins: true, allowBypass: true },
      /^Session resume is unconfirmed\. Its saved record could not be restored\.$/u, "deadline-then-write-back-fails"],
  ] as const) {
    let writes = 0;
    const writeBackFails = fail === "write-back-fails" || fail === "deadline-then-write-back-fails";
    const harness = await paneWithRecord(context, { ...machine, relaunch: (path, request) => {
      if (++writes === 1 ? fail !== "first-write-fails" : !writeBackFails) return relaunchAgentIdentity(path, request);
      if (fail === "deadline-then-write-back-fails") harness.passDeadline();
      return Promise.reject(new Error("disk full"));
    } }, paneSettings);
    let written = await readFile(harness.path, "utf8");
    if (fail === "herdr-refuses" || writeBackFails) {
      harness.daemon.runStart = () => Promise.reject(new HerdrDaemonResponseError("agent_name_taken", "name taken"));
    }
    if (fail === "record-moves") changeAtFirstPaneRead(harness, async () => {
      written = written.replaceAll(SESSION, "0f7f3b54-5a52-4d4e-9d0e-3a1f6f0f2b11");
      await writeFile(harness.path, written);
    });
    await assert.rejects(resumeInPane(harness), { message: refusal }, row);
    assert.equal(harness.daemon.starts.length, 0, row);
    const kept = await readFile(harness.path, "utf8");
    if (writeBackFails) assert.notEqual(kept, written, row);
    else assert.equal(kept, written, row);
  }
});

void test("a resume in a pane with no saved settings starts as before and says none were recorded", async (context) => {
  for (const record of ["without settings", "none"] as const) {
    const harness = record === "none" ? await paneAtShell(context, { gatewayMember: "configured" })
      : await paneWithRecord(context, { gatewayMember: "configured" }, undefined);
    assert.equal(await resumeInPane(harness), "launch-settings-unavailable", `${record}: ${harness.diagnostics.join("\n")}`);
    assert.equal(harness.daemon.starts.length, 1, record);
  }
});

void test("a local resume Herdr refused without effect counts as unwritten and puts the recorded launch back", async (context) => {
  for (const [daemonCode, code] of [
    ["agent_pane_busy", "busy"], ["agent_name_taken", "name-taken"], ["invalid_agent_name", "invalid-name"],
    ["unsupported_agent_kind", "daemon-refused"], ["invalid_agent_argument", "daemon-refused"], ["invalid_agent_timeout", "daemon-refused"],
  ] as const) {
    const harness = await world(context, { ownLogins: true, trustWorkspace: true });
    harness.daemon.cwd = harness.directory;
    await recordAgentIdentity(harness.path, keptIdentity("claude", previousPane), []);
    const before = await harness.records();
    harness.daemon.runStart = () => Promise.reject(new HerdrDaemonResponseError(daemonCode, "refused"));
    await assert.rejects(harness.resume({ ...restoreTarget(harness.directory), kind: "claude", sessionId: SESSION }, 0),
      (error: unknown) => {
        assert.ok(error instanceof LocalResumeRefusal, daemonCode);
        assert.deepEqual([error.code, error.unwritten], [code, true], daemonCode);
        return true;
      });
    assert.deepEqual(await harness.records(), before, daemonCode);
  }
});

void test("a resume Herdr refused keeps the plain refusal text, not the Herdr cause", async context => {
  const harness = await world(context, { ownLogins: true, trustWorkspace: true });
  harness.daemon.cwd = harness.directory;
  await recordAgentIdentity(harness.path, keptIdentity("claude", previousPane), []);
  harness.daemon.runStart = () => Promise.reject(new HerdrDaemonResponseError("invalid_agent_argument", "refused"));

  await assert.rejects(harness.resume({ ...restoreTarget(harness.directory), kind: "claude", sessionId: SESSION }, 0),
    { message: "Session resume refused (daemon-refused)." });
});

void test("a restart start refused as busy once is made again and succeeds", async (context) => {
  const harness = await world(context, { ownLogins: true, trustWorkspace: true });
    harness.daemon.cwd = harness.directory;
  await recordAgentIdentity(harness.path, {
    ...keptIdentity("claude", previousPane), lastBoundTerminalId: "term-gone", lastBoundPaneId: "w1:p1",
    lastName: "resume-claude", launchSettings: { permissionMode: "default" }, attached: { cwd: harness.directory },
  }, []);
  let writes = Promise.resolve();
  let now = 0;
  let asked = 0;
  harness.daemon.runStart = () => ++asked === 1
    ? Promise.reject(new HerdrDaemonResponseError("agent_pane_busy", "busy")) : Promise.resolve();
  const run = new HerdrRun();
  const stored = await readAgentIdentities(harness.path);
  assert.ok(stored.kind === "ok");
  const sweep = new RestartSweep({
    gate: { detail: "", generationChanged: () => undefined, verify: () => Promise.resolve(undefined) },
    run,
    takeUpgradeLock: () => Promise.resolve({ release: () => undefined }),
    claudeSessions: () => Promise.resolve(new Map()),
    liveClaudeSessions: () => Promise.resolve(new Set()),
    commandLines: () => Promise.resolve([]),
    listAgents: () => Promise.resolve([]),
    agyProcesses: () => Promise.resolve([]),
    geminiBack: () => Promise.resolve(false),
    geminiHeld: () => Promise.resolve(false),
    herdrSession: "default",
    read: async () => await readAgentIdentities(harness.path),
    write: (decision) => { writes = writes.then(async () => { await rewriteIdentityHints(harness.path, [decision]); }); },
    idle: async () => await writes,
    closeSwitch: () => assert.fail("no switch"),
    ready: () => true,
    resume: async (target) => await harness.resume(target, 0),
    processInfo: () => Promise.resolve({ shell_pid: 10, foreground_process_group_id: 10, foreground_processes: [{ pid: 10, name: "zsh" }] }),
    processTable: () => assert.fail("not Windows"),
    checkProfile: () => Promise.resolve(),
    folderExists: () => Promise.resolve(true),
    allowBypass: false,
    platform: "darwin",
    now: () => now,
    log: () => undefined,
  });
  const lists = { generation: 1, panes: [{ paneId: "w1:p1", terminalId: "term-w1:p1", cwd: harness.directory }], agents: [] };
  run.observe(lists.generation, lists.panes, stored.records, lists.agents);
  for (const at of [0, 2_000]) {
    now = at;
    sweep.listed(lists);
    await sweep.settled();
  }
  assert.equal(asked, 2);
  assert.equal(harness.daemon.starts.length, 1);
});

void test("a resume takes what was typed, else the session's change, else the saved value", async context => {
  const saved = { model: "opus", effort: "low", permissionMode: "default" } as const;
  const changed: SessionSettingsReader = () => Promise.resolve({ model: "sonnet", effort: "max" });
  for (const row of [
    { name: "nothing typed", sessionSettings: changed, given: {}, launch: ["sonnet", "max"] },
    { name: "a typed model", sessionSettings: changed, given: { model: "haiku" }, launch: ["haiku", "max"] },
    { name: "a typed effort", sessionSettings: changed, given: { effort: "high" }, launch: ["sonnet", "high"] },
    { name: "auto", sessionSettings: () => Promise.resolve({ effort: "auto" as const }), given: {}, launch: ["opus", undefined] },
    { name: "a permission switch's fallback", sessionSettings: changed, given: { model: "haiku", effort: "high", settingsAreFallback: true }, launch: ["sonnet", "max"] },
    { name: "a fallback with no change", sessionSettings: () => Promise.resolve({}), given: { model: "haiku", settingsAreFallback: true }, launch: ["opus", "low"] },
    { name: "an unreadable session", sessionSettings: () => Promise.reject(new Error("unreadable")), given: {}, launch: ["opus", "low"] },
    { name: "a switch after a saved auto", sessionSettings: () => Promise.resolve({}), given: { effort: "high", settingsAreFallback: true },
      recorded: { model: "opus", effortAuto: true, permissionMode: "default" } as const, launch: ["opus", undefined] },
  ]) {
    const harness = await world(context, { sessionSettings: row.sessionSettings, platform: "linux" });
    await recordAgentIdentity(harness.path, keptIdentity("claude", { launchId: "launch-old", launchedAtMs: 1, launchSettings: row.recorded ?? saved }), []);
    harness.receive(resumePayload("claude", { workingDirectory: harness.directory, ...row.given }));
    await harness.replied();
    assert.equal(harness.reply().outcome, "ok", harness.diagnostics.join("\n"));
    assert.deepEqual([harness.reply().result?.model, harness.reply().result?.effort], row.launch, row.name);
    const stored = await readAgentIdentities(harness.path);
    assert.equal(stored.kind === "ok" && stored.records[0]?.launchSettings?.effortAuto === true, row.launch[1] === undefined, row.name);
  }
});

void test("a change older than the current launch never beats that launch", async context => {
  const low = { effort: "low" } as const;
  const before = Date.parse("2026-12-20T12:00:00.000Z");
  for (const row of [
    // The session's one change is dated: the reader gives it only to a bound that is not newer.
    { name: "a first start's /effort beats its flag", kind: "claude", record: { launchedAtMs: before - 1 }, given: {}, launch: "low" },
    { name: "without a launch time the saved value stays", kind: "claude", record: {}, given: {}, launch: "high" },
    { name: "without a launch time a change fills an empty field", kind: "claude", record: {}, given: {}, saved: {}, launch: "low" },
    { name: "a Claude launch with a typed value", kind: "claude", record: { launchedAtMs: before + 1 }, given: {}, launch: "high" },
    { name: "a Codex launch with a typed value", kind: "codex", record: { launchedAtMs: before + 1 }, given: {}, launch: "high" },
    { name: "the process start time over the launch time", kind: "claude",
      record: { launchedAtMs: before + 1, launchProcess: { pid: 42, startedAtMs: before - 1 } }, given: {}, launch: "low" },
  ] as const) {
    const harness = await world(context, { platform: "linux",
      sessionSettings: ({ sinceMs }) => Promise.resolve(sinceMs === undefined || sinceMs <= before ? low : {}) });
    await recordAgentIdentity(harness.path, keptIdentity(row.kind, { launchId: "launch-old", ...row.record,
      launchSettings: { model: "opus", ...("saved" in row ? row.saved : { effort: "high" }), permissionMode: "default" } }), []);
    const sent = Date.now();
    harness.receive(resumePayload(row.kind, { workingDirectory: harness.directory, ...row.given }));
    await harness.replied();
    assert.equal(harness.reply().outcome, "ok", harness.diagnostics.join("\n"));
    assert.equal(harness.reply().result?.effort, row.launch, row.name);
    const stored = await readAgentIdentities(harness.path);
    const launchedAtMs = stored.kind === "ok" ? stored.records[0]?.launchedAtMs : undefined;
    assert.ok(launchedAtMs !== undefined && launchedAtMs >= sent, `${row.name}: the resume records its own launch time`);
  }
});

void test("an upgrade keeps what it captured over a change not known to be newer than that launch", async context => {
  const harness = await world(context, { gatewayMember: "configured", allowBypass: true, trustWorkspace: true,
    sessionSettings: () => Promise.resolve({ model: "sonnet" }) });
  // The record is of an earlier launch: the upgrade does not match it to the pane.
  await recordAgentIdentity(harness.path, keptIdentity("claude", { launchId: "launch-old", launchedAtMs: 1,
    launchSettings: { model: "haiku", permissionMode: "default" } }), []);
  harness.daemon.cwd = harness.directory;
  await harness.resume({ ...restoreTarget(harness.directory), kind: "claude", sessionId: SESSION, duringUpgrade: true,
    priorTerminalId: "previous", legacySettings: { model: "opus", permissionMode: "default" } }, 0);
  const args = harness.daemon.starts[0]?.args;
  assert.ok(Array.isArray(args), harness.diagnostics.join("\n"));
  assert.equal(args[args.indexOf("--model") + 1], "opus");
});

void test("a resume in a pane takes the session's change over the settings it recorded", async context => {
  const harness = await paneWithRecord(context, { ownLogins: true, allowBypass: true,
    sessionSettings: () => Promise.resolve({ effort: "max" }) }, paneSettings, { launchedAtMs: 1 });
  assert.equal(await resumeInPane(harness), undefined, harness.diagnostics.join("\n"));
  assert.partialDeepStrictEqual((await harness.records())[0], { launchSettings: { ...paneSettings, effort: "max" } });
});

void test("a resume in a pane marks only a refusal of the launch's own arguments as final", async (context) => {
  for (const [code, final] of [["invalid_agent_argument", true], ["unsupported_agent_kind", true], ["invalid_agent_timeout", true], ["agent_name_taken", false]] as const) {
    const harness = await paneWithRecord(context, { ownLogins: true, allowBypass: true }, paneSettings);
    harness.daemon.runStart = () => Promise.reject(new HerdrDaemonResponseError(code, "refused"));
    await assert.rejects(resumeInPane(harness), { final }, code);
  }
});

/** An idle PowerShell pane, as the connector sees one on Windows. */
function windowsLaneOptions(laneBin: string) {
  return { githubLaneCommands: laneBin, platform: "win32" as const, supportsStartRefusalCause: () => true,
    processTable: { platform: "windows" as const, identityPlatform: "windows" as const, maxBufferBytes: 4 * 1024 * 1024,
      read: () => Promise.resolve({ kind: "ok" as const, durationMs: 0, rows: [
        { kind: "valid" as const, pid: 4242, parentPid: 100, basename: "powershell.exe", startedAtMs: 1, state: undefined },
      ] }) } };
}

const SHELL_UNCONFIRMED = "GitHub lane shell did not confirm setup.";
const POLL_STEP_MS = 50;

/** A pane whose shell takes the setup line and writes its marker only when the test does. */
async function slowShell(context: test.TestContext, lane: "githubLane" | "windowsLane",
  recorded: (directory: string) => Partial<AgentIdentityRecord> = () => ({})) {
  const harness = await world(context, { ownLogins: true, trustWorkspace: true, budgetMs: 60_000,
    ...(lane === "windowsLane" ? { windowsLane: windowsLaneOptions } : { githubLane: true }) });
  harness.daemon.cwd = harness.directory;
  if (lane === "windowsLane") harness.daemon.shellName = "powershell.exe";
  await recordAgentIdentity(harness.path, { ...keptIdentity("claude", previousPane), ...recorded(harness.directory) }, []);
  harness.daemon.runShellSetup = () => Promise.resolve();
  const marker = (index = 0) => /'([^']+[\\/]ready)'/u.exec(harness.daemon.shellInputs[index] ?? "")?.[1] ?? assert.fail("No setup was typed");
  context.after(async () => {
    for (let index = 0; index < harness.daemon.shellInputs.length; index++) await rm(join(marker(index), ".."), { recursive: true, force: true });
  });
  const target = { ...restoreTarget(harness.directory), kind: "claude", sessionId: SESSION } as const;
  const resume = () => {
    const state: { done: boolean; error?: unknown } = { done: false };
    const finished = harness.resume(target, 0).then(() => { state.done = true; }, (error: unknown) => { state.done = true; state.error = error; });
    return { state, finished };
  };
  /** Steps the clock to `untilMs`, one launch poll at a time, or until `done`. */
  const stepTo = async (untilMs: number, done: () => boolean) => {
    while (!done() && harness.clock.now() < untilMs) {
      await until(() => done() || harness.clock.parked(POLL_STEP_MS), "the next poll");
      if (!done()) harness.clock.advance(POLL_STEP_MS);
    }
  };
  return { harness, marker, resume, stepTo };
}

type Lane = "githubLane" | "windowsLane";

async function assertResumeWaits(context: test.TestContext, lane: Lane): Promise<void> {
  const { harness, marker, resume, stepTo } = await slowShell(context, lane);
  const asked = resume();

  await stepTo(17_000, () => asked.state.done);
  assert.equal(asked.state.done, false, String(asked.state.error));
  await writeFile(marker(), "");
  await stepTo(20_000, () => asked.state.done);
  await asked.finished;

  assert.equal(asked.state.error, undefined);
  assert.equal(harness.daemon.starts.length, 1);
}

async function assertSilentResumeRefused(context: test.TestContext, lane: Lane): Promise<void> {
  const { harness, resume, stepTo } = await slowShell(context, lane);
  const asked = resume();

  await stepTo(60_000, () => asked.state.done);
  await asked.finished;

  assert.equal(asked.state.error instanceof LocalResumeRefusal ? asked.state.error.message : asked.state.error, SHELL_UNCONFIRMED);
  assert.ok(harness.clock.now() >= 40_000 && harness.clock.now() < 60_000, String(harness.clock.now()));
  assert.equal(harness.daemon.starts.length, 0);
}

async function assertSilentStartRefused(context: test.TestContext, lane: Lane): Promise<void> {
  const { harness, stepTo } = await slowShell(context, lane);
  harness.receive(startPayload("claude", { workingDirectory: harness.directory }));

  await stepTo(17_000, () => harness.frames.length > 0);

  const reason = harness.reply().reason ?? assert.fail("no refusal");
  assert.equal("cause" in reason ? reason.cause : reason.code, SHELL_UNCONFIRMED, harness.diagnostics.join("\n"));
  assert.ok(harness.clock.now() >= 10_000 && harness.clock.now() < 11_000, String(harness.clock.now()));
}

void test("a macOS and Linux resume waits for a shell that confirms after 17 s", async context => {
  await assertResumeWaits(context, "githubLane");
});

void test("a Windows resume waits for a shell that confirms after 17 s", async context => {
  await assertResumeWaits(context, "windowsLane");
});

void test("a macOS and Linux resume whose shell never confirms is refused inside its budget and names the shell", async context => {
  await assertSilentResumeRefused(context, "githubLane");
});

void test("a Windows resume whose shell never confirms is refused inside its budget and names the shell", async context => {
  await assertSilentResumeRefused(context, "windowsLane");
});

void test("a macOS and Linux new start with a silent shell is still refused after 10 s", async context => {
  await assertSilentStartRefused(context, "githubLane");
});

void test("a Windows new start with a silent shell is still refused after 10 s", async context => {
  await assertSilentStartRefused(context, "windowsLane");
});

void test("a Windows resume whose preparation is slow still leaves 20 s of its budget", async context => {
  const { harness, resume, stepTo } = await slowShell(context, "windowsLane");
  // The setup line leaves late: 35 of the 60 s are gone when the wait for its marker starts.
  harness.daemon.beforeShellSetup = () => { harness.clock.advance(35_000); };
  const asked = resume();

  await stepTo(60_000, () => asked.state.done);
  await asked.finished;

  assert.ok(harness.clock.now() >= 40_000 && harness.clock.now() < 41_000, String(harness.clock.now()));
  assert.equal(harness.daemon.starts.length, 0);
});

void test("an aborted resume stops waiting for its shell", async context => {
  const { harness, resume, stepTo } = await slowShell(context, "githubLane");
  const asked = resume();
  await stepTo(2_000, () => asked.state.done);
  const refused = () => harness.diagnostics.some(line => line.startsWith("GitHub lane shell setup refused"));

  harness.executor.stop();
  await stepTo(60_000, refused);
  // The resume answers only once its undoing has finished, and the folder cannot be removed before that.
  await asked.finished;

  assert.ok(harness.clock.now() < 3_000, String(harness.clock.now()));
  assert.equal(harness.daemon.starts.length, 0);
});

void test("the restart sweep's resume waits for a slow shell as the command line's does", async context => {
  const { harness, marker, stepTo } = await slowShell(context, "githubLane", directory => ({ lastBoundTerminalId: "term-gone", lastBoundPaneId: "w1:p1",
    lastName: "resume-claude", launchSettings: { permissionMode: "default" }, attached: { cwd: directory } }));
  let writes = Promise.resolve();
  const run = new HerdrRun();
  const stored = await readAgentIdentities(harness.path);
  assert.ok(stored.kind === "ok");
  const sweep = new RestartSweep({
    gate: { detail: "", generationChanged: () => undefined, verify: () => Promise.resolve(undefined) },
    run,
    takeUpgradeLock: () => Promise.resolve({ release: () => undefined }),
    claudeSessions: () => Promise.resolve(new Map()),
    liveClaudeSessions: () => Promise.resolve(new Set()),
    commandLines: () => Promise.resolve([]),
    listAgents: () => Promise.resolve([]),
    agyProcesses: () => Promise.resolve([]),
    geminiBack: () => Promise.resolve(false),
    geminiHeld: () => Promise.resolve(false),
    herdrSession: "default",
    read: async () => await readAgentIdentities(harness.path),
    write: (decision) => { writes = writes.then(async () => { await rewriteIdentityHints(harness.path, [decision]); }); },
    idle: async () => await writes,
    closeSwitch: () => assert.fail("no switch"),
    ready: () => true,
    resume: async (target) => await harness.resume(target, 0),
    processInfo: () => Promise.resolve({ shell_pid: 10, foreground_process_group_id: 10, foreground_processes: [{ pid: 10, name: "zsh" }] }),
    processTable: () => assert.fail("not Windows"),
    checkProfile: () => Promise.resolve(),
    folderExists: () => Promise.resolve(true),
    allowBypass: false,
    platform: "darwin",
    now: () => 0,
    log: (message) => { harness.diagnostics.push(message); },
  });
  const lists = { generation: 1, panes: [{ paneId: "w1:p1", terminalId: "term-w1:p1", cwd: harness.directory }], agents: [] };
  run.observe(lists.generation, lists.panes, stored.records, lists.agents);
  sweep.listed(lists);
  let settled = false;
  const finished = sweep.settled().then(() => { settled = true; });

  await stepTo(17_000, () => settled);
  assert.equal(settled, false, harness.diagnostics.join("\n"));
  await writeFile(marker(), "");
  await stepTo(20_000, () => settled);
  await finished;

  assert.equal(harness.daemon.starts.length, 1);
});

void test("a start for a pane whose refused start is still being undone waits for it", async (context) => {
  const cleanupStarted = Promise.withResolvers<void>();
  const releaseCleanup = Promise.withResolvers<void>();
  const harness = await world(context, { gatewayMember: "configured", githubLane: true,
    relaunch: async (path, request) => {
      if (request.launch.launchId === undefined) { cleanupStarted.resolve(); await releaseCleanup.promise; }
      return await relaunchAgentIdentity(path, request);
    },
    forget: async (path, id, launchId) => {
      cleanupStarted.resolve();
      await releaseCleanup.promise;
      return await deleteAgentIdentity(path, id, launchId);
    },
  });
  harness.daemon.cwd = harness.directory;
  let setups = 0;
  harness.daemon.beforeShellSetup = () => {
    if (++setups === 1) assert.equal(harness.fenceOutstanding.refuseUnissued(2, "stale-fence"), 1);
    return Promise.resolve();
  };
  const payload = resumePayload("codex", { workingDirectory: harness.directory });
  harness.receive(payload, "resume-1");
  await cleanupStarted.promise;
  assert.equal(harness.reply(0).reason?.code, "stale-fence");
  const written = harness.log.length;

  harness.receive(payload, "out-of-budget");
  await until(() => harness.clock.parked(4_999), "the wait for the earlier start");
  harness.clock.advance(4_999);
  await harness.replied(2);
  assert.deepEqual([harness.reply(1).requestId, harness.reply(1).reason?.code], ["out-of-budget", "busy"]);
  assert.deepEqual([harness.log.length, harness.daemon.starts.length], [written, 0], "it wrote and started nothing");

  harness.receive(resumePayload("codex", { paneId: "w9:p1", name: "elsewhere", resumeSessionId: SESSION,
    workingDirectory: harness.directory }), "another-pane");
  await harness.replied(3);
  assert.equal(harness.reply(2).requestId, "another-pane", "another pane does not wait");

  harness.receive(payload, "resume-2");
  releaseCleanup.resolve();
  await harness.replied(4);
  assert.deepEqual([harness.reply(3).requestId, harness.reply(3).outcome], ["resume-2", "ok"], harness.diagnostics.join("\n"));
  const records = await harness.records();
  assert.deepEqual(records.map((record) => record.launchPaneId), ["w1:p1"], "the saved record is the second start's");
});

const SWITCH_OFF = ["-c", "hooks.state={}"];
for (const [name, verdict, started] of [
  ["starts a Codex that has nothing to ask, without the trust bypass", { flags: SWITCH_OFF, message: "none", reviewNotNeeded: true as const }, 1],
  ["starts nothing for a Codex that would ask about hooks", { flags: ["--dangerously-bypass-hook-trust"], message: "home hook" }, 0],
] as const) void test(`the restart sweep ${name}`, posixLane, async context => {
  const harness = await world(context, { gatewayMember: "configured", trustWorkspace: true, codexHookTrust: () => Promise.resolve(verdict) });
  harness.daemon.cwd = harness.directory;
  // The fake pane answers no command lookup, so the lookup's answer is given here.
  context.mock.method(harness.executor as unknown as { resolvePaneExecutable(): Promise<unknown> }, "resolvePaneExecutable", () =>
    Promise.resolve({ executable: "/opt/codex", context: { cwd: harness.directory, environment: { CODEX_HOME: harness.directory } } }));
  await recordAgentIdentity(harness.path, keptIdentity("codex", previousPane), []);
  const resume = harness.resume({ ...restoreTarget(harness.directory), unasked: true }, 0);
  if (started === 1) await resume;
  else await assert.rejects(resume, (error: unknown) => error instanceof LocalResumeRefusal && error.asks && error.unwritten);
  assert.equal(harness.daemon.starts.length, started, harness.diagnostics.join("\n"));
  const args = (harness.daemon.starts[0]?.args ?? []) as string[];
  assert.deepEqual([args.includes("--dangerously-bypass-hook-trust"), args.includes("hooks.state={}")], [false, started === 1]);
});

const QUOTED_SWITCH_OFF = ["-c", 'hooks.state={"plugin:hooks.json:session_start:0:0"={enabled=false}}'];
for (const [name, row] of [
  ["starts a Codex from a PowerShell pane with a native program", { started: 1 }],
  ["starts a script shim where no flag carries a quote", { program: "codex", started: 1 }],
  ["starts nothing in a cmd pane", { family: "cmd", started: 0 }],
  ["starts nothing for a hook that needs review", { verdict: { flags: [], message: "home hook" }, started: 0 }],
  ["starts nothing through a shim that would strip the switch-off quotes", { program: "codex", flags: QUOTED_SWITCH_OFF, started: 0 }],
  ["starts a native program with a quoted switch-off", { flags: QUOTED_SWITCH_OFF, started: 1 }],
  ["tries again where the pane's Codex home did not read", { cliHome: "", started: 0, unread: true }],
  ["tries again where the program's file did not read", { program: "codex.exe", missing: true, started: 0, unread: true }],
  ["leaves to a person a script that is not npm's shim", { program: "codex.cmd", script: "@echo off\r\n", started: 0 }],
] as ReadonlyArray<readonly [string, Readonly<{ started: number; program?: string; family?: "cmd"; flags?: readonly string[]; cliHome?: string;
  unread?: true; missing?: true; script?: string; verdict?: Readonly<{ flags: readonly string[]; message: string }> }>]>) void test(`on Windows the restart sweep ${name}`, posixLane, async context => {
  const flags = row.flags ?? SWITCH_OFF;
  const harness = await world(context, { gatewayMember: "configured", trustWorkspace: true, platform: "win32",
    codexHookTrust: () => Promise.resolve(row.verdict ?? { flags, message: "none", reviewNotNeeded: true as const }) });
  harness.daemon.cwd = harness.directory;
  const program = join(harness.directory, row.program ?? "codex.exe");
  if (row.script !== undefined) await writeFile(program, row.script);
  else if (row.missing !== true) await symlink(process.execPath, program);
  // The fake pane runs no probe, so the pane's reading is given here.
  context.mock.method(harness.executor as unknown as { checkCodexVersion(): Promise<unknown> }, "checkCodexVersion", () => Promise.resolve({
    family: row.family ?? "ps", verify: () => Promise.resolve(),
    reading: { kind: "file", path: program, cwd: harness.directory, home: harness.directory, cliHome: row.cliHome ?? harness.directory,
      shellPath: harness.directory, sqliteHome: "" },
  }));
  await recordAgentIdentity(harness.path, keptIdentity("codex", previousPane), []);
  const resume = harness.resume({ ...restoreTarget(harness.directory), unasked: true }, 0);
  if (row.started === 1) await resume;
  else await assert.rejects(resume, (error: unknown) => error instanceof LocalResumeRefusal && error.unwritten
    && error.asks === (row.unread !== true) && (row.unread !== true || error.code === "budget-expired"));
  assert.equal(harness.daemon.starts.length, row.started, harness.diagnostics.join("\n"));
  const args = (harness.daemon.starts[0]?.args ?? []) as string[];
  assert.deepEqual([args.includes("--dangerously-bypass-hook-trust"), args.includes(flags[1] ?? "")], [false, row.started === 1]);
});

void test("a hook listing that times out refuses as out of time, and the next resume starts the agent", posixLane, async context => {
  const verdicts = [{ flags: [], message: "listing timed out", unread: true as const },
    { flags: SWITCH_OFF, message: "none", reviewNotNeeded: true as const }];
  const harness = await world(context, { gatewayMember: "configured", trustWorkspace: true,
    codexHookTrust: () => Promise.resolve(verdicts.shift()!) });
  harness.daemon.cwd = harness.directory;
  context.mock.method(harness.executor as unknown as { resolvePaneExecutable(): Promise<unknown> }, "resolvePaneExecutable", () =>
    Promise.resolve({ executable: "/opt/codex", context: { cwd: harness.directory, environment: { CODEX_HOME: harness.directory } } }));
  await recordAgentIdentity(harness.path, keptIdentity("codex", previousPane), []);
  const target = { ...restoreTarget(harness.directory), unasked: true as const };
  await assert.rejects(harness.resume(target, 0),
    (error: unknown) => error instanceof LocalResumeRefusal && error.code === "budget-expired" && !error.asks && error.unwritten);
  assert.equal(harness.daemon.starts.length, 0, harness.diagnostics.join("\n"));
  await harness.resume(target, 0);
  assert.equal(harness.daemon.starts.length, 1, harness.diagnostics.join("\n"));
});

void test("the restart sweep tries again where the shell is busy at the program lookup", posixLane, async context => {
  const harness = await world(context, { gatewayMember: "configured", trustWorkspace: true, platform: "linux",
    codexHookTrust: () => Promise.resolve({ flags: [], message: "none", reviewNotNeeded: true as const }) });
  harness.daemon.cwd = harness.directory;
  context.mock.method(harness.daemon, "processInfo" as never, (() => ({ type: "pane_process_info", process_info: {
    shell_pid: 10, foreground_process_group_id: 11, foreground_processes: [{ pid: 11, name: "sleep" }] } })) as never);
  await recordAgentIdentity(harness.path, keptIdentity("codex", previousPane), []);
  await assert.rejects(harness.resume({ ...restoreTarget(harness.directory), unasked: true }, 0),
    (error: unknown) => error instanceof LocalResumeRefusal && error.code === "budget-expired" && !error.asks && error.unwritten);
  assert.equal(harness.daemon.starts.length, 0, harness.diagnostics.join("\n"));
});

for (const [name, shell, code, asks] of [
  ["tries again a version read that never answers", "powershell.exe", "budget-expired", false],
  ["leaves to a person a shell whose version can never be read", "bash.exe", "launch-precondition-failed", true],
] as const) void test(`the restart sweep ${name}`, posixLane, async context => {
  const harness = await world(context, { gatewayMember: "configured", trustWorkspace: true, platform: "win32", admitted: true });
  harness.daemon.cwd = harness.directory;
  context.mock.method(harness.daemon, "processInfo" as never, (() =>
    ({ type: "pane_process_info", process_info: { shell_pid: 10, foreground_processes: [{ pid: 10, name: shell }] } })) as never);
  // The pane takes the probe and never answers it.
  const request = harness.daemon.request.bind(harness.daemon);
  context.mock.method(harness.daemon, "request", ((...sent: Parameters<typeof request>) =>
    sent[1] === "pane.send_input" || sent[1] === "pane.send_keys" ? Promise.resolve({ type: "ok" }) : request(...sent)) as typeof request);
  // The fake pane holds no real shell to wait for or to bind the probe to.
  for (const method of ["waitForIdleCodexShell", "readBoundLaunchPane", "verifyPaneCliShell"]) {
    context.mock.method(harness.executor as never, method as never,
      (() => Promise.resolve({ pid: 10, name: shell, kind: "ps" })) as never);
  }
  await recordAgentIdentity(harness.path, keptIdentity("codex", previousPane), []);
  let done = false;
  const refused = assert.rejects(harness.resume({ ...restoreTarget(harness.directory), unasked: true }, 0),
    (error: unknown) => error instanceof LocalResumeRefusal && error.code === code && error.asks === asks && error.unwritten)
    .finally(() => { done = true; });
  while (!done) {
    await until(() => done || harness.clock.parked(1_000), "the next poll");
    if (!done) harness.clock.advance(1_000);
  }
  await refused;
  assert.equal(harness.daemon.starts.length, 0, harness.diagnostics.join("\n"));
});

for (const [name, failed] of [
  ["answers with a server error", () => Promise.reject(new CodexAppServerError("rpc-error", "refused"))],
  ["answers with something that is no listing", () => Promise.resolve({ data: 1 })],
  ["holds a hook entry that is no hook", (cwd: string) => Promise.resolve({ data: [{ cwd, hooks: [{}], warnings: [], errors: [] }] })],
  ["names a folder that cannot be inspected", (cwd: string) => Promise.resolve({ data: [{ cwd: join(cwd, "gone"), hooks: [], warnings: [], errors: [] }] })],
] as const) void test(`a hook listing that ${name} is no question for a person, and the next resume starts the agent`, posixLane, async context => {
  let listings = 0;
  let directory = "";
  const harness = await world(context, { gatewayMember: "configured", trustWorkspace: true,
    codexHookTrust: (launch, args, signal, budget, clock) => checkCodexHookTrust(launch, args, signal, budget, () => ({
      call: () => listings++ === 0 ? failed(directory) : Promise.resolve({ data: [{ cwd: directory, hooks: [], warnings: [], errors: [] }] }),
      stopAndWaitForExit: () => Promise.resolve(true),
    }), clock) });
  directory = harness.directory;
  harness.daemon.cwd = directory;
  context.mock.method(harness.executor as unknown as { resolvePaneExecutable(): Promise<unknown> }, "resolvePaneExecutable", () =>
    Promise.resolve({ executable: "/opt/codex", context: { cwd: directory, environment: { CODEX_HOME: directory } } }));
  await recordAgentIdentity(harness.path, keptIdentity("codex", previousPane), []);
  const target = { ...restoreTarget(directory), unasked: true as const };
  await assert.rejects(harness.resume(target, 0),
    (error: unknown) => error instanceof LocalResumeRefusal && error.code === "budget-expired" && !error.asks && error.unwritten);
  await harness.resume(target, 0);
  assert.equal(harness.daemon.starts.length, 1, harness.diagnostics.join("\n"));
});

void test("the restart sweep tries again a Codex whose version command failed", posixLane, async context => {
  const harness = await world(context, { gatewayMember: "configured", trustWorkspace: true, platform: "win32", admitted: true });
  harness.daemon.cwd = harness.directory;
  context.mock.method(harness.daemon, "processInfo" as never, (() =>
    ({ type: "pane_process_info", process_info: { shell_pid: 10, foreground_processes: [{ pid: 10, name: "powershell.exe" }] } })) as never);
  const request = harness.daemon.request.bind(harness.daemon);
  context.mock.method(harness.daemon, "request", (async (...sent: Parameters<typeof request>) => {
    if (sent[1] !== "pane.send_input") return await request(...sent);
    const output = /WriteAllText\('([^']+)'/u.exec(String(sent[2].text))?.[1] ?? assert.fail("no version probe");
    const here = harness.directory;
    await writeFile(output, ["file", join(here, "codex.exe"), here, here, here, here, "", "1", "", ""].join("\0"));
    return { type: "ok" };
  }) as typeof request);
  for (const method of ["waitForIdleCodexShell", "readBoundLaunchPane", "verifyPaneCliShell"]) {
    context.mock.method(harness.executor as never, method as never,
      (() => Promise.resolve({ pid: 10, name: "powershell.exe", kind: "ps" })) as never);
  }
  await recordAgentIdentity(harness.path, keptIdentity("codex", previousPane), []);
  await assert.rejects(harness.resume({ ...restoreTarget(harness.directory), unasked: true }, 0),
    (error: unknown) => error instanceof LocalResumeRefusal && error.code === "budget-expired" && !error.asks && error.unwritten);
});

for (const [name, trusted] of [["starts an agent trusted outside the spawn root", true], ["starts nothing for a folder not trusted", false]] as const) {
  void test(`outside the spawn root, the restart sweep ${name}`, posixLane, async context => {
    let home = "";
    const harness = await world(context, { gatewayMember: "configured",
      codexHookTrust: () => Promise.resolve({ flags: [], message: "none", reviewNotNeeded: true as const }),
      seedTrust: ({ kind, workingDirectory, readTrusted }) => seedCodexTrust({ kind, workingDirectory, spawnRoot: undefined, homeDirectory: home, readTrusted }) });
    home = harness.directory;
    harness.daemon.cwd = home;
    await mkdir(join(home, ".codex"));
    await writeFile(join(home, ".codex", "config.toml"), trusted ? `[projects.${JSON.stringify(home)}]\ntrust_level = "trusted"\n` : "");
    context.mock.method(harness.executor as unknown as { resolvePaneExecutable(): Promise<unknown> }, "resolvePaneExecutable", () =>
      Promise.resolve({ executable: "/opt/codex", context: { cwd: home, environment: { CODEX_HOME: home } } }));
    await recordAgentIdentity(harness.path, keptIdentity("codex", previousPane), []);
    const resume = harness.resume({ ...restoreTarget(home), unasked: true }, 0);
    if (trusted) await resume;
    else await assert.rejects(resume, (error: unknown) => error instanceof LocalResumeRefusal && error.asks && error.unwritten);
    assert.equal(harness.daemon.starts.length, trusted ? 1 : 0, harness.diagnostics.join("\n"));
  });
}

void test("a normal start in a trusted folder outside the root still answers outside-spawn-root", async context => {
  let home = "";
  const harness = await world(context, { gatewayMember: "configured", newCodexThread: THREAD,
    seedTrust: ({ kind, workingDirectory, readTrusted }) => seedCodexTrust({ kind, workingDirectory, spawnRoot: undefined, homeDirectory: home, readTrusted }) });
  home = harness.directory;
  await mkdir(join(home, ".codex"));
  await writeFile(join(home, ".codex", "config.toml"), `[projects.${JSON.stringify(home)}]\ntrust_level = "trusted"\n`);
  harness.receive(startPayload("codex", { workingDirectory: home }));
  await harness.replied();
  assert.deepEqual([harness.reply().outcome, harness.reply().result?.trustSeeded], ["ok", "outside-spawn-root"], harness.diagnostics.join("\n"));
});

void test("a start whose settings are final launches them as sent and reads no session", async context => {
  let reads = 0;
  const harness = await world(context, { platform: "linux",
    sessionSettings: () => { reads += 1; return Promise.resolve({ model: "sonnet", effort: "max" }); } });
  await recordAgentIdentity(harness.path, keptIdentity("claude", { launchId: "launch-old", launchedAtMs: 1,
    launchSettings: { model: "opus", effort: "low", permissionMode: "default" } }), []);
  harness.receive(resumePayload("claude", { workingDirectory: harness.directory, model: "haiku", settingsFinal: true, effortAuto: true }));
  await harness.replied();
  assert.equal(harness.reply().outcome, "ok", harness.diagnostics.join("\n"));
  assert.deepEqual([harness.reply().result?.model, harness.reply().result?.effort, reads], ["haiku", undefined, 0]);
  const stored = await readAgentIdentities(harness.path);
  assert.equal(stored.kind === "ok" && stored.records[0]?.launchSettings?.effortAuto, true);
});

void test("a settings read answers what a resume would launch, and refuses a session it cannot read", async context => {
  for (const row of [
    { sessionSettings: () => Promise.resolve({ effort: "auto" as const }), expected: ["ok", { model: "opus", effortAuto: true }] },
    { sessionSettings: () => Promise.reject(new Error("unreadable")), expected: ["refused", undefined] },
  ]) {
    const harness = await world(context, { platform: "linux", sessionSettings: row.sessionSettings });
    await recordAgentIdentity(harness.path, keptIdentity("claude", { launchId: "launch-old", launchedAtMs: 1,
      launchSettings: { model: "opus", effort: "low", permissionMode: "default" } }), []);
    harness.receive({ kind: "claude", sessionId: (resumePayload("claude") as { resumeSessionId?: string }).resumeSessionId, model: "haiku" }, "settings-1",
      "agent.settings.read" as never);
    await harness.replied();
    assert.deepEqual([harness.reply().outcome, harness.reply().result], row.expected);
  }
});

void test("a settings read refuses a model picked in the picker until a reply names it, and an unreadable saved launch", async context => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), "cairn-picker-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const sessionId = (resumePayload("claude") as { resumeSessionId?: string }).resumeSessionId!;
  await mkdir(join(directory, "projects", "work"), { recursive: true });
  const picked = [
    { type: "user", message: { role: "user", content: "<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args></command-args>" } },
    { type: "user", message: { role: "user", content: "<local-command-stdout>Set model to `Sonnet 5.6` and saved as your default for new sessions</local-command-stdout>" } },
  ];
  const reply = { type: "assistant", message: { role: "assistant", model: "claude-sonnet-5-6", content: [] } };
  const reader = createSessionSettingsReader({ claudeHome: directory, codexHome: directory, codexServer: undefined });
  for (const row of [
    { name: "no reply yet", entries: picked, broken: false, expected: ["refused", undefined] },
    { name: "a later reply", entries: [...picked, reply], broken: false, expected: ["ok", { model: "claude-sonnet-5-6", effort: "low" }] },
    { name: "an unreadable saved launch", entries: [...picked, reply], broken: true, expected: ["refused", undefined] },
  ]) {
    await writeFile(join(directory, "projects", "work", `${sessionId}.jsonl`), row.entries.map((entry, index) =>
      `${JSON.stringify({ isSidechain: false, timestamp: "2026-12-20T12:00:00.000Z", uuid: `u${index}`, parentUuid: `u${index - 1}`, ...entry })}\n`).join(""));
    const harness = await world(context, { platform: "linux", sessionSettings: reader });
    await recordAgentIdentity(harness.path, keptIdentity("claude", { launchId: "launch-old", launchedAtMs: 1,
      launchSettings: { model: "opus", effort: "low", permissionMode: "default" } }), []);
    if (row.broken) await writeFile(harness.path, "{");
    harness.receive({ kind: "claude", sessionId }, "settings-1", "agent.settings.read" as never);
    await harness.replied();
    assert.deepEqual([harness.reply().outcome, harness.reply().result], row.expected, row.name);
  }
});

async function geminiUpgrade(context: test.TestContext, seedTrust: NonNullable<ConstructorParameters<typeof ActionExecutor>[0]["seedTrust"]>, folder?: string) {
  const harness = await world(context, { gatewayMember: "configured", seedTrust, platform: "win32" });
  const cwd = folder ?? await mkdtemp(join(harness.directory, "lane-"));
  harness.daemon.cwd = cwd;
  const target = { ...restoreTarget(cwd), kind: "gemini", sessionId: SESSION,
    duringUpgrade: true } as const;
  return { harness, target };
}

void test("a gemini upgrade resume outside the spawn root starts only in a folder agy already trusts", async (context) => {
  const home = await mkdtemp(join(await realpath(tmpdir()), "cairn-agy-home-"));
  const listed = join(home, "listed");
  const unlisted = join(home, "unlisted");
  const spawnRoot = join(home, "spawn");
  for (const folder of [listed, unlisted, spawnRoot, join(home, ".gemini", "antigravity-cli")]) await mkdir(folder, { recursive: true });
  await writeFile(join(home, ".gemini", "antigravity-cli", "settings.json"), JSON.stringify({ trustedWorkspaces: [listed] }));
  const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  Object.assign(process.env, { HOME: home, USERPROFILE: home });
  context.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(home, { recursive: true, force: true });
  });
  const seedTrust = createTrustSeeder({ connector: { paths: { spawnRoot }, daemon: { protocolVersion: 20 } } } as unknown as CairnConfig);

  const trusted = await geminiUpgrade(context, seedTrust, listed);
  await trusted.harness.resume(trusted.target, 0);
  assert.equal(trusted.harness.daemon.starts.length, 1);

  const untrusted = await geminiUpgrade(context, seedTrust, unlisted);
  await assert.rejects(untrusted.harness.resume(untrusted.target, 0), /not-authorized/u);
  assert.equal(untrusted.harness.daemon.starts.length, 0);
});

void test("a gemini upgrade resume starts nothing when the trusted-folder copy cannot be made", async (context) => {
  const { harness, target } = await geminiUpgrade(context, async (request) => {
    await rm(request.workingDirectory, { recursive: true });
    return "seeded";
  });
  await assert.rejects(harness.resume(target, 0), /not-authorized/u);
  assert.equal(harness.daemon.starts.length, 0);
});

const NEW_SESSION = "00000000-0000-4000-8000-000000000001";
const paidWorld = async (context: test.TestContext, listed: Readonly<Record<string, string>> = { [SESSION]: "work" },
  gatewayMember: "configured" | "missing" = "configured") => {
  const harness = await world(context, { gatewayMember, trustWorkspace: true, causes: true });
  context.after(() => rm(`${harness.directory}.ran`, { recursive: true, force: true }));
  harness.daemon.cwd = harness.directory;
  for (const [sessionId, key] of Object.entries(listed)) {
    await mkdir(paidConversationsPath(harness.directory), { recursive: true });
    await writeFile(join(paidConversationsPath(harness.directory), sessionId), key);
  }
  return harness;
};
const claudeResumeTarget = (cwd: string, sessionId = SESSION) => ({ ...restoreTarget(cwd), kind: "claude" as const, sessionId });

void test("every path that launches a paid conversation bills its key, and a subscription one stays off it", async (context) => {
  type Row = readonly [string, Readonly<Record<string, unknown>>, Readonly<Record<string, string>>, readonly unknown[]];
  const rows: readonly Row[] = [
    ["new start", startPayload("claude", { paidKey: "work" }), {}, ["work"]],
    ["page resume naming the listed key", resumePayload("claude", { paidKey: "work" }), { [SESSION]: "work" }, ["work"]],
    ["permission switch", resumePayload("claude", { paidKey: "work", settingsFinal: true, permissionMode: "default" }), { [SESSION]: "work" }, ["work"]],
    ["old conversation after /clear", resumePayload("claude", { paidKey: "work" }), { [SESSION]: "work", [NEW_SESSION]: "work" }, ["work"]],
    ["new conversation after /clear", resumePayload("claude", { resumeSessionId: NEW_SESSION, paidKey: "work" }), { [SESSION]: "work", [NEW_SESSION]: "work" }, ["work"]],
    ["relayed resume on the subscriptions", resumePayload("claude", { relayed: true }), {}, [undefined]],
    ["subscription resume beside a paid one", resumePayload("claude"), { [NEW_SESSION]: "work" }, [undefined]],
  ];
  for (const [name, payload, listed, keys] of rows) {
    const harness = await paidWorld(context, listed);
    harness.receive(payload);
    await harness.replied();
    assert.equal(harness.reply().outcome, "ok", name);
    assert.deepEqual(await harness.launchedKeys(), keys, name);
    const records = await readdir(paidConversationsPath(harness.directory)).catch(() => []);
    assert.deepEqual(records.sort(), Object.keys(listed).sort(), name);
    const markers = await readdir(`${harness.directory}.ran`).catch(() => []);
    assert.equal(markers.length, name === "new start" || keys[0] === undefined ? 0 : 1, name);
  }
});

void test("a request to resume a recorded paid conversation bills the key it names, and is refused with none", async (context) => {
  // A request has to name the key itself; one relayed from a lane is refused even then.
  const requests = [["page resume, managed start, setup check or reopen", {}, /runs on paid key work\./u],
    ["permission switch", { settingsFinal: true, permissionMode: "default" }, /runs on paid key work\./u],
    ["relayed resume", { relayed: true }, /Resume it in Cairn Web/u]] as const;
  for (const [way, extra, cause] of requests) {
    for (const paidKey of [undefined, "work"]) {
      const harness = await paidWorld(context);
      harness.receive(resumePayload("claude", { ...extra, ...(paidKey === undefined ? {} : { paidKey }) }));
      await harness.replied();
      const billed = paidKey !== undefined && way !== "relayed resume";
      assert.equal(harness.reply().outcome, billed ? "ok" : "refused", `${way} ${paidKey ?? "unnamed"}`);
      if (!billed) assert.match(JSON.stringify(harness.reply().reason), cause, way);
      assert.deepEqual(await harness.launchedKeys(), billed ? ["work"] : [], way);
      assert.equal((await readdir(`${harness.directory}.ran`).catch(() => [])).length, billed ? 1 : 0, way);
    }
  }
});

void test("a resume Cairn makes by itself bills the key of the agent's own last launch, and is refused with none", async (context) => {
  const own = [["restart sweep", { unasked: true as const, name: "lane" }], ["upgrade", { duringUpgrade: true as const, priorTerminalId: "term-old" }],
    ["cairn lane resume", {}]] as const;
  for (const [way, extra] of own) {
    for (const paidKey of [undefined, "work"]) {
      const harness = await paidWorld(context);
      await recordLaunch(harness.path, "claude", paidKey);
      const resumed = harness.resume({ ...claudeResumeTarget(harness.directory), ...extra }, 0);
      if (paidKey === undefined) await assert.rejects(resumed, /resume it in Cairn Web/u, way);
      else await resumed;
      assert.deepEqual(await harness.launchedKeys(), paidKey === undefined ? [] : ["work"], way);
    }
  }
});

void test("a Codex resume of a paid conversation bills the key it names, and is refused with none", async (context) => {
  for (const paidKey of [undefined, "work"]) {
    const harness = await paidCodexWorld(context, "work");
    const named = paidKey === undefined ? {} : { paidKey, expectedRoute: (await harness.question(paidKey, "gpt-5.5")).route };
    const before = harness.frames.length;
    harness.receive(resumePayload("codex", { model: "gpt-5.5", ...named }));
    await harness.replied(before + 1);
    assert.equal(harness.reply(before).outcome, paidKey === undefined ? "refused" : "ok", `codex ${harness.diagnostics.join("\n")}`);
    assert.equal(/cairn-gateway-paid/u.test(harness.launched()), paidKey !== undefined);
    if (paidKey === undefined) assert.deepEqual(harness.daemon.starts, []);
  }
});

void test("a paid conversation is refused rather than billed anywhere else", async (context) => {
  type Row = readonly [string, Readonly<Record<string, unknown>>, "configured" | "missing", RegExp];
  const rows: readonly Row[] = [
    ["another key", resumePayload("claude", { paidKey: "other" }), "configured", /runs on paid key work\./u],
    ["a subscription conversation given a key", resumePayload("claude", { resumeSessionId: NEW_SESSION, paidKey: "work" }), "configured", /does not run on that paid key/u],
    ["a relayed resume", resumePayload("claude", { relayed: true }), "configured", /Resume it in Cairn Web/u],
    ["a relayed new start", startPayload("claude", { paidKey: "work", relayed: true }), "configured", /Launch it in Cairn Web/u],
    ["no gateway route", resumePayload("claude", { paidKey: "work" }), "missing", /gateway/iu],
    ["no gateway route, new start", startPayload("claude", { paidKey: "work" }), "missing", /gateway/iu],
  ];
  for (const [name, payload, gatewayMember, cause] of rows) {
    const harness = await paidWorld(context, { [SESSION]: "work" }, gatewayMember);
    harness.receive(payload);
    await harness.replied();
    assert.equal(harness.reply().outcome, "refused", name);
    assert.match(JSON.stringify(harness.reply().reason), cause, name);
    assert.deepEqual(harness.daemon.starts, [], name);
  }
});

void test("the restart sweep's resume and an upgrade restore keep the paid key or say it is why they stay closed", async (context) => {
  // The first target is the one the connector sends for an agent it brings back by itself after a restart.
  for (const own of [{ unasked: true as const, name: "lane" }, { duringUpgrade: true as const, priorTerminalId: "term-old" }, {}]) {
    const target = (cwd: string) => ({ ...claudeResumeTarget(cwd), ...own });
    const harness = await paidWorld(context);
    await recordLaunch(harness.path, "claude", "work");
    await harness.resume(target(harness.directory), 0);
    assert.deepEqual(await harness.launchedKeys(), ["work"]);
    assert.equal(await savedKey(harness.path), "work", "the next restart still knows");

    const subscription = await paidWorld(context, { [NEW_SESSION]: "work" });
    await subscription.resume(target(subscription.directory), 0);
    assert.deepEqual(await subscription.launchedKeys(), [undefined], "a subscription conversation stays off the paid key");

    const unrouted = await paidWorld(context, { [SESSION]: "work" }, "missing");
    await recordLaunch(unrouted.path, "claude", "work");
    await assert.rejects(unrouted.resume(target(unrouted.directory), 0), (error: Error) => {
      assert.ok(error instanceof LocalResumeRefusal);
      assert.equal(error.paid, true);
      return true;
    });
    assert.deepEqual(unrouted.daemon.starts, []);
  }
});

void test("a resume that nobody chose a key for does not move an ordinary agent onto one", async (context) => {
  type Harness = Awaited<ReturnType<typeof paidWorld>>;
  const rows: readonly (readonly [string, (harness: Harness) => Promise<unknown>])[] = [
    ["an agent started on the subscriptions", harness => recordLaunch(harness.path, "claude", undefined)],
    ["an agent started on another key", harness => recordLaunch(harness.path, "claude", "other")],
    ["an agent with no launch record", () => Promise.resolve()],
    ["a launch record that cannot be read", harness => writeFile(harness.path, "not json")],
  ];
  for (const [name, prepare] of rows) {
    for (const own of [{ unasked: true as const, name: "lane" }, { duringUpgrade: true as const, priorTerminalId: "term-old" }, {}]) {
      const harness = await paidWorld(context);
      await prepare(harness);
      await assert.rejects(harness.resume({ ...claudeResumeTarget(harness.directory), ...own }, 0), (error: Error) => {
        assert.ok(error instanceof LocalResumeRefusal, name);
        assert.deepEqual([error.paid, /resume it in Cairn Web/u.test(error.message)], [true, true], `${name}: ${error.message}`);
        return true;
      });
      assert.deepEqual(harness.daemon.starts, [], name);
    }
  }
});

void test("a paid key is not taken from a record of the conversation that another agent's run left", async (context) => {
  type Harness = Awaited<ReturnType<typeof paidWorld>>;
  const later = { cairnAgentId: "3f0c2a52-6c61-4d0b-9d0e-5f1d9a1c7b11", tuple: tupleOf("claude", NEW_SESSION), launchId: undefined,
    launchedAtMs: 2 };
  const rows: readonly (readonly [string, (harness: Harness) => Promise<unknown>])[] = [
    ["a closed agent's record", harness => recordLaunch(harness.path, "claude", "work", { attached: undefined })],
    ["an agent in another pane", harness => recordLaunch(harness.path, "claude", "work", { launchPaneId: "w2:p9" })],
    ["its record followed this agent into this pane", harness => recordLaunch(harness.path, "claude", "work",
      { launchPaneId: "w2:p9", launchTerminalId: "term-a", lastBoundPaneId: "w1:p1", lastBoundTerminalId: "term-b" })],
    ["a later agent in the same pane", async (harness) => {
      await recordLaunch(harness.path, "claude", "work");
      await recordLaunch(harness.path, "claude", undefined, later);
    }],
    ["an agent that left, its conversation opened again in its terminal", async (harness) => {
      await recordLaunch(harness.path, "claude", "work");
      await rewriteIdentityHints(harness.path, [{ cairnAgentId: KEPT_ID, attached: null }, { cairnAgentId: KEPT_ID, attached: ATTACHED }]);
    }],
  ];
  for (const [name, prepare] of rows) {
    for (const own of [{ unasked: true as const, name: "lane" }, { duringUpgrade: true as const, priorTerminalId: "term-old" }, {}]) {
      const harness = await paidWorld(context);
      await prepare(harness);
      await assert.rejects(harness.resume({ ...claudeResumeTarget(harness.directory), ...own }, 0), LocalResumeRefusal, name);
      assert.deepEqual(harness.daemon.starts, [], name);
    }
  }
});

void test("a record's key follows what its conversation was last seen running on", async (context) => {
  for (const [key, billed] of [[null, false], ["work", true]] as const) {
    const harness = await paidWorld(context);
    await recordLaunch(harness.path, "claude", key === null ? "work" : undefined);
    await rewriteIdentityHints(harness.path, [{ cairnAgentId: KEPT_ID, paidSeen: { tuple: tupleOf("claude", SESSION), key } }]);
    const resumed = harness.resume({ ...claudeResumeTarget(harness.directory), unasked: true as const, name: "lane" }, 0);
    if (billed) await resumed;
    else await assert.rejects(resumed, /resume it in Cairn Web/u);
    assert.deepEqual(await harness.launchedKeys(), billed ? ["work"] : []);
  }
});

void test("a paid agent comes back on its key after a second restart too", async (context) => {
  const harness = await paidWorld(context);
  await recordLaunch(harness.path, "claude", "work");
  const target = { ...claudeResumeTarget(harness.directory), unasked: true as const, name: "lane" };
  await harness.resume(target, 0);
  // What the next list writes once it sees the agent in its pane.
  await rewriteIdentityHints(harness.path, [{ cairnAgentId: KEPT_ID, lastBoundTerminalId: target.terminalId, lastBoundPaneId: target.paneId }]);
  // A second Herdr restart: the same record, and no agent left running.
  const restarted = await paidWorld(context);
  await writeFile(restarted.path, await readFile(harness.path, "utf8"));
  await restarted.resume({ ...target, cwd: restarted.directory }, 0);
  assert.deepEqual([await restarted.launchedKeys(), await savedKey(restarted.path)], [["work"], "work"]);
});

void test("a paid start saves its key with the launch", async (context) => {
  const harness = await paidWorld(context);
  harness.receive(startPayload("claude", { paidKey: "work" }));
  await harness.replied();
  assert.equal(harness.reply().outcome, "ok", harness.diagnostics.join("\n"));
  assert.equal(await savedKey(harness.path), "work");
});

void test("an agent started on a paid key is brought back on it by the sweep", async (context) => {
  const harness = await paidWorld(context, {});
  harness.receive(startPayload("claude", { paidKey: "work" }));
  await harness.replied();
  assert.equal(harness.reply().outcome, "ok", harness.diagnostics.join("\n"));
  const started = await readAgentIdentities(harness.path);
  assert.ok(started.kind === "ok" && started.records[0] !== undefined);
  const [{ cairnAgentId, tuple, launchPaneId = "", launchTerminalId = "" }] = started.records as [AgentIdentityRecord];
  // What the first list writes, and what the paid hook puts on the list of conversations.
  await rewriteIdentityHints(harness.path, [{ cairnAgentId, attached: ATTACHED },
    { cairnAgentId, lastBoundTerminalId: launchTerminalId, lastBoundPaneId: launchPaneId }]);
  const restarted = await paidWorld(context, { [tuple.value]: "work" });
  await writeFile(restarted.path, await readFile(harness.path, "utf8"));
  await restarted.resume({ ...claudeResumeTarget(restarted.directory, tuple.value), paneId: launchPaneId, unasked: true, name: "lane" }, 0);
  assert.deepEqual(await restarted.launchedKeys(), ["work"]);
});

void test("a paid record that cannot be read refuses the resume instead of billing the subscriptions", async (context) => {
  for (const [name, damage] of [["no key name", (folder: string) => writeFile(join(folder, SESSION), "Not A Name")],
    ["unreadable record", async (folder: string) => { await rm(join(folder, SESSION)); await mkdir(join(folder, SESSION)); }]] as const) {
    const harness = await paidWorld(context);
    await damage(paidConversationsPath(harness.directory));
    harness.receive(resumePayload("claude", { paidKey: "work" }));
    await harness.replied();
    assert.equal(harness.reply().outcome, "refused", name);
    assert.match(JSON.stringify(harness.reply().reason), /paid record for this conversation cannot be read/u, name);
    assert.deepEqual(harness.daemon.starts, [], name);
  }
});

// Prompt hooks that never end: what a start does when it cannot see the shell alone.
for (const [name, resumed, unreadable] of [
  ["starts where a reading of the shell fails, saying so", false, true],
  ["of a resume keeps its own time back from the wait for the shell", true, false],
] as const) void test(`a start ${name}`, posixLane, async (context) => {
  const budgetMs = 8_000;
  const harness = await world(context, { gatewayMember: "configured", githubLane: true, trustWorkspace: true, budgetMs });
  let typed = false;
  harness.daemon.beforeShellSetup = () => { typed = true; };
  context.mock.method(harness.daemon, "processInfo" as never, (() => {
    if (typed && unreadable) throw new Error("socket closed");
    return { type: "pane_process_info", process_info: { shell_pid: 4242, foreground_process_group_id: typed ? 5000 : 4242,
      foreground_processes: [typed ? { pid: 5000, name: "jenv" } : { pid: 4242, name: "zsh" }] } };
  }) as never);
  const allowedMs: number[] = [];
  const request = harness.daemon.request.bind(harness.daemon);
  context.mock.method(harness.daemon, "request", ((...sent: Parameters<typeof request>) => {
    if (typed && sent[1] === "pane.process_info") allowedMs.push(sent[4]!.deadline!.remainingMs());
    return request(...sent);
  }) as typeof request);
  let startedAtMs: number | undefined;
  const beganAtMs = harness.clock.now();
  harness.daemon.runStart = () => { startedAtMs = harness.clock.now() - beganAtMs; return Promise.resolve(); };
  harness.receive(resumed ? resumePayload("claude") : startPayload("claude", { workingDirectory: harness.directory }));
  await harness.replied();
  assert.equal(harness.reply().outcome, "ok", harness.diagnostics.join("\n"));
  assert.equal(harness.daemon.starts.length, 1);
  assert.equal(harness.diagnostics.some(line => line.includes(unreadable ? "could not be read" : "not seen alone")), true,
    harness.diagnostics.join("\n"));
  // Each reading is given no longer than the wait has, and a resume is left its 4251 ms.
  assert.ok(allowedMs.every(ms => ms <= 5_000), `allowed ${allowedMs.join(" ")}`);
  if (resumed) assert.ok(startedAtMs! <= budgetMs - 4_251, `started after ${startedAtMs} ms`);
});

for (const [name, hookMs] of [
  ["waits for the prompt hooks after the setup line and starts once", 500],
  ["starts anyway, saying why, where the shell is never seen alone", Number.POSITIVE_INFINITY],
] as const) void test(`a start ${name}`, posixLane, async (context) => {
  const harness = await world(context, { gatewayMember: "configured", githubLane: true, trustWorkspace: true, budgetMs: 60_000 });
  let typedAtMs: number | undefined;
  const hookRuns = (): boolean => typedAtMs !== undefined && harness.clock.now() < typedAtMs + hookMs;
  harness.daemon.beforeShellSetup = () => { typedAtMs = harness.clock.now(); };
  context.mock.method(harness.daemon, "processInfo" as never, (() => ({ type: "pane_process_info", process_info: {
    shell_pid: 4242, foreground_process_group_id: hookRuns() ? 5000 : 4242,
    foreground_processes: [hookRuns() ? { pid: 5000, name: "jenv" } : { pid: 4242, name: "zsh" }],
  } })) as never);
  let startedDuringHook: boolean | undefined;
  harness.daemon.runStart = () => { startedDuringHook = hookRuns(); return Promise.resolve(); };
  harness.receive(startPayload("claude", { workingDirectory: harness.directory }));
  await harness.replied();
  assert.equal(harness.reply().outcome, "ok", harness.diagnostics.join("\n"));
  assert.deepEqual([harness.daemon.shellSetups, harness.daemon.starts.length, startedDuringHook], [1, 1, hookMs === Number.POSITIVE_INFINITY]);
  assert.equal(harness.diagnostics.some(line => line.includes("not seen alone")), hookMs === Number.POSITIVE_INFINITY);
});

/** The balancer behind the paid port. `answer` is what its model list says next; undefined never answers. */
async function paidBalancer(context: test.TestContext) {
  const state = { answer: { status: 200, body: JSON.stringify({ data: [{ id: "paid-work/gpt-5.5" }, { id: "paid-other/gpt-5.5" }] }) } as
    { status: number; body: string; cut?: true } | undefined };
  const server = createServer((_incoming, response) => {
    if (state.answer === undefined) return;
    const { status, body, cut } = state.answer;
    if (cut !== true) return void response.writeHead(status).end(body);
    response.writeHead(status, { "content-length": String(body.length + 1) }).write(body, () => response.destroy());
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => { server.closeAllConnections(); server.close(); });
  return Object.assign(state, { port: (server.address() as AddressInfo).port });
}

const paidCodexWorld = async (context: test.TestContext, listed: string | undefined, file: "paid" | "ordinary" | "unreadable" | { paidKey: string } = "ordinary",
  member: "configured" | "missing" = "configured", restoring = false, paneHome?: string, sessionSettings?: SessionSettingsReader) => {
  const asked: string[] = [];
  const homes: Array<string | undefined> = [];
  const balancer = await paidBalancer(context);
  const harness = await world(context, { gatewayMember: member, trustWorkspace: true, causes: true, paidCodex: true,
    balancerPort: balancer.port,
    newCodexThread: THREAD,
    ...(sessionSettings === undefined ? {} : { sessionSettings }),
    // A restored Codex passes its hook-trust check only off Windows.
    ...(restoring ? { platform: "linux" as const, codexHookTrust: () => Promise.resolve({ flags: [], message: "none", reviewNotNeeded: true as const }) } : {}),
    codexSessionRoute: (sessionId, _signal, codexHome) => { asked.push(sessionId); homes.push(codexHome); return Promise.resolve(file); } });
  harness.daemon.cwd = harness.directory;
  if (restoring) context.mock.method(harness.executor as unknown as { resolvePaneExecutable(): Promise<unknown> }, "resolvePaneExecutable", () =>
    Promise.resolve({ executable: "/opt/codex", context: { cwd: harness.directory, environment: { CODEX_HOME: paneHome ?? harness.directory } } }));
  const records = paidConversationsPath(harness.directory);
  if (listed !== undefined) {
    await mkdir(records, { recursive: true });
    await writeFile(join(records, THREAD), listed);
  }
  const launched = () => JSON.stringify(harness.daemon.starts);
  const question = async (name: string, model: string, requestId = "question-1") => {
    const at = harness.frames.length;
    harness.receive({ name, model }, requestId, "agent.paid-model.read" as never);
    await harness.replied(at + 1);
    return harness.reply(at).result as { answer: string; route?: { label: string; revision: string } };
  };
  /** A start on the key as the host sends it, with the route its question was answered with. */
  const paidStart = async (extra: Readonly<Record<string, unknown>> = {}) => {
    const { route } = await question("work", "gpt-5.5");
    assert.ok(route);
    return { ...startPayload("codex", { paidKey: "work", model: "gpt-5.5", ...extra }), expectedRoute: route };
  };
  return { ...harness, balancer, question, paidStart, asked, homes, launched, listedKeys: async () => await Promise.all((await readdir(records).catch(() => []))
    .map(async name => await readFile(join(records, name), "utf8"))) };
};

const PAID_FLAGS = [/model_provider='cairn-gateway-paid'/u, /\/paid\/work\/v1/u, /supports_websockets=false/u, /model='paid-work\/gpt-5\.5'/u];

void test("a paid Codex agent starts and resumes on its key, listed before its pane is made", async (context) => {
  const start = await paidCodexWorld(context, undefined);
  let listedAtPane: readonly string[] = [];
  start.daemon.runStart = async () => { listedAtPane = await start.listedKeys(); };
  const payload = await start.paidStart();
  start.receive(payload);
  await start.replied(2);
  assert.equal(start.reply(1).outcome, "ok", start.diagnostics.join("\n"));
  assert.deepEqual(listedAtPane, ["work"]);
  for (const flag of PAID_FLAGS) assert.match(start.launched(), flag);
  // Other paid keys keep their exact launch flags without Grok limits or feature overrides.
  const startedArgs = start.daemon.starts[0]?.args;
  assert.ok(Array.isArray(startedArgs));
  assert.deepEqual(startedArgs, [
    "resume", THREAD,
    "-c", "model_providers.cairn-gateway-paid.name='openai'",
    "-c", startedArgs[5],
    "-c", "model_providers.cairn-gateway-paid.wire_api='responses'",
    "-c", "model_providers.cairn-gateway-paid.supports_websockets=false",
    "-c", "model_provider='cairn-gateway-paid'",
    "-c", "model='paid-work/gpt-5.5'",
    "-c", "check_for_update_on_startup=false", "-c", "features.plugins=false",
    "-m", "paid-work/gpt-5.5",
  ]);

  // A model sent with the prefix already on it is not prefixed twice.
  const resumed = await paidCodexWorld(context, "work");
  const { route } = await resumed.question("work", "gpt-5.5");
  resumed.receive(resumePayload("codex", { model: "paid-work/gpt-5.5", paidKey: "work", expectedRoute: route }));
  await resumed.replied(2);
  assert.equal(resumed.reply(1).outcome, "ok", resumed.diagnostics.join("\n"));
  for (const flag of PAID_FLAGS) assert.match(resumed.launched(), flag);
  assert.doesNotMatch(resumed.launched(), /paid-work\/paid-/u);
  assert.deepEqual(resumed.asked, [], "a listed session needs no look at its file");
});

void test("a Codex resume follows the list and the session file, and is refused only when the file says paid or neither can be read", async (context) => {
  const UNREADABLE_LIST = "Not A Name";
  type Row = readonly [string, string | undefined, "paid" | "ordinary" | "unreadable", "key" | "ordinary" | RegExp, string?];
  const paidFile = /ran on a paid key that has no record/u;
  const rows: readonly Row[] = [
    ["list names a key, and so does the request", "work", "ordinary", "key", "work"],
    ["no entry, file says paid", undefined, "paid", paidFile],
    ["no entry, file says not paid", undefined, "ordinary", "ordinary"],
    ["no entry, no file to read", undefined, "unreadable", "ordinary"],
    ["unreadable record, file says paid", UNREADABLE_LIST, "paid", /paid record for this conversation cannot be read/u],
    ["unreadable record, file says not paid", UNREADABLE_LIST, "ordinary", /paid record for this conversation cannot be read/u],
  ];
  for (const [name, listed, file, expected, named] of rows) {
    const harness = await paidCodexWorld(context, listed, file);
    const key = named === undefined ? {} : { paidKey: named, expectedRoute: (await harness.question(named, "gpt-5.5")).route };
    const at = harness.frames.length;
    harness.receive(resumePayload("codex", { model: "gpt-5.5", ...key }));
    await harness.replied(at + 1);
    if (expected instanceof RegExp) {
      assert.equal(harness.reply(at).outcome, "refused", name);
      assert.match(JSON.stringify(harness.reply(at).reason), expected, name);
      assert.deepEqual(harness.daemon.starts, [], name);
    } else {
      assert.equal(harness.reply(at).outcome, "ok", `${name} ${harness.diagnostics.join("\n")}`);
      assert.equal(/cairn-gateway-paid/u.test(harness.launched()), expected === "key", name);
    }
  }
  const unrouted = await paidCodexWorld(context, "work", "ordinary", "missing");
  unrouted.receive(resumePayload("codex", { model: "gpt-5.5", paidKey: "work", expectedRoute: { label: "paid-work", revision: "0".repeat(64) } }));
  await unrouted.replied();
  assert.equal(unrouted.reply().outcome, "refused");
  assert.deepEqual(unrouted.daemon.starts, []);
});

void test("the session file is looked for in the Codex home the resumed pane will use", async (context) => {
  const paneHome = "/opt/pane/codex";
  const paid = await paidCodexWorld(context, undefined, "paid", "configured", true, paneHome);
  await assert.rejects(paid.resume({ ...restoreTarget(paid.directory), unasked: true }, 0));
  assert.deepEqual(paid.homes, [paneHome]);
  assert.deepEqual(paid.daemon.starts, []);

  // Herdr's own start, the usual one on Windows, has only the version probe's reading.
  const fallback = await paidCodexWorld(context, undefined, "paid");
  context.mock.method(fallback.executor as unknown as { checkCodexVersion(): Promise<unknown> }, "checkCodexVersion", () =>
    Promise.resolve({ family: "ps", reading: { kind: "file", path: "codex", cwd: fallback.directory, home: "", cliHome: paneHome, shellPath: "", sqliteHome: "" },
      verify: () => Promise.resolve() }));
  fallback.receive(resumePayload("codex", { model: "gpt-5.5" }));
  await fallback.replied();
  assert.equal(fallback.reply().outcome, "refused");
  assert.deepEqual(fallback.homes, [paneHome]);
  assert.deepEqual(fallback.daemon.starts, []);
});

void test("a paid Codex start whose session cannot be recorded or listed makes no pane, and its thread is archived", async (context) => {
  type Harness = Awaited<ReturnType<typeof paidCodexWorld>>;
  const opened = ["thread-reap", `archive ${THREAD}`];
  const rows: readonly (readonly [string, (harness: Harness) => Promise<void> | void, readonly string[]])[] = [
    ["unreadable identity store", async harness => { await writeFile(harness.path, "not json"); }, []],
    ["session already held", harness => { harness.daemon.listed = [listedSession("codex", THREAD)]; }, opened],
    ["paid list cannot be written", async harness => { await writeFile(paidConversationsPath(harness.directory), ""); }, opened],
  ];
  for (const [name, prepare, expected] of rows) {
    const harness = await paidCodexWorld(context, undefined);
    const payload = await harness.paidStart();
    await prepare(harness);
    harness.receive(payload);
    await harness.replied(2);
    assert.equal(harness.reply(1).outcome, "refused", name);
    assert.match(JSON.stringify(harness.reply(1).reason), /session could not be recorded/u, name);
    assert.deepEqual(harness.daemon.starts, [], name);
    assert.deepEqual(harness.log.filter(line => line === "thread-reap" || line.startsWith("archive")), expected, name);
    if (name.startsWith("paid list")) assert.match(harness.diagnostics.join("\n"), /paid record not written for .*: /u);
  }
});

void test("a paid Codex start without a model or a thread to record starts nothing", async (context) => {
  for (const extra of [{ paidKey: "work" }, { paidKey: "work", model: "gpt-5.5", cairnAgentId: undefined }]) {
    const harness = await paidCodexWorld(context, undefined);
    const { route } = await harness.question("work", "gpt-5.5");
    harness.receive({ ...startPayload("codex", extra), expectedRoute: route });
    await harness.replied(2);
    assert.equal(harness.reply(1).outcome, "refused");
    assert.match(JSON.stringify(harness.reply(1).reason), /needs a model and a recorded session/u);
    assert.deepEqual(harness.daemon.starts, []);
  }
});

void test("a paid model question answers served with the paid route, not-served, or unreadable, and never one for another", async (context) => {
  const harness = await paidCodexWorld(context, undefined);
  const served = await harness.question("work", "gpt-5.5");
  assert.deepEqual([served.answer, served.route?.label], ["served", "paid-work"]);
  const other = await harness.question("other", "gpt-5.5", "question-2");
  assert.equal(other.answer, "served");
  assert.notEqual(other.route?.revision, served.route?.revision);
  assert.deepEqual(await harness.question("work", "gpt-4", "question-3"), { answer: "not-served" });
  const rows = [["status", { status: 500, body: "{}" }, "status 500"], ["not JSON", { status: 200, body: "<html>" }, "not JSON"],
    ["no list", { status: 200, body: "{\"data\":{}}" }, "no model list"], ["broken off", { status: 200, body: "{\"data\":[", cut: true }, "broken off"]] as const;
  for (const [name, answer, cause] of rows) {
    harness.balancer.answer = answer;
    assert.deepEqual(await harness.question("work", "gpt-5.5", name), { answer: "unreadable" }, name);
    assert.equal(harness.diagnostics.findLast(line => line.includes("paid model list")), `model gateway: the paid model list is unreadable (The balancer's model list is unreadable: ${cause})`, name);
  }
  harness.balancer.answer = undefined;
  const silent = harness.question("work", "gpt-5.5", "silent");
  await until(() => harness.clock.parked(2_500), "the question's time limit");
  harness.clock.advance(2_500);
  assert.deepEqual(await silent, { answer: "unreadable" });
});

void test("a paid Codex start asks again, so a key removed or unreadable since the question starts nothing", async (context) => {
  const rows = [["removed", { status: 200, body: "{\"data\":[]}" }, /does not serve that model/u],
    ["unreadable", { status: 500, body: "{}" }, /model list could not be read/u]] as const;
  for (const [name, answer, cause] of rows) {
    const harness = await paidCodexWorld(context, undefined);
    const payload = await harness.paidStart();
    harness.balancer.answer = answer;
    harness.receive(payload);
    await harness.replied(2);
    assert.equal(harness.reply(1).outcome, "refused", name);
    assert.match(JSON.stringify(harness.reply(1).reason), cause, name);
    assert.deepEqual(harness.daemon.starts, [], name);
  }
});

void test("a Codex session made inside a paid pane resumes only where the request, the file and the record name one key", async (context) => {
  const unrecorded = /ran on a paid key that has no record/u;
  const other = /does not run on that paid key/u;
  const rows: readonly (readonly [string, "paid" | "ordinary" | "unreadable" | { paidKey: string }, string | undefined, RegExp | undefined])[] = [
    ["the file proves the named key", { paidKey: "work" }, "work", undefined],
    ["no key named", { paidKey: "work" }, undefined, unrecorded],
    ["the file names another key", { paidKey: "other" }, "work", other],
    ["only one of provider and prefix", "paid", "work", unrecorded],
    ["an ordinary file", "ordinary", "work", other],
    ["no file to read", "unreadable", "work", /Codex session file could not be read/u],
  ];
  const own = [{}, { unasked: true as const, name: "lane" }, { duringUpgrade: true as const, priorTerminalId: "term-old",
    legacySettings: { permissionMode: "default" as const, model: "gpt-5.5" } }];
  for (const [name, file, named, refused] of rows) {
    const page = await paidCodexWorld(context, undefined, file);
    const key = named === undefined ? {} : { paidKey: named, expectedRoute: (await page.question(named, "gpt-5.5")).route };
    const at = page.frames.length;
    page.receive(resumePayload("codex", { model: "gpt-5.5", ...key }));
    await page.replied(at + 1);
    assert.equal(page.reply(at).outcome, refused === undefined ? "ok" : "refused", `${name} ${page.diagnostics.join("\n")}`);
    if (refused !== undefined) assert.match(JSON.stringify(page.reply(at).reason), refused, name);
    assert.deepEqual(await page.listedKeys(), refused === undefined ? ["work"] : [], name);
    assert.equal(/cairn-gateway-paid/u.test(page.launched()), refused === undefined, name);

    for (const start of own) {
      const local = await paidCodexWorld(context, undefined, file, "configured", true);
      await recordAgentIdentity(local.path, keptIdentity("codex", { launchPaneId: "w1:p1", launchTerminalId: "term-old", launchId: KEPT_ID,
        launchedAtMs: 1, launchProcess: { pid: 4242, startedAtMs: 1 }, attached: ATTACHED,
        launchSettings: { permissionMode: "default" as const, model: "gpt-5.5", ...(named === undefined ? {} : { paidKey: named }) } }), []);
      const resumed = local.resume({ ...restoreTarget(local.directory), ...start }, 0);
      if (refused === undefined) await resumed;
      else await assert.rejects(resumed, (error: unknown) => error instanceof LocalResumeRefusal && error.paid
        && error.message.includes("Paid conversation: resume it in Cairn Web"), name);
      assert.equal(/cairn-gateway-paid/u.test(local.launched()), refused === undefined, name);
    }
  }
});

void test("a paid Codex agent that Cairn brings back stays closed with its key's name when the key cannot serve it", async (context) => {
  const served = { status: 200, body: "{\"data\":[{\"id\":\"paid-work/gpt-5.5\"}]}" };
  const rows = [
    ["not served", [{ status: 200, body: "{\"data\":[]}" }], /Paid key work does not serve that model\./u, 1],
    ["never readable", [{ status: 500, body: "{}" }], /Paid key work could not be asked for its models\./u, undefined],
    ["readable on the second try", [{ status: 500, body: "{}" }, served], undefined, 2],
    ["answering after a stalled read", [undefined, served], undefined, 2],
  ] as const;
  for (const [name, answers, refused, questions] of rows) {
    const harness = await paidCodexWorld(context, "work", "ordinary", "configured", true);
    await recordAgentIdentity(harness.path, keptIdentity("codex", { launchPaneId: "w1:p1", launchTerminalId: "term-old", launchId: KEPT_ID,
      launchedAtMs: 1, launchProcess: { pid: 4242, startedAtMs: 1 }, attached: ATTACHED,
      launchSettings: { permissionMode: "default" as const, model: "gpt-5.5", paidKey: "work" } }), []);
    let asked = 0;
    Object.defineProperty(harness.balancer, "answer", { // The stand-in reads its answer twice for one request.
      get: () => answers[Math.min(Math.floor(asked++ / 2), answers.length - 1)] });
    let settled = false;
    const outcome = harness.resume({ ...restoreTarget(harness.directory), unasked: true, name: "lane" }, 0)
      .then(() => undefined, (error: unknown) => error).finally(() => { settled = true; });
    await until(() => {
      // Time passes through a read that stalls, and otherwise only through the pause between two questions.
      const stalled = answers[0] === undefined && asked <= 2 && asked > 0;
      if (!settled && harness.clock.parked(stalled ? 60_000 : 250)) harness.clock.advance(250);
      return settled;
    }, name);
    const error = await outcome;
    if (refused === undefined) assert.equal(error, undefined, name);
    else {
      assert.ok(error instanceof LocalResumeRefusal && error.paid === (name === "not served"), name);
      assert.equal(error.code, name === "not served" ? "launch-precondition-failed" : "gateway-unreachable", name);
      assert.match(error.message, refused, name);
      assert.deepEqual(harness.daemon.starts, [], name);
    }
    if (questions !== undefined) assert.equal(asked / 2, questions, name);
    else assert.ok(asked / 2 > 1, name);
  }
});

void test("a paid model question by session takes the model that session saved", async (context) => {
  const harness = await paidCodexWorld(context, "work");
  const ask = async (payload: Readonly<Record<string, string>>) => {
    const at = harness.frames.length;
    harness.receive(payload, `question-${String(at)}`, "agent.paid-model.read" as never);
    await harness.replied(at + 1);
    return harness.reply(at);
  };
  const session = { name: "work", sessionId: THREAD };
  assert.deepEqual((await ask(session)).result, { answer: "unreadable" });
  await recordAgentIdentity(harness.path, keptIdentity("codex", { launchSettings: { permissionMode: "default", model: "gpt-5.5" } }), []);
  assert.partialDeepStrictEqual((await ask(session)).result, { answer: "served", route: { label: "paid-work" } });

  // A model picked in the file before the last launch is not the one a resume takes.
  const relaunched = await paidCodexWorld(context, "work", "ordinary", "configured", false, undefined,
    ({ sinceMs }) => Promise.resolve(sinceMs === undefined ? { model: "gpt-4" } : {}));
  await recordAgentIdentity(relaunched.path, keptIdentity("codex", { launchedAtMs: 1, launchSettings: { permissionMode: "default", model: "gpt-5.5" } }), []);
  relaunched.receive(session, "question-relaunched", "agent.paid-model.read" as never);
  await relaunched.replied();
  assert.partialDeepStrictEqual(relaunched.reply().result, { answer: "served" });
  const request = (payload: Readonly<Record<string, string>>) => parseSidecarFrame(JSON.stringify({ type: "connector.action.request",
    requestId: "question", nodeId: "node-a", fence: 1, daemonGeneration: 1, budgetMs: 5_000, action: "agent.paid-model.read", payload }));
  const wire = { name: "work", sessionId: "0195b7c4-4b1e-7d4a-9c1f-2f6c8f3a9b10" };
  assert.ok(request(wire));
  assert.throws(() => request({ ...wire, model: "gpt-5.5" }), /a model or a session/u);
  assert.throws(() => request({ name: "work" }), /a model or a session/u);
});

void test("a start with the route of another key, or a paid Codex start with no route, is refused, and a paid Claude start needs none", async (context) => {
  const unrouted = /A paid Codex agent needs its launch route/u;
  const rows: readonly (readonly [string, Readonly<Record<string, unknown>>, boolean, RegExp])[] = [
    ["another key's route", startPayload("codex", { paidKey: "other", model: "gpt-5.5" }), true, /invalid-payload/u],
    ["no paid key, a paid route", startPayload("codex", { model: "gpt-5.5" }), true, /invalid-payload/u],
    ["a new start with no route", startPayload("codex", { paidKey: "work", model: "gpt-5.5" }), false, unrouted],
    ["a resume with no route", resumePayload("codex", { paidKey: "work", model: "gpt-5.5" }), false, unrouted],
  ];
  for (const [name, payload, sendRoute, cause] of rows) {
    const harness = await paidCodexWorld(context, name.startsWith("a resume") ? "work" : undefined);
    const { route } = await harness.question("work", "gpt-5.5");
    harness.receive(sendRoute ? { ...payload, expectedRoute: route } : payload);
    await harness.replied(2);
    assert.equal(harness.reply(1).outcome, "refused", name);
    assert.match(JSON.stringify(harness.reply(1).reason), cause, name);
    assert.deepEqual(harness.daemon.starts, [], name);
  }
  const claude = await paidWorld(context, {});
  claude.receive(startPayload("claude", { paidKey: "work" }));
  await claude.replied();
  assert.equal(claude.reply().outcome, "ok", claude.diagnostics.join("\n"));
  assert.deepEqual(await claude.launchedKeys(), ["work"]);
});

void test("the restart sweep and an upgrade restore keep a paid Codex session on its key or keep it closed", async (context) => {
  for (const own of [{ unasked: true as const, name: "lane" }, { duringUpgrade: true as const, priorTerminalId: "term-old",
    legacySettings: { permissionMode: "default" as const, model: "gpt-5.5" } }, {}]) {
    const paid = await paidCodexWorld(context, "work", "ordinary", "configured", true);
    const saved = { launchedAtMs: 1, launchProcess: { pid: 4242, startedAtMs: 1 }, attached: ATTACHED,
      launchSettings: { permissionMode: "default" as const, model: "gpt-5.5", paidKey: "work" } };
    await recordAgentIdentity(paid.path, keptIdentity("codex", { launchPaneId: "w1:p1", launchTerminalId: "term-old", launchId: KEPT_ID, ...saved }), []);
    await paid.resume({ ...restoreTarget(paid.directory), ...own }, 0).catch((error: unknown) => { paid.diagnostics.push(String(error)); });
    assert.match(paid.launched(), /cairn-gateway-paid/u, paid.diagnostics.join("\n"));

    const unrecorded = await paidCodexWorld(context, undefined, "paid", "configured", true);
    await assert.rejects(unrecorded.resume({ ...restoreTarget(unrecorded.directory), ...own }, 0), (error: Error) => {
      assert.ok(error instanceof LocalResumeRefusal);
      assert.equal(error.paid, true);
      return true;
    });
    assert.deepEqual(unrecorded.daemon.starts, []);
  }
});

void test("a Grok Codex agent enforces its model table, sets its limits and stays on Grok across resume and restart without paid-key refusals", async (context) => {
  const grokModels = JSON.stringify({ data: [{ id: "paid-grok/grok-4.7" }, { id: "paid-grok/grok-5-beta" }] });
  const start = await paidCodexWorld(context, undefined);
  start.balancer.answer = { status: 200, body: grokModels };
  const { route } = await start.question("grok", "grok-4.7");
  assert.equal(route?.label, "paid-grok");
  start.receive({ ...startPayload("codex", { paidKey: "grok", model: "grok-4.7", effort: "xhigh" }), expectedRoute: route });
  await start.replied(2);
  assert.equal(start.reply(1).outcome, "ok", start.diagnostics.join("\n"));
  assert.deepEqual(await start.listedKeys(), ["grok"]);
  for (const flag of [/\/paid\/grok\/v1/u, /stream_max_retries=0/u, /request_max_retries=0/u, /stream_idle_timeout_ms=900000/u,
    /model_context_window=500000/u, /model_auto_compact_token_limit=180000/u, /web_search='disabled'/u,
    /features\.apps=false/u, /agents\.enabled=false/u, /features\.multi_agent=false/u, /features\.multi_agent_v2=false/u,
    /model='paid-grok\/grok-4\.7'/u, /model_reasoning_effort=xhigh/u]) {
    assert.match(start.launched(), flag);
  }
  // Invalid model or level on start is refused with no paid-key wording.
  for (const bad of [{ model: "gpt-5.5", effort: "high" }, { model: "grok-4.7", effort: "max" }, { model: "grok-5-beta", effort: "xhigh" }] as const) {
    const refused = await paidCodexWorld(context, undefined);
    refused.balancer.answer = { status: 200, body: grokModels };
    const { route: grokRoute } = await refused.question("grok", "grok-4.7");
    refused.receive({ ...startPayload("codex", { paidKey: "grok", ...bad }), expectedRoute: grokRoute });
    await refused.replied(2);
    assert.equal(refused.reply(1).outcome, "refused", JSON.stringify(bad));
    assert.doesNotMatch(JSON.stringify(refused.reply(1).reason), /paid key/iu);
    assert.deepEqual(refused.daemon.starts, []);
  }
  // Resume falls back an unknown effort level to the model's default.
  const resumed = await paidCodexWorld(context, "grok");
  resumed.balancer.answer = { status: 200, body: grokModels };
  const { route: betaRoute } = await resumed.question("grok", "grok-5-beta");
  resumed.receive(resumePayload("codex", { paidKey: "grok", model: "grok-5-beta", effort: "xhigh", expectedRoute: betaRoute }));
  await resumed.replied(2);
  assert.equal(resumed.reply(1).outcome, "ok", resumed.diagnostics.join("\n"));
  assert.match(resumed.launched(), /model_context_window=576000/u);
  assert.match(resumed.launched(), /model_auto_compact_token_limit=240000/u);
  assert.match(resumed.launched(), /model_reasoning_effort=medium/u);
  // Restart sweep keeps the Grok account and avoids paid-key wording when unserved.
  const sweep = await paidCodexWorld(context, "grok", "ordinary", "configured", true);
  sweep.balancer.answer = { status: 200, body: grokModels };
  await recordAgentIdentity(sweep.path, keptIdentity("codex", { launchPaneId: "w1:p1", launchTerminalId: "term-old", launchId: KEPT_ID,
    launchedAtMs: 1, launchProcess: { pid: 4242, startedAtMs: 1 }, attached: ATTACHED,
    launchSettings: { permissionMode: "default", model: "grok-4.7", effort: "max", paidKey: "grok" } }), []);
  await sweep.resume({ ...restoreTarget(sweep.directory), unasked: true, name: "lane" }, 0);
  assert.match(sweep.launched(), /model='paid-grok\/grok-4\.7'/u);
  assert.match(sweep.launched(), /model_reasoning_effort=high/u);
  sweep.balancer.answer = { status: 200, body: "{\"data\":[]}" };
  await assert.rejects(sweep.resume({ ...restoreTarget(sweep.directory), unasked: true, name: "lane" }, 0), (error: unknown) => {
    assert.ok(error instanceof LocalResumeRefusal && error.paid);
    assert.doesNotMatch(error.message, /paid key/iu);
    return true;
  });
});

void test("a saved switch's resume carries its own paid key and route, and asks before typing", async (context) => {
  const route = { label: "Gemini gateway", revision: "e".repeat(64) } as const;
  for (const [over, refused, starts] of [
    [{ paidKey: null }, undefined, 1],
    [{ paidKey: "work" }, /paid/iu, 0],
    [{}, /./u, 0],
    [{ paidKey: null, expectedRoute: route }, /./u, 0],
    [{ paidKey: null, readyLine: () => Promise.resolve("refused" as const) }, /./u, 0],
  ] as const) {
    const harness = await world(context, { gatewayMember: "configured", trustWorkspace: true });
    harness.daemon.cwd = harness.directory;
    await recordLaunch(harness.path, "claude", "work");
    const target = { ...restoreTarget(harness.directory), kind: "claude", sessionId: SESSION, unasked: true, ...over } as const;
    const resumed = harness.resume(target, 0);
    if (refused === undefined) await resumed;
    else await assert.rejects(resumed, refused);
    assert.equal(harness.daemon.starts.length, starts, JSON.stringify(over));
  }
});

// Test contract corrected because: CAI-7932 keeps two interrupts on Windows and requires a nonce on POSIX.
void test("a switch's resume drops whatever stood in the input line before its first key", async (context) => {
  const harness = await world(context, { gatewayMember: "configured", trustWorkspace: true, platform: "win32" });
  harness.daemon.cwd = harness.directory;
  await recordLaunch(harness.path, "claude", undefined);
  context.mock.method(harness.executor as unknown as { waitForLaunchPoll(): Promise<void> }, "waitForLaunchPoll", () => Promise.resolve());
  // Busy at the first look, as a shell is while a prompt hook runs: it is asked again, then typed into.
  const states = ["busy" as const];
  let asked = 0;
  await harness.resume({ ...restoreTarget(harness.directory), kind: "claude", sessionId: SESSION, unasked: true,
    readyLine: () => { asked += 1; return Promise.resolve(states.shift() ?? "ready"); } }, 0);
  // Busy, then ready before the clearing, and asked once more after it.
  assert.equal(asked, 3);
  assert.equal(harness.daemon.shellInputs.length, 0);
  assert.ok(!harness.log.includes("pane.read"));
  assert.deepEqual(harness.daemon.keys, [["pane.send_text", "\u001b[201~"], ["pane.send_keys", ["ctrl+c"]], ["pane.send_keys", ["ctrl+c"]]]);
  assert.ok(harness.log.indexOf("pane.send_text") < harness.log.indexOf("agent.start"), harness.log.join());
});

function promptBarrier(context: test.TestContext, harness: Awaited<ReturnType<typeof world>>,
  respond: (nonce: string, attempt: number, firstNonce: string) => string, write: ResumeDaemon["request"] = harness.daemon.request.bind(harness.daemon)) {
  const probes: string[] = [];
  let command = "";
  context.mock.method(harness.daemon, "request", async (...sent: Parameters<ResumeDaemon["request"]>) => {
    const [, method, params, , options] = sent;
    if (method === "pane.send_input" && String(params.text).startsWith(" printf ")) {
      assert.ok(!options?.deadline?.expired(), "probe write after clear deadline");
      command = String(params.text);
      const nonce = /^ printf \\\\n%s:%s\\\\n cairn-ready ([a-f0-9]{32})$/u.exec(command)?.[1] ?? assert.fail(command);
      assert.deepEqual(params.keys, ["Enter"]);
      probes.push(nonce);
      harness.daemon.keys.push(["probe", nonce]);
      options?.onAdmitted?.(0);
      return { type: "ok" };
    }
    if (method === "pane.read") {
      assert.equal(params.source, "recent_unwrapped");
      assert.ok(!options?.deadline?.expired(), "screen read after clear deadline");
      const nonce = probes.at(-1) ?? assert.fail("Read before probe");
      const answer = respond(nonce, probes.length, probes[0]!);
      if (answer !== "") harness.daemon.keys.push(["confirmed", nonce]);
      return { type: "pane_read", read: { text: `% ${command}\n%\n${answer}` } };
    }
    return await write(...sent);
  });
  return probes;
}

// Test contract corrected because: CAI-7932 clears the prompt before starting the CLI write deadline.
for (const [platform, timesOut] of [["darwin", false], ["linux", false], ["darwin", true]] as const) void test(
  `switch setup, CLI probe and launch on ${platform} ${timesOut ? "stop at the clear deadline" : "wait for the shell's nonce"}`, posixLane, async context => {
  const harness = await world(context, { platform, githubLane: true, ownLogins: true, trustWorkspace: true,
    codexHookTrust: () => Promise.resolve({ flags: [], message: "none", reviewNotNeeded: true as const }) });
  harness.daemon.cwd = harness.directory;
  harness.daemon.shellName = platform === "darwin" ? "zsh" : "bash";
  await recordLaunch(harness.path, "codex", undefined);
  const pendingInput: [string, unknown[]][] = [];
  const submitLine = (step: string) => { pendingInput.push([step, harness.daemon.keys.splice(0)]); };
  harness.daemon.runStart = () => { submitLine("launch"); return Promise.resolve(); };
  harness.daemon.runShellSetup = async text => {
    submitLine("GitHub setup");
    const ready = /'([^']+\/ready)'/u.exec(text)?.[1] ?? assert.fail("Missing shell setup receipt");
    await writeFile(ready, "");
  };
  const request = harness.daemon.request.bind(harness.daemon);
  const probes = promptBarrier(context, harness, nonce => `cairn-ready:${nonce}\n`, async (...sent) => {
    const [, method, params, , options] = sent;
    if (method !== "pane.send_input" || !String(params.text).includes("cairn-command-")) return await request(...sent);
    await options?.beforeWrite?.();
    assert.ok(!options?.deadline?.expired(), "CLI probe write deadline expired during prompt clearing");
    options?.onAdmitted?.(0);
    submitLine("CLI probe");
    const output = /'([^']+\/cairn-command-[^'/]+\/path)'/u.exec(String(params.text))?.[1] ?? assert.fail("Missing CLI probe output");
    await writeFile(output, ["file", process.execPath, harness.directory, harness.directory, harness.directory, "/bin", "", "", "", ""].join("\0"));
    return { type: "ok" };
  });
  const resumed = harness.resume({ ...restoreTarget(harness.directory), agentRole: "orchestrator", unasked: true,
    readyLine: () => {
      if (pendingInput.length === 1 && harness.daemon.keys.length === 0) harness.clock.advance(timesOut ? 40_000 : 2_100);
      return Promise.resolve("ready");
    } }, 0);
  if (timesOut) {
    await assert.rejects(resumed, { code: "source-held" });
    assert.deepEqual(pendingInput.map(([step]) => step), ["GitHub setup"]);
    assert.equal(probes.length, 1);
    assert.deepEqual(harness.daemon.keys, []);
    return;
  }
  await resumed;
  assert.equal(new Set(probes).size, 3);
  assert.deepEqual(pendingInput, ["GitHub setup", "CLI probe", "launch"].map((step, index) =>
    [step, [["pane.send_text", "\u001b[201~"], ["pane.send_keys", ["ctrl+c"]], ["probe", probes[index]], ["confirmed", probes[index]]]]));
  assert.deepEqual(harness.daemon.keys, []);
});

for (const confirms of [true, false]) void test(`a macOS switch ${confirms ? "retries a lost nonce without pressing Ctrl+C again" : "refuses an echoed probe and spoofed prompt"}`, async context => {
  const harness = await world(context, { platform: "darwin", gatewayMember: "configured", trustWorkspace: true });
  harness.daemon.cwd = harness.directory;
  await recordLaunch(harness.path, "claude", undefined);
  context.mock.method(harness.executor as unknown as { waitForLaunchPoll(): Promise<void> }, "waitForLaunchPoll", () => {
    harness.clock.advance(500);
    return Promise.resolve();
  });
  const probes = promptBarrier(context, harness, (nonce, attempt) => confirms && attempt === 2 ? `cairn-ready:${nonce}\n` : "");
  const resumed = harness.resume({ ...restoreTarget(harness.directory), kind: "claude", sessionId: SESSION, unasked: true,
    readyLine: () => Promise.resolve("ready") }, 0);
  if (confirms) {
    await resumed;
    assert.equal(harness.daemon.starts.length, 1);
    assert.equal(probes.length, 2);
  } else {
    await assert.rejects(resumed, { code: "source-held" });
    assert.deepEqual(harness.daemon.starts, []);
    assert.ok(probes.length > 1);
  }
  assert.equal(new Set(probes).size, probes.length);
  assert.deepEqual(harness.daemon.keys.filter(key => Array.isArray(key) && key[0] === "pane.send_keys"),
    [["pane.send_keys", ["ctrl+c"]]]);
});

for (const scenario of ["earlier nonce", "busy after nonce", "initial read expires"] as const) {
  void test(`a POSIX switch handles ${scenario} before typing the next command`, async context => {
    const harness = await world(context, { platform: "linux", gatewayMember: "configured", trustWorkspace: true });
    harness.daemon.cwd = harness.directory;
    await recordLaunch(harness.path, "claude", undefined);
    let confirmed = false;
    context.mock.method(harness.executor as unknown as { waitForLaunchPoll(): Promise<void> }, "waitForLaunchPoll", () => {
      harness.clock.advance(500);
      return Promise.resolve();
    });
    const probes = promptBarrier(context, harness, (nonce, attempt, firstNonce) => {
      if (scenario === "earlier nonce") return attempt >= 2 ? `cairn-ready:${firstNonce}\n` : "";
      confirmed = true;
      return `cairn-ready:${nonce}\n`;
    });
    const resumed = harness.resume({ ...restoreTarget(harness.directory), kind: "claude", sessionId: SESSION, unasked: true,
      readyLine: () => {
        if (scenario === "initial read expires") harness.clock.advance(40_000);
        return Promise.resolve(scenario === "busy after nonce" && confirmed ? "busy" : "ready");
      } }, 0);
    if (scenario === "earlier nonce") {
      await resumed;
      assert.equal(probes.length, 2);
      assert.equal(harness.daemon.starts.length, 1);
    } else {
      await assert.rejects(resumed, { code: "source-held" });
      assert.deepEqual(harness.daemon.starts, []);
      if (scenario === "initial read expires") assert.deepEqual(harness.daemon.keys, []);
      else assert.equal(probes.length, 1);
    }
  });
}

for (const scenario of ["slow prompt", "clear timeout", "conversation held"] as const) {
  void test(`a POSIX Gemini marked launch handles ${scenario} before opening its write`, async context => {
    const harness = await world(context, { platform: "darwin", gatewayMember: "missing", geminiGateway: true, trustWorkspace: true });
    harness.daemon.cwd = harness.directory;
    let launchWrites = 0;
    let launchRequests = 0;
    const request = harness.daemon.request.bind(harness.daemon);
    const probes = promptBarrier(context, harness, nonce => `cairn-ready:${nonce}\n`, async (...sent) => {
      const [, method, params, , options] = sent;
      if (method !== "pane.send_input" || params.text !== "fixture Gemini launcher") return await request(...sent);
      launchRequests += 1;
      await options?.beforeWrite?.();
      assert.ok(!options?.deadline?.expired(), "marked launch write deadline expired during prompt clearing");
      launchWrites += 1;
      return { type: "ok" };
    });
    const executor = harness.executor as unknown as {
      writeAgentStart(...args: unknown[]): Promise<unknown>;
      submitMarkedLaunch(...args: unknown[]): Promise<void>;
      readLaunchProcessClockMs(): Promise<number>;
    };
    context.mock.method(executor, "readLaunchProcessClockMs", () => Promise.resolve(1));
    context.mock.method(executor, "writeAgentStart", async (entry: unknown, action: unknown) => {
      const receipt = { result: { paneId: "w1:p1", agentId: "term-w1:p1" } };
      await executor.submitMarkedLaunch(entry, action, { kind: "gemini", command: "fixture Gemini launcher", durable: false, marker: {} },
        receipt, undefined, false, () => undefined);
      return { result: { agent: { pane_id: "w1:p1", terminal_id: "term-w1:p1" } }, unmarked: false };
    });
    const resumed = harness.resume({ ...restoreTarget(harness.directory), kind: "gemini", sessionId: SESSION,
      stillFree: () => Promise.resolve(scenario !== "conversation held"),
      readyLine: () => {
        harness.clock.advance(scenario === "clear timeout" ? 40_000 : 2_100);
        return Promise.resolve("ready");
      } }, 0);
    if (scenario === "slow prompt") {
      await resumed;
      assert.equal(launchWrites, 1);
      assert.equal(probes.length, 1);
    } else {
      await assert.rejects(resumed, { code: "source-held" });
      assert.equal(launchRequests, 0);
      assert.equal(launchWrites, 0);
      assert.deepEqual(probes, []);
      assert.deepEqual(harness.daemon.keys, []);
    }
  });
}

void test("an ordinary Claude, Codex or Gemini restore sends the requests main sends, and nothing to clear a line", async (context) => {
  const claude = ["pane.get", "find", "agent.list", "pane.get", "relaunch", "trust", "agent.start", "pane.get", "pane.report_agent_session", "pane.get"];
  const codex = ["pane.get", "find", "agent.list", "pane.get", "record", "trust", "pane.get", "agent.start", "pane.get", "pane.report_agent_session",
    "pane.get"];
  const gemini = ["pane.get", "find", "agent.list", "pane.get", "record", "trust", "agent.start", "pane.get", "pane.report_agent_session", "pane.get"];
  // With the lane's GitHub setup line, which the shell is read for before and after.
  const setUp = ["pane.get", "find", "agent.list", "pane.get", "record", "trust", "pane.process_info", "pane.send_input", "pane.get", "pane.get",
    "pane.process_info", "pane.process_info", "pane.get", "agent.start", "pane.get", "pane.report_agent_session", "pane.get"];
  for (const [kind, setup, expected] of [["claude", false, claude], ["codex", false, codex], ["gemini", false, gemini], ["codex", true, setUp]] as const) {
    const harness = await world(context, { gatewayMember: kind === "gemini" ? "missing" : "configured", trustWorkspace: true,
      ...(kind === "gemini" ? { geminiGateway: true } : {}), ...(setup ? { githubLane: true } : {}),
      codexHookTrust: () => Promise.resolve({ flags: [], message: "none", reviewNotNeeded: true as const }) });
    harness.daemon.cwd = harness.directory;
    if (kind === "claude") await recordLaunch(harness.path, "claude", undefined);
    const reads = harness.executor as unknown as Record<"checkCodexVersion" | "resolvePaneExecutable" | "paneReadingTarget", () => Promise<unknown>>;
    const read = { executable: "codex", context: { cwd: harness.directory, environment: { CODEX_HOME: harness.directory } } };
    context.mock.method(reads, "checkCodexVersion", () => Promise.resolve(undefined));
    context.mock.method(reads, "resolvePaneExecutable", () => Promise.resolve(read));
    context.mock.method(reads, "paneReadingTarget", () => Promise.resolve(read));
    await harness.resume({ ...restoreTarget(harness.directory), kind, ...(kind === "codex" ? {} : { sessionId: SESSION }), unasked: true,
      ...(kind === "gemini" ? { stillFree: () => Promise.resolve(true) } : {}) }, 0);
    assert.deepEqual(harness.log, expected, kind);
    assert.deepEqual(harness.daemon.keys, [], kind);
  }
});

// Test contract corrected because: CAI-7932 waits for the POSIX nonce within the shared shell deadline.
void test("a busy shell before a switch's line is waited for as long as the start has time", async (context) => {
  for (const [readyAfterMs, over, starts] of [[12_000, "ready", 1], [Infinity, "ready", 0], [0, "refused", 0]] as const) {
    const harness = await world(context, { platform: "linux", gatewayMember: "configured", trustWorkspace: true });
    harness.daemon.cwd = harness.directory;
    await recordLaunch(harness.path, "claude", undefined);
    promptBarrier(context, harness, nonce => `cairn-ready:${nonce}\n`);
    let waitedMs = 0;
    context.mock.method(harness.executor as unknown as { waitForLaunchPoll(): Promise<void> }, "waitForLaunchPoll", () => {
      waitedMs += 1_000;
      harness.clock.advance(1_000);
      return Promise.resolve();
    });
    const resumed = harness.resume({ ...restoreTarget(harness.directory), kind: "claude", sessionId: SESSION, unasked: true,
      readyLine: () => Promise.resolve(waitedMs >= readyAfterMs ? over : "busy") }, 0);
    if (starts === 1) await resumed;
    else await assert.rejects(resumed, LocalResumeRefusal);
    assert.deepEqual([harness.daemon.starts.length, harness.daemon.keys.length > 0], [starts, starts === 1], `${readyAfterMs} ${over}`);
    // Busy for good ends inside the start's time, with the agent's own share left; a refusal ends at once.
    if (starts === 0) assert.ok(over === "refused" ? waitedMs === 0 : waitedMs > 12_000 && waitedMs <= 40_000, String(waitedMs));
  }
});

void test("a switch's resume knows its folder in a Windows pane that names it with a closing backslash", { skip: process.platform !== "win32" }, async (context) => {
  for (const [readyLine, starts] of [[() => Promise.resolve("ready" as const), 1], [undefined, 0]] as const) {
    const harness = await world(context, { gatewayMember: "configured", trustWorkspace: true });
    harness.daemon.cwd = `${harness.directory}\\`;
    await recordLaunch(harness.path, "claude", undefined);
    const resumed = harness.resume({ ...restoreTarget(harness.directory), kind: "claude", sessionId: SESSION, unasked: true,
      ...(readyLine === undefined ? {} : { readyLine }) }, 0);
    if (starts === 1) await resumed;
    else await assert.rejects(resumed, LocalResumeRefusal);
    assert.equal(harness.daemon.starts.length, starts, String(starts));
  }
});

void test("a muse resume is refused while the terminal of its record lists a Muse with no conversation yet", async (t) => {
  const harness = await world(t, { platform: "darwin", museProof: { held: () => Promise.resolve(false), paneRuns: () => Promise.resolve(false) } });
  await recordAgentIdentity(harness.path, keptIdentity("muse", { launchPaneId: "w9:p1", launchTerminalId: "term-old",
    launchId: KEPT_ID, launchedAtMs: 1 }), []);
  harness.daemon.listed = [{ terminal_id: "term-old", pane_id: "w9:p1", agent: "muse" }];
  harness.receive(resumePayload("muse"));
  await harness.replied();
  assert.equal(harness.reply().reason?.code, "session-live");
  assert.equal(harness.daemon.starts.length, 0);
});

const otherAgy = (cwd: string) => ({ terminal_id: "term-other", pane_id: "w9:p1", agent: "agy", name: "gem-one", cwd }) as ListedAgent;

for (const [platform, folder, expected] of [
  ["win32", "/spawn/project", refused("May be open in gem-one.")],
  ["win32", "/spawn/other", undefined],
  ["linux", "/spawn/project", undefined],
] as const) void test(`a picked Gemini resume on ${platform} with an agy running in ${folder}`, posixLane, async context => {
  const harness = await world(context, { startAttempts: true, admitted: true, gatewayMember: "configured", platform });
  harness.receive({ label: "lane", workingDirectory: "/spawn/project", profile: null }, "create-1", "workspace.create");
  await harness.replied();
  harness.daemon.listed = [otherAgy(folder)];
  harness.receive(resumePayload("gemini"));
  await harness.replied(2);
  const reason = harness.reply(1).reason as Readonly<{ cause?: string }> | undefined;
  if (expected === undefined) assert.doesNotMatch(reason?.cause ?? "", /May be open/u);
  else assert.deepEqual([reason, harness.daemon.starts], [expected, []]);
});

void test("a Gemini permission switch in its own pane passes on Windows while another agy runs in the folder", posixLane, async context => {
  const harness = await world(context, { startAttempts: true, platform: "win32" });
  harness.daemon.listed = [otherAgy("/spawn/project")];
  harness.receive(resumePayload("gemini", { settingsFinal: true }));
  await harness.replied();
  assert.doesNotMatch((harness.reply().reason as Readonly<{ cause?: string }> | undefined)?.cause ?? "", /May be open/u);
});

void test("a Gemini agent comes back on Windows after a restart while another agy runs in its folder", async context => {
  const { harness, target } = await geminiUpgrade(context, () => Promise.resolve("seeded"));
  // Even in a pane this connector made and nothing was started in.
  harness.receive({ label: "lane", workingDirectory: target.cwd, profile: null }, "create-1", "workspace.create");
  await harness.replied();
  harness.daemon.listed = [otherAgy(target.cwd)];
  await harness.resume(target, 0);
  assert.equal(harness.daemon.starts.length, 1);
});

void test("a picked Gemini resume is refused when the agent list cannot be read", posixLane, async context => {
  const harness = await world(context, { startAttempts: true, admitted: true, gatewayMember: "configured", platform: "win32" });
  harness.receive({ label: "lane", workingDirectory: "/spawn/project", profile: null }, "create-1", "workspace.create");
  await harness.replied();
  harness.daemon.listed = "unreadable" as never;
  harness.receive(resumePayload("gemini"));
  await harness.replied(2);
  assert.equal(harness.reply(1).outcome === "ok", false);
  assert.equal(harness.log.includes("find") || harness.log.includes("gemini-open"), false, "refused before the conversation is looked up");
  assert.deepEqual(harness.daemon.starts, []);
});

void test("a restart for the role starts with it in the kept mode, and leaves a chosen default as it was", async (context) => {
  const harness = await world(context, { gatewayMember: "configured", trustWorkspace: true });
  await recordLaunch(harness.path, "claude", undefined, { defaultModeSession: SESSION, switch: { id: "switch-1", permissionMode: "default", state: "starting", sessionId: SESSION,
    forRole: true, keptMode: "accept-edits", process: { pid: 1, startedAtMs: 1 }, deadlineAtMs: 1,
    home: { paneId: "w1:p1", terminalId: "term-old", cwd: harness.directory } } });
  harness.daemon.cwd = harness.directory;
  await harness.resume({ ...claudeResumeTarget(harness.directory), switchId: "switch-1", permissionMode: "default",
    agentRole: "orchestrator", keptMode: "accept-edits" }, 0);
  const started = JSON.stringify(harness.daemon.starts);
  assert.match(started, /"--permission-mode","acceptEdits"/u);
  assert.equal((await harness.records())[0]?.launchSettings?.startedRole, "orchestrator");
  await completeAgentSwitch(harness.path, "switch-1", { paneId: "w1:p1", terminalId: "term-old", process: { pid: 2, startedAtMs: 2 } });
  const stored = await readAgentIdentities(harness.path);
  assert.deepEqual(stored.kind === "ok" && stored.records.map((entry) => [entry.switch, entry.defaultModeSession]), [[undefined, SESSION]]);
});

void test("a Codex resumed for a new role is recorded as started with that role", async (context) => {
  const harness = await world(context, { gatewayMember: "configured", trustWorkspace: true,
    codexHookTrust: () => Promise.resolve({ flags: [], message: "none", reviewNotNeeded: true as const }) });
  harness.daemon.cwd = harness.directory;
  const reads = harness.executor as unknown as Record<"checkCodexVersion" | "resolvePaneExecutable" | "paneReadingTarget", () => Promise<unknown>>;
  const read = { executable: "codex", context: { cwd: harness.directory, environment: { CODEX_HOME: harness.directory } } };
  context.mock.method(reads, "checkCodexVersion", () => Promise.resolve(undefined));
  context.mock.method(reads, "resolvePaneExecutable", () => Promise.resolve(read));
  context.mock.method(reads, "paneReadingTarget", () => Promise.resolve(read));
  await harness.resume({ ...restoreTarget(harness.directory), unasked: true, agentRole: "orchestrator" }, 0);
  assert.equal((await harness.records())[0]?.launchSettings?.startedRole, "orchestrator");
});

async function museRestartWorld(context: test.TestContext, options: Parameters<typeof world>[1] = {}, mode: "bypass" | "default" | "unread" | "empty" | "missing" = "default") {
  const harness = await world(context, { githubLane: true, platform: "darwin", trustWorkspace: true,
    museProof: { held: () => Promise.resolve(false), paneRuns: () => Promise.resolve(false), back: () => Promise.resolve(SESSION) },
    ...options });
  harness.daemon.cwd = harness.directory;
  await recordAgentIdentity(harness.path, keptIdentity("muse", { launchId: "previous-launch", launchTerminalId: "old-pane",
    launchPaneId: "w1:p1", permissionMode: "bypass", launchSettings: { permissionMode: "bypass" } }), []);
  if (mode !== "missing") {
    const logs = join(harness.directory, "muse", "sessions", "2026", "12", "29", SESSION);
    await mkdir(logs, { recursive: true });
    const snapshot = mode === "unread" ? {} : { filesystem: { mode: mode === "bypass" ? "unrestricted" : "managed" },
      approval: mode === "bypass" ? "allow_all" : "on_request" };
    await writeFile(join(logs, "session.jsonl"), JSON.stringify(mode === "empty" ? { payload_type: "runtime.session.metadata" }
      : { payload_type: "runtime.session.permission_profile_committed", payload: { resolved_snapshot: snapshot } }) + "\n");
  }
  return { harness, target: { ...restoreTarget(harness.directory), kind: "muse", sessionId: SESSION, unasked: true } as const };
}

void test("Windows Muse local resume ignores an injected macOS proof reader", async context => {
  const { harness, target } = await museRestartWorld(context, { platform: "win32" });
  await assert.rejects(() => harness.resume(target, 0), /Muse pane resume is unavailable on this machine/u);
  assert.deepEqual(harness.daemon.starts, []);
});

void test("Windows Muse agent.start refuses a saved resume before reading or writing the launch", async context => {
  const { harness } = await museRestartWorld(context, { platform: "win32" });
  const before = await harness.records();
  harness.receive(startPayload("muse", { name: "resume-muse", workingDirectory: harness.directory, resumeSessionId: SESSION }));
  await until(() => harness.frames.length > 0 || harness.finds.length > 0, "a refusal or a conversation lookup");
  assert.deepEqual(harness.finds, []);
  assert.deepEqual(harness.reply().reason, { code: "unsupported-action", cause: "Could not check whether that Muse conversation is running" });
  assert.deepEqual(harness.daemon.starts, []);
  assert.deepEqual(await harness.records(), before);
});

void test("Muse pane resume records the committed permission mode and sends yolo only for explicit bypass", async context => {
  for (const [mode, allowBypass, permissionMode, duringUpgrade, yolo] of [
    ["default", false, undefined, true, false],
    ["bypass", true, undefined, false, false],
    ["default", true, "bypass", false, true],
  ] as const) {
    const { harness, target } = await museRestartWorld(context, { allowBypass }, mode);
    assert.equal(await harness.resume({ ...target, ...(duringUpgrade ? { duringUpgrade: true } : {}),
      ...(permissionMode === undefined ? {} : { permissionMode }) }, 0), undefined);
    assert.equal(harness.daemon.starts.length, 1);
    const start = harness.daemon.starts[0]!;
    assert.equal(start.name, target.name);
    const args = start.args as readonly string[];
    assert.deepEqual(args.slice(0, 2), ["resume", SESSION]);
    assert.equal(args.includes("--yolo"), yolo);
    const effective = permissionMode ?? mode;
    const [saved] = await harness.records();
    assert.equal(saved?.permissionMode, effective === "bypass" ? "bypass" : undefined);
    assert.equal(saved?.launchSettings?.permissionMode, effective);
    assert.deepEqual(harness.daemon.sessionReports, []);
  }
});

void test("Muse pane resume refuses unsafe or unproved modes before typing", async context => {
  for (const [mode, permissionMode, allowBypass, reason] of [
    ["bypass", undefined, false, "bypass-not-allowed"],
    ["bypass", "default", true, "launch-precondition-failed"],
    ["missing", undefined, true, "session-not-found"],
    ["unread", undefined, true, "launch-precondition-failed"],
    ["empty", undefined, true, "launch-precondition-failed"],
  ] as const) {
    const { harness, target } = await museRestartWorld(context, { allowBypass }, mode);
    await assert.rejects(harness.resume({ ...target, ...(permissionMode === undefined ? {} : { permissionMode }) }, 0),
      { code: reason, unwritten: true });
    assert.deepEqual(harness.daemon.starts, []);
    assert.deepEqual(harness.daemon.shellInputs, []);
  }
});

void test("Muse unasked resume needs trust inside the spawn root and waits on outside or home folders", async context => {
  for (const placement of ["inside", "outside", "home"]) {
    const { harness, target } = await museRestartWorld(context, {
      seedTrust: ({ workingDirectory, kind }) => checkRunTrust({ workingDirectory, kind,
        spawnRoot: join(harness.directory, "root"), homeDirectory: join(harness.directory, "home") }),
    });
    const cwd = join(harness.directory, placement === "inside" ? "root/lane" : placement);
    await Promise.all([mkdir(cwd, { recursive: true }), mkdir(join(harness.directory, "root"), { recursive: true }),
      mkdir(join(harness.directory, "home"), { recursive: true })]);
    harness.daemon.cwd = cwd;
    const outcome = harness.resume({ ...target, cwd }, 0);
    if (placement === "inside") {
      await outcome;
      assert.ok((harness.daemon.starts[0]?.args as readonly string[]).includes("--trust-workspace"));
    } else {
      await assert.rejects(outcome, { asks: true, unwritten: true });
      assert.deepEqual(harness.daemon.starts, []);
      assert.deepEqual(harness.daemon.shellInputs, []);
    }
  }
});

void test("Muse pane resume stays unconfirmed after a written start without a held-file proof",
  { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async context => {
  const watched = Promise.withResolvers<number>();
  const { harness, target } = await museRestartWorld(context, { museProof: { held: () => Promise.resolve(false),
    paneRuns: () => Promise.resolve(false), back: (_info, _endpoint, budget) => {
      watched.resolve(budget);
      return new Promise(() => undefined);
    } } });
  harness.daemon.runStart = () => { harness.clock.advance(0.5); return Promise.resolve(); };
  const outcome = harness.resume(target, 0);
  const budget = await watched.promise;
  harness.passDeadline();
  await assert.rejects(outcome, /Session resume is unconfirmed/u);
  assert.ok(Number.isInteger(budget));
  assert.equal(harness.daemon.starts.length, 1);
  assert.deepEqual(harness.daemon.sessionReports, []);
});

void test("Muse reads the conversation again just before the agent write", async context => {
  let held: boolean | undefined = false;
  const { harness, target } = await museRestartWorld(context, { museProof: { held: () => Promise.resolve(held),
    paneRuns: () => Promise.resolve(false), back: () => Promise.resolve(SESSION) } });
  harness.daemon.beforeShellSetup = () => { held = undefined; };
  await assert.rejects(harness.resume(target, 0), /Could not check whether that Muse conversation is running/u);
  assert.deepEqual(harness.daemon.starts, []);
});

void test("Muse local resume parses normally and refuses before touching the pane without a reader", async context => {
  const harness = await world(context, { platform: "win32" });
  const target = parseLocalResume({ ...restoreTarget(harness.directory), kind: "muse", sessionId: SESSION });
  assert.equal(target?.kind, "muse");
  assert.ok(target);
  await assert.rejects(harness.resume(target, 0), { code: "reader-unavailable", unwritten: true });
  assert.deepEqual(harness.log, []);
});

void test("Muse pane resume refuses a missing or unverified gateway route before typing", async context => {
  for (const museRoute of ["absent", "unverified"] as const) {
    const { harness, target } = await museRestartWorld(context, { museRoute, ownLogins: true });
    await assert.rejects(harness.resume(target, 0), { message: "Gateway route missing.", unwritten: true });
    assert.deepEqual(harness.daemon.starts, []);
    assert.deepEqual(harness.daemon.shellInputs, []);
  }
});

void test("Muse refuses a permission mode change just before the agent write", async context => {
  for (const [before, after, allowBypass, refusal] of [
    ["default", "bypass", false, "bypass-not-allowed"],
    ["bypass", "default", true, "busy"],
  ] as const) {
    const { harness, target } = await museRestartWorld(context, { allowBypass }, before);
    const saved = await harness.records();
    harness.daemon.beforeShellSetup = async () => {
      const bypass = after === "bypass";
      await writeFile(join(harness.directory, "muse", "sessions", "2026", "12", "29", SESSION, "session.jsonl"),
        JSON.stringify({ payload_type: "runtime.session.permission_profile_committed", payload: { resolved_snapshot: {
          filesystem: { mode: bypass ? "unrestricted" : "managed" }, approval: bypass ? "allow_all" : "on_request",
        } } }) + "\n", { flag: "a" });
    };
    await assert.rejects(harness.resume(target, 0), { code: refusal, unwritten: true });
    assert.equal(harness.daemon.starts.length, 0);
    assert.deepEqual(await harness.records(), saved);
  }
});

void test("an explicit saved Muse switch from bypass launches Ask me", async context => {
  const { harness, target } = await museRestartWorld(context, { allowBypass: true }, "bypass");
  const [owner] = await harness.records();
  assert.ok(owner);
  await saveAgentSwitch(harness.path, { ...owner, switch: { id: "switch-ask-me", permissionMode: "default", state: "starting",
    process: { pid: 1, startedAtMs: 1 }, home: { paneId: target.paneId, terminalId: target.terminalId, cwd: target.cwd },
    sessionId: target.sessionId, deadlineAtMs: 10_000 } });
  await harness.resume({ ...target, switchId: "switch-ask-me", permissionMode: "default" }, 0);
  const args = harness.daemon.starts[0]?.args as readonly string[];
  assert.deepEqual(args.slice(args.indexOf("--permission-profile"), args.indexOf("--permission-profile") + 2),
    ["--permission-profile", ":ask-me"]);
  assert.equal(args.includes("--yolo"), false);
});

void test("Muse end preflight refuses an unverified route, missing trust or another holder before signalling", async context => {
  const proof = { held: () => Promise.resolve(true), paneRuns: () => Promise.resolve(true), back: () => Promise.resolve(SESSION) };
  for (const [options, words] of [
    [{ museRoute: "unverified" }, AGENT_SWITCH_REFUSALS.signIn],
    [{ trustWorkspace: "outside-spawn-root" }, "Muse workspace trust unconfirmed"],
    [{ museProof: { ...proof, back: () => Promise.resolve(false as const) } }, AGENT_SWITCH_REFUSALS.processChanged],
  ] as const) {
    const { harness, target } = await museRestartWorld(context, { allowBypass: true, museProof: proof, ...options,
      switchReader: new AgentProcessReader({ readProcessInfo: () => Promise.resolve(undefined), readStartedAtMs: () => Promise.resolve(1) }),
      readGithubWithoutRepository: () => Promise.resolve("machine") });
    const [owner] = await harness.records();
    assert.ok(owner);
    const saved = { id: "switch-muse-preflight", permissionMode: "bypass", state: "waiting", sessionId: SESSION,
      process: { pid: 17, startedAtMs: 1 }, deadlineAtMs: Date.now() + 60_000,
      home: { paneId: target.paneId, terminalId: target.terminalId, cwd: target.cwd } } as const;
    await saveAgentSwitch(harness.path, { ...owner, lastName: target.name, switch: saved });
    harness.receive({ step: "end", switchId: saved.id }, "muse-end", "agent.switch" as never);
    await harness.replied();
    assert.equal(harness.reply().outcome, "refused");
    assert.ok(JSON.stringify(harness.reply().reason).includes(words), JSON.stringify(harness.reply()));
    assert.equal((await harness.records())[0]?.switch?.endSentAtMs, undefined);
    assert.deepEqual(harness.daemon.keys, []);
  }
});

void test("Codex resume sends the saved speed with the same conversation, model, effort and bypass", async (context) => {
  for (const [speed, value] of [["priority", "fast"], ["default", "default"]] as const) {
    const harness = await world(context, { allowBypass: true });
    await recordAgentIdentity(harness.path, keptIdentity("codex", { permissionMode: "bypass",
      launchSettings: { permissionMode: "bypass", model: "gpt-6.2-sol", effort: "high", codexSpeed: speed } }), []);
    harness.receive(resumePayload("codex", { permissionMode: "bypass" }));
    await harness.replied();
    assert.equal(harness.reply().outcome, "ok", JSON.stringify(harness.reply()));
    const args = harness.daemon.starts[0]?.args as string[];
    assert.deepEqual(args.slice(0, 2), ["resume", THREAD]);
    assert.equal(args[args.indexOf("-m") + 1], "gpt-6.2-sol");
    assert.ok(args.includes("model_reasoning_effort=high"));
    assert.ok(args.includes("--dangerously-bypass-approvals-and-sandbox"));
    assert.deepEqual(args.filter(argument => argument.startsWith("service_tier=")), [`service_tier=${value}`]);
    assert.equal((await harness.records())[0]?.launchSettings?.codexSpeed, speed);
  }
});

void test("a Codex speed restart on its own login ignores the configured Claude route", async (context) => {
  const harness = await world(context, { ownLogins: true, trustWorkspace: true,
    codexHookTrust: () => Promise.resolve({ flags: [], message: "none", reviewNotNeeded: true as const }),
    switchRoute: (kind?: string) => ({ managed: undefined, current: kind === "codex"
      ? { route: "none" } : { route: "configured", label: "Claude route" } }) });
  harness.daemon.cwd = harness.directory;
  const reads = harness.executor as unknown as Record<"checkCodexVersion" | "resolvePaneExecutable" | "paneReadingTarget", () => Promise<unknown>>;
  const read = { executable: "codex", context: { cwd: harness.directory, environment: { CODEX_HOME: harness.directory } } };
  context.mock.method(reads, "checkCodexVersion", () => Promise.resolve(undefined));
  context.mock.method(reads, "resolvePaneExecutable", () => Promise.resolve(read));
  context.mock.method(reads, "paneReadingTarget", () => Promise.resolve(read));
  await harness.resume({ ...restoreTarget(harness.directory), unasked: true, ownLogin: true, codexSpeed: "priority" }, 0);
  assert.ok((harness.daemon.starts[0]?.args as string[]).includes("service_tier=fast"));
});

void test("a later Codex speed change takes precedence over the saved launch", async (context) => {
  const harness = await world(context, { sessionSettings: () => Promise.resolve({ codexSpeed: "default" } as const) });
  await recordAgentIdentity(harness.path, keptIdentity("codex", { launchedAtMs: 1,
    launchSettings: { permissionMode: "default", codexSpeed: "priority" } }), []);
  harness.receive(resumePayload("codex"));
  await harness.replied();
  assert.equal(harness.reply().outcome, "ok", JSON.stringify(harness.reply()));
  const args = harness.daemon.starts[0]?.args as string[];
  assert.deepEqual(args.filter(argument => argument.startsWith("service_tier=")), ["service_tier=default"]);
});

void test("the daemon admission guard holds an automatic resume and leaves a manual resume available", posixLane, async context => {
  for (const mode of ["held", "manual", "unreadable"] as const) {
    const unasked = mode !== "manual";
    const harness = await world(context, { gatewayMember: "configured", trustWorkspace: true,
      codexHookTrust: () => Promise.resolve({ flags: [], message: "none", reviewNotNeeded: true as const }) });
    harness.daemon.cwd = harness.directory;
    context.mock.method(harness.executor as unknown as { resolvePaneExecutable(): Promise<unknown> }, "resolvePaneExecutable", () =>
      Promise.resolve({ executable: "/opt/codex", context: { cwd: harness.directory, environment: { CODEX_HOME: harness.directory } } }));
    const target = restoreTarget(harness.directory);
    await recordAgentIdentity(harness.path, keptIdentity("codex", { ...previousPane, lastBoundTerminalId: "term-old",
      ...(mode === "unreadable" ? {} : { harnessEnd: { id: "e14eeab5-9695-4dd0-be8f-5c7a7ed24d02", markedAtMs: 1, phase: "pending", children: null,
        target: { paneId: "w0:p1", terminalId: "term-old", sessionId: target.sessionId, process: { pid: 10, startedAtMs: 100 } } } }) }), []);
    const request = harness.daemon.request.bind(harness.daemon);
    context.mock.method(harness.daemon, "request", async (...args: Parameters<typeof request>) => {
      if (args[1] === "agent.start" || args[1] === "pane.send_input") {
        const original = mode === "unreadable" ? await readFile(harness.path) : undefined;
        if (original !== undefined) await writeFile(harness.path, "{");
        const verdict = args[4]?.admission?.admit();
        if (original !== undefined) await writeFile(harness.path, original);
        if (verdict !== undefined && verdict.kind !== "ok") {
          throw new HerdrDaemonClientError("admission-refused", "fixture admission refused", undefined, verdict);
        }
      }
      return await request(...args);
    });
    const tried = harness.resume({ ...target, ...(unasked ? { unasked: true as const } : {}) }, 0);
    if (unasked) await assert.rejects(tried, (error: unknown) => error instanceof LocalResumeRefusal && error.code === "source-held");
    else await tried;
    assert.equal(harness.daemon.starts.length, unasked ? 0 : 1, harness.diagnostics.join("\n"));
  }
});

void test("returning to a previous Gemini model skips the gateway model list", async (context) => {
  const harness = await world(context, { trustWorkspace: true });
  harness.daemon.cwd = harness.directory;
  const routes = harness.executor as unknown as Record<"checkStartRoute" | "asksGeminiGateway", () => unknown>;
  context.mock.method(routes, "checkStartRoute", () => Promise.resolve({ accepted: true, flags: [],
    managedRoute: { label: "Gemini gateway", revision: "fixture" } }));
  context.mock.method(routes, "asksGeminiGateway", () => true);
  const target = { ...restoreTarget(harness.directory), kind: "gemini", sessionId: SESSION, switchId: "switch-1",
    launch: { model: "gemini-previous", effort: null }, unasked: true, stillFree: () => Promise.resolve(true) } as const;
  await assert.rejects(harness.resume(target, 0), /Gemini is not served by the gateway/u);
  await harness.resume({ ...target, returningModel: true }, 0);
  const args = harness.daemon.starts[0]?.args;
  assert.ok(Array.isArray(args) && args.includes("gemini-previous"));
});
