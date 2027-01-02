import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import { mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { createServer, IncomingMessage } from "node:http";
import { text } from "node:stream/consumers";
import { inspect, isDeepStrictEqual } from "node:util";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DIRECTOR_INBOX_SUFFIX, RESET_NEWS_SUFFIX } from "@cairn/contract/host-state-list";
import { Readable } from "node:stream";
import test, { after, type TestContext } from "node:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { APPROVE_REVIEW_ROUND, DEFAULT_LANE_MODEL_SETTINGS, defaultReviewModelSettings, REVIEW_MODEL_SETTINGS_UNSET, reviewModelSettingsAnswerSchema, REPORT_QUEUED_CAPABILITY, TRACKED_WORK_SLICES_CAPABILITY, LEASE_RENEW_CAPABILITY, JOIN_ANSWER_CAPABILITY, JOIN_REQUESTS_CAPABILITY, laneModelSettingsAnswerSchema, machineUpdateOutcome, PROTOCOL_VERSION_MAX, PROTOCOL_VERSION_MIN, SIDECAR_AUTH_SUBPROTOCOL, SIDECAR_HEALTHZ_PATH, SIDECAR_TOKEN_SUBPROTOCOL_PREFIX, type ClientMessage, type LiveFault, type ServerMessage, UPDATE_RUNNING_CLOSE } from "@cairn/contract";
import { CONNECTOR_CLOSE_REVOKED_CODE, CONNECTOR_PROTOCOL_VERSION, CONNECTOR_PROTOCOL_VERSION_MIN, PROVIDER_USAGE_VERSION, PROVIDER_USAGE_FRAME, decodeSocketText, decodeUsageSnapshot, LANE_MESSAGE_TYPES, LANE_PROFILE_SUBPROTOCOL, machineSubprotocols, serializeFrame, type ConnectorActionReplyFrame, type ConnectorActionRequestFrame, type HarnessReport, type RawAgentSnapshot } from "@cairn/contract/fleet";
import { configSchema, resolveConfigFilePath, resolveFleetStatePath, SecretValue, type CairnConfig } from "@cairn/contract/config";
import { roleGuideLine } from "@cairn/contract/guides";
import { shortHostname } from "@cairn/corpus-core/corpus-write-guard";
import { protectPrivateDirectory, withSharedPowerShell } from "@cairn/host-service";
import { TerminalRecord } from "../src/terminal-record.ts";
import { TrackedWorkStore, trackedWorkStorePath } from "../src/tracked-work-store.ts";
import { AgentMessageStore, type NewAgentMessage } from "../src/agent-message-store.ts";
import { SenderIdentityStore } from "../src/sender-identity.ts";
import WebSocket, { type RawData } from "ws";
import { composeSidecar } from "../src/compose.ts";
import { FeedConsumer } from "../src/feed/consumer.ts";
import { openAsks } from "../src/operator-asks.ts";
import { recordMoveOutcome, recordOpenMove } from "@cairn/contract/host-record";
import { LaneAutoClose } from "../src/router/lane-auto-close.ts";
import { gatewayHealthBinding } from "@cairn/connector";
import { fleetGatewayCaPath } from "../src/fleet-model-gateway.ts";
import { REPORT_HOLD_MS } from "../src/router/report-prompts.ts";
import { OCCUPIED_LINE_RETRY_MS } from "../src/input/index.ts";
import { runClientHello, type HelloResult } from "../src/handshake/hello.ts";
import { ACCESS_AUDIENCE_TAG, ACCESS_TEAM_DOMAIN, ALLOWED_ORIGIN, TEST_HANG_CEILING_MILLISECONDS, UNTRUSTED_ORIGIN, openLocalPage, openWebSocket, withTestDeadline } from "./helpers.mts";
import { CompositionFeedServer } from "./composition-daemon-server.mts";
import { openUplinkSocket, waitFor } from "./connector-uplink-harness.mts";
import { ManualSourceTimer } from "./support/manual-source-timer.mts";
import { ACCEPTED_GAP_NOTICE } from "../src/agent-profile.ts";

const LANE_NODE_ID = "lane-member";
const LANE_BUILD = "c".repeat(40);
const LANE_SECRET = "lane-member-secret-value";
const OTHER_NODE_ID = "other-member";
const OTHER_SECRET = "other-member-secret-value";
const SESSION_ID = "lane-target-session";
const PANE_ID = "lane-target-pane";
const PROFILE_TOKEN = "fixture-host-control-token";
const OPERATOR_EMAIL = "operator@example.invalid";

type World = Readonly<{
  config: CairnConfig;
  sidecar: Awaited<ReturnType<typeof composeSidecar>>;
  uplinkPort: number;
  control: WebSocket;
  openControl: (legId: string, listless?: boolean) => Promise<WebSocket>;
  acknowledgedFences: number[];
  heldFences: Array<{ fence: number; acknowledge: () => void }>;
  actionRequests: ConnectorActionRequestFrame[];
  register: (release: () => void | Promise<void>) => void;
  corpus: string;
  stateHome: string;
  assertion: (email: string, service?: boolean, expiry?: number) => Promise<string>;
}>;

function laneConfig(socketPath: string, statePath: string, laneCredential: string, otherCredential: string, usage?: true): CairnConfig {
  return configSchema.parse({
    ...(usage ? { modelRelay: { bindHost: "127.0.0.1", port: 8795, gatewayNodeId: OTHER_NODE_ID, balancers: ["claude"] } } : {}),
    sidecar: {
      bindHost: "127.0.0.1", port: 0, helloTimeoutMilliseconds: 2_000, allowedOrigins: ["https://127.0.0.1"], authToken: PROFILE_TOKEN,
      uplink: { initialTransitAllowanceMs: 0, maximumTransitAllowanceMs: 1, minimumActionBudgetMs: 1, lateReplyGraceMs: 1, maxPendingActions: 16 },
      fleet: {
        machines: [{ nodeId: LANE_NODE_ID, credentialPath: laneCredential }, { nodeId: OTHER_NODE_ID, credentialPath: otherCredential }],
        statePath,
        uplink: { bindHost: "127.0.0.1", port: 0 },
      },
    },
    daemon: { baseUrl: "http://127.0.0.1:4000", stateFeedUrl: daemonStateFeedUrl(socketPath), nodeId: "lane-host" },
    lease: { ttlMilliseconds: 10_000 },
    attach: { maxQueueBytes: 262_144, stalledSendTimeoutMilliseconds: 2_000, maxFrameRingBytes: 524_288, rebaselineTimeoutMilliseconds: 5_000 },
    input: { daemonCallDeadlineMilliseconds: TEST_HANG_CEILING_MILLISECONDS, maxReplyFrameBytes: 65_536, deliveryTimeoutMilliseconds: 2_000, pollIntervalMilliseconds: 10, observationLines: 40 },
    spawn: { startTimeoutMilliseconds: 60_000, readinessTimeoutMilliseconds: 30_000, daemonCallTimeoutMilliseconds: 10_000 },
    kill: { deadlineMilliseconds: 10_000, daemonCallTimeoutMilliseconds: 5_000 },
    feed: { heartbeatSilenceMilliseconds: 2_000, heartbeatIntervalMilliseconds: 1_000 },
    paths: { sessionRoot: "/sessions", corpusRoot: "/corpus" },
    tunnel: { name: "cairn" },
  });
}

function daemonSocketPath(root: string): string {
  return process.platform === "win32" ? `\\\\.\\pipe\\${basename(root)}` : join(root, "daemon.sock");
}

function daemonStateFeedUrl(socketPath: string): string {
  return process.platform === "win32" ? `unix:///${encodeURIComponent(socketPath.replaceAll("\\", "/").slice(1))}` : `unix://${socketPath}`;
}

function frameOf(data: RawData): Record<string, unknown> {
  return JSON.parse(decodeSocketText(data)) as Record<string, unknown>;
}

function agentList(status: string, extra?: readonly RawAgentSnapshot[], interactiveReady?: boolean, cairnId?: string): string {
  return serializeFrame({
    type: "connector.feed",
    event: {
      event: "agent.list",
      ...(extra === undefined ? {} : { fresh: true }),
      agents: [{
        terminal_id: "lane-target-terminal", agent_status: status, agent: "claude", name: "lane-target",
        agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: SESSION_ID },
        pane_id: PANE_ID, workspace_id: "lane-target-workspace",
        ...(interactiveReady === undefined ? {} : { interactive_ready: interactiveReady }),
        ...(extra === undefined ? {} : { role: "orchestrator" }),
        ...(cairnId === undefined ? {} : { cairn_agent_id: cairnId, cairn_agent_id_status: "bound" }),
      }, ...extra ?? []],
    },
  });
}

let privateParentFolder: Promise<string> | undefined;

/**
 * Protecting a folder starts PowerShell on Windows, so profile worlds share one protected parent and inherit its
 * entries; the product's private check accepts inherited entries from the allowed accounts.
 */
function privateParent(): Promise<string> {
  privateParentFolder ??= (async () => {
    const parent = await mkdtemp(join(tmpdir(), "cairn-compose-lane-private-"));
    await protectPrivateDirectory(parent);
    return parent;
  })();
  return privateParentFolder;
}

after(async () => {
  if (privateParentFolder !== undefined) await rm(await privateParentFolder, { recursive: true, force: true });
});

/** Makes the lane machine the fleet's gateway, in the config and in the record each hello acknowledgment reads. */
async function putGatewayOnLane(config: CairnConfig, root: string): Promise<void> {
  config.modelRelay = { ...config.modelRelay!, gatewayNodeId: LANE_NODE_ID };
  config.tunnel.relayHostname = "localhost";
  const cairnState = dirname(resolveFleetStatePath(undefined, { XDG_STATE_HOME: join(root, "state-home") }));
  await mkdir(cairnState, { recursive: true, mode: 0o700 });
  await writeFile(join(cairnState, "install-record.json"), JSON.stringify({ fleetModelGateway: "gateway" }));
}

/** What a host finds saved when it starts: lane attempts and messages between agents. */
async function saveStores(root: string, statePath: string, lanes: readonly (object | undefined)[] = [], messages?: readonly NewAgentMessage[]): Promise<void> {
  const savedLanes = lanes.filter(row => row !== undefined);
  if (savedLanes.length > 0) {
    await mkdir(join(root, "state"), { recursive: true });
    const database = new DatabaseSync(`${statePath}.lane-attempts.sqlite`);
    try {
      database.exec("CREATE TABLE lane_attempts (request_id TEXT PRIMARY KEY, state TEXT NOT NULL) STRICT");
      const insert = database.prepare("INSERT INTO lane_attempts VALUES (?, ?)");
      for (const row of savedLanes) insert.run((row as { id: string }).id, JSON.stringify(row));
    } finally { database.close(); }
  }
  if (messages === undefined) return;
  const store = new AgentMessageStore(`${statePath}.agent-messages.sqlite`);
  for (const message of messages) store.accept(message);
  store.close();
}

function seedTrackedItem(config: CairnConfig, statePath: string, enabled?: true): void {
  if (!enabled) return;
  config.sidecar.linear = { connections: {} };
  const opened = TrackedWorkStore.open(trackedWorkStorePath(statePath), { newItemId: () => "item-1" });
  if (opened.kind !== "opened") return;
  opened.store.register({ projectRef: { connectionId: "linear", externalId: "project-1" }, words: "Ship", tier: "now", doneCheck: { kind: "merged-prs" } });
  opened.store.close();
}

/** A composed host with the lane machine's connector attached and one idle agent whose input state is known. */
function configureResetProvider(config: CairnConfig, usage: true | undefined, provider: "codex" | "gemini" | "musecode" | undefined): void {
  if (provider === "gemini") config.modelRelay!.balancers = ["gemini"];
  else if (provider === "codex") config.sidecar.providerUsage = { codex: { mode: "explicit", nodeId: LANE_NODE_ID } };
  else if (usage) config.sidecar.providerUsage = { claude: { mode: "explicit", nodeId: LANE_NODE_ID } };
}

async function startWorld(context: TestContext, profile?: { separation?: () => Promise<"isolated" | "accepted-gap">; sharedAuthor?: true; usage?: true; gatewayOnLane?: true; movedFromGateway?: string; omitOperatorEmail?: true; allowedOrigins?: string[] },
  report?: {
    resetNewsIO?: NonNullable<Parameters<typeof composeSidecar>[1]>["resetNewsIO"];
    resetProvider?: "codex" | "gemini" | "musecode";
    geminiResetReading?: (includeAccountIds: boolean) => import("@cairn/contract").ProviderAccountsResult;
    museUsage?: () => boolean;
    reviewCheckpoint?: true;
    launchRoutes?: object;
    hostAgents?: readonly Record<string, unknown>[];
    noFirstList?: true;
    readsClaudeStatus?: true;
    resolvesFolders?: true;
    holdFence?: (legId: string, fence: number) => boolean;
    holdReply?: (request: ConnectorActionRequestFrame) => boolean;
    unsupportedClose?: true;
    timing?: Pick<NonNullable<Parameters<typeof composeSidecar>[1]>, "fenceReadinessClock" | "fenceReadinessTimer" | "drainTimer">;
    diagnostics?: string[];
    parentSet?: true;
    reportParentRole?: "lane" | "orchestrator";
    closesLanes?: true;
    screenOf?: (paneId: string) => string | undefined;
    interactiveReady?: boolean;
    terminalPane?: true;
    laneModelSettings?: true;
    savedLanes?: readonly (object | undefined)[];
    savedMessages?: readonly NewAgentMessage[];
    beforeCompose?: (statePath: string) => void;
    feedSources?: NonNullable<Parameters<typeof composeSidecar>[1]>["feedSources"];
    killTiming?: Partial<CairnConfig["kill"]>;
    minimumActionBudgetMs?: number;
    boundPrompt?: true;
    requireIdleComposer?: true;
    trackedItem?: true;
    terminals?: true;
    release?: Pick<NonNullable<Parameters<typeof composeSidecar>[1]>, "releaseBuild" | "bootstrapUrl">;
  }): Promise<World> {
  const releases: Array<() => void | Promise<void>> = [];
  const register = (release: () => void | Promise<void>): void => {
    releases.push(release);
  };
  context.after(async () => {
    for (const release of releases.reverse()) await release();
  });
  // The profile lock sits in this folder, and a Windows temp folder can grant other accounts access, so this folder inherits the protected parent's entries.
  const root = await mkdtemp(join(profile === undefined ? tmpdir() : await privateParent(), "cairn-compose-lane-"));
  register(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "credentials"), { recursive: true });
  const laneCredential = join(root, "credentials", "lane.json");
  const otherCredential = join(root, "credentials", "other.json");
  await writeFile(laneCredential, JSON.stringify({ nodeId: LANE_NODE_ID, secret: LANE_SECRET }), { mode: 0o600 });
  await writeFile(otherCredential, JSON.stringify({ nodeId: OTHER_NODE_ID, secret: OTHER_SECRET }), { mode: 0o600 });
  const socketPath = daemonSocketPath(root);
  const daemon = new CompositionFeedServer(socketPath, { agents: report?.hostAgents ?? [] });
  await daemon.ready();
  register(() => daemon.close());
  const config = laneConfig(socketPath, join(root, "state", "fleet-revocation.json"), laneCredential, otherCredential, profile?.usage);
  if (profile?.gatewayOnLane) await putGatewayOnLane(config, root);
  configureResetProvider(config, profile?.usage, report?.resetProvider);
  // A finished move the config has not caught up with: the host record already names the lane machine.
  if (profile?.movedFromGateway !== undefined) config.modelRelay = { ...config.modelRelay!, gatewayNodeId: profile.movedFromGateway };
  if (report?.killTiming !== undefined) Object.assign(config.kill, report.killTiming);
  if (report?.minimumActionBudgetMs !== undefined) config.sidecar.uplink.minimumActionBudgetMs = report.minimumActionBudgetMs;
  if (report?.terminalPane) {
    const record = new TerminalRecord({ path: `${config.sidecar.fleet!.statePath}.terminals.sqlite`, diagnostics: () => undefined });
    record.insertPending({ id: "seeded", nodeId: LANE_NODE_ID, folder: "/repo", label: "shell", openDeadline: 0 });
    record.markOpen("seeded", { workspaceId: "lane-target-workspace", paneId: PANE_ID, terminalId: "lane-target-terminal" });
    record.insertPending({ id: "removed", nodeId: "removed-member", folder: "/repo", label: "shell", openDeadline: 0 });
    record.close();
  }
  await saveStores(root, config.sidecar.fleet!.statePath, report?.savedLanes, report?.savedMessages);
  report?.beforeCompose?.(config.sidecar.fleet!.statePath);
  seedTrackedItem(config, config.sidecar.fleet!.statePath, report?.trackedItem);
  if (report?.reviewCheckpoint) config.input.daemonCallDeadlineMilliseconds = 2_000;
  if (profile?.sharedAuthor) config.daemon = { ...config.daemon, nodeId: LANE_NODE_ID };

  if (report?.release !== undefined) {
    // The host is the machine with the live connector.
    config.daemon = { ...config.daemon, nodeId: LANE_NODE_ID };
    config.sidecar = { ...config.sidecar, authToken: new SecretValue(PROFILE_TOKEN), allowedOrigins: [ALLOWED_ORIGIN] };
  }
  const corpus = join(root, "profile-corpus");
  const keys = profile === undefined ? undefined : await generateKeyPair("RS256", { extractable: true });
  const profileConfig = join(root, "corpus.json");
  if (keys !== undefined) {
    await mkdir(corpus);
    await writeFile(profileConfig, JSON.stringify({
      corpusHome: join(root, "corpus-home"), fetchIntervalMinutes: 5, freshnessWindowMinutes: 15,
      canonical: { host: shortHostname(), authoringRoot: corpus },
    }));
    config.corpus = { ...config.corpus, canonicalNodeId: config.daemon.nodeId, authoringRoot: corpus };
    config.sidecar = { ...config.sidecar, access: { teamDomain: ACCESS_TEAM_DOMAIN, audienceTag: ACCESS_AUDIENCE_TAG,
      ...(profile?.omitOperatorEmail ? {} : { operatorEmail: OPERATOR_EMAIL }) },
      authToken: new SecretValue(PROFILE_TOKEN), allowedOrigins: profile?.allowedOrigins ?? [ALLOWED_ORIGIN] };
    config.tunnel.browserHostname = new URL(ALLOWED_ORIGIN).hostname;
  }
  // Every case reads its state home from here, so a modelRelay case does not secure a folder under the real one.
  const stateHome = join(root, "state-home");
  if (profile?.movedFromGateway !== undefined) {
    const environment = { XDG_STATE_HOME: stateHome };
    const entry = await recordOpenMove({ role: "gateways", number: 2, machine: LANE_NODE_ID, previousMachine: profile.movedFromGateway, by: "operator", how: "button" }, environment);
    await recordMoveOutcome(entry, "started", environment);
    await recordMoveOutcome(entry, "done", environment);
  }
  const sidecar = await composeSidecar(config, { onDiagnostic: (message) => { report?.diagnostics?.push(String(message)); }, ...report?.timing, ...report?.release,
    stateEnvironment: { XDG_STATE_HOME: stateHome },
    feedSources: report?.feedSources,
    resetNewsIO: report?.resetNewsIO,
    ...(report?.laneModelSettings ? { laneTemplatesPath: join(root, "lane-templates.json") } : {}),
    ...(keys === undefined ? {} : {
    accessKeySet: createLocalJWKSet({ keys: [await exportJWK(keys.publicKey)] }),
    profileEnvironment: { ...process.env, AIDB_CORPUS_CONFIG: profileConfig, CAIRN_CORPUS_WRITE_LOCK_DB: join(root, "profile-lock.db") },
    ...(profile?.separation === undefined ? {} : { profileSeparation: profile.separation }),
  }) });
  register(() => sidecar.close());
  const uplink = sidecar.connectorUplink;
  if (uplink === undefined) throw new Error("the composed host has no uplink");
  const uplinkPort = uplink.address().port;
  const actionRequests: ConnectorActionRequestFrame[] = [];
  const heldFences: World["heldFences"] = [];
  const acknowledgedFences: number[] = [];
  const composer = await readFile(new URL("./fixtures/prompt/claude-windows-idle.txt", import.meta.url), "utf8");
  let gateClock = 0;
  let savedReview: Extract<ConnectorActionRequestFrame, { action: "review-round.write" }>["payload"]["receipt"] | undefined;
  function steppedReviewReply(request: ConnectorActionRequestFrame) {
    if (request.action !== "review-round.checkpoint" && request.action !== "review-round.write") return undefined;
    const started = gateClock;
    gateClock += 4_300;
    if (request.action === "review-round.write") {
      if (gateClock - started > request.budgetMs) return { state: "not-saved" };
      savedReview = request.payload.receipt;
      return { state: "unconfirmed" };
    }
    if (gateClock - started > request.budgetMs || "invalid" in request.payload) {
      return { refused: "gate-failed", detail: "Fake gate exceeded its budget" };
    }
    const { repository, pr, receipt } = request.payload;
    const matches = receipt !== undefined && receipt.askId === savedReview?.askId && receipt.answeredAt === savedReview.answeredAt;
    return { nodeId: LANE_NODE_ID, round: 2, checkpoint: 1, destinationDigest: "ab".repeat(32), scope: { repository, pr },
      ...(matches ? { receiptState: "saved" } : {}) };
  }
  const geminiReply = (request: ConnectorActionRequestFrame) => request.action === "balancer.accounts"
    ? report?.geminiResetReading?.("resetAccountIds" in request.payload && request.payload.resetAccountIds === true) : undefined;
  const geminiCapabilities = report?.geminiResetReading === undefined ? [] : ["balancer.accounts" as const];
  let paneText = "lane target baseline";
  const openControl = async (legId: string, listless = report?.noFirstList === true): Promise<WebSocket> => {
    const control = await openUplinkSocket(register, uplinkPort, machineSubprotocols(LANE_SECRET));
    let fenceRequested = false;
    control.on("message", (data: RawData) => {
      const frame = frameOf(data);
      if (frame.type === "connector.fence" && typeof frame.fence === "number") {
        fenceRequested = true;
        const fence = frame.fence;
        const acknowledge = () => {
          acknowledgedFences.push(fence);
          control.send(serializeFrame({ type: "connector.fence.ack", fence, legId, daemonGeneration: 1 }));
        };
        if (report?.holdFence?.(legId, fence) === true) heldFences.push({ fence, acknowledge });
        else acknowledge();
      }
      if (frame.type !== "connector.action.request") return;
      const request = frame as unknown as ConnectorActionRequestFrame;
      actionRequests.push(request);
      if (request.action === "pane.input" || (request.action === "agent.prompt" && !request.payload.text.startsWith("/"))) {
        paneText = `${paneText}\n${request.payload.text}`;
      }
      if (report?.holdReply?.(request) === true) return;
      const result = geminiReply(request) ?? steppedReviewReply(request) ?? (request.action === "pane.read"
        ? { text: report?.screenOf?.(request.payload.paneId) ?? paneText + "\n" + composer, truncated: false } : { accepted: true });
      // A refusal, so a read that reaches the connector is told apart from one the sidecar turns away.
      if (request.action === "transcript.read") {
        control.send(serializeFrame({ type: "connector.action.reply", requestId: request.requestId, action: request.action,
          outcome: "refused", reason: { code: "reader-unavailable" } }));
        return;
      }
      control.send(serializeFrame({ type: "connector.action.reply", requestId: request.requestId, action: request.action,
        ...(report?.unsupportedClose && request.action === "pane.close"
          ? { outcome: "unsupported", reason: { code: "unsupported-action" } } : { outcome: "ok", result }) } as ConnectorActionReplyFrame));
    });
    control.send(serializeFrame({
      type: "connector.hello", protocolVersion: CONNECTOR_PROTOCOL_VERSION, forkCommit: "8504e5cf4fd5cc0cbe7558fd730be42f6fab3dc8",
      build: LANE_BUILD, daemonProtocolVersion: 20, capabilities: ["pane.input", "agent.prompt", "pane.keys", "pane.read",
        ...geminiCapabilities,
        ...(report?.closesLanes === true ? ["pane.close"] : []),
        ...(report?.terminalPane ? ["transcript.read"] : []),
        ...(report?.reviewCheckpoint ? ["review-round.checkpoint"] : []), ...(report?.resolvesFolders ? ["directory.resolve"] : []), ...(report?.parentSet ? ["agent.parent.set"] : [])],
      ...(report?.boundPrompt === true ? { boundPrompt: true } : {}),
      ...(report?.requireIdleComposer === true ? { requireIdleComposer: true } : {}),
      ...(report?.museUsage?.() === true ? { museUsage: true } : {}),
      ...(report?.terminals === true ? { terminals: true } : {}),
      ...(profile?.movedFromGateway === undefined ? {} : { machineName: "gateway-box" }),
      ...(profile?.gatewayOnLane ? { resume: true, launchRoutes: { claude: { route: "configured", label: "model gateway" } } } : {}),
      ...(report?.readsClaudeStatus ? { claudeSessionStatus: "read" } : {}),
      ...(report?.launchRoutes === undefined ? {} : { launchRoutes: report.launchRoutes, geminiKind: true }),
      ...(report?.reviewCheckpoint ? { reviewRoundCheckpoint: 1, reviewRoundReceiptLookup: 1, reviewRoundWrite: true } : {}),
    }));
    control.send(serializeFrame({ type: "connector.feed.status", status: "feed-available" }));
    await waitFor(() => fenceRequested, "the lane machine's fence request");
    if (!listless) control.send(agentList("idle", undefined, report?.interactiveReady));
    return control;
  };
  const control = await openControl("lane-control");
  return { config, sidecar, uplinkPort, control, openControl, acknowledgedFences, heldFences, actionRequests, register, corpus, stateHome, assertion: async (email, service, expiry) => {
    assert.ok(keys);
    return new SignJWT({ type: "app", email, ...(service === true ? { common_name: "fixture-service" } : {}) })
      .setProtectedHeader({ alg: "RS256" }).setIssuer(`https://${ACCESS_TEAM_DOMAIN}`).setAudience(ACCESS_AUDIENCE_TAG)
      .setExpirationTime(expiry ?? "5m").sign(keys.privateKey);
  } };
}

type Dial = Readonly<{ outcome: "opened"; socket: WebSocket } | { outcome: "refused"; statusCode: number }>;

/** Dials a raw path, so a query or an encoded character reaches the server as written. */
async function dialLane(world: World, rawPath: string, protocols: readonly string[], headers: Record<string, string> = {},
  closeObserved?: (code: number) => void): Promise<Dial> {
  const socket = new WebSocket(`ws://127.0.0.1:${String(world.uplinkPort)}${rawPath}`, [...protocols], { headers });
  if (closeObserved !== undefined) socket.once("close", closeObserved);
  socket.on("error", () => undefined);
  const dial = await withTestDeadline(new Promise<Dial>((resolve) => {
    socket.once("open", () => resolve({ outcome: "opened", socket }));
    socket.once("unexpected-response", (_request, response) => {
      response.resume();
      resolve({ outcome: "refused", statusCode: response.statusCode ?? 0 });
    });
    socket.once("error", () => resolve({ outcome: "refused", statusCode: 0 }));
  }), `lane dial to ${rawPath}`);
  if (dial.outcome === "opened") world.register(() => socket.terminate());
  else socket.terminate();
  return dial;
}

async function openLane(world: World, resumeToken?: string, secret = LANE_SECRET, capabilities: readonly string[] = []): Promise<Readonly<{ socket: WebSocket; messages: ServerMessage[]; hello: HelloResult }>> {
  const dial = await dialLane(world, "/lane", machineSubprotocols(secret));
  if (dial.outcome !== "opened") throw new Error(`the lane dial was refused with ${String(dial.statusCode)}`);
  const messages: ServerMessage[] = [];
  dial.socket.on("message", (data: RawData) => messages.push(JSON.parse(decodeSocketText(data)) as ServerMessage));
  const hello = await runClientHello(dial.socket, {
    requestId: "lane-hello", protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX }, capabilities: [...capabilities], timeoutMilliseconds: 2_000,
    ...(resumeToken === undefined ? {} : { resumeToken }),
  });
  return { socket: dial.socket, messages, hello };
}

async function openBrowser(world: World, accessAssertion?: string, programProtocols?: string[], extraCapabilities: readonly string[] = []): Promise<Readonly<{ socket: WebSocket; messages: ServerMessage[]; hello: HelloResult }>> {
  const socket = accessAssertion === undefined ? (programProtocols === undefined
    ? await openLocalPage(world.sidecar.address.port, PROFILE_TOKEN) : await openWebSocket(world.sidecar, programProtocols))
    : new WebSocket(`ws://127.0.0.1:${world.sidecar.address.port}/ws`, [SIDECAR_AUTH_SUBPROTOCOL], {
      origin: ALLOWED_ORIGIN, headers: { "cf-access-jwt-assertion": accessAssertion },
    });
  world.register(() => socket.terminate());
  if (accessAssertion !== undefined) await withTestDeadline(once(socket, "open"), "operator browser opens");
  const messages: ServerMessage[] = [];
  socket.on("message", (data: RawData) => messages.push(JSON.parse(decodeSocketText(data)) as ServerMessage));
  const hello = await runClientHello(socket, {
    requestId: "browser-hello", protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
    capabilities: [LEASE_RENEW_CAPABILITY, JOIN_REQUESTS_CAPABILITY, JOIN_ANSWER_CAPABILITY, ...extraCapabilities], timeoutMilliseconds: 2_000,
  });
  return { socket, messages, hello };
}

void test("the composed host writes approval only while it is canonical and Access is absent",
  { skip: process.platform === "win32", timeout: TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-approval-compose-")));
    context.after(() => rm(root, { recursive: true, force: true }));
    const socketPath = daemonSocketPath(root);
    const daemon = new CompositionFeedServer(socketPath, { agents: [] });
    await daemon.ready();
    context.after(() => daemon.close());
    const corpus = join(root, "corpus");
    const environment = { HOME: root, XDG_STATE_HOME: join(root, "state"), AIDB_CORPUS_CONFIG: join(root, "publisher.json") };
    const managed = resolveConfigFilePath(environment);
    await mkdir(dirname(managed), { recursive: true });
    await mkdir(corpus);
    await writeFile(environment.AIDB_CORPUS_CONFIG, JSON.stringify({
      corpusHome: join(root, "snapshots"), canonical: { host: shortHostname(), authoringRoot: corpus },
      fetchIntervalMinutes: 5, freshnessWindowMinutes: 15,
    }), { mode: 0o600 });
    const base = laneConfig(socketPath, join(root, "fleet.json"), join(root, "lane.json"), join(root, "other.json"));
    const nodeId = base.daemon.nodeId;
    const token = randomUUID();
    const configFor = (canonicalNodeId: string) => ({
      ...base, corpus: { ...base.corpus, canonicalNodeId, authoringRoot: corpus },
      sidecar: { ...base.sidecar, fleet: undefined, authToken: token },
    });
    const start = async (canonicalNodeId: string) => {
      const input = configFor(canonicalNodeId);
      await writeFile(managed, JSON.stringify(input), { mode: 0o600 });
      const sidecar = await composeSidecar(configSchema.parse(input), { stateEnvironment: environment, onDiagnostic: () => undefined });
      context.after(() => sidecar.close());
      const socket = await openLocalPage(sidecar.address.port, token);
      context.after(() => socket.terminate());
      const messages: ServerMessage[] = [];
      socket.on("message", (data: RawData) => messages.push(JSON.parse(decodeSocketText(data)) as ServerMessage));
      await runClientHello(socket, { requestId: "approval-hello", protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
        capabilities: [], timeoutMilliseconds: TEST_HANG_CEILING_MILLISECONDS });
      socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "approval-feed" }));
      return { socket, messages };
    };
    const request = async (browser: Awaited<ReturnType<typeof start>>, message: Extract<ClientMessage, { type: "corpus.approval" }>) => {
      const reply = () => browser.messages.find((frame) => frame.type === "corpus.approval.result" && frame.requestId === message.requestId);
      browser.socket.send(JSON.stringify(message));
      await waitFor(() => reply() !== undefined, message.requestId);
      const received = reply();
      assert.ok(received?.type === "corpus.approval.result");
      return received.result;
    };
    const remote = await start(OTHER_NODE_ID);
    assert.deepEqual(await request(remote, { type: "corpus.approval", requestId: "remote-approval",
      nodeId: OTHER_NODE_ID, controlEpoch: randomUUID(), request: { op: "read" } }), { outcome: "operator-session-required" });
    const local = await start(nodeId);
    const status = () => local.messages.find((frame) => frame.type === "agent.feed.status" && frame.nodeId === nodeId && frame.status === "feed-available");
    await waitFor(() => status() !== undefined, "host feed");
    const hostStatus = status();
    assert.ok(hostStatus !== undefined && "corpusApprovalEpoch" in hostStatus);
    const controlEpoch = hostStatus.corpusApprovalEpoch;
    assert.ok(typeof controlEpoch === "string" && controlEpoch.length > 0);
    const read = await request(local, { type: "corpus.approval", requestId: "local-approval", nodeId, controlEpoch, request: { op: "read" } });
    assert.equal(read.outcome, "state");
    const input = configFor(nodeId);
    const withAccess = { ...input, sidecar: { ...input.sidecar, access: { teamDomain: ACCESS_TEAM_DOMAIN, audienceTag: ACCESS_AUDIENCE_TAG } } };
    for (const [requestId, changed] of [["access-added", withAccess], ["canonical-moved", configFor(OTHER_NODE_ID)]] as const) {
      await writeFile(managed, JSON.stringify(changed), { mode: 0o600 });
      assert.deepEqual(await request(local, { type: "corpus.approval", requestId, nodeId, controlEpoch,
        request: { op: "save", saveId: randomUUID(), rootId: read.rootId, approvalRequired: false } }),
        { outcome: "refused", reason: "Host is no longer the canonical approval writer" });
    }
  });

void test("a host naming a gateway machine secures the model-gateway folder under its injected state home, not the process one", async (context) => {
  const processStateHome = await mkdtemp(join(tmpdir(), "cairn-compose-process-state-"));
  const previousStateHome = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = processStateHome;
  context.after(async () => {
    if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previousStateHome;
    await rm(processStateHome, { recursive: true, force: true });
  });
  const world = await startWorld(context, { usage: true });
  const gatewayFolder = (stateHome: string) => dirname(fleetGatewayCaPath(dirname(resolveFleetStatePath(undefined, { XDG_STATE_HOME: stateHome }))));
  assert.equal((await fs.stat(gatewayFolder(world.stateHome))).isDirectory(), true, "the injected state home holds the secured folder");
  await assert.rejects(fs.stat(gatewayFolder(processStateHome)), { code: "ENOENT" }, "the process state home is left untouched");
});

// One PowerShell session for this group: the file's Windows start allowance has no room for another.
void test("a gateway host's usage readings reach its starts and its sockets", (grouped) => withSharedPowerShell(async () => {
  await grouped.test("a composed host refuses a Claude start while its gateway lists no account", async (context) => {
    const world = await startWorld(context, { usage: true, gatewayOnLane: true });
    const frames: Array<Record<string, unknown>> = [];
    world.control.on("message", (data: RawData) => frames.push(frameOf(data)));
    world.control.send(serializeFrame({ type: "connector.heartbeat", nonce: "1", sentAtMilliseconds: 1,
      providerUsageProbe: { version: PROVIDER_USAGE_VERSION, ports: { claude: 1234, codex: 2345 } },
      gatewayHealth: { binding: gatewayHealthBinding({ mode: "gateway", gatewayNodeId: LANE_NODE_ID, relayUrl: "wss://localhost", balancers: ["claude"] }),
        routes: ["claude"], claude: { reachable: true, ageMs: 0 } } }));
    const echo = () => frames.find((frame) => frame.type === "connector.heartbeat.ack" && frame.nonce === "1");
    await waitFor(() => echo() !== undefined, "usage grant");
    const { generation } = (echo()!.providerUsage as { grants: { claude: { generation: number } } }).grants.claude;
    world.control.send(JSON.stringify({ type: PROVIDER_USAGE_FRAME, provider: "claude", generation, revision: 1, pollNonce: "1",
      body: JSON.stringify({ version: PROVIDER_USAGE_VERSION, provider: "claude", status: "available", observedAt: new Date().toISOString(), accounts: [] }) }));
    const browser = await openBrowser(world, await world.assertion(OPERATOR_EMAIL));
    const usage = () => browser.messages.filter((message) => message.type === "usage.snapshot").at(-1);
    browser.socket.send(JSON.stringify({ type: "usage.get", requestId: "read-usage", version: PROVIDER_USAGE_VERSION }));
    await waitFor(() => usage() !== undefined, "usage reply");
    assert.partialDeepStrictEqual(decodeUsageSnapshot(usage()!.snapshot), { providers: { claude: { status: "fresh", accounts: [] } } });
    browser.socket.send(JSON.stringify({ type: "agent.spawn", requestId: "start", nodeId: LANE_NODE_ID, name: "worker", kind: "claude",
      workingDirectory: "/repo", parentAgentId: null }));
    const reply = () => browser.messages.find((message) => "requestId" in message && message.requestId === "start" && message.type === "error");
    await waitFor(() => reply() !== undefined, "start refusal");
    assert.partialDeepStrictEqual(reply(), { message: "No Claude account on the gateway. Add one in Settings." });
    assert.deepEqual(world.actionRequests.filter((request) => String(request.action).startsWith("workspace.")), []);

    const health = () => browser.messages.filter((message) => message.type === "fleet.health.snapshot").at(-1);
    browser.socket.send(JSON.stringify({ type: "fleet.health.get", requestId: "read-health", version: "1" }));
    await waitFor(() => health() !== undefined, "health reply");
    assert.partialDeepStrictEqual(health()!.readings.find((row) => row.kind === "inference-gateway" && row.nodeId === LANE_NODE_ID),
      { route: "claude", state: "unavailable", reason: "no-accounts" });

    const sessionId = "c67c2421-4c47-42ef-b73d-a7566dd5cb1b";
    world.control.send(serializeFrame({ type: "connector.feed", event: { event: "agent.list", agents: [{
      terminal_id: "switch-terminal", agent_status: "working", agent: "claude", name: "switcher", cwd: "/repo",
      agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: sessionId },
      pane_id: "switch-pane", workspace_id: "switch-workspace", permission_mode: "bypass", observed_launch: { source: "observed" },
    }] } }));
    browser.socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "feed" }));
    const state = () => browser.messages.filter((message) => message.type === "agent.state").find((message) => message.agentId === "switch-terminal");
    await waitFor(() => state() !== undefined, "the agent to switch");
    browser.socket.send(JSON.stringify({ type: "lease.claim", requestId: "claim", nodeId: LANE_NODE_ID, sessionId }));
    const lease = () => browser.messages.find((message) => message.type === "lease.granted");
    await waitFor(() => lease() !== undefined, "the lease");
    const writes = () => world.actionRequests.filter((request) => ["pane.input", "pane.keys", "agent.prompt", "agent.start"].includes(request.action));
    const before = writes().length;
    browser.socket.send(JSON.stringify({ type: "agent.restart", requestId: "switch", nodeId: LANE_NODE_ID, agentId: "switch-terminal",
      occurrenceId: state()!.occurrenceId, epoch: lease()!.epoch, permissionMode: "default" }));
    const answer = () => browser.messages.find((message) => "requestId" in message && message.requestId === "switch");
    await waitFor(() => answer() !== undefined, "switch refusal");
    assert.partialDeepStrictEqual(answer(), { type: "error", message: "No Claude account on the gateway. Add one in Settings." });
    assert.equal(writes().length, before);
  });

  await grouped.test("after a finished move the balancer links name the new machine", async (context) => {
    const world = await startWorld(context, { usage: true, gatewayOnLane: true, movedFromGateway: "old-gateway" });
    const browser = await openBrowser(world, await world.assertion(OPERATOR_EMAIL));
    const reply = () => browser.messages.find((message) => message.type === "usage.snapshot");
    // The hello's name is saved after the hello is answered, and pages hear of it once it is.
    browser.socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "feed" }));
    await waitFor(() => browser.messages.some((message) => "machineName" in message && message.machineName === "gateway-box"), "the lane machine's saved name");
    browser.socket.send(JSON.stringify({ type: "usage.get", requestId: "read-moved", version: PROVIDER_USAGE_VERSION }));
    await waitFor(() => reply() !== undefined, "usage reply");
    assert.partialDeepStrictEqual(reply(), { balancers: { claude: { machine: "gateway-box" } } });
  });

  await grouped.test("operator and admitted machine WebSockets read the same usage states", async (context) => {
    const world = await startWorld(context, { usage: true });
    const request = { type: "usage.get", requestId: "read-usage", version: PROVIDER_USAGE_VERSION };
    for (const connection of [await openBrowser(world, await world.assertion(OPERATOR_EMAIL)), await openLane(world)]) {
      const replyToUsage = () => connection.messages.find((message) => "requestId" in message && message.requestId === request.requestId);
      connection.socket.send(JSON.stringify(request));
      await waitFor(() => replyToUsage() !== undefined, "usage reply");
      const reply = replyToUsage();
      assert.partialDeepStrictEqual(reply?.type === "usage.snapshot" && decodeUsageSnapshot(reply.snapshot), { nextFreshnessInMs: null,
        providers: { claude: { status: "unavailable", reason: "disconnected", lastObservedAt: null } } }, "an unreachable pool has no fresh reading");
    }
    assert.deepEqual(await profileLane(world, { ...request, requestId: "bad\n".repeat(64) }), { type: "error", code: "unauthorized", message: "Usage access denied" });
  });

  await grouped.test("Muse usage skips unsupported connectors and holds a gateway move until the reply", async context => {
    for (const refused of [false, true]) {
      let supported = false;
      const world = await startWorld(context, { usage: true, gatewayOnLane: true }, {
        resetProvider: "gemini", museUsage: () => supported,
        geminiResetReading: () => ({ status: "usage", accounts: { status: "read", rows: [] }, keys: { status: "read", rows: [] } }),
        holdReply: request => request.action === "balancer.accounts" && request.payload.op === "muse-usage",
      });
      const lane = await openLane(world);
      const uplink = world.sidecar.connectorUplink!;
      const probes = () => world.actionRequests.filter(request => request.action === "balancer.accounts" && request.payload.op === "muse-usage");
      const read = async () => {
        const reply = await exchange(lane, { type: "usage.get", requestId: randomUUID(), version: PROVIDER_USAGE_VERSION, limits: true, museUsage: true });
        assert.equal(reply?.type, "usage.snapshot");
        return decodeUsageSnapshot(reply.snapshot)?.muse;
      };
      const pause = async () => {
        const reply = await exchange(lane, { type: "gateway.pause.request", requestId: randomUUID() });
        assert.equal(reply?.type, "gateway.pause.result");
        return reply;
      };
      const untilReply = async <Reply,>(ask: () => Promise<Reply>, matches: (reply: Reply) => boolean) => {
        const deadline = performance.now() + TEST_HANG_CEILING_MILLISECONDS;
        while (performance.now() < deadline) {
          const reply = await ask();
          if (matches(reply)) return reply;
        }
        assert.fail("Muse read did not settle");
      };
      await waitFor(() => uplink.actionCapabilitiesFor(LANE_NODE_ID).includes("balancer.accounts"), "account capability without Muse");
      assert.deepEqual(await read(), { status: "not-installed" });
      assert.equal(probes().length, 0);
      world.control.terminate();
      supported = true;
      const control = await world.openControl("muse-capable");
      await waitFor(() => uplink.supportsMuseUsage(LANE_NODE_ID), "Muse capability");
      assert.deepEqual(await read(), { status: "unavailable", reason: "reading", limitsReading: true });
      await waitFor(() => probes().length === 1, "Muse request");
      const environment = { XDG_STATE_HOME: world.stateHome };
      await recordOpenMove({ role: "gateways", machine: OTHER_NODE_ID, previousMachine: LANE_NODE_ID, by: "test", how: "terminal" }, environment);
      const waiting = await pause();
      assert.equal(waiting.state, "waiting");
      assert.ok(waiting.waitingOn.includes("muse-usage"));
      control.send(serializeFrame({ type: "connector.action.reply", requestId: probes()[0]!.requestId, action: "balancer.accounts",
        ...(refused ? { outcome: "refused", reason: { code: "budget-expired" } }
          : { outcome: "ok", result: { status: "unavailable", reason: "container-stopped" } }) }));
      const reason = refused ? "failed" : "container-stopped";
      assert.deepEqual(await untilReply(read, muse => muse?.status === "unavailable" && muse.reason === reason),
        { status: "unavailable", reason });
      assert.equal((await pause()).waitingOn.includes("muse-usage"), refused);
      control.terminate();
      await waitFor(() => !uplink.supportsMuseUsage(LANE_NODE_ID), "offline gateway");
      assert.deepEqual(await read(), { status: "not-installed" });
      await world.openControl("muse-paused");
      await waitFor(() => uplink.supportsMuseUsage(LANE_NODE_ID), "reconnected gateway");
      assert.deepEqual(await untilReply(read, muse => muse?.status === "unavailable" && muse.reason === "moving"),
        { status: "unavailable", reason: "moving" });
      assert.equal(probes().length, 1);
    }
  });
}));

const outageReport = { type: "transport.drop", requestId: "outage-retry-test", source: "fleet", hop: "origin-to-sidecar",
  cause: "sidecar-unreachable", startedAtMs: 100, durationMs: 250 };

async function transportCollector(context: TestContext, holdFirst = false, statuses: number[] = []) {
  const batches: string[] = [];
  const firstResponse = Promise.withResolvers<import("node:http").ServerResponse>();
  const collector = createServer((request, response) => {
    void text(request).then((batch) => {
      batches.push(batch);
      firstResponse.resolve(response);
      if (!holdFirst || batches.length > 1) response.writeHead(statuses.shift() ?? 200).end();
    }, () => { response.writeHead(400).end(); });
  });
  collector.listen(0, "127.0.0.1");
  context.after(() => new Promise<void>((resolve) => {
    collector.closeAllConnections();
    collector.close(() => resolve());
  }));
  await once(collector, "listening");
  const address = collector.address();
  assert.ok(address && typeof address === "object");
  const priorEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  const priorHeaders = process.env.OTEL_EXPORTER_OTLP_HEADERS;
  process.env.OTEL_EXPORTER_OTLP_ENDPOINT = `http://127.0.0.1:${address.port}`;
  process.env.OTEL_EXPORTER_OTLP_HEADERS = "X-Test=synthetic";
  context.after(() => {
    if (priorEndpoint === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = priorEndpoint;
    if (priorHeaders === undefined) delete process.env.OTEL_EXPORTER_OTLP_HEADERS;
    else process.env.OTEL_EXPORTER_OTLP_HEADERS = priorHeaders;
  });
  return { batches, firstResponse: firstResponse.promise };
}

async function sendOutage(connection: Awaited<ReturnType<typeof openBrowser>>, requestId: string) {
  connection.socket.send(JSON.stringify({ ...outageReport, requestId }));
  const reply = () => connection.messages.find((message) => "requestId" in message && message.requestId === requestId);
  await waitFor(() => reply() !== undefined, "transport report acknowledgement");
  assert.deepEqual(reply(), { type: "transport.drop.ack", requestId });
}

const openReporter = (world: World) => openBrowser(world, undefined, undefined, ["transport.drop"]);

async function waitForTransportQueue(world: World): Promise<void> {
  await waitFor(() => {
    const store = new DatabaseSync(`${world.config.sidecar.fleet?.statePath}.operator-asks`, { readOnly: true });
    try { return store.prepare("SELECT 1 FROM transport_reports WHERE payload IS NOT NULL LIMIT 1").get() === undefined; }
    finally { store.close(); }
  }, "transport queue to settle");
}

void test("one transport report records one event, and a repeat of its outage ID records nothing", async (context) => {
  const { batches } = await transportCollector(context);
  const world = await startWorld(context);
  await sendOutage(await openReporter(world), outageReport.requestId);
  await waitFor(() => batches.length === 1, "the first export");
  await sendOutage(await openReporter(world), outageReport.requestId);
  await waitForTransportQueue(world);
  assert.equal(batches.length, 1);
  const exported = JSON.parse(batches[0]!) as { resourceLogs: { scopeLogs: { logRecords: { body: { stringValue: string }; attributes: { key: string }[] }[] }[] }[] };
  const [record, ...others] = exported.resourceLogs[0]!.scopeLogs[0]!.logRecords;
  assert.equal(others.length, 0);
  assert.equal(record!.body.stringValue, "cairn.transport_drop");
  assert.deepEqual(record!.attributes.map((attribute) => attribute.key),
    ["event.name", "event.id", "source", "cause", "hop", "started_at_ms", "duration_ms"]);
});

void test("an outage ID repeated after a sidecar restart records nothing", async (context) => {
  const { batches } = await transportCollector(context);
  const world = await startWorld(context);
  await sendOutage(await openReporter(world), outageReport.requestId);
  await waitFor(() => batches.length === 1, "the first export");
  // A close before the answer is read sends the report again, which is not what this case is about.
  await waitForTransportQueue(world);
  await world.sidecar.close();
  const sidecar = await composeSidecar(world.config, { onDiagnostic: () => undefined });
  world.register(() => sidecar.close());
  const connection = await openReporter({ ...world, sidecar });
  await sendOutage(connection, outageReport.requestId);
  await sendOutage(connection, "next-outage");
  await waitForTransportQueue(world);
  assert.equal(batches.length, 2);
});

void test("an acknowledged report is exported after a restart when its first export fails", async (context) => {
  const collector = await transportCollector(context, true);
  const diagnostics: string[] = [];
  const world = await startWorld(context, undefined, { diagnostics });
  await sendOutage(await openReporter(world), outageReport.requestId);
  const response = await withTestDeadline(collector.firstResponse, "collector holding the first attempt");
  response.writeHead(503).end();
  await waitFor(() => transportLines(diagnostics).length > 0, "the retry line");
  await world.sidecar.close();
  const sidecar = await composeSidecar(world.config, { onDiagnostic: () => undefined });
  world.register(() => sidecar.close());
  await waitFor(() => collector.batches.length >= 2, "startup replay of the acknowledged report");
  assert.equal(collector.batches[0], collector.batches[1]);
  await waitForTransportQueue(world);
});

const transportLines = (diagnostics: unknown[]) => diagnostics.map(String).filter((line) => line.includes("Transport outage"));

async function restartSidecar(world: World, config = world.config) {
  await world.sidecar.close();
  const diagnostics: unknown[] = [];
  const sidecar = await composeSidecar(config, { onDiagnostic: (message) => { diagnostics.push(message); } });
  world.register(() => sidecar.close());
  return { world: { ...world, sidecar }, diagnostics };
}

void test("unreadable exporter settings are reported without any value from them", async (context) => {
  await transportCollector(context);
  const started = await restartSidecar(await startWorld(context));
  process.env.OTEL_EXPORTER_OTLP_HEADERS = "Authorization: Basic c2VjcmV0=";
  await sendOutage(await openReporter(started.world), outageReport.requestId);
  await waitFor(() => transportLines(started.diagnostics).length > 0, "the header diagnostic");
  process.env.OTEL_EXPORTER_OTLP_HEADERS = "X-Test=synthetic";
  process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "https://user:c2VjcmV0@[collector";
  const restarted = await restartSidecar(started.world);
  await waitFor(() => transportLines(restarted.diagnostics).length > 0, "the endpoint diagnostic");
  process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://127.0.0.1:1";
  process.env.OTEL_EXPORTER_OTLP_HEADERS = "X-Test=c2VjcmV0%ff";
  const escaped = await restartSidecar(restarted.world);
  await waitFor(() => transportLines(escaped.diagnostics).length > 0, "the escape diagnostic");
  const everything = inspect([started.diagnostics, restarted.diagnostics, escaped.diagnostics], { depth: 6 });
  assert.doesNotMatch(everything, /c2vjcmv0|URI malformed/iu);
  assert.match(inspect(escaped.diagnostics, { depth: 6 }), /Telemetry export settings are invalid/u);
});

void test("a report the collector rejects for good is released with its status, and the next one is exported", async (context) => {
  const { batches } = await transportCollector(context, false, [400]);
  const started = await restartSidecar(await startWorld(context));
  const connection = await openReporter(started.world);
  await sendOutage(connection, outageReport.requestId);
  await sendOutage(connection, "next-outage");
  await waitForTransportQueue(started.world);
  assert.equal(batches.length, 2);
  assert.deepEqual(transportLines(started.diagnostics), ["Error: Transport outage export rejected with status 400; report released."]);
});

void test("closing the sidecar ends an export under way, and the next start sends it again", async (context) => {
  const collector = await transportCollector(context, true);
  const world = await startWorld(context);
  const connection = await openReporter(world);
  const held = withTestDeadline(collector.firstResponse, "the held telemetry request");
  // The export deadline never fires on the stopped clock, so only cancellation lets the close finish.
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let closing: Promise<void>;
  let dropped: Promise<unknown>;
  try {
    connection.socket.send(JSON.stringify(outageReport));
    dropped = once(await held, "close");
    closing = world.sidecar.close();
  } finally {
    context.mock.timers.reset();
  }
  await withTestDeadline(closing, "sidecar close while an export is held");
  await withTestDeadline(dropped, "the held collector connection closing");
  const restarted = await restartSidecar(world);
  await waitFor(() => collector.batches.length >= 2, "the report sent again");
  await waitForTransportQueue(restarted.world);
});

void test("a host without a configured uplink does not offer transport reporting", async (context) => {
  const world = await startWorld(context);
  const { sidecar } = world.config;
  const config = { ...world.config, sidecar: { ...sidecar, fleet: { ...sidecar.fleet!, machines: [], uplink: undefined } } };
  const restarted = await restartSidecar(world, config);
  const connection = await openReporter(restarted.world);
  assert.equal(connection.hello.peerCapabilities.includes("transport.drop"), false);
});

void test("a full transport queue replies with a retryable error", async (context) => {
  const { firstResponse } = await transportCollector(context, true);
  const world = await startWorld(context);
  const connection = await openReporter(world);
  await sendOutage(connection, outageReport.requestId);
  await withTestDeadline(firstResponse, "collector holding the first report");
  for (let index = 0; index < 128; index += 1) {
    connection.socket.send(JSON.stringify({ ...outageReport, requestId: `queued-${index}` }));
  }
  await waitFor(() => connection.messages.some((message) =>
    message.type === "error" && message.code === "operation-capacity-exhausted"), "explicit transport retry reply");
});

void test("a host with no exporter configured releases each transport report", async (context) => {
  const configHome = await mkdtemp(join(tmpdir(), "cairn-no-exporter-"));
  const names = ["XDG_CONFIG_HOME", "OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_HEADERS"] as const;
  const prior = names.map((name) => [name, process.env[name]] as const);
  context.after(async () => {
    for (const [name, value] of prior) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(configHome, { recursive: true, force: true });
  });
  const world = await startWorld(context);
  for (const name of names) delete process.env[name];
  process.env.XDG_CONFIG_HOME = configHome;
  await sendOutage(await openReporter(world), outageReport.requestId);
  await waitForTransportQueue(world);
});

void test("a stalled telemetry export does not block the next socket message", async (context) => {
  const collector = await transportCollector(context, true);
  const world = await startWorld(context);
  const connection = await openReporter(world);
  // Created before the clock stops, so the hang ceiling still runs.
  const held = withTestDeadline(collector.firstResponse, "the held telemetry request");
  context.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    connection.socket.send(JSON.stringify(outageReport));
    const response = await held;
    connection.socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "feed-after-report" }));
    await waitFor(() => connection.messages.some((message) => message.type === "agent.feed.status"), "feed status while export is held");
    assert.equal(response.writableEnded, false);
    response.writeHead(200).end();
  } finally {
    context.mock.timers.tick(2_000);
    context.mock.timers.reset();
  }
});

void test("transport drop capability and reporting require a current operator on an Access host", async (context) => {
  const { batches } = await transportCollector(context);
  const world = await startWorld(context, {});
  const credentials = ["transport.drop"];
  const viewer = await openBrowser(world, await world.assertion("viewer@example.invalid"), undefined, credentials);
  const operator = await openBrowser(world, await world.assertion(OPERATOR_EMAIL), undefined, credentials);
  const longerExpiry = Math.floor(Date.now() / 1_000) + 900;
  const currentOperator = await openBrowser(world, await world.assertion(OPERATOR_EMAIL, false, longerExpiry), undefined, credentials);
  assert.equal(operator.hello.peerCapabilities.includes("transport.drop"), true);
  assert.equal(viewer.hello.peerCapabilities.includes("transport.drop"), false);
  viewer.socket.send(JSON.stringify(outageReport));
  viewer.socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "feed-after-viewer-report" }));
  await waitFor(() => viewer.messages.some((message) => message.type === "agent.feed.status"), "feed status after viewer report");
  assert.ok(viewer.messages.some((message) => message.type === "error"
    && message.requestId === outageReport.requestId && message.code === "unauthorized"));
  context.mock.timers.enable({ apis: ["Date"], now: Date.now() + 301_000 });
  operator.socket.send(JSON.stringify(outageReport));
  operator.socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "feed-after-expiry" }));
  await waitFor(() => operator.messages.some((message) => message.type === "agent.feed.status"), "feed status after credential expiry");
  assert.ok(operator.messages.some((message) => message.type === "error"
    && message.requestId === outageReport.requestId && message.code === "unauthorized"));
  await sendOutage(currentOperator, "authorized-outage");
  await waitForTransportQueue(world);
  assert.equal(batches.length, 1);
});

void test("CAI-5803: an operator browser and a lane are told the sidecar answers tracked work slices, and an opted-in lane also keeps report queueing", (context) => withSharedPowerShell(async () => {
  const world = await startWorld(context, { usage: true });
  const connections = [await openBrowser(world, await world.assertion(OPERATOR_EMAIL)), await openLane(world), await openLane(world, undefined, LANE_SECRET, [REPORT_QUEUED_CAPABILITY])];
  const acknowledged = connections.map(({ messages }) => messages.find((message) => message.type === "hello.ack"))
    .map((ack) => (ack?.type === "hello.ack" ? ack.capabilities.filter((capability) => capability === TRACKED_WORK_SLICES_CAPABILITY || capability === REPORT_QUEUED_CAPABILITY) : []));
  assert.deepEqual(acknowledged, [[TRACKED_WORK_SLICES_CAPABILITY], [TRACKED_WORK_SLICES_CAPABILITY], [TRACKED_WORK_SLICES_CAPABILITY, REPORT_QUEUED_CAPABILITY]]);
  const laneSendsSlices = LANE_MESSAGE_TYPES.has("tracked-work.summary.get") && LANE_MESSAGE_TYPES.has("tracked-work.slice.get");
  assert.equal(acknowledged[1]?.includes(TRACKED_WORK_SLICES_CAPABILITY), laneSendsSlices, "a lane hears of slices exactly when it may send summary and slice reads");
}));

void test("privileged routes refuse a different Access user, a token and an expired operator socket", (context) => withSharedPowerShell(async () => {
  const world = await startWorld(context, { usage: true });
  const other = await openBrowser(world, await world.assertion("viewer@example.invalid"));
  const token = await openBrowser(world, undefined, [
    SIDECAR_AUTH_SUBPROTOCOL, SIDECAR_TOKEN_SUBPROTOCOL_PREFIX + Buffer.from(PROFILE_TOKEN).toString("base64url"),
  ]);
  const expired = await openBrowser(world, await world.assertion(OPERATOR_EMAIL));
  const target = { nodeId: LANE_NODE_ID, sessionId: SESSION_ID, epoch: 1 };
  const agent = { nodeId: LANE_NODE_ID, agentId: "lane-target-terminal", occurrenceId: "fixture-occurrence", epoch: 1 };
  const requests = [
    { type: "usage.get", version: PROVIDER_USAGE_VERSION },
    { type: "fleet.health.get", version: "1" },
    { type: "fleet.join.answer", joinRequestId: "a".repeat(32), decision: "approve" },
    { type: "operator.ask.request", operation: { action: "list", offset: 0 } },
    { type: "lease.claim", nodeId: LANE_NODE_ID, sessionId: SESSION_ID },
    { type: "session.prompt", ...target, takeover: true, prompt: "Do not type this" },
    { type: "session.keys", ...target, effort: true, data: "\x1b[1;2A" },
    { type: "agent.restart", ...agent, permissionMode: "default" },
    { type: "agent.rename", ...agent, name: "changed" },
    { type: "agent.parent.set", ...agent, parentNodeId: null, parentAgentId: null },
    { type: "lease.release", ...target },
    { type: "corpus.inbox", nodeId: world.config.daemon.nodeId, refusal: "operator-session-required" },
    { type: "corpus.approval", nodeId: world.config.daemon.nodeId, controlEpoch: "old", request: { op: "read" }, refusal: "operator-session-required" },
    { type: "agent.spawn.stuck.list", nodeId: LANE_NODE_ID },
  ];
  for (const connection of [other, token, expired]) {
    if (connection === expired) context.mock.timers.enable({ apis: ["Date"], now: Date.now() + 301_000 });
    for (const request of requests) {
      const message = { ...request, requestId: request.type };
      delete message.refusal;
      connection.socket.send(JSON.stringify(message));
    }
    const replies = () => connection.messages.filter(message => "requestId" in message
      && requests.some(request => request.type === message.requestId));
    await waitFor(() => new Set(replies().map(message => "requestId" in message && message.requestId)).size === requests.length, "authorization replies");
    assert.deepEqual(replies().map(message => ["requestId" in message ? message.requestId : undefined, message.type === "error" ? message.code
      : message.type === "corpus.approval.result" ? message.result.outcome : message.type]).sort(),
      requests.map(({ type, refusal }) => [type, refusal ?? "unauthorized"]).sort());
  }
}));

void test("a composed sidecar keeps a recorded terminal's pane for the operator", async (context) => {
  const diagnostics: string[] = [];
  const world = await startWorld(context, { usage: true }, { terminalPane: true, diagnostics });
  const lane = await openLane(world);
  const browser = await openBrowser(world, await world.assertion(OPERATOR_EMAIL));
  const claim = { type: "lease.claim", requestId: "claim", nodeId: LANE_NODE_ID, sessionId: SESSION_ID };
  lane.socket.send(JSON.stringify(claim));
  await waitFor(() => lane.messages.some(message => "requestId" in message && message.requestId === "claim"), "the lane's reply");
  assert.partialDeepStrictEqual(lane.messages.find(message => "requestId" in message && message.requestId === "claim"),
    { type: "error", code: "unauthorized", message: "Operator sign-in required" });
  assert.ok(diagnostics.some(line => line.includes("is a plain terminal")));
  browser.socket.send(JSON.stringify(claim));
  await waitFor(() => replyTo(browser.messages, "claim", "lease.granted") !== undefined, "the operator's lease");
  // Removed from the fleet and perhaps added again: its shells keep running, so the row stays.
  const database = new DatabaseSync(`${world.config.sidecar.fleet!.statePath}.terminals.sqlite`, { readOnly: true });
  const kept = database.prepare("SELECT node_id FROM terminals ORDER BY node_id").all().map(row => row.node_id);
  database.close();
  assert.deepEqual(kept, [LANE_NODE_ID, "removed-member"]);
});

void test("a lane gets no row and no lease frame of an agent in a terminal, and the operator gets all three", async (context) => {
  const world = await startWorld(context, { usage: true }, { terminalPane: true });
  const holder = await openBrowser(world, await world.assertion(OPERATOR_EMAIL));
  const watcher = await openBrowser(world, await world.assertion(OPERATOR_EMAIL));
  const lane = await openLane(world);
  // Both are open before the claim, so each would get its broadcast; the watcher and lane then get the replay.
  const lease = { nodeId: LANE_NODE_ID, sessionId: SESSION_ID };
  const frames = (messages: readonly ServerMessage[]) => messages.filter(message =>
    message.type.startsWith("lease.") || ("sessionId" in message && message.sessionId === SESSION_ID)).map(message => message.type);
  holder.socket.send(JSON.stringify({ type: "lease.claim", requestId: "claim", ...lease }));
  await waitFor(() => replyTo(holder.messages, "claim", "lease.granted") !== undefined, "the holder's lease");
  for (const connection of [watcher, lane]) {
    connection.socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "feed" }));
    await waitFor(() => connection.messages.some(message => message.type === "agent.feed.status" && message.nodeId === LANE_NODE_ID), "the first answer");
  }
  assert.deepEqual(frames(watcher.messages), ["lease.granted", "lease.granted", "agent.state"]);
  const granted = replyTo(holder.messages, "claim", "lease.granted");
  if (granted?.type !== "lease.granted") throw new Error("no lease");
  holder.socket.send(JSON.stringify({ type: "lease.release", requestId: "release", ...lease, epoch: granted.epoch }));
  await waitFor(() => frames(watcher.messages).includes("lease.released"), "the broadcast to the operator");
  // The lane's own refusal is sent after the broadcast would have been.
  lane.socket.send(JSON.stringify({ type: "lease.claim", requestId: "lane-claim", ...lease }));
  await waitFor(() => lane.messages.some(message => "requestId" in message && message.requestId === "lane-claim"), "the lane's reply");
  assert.deepEqual(frames(lane.messages), []);
});

void test("a lane cannot read the transcript of an agent that departed a terminal, and the operator can", async (context) => {
  const world = await startWorld(context, { usage: true }, { terminalPane: true });
  const operator = await openBrowser(world, await world.assertion(OPERATOR_EMAIL));
  const lane = await openLane(world);
  operator.socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "feed" }));
  await waitFor(() => operator.messages.some(message => message.type === "agent.state" && message.sessionId === SESSION_ID), "the agent");
  world.control.send(serializeFrame({ type: "connector.feed", event: { event: "agent.list", fresh: true, agents: [] } }));
  await waitFor(() => operator.messages.some(message => message.type === "agent.gone"), "the departure");
  const read = async (connection: typeof lane) => {
    connection.socket.send(JSON.stringify({ type: "transcript.read", requestId: "read", nodeId: LANE_NODE_ID, sessionId: SESSION_ID,
      vendor: "claude", direction: "before", limit: 10 }));
    await waitFor(() => replyTo(connection.messages, "read", "error") !== undefined, "the read's reply");
    const reply = replyTo(connection.messages, "read", "error");
    return reply?.type === "error" ? reply.code : undefined;
  };
  assert.equal(await read(lane), "not-found");
  assert.equal(await read(operator), "transcript-refused");
});

function replyTo(messages: readonly ServerMessage[], requestId: string, type: string): ServerMessage | undefined {
  return messages.find((message) => message.type === type && "requestId" in message && message.requestId === requestId);
}

async function exchange(connection: Readonly<{ socket: WebSocket; messages: ServerMessage[] }>,
  message: ClientMessage & { requestId: string }): Promise<ServerMessage | undefined> {
  connection.socket.send(serializeFrame(message));
  const reply = () => connection.messages.find(frame => "requestId" in frame && frame.requestId === message.requestId);
  await waitFor(() => reply() !== undefined, message.requestId);
  return reply();
}

void test("CAI-5905: a lane clears a parent only under its own lease, and a lease another owner holds stays with it", async (context) => {
  const world = await startWorld(context, undefined, { parentSet: true });
  const lane = await openLane(world);
  lane.socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "lane-feed" }));
  await waitFor(() => lane.messages.some(message => message.type === "agent.state" && message.sessionId === SESSION_ID), "the lane sees the agent");
  const state = lane.messages.find(message => message.type === "agent.state" && message.sessionId === SESSION_ID);
  if (state?.type !== "agent.state") throw new Error("the lane saw no agent");
  const target = { nodeId: LANE_NODE_ID, agentId: state.agentId, occurrenceId: state.occurrenceId };
  const lease = { nodeId: LANE_NODE_ID, sessionId: SESSION_ID };
  const clearParent = (requestId: string, epoch: number) => lane.socket.send(JSON.stringify({
    type: "agent.parent.set", requestId, ...target, epoch, parentNodeId: null, parentAgentId: null }));
  const answer = async (connection: typeof lane, requestId: string): Promise<ServerMessage> => {
    await waitFor(() => connection.messages.some(message => "requestId" in message && message.requestId === requestId), `the reply to ${requestId}`);
    const reply = connection.messages.find(message => "requestId" in message && message.requestId === requestId);
    if (reply === undefined) throw new Error(`no reply to ${requestId}`);
    return reply;
  };

  clearParent("unleased", 1);
  assert.partialDeepStrictEqual(await answer(lane, "unleased"), { type: "error", code: "no-lease" });

  const browser = await openBrowser(world);
  browser.socket.send(JSON.stringify({ type: "lease.claim", requestId: "browser-claim", ...lease }));
  const held = await answer(browser, "browser-claim");
  if (held.type !== "lease.granted") throw new Error("the browser holds no lease");
  lane.socket.send(JSON.stringify({ type: "lease.claim", requestId: "lane-claim-held", ...lease }));
  assert.equal((await answer(lane, "lane-claim-held")).type, "lease.rejected");
  clearParent("held-elsewhere", held.epoch);
  assert.partialDeepStrictEqual(await answer(lane, "held-elsewhere"), { type: "error", code: "no-lease" });
  assert.equal(world.actionRequests.some(request => request.action === "agent.parent.set"), false);
  browser.socket.send(JSON.stringify({ type: "lease.release", requestId: "browser-release", ...lease, epoch: held.epoch }));
  assert.equal((await answer(browser, "browser-release")).type, "lease.released", "the browser kept its lease");

  lane.socket.send(JSON.stringify({ type: "lease.claim", requestId: "lane-claim", ...lease }));
  const granted = await answer(lane, "lane-claim");
  if (granted.type !== "lease.granted") throw new Error("the lane holds no lease");
  clearParent("leased", granted.epoch);
  assert.partialDeepStrictEqual(await answer(lane, "leased"), { type: "agent.parent.set.result", outcome: "updated" });
  assert.deepEqual(world.actionRequests.filter(request => request.action === "agent.parent.set").map(request => request.payload.parent), [null]);
});

void test("a lane is re-parented onto a Director whose role was stored after the last agent listing", async (context) => {
  const world = await startWorld(context, {}, { parentSet: true });
  const lane = await openLane(world);
  const browser = await openBrowser(world, await world.assertion(OPERATOR_EMAIL));
  lane.socket.send(serializeFrame({ type: "agent.feed.subscribe", requestId: "lane-feed" }));
  world.control.send(agentList("idle", [{
    terminal_id: "director-terminal", agent_status: "idle", agent: "claude", name: "cairn-director-gem",
    agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: "director-session" },
    pane_id: "director-pane", workspace_id: "director-workspace",
  }]));
  const row = (sessionId: string) => lane.messages.find(message => message.type === "agent.state" && message.sessionId === sessionId);
  await waitFor(() => row(SESSION_ID) !== undefined && row("director-session") !== undefined, "both agents");
  const child = row(SESSION_ID);
  const director = row("director-session");
  assert.ok(child?.type === "agent.state" && child.occurrenceId && director?.type === "agent.state");
  const role = await exchange(browser, { type: "agent.roles.request", requestId: "director-role", operation: { action: "set",
    ref: { kind: "session", node: LANE_NODE_ID, value: JSON.stringify(["claude", "director-session"]) }, role: "director" } });
  assert.equal(role?.type, "agent.roles.snapshot");
  const granted = await exchange(lane, { type: "lease.claim", requestId: "lane-claim", nodeId: LANE_NODE_ID, sessionId: SESSION_ID });
  assert.ok(granted?.type === "lease.granted");
  assert.partialDeepStrictEqual(await exchange(lane, { type: "agent.parent.set", requestId: "onto-director", nodeId: LANE_NODE_ID,
    agentId: child.agentId, occurrenceId: child.occurrenceId, epoch: granted.epoch, parentNodeId: LANE_NODE_ID, parentAgentId: director.agentId,
  }), { type: "agent.parent.set.result", outcome: "updated" });
});

void test("a lane dial with the machine's credential gets a browser hello and leaves that machine's connector attached and feeding", async (context) => {
  const world = await startWorld(context);
  const lane = await openLane(world);
  assert.equal(world.sidecar.connectorUplink?.hasControlLeg(LANE_NODE_ID), true);
  assert.equal(world.control.readyState, WebSocket.OPEN);
  lane.socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "lane-feed" }));
  await waitFor(() => lane.messages.some((message) => message.type === "agent.state" && message.sessionId === SESSION_ID), "the lane's view of the agent");
  const statesBefore = lane.messages.filter((message) => message.type === "agent.state").length;
  world.control.send(agentList("blocked"));
  await waitFor(() => lane.messages.filter((message) => message.type === "agent.state").length > statesBefore, "a feed update after the lane opened");
  assert.equal(world.control.readyState, WebSocket.OPEN, "the connector leg is still the machine's leg");
});

void test("CAI-6822: a composed sidecar asks the lane machine for a command folder before it stores the ask", async context => {
  const world = await startWorld(context, {}, { resolvesFolders: true, holdReply: request => request.action === "directory.resolve" });
  await waitFor(() => world.sidecar.connectorUplink?.actionCapabilitiesFor(LANE_NODE_ID).includes("directory.resolve") === true,
    "folder capability");
  const lane = await openLane(world);
  const requestId = "post-command";
  lane.socket.send(serializeFrame({ type: "operator.ask.request", requestId, operation: {
    action: "post", id: randomUUID(), crew: "build", title: "Push?", body: "Run it.", options: [],
    command: { nodeId: LANE_NODE_ID, folder: "/nowhere", text: "git push" },
  } }));
  const resolving = () => world.actionRequests.find(request => request.action === "directory.resolve");
  await waitFor(() => resolving() !== undefined, "folder lookup");
  world.control.send(serializeFrame({ type: "connector.action.reply", requestId: resolving()!.requestId, action: "directory.resolve",
    outcome: "refused", reason: { code: "not-found" } }));
  const findReply = () => lane.messages.find(message => "requestId" in message && message.requestId === requestId);
  await waitFor(() => findReply() !== undefined, "command post reply");
  const reply = findReply();
  assert.ok(reply?.type === "error", JSON.stringify(reply));
  assert.equal(reply.message, "Folder is invalid: /nowhere");

  lane.socket.send(serializeFrame({ type: "operator.ask.request", requestId: "post-unanswered", operation: {
    action: "post", id: randomUUID(), crew: "build", title: "Push?", body: "Run it.", options: [],
    command: { nodeId: LANE_NODE_ID, folder: "/repo", text: "git push" },
  } }));
  const lookups = () => world.actionRequests.filter(request => request.action === "directory.resolve");
  await waitFor(() => lookups().length === 2, "second folder lookup");
  world.control.send(serializeFrame({ type: "connector.action.reply", requestId: lookups()[1]!.requestId, action: "directory.resolve",
    outcome: "refused", reason: { code: "stale-daemon-generation" } }));
  const findStored = () => lane.messages.find(message => "requestId" in message && message.requestId === "post-unanswered");
  await waitFor(() => findStored() !== undefined, "unanswered post reply");
  const stored = findStored();
  assert.ok(stored?.type === "operator.ask.result" && stored.result.kind === "detail", JSON.stringify(stored));
  assert.equal(stored.result.folderUnchecked, true);
});

void test("a composed sidecar pins a lane review post to the admitted checkpoint", async context => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const world = await startWorld(context, {}, { reviewCheckpoint: true });
  await waitFor(() => world.sidecar.connectorUplink?.actionCapabilitiesFor(LANE_NODE_ID).includes("review-round.checkpoint") === true,
    "checkpoint capability");
  const lane = await openLane(world);
  const requestId = "post-review";
  const reviewRound = { repository: "example/repo", pr: 17, round: 2 };
  lane.socket.send(serializeFrame({ type: "operator.ask.request", requestId, operation: {
    action: "post", id: randomUUID(), crew: "review", title: "Review round", body: "Review notes",
    options: [], reviewRound, reviewAnswers: ["No", "Different causes", "Ran the current head"],
  } }));
  const findReply = () => lane.messages.find(message => "requestId" in message && message.requestId === requestId);
  await waitFor(() => findReply() !== undefined, "review post reply");
  const reply = findReply();
  assert.ok(reply?.type === "operator.ask.result" && reply.result.kind === "detail", JSON.stringify(reply));
  const { ask } = reply.result;
  assert.deepEqual(ask.reviewRound, { ...reviewRound, checkpoint: 1 });
  const browser = await openBrowser(world, await world.assertion(OPERATOR_EMAIL));
  browser.socket.send(serializeFrame({ type: "operator.ask.request", requestId: "approve-review", operation: {
    action: "answer", id: ask.id, updatedAt: ask.updatedAt, answer: APPROVE_REVIEW_ROUND, option: APPROVE_REVIEW_ROUND,
  } }));
  const write = () => world.actionRequests.find(request => request.action === "review-round.write");
  await waitFor(() => write() !== undefined, "review receipt dispatch");
  assert.ok(write()!.budgetMs >= 4_300);
  assert.ok(world.actionRequests.filter(request => request.action === "review-round.checkpoint").every(request => request.budgetMs >= 4_300));
  const detail = async (requestId: string) => {
    browser.socket.send(serializeFrame({ type: "operator.ask.request", requestId, operation: { action: "get", id: ask.id } }));
    const find = () => browser.messages.find(message => "requestId" in message && message.requestId === requestId);
    await waitFor(() => find() !== undefined, "review ask detail");
    return find();
  };
  await detail("before-review-retry");
  const lookup = () => world.actionRequests.find(request => request.action === "review-round.checkpoint" && "receipt" in request.payload);
  await waitFor(() => {
    context.mock.timers.tick(5_000);
    return lookup() !== undefined;
  }, "review receipt lookup");
  assert.partialDeepStrictEqual(lookup()?.payload, { receipt: { askId: ask.id, answeredAt: write()!.payload.receipt.answeredAt } });
  assert.ok(lookup()!.budgetMs >= 4_300);
  const database = new DatabaseSync(world.config.sidecar.fleet!.statePath + ".operator-asks", { readOnly: true });
  try {
    const getReceipt = database.prepare("SELECT json_extract(record, '$.reviewReceipt') AS state FROM asks WHERE id = ?");
    await waitFor(() => getReceipt.get(ask.id)?.state === "saved", "saved review receipt");
  } finally { database.close(); }
  assert.partialDeepStrictEqual(await detail("after-review-retry"), { result: { ask: { reviewReceipt: "saved" } } });
  assert.equal(world.actionRequests.filter(request => request.action === "review-round.write").length, 1);
});

void test("the composed host refuses an ordinary lane's model settings write and accepts the named director's write", async context => {
  const world = await startWorld(context, {}, { laneModelSettings: true });
  const lane = await openLane(world);
  const browser = await openBrowser(world, await world.assertion(OPERATOR_EMAIL));
  lane.socket.send(serializeFrame({ type: "agent.feed.subscribe", requestId: "settings-feed" }));
  world.control.send(agentList("idle"));
  const state = () => lane.messages.find(message => message.type === "agent.state" && message.sessionId === SESSION_ID);
  await waitFor(() => state() !== undefined, "the lane's feed row");
  const agent = state();
  assert.ok(agent?.type === "agent.state" && agent.occurrenceId);
  const document = DEFAULT_LANE_MODEL_SETTINGS;
  const write = async (requestId: string) => {
    const reply = await exchange(lane, { type: "lane-model-settings.request", requestId, operation: {
      op: "write", paneId: PANE_ID, change: JSON.stringify({ revision: "unset", document }),
    } });
    assert.equal(reply?.type, "lane-model-settings.result");
    return laneModelSettingsAnswerSchema.parse(JSON.parse(reply.answer));
  };
  assert.deepEqual(await write("ordinary-write"), { status: "unreadable", error: "Model settings request refused" });
  const ref = { kind: "session", node: LANE_NODE_ID, value: JSON.stringify(["claude", SESSION_ID]) } as const;
  const role = await exchange(browser, { type: "agent.roles.request", requestId: "settings-director-role",
    operation: { action: "set", ref, role: "director" } });
  assert.equal(role?.type, "agent.roles.snapshot");
  const designation = await exchange(browser, { type: "operator.ask.request", requestId: "settings-director",
    operation: { action: "set-director", ref, occurrenceId: agent.occurrenceId, expected: null } });
  assert.ok(designation?.type === "operator.ask.result" && designation.result.kind === "director");
  assert.partialDeepStrictEqual(await write("director-write"), { status: "fresh", document, savedBy: "lane-target" });
});

void test("the composed host serves review settings on the lane socket and rechecks the named director", async context => {
  const world = await startWorld(context, {}, { laneModelSettings: true });
  const lane = await openLane(world);
  const browser = await openBrowser(world, await world.assertion(OPERATOR_EMAIL));
  lane.socket.send(serializeFrame({ type: "agent.feed.subscribe", requestId: "review-settings-feed" }));
  const successor = moveSnapshot("successor", "claude", "idle");
  world.control.send(agentList("idle", [successor]));
  const state = () => lane.messages.find(message => message.type === "agent.state" && message.sessionId === SESSION_ID);
  await waitFor(() => state() !== undefined, "the lane's feed row");
  const agent = state();
  assert.ok(agent?.type === "agent.state" && agent.occurrenceId);
  const setting = async (operation: Extract<ClientMessage, { type: "review-model-settings.request" }>["operation"]) => {
    const reply = await exchange(lane, { type: "review-model-settings.request", requestId: randomUUID(), operation });
    assert.equal(reply?.type, "review-model-settings.result");
    return reviewModelSettingsAnswerSchema.parse(JSON.parse(reply.answer));
  };
  const read = () => setting({ op: "read" });
  const write = (change: object) => setting({ op: "write", paneId: PANE_ID, change: JSON.stringify(change) });
  const unset = await read();
  assert.partialDeepStrictEqual(unset, { status: "not-set", revision: REVIEW_MODEL_SETTINGS_UNSET, previous: null });
  const document = defaultReviewModelSettings();
  const change = { revision: REVIEW_MODEL_SETTINGS_UNSET, document };
  assert.partialDeepStrictEqual(await write(change), { status: "refused", code: "denied" });
  const ref = { kind: "session", node: LANE_NODE_ID, value: JSON.stringify(["claude", SESSION_ID]) } as const;
  const designation = await exchange(browser, { type: "operator.ask.request", requestId: "review-settings-director",
    operation: { action: "set-director", ref, occurrenceId: agent.occurrenceId, expected: null } });
  assert.ok(designation?.type === "operator.ask.result" && designation.result.kind === "director");
  assert.partialDeepStrictEqual(await write({ ...change, document: { ...document, fast: [] } }), {
    status: "refused", code: "floor", list: "fast", field: "models", required: 2, actual: 0,
  });
  const saved = await write(change);
  assert.equal(saved.status, "fresh");
  assert.partialDeepStrictEqual(await read(), { status: "fresh", document, previous: { document: null }, notOffered: [] });
  assert.partialDeepStrictEqual(await write(change), { status: "refused", code: "revision-conflict" });
  const undone = await write({ revision: saved.revision, undo: true });
  assert.equal(undone.status, "not-set");
  assert.deepEqual(undone.previous?.document, document);
  const restored = await write({ revision: undone.revision, undo: true });
  assert.partialDeepStrictEqual(restored, { status: "fresh", document });
  assert.equal(restored.status, "fresh");
  const reset = await write({ revision: restored.revision, document: null });
  assert.equal(reset.status, "not-set");
  assert.deepEqual(reset.previous?.document, document);
  assert.partialDeepStrictEqual(await read(), { status: "not-set", revision: reset.revision });
  const next = lane.messages.find(message => message.type === "agent.state" && message.paneId === successor.pane_id);
  assert.ok(next?.type === "agent.state" && next.sessionId && next.occurrenceId && designation.result.designation);
  const reassigned = await exchange(browser, { type: "operator.ask.request", requestId: "review-settings-successor",
    operation: { action: "set-director", ref: { kind: "session", node: LANE_NODE_ID, value: JSON.stringify(["claude", next.sessionId]) },
      occurrenceId: next.occurrenceId, expected: designation.result.designation.updatedAt } });
  assert.ok(reassigned?.type === "operator.ask.result" && reassigned.result.kind === "director");
  assert.partialDeepStrictEqual(await write({ ...change, revision: reset.revision }), { status: "refused", code: "denied" });
});

void test("the operator answer to an inbox escalation is sent to the director's pane", async context => {
  const openDirector = async (world: World, browser: Awaited<ReturnType<typeof openBrowser>>) => {
    const lane = await openLane(world);
    lane.socket.send(serializeFrame({ type: "agent.feed.subscribe", requestId: "director-feed" }));
    world.control.send(agentList("idle", []));
    const state = () => lane.messages.find(message => message.type === "agent.state" && message.sessionId === SESSION_ID);
    await waitFor(() => state() !== undefined, "the director's feed row");
    const agent = state();
    assert.ok(agent?.type === "agent.state" && agent.occurrenceId);
    const ref = { kind: "session", node: LANE_NODE_ID, value: JSON.stringify(["claude", SESSION_ID]) } as const;
    const role = await exchange(browser, { type: "agent.roles.request", requestId: "director-role",
      operation: { action: "set", ref, role: "director" } });
    assert.equal(role?.type, "agent.roles.snapshot");
    const designation = await exchange(browser, { type: "operator.ask.request", requestId: "set-director",
      operation: { action: "set-director", ref, occurrenceId: agent.occurrenceId, expected: null } });
    assert.ok(designation?.type === "operator.ask.result" && designation.result.kind === "director");
    return lane;
  };
  const checkMachines = async (world: World, lane: Awaited<ReturnType<typeof openLane>>, webAddress: boolean) => {
    const listed = await exchange(lane, { type: "tracked-work.director.request", requestId: "machines", paneId: PANE_ID, operation: { action: "machines" } });
    assert.ok(listed?.type === "tracked-work.director.result" && listed.result.kind === "machines");
    assert.partialDeepStrictEqual(listed.result.machines, [{ name: LANE_NODE_ID, connected: true, build: LANE_BUILD }]);
    assert.equal(listed.result.machines.find(machine => machine.name === world.config.daemon.nodeId)?.webAddress, webAddress);
  };
  const local = await startWorld(context, undefined, { boundPrompt: true });
  await checkMachines(local, await openDirector(local, await openBrowser(local)), false);
  const world = await startWorld(context, {}, { boundPrompt: true });
  const browser = await openBrowser(world, await world.assertion(OPERATOR_EMAIL));
  const lane = await openDirector(world, browser);
  await exchange(browser, { type: "operator.ask.request", requestId: "tick-crew",
    operation: { action: "set-directed", crew: "providers-orch", directed: true } });
  const directed = await exchange(lane, { type: "tracked-work.director.request", requestId: "directed", paneId: PANE_ID,
    operation: { action: "directed-crews" } });
  assert.deepEqual(directed?.type === "tracked-work.director.result" && directed.result, { kind: "directed-crews", crews: ["providers-orch"] });
  const paidAgents = async (requestId: string) => {
    const answer = await exchange(lane, { type: "tracked-work.director.request", requestId, paneId: PANE_ID, operation: { action: "paid-agents" } });
    return answer?.type === "tracked-work.director.result" && answer.result;
  };
  assert.deepEqual(await paidAgents("no-paid"), { kind: "paid-agents", agents: [] });
  world.control.send(agentList("idle", [{ terminal_id: "paid-terminal", agent_status: "idle", agent: "claude", name: "paid-lane",
    pane_id: "w9:p1", workspace_id: "paid-workspace", paid_key: "work" }]));
  await waitFor(() => lane.messages.some(message => message.type === "agent.state" && message.paidKey === "work"), "the paid row");
  assert.deepEqual(await paidAgents("one-paid"), { kind: "paid-agents", agents: [{ machine: LANE_NODE_ID, agent: "paid-lane", paidKey: "work" }] });
  world.control.send(agentList("idle", [{ terminal_id: "paid-terminal", agent_status: "idle", agent: "claude", name: "paid-lane",
    pane_id: "w9:p1", workspace_id: "paid-workspace", paid_record: "unreadable" }]));
  await waitFor(() => lane.messages.some(message => message.type === "agent.state" && message.paidRecord === "unreadable"), "the unreadable row");
  assert.deepEqual(await paidAgents("one-unreadable"), { kind: "paid-agents", agents: [{ machine: LANE_NODE_ID, agent: "paid-lane", paidRecord: "unreadable" }] });
  await checkMachines(world, lane, true);
  const id = randomUUID();
  const posted = await exchange(lane, { type: "director.inbox.request", requestId: "post", paneId: PANE_ID,
    operation: { action: "post", id, body: { kind: "decision", ticket: "CAI-6096", need: "Choose", evidence: "#3057" } } });
  assert.ok(posted?.type === "director.inbox.result" && posted.result.kind === "entry");
  const escalated = await exchange(lane, { type: "director.inbox.request", requestId: "escalate", paneId: PANE_ID,
    operation: { action: "escalate", id } });
  assert.ok(escalated?.type === "director.inbox.result" && escalated.result.kind === "entry" && escalated.result.entry.askId);
  const directorGuide = roleGuideLine("director", { name: "lane-target", nodeId: LANE_NODE_ID })!;
  const answerPrompts = () => world.actionRequests
    .filter(frame => frame.action === "agent.prompt")
    .filter(frame => !frame.payload.text.includes(directorGuide));
  assert.equal(answerPrompts().length, 0);
  const opened = await exchange(browser, { type: "operator.ask.request", requestId: "open-ask", operation: { action: "get", id: escalated.result.entry.askId } });
  assert.ok(opened?.type === "operator.ask.result" && opened.result.kind === "detail");
  const { ask } = opened.result;
  const answered = await exchange(browser, { type: "operator.ask.request", requestId: "answer-ask",
    operation: { action: "answer", id: ask.id, updatedAt: ask.updatedAt, answer: "Ship" } });
  assert.ok(answered?.type === "operator.ask.result" && answered.result.kind === "detail");
  assert.equal(answered.result.ask.delivery, "sending");
  const prompt = () => answerPrompts()[0];
  await waitFor(() => prompt() !== undefined, "the director receives the answer prompt");
  assert.partialDeepStrictEqual(prompt(), { payload: {
    paneId: PANE_ID, expectedAgent: { sessionId: SESSION_ID, terminalId: "lane-target-terminal" },
  } });
  assert.match(prompt()!.payload.text, /Ship/u);
});

void test("only the exact lane path with an admitted machine credential opens, and nothing else does", async (context) => {
  const world = await startWorld(context);
  for (const path of ["/laneXYZ", "/lane/", "/lane?x", "/%6Cane", "/LANE", "/lane/x"]) {
    assert.equal((await dialLane(world, path, machineSubprotocols(LANE_SECRET))).outcome, "refused", path);
  }
  assert.equal((await dialLane(world, "/lane", machineSubprotocols("an-unknown-secret-value"))).outcome, "refused", "unknown credential");
  assert.equal((await dialLane(world, "/lane", machineSubprotocols(LANE_SECRET), { Authorization: "Bearer x" })).outcome, "refused", "authorization header");
  const passphrase = `${SIDECAR_TOKEN_SUBPROTOCOL_PREFIX}${Buffer.from("a-browser-passphrase").toString("base64url")}`;
  assert.equal((await dialLane(world, "/lane", [SIDECAR_AUTH_SUBPROTOCOL, passphrase])).outcome, "refused", "browser passphrase");
  assert.equal((await dialLane(world, "/lane", [...machineSubprotocols(LANE_SECRET), passphrase])).outcome, "refused", "machine credential with a browser passphrase");
  assert.equal((await dialLane(world, "/lane", machineSubprotocols(LANE_SECRET))).outcome, "opened", "control: the exact path opens");
});

const reportTarget = { nodeId: LANE_NODE_ID, sessionId: SESSION_ID };
const reportRequest = "cairn-report-prompt";

function laneReport(lane: Awaited<ReturnType<typeof openLane>>, id: string, text = "REPORT lane DONE", requestId = reportRequest): void {
  lane.socket.send(JSON.stringify({ type: "session.prompt", ...reportTarget, requestId, epoch: 1,
    prompt: `${text} [send ${id}]`, takeover: true }));
}

function requestReportStatus(lane: Awaited<ReturnType<typeof openLane>>, reportId: string) {
  const requestId = `status-${reportId}-${lane.messages.length}`;
  lane.socket.send(JSON.stringify({ type: "report.status.get", ...reportTarget, requestId, reportId }));
  return requestId;
}

async function readReportStatus(lane: Awaited<ReturnType<typeof openLane>>, requestId: string) {
  const find = () => lane.messages.find(message => "requestId" in message && message.requestId === requestId);
  await waitFor(() => find() !== undefined, requestId);
  const response = find();
  assert.equal(response?.type, "report.status");
  return response;
}

function reportStatus(lane: Awaited<ReturnType<typeof openLane>>, reportId: string) {
  return readReportStatus(lane, requestReportStatus(lane, reportId));
}

type CompletingIdentity = Readonly<{
  name: string; session: string; pane: string; terminal: string; workspace: string; requestId: string; occurrence: string;
  sendId: string; laterSendId: string; reportRequest: string;
}>;

/** Subcases sharing one world each drive their own lane, so no report, row or close from one can satisfy another. */
function completingIdentity(index = 0): CompletingIdentity {
  const tail = index === 0 ? "" : `-${String(index)}`;
  return {
    name: `completing-lane${tail}`, session: `6d91c167-d0a1-4c29-b488-${(0xace2ed867193 + index).toString(16)}`,
    pane: `completing-pane${tail}`, terminal: `completing-terminal${tail}`, workspace: `completing-workspace${tail}`,
    requestId: `auto-close-fixture${tail}`, occurrence: `saved-occurrence${tail}`,
    sendId: String(5925 + index * 10).padStart(8, "0"), laterSendId: String(5926 + index * 10).padStart(8, "0"),
    reportRequest: `${reportRequest}${tail}`,
  };
}

const defaultIdentity = completingIdentity();
const completingSession = defaultIdentity.session;

function completingSnapshot(identity: CompletingIdentity): RawAgentSnapshot {
  return {
    agent: "codex", name: identity.name, role: "lane", parent_name: "lane-target", parent_node: LANE_NODE_ID,
    pane_id: identity.pane, terminal_id: identity.terminal, workspace_id: identity.workspace, agent_status: "working",
    state_change_seq: 1, agent_session: { source: "herdr:codex", agent: "codex", kind: "id", value: identity.session },
  };
}

const completingLane = completingSnapshot(defaultIdentity);

function savedCompletingLane(extra: object = {}, identity = defaultIdentity) {
  return {
    request: { requestId: identity.requestId, nodeId: LANE_NODE_ID, name: identity.name, kind: "codex" },
    id: identity.requestId, principal: "fixture", digest: "digest", phase: "live", workingDirectory: "C:/work/lane",
    binding: { paneId: identity.pane, terminalId: identity.terminal, workspaceId: identity.workspace }, oneShot: true,
    live: { occurrenceId: identity.occurrence, sessionId: identity.session, confirmed: true }, ...extra,
  };
}

function endCompletingTurn(world: World, identity = defaultIdentity): void {
  world.control.send(agentList("idle", [{ ...completingSnapshot(identity), agent_status: "done", state_change_seq: 2 }]));
}

function doneReportOf(identity: CompletingIdentity): string {
  return `${identity.name} to lane-target: DONE ${"a".repeat(40)} none\nImplemented close timing`;
}

const doneReport = doneReportOf(defaultIdentity);

function setReportParentRole(world: World, role: "lane" | "orchestrator"): void {
  const store = new SenderIdentityStore({ path: `${world.config.sidecar.fleet!.statePath}.sender-identity.sqlite` });
  try { store.setRole({ kind: "session", node: LANE_NODE_ID, value: JSON.stringify(["claude", SESSION_ID]) }, role); } finally { store.close(); }
}
async function autoCloseWorld(context: TestContext, options: NonNullable<Parameters<typeof startWorld>[2]> = {},
  source: RawAgentSnapshot = completingLane) {
  return (await autoCloseHost(context, { reportParentRole: "lane", ...options })).attach(defaultIdentity, source);
}

/**
 * One composed host for auto-close cases. Subcases sharing it run through `subcase`, with their own identity: they share
 * its timers and parent pane, so each ends only after its work settles (a notice seen at the connector is still pending).
 */
async function autoCloseHost(context: TestContext, options: NonNullable<Parameters<typeof startWorld>[2]> = {}) {
  const timer = new ManualSourceTimer();
  const diagnostics: string[] = [];
  let now = 0;
  const world = await startWorld(context, undefined, { closesLanes: true, savedLanes: [savedCompletingLane()], ...options,
    diagnostics, timing: { fenceReadinessClock: () => now, fenceReadinessTimer: (callback, delay) => {
      const handle = timer.setTimeout(callback, delay);
      return () => timer.clearTimeout(handle);
    } } });
  if (options.reportParentRole !== undefined) setReportParentRole(world, options.reportParentRole);
  const lane = await openLane(world);
  lane.socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "auto-close-feed" }));
  const advance = (milliseconds: number) => { now += milliseconds; timer.advance(milliseconds); };
  const connectorIdle = () => world.sidecar.connectorUplink?.actionDispatcher.pendingCount(LANE_NODE_ID) === 0;
  const waitForParentDelivery = (delivered: () => boolean, description: string, messages = lane.messages) => waitFor(() => {
    if (delivered()) return true;
    const parent = messages.findLast(message => message.type === "agent.state" && message.sessionId === SESSION_ID);
    if (parent?.state === "waiting" && timer.timeoutDelays().includes(OCCUPIED_LINE_RETRY_MS)
      && connectorIdle()) {
      context.diagnostic("Stepped the held parent delivery retry");
      advance(OCCUPIED_LINE_RETRY_MS);
    }
    return false;
  }, description);
  const attach = async (identity: CompletingIdentity, source: RawAgentSnapshot = completingSnapshot(identity)) => {
    const sender = () => lane.messages.filter(message => message.type === "agent.state").findLast(message => message.sessionId === identity.session);
    const closes = () => world.actionRequests.filter(request => request.action === "pane.close" && request.payload.paneId === identity.pane);
    const reopenNotices = () => world.actionRequests.filter(request => request.action === "agent.prompt"
      && request.payload.text.includes(`lane reopen ${identity.name} --machine`));
    const laneDiagnostics = () => diagnostics.filter(line => line.includes(`"sessionId":"${identity.session}"`));
    const savedPhase = () => {
      const database = new DatabaseSync(`${world.config.sidecar.fleet!.statePath}.lane-attempts.sqlite`, { readOnly: true });
      try {
        return database.prepare("SELECT json_extract(state, '$.phase') AS phase FROM lane_attempts WHERE request_id = ?")
          .get(identity.requestId)?.phase;
      } finally { database.close(); }
    };
    // A reset missed by another subcase shows up here by name rather than as a pass from leftover state.
    assert.deepEqual(timer.timeoutDelays(), [], `no timer is pending before ${identity.name} attaches`);
    assert.equal(sender(), undefined, `${identity.name} has no feed record yet`);
    assert.deepEqual([...closes(), ...reopenNotices()], [], `${identity.name} has no close or reopen notice yet`);
    assert.deepEqual(laneDiagnostics(), [], `${identity.name} has no auto-close decision yet`);
    assert.equal(world.actionRequests.some(request => request.action === "agent.prompt"
      && request.payload.text.includes(`[send ${identity.sendId}]`)), false, `no report from ${identity.name} was written yet`);
    world.control.send(agentList("idle", [source]));
    await waitFor(() => sender()?.type === "agent.state", "the lane appears in the feed");
    const finish = async () => {
      endCompletingTurn(world, identity);
      await waitFor(() => sender()?.state !== "running", "the turn ends");
    };
    const send = async (text = doneReportOf(identity), id = identity.sendId, request = identity.reportRequest) => {
      laneReport(lane, id, text, request);
      await waitForParentDelivery(() => replyTo(lane.messages, request, "prompt.delivered") !== undefined, "the report was written");
    };
    const depart = async () => {
      const occurrence = sender();
      assert.ok(occurrence?.type === "agent.state");
      world.control.send(serializeFrame({ type: "connector.feed", event: { event: "pane.closed",
        data: { pane_id: identity.pane, workspace_id: identity.workspace } } }));
      await waitFor(() => lane.messages.some(message => message.type === "agent.gone" && message.occurrenceId === occurrence.occurrenceId),
        "the feed confirms departure");
    };
    const released = () => lane.messages.some(message => message.type === "lease.released" && message.sessionId === identity.session);
    const skipped = () => laneDiagnostics().some(line => line.includes('"action":"skip"'));
    return { world, lane, timer, diagnostics, laneDiagnostics, identity, advance, sender, finish, send, closes, depart, reopenNotices, released,
      skipped, savedPhase, waitForParentDelivery, connectorIdle };
  };
  const subcase = (context: TestContext, label: string, identity: CompletingIdentity,
    body: (rig: Awaited<ReturnType<typeof attach>>) => Promise<void>) => context.test(label, async () => {
    await body(await attach(identity));
    await waitFor(() => timer.timeoutDelays().length === 0, `${identity.name}'s timers clear`);
  });
  return { world, lane, timer, advance, attach, subcase };
}

void test("a written DONE closes at 30 seconds and announces a reopen only after departure", async (context) => {
  const { world, lane, timer, diagnostics, sender, finish, send, closes, waitForParentDelivery } = await autoCloseWorld(context,
    { savedLanes: [savedCompletingLane({ replyFields: { permissionMode: "bypass" } })] });
  await send();
  assert.equal(timer.timeoutDelays().includes(30_000), false);
  await finish();
  assert.ok(timer.timeoutDelays().includes(30_000), diagnostics.filter(line => line.includes("lane-auto-close")).join("\n") || "the DONE arms after the turn ends");
  timer.advance(29_999);
  assert.deepEqual(closes(), []);
  timer.advance(1);
  await waitFor(() => closes().length === 1, "the pane close reaches its connector");
  await waitFor(() => lane.messages.some(message => message.type === "lease.released" && message.sessionId === completingSession),
    "accepted close releases its session lease");
  assert.equal(world.actionRequests.filter(request => request.action === "agent.prompt").length, 1);
  const occurrence = sender();
  assert.ok(occurrence?.type === "agent.state");
  world.control.send(serializeFrame({ type: "connector.feed", event: { event: "pane.closed",
    data: { pane_id: completingLane.pane_id, workspace_id: completingLane.workspace_id } } }));
  const closeNotice = () => world.actionRequests.find(request => request.action === "agent.prompt" && request.payload.text.includes("lane reopen"));
  await waitForParentDelivery(() => closeNotice() !== undefined, "the parent gets a close notice after the pane departs");
  const notice = closeNotice();
  assert.ok(notice?.action === "agent.prompt");
  assert.match(notice.payload.text, /cairn lane reopen completing-lane --machine lane-member --brief <file>/u);
  assert.match(notice.payload.text, /bypass.*Implemented close timing/su);
  assert.doesNotMatch(notice.payload.text, /--bypass/u);
  const database = new DatabaseSync(`${world.config.sidecar.fleet!.statePath}.lane-attempts.sqlite`, { readOnly: true });
  try {
    const row = database.prepare("SELECT json_extract(state, '$.phase') AS phase, json_extract(state, '$.endedAt') AS ended FROM lane_attempts").get();
    assert.equal(row?.phase, "done");
    assert.ok(typeof row.ended === "string" && Number.isFinite(Date.parse(row.ended)));
  } finally { database.close(); }
  for (const takeover of [true, false]) {
    const requestId = `send-to-closed-${String(takeover)}`;
    lane.socket.send(JSON.stringify({ type: "session.prompt", nodeId: LANE_NODE_ID, sessionId: completingSession,
      occurrenceId: occurrence.occurrenceId, requestId, epoch: 1, prompt: "Follow-up", takeover }));
    await waitFor(() => replyTo(lane.messages, requestId, "error") !== undefined, "the closed lane refuses the send");
    assert.partialDeepStrictEqual(replyTo(lane.messages, requestId, "error"), { code: "not-found",
      message: "Lane closed. Run cairn lane reopen completing-lane --machine lane-member --brief <file>" });
  }
});

void test("a DONE sent as a message holds off the no-report notice and closes its one-shot lane once delivered", async (context) => {
  const agent = { node: LANE_NODE_ID, agentKind: "claude", sessionId: SESSION_ID, name: "lane-target" };
  // The parent's screen is read before the message is typed, so holding that read keeps the message waiting.
  let reading = false;
  const held: ConnectorActionRequestFrame[] = [];
  const host = await autoCloseHost(context, {
    // What a connector needs to type only into the terminal and conversation it was told.
    reportParentRole: "lane", boundPrompt: true, terminals: true,
    holdReply: (request) => {
      const hold = !reading && request.action === "pane.read" && request.payload.paneId === PANE_ID;
      if (hold) held.push(request);
      return hold;
    },
    savedMessages: [{ id: "lane-done-message", senderKey: "lane", written: "--parent", question: false, text: `DONE ${"a".repeat(40)} none\nImplemented close timing`,
      targetKey: `${LANE_NODE_ID}:${SESSION_ID}`, target: agent,
      sender: { node: LANE_NODE_ID, agentKind: "codex", sessionId: completingSession, name: defaultIdentity.name, role: "lane" } }],
  });
  const rig = await host.attach(defaultIdentity, completingLane);
  const typed = () => rig.world.actionRequests.filter((request) => request.action === "agent.prompt").map((request) => request.payload.text);
  await rig.finish();
  await waitFor(() => held.length > 0, "the parent's screen is being read");
  assert.deepEqual(typed(), [], "a waiting message is the lane's report, so no notice goes out");
  reading = true;
  const composer = await readFile(new URL("./fixtures/prompt/claude-windows-idle.txt", import.meta.url), "utf8");
  for (const request of held) rig.world.control.send(serializeFrame({ type: "connector.action.reply", requestId: request.requestId,
    action: "pane.read", outcome: "ok", result: { text: composer, truncated: false } }));
  await waitFor(() => rig.timer.timeoutDelays().includes(30_000), "the delivered DONE arms the close");
  assert.equal(typed().length, 1);
  assert.match(typed()[0]!, /^\[cairn-sender: [^\n]*\]\nDONE /u);
  // The next list asks about the held finish again.
  endCompletingTurn(rig.world);
  rig.advance(30_000);
  await waitFor(() => rig.closes().length === 1, "the lane's pane is closed");
  await rig.depart();
  // The parent's notices are typed in order, so one about a missing report would stand before this one.
  await rig.waitForParentDelivery(() => typed().some(text => text.includes("lane reopen")), "the parent hears that the lane closed");
  assert.equal(typed().length, 2, typed().join("\n---\n"));
});

void test("a stored cairn-report closes a one-shot lane without a missing-report notice", async (context) => {
  const rig = await autoCloseWorld(context), holder = await openLane(rig.world, undefined, OTHER_SECRET);
  holder.socket.send(JSON.stringify({ type: "lease.claim", requestId: "hold-done", ...reportTarget }));
  await waitFor(() => replyTo(holder.messages, "hold-done", "lease.granted") !== undefined, "the parent lease is held");
  const report = rig.send(); await waitFor(() => rig.diagnostics.some(line => line.includes("report arrived")), "the DONE queues behind the lease");
  setReportParentRole(rig.world, "orchestrator"); await rig.finish(); await report; holder.socket.close();
  assert.deepEqual([(await reportStatus(rig.lane, rig.identity.sendId))?.status, rig.world.actionRequests.some(request => request.action === "agent.prompt"),
    rig.timer.timeoutDelays().includes(30_000), replyTo(rig.lane.messages, rig.identity.reportRequest, "error") ?? replyTo(rig.lane.messages, rig.identity.reportRequest, "prompt.pending")],
    ["written", false, true, undefined]);
  rig.advance(30_000); await waitFor(() => rig.closes().length === 1, "the stored DONE closes the lane");
  const db = new DatabaseSync(rig.world.config.sidecar.fleet!.statePath + DIRECTOR_INBOX_SUFFIX);
  const entries = () => db.prepare("SELECT box, json_extract(record, '$.text') AS text FROM inbox_entries ORDER BY seq").all();
  try {
    db.exec("CREATE TRIGGER hold_notice BEFORE INSERT ON inbox_entries WHEN json_extract(NEW.record, '$.source') = 'host' BEGIN SELECT raise(ABORT, 'hold notice'); END");
    await rig.depart(); await waitFor(() => rig.diagnostics.some(line => line.includes("hold notice")), "the inbox write was refused");
    laneReport(rig.lane, rig.identity.laterSendId, "Follow-up", "behind-notice");
    assert.equal((await reportStatus(rig.lane, rig.identity.laterSendId)).status, "written", "the report passes the deferred notice");
    db.exec("DROP TRIGGER hold_notice"); rig.advance(Math.min(...rig.timer.timeoutDelays())); await waitFor(() => entries().length >= 3, "the reopen notice reaches the inbox");
    assert.deepEqual(entries().map(row => row.box), ["lanes", "lanes", "lanes"]); assert.match(JSON.stringify(entries()), /Implemented close timing.*lane reopen/u);
    rig.lane.socket.send(JSON.stringify({ ...reportTarget, type: "session.prompt", requestId: "image-report", epoch: 1, takeover: true, prompt: "Image", attachments: [{ data: "iVBORw0KGgo=" }] }));
    await rig.waitForParentDelivery(() => (["error", "prompt.delivered"] as const)
      .some(type => replyTo(rig.lane.messages, "image-report", type) !== undefined), "the attachment route answers");
    assert.equal(entries().length, 3);
  } finally { db.close(); }
});
void test("the composed host stores a lane message in its orchestrator inbox without typing", async (context) => {
  const rig = await autoCloseWorld(context, { boundPrompt: true, terminals: true, reportParentRole: "orchestrator" });
  rig.lane.socket.send(JSON.stringify({ type: "agent.message.request", requestId: "lane-message", parent: true, question: false,
    text: "hello", senderRef: { kind: "pane", value: completingLane.pane_id } }));
  await waitFor(() => replyTo(rig.lane.messages, "lane-message", "agent.message.result") !== undefined, "the host answers");
  assert.partialDeepStrictEqual(replyTo(rig.lane.messages, "lane-message", "agent.message.result"),
    { outcome: "delivered", target: { name: "lane-target", machine: LANE_NODE_ID } });
  assert.equal(rig.world.actionRequests.some(request => request.action === "agent.prompt"), false);
  const db = new DatabaseSync(rig.world.config.sidecar.fleet!.statePath + DIRECTOR_INBOX_SUFFIX, { readOnly: true });
  try {
    assert.partialDeepStrictEqual(db.prepare(`SELECT box, json_extract(record, '$.senderName') AS sender,
      json_extract(record, '$.text') AS text FROM inbox_entries`).all(), [{ box: "lanes", sender: "completing-lane", text: "hello" }]);
  } finally { db.close(); }
});

void test("the composed host reads the predecessor inbox and routes new parent mail to the successor", async context => {
  const rig = await autoCloseWorld(context, { boundPrompt: true, terminals: true, reportParentRole: "orchestrator" });
  const state = rig.world.config.sidecar.fleet!.statePath;
  const predecessor = { kind: "session", node: LANE_NODE_ID, value: JSON.stringify(["claude", SESSION_ID]) } as const;
  const successor = { kind: "session", node: LANE_NODE_ID, value: JSON.stringify(["codex", "successor-session"]) } as const;
  const send = async (requestId: string) => {
    rig.lane.socket.send(JSON.stringify({ type: "agent.message.request", requestId, parent: true, question: false,
      text: requestId, senderRef: { kind: "pane", value: completingLane.pane_id } }));
    await waitFor(() => replyTo(rig.lane.messages, requestId, "agent.message.result") !== undefined, "the host answers");
    return replyTo(rig.lane.messages, requestId, "agent.message.result");
  };
  assert.partialDeepStrictEqual(await send("before-switch"), { outcome: "delivered" });
  const asks = new DatabaseSync(`${state}.operator-asks`);
  const roles = new SenderIdentityStore({ path: `${state}.sender-identity.sqlite` });
  try {
    asks.prepare("INSERT INTO harness_switches VALUES (?, ?, ?, ?)").run("switch", predecessor.value,
      JSON.stringify({ predecessor: { ref: predecessor, sessionRef: predecessor, name: "lane-target", agentId: "lane-target-terminal" },
        children: [{ kind: "session", node: LANE_NODE_ID, value: JSON.stringify(["codex", completingSession]) }] }),
      JSON.stringify({ ref: successor, sessionRef: successor, name: "next-orch", agentId: "next-terminal" }));
    roles.setRole(successor, "orchestrator");
  } finally { roles.close(); asks.close(); }
  rig.world.control.send(agentList("idle", [completingLane, { ...completingLane, terminal_id: "next-terminal", name: "next-orch",
    pane_id: "next-pane", workspace_id: "next-workspace", agent: "codex",
    agent_session: { source: "herdr:codex", agent: "codex", kind: "id", value: "successor-session" } }]));
  await waitFor(() => rig.lane.messages.some(message => message.type === "agent.state" && message.sessionId === "successor-session"), "the successor appears");
  assert.partialDeepStrictEqual(await send("after-switch"), { outcome: "delivered", target: { name: "next-orch" } });
  rig.lane.socket.send(JSON.stringify({ type: "agent.inbox.request", requestId: "next-inbox", paneId: "next-pane", operation: { action: "read", box: "lanes" } }));
  await waitFor(() => replyTo(rig.lane.messages, "next-inbox", "agent.inbox.result") !== undefined, "the successor inbox answers");
  const reply = replyTo(rig.lane.messages, "next-inbox", "agent.inbox.result");
  assert.ok(reply?.type === "agent.inbox.result" && reply.result.kind === "entries");
  assert.deepEqual(reply.result.entries.map(entry => entry.text).sort(), ["after-switch", "before-switch"]);
});

void test("a composed host restates saved parents at startup and refuses the replaced spawn parent", async context => {
  const predecessor = { kind: "session", node: LANE_NODE_ID, value: JSON.stringify(["claude", SESSION_ID]) } as const;
  const successor = { kind: "session", node: LANE_NODE_ID, value: JSON.stringify(["codex", "successor-session"]) } as const;
  const child = { ...completingLane, parent_link: { ref: predecessor, label: "lane-target" } };
  const restated: Array<NonNullable<RawAgentSnapshot["parent_link"]>["ref"] | undefined> = [];
  const restate: unknown = Reflect.get(FeedConsumer.prototype, "restateSuccessorParents");
  assert.ok(typeof restate === "function");
  context.mock.method(FeedConsumer.prototype, "restateSuccessorParents", function (this: FeedConsumer) {
    let replaying = true;
    const unsubscribe = this.subscribe(({ message }) => {
      if (!replaying && message.type === "agent.state" && message.sessionId === completingSession) restated.push(message.parentRef);
    });
    replaying = false;
    try { Reflect.apply(restate, this, []); } finally { unsubscribe(); }
  });
  const world = await startWorld(context, undefined, {
    feedSources: [{ nodeId: OTHER_NODE_ID, subscribe(listener, lifecycle) {
      lifecycle.open(1);
      listener({ event: "agent.list", agents: [child] });
      return () => {};
    } }],
    beforeCompose(statePath) {
      const database = openAsks(`${statePath}.operator-asks`);
      try {
        database.prepare("INSERT INTO harness_switches VALUES (?, ?, ?, ?)").run("switch", predecessor.value,
          JSON.stringify({ predecessor: { ref: predecessor, sessionRef: predecessor }, children: [] }),
          JSON.stringify({ ref: successor, sessionRef: successor }));
      } finally { database.close(); }
    },
  });
  setReportParentRole(world, "orchestrator");
  world.control.send(agentList("idle", [child]));
  const browser = await openBrowser(world);
  browser.socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "feed" }));
  const lane = () => browser.messages.findLast(message => message.type === "agent.state" && message.sessionId === completingSession
    && message.nodeId === LANE_NODE_ID);
  await waitFor(() => lane() !== undefined, "the lane is listed");
  assert.partialDeepStrictEqual(lane(), { parentRef: successor });
  assert.deepEqual(restated, [successor], "composition republishes the early lane with its saved successor");
  browser.socket.send(JSON.stringify({ type: "agent.spawn", requestId: "start", nodeId: LANE_NODE_ID, name: "worker", kind: "claude",
    workingDirectory: "/repo", parentAgentId: "lane-target-terminal" }));
  await waitFor(() => browser.messages.some(message => "requestId" in message && message.requestId === "start"), "the start answers");
  assert.partialDeepStrictEqual(replyTo(browser.messages, "start", "error"),
    { message: "Parent agent lane-target-terminal is not live on machine lane-member" });
});

async function orchestratorWakeWorld(context: TestContext, requireIdleComposer?: true) {
  const now = Date.now();
  context.mock.timers.enable({ apis: ["Date"], now });
  const rig = await autoCloseWorld(context, { ...(requireIdleComposer === true ? { requireIdleComposer, boundPrompt: true } : {}),
    reportParentRole: "orchestrator" });
  const send = async (requestId: string, urgent?: LiveFault) => {
    rig.lane.socket.send(JSON.stringify({ type: "agent.message.request", requestId, parent: true, question: false, urgent,
      text: requestId, senderRef: { kind: "pane", value: completingLane.pane_id } }));
    await waitFor(() => replyTo(rig.lane.messages, requestId, "agent.message.result") !== undefined, "the host answers");
    const result = replyTo(rig.lane.messages, requestId, "agent.message.result");
    assert.partialDeepStrictEqual(result, { outcome: "delivered" });
    return result;
  };
  const entries = () => {
    const db = new DatabaseSync(rig.world.config.sidecar.fleet!.statePath + DIRECTOR_INBOX_SUFFIX, { readOnly: true });
    try {
      return db.prepare("SELECT box, json_extract(record, '$.text') AS text, read_at, wake_problem FROM inbox_entries ORDER BY seq").all();
    } finally { db.close(); }
  };
  let stepped = now;
  const advance = async (milliseconds: number) => {
    await waitFor(rig.connectorIdle, "connector replies settle before stepping the wake clock");
    stepped += milliseconds;
    context.mock.timers.setTime(stepped);
    rig.advance(milliseconds);
  };
  const prompts = () => rig.world.actionRequests.filter(request => request.action === "agent.prompt");
  return { ...rig, send, entries, advance, prompts };
}

void test("the composed host wakes an orchestrator after gathering lane mail and starts a fresh gather after read", async (context) => {
  const rig = await orchestratorWakeWorld(context, true);
  await rig.send("first lane message");
  assert.partialDeepStrictEqual(rig.entries(), [{ box: "lanes", text: "first lane message", read_at: null }]);
  assert.ok(rig.timer.timeoutDelays().includes(15_000), "lane mail schedules a 15-second wake");
  const cairnId = randomUUID();
  rig.world.control.send(agentList("idle", [completingLane], undefined, cairnId));
  await waitFor(() => rig.lane.messages.some(message => message.type === "agent.state" && message.cairnAgentId === cairnId),
    "the orchestrator gains a bound identity while its session-addressed mail waits");
  await rig.advance(14_999);
  assert.deepEqual(rig.prompts(), []);
  await rig.advance(1);
  await waitFor(() => rig.timer.timeoutDelays().includes(900_000) || rig.entries()[0]?.wake_problem !== null,
    "the first wake settles and arms its unread retry");
  assert.equal(rig.entries()[0]?.wake_problem, null);
  assert.equal(rig.prompts().length, 1);
  const firstPrompt = rig.prompts()[0]?.payload;
  assert.partialDeepStrictEqual(firstPrompt, { paneId: PANE_ID, requireIdleComposer: true, expectedAgent: { sessionId: SESSION_ID } });
  assert.equal(firstPrompt?.text.split("\n").at(-1), "Inbox waiting. Run the shell command cairn agent inbox read.");

  rig.lane.socket.send(JSON.stringify({ type: "agent.inbox.request", requestId: "read", paneId: PANE_ID, operation: { action: "read" } }));
  await waitFor(() => replyTo(rig.lane.messages, "read", "agent.inbox.result") !== undefined, "the inbox read answers");
  assert.partialDeepStrictEqual(replyTo(rig.lane.messages, "read", "agent.inbox.result"), { result: { kind: "entries" } });
  assert.ok(rig.entries()[0]?.read_at);
  assert.equal(rig.timer.timeoutDelays().includes(900_000), false, "reading cancels the unread retry");
  await rig.send("second lane message");
  assert.ok(rig.timer.timeoutDelays().includes(15_000), "later lane mail gets a fresh gather");
  await rig.advance(15_000);
  await waitFor(() => rig.prompts().length === 2 || rig.entries()[1]?.wake_problem !== null, "the second wake reaches the connector");
  assert.equal(rig.entries()[1]?.wake_problem, null);
  assert.equal(rig.prompts().length, 2);
});

void test("the composed host returns the immediate guarded urgent prompt receipt", async context => {
  const rig = await orchestratorWakeWorld(context, true);
  const urgent = { kind: "live-fault", reason: "Service stopped" } as const;
  const result = await rig.send("live fault", urgent);
  assert.partialDeepStrictEqual(result, { urgentPrompt: "typed" });
  assert.equal(rig.prompts().length, 1);
  const prompt = rig.prompts()[0]!.payload;
  assert.partialDeepStrictEqual(prompt, { requireIdleComposer: true });
  assert.match(prompt.text, /cairn-sender: your-lane name=completing-lane/u);
  assert.match(prompt.text, /cairn agent inbox ack [a-f0-9-]+/u);
  assert.equal(rig.entries().length, 1);
  await rig.send("live fault", urgent);
  assert.equal(rig.prompts().length, 1);
});

void test("the composed host records an orchestrator wake problem for a connector without the idle composer capability", async (context) => {
  const rig = await orchestratorWakeWorld(context);
  await rig.send("lane message for older connector");
  assert.ok(rig.timer.timeoutDelays().includes(15_000), "lane mail schedules a 15-second wake");
  await rig.advance(15_000);
  await waitFor(() => rig.entries()[0]?.wake_problem !== null, "the host records the wake problem");
  assert.equal(rig.entries()[0]?.wake_problem, "Connector cannot check the idle composer");
  assert.deepEqual(rig.prompts(), []);
});

/** Sends to the parent once the host knows the sender, and gives back the answer. */
async function answerToParent(rig: Awaited<ReturnType<typeof autoCloseHost>>) {
  rig.world.control.send(agentList("idle", [completingLane]));
  const answers = () => rig.lane.messages.filter((message) => message.type === "agent.message.result");
  let asked = 0;
  // The list arrives on its own; until it has, the host knows no agent in the sender's pane.
  await waitFor(() => {
    const last = answers().at(-1);
    if (last !== undefined && last.reason !== "your pane does not hold exactly one agent") return true;
    if (answers().length === asked) {
      rig.lane.socket.send(JSON.stringify({ type: "agent.message.request", requestId: `to-terminal-${String(asked += 1)}`, parent: true,
        question: false, text: "hello", senderRef: { kind: "pane", value: completingLane.pane_id } }));
    }
    return false;
  }, "the host knows the sender");
  return answers().at(-1);
}

void test("a message to a parent in a recorded terminal's pane is refused by the composed host", async (context) => {
  const rig = await autoCloseHost(context, { terminalPane: true });
  assert.partialDeepStrictEqual(await answerToParent(rig), { outcome: "refused", reason: "your parent can't be reached" });
  assert.deepEqual(rig.world.actionRequests.filter((request) => request.action === "agent.prompt"), []);
});

void test("a DONE written after turn end gets a full close window from its receipt", async (context) => {
  const rig = await autoCloseWorld(context, { holdReply: request => request.action === "agent.prompt" });
  laneReport(rig.lane, "00005925", doneReport);
  await rig.waitForParentDelivery(() => rig.world.actionRequests.some(request => request.action === "agent.prompt"), "report reaches the connector");
  await rig.finish();
  assert.equal(rig.timer.timeoutDelays().includes(30_000), false);
  rig.advance(1_000);
  const request = rig.world.actionRequests.find(request => request.action === "agent.prompt");
  assert.ok(request);
  rig.world.control.send(serializeFrame({ type: "connector.action.reply", requestId: request.requestId,
    action: "agent.prompt", outcome: "ok", result: { accepted: true } }));
  await waitFor(() => replyTo(rig.lane.messages, reportRequest, "prompt.delivered") !== undefined, "late write receipt");
  rig.advance(29_999);
  assert.deepEqual(rig.closes(), []);
  rig.advance(1);
  await waitFor(() => rig.closes().length === 1, "the later receipt's full window ends");
});

void test("an unconfirmed close records departure and offers reopen regardless of receipt order", async (context) => {
  const orders = ["departure first", "unknown reply first", "departure survives the observation deadline"] as const;
  const identities = orders.map((_order, index) => completingIdentity(index + 1));
  const host = await autoCloseHost(context, { reportParentRole: "lane", savedLanes: identities.map(identity => savedCompletingLane({}, identity)),
    holdReply: request => request.action === "pane.close", killTiming: { deadlineMilliseconds: 1_000, daemonCallTimeoutMilliseconds: 5_000 } });
  for (const [index, order] of orders.entries()) await host.subcase(context, order, identities[index]!, async ({
    world, timer, advance, finish, send, closes, depart, reopenNotices, released, skipped, savedPhase, waitForParentDelivery }) => {
    assert.equal(savedPhase(), "live");
    await send();
    await finish();
    advance(30_000);
    await waitFor(() => closes().length === 1, "the close is sent");
    const request = closes()[0]!;
    assert.ok(timer.timeoutDelays().includes(1_000));
    if (order !== "unknown reply first") await depart();
    const stillWatchingAfterDeparture = timer.timeoutDelays().includes(1_000);
    if (order === "departure survives the observation deadline") {
      assert.deepEqual(reopenNotices(), []);
      advance(1_000);
    }
    world.control.send(serializeFrame({ type: "connector.action.reply", requestId: request.requestId,
      action: "pane.close", outcome: "unknown" }));
    await waitFor(released, "the unknown reply releases the session lease");
    if (order === "unknown reply first") {
      assert.deepEqual(reopenNotices(), []);
      await depart();
    }
    await waitForParentDelivery(() => reopenNotices().length > 0 || skipped(), "the auto-close attempt settles");
    assert.equal(savedPhase(), "done");
    assert.equal(reopenNotices().length, 1);
    if (order === "departure survives the observation deadline") assert.equal(stillWatchingAfterDeparture, false);
  });
});

void test("a pre-send budget refusal cannot claim an independent departure", async (context) => {
  const rig = await autoCloseWorld(context, { killTiming: { deadlineMilliseconds: 1_000, daemonCallTimeoutMilliseconds: 1 },
    minimumActionBudgetMs: 2 });
  await rig.send();
  await rig.finish();
  rig.advance(30_000);
  await waitFor(rig.released, "the locally refused close releases its lease");
  assert.deepEqual(rig.closes(), []);
  const watchSurvivedRefusal = rig.timer.timeoutDelays().includes(1_000);
  await rig.depart();
  await rig.waitForParentDelivery(() => rig.skipped() || rig.reopenNotices().length > 0, "the close decision is visible");
  assert.deepEqual(rig.reopenNotices(), []);
  assert.equal(rig.savedPhase(), "live");
  assert.equal(watchSurvivedRefusal, false);
});

void test("a connector refusal cannot claim a departure observed while its reply was pending", async (context) => {
  const rig = await autoCloseWorld(context, { holdReply: request => request.action === "pane.close" });
  await rig.send();
  await rig.finish();
  rig.advance(30_000);
  await waitFor(() => rig.closes().length === 1, "the close is sent");
  await rig.depart();
  rig.world.control.send(serializeFrame({ type: "connector.action.reply", requestId: rig.closes()[0]!.requestId,
    action: "pane.close", outcome: "refused", reason: { code: "budget-expired" } }));
  await rig.waitForParentDelivery(() => rig.skipped() || rig.reopenNotices().length > 0, "the connector refusal settles");
  await waitFor(rig.released, "the connector refusal releases the lease");
  assert.deepEqual(rig.reopenNotices(), []);
  assert.equal(rig.savedPhase(), "live");
});

void test("an unknown close without departure expires and leaves no watch across a feed reset", async (context) => {
  const rig = await autoCloseWorld(context, { holdReply: request => request.action === "pane.close" });
  await rig.send();
  await rig.finish();
  const target = rig.sender();
  const parent = rig.lane.messages.find(message => message.type === "agent.state" && message.sessionId === SESSION_ID);
  assert.ok(target?.type === "agent.state" && parent?.type === "agent.state");
  rig.advance(30_000);
  await waitFor(() => rig.closes().length === 1, "the close is sent");
  rig.world.control.send(serializeFrame({ type: "connector.action.reply", requestId: rig.closes()[0]!.requestId,
    action: "pane.close", outcome: "unknown" }));
  await waitFor(rig.released, "the unknown reply releases the session lease");
  rig.advance(9_999);
  assert.equal(rig.skipped(), false);
  rig.advance(1);
  assert.ok(rig.diagnostics.some(line => line.includes('"reason":"departure-unconfirmed"')));
  await rig.waitForParentDelivery(() => rig.world.actionRequests.some(request => request.action === "agent.prompt"
    && request.payload.text.includes("stays open: the close was not confirmed.")), "the parent hears why it stays open");
  await waitFor(() => rig.timer.timeoutDelays().length === 0, "the notice settles");
  assert.equal(rig.savedPhase(), "live");
  rig.world.control.send(serializeFrame({ type: "connector.feed.status", status: "feed-unavailable" }));
  rig.world.control.send(serializeFrame({ type: "connector.feed.status", status: "feed-available" }));
  rig.world.control.send(agentList("idle"));
  rig.world.control.send(agentList("working"));
  await waitFor(() => rig.lane.messages.some(message => message.type === "agent.state" && message.sessionId === SESSION_ID
    && message.occurrenceId !== parent.occurrenceId && message.state === "running"), "the feed has processed the lists after reset");
  assert.ok(!rig.lane.messages.some(message => message.type === "agent.gone" && message.occurrenceId === target.occurrenceId));
  assert.deepEqual(rig.reopenNotices(), []);
});

void test("non-DONE, missing or mismatched senders, and non-lane roles never arm", async (context) => {
  const cases = [
    { label: "non-DONE", text: doneReport.replace(" none", " none extra") },
    { label: "unprefixed", text: doneReport.split(": ")[1]! },
    { label: "mismatched sender", text: doneReport.replace("completing-lane", "other-lane") },
    { label: "different parent", text: doneReport, source: { ...completingLane, parent_name: "different-parent" } },
    { label: "orchestrator", text: doneReport, source: { ...completingLane, role: "orchestrator" } as const },
    { label: "director", text: doneReport, source: { ...completingLane, role: "director" } as const },
  ];
  for (const { label, text, source } of cases) await context.test(label, async sub => {
    const rig = await autoCloseWorld(sub, undefined, source);
    await rig.send(text);
    await rig.finish();
    assert.equal(rig.timer.timeoutDelays().includes(30_000), false);
    rig.advance(30_000);
    assert.deepEqual(rig.closes(), []);
  });
});

void test("a later turn permanently cancels the close even if it writes its own DONE", async (context) => {
  const rig = await autoCloseWorld(context);
  await rig.send();
  await rig.finish();
  assert.ok(rig.timer.timeoutDelays().includes(30_000));
  rig.world.control.send(agentList("idle", [{ ...completingLane, state_change_seq: 3 }]));
  await waitFor(() => rig.sender()?.state === "running", "later turn starts");
  assert.ok(rig.diagnostics.some(line => line.includes('"reason":"later-turn"')));
  await rig.send(doneReport, "00005926", "later-done");
  rig.world.control.send(agentList("idle", [{ ...completingLane, agent_status: "done", state_change_seq: 4 }]));
  await waitFor(() => rig.sender()?.state !== "running", "later turn finishes");
  assert.equal(rig.timer.timeoutDelays().includes(30_000), false);
  rig.advance(30_000);
  assert.deepEqual(rig.closes(), []);
});

void test("a delivered follow-up cancels auto-close before the feed observes a new turn", async (context) => {
  const writes = [
    { label: "prompt pending", message: { type: "session.prompt", prompt: "/follow-up" }, receipt: "prompt.delivered" },
    { label: "raw input", message: { type: "session.input", data: "Follow-up" }, receipt: "input.accepted" },
    { label: "terminal submit", message: { type: "session.keys", data: "Follow-up\r" }, receipt: "keys.accepted" },
  ];
  const identities = writes.map((_write, index) => completingIdentity(index + 1));
  const host = await autoCloseHost(context, { reportParentRole: "lane", savedLanes: identities.map(identity => savedCompletingLane({}, identity)) });
  for (const [index, { label, message, receipt }] of writes.entries()) await host.subcase(context, label, identities[index]!, async rig => {
    assert.equal(rig.savedPhase(), "live");
    await rig.send();
    await rig.finish();
    assert.ok(rig.timer.timeoutDelays().includes(30_000));
    const browser = await openBrowser(rig.world);
    const occurrence = rig.sender();
    assert.equal(occurrence?.type, "agent.state");
    const target = { nodeId: LANE_NODE_ID, sessionId: rig.identity.session };
    const response = async (requestId: string, type: string) => {
      await waitFor(() => replyTo(browser.messages, requestId, type) !== undefined, `${requestId} returns ${type}`);
      return replyTo(browser.messages, requestId, type);
    };
    browser.socket.send(JSON.stringify({ type: "lease.claim", requestId: "follow-up-claim", ...target }));
    const lease = await response("follow-up-claim", "lease.granted");
    assert.equal(lease?.type, "lease.granted");
    const leased = { ...target, epoch: lease.epoch };
    const occurrenceField = message.type === "session.prompt" ? { occurrenceId: occurrence.occurrenceId } : {};
    browser.socket.send(JSON.stringify({ ...message, ...leased, ...occurrenceField, requestId: "follow-up" }));
    await response("follow-up", receipt);
    const armedAfterReceipt = rig.timer.timeoutDelays().includes(30_000);
    if (message.type === "session.prompt") await response("follow-up", "prompt.pending");
    browser.socket.send(JSON.stringify({ type: "lease.release", ...leased, requestId: "follow-up-release" }));
    await response("follow-up-release", "lease.released");
    rig.advance(30_000);
    browser.socket.send(JSON.stringify({ type: "session.keys", ...leased, requestId: "after-close-deadline", data: "enter" }));
    await response("after-close-deadline", "error");
    assert.deepEqual(rig.closes().map(request => request.action), []);
    assert.equal(armedAfterReceipt, false);
    assert.equal(rig.savedPhase(), "live");
    await rig.send(undefined, rig.identity.laterSendId, `follow-up-done-${String(index)}`);
    assert.equal(rig.timer.timeoutDelays().includes(30_000), false, "another DONE cannot rearm the close");
  });
});

async function confirmAutoCloseFollowUp(rig: Awaited<ReturnType<typeof autoCloseWorld>>, beforeReceipt?: () => Promise<void>) {
  const browser = await openBrowser(rig.world);
  const occurrence = rig.sender();
  assert.equal(occurrence?.type, "agent.state");
  const target = { nodeId: LANE_NODE_ID, sessionId: completingSession };
  browser.socket.send(JSON.stringify({ type: "lease.claim", requestId: "claim", ...target }));
  const granted = () => replyTo(browser.messages, "claim", "lease.granted");
  await waitFor(() => granted() !== undefined, "the browser claims the follow-up lease");
  const lease = granted();
  assert.equal(lease?.type, "lease.granted");
  const leased = { ...target, epoch: lease.epoch };
  browser.socket.send(JSON.stringify({ type: "session.prompt", requestId: "follow-up", ...leased,
    occurrenceId: occurrence.occurrenceId, prompt: "/use-30-seconds" }));
  await beforeReceipt?.();
  await waitFor(() => replyTo(browser.messages, "follow-up", "prompt.delivered") !== undefined, "the follow-up is written");
  browser.socket.send(JSON.stringify({ type: "lease.release", requestId: "release", ...leased }));
  await waitFor(() => replyTo(browser.messages, "release", "lease.released") !== undefined, "the browser releases the lease");
}

async function startAutoCloseFollowUpTurn(rig: Awaited<ReturnType<typeof autoCloseWorld>>) {
  rig.world.control.send(agentList("idle", [{ ...completingLane, state_change_seq: 3 }]));
  await waitFor(() => rig.sender()?.state === "running", "the follow-up turn starts");
}

async function finishAutoCloseFollowUpTurn(rig: Awaited<ReturnType<typeof autoCloseWorld>>) {
  rig.world.control.send(agentList("idle", [{ ...completingLane, agent_status: "done", state_change_seq: 4 }]));
  await waitFor(() => rig.sender()?.state !== "running", "the follow-up turn finishes");
}

void test("a lane closes after a follow-up turn reports DONE", async (context) => {
  const rig = await autoCloseWorld(context);
  await rig.send("completing-lane to lane-target: Which timing should I use?");
  await rig.finish();
  assert.equal(rig.timer.timeoutDelays().includes(30_000), false);
  await confirmAutoCloseFollowUp(rig);
  await startAutoCloseFollowUpTurn(rig);
  await rig.send(doneReport, "00005926", "follow-up-done");
  assert.equal(rig.timer.timeoutDelays().includes(30_000), false);
  await finishAutoCloseFollowUpTurn(rig);
  assert.equal(rig.timer.timeoutDelays().includes(30_000), true, "the follow-up turn's DONE arms auto-close");
  rig.advance(29_999);
  assert.deepEqual(rig.closes(), []);
  rig.advance(1);
  await waitFor(() => rig.closes().length === 1, "the follow-up pane closes after 30 seconds");
});

void test("a follow-up receipt keeps a turn already observed running eligible for auto-close", async (context) => {
  const rig = await autoCloseWorld(context, {
    holdReply: request => request.action === "agent.prompt" && request.payload.paneId === completingLane.pane_id,
  });
  await rig.finish();
  await confirmAutoCloseFollowUp(rig, async () => {
    const sent = () => rig.world.actionRequests.find(request => request.action === "agent.prompt"
      && request.payload.paneId === completingLane.pane_id);
    await waitFor(() => sent() !== undefined, "the connector has the follow-up before it acknowledges the write");
    const request = sent();
    assert.ok(request);
    await startAutoCloseFollowUpTurn(rig);
    rig.world.control.send(serializeFrame({ type: "connector.action.reply", requestId: request.requestId,
      action: "agent.prompt", outcome: "ok", result: { accepted: true } }));
  });
  await rig.send(doneReport, "00005926", "follow-up-done");
  await finishAutoCloseFollowUpTurn(rig);
  assert.equal(rig.timer.timeoutDelays().includes(30_000), true, "the receipt preserves the running turn's DONE");
  rig.advance(30_000);
  await waitFor(() => rig.closes().length === 1, "the follow-up pane closes");
});

void test("a confirmed follow-up replaces an armed close with a full window for its own DONE", async (context) => {
  const rig = await autoCloseWorld(context);
  await rig.send();
  await rig.finish();
  assert.ok(rig.timer.timeoutDelays().includes(30_000));
  rig.advance(29_999);
  assert.ok(rig.timer.timeoutDelays().includes(1));
  await confirmAutoCloseFollowUp(rig);
  assert.equal(rig.timer.timeoutDelays().includes(1), false, "the old close timer is canceled");
  await startAutoCloseFollowUpTurn(rig);
  await rig.send(doneReport, "00005926", "follow-up-done");
  await finishAutoCloseFollowUpTurn(rig);
  assert.ok(rig.timer.timeoutDelays().includes(30_000));
  rig.advance(29_999);
  assert.deepEqual(rig.closes(), []);
  rig.advance(1);
  await waitFor(() => rig.closes().length === 1, "only the fresh timer closes the pane");
});

void test("an unsupported close stays final after a confirmed follow-up", async (context) => {
  const rig = await autoCloseWorld(context, { unsupportedClose: true });
  await rig.send();
  await rig.finish();
  rig.advance(30_000);
  await waitFor(() => rig.diagnostics.some(line => line.includes('"reason":"unsupported-kind"')), "the connector refuses the close");
  await confirmAutoCloseFollowUp(rig);
  await startAutoCloseFollowUpTurn(rig);
  await rig.send(doneReport, "00005926", "follow-up-done");
  await finishAutoCloseFollowUpTurn(rig);
  assert.equal(rig.timer.timeoutDelays().includes(30_000), false);
  rig.advance(30_000);
  assert.equal(rig.closes().length, 1);
  await rig.waitForParentDelivery(() => rig.world.actionRequests.some(request => request.action === "agent.prompt"
    && request.payload.text.includes("stays open: this kind cannot be closed.")), "the parent hears why it stays open");
});

void test("the latest report of the sending turn decides whether it closes", async (context) => {
  const rig = await autoCloseWorld(context);
  await rig.send();
  await rig.send("completing-lane to lane-target: Found another issue", "00005926", "newest-report");
  await rig.finish();
  assert.ok(rig.diagnostics.some(line => line.includes('"reason":"newer-report"')));
  assert.equal(rig.timer.timeoutDelays().includes(30_000), false);
  rig.advance(30_000);
  assert.deepEqual(rig.closes(), []);
});

void test("only a matching one-shot row arms, and the parent hears why a one-shot lane stays open", async (context) => {
  const elsewhere = { paneId: "other-pane", terminalId: "other-terminal", workspaceId: "other-workspace" };
  const rows = [
    { label: "no mark", reason: "not-one-shot", extra: { oneShot: undefined } },
    { label: "row saved before the mark", reason: "not-one-shot", extra: { oneShot: undefined, keepOpen: true } },
    { label: "no saved row", reason: "not-one-shot", extra: undefined },
    { label: "row of another pane", reason: "missing-saved-row", why: "no saved record",
      extra: { binding: elsewhere } },
    { label: "name reused by an ordinary lane", reason: "not-one-shot",
      extra: { binding: elsewhere, live: { occurrenceId: "earlier-occurrence", sessionId: "11111111-1111-4111-8111-111111111111", confirmed: true } } },
    { label: "unreadable row", reason: "invalid-saved-row", why: "its saved record is unreadable", extra: { replyFields: { permissionMode: "nonsense" } } },
  ];
  const identities = rows.map((_row, index) => completingIdentity(index + 1));
  const host = await autoCloseHost(context, { reportParentRole: "lane", savedLanes: rows.map(({ extra }, index) =>
    extra === undefined ? undefined : savedCompletingLane(extra, identities[index])) });
  for (const [index, { label, reason, why, extra }] of rows.entries()) {
    await host.subcase(context, label, identities[index]!, async rig => {
      assert.equal(rig.savedPhase(), extra === undefined ? undefined : "live");
      await rig.send();
      await rig.finish();
      assert.ok(rig.laneDiagnostics().some(line => line.includes(`"reason":"${reason}"`)), rig.laneDiagnostics().join("\n"));
      assert.equal(rig.timer.timeoutDelays().includes(30_000), false);
      rig.advance(30_000);
      assert.deepEqual(rig.closes(), []);
      const told = () => rig.world.actionRequests.filter(request => request.action === "agent.prompt"
        && request.payload.text.includes(`one-shot lane ${rig.identity.name} `));
      if (why !== undefined) await rig.waitForParentDelivery(() => told().some(request => request.action === "agent.prompt"
        && request.payload.text.includes(`stays open: ${why}.`)), "the parent hears why");
      else assert.deepEqual(told(), []);
    });
  }
});

void test("a lane's row says one-shot only when its saved start was", async (context) => {
  for (const oneShot of [true, undefined]) await context.test(String(oneShot), async sub => {
    const rig = await autoCloseWorld(sub, { savedLanes: [savedCompletingLane({ oneShot })] });
    await waitFor(() => rig.sender() !== undefined, "the lane's row arrives");
    const row = rig.sender();
    assert.equal(row?.type === "agent.state" ? row.oneShot : "no row", oneShot);
  });
});

void test("a renamed one-shot lane still closes", async (context) => {
  const rig = await autoCloseWorld(context, { savedLanes: [savedCompletingLane({
    request: { requestId: defaultIdentity.requestId, nodeId: LANE_NODE_ID, name: "name-at-start", kind: "codex" } })] });
  await rig.send();
  await rig.finish();
  rig.advance(30_000);
  await waitFor(() => rig.closes().length === 1, "the renamed lane is closed");
});

/** The auto-close alone, so that what it tells the parent is known the moment a report is handed to it. */
function reportedToAutoClose(saved: "no-store" | "not-reopenable", reports: number, away?: ReadonlySet<string>) {
  const diagnostics: string[] = [];
  const notices: unknown[] = [];
  let queued: ((report: unknown) => void) | undefined;
  let listed: ((list: unknown) => void) | undefined;
  const lane = { nodeId: LANE_NODE_ID, occurrenceId: "lane", agentId: "lane", sessionId: "lane", name: "worker", role: "lane",
    parentRef: { kind: "name", node: LANE_NODE_ID, value: "boss" } };
  const parent = { nodeId: LANE_NODE_ID, occurrenceId: "boss", agentId: "boss", sessionId: "boss", name: "boss", role: "orchestrator" };
  const autoClose = new LaneAutoClose({
    feed: { getRoster: () => [lane, parent].map(message => ({ nodeId: LANE_NODE_ID, message })), onAuthoritativeList: (listener: (list: unknown) => void) => { listed = listener; return () => undefined; },
      subscribe: () => () => undefined },
    reports: { onReportAttempts: (listeners: { queued: (report: unknown) => void }) => { queued = listeners.queued; return () => undefined; },
      submitNotice: (_target: unknown, text: string) => { notices.push(text); } },
    reservations: saved === "no-store" ? undefined : { autoCloseAttempt: () => ({ kind: saved }) },
    diagnostics: (line: string) => { diagnostics.push(line); },
  } as unknown as ConstructorParameters<typeof LaneAutoClose>[0]);
  for (let report = 0; report < reports; report += 1) {
    if (report > 0 && away !== undefined) listed!({ nodeId: LANE_NODE_ID, turns: [], complete: true, away });
    queued!({ attemptId: `attempt-${report}`, sendId: "00000001", completionHeadline: "done", sender: lane,
      target: { nodeId: LANE_NODE_ID, sessionId: "boss", occurrenceId: "boss" } });
  }
  autoClose.close();
  return { diagnostics, notices };
}

void test("a host with no lane store says nothing about an ordinary lane", () => {
  const { diagnostics, notices } = reportedToAutoClose("no-store", 1);
  assert.ok(diagnostics.some(line => line.includes('"reason":"not-one-shot"')), diagnostics.join("\n"));
  assert.deepEqual(notices, []);
});

void test("a second report of a lane that stays open tells the parent nothing more", () => {
  const { diagnostics, notices } = reportedToAutoClose("not-reopenable", 2);
  assert.equal(diagnostics.filter(line => line.includes('"reason":"not-reopenable"')).length, 2);
  assert.deepEqual(notices, ["Automated notice: one-shot lane worker stays open: it could not be reopened."]);
});

void test("the automatic close keeps a lane whose agent is away for its switch", () => {
  assert.equal(reportedToAutoClose("not-reopenable", 2, new Set(["lane"])).notices.length, 1);
});

void test("a report lost while the lane works is told once the turn has ended", async (context) => {
  const rig = await autoCloseWorld(context, { holdReply: request => request.action === "agent.prompt"
    && request.payload.text.includes("Implemented close timing") && !request.payload.text.includes("Automated notice:") });
  const notices = (text: string) => rig.world.actionRequests.filter(request => request.action === "agent.prompt"
    && request.payload.text.includes("Automated notice:") && request.payload.text.includes(text));
  const lost = () => rig.diagnostics.filter(line => line.includes('"reason":"report-unconfirmed"')).length;
  const loseReport = async (lane: typeof rig.lane, id: string) => {
    const before = lost();
    laneReport(lane, id, doneReport, `request-${id}`);
    await rig.waitForParentDelivery(() => rig.world.actionRequests.some(request => request.action === "agent.prompt" && request.payload.text.includes(`[send ${id}]`)),
      "the connector sees the report");
    const closed = once(lane.socket, "close");
    lane.socket.close();
    await withTestDeadline(closed, "the report sender disconnects");
    await waitFor(() => lost() > before, "the lost report settles");
  };
  await loseReport(rig.lane, "00005925");
  endCompletingTurn(rig.world);
  await rig.waitForParentDelivery(() => notices("stays open: its report was not confirmed.").length === 1, "the parent hears when the turn has ended");
});

void test("a report lost while the lane works is not told when the lane sends it again", async (context) => {
  const rig = await autoCloseWorld(context, { holdReply: request => request.action === "agent.prompt" && request.payload.text.includes("[send 00005925]")
    && !request.payload.text.includes("Automated notice:") });
  laneReport(rig.lane, "00005925", doneReport);
  await rig.waitForParentDelivery(() => rig.world.actionRequests.some(request => request.action === "agent.prompt" && request.payload.text.includes("[send 00005925]")),
    "the connector sees the report");
  const closed = once(rig.lane.socket, "close");
  rig.lane.socket.close();
  await withTestDeadline(closed, "the report sender disconnects");
  await waitFor(() => rig.diagnostics.some(line => line.includes('"reason":"report-unconfirmed"')), "the lost report settles");
  const again = await openLane(rig.world);
  again.socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "auto-close-feed-again" }));
  laneReport(again, rig.identity.laterSendId, doneReport, "report-again");
  await rig.waitForParentDelivery(() => replyTo(again.messages, "report-again", "prompt.delivered") !== undefined, "the second report is written", again.messages);
  endCompletingTurn(rig.world);
  await waitFor(() => rig.diagnostics.some(line => line.includes('"action":"arm"')), "the close is armed");
  rig.advance(30_000);
  await waitFor(() => rig.closes().length === 1, "the close is sent");
  assert.equal(rig.world.actionRequests.some(request => request.action === "agent.prompt" && request.payload.text.includes("stays open")), false);
});

void test("a lane waiting at a question stays open although its status is idle", async (context) => {
  const question = await readFile(new URL("./fixtures/answer/codex-structured-question-visible-herdr-0-9-1.txt", import.meta.url), "utf8");
  let asking = false;
  const rig = await autoCloseWorld(context, { screenOf: paneId => asking && paneId === defaultIdentity.pane ? question : undefined });
  await rig.send();
  asking = true;
  endCompletingTurn(rig.world);
  await waitFor(() => rig.sender()?.state === "question", "the question is read from the screen");
  rig.advance(30_000);
  await waitFor(() => rig.closes().length > 0 || rig.diagnostics.some(line => line.includes('"action":"skip"')), "close decision");
  assert.deepEqual(rig.closes(), []);
});

void test("a question after the DONE keeps a one-shot lane open", async (context) => {
  const rig = await autoCloseWorld(context);
  await rig.send();
  await rig.finish();
  rig.world.control.send(agentList("idle", [{ ...completingLane, agent_status: "blocked", state_change_seq: 3 }]));
  await waitFor(() => rig.diagnostics.some(line => line.includes('"reason":"later-turn"')), "the close is cancelled");
  rig.advance(30_000);
  assert.deepEqual(rig.closes(), []);
});

void test("a live child or a blocked or departed parent keeps the lane open at the deadline", async (context) => {
  const child: RawAgentSnapshot = { ...completingLane, name: "child-lane", terminal_id: "child-terminal", pane_id: "child-pane",
    parent_name: completingLane.name, agent_session: undefined };
  for (const reason of ["live-child", "parent-blocked", "parent-departed"] as const) await context.test(reason, async sub => {
    const rig = await autoCloseWorld(sub);
    await rig.send();
    await rig.finish();
    const { control } = rig.world;
    if (reason === "parent-departed") {
      control.send(serializeFrame({ type: "connector.feed", event: { event: "pane.closed", data: { pane_id: PANE_ID, workspace_id: "lane-target-workspace" } } }));
      await waitFor(() => rig.lane.messages.some(message => message.type === "agent.gone" && message.sessionId === SESSION_ID), "parent departs");
    } else {
      const extra = reason === "live-child" ? [child] : [];
      const parent = reason === "parent-blocked" ? "blocked" : "idle";
      const ownRow = { ...completingLane, agent_status: "done" as const, state_change_seq: 2, native_columns: 101 };
      control.send(agentList(parent, [ownRow, ...extra]));
      await waitFor(() => rig.sender()?.nativeColumns === 101, "the updated roster is applied");
    }
    rig.advance(30_000);
    await waitFor(() => rig.closes().length > 0 || rig.diagnostics.some(line => line.includes(`"reason":"${reason}"`)), "close decision");
    assert.deepEqual(rig.closes(), []);
  });
});

void test("a disconnected DONE report stays unconfirmed and leaves the lane open", async (context) => {
  const rig = await autoCloseWorld(context, { holdReply: request => request.action === "agent.prompt" && request.payload.text.includes(doneReport) });
  laneReport(rig.lane, "00005925", doneReport);
  await rig.waitForParentDelivery(() => rig.world.actionRequests.some(request => request.action === "agent.prompt" && request.payload.text.includes(doneReport)),
    "the connector sees the report without acknowledging it");
  setReportParentRole(rig.world, "orchestrator");
  await rig.finish();
  const closed = once(rig.lane.socket, "close");
  rig.lane.socket.close();
  await withTestDeadline(closed, "the report sender disconnects");
  const reconnected = await openLane(rig.world);
  assert.equal((await reportStatus(reconnected, "00005925")).status, "possibly-written");
  const notices = () => {
    const db = new DatabaseSync(rig.world.config.sidecar.fleet!.statePath + DIRECTOR_INBOX_SUFFIX, { readOnly: true });
    try { return db.prepare("SELECT json_extract(record, '$.text') AS text FROM inbox_entries WHERE box = 'lanes'").all(); } finally { db.close(); }
  };
  const told = (text: string) => JSON.stringify(notices()).includes(text);
  await waitFor(() => told("delivery is unconfirmed (send 00005925)") && told("stays open: its report was not confirmed."),
    "the parent gets the finished notice and why the lane stays open");
  endCompletingTurn(rig.world);
  rig.advance(30_000);
  assert.equal(notices().length, 2);
  assert.deepEqual(rig.closes(), []);
});

void test("an unsupported close is final for the lane", async (context) => {
  const rig = await autoCloseWorld(context, { unsupportedClose: true });
  await rig.send();
  await rig.finish();
  rig.advance(30_000);
  await waitFor(() => rig.diagnostics.some(line => line.includes('"reason":"unsupported-kind"')), "connector declines close");
  await rig.send(doneReport, "00005926", "another-report");
  assert.equal(rig.timer.timeoutDelays().includes(30_000), false);
  rig.advance(30_000);
  assert.equal(rig.closes().length, 1);
  await rig.waitForParentDelivery(() => rig.world.actionRequests.some(request => request.action === "agent.prompt"
    && request.payload.text.includes("stays open: this kind cannot be closed.")), "the parent hears why it stays open");
});

void test("held reports keep the holder epoch and deliver in FIFO order after release", async (context) => {
  const world = await startWorld(context);
  const holder = await openLane(world);
  const target = { nodeId: LANE_NODE_ID, sessionId: SESSION_ID };
  holder.socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "holder-feed" }));
  await waitFor(() => holder.messages.some(message => message.type === "agent.state" && message.sessionId === SESSION_ID), "the holder sees the agent");
  holder.socket.send(JSON.stringify({ type: "lease.claim", requestId: "holder-claim", ...target }));
  await waitFor(() => replyTo(holder.messages, "holder-claim", "lease.granted") !== undefined, "the holder's lease");
  const holderLease = replyTo(holder.messages, "holder-claim", "lease.granted");
  if (holderLease?.type !== "lease.granted") throw new Error("the holder holds no lease");

  const lane = await openLane(world, undefined, OTHER_SECRET);
  const beforeFirst = requestReportStatus(lane, "00000001");
  laneReport(lane, "00000001", "REPORT first", "first");
  laneReport(lane, "00000002", "REPORT second", "second");
  assert.equal((await readReportStatus(lane, beforeFirst)).status, "unknown");
  assert.equal((await reportStatus(lane, "00000002")).status, "queued");
  assert.equal(world.actionRequests.some(request => request.action === "agent.prompt"), false);

  holder.socket.send(JSON.stringify({ type: "lease.release", requestId: "release", ...target, epoch: holderLease.epoch }));
  await waitFor(() => replyTo(holder.messages, "release", "lease.released") !== undefined, "the original owner and epoch can release");
  await waitFor(() => world.actionRequests.some(request => request.action === "agent.prompt"), "the first report reached the connector");
  await waitFor(() => replyTo(lane.messages, "second", "prompt.delivered") !== undefined, "the second report is typed");
  assert.deepEqual(world.actionRequests.flatMap(request => request.action === "agent.prompt" ? [request.payload.text] : []),
    ["REPORT first [send 00000001] [from other-member]", "REPORT second [send 00000002] [from other-member]"]);
  const grants = lane.messages.filter(message => message.type === "lease.granted")
    .filter(message => ["first", "second"].includes(message.requestId));
  assert.equal(grants.length, 2);
  assert.notEqual(grants[0]?.ownerId, grants[1]?.ownerId);
  assert.deepEqual(grants.map(grant => grant.epoch), [holderLease.epoch + 1, holderLease.epoch + 2]);
  await waitFor(() => holder.messages.some(message => message.type === "lease.released"
    && message.epoch === holderLease.epoch + 2), "the observer saw the second report lease settle");
  assert.deepEqual(holder.messages.filter(message => message.type === "lease.granted"
    && ["first", "second"].includes(message.requestId)).map(message => "requestId" in message && message.requestId), []);
  const receipt = await reportStatus(lane, "00000001");
  assert.equal(receipt.status, "written");
  assert.ok(receipt.attemptId);
  assert.equal((await reportStatus(lane, receipt.attemptId)).status, "written");
});

void test("a report is held for a ready idle agent with a draft even when the feed says waiting", async (context) => {
  const draft = await readFile(new URL("./fixtures/prompt/claude-2.1.358-windows-named-draft-ansi.txt", import.meta.url), "utf8");
  const world = await startWorld(context, undefined, { screenOf: () => draft, interactiveReady: true });
  const lane = await openLane(world, undefined, OTHER_SECRET, ["report.queued"]);
  lane.socket.send(serializeFrame({ type: "agent.feed.subscribe", requestId: "lane-feed" }));
  const state = () => lane.messages.findLast(message => message.type === "agent.state" && message.sessionId === SESSION_ID);
  await waitFor(() => {
    const observed = state();
    return observed?.type === "agent.state" && (observed.state === "waiting" || observed.unknownReason === "prompt-unrecognized");
  }, "the feed read the draft");
  assert.partialDeepStrictEqual(state(), { state: "waiting", questionId: null });
  laneReport(lane, "00000021");
  const typed = () => world.actionRequests.some(request => request.action === "agent.prompt");
  await waitFor(() => typed() || lane.messages.some(message => message.type === "report.status" && message.held === true), "the report is held or typed");
  assert.equal(typed(), false);
  assert.partialDeepStrictEqual(await reportStatus(lane, "00000021"), { status: "queued", held: true });
});

void test("a held report is answered as not sent before the stopping host closes its sender's socket", async (context) => {
  const draft = await readFile(new URL("./fixtures/prompt/claude-mac-typed-suggestion-ansi.txt", import.meta.url), "utf8");
  let endDrain: (() => void) | undefined;
  const world = await startWorld(context, undefined, { screenOf: () => draft, timing: { drainTimer: (callback) => { endDrain = callback; return () => undefined; } } });
  const lane = await openLane(world, undefined, OTHER_SECRET, ["report.queued"]);
  const answeredBeforeClose = new Promise<boolean>((resolve) => {
    lane.socket.once("close", () => resolve(replyTo(lane.messages, reportRequest, "error") !== undefined));
  });
  laneReport(lane, "00000022");
  await waitFor(() => lane.messages.some(message => message.type === "report.status" && message.held === true), "the report is held");
  const closing = world.sidecar.close();
  await waitFor(() => endDrain !== undefined, "the shutdown drain starts");
  endDrain?.();
  assert.equal(await withTestDeadline(answeredBeforeClose, "the lane socket closes"), true);
  assert.partialDeepStrictEqual(replyTo(lane.messages, reportRequest, "error"), { code: "no-lease" });
  await withTestDeadline(closing, "the sidecar closes");
});

void test("a fresh report claim and delivery reuse the acknowledged fence and settle once with no pending reply", async (context) => {
  const world = await startWorld(context);
  const lane = await openLane(world, undefined, OTHER_SECRET);
  const initialAcks = [...world.acknowledgedFences];
  assert.equal(initialAcks.length, 1);
  laneReport(lane, "00000015", "/report");
  await waitFor(() => replyTo(lane.messages, reportRequest, "prompt.delivered") !== undefined, "write receipt");
  const delivered = replyTo(lane.messages, reportRequest, "prompt.delivered");
  assert.equal(delivered?.type, "prompt.delivered");
  lane.socket.send(JSON.stringify({ type: "lease.release", ...reportTarget, requestId: "cancel-report", epoch: delivered.epoch }));
  assert.equal((await reportStatus(lane, "00000015")).status, "written");
  // The plane frees the report lease at the write receipt, so the sender's own release finds none.
  await waitFor(() => replyTo(lane.messages, "cancel-report", "lease.rejected") !== undefined, "late release answered");
  assert.partialDeepStrictEqual(replyTo(lane.messages, "cancel-report", "lease.rejected"), { reason: "no-lease" });
  assert.equal(lane.messages.filter(frame => frame.type === "prompt.pending" && frame.requestId === reportRequest).length, 0);
  assert.deepEqual(world.actionRequests.filter(request => request.action === "agent.prompt").map(request => request.fence), initialAcks);
  assert.deepEqual(world.acknowledgedFences, initialAcks);
});

void test("a disconnected report stays possibly written and the successor waits for its replacement-leg fence", async (context) => {
  let hold = false;
  const world = await startWorld(context, undefined, {
    holdFence: () => hold,
    holdReply: request => request.action === "agent.prompt" && request.payload.text.includes("00000003"),
  });
  const source = await openLane(world, undefined, OTHER_SECRET);
  laneReport(source, "00000003");
  await waitFor(() => world.actionRequests.some(request => request.action === "agent.prompt"), "first write reached connector");
  hold = true;
  source.socket.close();
  await waitFor(() => world.heldFences.length === 1, "disconnect raised the release fence");

  const reconnected = await openLane(world, undefined, OTHER_SECRET);
  assert.notEqual(reconnected.hello.ownerId, source.hello.ownerId);
  assert.equal((await reportStatus(reconnected, "00000003")).status, "possibly-written");
  const differentMachine = await openLane(world);
  assert.equal((await reportStatus(differentMachine, "00000003")).status, "unknown");
  laneReport(reconnected, "00000003", "must not replay", "duplicate");
  await waitFor(() => replyTo(reconnected.messages, "duplicate", "error") !== undefined, "duplicate report refused");
  laneReport(reconnected, "00000004");
  assert.equal((await reportStatus(reconnected, "00000004")).status, "queued");

  const oldLegClosed = once(world.control, "close");
  world.control.close();
  await withTestDeadline(oldLegClosed, "old control leg closes before replacement");
  const replacement = await world.openControl("replacement");
  const [released, replacementFence] = world.heldFences;
  assert.ok(released && replacementFence);
  replacement.send(serializeFrame({ type: "connector.fence.ack", fence: released.fence, legId: "replacement", daemonGeneration: 1 }));
  assert.equal((await reportStatus(reconnected, "00000003")).status, "possibly-written");
  assert.equal((await reportStatus(reconnected, "00000004")).status, "queued");
  assert.equal(world.actionRequests.filter(request => request.action === "agent.prompt").length, 1);
  replacementFence.acknowledge();
  await waitFor(() => world.actionRequests.filter(request => request.action === "agent.prompt").length === 2, "successor report typed");
  assert.deepEqual(world.actionRequests.flatMap(request => request.action === "agent.prompt" ? [request.fence] : []),
    [released.fence - 1, replacementFence.fence]);
  assert.equal(world.heldFences.length, 2);
  assert.equal((await reportStatus(reconnected, "00000004")).status, "written");
});

void test("a lane report in flight at shutdown is delivered before its socket closes with 1012, while /healthz answers 503", async (context) => {
  const diagnostics: string[] = [];
  const world = await startWorld(context, undefined, {
    holdReply: request => request.action === "agent.prompt",
    diagnostics,
  });
  const lane = await openLane(world, undefined, OTHER_SECRET);
  const laneClosed = new Promise<number>((resolve) => { lane.socket.once("close", (code: number) => resolve(code)); });
  laneReport(lane, "00000030");
  await waitFor(() => world.actionRequests.some(request => request.action === "agent.prompt"), "the report reached the connector");
  const closing = world.sidecar.close();
  const health = await fetch(`http://127.0.0.1:${String(world.sidecar.address.port)}${SIDECAR_HEALTHZ_PATH}`);
  assert.equal(health.status, 503);
  assert.partialDeepStrictEqual(await health.json(), { status: "unavailable", ready: false });
  assert.equal(lane.socket.readyState, WebSocket.OPEN, "a lane with a report running keeps its socket through the drain");
  const held = world.actionRequests.find(request => request.action === "agent.prompt");
  assert.ok(held);
  world.control.send(serializeFrame({ type: "connector.action.reply", requestId: held.requestId, action: held.action, outcome: "ok", result: { accepted: true } }));
  await waitFor(() => replyTo(lane.messages, reportRequest, "prompt.delivered") !== undefined, "the in-flight report is delivered");
  assert.equal(await withTestDeadline(laneClosed, "the lane socket closes"), 1012);
  await withTestDeadline(closing, "the sidecar closes");
  assert.deepEqual(diagnostics.filter(line => /sender disconnected|delivery is unconfirmed/u.test(line)), []);
  assert.equal(world.actionRequests.some(request => request.action === "agent.prompt" && request.payload.text.includes("unconfirmed")), false);
});

void test("report queue caps count and UTF-8 bytes and reclaims expired or disconnected requests", async (context) => {
  const timer = new ManualSourceTimer();
  let now = 0;
  const world = await startWorld(context, undefined, { timing: { fenceReadinessClock: () => now,
    fenceReadinessTimer: (callback, delay) => {
      const handle = timer.setTimeout(callback, delay);
      return () => timer.clearTimeout(handle);
    } } });
  const holder = await openLane(world);
  holder.socket.send(JSON.stringify({ type: "lease.claim", ...reportTarget, requestId: "hold" }));
  await waitFor(() => replyTo(holder.messages, "hold", "lease.granted") !== undefined, "holder hold");
  const lane = await openLane(world, undefined, OTHER_SECRET);
  const refusals = [
    { limit: "UTF-8 byte limit", id: "00000010", text: "é".repeat(132_000), queued: 0 },
    { limit: "report count limit", id: "00000011", text: "REPORT overflow", queued: 32 },
  ];
  for (const { limit, id, text, queued } of refusals) {
    for (let index = 0; index < queued; index += 1) laneReport(lane, (0x11111110 + index).toString(16));
    laneReport(lane, id, text, limit);
    assert.equal((await reportStatus(lane, id)).status, "unknown", limit);
    assert.partialDeepStrictEqual(replyTo(lane.messages, limit, "error"), { code: "input-overloaded" }, limit);
  }
  now = REPORT_HOLD_MS;
  timer.advance(now);
  assert.equal((await reportStatus(lane, "11111110")).status, "not-sent");
  assert.deepEqual(timer.timeoutDelays(), []);

  laneReport(lane, "00000012", "é".repeat(100_000));
  assert.equal((await reportStatus(lane, "00000012")).status, "queued");
  const closed = once(lane.socket, "close");
  lane.socket.close();
  await withTestDeadline(closed, "queued reporter closed");
  const successor = await openLane(world, undefined, OTHER_SECRET);
  const previous = await reportStatus(successor, "00000012");
  assert.equal(previous.status, "not-sent");
  assert.ok(previous.attemptId);
  now += 1;
  timer.advance(now);
  laneReport(successor, "00000012", "é".repeat(100_000));
  const retry = await reportStatus(successor, "00000012");
  assert.equal(retry.status, "queued");
  assert.ok(retry.attemptId);
  assert.notEqual(retry.attemptId, previous.attemptId);
  assert.equal((await reportStatus(successor, previous.attemptId)).status, "not-sent");

  now += REPORT_HOLD_MS;
  timer.advance(REPORT_HOLD_MS);
  assert.equal((await reportStatus(successor, previous.attemptId)).status, "unknown");
  assert.partialDeepStrictEqual(await reportStatus(successor, "00000012"), { status: "not-sent", attemptId: retry.attemptId });
});

void test("removing the machine from the fleet closes its live lane sockets", async (context) => {
  const world = await startWorld(context);
  const lane = await openLane(world);
  const closed = new Promise<number>((resolve) => lane.socket.once("close", (code) => resolve(code)));
  const removal = await world.sidecar.reloadFleet({
    ...world.config,
    sidecar: { ...world.config.sidecar, fleet: { ...world.config.sidecar.fleet!, machines: world.config.sidecar.fleet!.machines.filter((machine) => machine.nodeId !== LANE_NODE_ID) } },
  });
  assert.equal(removal.kind, "applied");
  assert.equal(await withTestDeadline(closed, "the revoked lane's close"), CONNECTOR_CLOSE_REVOKED_CODE);
});

type ProfileReply = {
  head: { revision: string; epoch: string };
  base: unknown;
  digest: string;
  id: string;
  revisions: Array<{ id: string; parent: string; rollbackOf: string; files: unknown[] }>;
  error: string;
  notice?: string;
};

async function profileReply(response: Response): Promise<ProfileReply> {
  return await response.json() as ProfileReply;
}

/** The sidecar also pushes action requests on the control leg, so the next frame is not necessarily the reply. */
function profileReplyFrame(control: WebSocket, requestId: string): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const onMessage = (data: RawData): void => {
      const frame = frameOf(data);
      if (frame.type !== "connector.agent-profile.reply" || frame.requestId !== requestId) return;
      control.off("message", onMessage);
      resolve(frame);
    };
    control.on("message", onMessage);
  });
}

async function profileLane(world: World, frame: Record<string, unknown>, secret = LANE_SECRET): Promise<Record<string, unknown>> {
  const dial = await dialLane(world, "/lane", [...machineSubprotocols(secret), LANE_PROFILE_SUBPROTOCOL]);
  assert.equal(dial.outcome, "opened");
  const result = new Promise<Record<string, unknown>>((resolve) => dial.socket.once("message", (data: RawData) => resolve(frameOf(data))));
  const closed = new Promise<void>((resolve) => dial.socket.once("close", () => resolve()));
  dial.socket.send(JSON.stringify(frame));
  const [reply] = await withTestDeadline(Promise.all([result, closed]), "profile lane reply");
  return reply;
}

function profileControl(world: World) {
  const base = `http://127.0.0.1:${world.sidecar.address.port}/cairn/profile`;
  return {
    base,
    call: async (action: string, value = "", body?: string | Uint8Array) => {
      const url = new URL(base + "/control");
      url.search = new URLSearchParams({ action, value }).toString();
      return fetch(url, { method: "POST", headers: { authorization: `Bearer ${PROFILE_TOKEN}` },
        ...(body === undefined ? {} : { body: typeof body === "string" ? body : new Uint8Array(body) }) });
    },
  };
}

function draftProfile(base: unknown, content: string): string {
  return JSON.stringify({ base, files: [{ kind: "markdown", path: "AGENTS.md", content }] });
}

async function ageProposal(world: World, digest: string): Promise<void> {
  await utimes(join(world.corpus, ".cairn-agent-profile", "proposals", digest + ".json"), 0, 0);
}

void test("a managed lane submits a private draft and lacks operator authority", (context) => withSharedPowerShell(async () => {
  const world = await startWorld(context, { sharedAuthor: true, separation: () => Promise.reject(new Error("unreadable root")) });
  const { base, call } = profileControl(world);
  const history = await profileLane(world, { type: "profile.read", requestId: "history" });
  assert.equal(history.type, "profile.result");
  const reply = await profileLane(world, {
    type: "profile.propose", requestId: "proposal", document: draftProfile((JSON.parse(String(history.data)) as ProfileReply).head, "Review the lane."),
  });
  assert.equal(reply.type, "profile.result");
  const proposal = JSON.parse(String(reply.data)) as ProfileReply;
  assert.match(proposal.digest, /^[a-f0-9]{64}$/u);
  assert.deepEqual((await profileReply(await call("history"))).revisions, []);
  const protocols = [...machineSubprotocols(LANE_SECRET), LANE_PROFILE_SUBPROTOCOL];
  const firstConnection = await dialLane(world, "/lane", protocols);
  assert.equal(firstConnection.outcome, "opened");
  const overflow = Promise.withResolvers<number>();
  await dialLane(world, "/lane", protocols, {}, overflow.resolve);
  assert.equal(await withTestDeadline(overflow.promise, "overflow profile connection closes"), 1006);
  const firstClosed = Promise.withResolvers<void>();
  firstConnection.socket.once("close", () => firstClosed.resolve());
  firstConnection.socket.close();
  await withTestDeadline(firstClosed.promise, "first profile connection closes");
  const oversizedId = await profileLane(world, { type: "profile.read", requestId: "r".repeat(257) });
  assert.equal(oversizedId.requestId, "profile");
  assert.equal(oversizedId.message, "Profile request ID exceeds the size limit.");
  const invalid = Buffer.from(draftProfile(proposal.base, "x"));
  invalid[invalid.lastIndexOf(120)] = 255;
  assert.equal((await profileReply(await call("propose", "", invalid))).error, "Profile proposal requires UTF-8.");
  assert.equal((await profileLane(world, { type: "profile.read", requestId: "epoch", epoch: "old" })).message,
    "Profile export requires an epoch and revision.");
  const kill = await profileLane(world, { type: "agent.kill", requestId: "kill", nodeId: LANE_NODE_ID, agentId: "fixture-agent",
    sessionId: SESSION_ID, occurrenceId: "fixture-occurrence", paneId: PANE_ID, epoch: 1 });
  assert.equal(kill.message, "Profile action requires operator confirmation.");
  const draftFrame = (content: string) => ({ type: "profile.propose", requestId: "draft", document: draftProfile(proposal.base, content) });
  const host = await profileReply(await call("propose", "", draftFrame("Review the lane.").document));
  assert.match(host.digest, /^[a-f0-9]{64}$/u);
  assert.notEqual(host.digest, proposal.digest);
  assert.equal((await profileLane(world, draftFrame("Another draft."))).type, "profile.result");
  assert.equal((await profileLane(world, draftFrame("Excess draft."))).message, "Profile lane draft limit reached.");
  assert.equal((await profileLane(world, draftFrame("Review the lane."))).data, reply.data);
  await ageProposal(world, proposal.digest);
  assert.equal((await profileLane(world, draftFrame("Excess draft."))).type, "profile.result");
  assert.deepEqual((await profileReply(await call("history"))).head, proposal.base);
  assert.equal((await profileLane(world, draftFrame("Another member draft."), OTHER_SECRET)).type, "profile.result");
  for (const action of ["publish", "rollback", "restore"]) {
    assert.equal((await fetch(base + "/control?action=" + action, { method: "POST", headers: {
      authorization: `Bearer ${LANE_SECRET}`,
    } })).status, 403);
    const refusal = await call(action, proposal.digest);
    assert.equal((await profileReply(refusal)).error, "Profile storage isolation is unverified.");
  }
  assert.equal((await fetch(base + "/review/proposal?digest=" + proposal.digest)).status, 403);
}));

async function profileReview(world: World) {
  const { base, call } = profileControl(world);
  const assertion = await world.assertion(OPERATOR_EMAIL);
  const headers = { "cf-access-jwt-assertion": assertion };
  const stage = async (action: string, value: string, body?: Uint8Array) => {
    const response = await call(action, value, body);
    assert.equal(response.status, 200);
    const { id, notice } = await profileReply(response);
    assert.equal(notice, ACCEPTED_GAP_NOTICE, action);
    const url = base + "/review/" + String(id);
    const review = await fetch(url, { headers });
    assert.equal(review.status, 200);
    assert.equal(review.headers.get("content-type"), "application/json");
    assert.equal(review.headers.get("x-content-type-options"), "nosniff");
    const { preview, confirmation } = await review.json() as { preview: unknown; confirmation: string };
    assert.ok(confirmation);
    assert.equal((await fetch(url, { method: "POST", headers: { origin: ALLOWED_ORIGIN,
      authorization: `Bearer ${LANE_SECRET}`, "content-type": "application/json" }, body: JSON.stringify({ confirmation }) })).status, 403);
    return { url, confirmation, preview };
  };
  const confirm = ({ url, confirmation }: { url: string; confirmation: string }, claims = assertion, extra = {}) =>
    fetch(url, { method: "POST", headers: { origin: ALLOWED_ORIGIN, "cf-access-jwt-assertion": claims, "content-type": "application/json" },
      body: JSON.stringify({ confirmation, ...extra }) });
  const propose = async (content: string): Promise<string> => {
    const { head } = await profileReply(await call("history"));
    const response = await call("propose", "", draftProfile(head, content));
    assert.equal(response.status, 200);
    return (await profileReply(response)).digest;
  };
  return { base, call, assertion, headers, stage, confirm, propose };
}

void test("operator confirmation binds action, head and backup bytes", (context) => withSharedPowerShell(async () => {
  let separated = true;
  const world = await startWorld(context, {
    separation: () => separated ? Promise.resolve("accepted-gap" as const) : Promise.reject(new Error("unreadable root")),
  });
  const { base, call, assertion, headers, stage, confirm, propose } = await profileReview(world);
  const other = await world.assertion("other@cairn.invalid");
  const service = await world.assertion(OPERATOR_EMAIL, true);

  const expiredDraft = await propose("First <script>draft</script>.");
  const expiredReview = await stage("publish", expiredDraft);
  await ageProposal(world, expiredDraft);
  assert.equal((await fetch(expiredReview.url, { headers })).status, 409);
  const firstDraft = await propose("First <script>draft</script>.");
  assert.equal((await profileReply(await confirm(expiredReview))).error, "Proposal not found");
  assert.notEqual(firstDraft, expiredDraft);
  assert.notEqual((await call("review", "unknown")).status, 200);
  assert.notEqual((await call("rollback", "unknown")).status, 200);
  const denied = await stage("publish", firstDraft);
  assert.match(JSON.stringify(denied.preview), /<script>draft<\/script>/u);
  separated = false;
  assert.equal((await profileReply(await confirm(denied))).error, "Profile storage isolation is unverified.");
  separated = true;
  const publish = await stage("publish", firstDraft);
  const abandoned = await stage("publish", firstDraft);
  assert.notEqual(abandoned.url, publish.url);
  assert.equal((await call("cancel", new URL(abandoned.url).pathname.split("/").at(-1))).status, 200);
  const otherHeaders = { "cf-access-jwt-assertion": other };
  const proposalUrl = base + "/review/proposal?digest=" + firstDraft;
  assert.equal((await fetch(proposalUrl, { headers })).status, 200);
  assert.equal((await fetch(proposalUrl, { headers: otherHeaders })).status, 403);
  assert.equal((await fetch(publish.url, { headers: otherHeaders })).status, 403);
  assert.equal((await confirm(publish, other)).status, 403);
  assert.equal((await confirm(publish, service)).status, 403);
  assert.equal((await fetch(publish.url, { method: "POST", headers: { origin: ALLOWED_ORIGIN,
    authorization: `Bearer ${PROFILE_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ confirmation: publish.confirmation }) })).status, 403);
  assert.equal((await confirm(publish, assertion, { action: "restore" })).status, 409);
  await context.test("profile confirmation checks the signed-in page origin", async () => {
    for (const origin of ["null", UNTRUSTED_ORIGIN]) {
      const refused = await fetch(publish.url, { method: "POST", headers: { ...headers, origin, "content-type": "application/json" },
        body: JSON.stringify({ confirmation: publish.confirmation }) });
      assert.equal(refused.status, 403, origin);
    }
  });
  await context.test("profile confirmation takes JSON from the signed-in page", async () => {
    const refused = await fetch(publish.url, { method: "POST", headers: { ...headers, origin: ALLOWED_ORIGIN, "content-type": "text/plain" },
      body: JSON.stringify({ confirmation: publish.confirmation }) });
    assert.equal(refused.status, 409);
    assert.equal((await profileReply(refused)).error, "Profile confirmation refused.");
  });
  const accepted = await confirm(publish);
  assert.equal(accepted.status, 200);
  const first = await profileReply(accepted);
  assert.equal(typeof first.head.revision, "string");
  const desired = profileReplyFrame(world.control, "published-profile");
  world.control.send(serializeFrame({ type: "connector.agent-profile.request", requestId: "published-profile", request: { operation: "desired" } }));
  assert.deepEqual((await withTestDeadline(desired, "published profile")).result, {
    outcome: "desired", identity: first.head, manifest: { version: 1, entries: [{ path: "AGENTS.md", sha256: createHash("sha256").update("First <script>draft</script>.").digest("hex") }] },
  });
  assert.equal((await confirm(publish)).status, 409);
  const secondDraft = await propose("Second draft.");
  const second = await profileReply(await confirm(await stage("publish", secondDraft)));
  const historical = { type: "profile.read", requestId: "resume-pin", epoch: first.head.epoch, revision: first.head.revision };
  const writer = new DatabaseSync(join(dirname(world.corpus), "profile-lock.db"));
  try {
    writer.exec("BEGIN IMMEDIATE");
    assert.equal((await profileLane(world, historical)).message, "Profile writer is busy");
  } finally { writer.close(); }
  const approval = JSON.parse(String((await profileLane(world, historical)).data)) as { base: unknown };
  assert.deepEqual(approval.base, first.head);
  const backupPath = join(world.corpus, ".cairn-agent-profile", "approved.json");
  const earlierBytes = await readFile(backupPath);
  const earlierBackup = await profileReply(await call("verify-backup", "", earlierBytes));
  const staleRestore = await stage("restore", earlierBackup.digest, earlierBytes);
  const rollback = await stage("rollback", first.head.revision);
  assert.equal((await confirm({ ...rollback, confirmation: publish.confirmation })).status, 409);
  const rolledBack = await profileReply(await confirm(rollback));
  assert.notEqual(rolledBack.head.revision, first.head.revision);
  assert.equal((await profileReply(await confirm(staleRestore))).error, "Profile head changed");
  const afterRollback = (await profileReply(await call("history"))).revisions;
  assert.deepEqual(afterRollback.at(-1)?.files, afterRollback[0]?.files);
  assert.equal(afterRollback.at(-1)?.parent, second.head.revision);
  assert.equal(afterRollback.at(-1)?.rollbackOf, first.head.revision);
  const bytes = await readFile(backupPath);
  const verified = await profileReply(await call("verify-backup", "", bytes));
  const changed = await call("restore", verified.digest, earlierBytes);
  assert.equal((await profileReply(changed)).error, "Verified backup changed.");
  const restored = await profileReply(await confirm(await stage("restore", verified.digest, bytes)));
  assert.equal(restored.head.revision, rolledBack.head.revision);
  assert.notEqual(restored.head.epoch, rolledBack.head.epoch);
  assert.equal((await profileLane(world, historical)).message, "Profile epoch changed");
  const recovered = await profileReply(await confirm(await stage("restore", earlierBackup.digest, earlierBytes)));
  assert.deepEqual((await profileReply(await call("history"))).revisions, earlierBackup.revisions);
  const firstPending = await profileReply(await call("restore", verified.digest, bytes));
  const secondPending = await profileReply(await call("restore", earlierBackup.digest, earlierBytes));
  assert.ok(firstPending.id && secondPending.id);
  const proposal = { type: "profile.propose", requestId: "capacity", document: draftProfile(recovered.head, "Next draft.") };
  const overloaded = await profileLane(world, proposal);
  assert.equal(overloaded.message, "Profile request capacity reached.");
  assert.equal((await call("cancel", firstPending.id)).status, 200);
  assert.equal((await profileLane(world, proposal)).type, "profile.result");
}));

// The sidecar binary runs inside one shared PowerShell session, so the composed world does too.
void test("the production separation check reaches operator confirmation for publish, rollback and restore", (context) => withSharedPowerShell(async () => {
  const world = await startWorld(context, {});
  const { call, stage, confirm, propose } = await profileReview(world);
  const first = await profileReply(await confirm(await stage("publish", await propose("First draft."))));
  const firstBytes = await readFile(join(world.corpus, ".cairn-agent-profile", "approved.json"));
  const second = await profileReply(await confirm(await stage("publish", await propose("Second draft."))));
  const rolledBack = await profileReply(await confirm(await stage("rollback", first.head.revision)));
  assert.notEqual(rolledBack.head.revision, second.head.revision);
  const backup = await profileReply(await call("verify-backup", "", firstBytes));
  const restored = await profileReply(await confirm(await stage("restore", backup.digest, firstBytes)));
  assert.equal(restored.head.revision, first.head.revision);
}));

void test("profile review links require a configured Access operator", (context) => withSharedPowerShell(async () => {
  const world = await startWorld(context, { omitOperatorEmail: true });
  const { call, propose } = await profileReview(world);
  const draft = await propose("Review configuration.");
  for (const action of ["review", "publish"]) {
    const refused = await call(action, draft);
    assert.equal(refused.status, 409, action);
    assert.equal((await profileReply(refused)).error, "Profile operator email is missing.");
  }

  await context.test("profile confirmation names an ambiguous Access page address", async (ambiguous) => {
    const other = await startWorld(ambiguous, { allowedOrigins: [ALLOWED_ORIGIN, `${ALLOWED_ORIGIN}:8443`], separation: () => Promise.resolve("accepted-gap") });
    const { call, propose } = await profileReview(other);
    const draft = await propose("Review configuration.");
    for (const action of ["review", "publish"]) {
      const refused = await call(action, draft);
      assert.equal(refused.status, 409, action);
      assert.equal((await profileReply(refused)).error, "Profile page address is missing or ambiguous.");
    }
  });
}));

void test("profile replace refuses expired operator approval and a changed head after staging bytes", (context) => withSharedPowerShell(async () => {
  const world = await startWorld(context, {});
  const { call, stage, confirm, propose } = await profileReview(world);
  const profileDirectory = join(await fs.realpath(world.corpus), ".cairn-agent-profile");
  const approvedPath = join(profileDirectory, "approved.json");
  const lock = new DatabaseSync(join(dirname(world.corpus), "profile-lock.db"));
  world.register(() => lock.close());
  const now = Date.now();
  context.mock.timers.enable({ apis: ["Date"], now });
  const expiry = Math.floor(now / 1_000) + 60;
  const expiring = await world.assertion(OPERATOR_EMAIL, false, expiry);
  const expireAccess = () => context.mock.timers.setTime(expiry * 1_000);
  const open = fs.open;
  let expiryOnOpen: string | undefined;
  let afterSync: (() => void | Promise<void>) | undefined;
  const intercepted = context.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    const path = args[0];
    if (expiryOnOpen !== undefined && path === expiryOnOpen) {
      expiryOnOpen = undefined;
      expireAccess();
    }
    if (typeof path === "string" && dirname(path) === profileDirectory && basename(path).startsWith(".profile-")) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        await sync();
        const step = afterSync;
        afterSync = undefined;
        await step?.();
      };
    }
    return handle;
  });
  syncBuiltinESMExports();
  context.after(() => { intercepted.mock.restore(); syncBuiltinESMExports(); });
  const expiredApproval = async (action: string, review: Awaited<ReturnType<typeof stage>>) => {
    const before = await readFile(approvedPath);
    afterSync = () => {
      assert.throws(() => lock.exec("BEGIN IMMEDIATE"), /database is locked/u);
      expireAccess();
    };
    const refused = await confirm(review, expiring);
    context.mock.timers.setTime(now);
    assert.equal(refused.status, 409, action);
    assert.equal((await profileReply(refused)).error, "Profile operator sign-in expired.");
    assert.equal(afterSync, undefined);
    assert.deepEqual(await readFile(approvedPath), before);
    assert.equal((await fs.readdir(profileDirectory)).some((name) => name.endsWith(".tmp")), false);
  };

  const firstDraft = await propose("First approved draft.");
  const firstReview = await stage("publish", firstDraft);
  expiryOnOpen = join(profileDirectory, "proposals", firstDraft + ".json");
  const stalePreview = await fetch(firstReview.url, { headers: { "cf-access-jwt-assertion": expiring } });
  context.mock.timers.setTime(now);
  assert.equal(expiryOnOpen, undefined);
  assert.equal(stalePreview.status, 403);
  const bodyRead = context.mock.method(IncomingMessage.prototype, "iterator", function (this: IncomingMessage, ...args: Parameters<Readable["iterator"]>) {
    expireAccess();
    return Readable.prototype.iterator.apply(this, args);
  });
  const staleBody = await confirm(firstReview, expiring);
  bodyRead.mock.restore();
  context.mock.timers.setTime(now);
  assert.equal(staleBody.status, 409);
  assert.equal((await profileReply(staleBody)).error, "Profile operator sign-in expired.");
  await expiredApproval("publish", firstReview);
  const first = await confirm(await stage("publish", firstDraft));
  assert.equal(first.status, 200);
  const { head } = await profileReply(first);
  const priorBytes = await readFile(approvedPath);
  const second = await confirm(await stage("publish", await propose("Second approved draft.")));
  assert.equal(second.status, 200);
  await expiredApproval("rollback", await stage("rollback", head.revision));
  const backup = await profileReply(await call("verify-backup", "", priorBytes));
  await expiredApproval("restore", await stage("restore", backup.digest, priorBytes));

  const review = await stage("publish", await propose("Pending approved draft."));
  afterSync = async () => {
    const replacement = approvedPath + ".replacement";
    await writeFile(replacement, priorBytes, { mode: 0o600 });
    await fs.rename(replacement, approvedPath);
  };
  const refused = await confirm(review);
  assert.equal(afterSync, undefined);
  assert.equal(refused.status, 409);
  assert.equal((await profileReply(refused)).error, "Profile head changed");
  assert.deepEqual(await readFile(approvedPath), priorBytes);
}));

/** What a connector of that release reports; the higher generation is the newer one. */
const harness = (release: string, generation: number): HarnessReport => ({
  cairn: { status: "read", value: { version: "0.1.0", build: release, generation } },
  agentConfig: { status: "unknown", reason: "not-installed" }, claudeCode: { status: "unknown", reason: "not-installed" },
  codex: { status: "unknown", reason: "not-installed" },
  routing: { claude: { status: "read", value: { kind: "not-set" } }, codex: { status: "read", value: { kind: "not-set" } } },
});

void test("the operator's status of an out-of-date machine carries its update command, and a lane's never does", async (context) => {
  const build = "a".repeat(40);
  const bootstrapUrl = `https://downloads/builds/cairn-bootstrap-${build}${[".tar", "gz"].join(".")}`;
  const world = await startWorld(context, undefined, { release: { releaseBuild: build, bootstrapUrl } });
  world.control.send(serializeFrame({ type: "connector.heartbeat", nonce: "1", sentAtMilliseconds: 1, harness: harness(build, 9) }));
  const operator = await openBrowser(world);
  const lane = await openLane(world);
  const statusFor = ({ messages }: { messages: ServerMessage[] }, node = OTHER_NODE_ID) => messages
    .filter((message) => message.type === "agent.feed.status").filter((message) => message.nodeId === node).at(-1);
  for (const { socket } of [operator, lane]) socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "feed" }));
  const dial = async (hello: object) => {
    const member = await openUplinkSocket(world.register, world.uplinkPort, machineSubprotocols(OTHER_SECRET));
    member.send(JSON.stringify({ type: "connector.hello", protocolVersion: CONNECTOR_PROTOCOL_VERSION, forkCommit: "8504e5cf", daemonProtocolVersion: 20, os: "win32", ...hello }));
    return member;
  };
  const both = (reached: (status: ReturnType<typeof statusFor>) => boolean, what: string) =>
    waitFor(() => reached(statusFor(operator)) && reached(statusFor(lane)), what);
  const check = (offered: boolean, state: string) => {
    const command = statusFor(operator)?.updateCommand;
    if (offered) assert.ok(command?.includes(`'${bootstrapUrl}'`) && command.includes("install.ps1"), `${state}: ${command}`);
    else assert.equal(command, undefined, state);
    assert.equal(statusFor(lane)?.updateCommand, undefined, `${state}, lane`);
  };

  // Without a build, only its protocol number can say that this machine is behind.
  await dial({ protocolVersion: CONNECTOR_PROTOCOL_VERSION_MIN - 1 });
  await both((status) => status?.unavailable === "version-mismatch", "the refused machine");
  check(true, "refused");
  const older = await dial({ build: "b".repeat(40), harness: harness("b".repeat(40), 8) });
  older.send(serializeFrame({ type: "connector.feed.status", status: "feed-available" }));
  await both((status) => status?.harness?.drift.cairn.state === "behind" && status.status === "feed-available", "the machine behind");
  check(true, "behind");
  assert.equal(statusFor(operator, LANE_NODE_ID)?.updateCommand, undefined, "the host");
  older.terminate();
  await both((status) => status?.unavailable === "offline", "the machine offline");
  check(true, "offline");
  const updated = await dial({ build, harness: harness(build, 9) });
  updated.send(serializeFrame({ type: "connector.feed.status", status: "feed-available" }));
  await both((status) => status?.harness?.drift.cairn.state === "current" && status.status === "feed-available", "the updated machine");
  check(false, "updated");
});

void test("CAI-7075: a click updates an out-of-date machine, a failed one is offered again, and the command goes with the new build", async (context) => {
  const [build, oldBuild] = ["a".repeat(40), "b".repeat(40)];
  const bootstrapUrl = `https://downloads/builds/cairn-bootstrap-${build}${[".tar", "gz"].join(".")}`;
  const diagnostics: string[] = [];
  const world = await startWorld(context, undefined, { release: { releaseBuild: build, bootstrapUrl }, diagnostics });
  world.control.send(serializeFrame({ type: "connector.heartbeat", nonce: "1", sentAtMilliseconds: 1, harness: harness(build, 9) }));
  const operator = await openBrowser(world);
  const status = () => operator.messages.filter((message) => message.type === "agent.feed.status").filter((message) => message.nodeId === OTHER_NODE_ID).at(-1);
  const run = () => operator.messages.filter((message) => message.type === "machine.update.list").at(-1)?.runs[0];
  const sent: ConnectorActionRequestFrame[] = [];
  const heartbeats = new Set<string>();
  let exitCode: number | undefined;
  let heldAcknowledgements: (() => void)[] | undefined = [];
  const dial = async (release: string, generation: number, reports: Readonly<{ os?: string; updateNeedsPassword?: true }> = {}) => {
    const member = await openUplinkSocket(world.register, world.uplinkPort, machineSubprotocols(OTHER_SECRET));
    member.on("message", (data: RawData) => {
      const frame = frameOf(data);
      if (frame.type === "connector.heartbeat.ack") heartbeats.add(frame.nonce);
      if (frame.type === "connector.fence") {
        const acknowledge = () => member.send(serializeFrame({ type: "connector.fence.ack", fence: Number(frame.fence), legId: release, daemonGeneration: 1 }));
        if (heldAcknowledgements === undefined) acknowledge();
        else heldAcknowledgements.push(acknowledge);
      }
      if (frame.type !== "connector.action.request") return;
      const request = frame as unknown as ConnectorActionRequestFrame;
      sent.push(request);
      const closed = sent.findLast(({ action }) => action === "terminal.close" || action === "terminal.open")?.action === "terminal.close";
      const results: Partial<Record<ConnectorActionRequestFrame["action"], object>> = {
        "directory.resolve": { relativePath: ".", absolutePath: "/machine-root" },
        "terminal.open": { workspaceId: "w1", paneId: "p1", terminalId: "t1" },
        "terminal.list": closed ? { terminals: [], panes: [{ paneId: "p1", state: "gone" }] } : { terminals: [], panes: [] },
        "terminal.run": { sent: true },
        "terminal.run.read": exitCode === undefined ? { ended: false } : { ended: true, exitCode, output: "" },
        "terminal.close": { alreadyGone: false },
      };
      member.send(serializeFrame({ type: "connector.action.reply", requestId: request.requestId, action: request.action, outcome: "ok", result: results[request.action] } as ConnectorActionReplyFrame));
    });
    member.send(JSON.stringify({ type: "connector.hello", protocolVersion: CONNECTOR_PROTOCOL_VERSION, forkCommit: "8504e5cf", daemonProtocolVersion: 20, os: "win32",
      build: release, corpusTools: { claude: "registered", codex: "missing" }, agentCliPresence: { claude: "present", codex: "present" }, harness: harness(release, generation), capabilities: ["directory.resolve"], terminals: true, terminalRun: true, terminalClose: true, ...reports }));
    member.send(serializeFrame({ type: "connector.feed.status", status: "feed-available" }));
    return member;
  };
  operator.socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "feed" }));
  operator.socket.send(JSON.stringify({ type: "machine.update.subscribe", requestId: "updates" }));
  const old = await dial(oldBuild, 8);
  await waitFor(() => status()?.updateCommand !== undefined && status()?.terminals === true, "the machine before it acknowledges the fence");
  assert.deepEqual([...["terminal.run", "terminal.run.read"].map((action) => status()?.actionCapabilities?.some((listed) => listed === action)), status()?.updateBlocked],
    [false, true, undefined]);
  operator.socket.send(JSON.stringify({ type: "machine.update.run", requestId: "early", nodeId: OTHER_NODE_ID, runId: randomUUID(), build }));
  await waitFor(() => operator.messages.some((message) => message.type === "error" && message.requestId === "early"), "a click refused before the fence is acknowledged");
  assert.equal(run(), undefined, "a refused click records no run, so an earlier one keeps its output");
  for (const acknowledge of heldAcknowledgements) acknowledge();
  heldAcknowledgements = undefined;
  // Changing actions are listed only once the machine has acknowledged the fence.
  await waitFor(() => status()?.updateCommand !== undefined && status()?.terminals === true && status()?.actionCapabilities?.includes("terminal.run") === true,
    "the command of a machine behind that runs commands, which the page needs to offer Update");
  old.send(serializeFrame({ type: "connector.feed", event: { event: "agent.list", fresh: true, agents: [] } }));
  await waitFor(() => status()?.rosterComplete === true, "the old connection's agent list");
  assert.deepEqual(status()?.agentCliPresence, { claude: "present", codex: "present" });
  const { updateCommand } = status()!;
  assert.deepEqual([status()?.build, status()?.corpusTools], [oldBuild, { claude: "registered", codex: "missing" }]);
  // Setup registers the tools while the machine stays connected; an unreadable file leaves its kind out.
  for (const corpusTools of [{ codex: "missing" }, { claude: "missing", codex: "registered" }] as const) {
    old.send(serializeFrame({ type: "connector.heartbeat", nonce: "tools", sentAtMilliseconds: 1, corpusTools,
      agentCliPresence: { claude: "present", codex: "present" }, harness: harness(oldBuild, 8) }));
    await waitFor(() => isDeepStrictEqual(status()?.corpusTools, corpusTools), "the pages to hear the machine's new tool report");
  }
  const click = async (runId: string, endedRunId?: string) => {
    operator.socket.send(JSON.stringify({ type: "machine.update.run", requestId: runId, nodeId: OTHER_NODE_ID, runId, endedRunId, build }));
    await waitFor(() => run()?.id === runId && run()?.state === "running", "the update's command running");
  };
  const heartbeat = (release: string, generation: number) =>
    old.send(serializeFrame({ type: "connector.heartbeat", nonce: "2", sentAtMilliseconds: 2,
      agentCliPresence: { claude: "present", codex: "present" }, harness: harness(release, generation) }));
  const failedRun = randomUUID();
  await click(failedRun);
  await waitFor(() => status()?.updateBlocked === "updating", "the machine reads as updating");
  operator.socket.send(JSON.stringify({ type: "terminal.close", requestId: "early-close", id: run()!.terminalId }));
  await waitFor(() => operator.messages.some((message) => message.type === "error" && message.requestId === "early-close" && message.message === UPDATE_RUNNING_CLOSE),
    "a close refused while the update goes");
  const typed = sent.filter((request) => request.action === "terminal.run").map(({ payload }) => payload);
  assert.deepEqual(typed.map(({ folder, command }) => ({ folder, command })), [{ folder: "/machine-root", command: updateCommand }]);
  // The installer put the new release in place and then failed: the old connector still runs.
  heartbeat(build, 9);
  await waitFor(() => status()?.updateCommand === undefined, "a machine that reads as current");
  exitCode = 1;
  await waitFor(() => run()?.state === "exited" && status()?.updateCommand === updateCommand, "the failed update offered again");
  heartbeat(oldBuild, 8);
  await waitFor(() => status()?.harness?.drift.cairn.state === "behind", "the machine behind again");
  exitCode = undefined;
  await click(randomUUID(), failedRun);
  exitCode = 0;
  await waitFor(() => run()?.state === "exited", "the update's exit code");
  assert.equal(machineUpdateOutcome(run()!), "checking");
  assert.equal(status()?.updateCommand, updateCommand, "the old connector is still the one connected");
  old.send(serializeFrame({ type: "connector.feed.status", status: "feed-unavailable", reason: "herdr event socket closed" }));
  old.send(serializeFrame({ type: "connector.heartbeat", nonce: "feed-lost", sentAtMilliseconds: 3 }));
  await waitFor(() => heartbeats.has("feed-lost"), "the unavailable feed to be read");
  old.terminate();
  await waitFor(() => diagnostics.some(line => line.includes('"action":"control-close"') && line.includes(OTHER_NODE_ID)), "the control connection to close");
  operator.socket.send(JSON.stringify({ type: "machine.update.output", requestId: "close-barrier", nodeId: OTHER_NODE_ID }));
  await waitFor(() => operator.messages.some(message => "requestId" in message && message.requestId === "close-barrier"), "the close barrier");
  assert.equal(run()?.check?.reason, "Not connected");
  const preceding = await dial(oldBuild, 8);
  preceding.send(serializeFrame({ type: "connector.feed", event: { event: "agent.list", fresh: true, agents: [] } }));
  await waitFor(() => status()?.status === "feed-available" && status()?.rosterComplete === true, "the preceding connection's agent list");
  const updated = await dial(build, 9);
  await waitFor(() => run()?.reportedBuild !== undefined && status()?.status === "feed-available" && status()?.updateCommand === undefined, "the updated machine without a command");
  assert.deepEqual([run()?.reportedBuild, machineUpdateOutcome(run()!)], [build, "checking"]);
  updated.send(moveList([moveSnapshot("replacement", "claude", "working")]));
  await waitFor(() => operator.messages.some(message => message.type === "agent.state" && message.agentId === "replacement-terminal"), "the replacement list");
  operator.socket.send(JSON.stringify({ type: "machine.update.output", requestId: "list-barrier", nodeId: OTHER_NODE_ID }));
  await waitFor(() => operator.messages.some(message => "requestId" in message && message.requestId === "list-barrier"), "the list barrier");
  assert.equal(machineUpdateOutcome(run()!), "updated", "the update list arrived without a request");
  operator.socket.send(JSON.stringify({ type: "machine.update.check", requestId: "list-received", nodeId: OTHER_NODE_ID, runId: run()!.id }));
  await waitFor(() => operator.messages.some(message => message.type === "error" && message.requestId === "list-received"), "the old page's error reply");
  assert.deepEqual(operator.messages.find(message => message.type === "error" && message.requestId === "list-received"), {
    type: "error", requestId: "list-received", code: "unknown-message-type", message: "Unknown message type: machine.update.check", fieldPath: "type",
  });
  assert.equal(machineUpdateOutcome(run()!), "updated");
  await context.test("CAI-8300: the composed host publishes a missing program after an update", async () => {
    updated.send(serializeFrame({ type: "connector.heartbeat", nonce: "missing-codex", sentAtMilliseconds: 4,
      agentCliPresence: { claude: "present", codex: "missing" } }));
    await waitFor(() => status()?.agentCliPresence?.codex === "missing", "the missing Codex report");
    operator.socket.send(JSON.stringify({ type: "machine.update.output", requestId: "presence-barrier", nodeId: OTHER_NODE_ID }));
    await waitFor(() => operator.messages.some(message => "requestId" in message && message.requestId === "presence-barrier"), "the presence barrier");
    assert.equal(run()?.check?.reason, "Codex is missing");
  });
  // The composed host has to pass the word to stop an update on to the run.
  updated.terminate();
  const behind = await dial(oldBuild, 8);
  await waitFor(() => status()?.updateCommand !== undefined && status()?.actionCapabilities?.includes("terminal.run") === true, "the machine behind once more");
  exitCode = undefined;
  await click(randomUUID(), run()!.id);
  operator.socket.send(JSON.stringify({ type: "terminal.close", requestId: "stop", id: run()!.terminalId, stopUpdate: true }));
  await waitFor(() => run()?.state === "ended", "the stopped update");
  // What the hello says about the password has to reach the page's status.
  behind.terminate();
  await dial(oldBuild, 8, { os: "darwin", updateNeedsPassword: true });
  await waitFor(() => status()?.updateBlocked === "mac-password", "a Mac that needs its password reads as such");
});

void test("a composed host reads the move from its state folder: the lane's question, the director's list and Settings writes all say so", async (context) => {
  const world = await startWorld(context, {});
  const lane = await openLane(world);
  const ask = async (requestId: string) => await exchange(lane, { type: "gateway.pause.request", requestId });
  assert.partialDeepStrictEqual(await ask("before"), { type: "gateway.pause.result", state: "none" });
  const environment = { XDG_STATE_HOME: world.stateHome };
  await mkdir(dirname(resolveFleetStatePath(undefined, environment)), { recursive: true, mode: 0o700 });
  await recordOpenMove({ role: "gateways", machine: OTHER_NODE_ID, previousMachine: LANE_NODE_ID, by: "test", how: "terminal" }, environment);
  assert.partialDeepStrictEqual(await ask("open"), { state: "waiting", waitingOn: ["restart"] });
  const listed = await exchange(lane, { type: "director.gateway.request", requestId: "list", operation: { op: "list" } });
  assert.ok(listed?.type === "director.gateway.result" && listed.result.kind === "answered");
  assert.deepEqual(JSON.parse(listed.result.reply), { status: "unavailable", reason: "moving" });
  const assertion = await world.assertion(OPERATOR_EMAIL);
  for (const [path, body] of [["/settings/provider-accounts", { balancer: "codex", op: "add" }],
    ["/settings/provider-keys", { balancer: "codex", op: "remove", name: "work" }],
    ["/settings/provider-endpoints", { balancer: "endpoints", op: "off", name: "local", revision: "a".repeat(43) }]] as const) {
    const reply = await fetch(`http://127.0.0.1:${world.sidecar.address.port}${path}`, { method: "POST",
      headers: { origin: ALLOWED_ORIGIN, "content-type": "application/json", "cf-access-jwt-assertion": assertion }, body: JSON.stringify(body) });
    assert.deepEqual(await reply.json(), { status: "unavailable", reason: "moving" }, path);
  }
});

function moveSnapshot(name: string, agent: string, status: RawAgentSnapshot["agent_status"], extra: Partial<RawAgentSnapshot> = {}): RawAgentSnapshot {
  return { terminal_id: `${name}-terminal`, pane_id: `${name}-pane`, workspace_id: "move-workspace", name, agent, agent_status: status,
    agent_session: { source: `herdr:${agent}`, agent, kind: "id", value: `${name}-session` }, ...extra };
}

function moveList(agents: readonly RawAgentSnapshot[]): string {
  return serializeFrame({ type: "connector.feed", event: { event: "agent.list", fresh: true, agents } });
}

async function askMove(lane: Awaited<ReturnType<typeof openLane>>, busy?: Extract<ClientMessage, { type: "gateway.move.agents.request" }>["busy"]) {
  const reply = await exchange(lane, { type: "gateway.move.agents.request", requestId: randomUUID(), ...(busy === undefined ? {} : { busy }) });
  if (reply?.type !== "gateway.move.agents.result") throw new Error(`the host answered ${String(reply?.type)}`);
  return reply.result;
}

type MoveResult = Awaited<ReturnType<typeof askMove>>;

/** Asks until the host has applied what was sent and read the screens. */
async function askUntil<Kind extends "busy" | "stopped">(lane: Awaited<ReturnType<typeof openLane>>, kind: Kind, ready: (result: Extract<MoveResult, { kind: Kind }>) => boolean,
  busy?: Parameters<typeof askMove>[1]): Promise<Extract<MoveResult, { kind: Kind }>> {
  // A missed deadline ends the asking too, so a failing case doesn't go on polling.
  let settled = false;
  return await withTestDeadline((async () => {
    while (!settled) {
      const result = await askMove(lane, busy);
      if (result.kind !== kind) throw new Error(`the host answered ${result.kind}`);
      const answer = result as Extract<MoveResult, { kind: Kind }>;
      if (ready(answer)) return answer;
    }
    throw new Error("stopped asking");
  })(), `the host's ${kind} answer`).finally(() => { settled = true; });
}

const named = (rows: readonly { name: string }[]) => rows.map(row => row.name);

void test("CAI-7412: before a gateway move the host lists the busy agents, and afterwards those a person has to look at", async (context) => {
  const world = await startWorld(context, undefined, { readsClaudeStatus: true,
    launchRoutes: { claude: { route: "configured", label: "model gateway" }, codex: { route: "none" } } });
  const lane = await openLane(world);
  const paid = { paid_key: "work" };
  const claude = moveSnapshot("claude-busy", "claude", "working");
  const codex = moveSnapshot("codex-busy", "codex", "working", paid);
  const agy = moveSnapshot("agy-busy", "agy", "blocked", { gemini_route: "gateway" });
  const unnamedSession = moveSnapshot("codex-no-session", "codex", "working", { ...paid, agent_session: null });
  const swapped = moveSnapshot("codex-swapped", "codex", "working", paid);
  world.control.send(moveList([claude, codex, agy, unnamedSession, swapped, moveSnapshot("codex-gone", "codex", "working", paid),
    moveSnapshot("codex-resumed", "codex", "working", paid), moveSnapshot("claude-background", "claude", "idle", { claude_session_status: "shell" }),
    moveSnapshot("claude-unread", "claude", "idle"), moveSnapshot("codex-own", "codex", "working"),
    moveSnapshot("claude-on-run", "claude", "idle", { claude_session_status: "idle", active_run: { label: "build", started_at: "2026-12-27T12:00:00.000Z" } })]));

  // A screen is read after its list arrives, so the answer is asked for until every agent at work shows.
  const atWorkNames = ["agy-busy", "claude-background", "claude-busy", "claude-on-run", "codex-busy", "codex-gone", "codex-resumed", "codex-swapped"];
  const before = await askUntil(lane, "busy", result => atWorkNames.every(name => named(result.busy).includes(name)) && named(result.notKnown).includes("claude-unread")
    // The host's own first list, without which it is named beside the other machine.
    && !result.machines.includes("lane-host"));
  assert.deepEqual(named(before.busy).toSorted(), atWorkNames);
  // With no conversation yet Cairn shows a start, not work.
  assert.deepEqual(named(before.notKnown).toSorted(), ["claude-unread", "codex-no-session"]);
  const busyCodex = before.busy.find(row => row.name === "codex-busy")!;
  assert.deepEqual([busyCodex.machine, busyCodex.kind, busyCodex.state, busyCodex.route], [LANE_NODE_ID, "codex", "working", "gateway"]);
  assert.deepEqual(before.machines, [OTHER_NODE_ID]);

  const elsewhere = { machine: OTHER_NODE_ID, agentId: "far-terminal", name: "far", kind: "codex" };
  const earlier = [...before.busy, ...before.notKnown, elsewhere];
  world.control.send(moveList([claude, { ...codex, name: "codex-renamed", agent_status: "idle" }, agy, unnamedSession,
    { ...swapped, agent: "claude", agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: "codex-swapped-session" } },
    moveSnapshot("codex-resumed", "codex", "idle", { agent_session: { source: "herdr:codex", agent: "codex", kind: "id", value: "another-session" } }),
    moveSnapshot("claude-background", "claude", "idle"), moveSnapshot("claude-unread", "claude", "idle"), moveSnapshot("claude-on-run", "claude", "idle")]));
  const after = await askUntil(lane, "stopped", result => result.agents.some(row => row.name === "codex-gone" && row.reason === "gone"), earlier);
  assert.deepEqual(Object.fromEntries(after.agents.map(row => [row.name, row.reason])), {
    "claude-busy": "turn-cut", "agy-busy": "not-tried", "codex-gone": "gone", "codex-resumed": "restarted", "codex-no-session": "restarted",
    "codex-swapped": "restarted", "claude-background": "turn-cut", "claude-unread": "turn-cut", "claude-on-run": "turn-cut", "far": "machine-not-known",
  });

  world.control.send(serializeFrame({ type: "connector.feed.status", status: "feed-unavailable" }));
  const lost = await askUntil(lane, "stopped", result => result.machines.includes(LANE_NODE_ID), earlier);
  assert.deepEqual(lost.agents.map(row => row.reason), earlier.map(() => "machine-not-known"));
});

void test("CAI-7412: a configured route under another label doesn't leave an agent out, and an unreported one doesn't either", async (context) => {
  const world = await startWorld(context, undefined, { launchRoutes: { claude: { route: "configured", label: "corp proxy" } } });
  const lane = await openLane(world);
  world.control.send(moveList([moveSnapshot("other-label", "claude", "working"), moveSnapshot("unreported", "codex", "working")]));
  const reply = await askUntil(lane, "busy", result => named(result.busy).includes("unreported"));
  assert.deepEqual(reply.busy.map(row => [row.name, row.route]), [["other-label", "not-known"], ["unreported", "not-known"]]);
});

void test("CAI-7412: the host's own agents are listed", async (context) => {
  const world = await startWorld(context, undefined, { hostAgents: [moveSnapshot("host-busy", "codex", "working")] });
  const lane = await openLane(world);
  const reply = await askUntil(lane, "busy", result => !result.machines.includes("lane-host"));
  assert.deepEqual(reply.busy.map(row => [row.machine, row.name]), [["lane-host", "host-busy"]]);
});

void test("CAI-7412: a machine connected without a first list is not known", async (context) => {
  const world = await startWorld(context, undefined, { noFirstList: true });
  const lane = await openLane(world);
  const reply = await askUntil(lane, "busy", result => !result.machines.includes("lane-host"));
  assert.deepEqual(reply.machines.toSorted(), [LANE_NODE_ID, OTHER_NODE_ID].toSorted());
});

void test("CAI-7412: a machine whose connection is being replaced is not known, and is whole again after a pane closes meanwhile", async (context) => {
  const world = await startWorld(context);
  const lane = await openLane(world);
  const staying = moveSnapshot("staying", "codex", "working");
  const leaving = moveSnapshot("leaving", "codex", "working");
  world.control.send(moveList([staying, leaving]));
  await askUntil(lane, "busy", result => result.busy.length === 2);
  const next = await world.openControl("lane-control-next", true);
  await askUntil(lane, "busy", result => result.machines.includes(LANE_NODE_ID));
  next.send(serializeFrame({ type: "connector.feed", event: { event: "pane.closed", data: { pane_id: leaving.pane_id, workspace_id: leaving.workspace_id } } }));
  next.send(moveList([staying]));
  const whole = await askUntil(lane, "busy", result => !result.machines.includes(LANE_NODE_ID));
  assert.deepEqual(named(whole.busy), ["staying"]);
});

function statusChange(snapshot: RawAgentSnapshot, status: RawAgentSnapshot["agent_status"]): string {
  return serializeFrame({ type: "connector.feed", event: { event: "pane.agent_status_changed",
    data: { pane_id: snapshot.pane_id, workspace_id: snapshot.workspace_id, agent_status: status, agent: snapshot.agent! } } });
}

async function restingScreens(): Promise<(paneId: string) => string> {
  const [claude, codex, gemini] = await Promise.all(["claude-windows-idle.txt", "codex-mac-idle-ansi.txt", "agy-1.5.27-empty-plain.txt"]
    .map(async name => await readFile(new URL(`./fixtures/prompt/${name}`, import.meta.url), "utf8")));
  return paneId => paneId.startsWith("codex") ? codex! : paneId.startsWith("agy") ? gemini! : claude!;
}

/** Resolves once the host's feed shows each named agent waiting, after the message count given. */
async function shownWaiting(lane: Awaited<ReturnType<typeof openLane>>, names: readonly string[], from = 0): Promise<void> {
  await waitFor(() => names.every(name => lane.messages.slice(from).some(message =>
    message.type === "agent.state" && message.name === name && message.state === "waiting")), `${names.join(", ")} shown waiting`);
}

void test("a gateway move lists a Gemini background command after its turn ends", async (context) => {
  const readScreen = (name: string) => readFile(new URL(`./fixtures/prompt/${name}`, import.meta.url), "utf8");
  const [idle, turn, background] = await Promise.all([
    readScreen("agy-task-strip-plain.txt"), readScreen("agy-1.5.27-working-plain.txt"), readScreen("agy-background-command-derived-plain.txt"),
  ]);
  let screen = idle;
  const world = await startWorld(context, undefined, {
    launchRoutes: { gemini: { route: "configured", label: "Gemini gateway" } }, screenOf: () => screen,
  });
  const lane = await openLane(world);
  lane.socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "gemini-move-feed" }));
  const name = "agy-background";
  const agy = moveSnapshot(name, "agy", "done", { gemini_route: "gateway", state_change_seq: 12 });
  const publish = () => world.control.send(moveList([agy]));
  publish();
  await shownWaiting(lane, [name]);
  const observe = async (next: string, expectedBackground: true | undefined) => {
    const from = lane.messages.length;
    screen = next;
    publish();
    await waitFor(() => lane.messages.slice(from).some(message => message.type === "agent.state"
      && message.name === name && message.state === "running" && message.background === expectedBackground), "Gemini activity");
  };
  await observe(background, true);
  const moving = await askUntil(lane, "busy", result => named(result.busy).includes(name));
  assert.partialDeepStrictEqual(moving.busy.find(row => row.name === name), { kind: "gemini", state: "working", route: "gateway" });
  const from = lane.messages.length;
  screen = idle;
  publish();
  await shownWaiting(lane, [name], from);
  const resting = await askMove(lane);
  assert.ok(resting.kind === "busy");
  assert.ok(!named(resting.busy).includes(name));
  await observe(turn, undefined);
  await observe(background, true);
});

void test("CAI-7412: rest after a status change isn't proven until the next list", async (context) => {
  const world = await startWorld(context, undefined, { readsClaudeStatus: true, screenOf: await restingScreens() });
  const lane = await openLane(world);
  lane.socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "move-feed" }));
  const claude = moveSnapshot("claude-turn", "claude", "working", { claude_session_status: "busy" });
  const codex = moveSnapshot("codex-turn", "codex", "working");
  world.control.send(moveList([claude, codex]));
  await askUntil(lane, "busy", result => result.busy.length === 2);
  const changed = lane.messages.length;
  world.control.send(statusChange(claude, "idle"));
  world.control.send(statusChange(codex, "idle"));
  await shownWaiting(lane, ["claude-turn", "codex-turn"], changed);
  const between = await askMove(lane);
  assert.ok(between.kind === "busy");
  assert.deepEqual(named(between.notKnown).toSorted(), ["claude-turn", "codex-turn"]);

  const listed = lane.messages.length;
  world.control.send(moveList([{ ...claude, agent_status: "idle", claude_session_status: "idle" }, { ...codex, agent_status: "idle" },
    moveSnapshot("claude-file-busy", "claude", "idle", { claude_session_status: "busy" }),
    moveSnapshot("claude-starting", "claude", "working", { agent_session: null, interactive_ready: true })]));
  await shownWaiting(lane, ["claude-file-busy"], listed);
  const after = await askUntil(lane, "busy", result => !named(result.notKnown).includes("claude-turn") && !named(result.notKnown).includes("codex-turn")
    && named(result.notKnown).includes("claude-starting"));
  assert.deepEqual([named(after.busy), named(after.notKnown).toSorted()], [[], ["claude-file-busy", "claude-starting"]]);
});

void test("CAI-7412: without session readings a resting Claude and a resting Antigravity agent are not known", async (context) => {
  const world = await startWorld(context, undefined, { launchRoutes: {}, screenOf: await restingScreens() });
  const lane = await openLane(world);
  lane.socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "move-feed" }));
  world.control.send(moveList([moveSnapshot("claude-quiet", "claude", "idle"), moveSnapshot("agy-quiet", "agy", "idle"), moveSnapshot("codex-quiet", "codex", "idle")]));
  await shownWaiting(lane, ["claude-quiet", "agy-quiet", "codex-quiet"]);
  const reply = await askMove(lane);
  assert.ok(reply.kind === "busy");
  assert.deepEqual([named(reply.busy), named(reply.notKnown).toSorted()], [[], ["agy-quiet", "claude-quiet"]]);
});

void test("CAI-7412: an agent away for its permission switch is not known", async (context) => {
  const world = await startWorld(context, undefined, { readsClaudeStatus: true, screenOf: await restingScreens() });
  const lane = await openLane(world);
  lane.socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "move-feed" }));
  const agent = moveSnapshot("claude-away", "claude", "idle", { claude_session_status: "idle" });
  world.control.send(moveList([agent]));
  await shownWaiting(lane, ["claude-away"]);
  world.control.send(serializeFrame({ type: "connector.feed", event: { event: "agent.list", fresh: true, agents: [], open_switches: [{ id: "switch",
    state: "waiting", permissionMode: "bypass", pane_id: agent.pane_id, terminal_id: agent.terminal_id, session_id: "claude-away-session" }] } }));
  const reply = await askUntil(lane, "busy", result => result.notKnown.length === 1);
  assert.deepEqual(named(reply.notKnown), ["claude-away"]);
});

void test("CAI-7412: a pane that closes after a replaced connection's first partial list leaves the machine whole", async (context) => {
  const world = await startWorld(context);
  const lane = await openLane(world);
  const staying = moveSnapshot("staying", "codex", "working");
  const leaving = moveSnapshot("leaving", "codex", "working");
  world.control.send(moveList([staying, leaving]));
  await askUntil(lane, "busy", result => result.busy.length === 2);
  const next = await world.openControl("lane-control-next", true);
  next.send(moveList([staying]));
  await askUntil(lane, "busy", result => result.machines.includes(LANE_NODE_ID));
  next.send(serializeFrame({ type: "connector.feed", event: { event: "pane.closed", data: { pane_id: leaving.pane_id, workspace_id: leaving.workspace_id } } }));
  next.send(moveList([staying]));
  const whole = await askUntil(lane, "busy", result => !result.machines.includes(LANE_NODE_ID));
  assert.deepEqual(named(whole.busy), ["staying"]);
});

void test("CAI-7412: a waiting that only Herdr's word gives isn't proven rest", async (context) => {
  const world = await startWorld(context, undefined, { screenOf: () => "a screen nothing recognizes" });
  const lane = await openLane(world);
  lane.socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "move-feed" }));
  world.control.send(moveList([moveSnapshot("codex-unread-screen", "codex", "idle", { interactive_ready: true })]));
  await shownWaiting(lane, ["codex-unread-screen"]);
  const reply = await askMove(lane);
  assert.ok(reply.kind === "busy");
  assert.deepEqual(named(reply.notKnown), ["codex-unread-screen"]);
});

void test("CAI-7412: a ready Claude with no session reading is not known", async (context) => {
  const world = await startWorld(context, undefined, { readsClaudeStatus: true });
  const lane = await openLane(world);
  world.control.send(moveList([moveSnapshot("claude-asking", "claude", "idle", { agent_session: null, interactive_ready: true })]));
  const reply = await askUntil(lane, "busy", result => !result.machines.includes(LANE_NODE_ID) && !result.machines.includes("lane-host"));
  assert.deepEqual(named(reply.notKnown), ["claude-asking"]);
});

void test("CAI-7412: a host that can't read who belongs to the fleet says so instead of listing", async (context) => {
  const releases: Array<() => void | Promise<void>> = [];
  context.after(async () => { for (const release of releases.reverse()) await release(); });
  const root = await mkdtemp(join(tmpdir(), "cairn-compose-move-"));
  releases.push(() => rm(root, { recursive: true, force: true }));
  const socketPath = daemonSocketPath(root);
  const daemon = new CompositionFeedServer(socketPath, { agents: [] });
  await daemon.ready();
  releases.push(() => daemon.close());
  const statePath = join(root, "state", "fleet-revocation.json");
  await mkdir(dirname(statePath), { recursive: true });
  await writeFile(statePath, "not a revocation document", { mode: 0o600 });
  const credential = join(root, "member.json");
  await writeFile(credential, JSON.stringify({ nodeId: LANE_NODE_ID, secret: LANE_SECRET }), { mode: 0o600 });
  const sidecar = await composeSidecar(laneConfig(socketPath, statePath, credential, credential), {
    onDiagnostic: () => undefined, stateEnvironment: { XDG_STATE_HOME: join(root, "state-home") } });
  releases.push(() => sidecar.close());
  const browser = await openBrowser({ sidecar, register: (release: () => void) => { releases.push(release); } } as unknown as World);
  assert.deepEqual(await exchange(browser, { type: "gateway.move.agents.request", requestId: "unread" }),
    { type: "gateway.move.agents.result", requestId: "unread", result: { kind: "fleet-not-read" } });
});

void test("composed host delivers role guide notices through ReportPrompts for orchestrator changes and director naming", async (context) => {
  const diagnostics: string[] = [];
  const world = await startWorld(context, {}, { boundPrompt: true, trackedItem: true, diagnostics });
  const lane = await openLane(world);
  const browser = await openBrowser(world, await world.assertion(OPERATOR_EMAIL));
  lane.socket.send(serializeFrame({ type: "agent.feed.subscribe", requestId: "role-notice-feed" }));
  const [webCairn, dirCairn, boardCairn] = [randomUUID(), randomUUID(), randomUUID()];
  world.control.send(agentList("idle", [
    { terminal_id: "web-terminal", agent_status: "idle", agent: "claude", name: "web-agent",
      agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: "session-web" },
      pane_id: "pane-web", workspace_id: "ws-web", cairn_agent_id: webCairn, cairn_agent_id_status: "bound" },
    { terminal_id: "dir-terminal", agent_status: "idle", agent: "claude", name: "dir-agent",
      agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: "session-dir" },
      pane_id: "pane-dir", workspace_id: "ws-dir", cairn_agent_id: dirCairn, cairn_agent_id_status: "bound" },
    { terminal_id: "board-terminal", agent_status: "idle", agent: "claude", name: "board-agent",
      agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: "session-board" },
      pane_id: "pane-board", workspace_id: "ws-board", cairn_agent_id: boardCairn, cairn_agent_id_status: "bound" },
  ]));
  const rowOf = (sessionId: string) => lane.messages.find(message => message.type === "agent.state" && message.sessionId === sessionId);
  await waitFor(() => [SESSION_ID, "session-web", "session-dir", "session-board"].every(id => rowOf(id) !== undefined), "all four agent rows");
  const directorRow = rowOf(SESSION_ID)!;
  const dirTargetRow = rowOf("session-dir")!;
  assert.ok(directorRow.type === "agent.state" && dirTargetRow.type === "agent.state");

  const prompts = () => world.actionRequests.filter(frame => frame.action === "agent.prompt");
  const promptBody = (frame: ConnectorActionRequestFrame) => String(frame.payload.text).split("\n").slice(1).join("\n");

  // 0. Designate lane-target as director without saving a role first: delivers the director guide line.
  const directorRef = { kind: "session", node: LANE_NODE_ID, value: JSON.stringify(["claude", SESSION_ID]) } as const;
  const designated = await exchange(browser, { type: "operator.ask.request", requestId: "set-dir", operation: { action: "set-director", ref: directorRef, occurrenceId: directorRow.occurrenceId, expected: null } });
  assert.ok(designated?.type === "operator.ask.result" && designated.result.kind === "director");
  await waitFor(() => prompts().some(frame => frame.payload.paneId === PANE_ID), "director naming guide notice");

  // 1. Web menu promotes web-agent, repeats the same role, then cycles Lane -> Orchestrator on the same session queue.
  const webRef = { kind: "cairn", node: LANE_NODE_ID, value: webCairn } as const;
  assert.equal((await exchange(browser, { type: "agent.roles.request", requestId: "set-web", operation: { action: "set", ref: webRef, role: "orchestrator" } }))?.type, "agent.roles.snapshot");
  await waitFor(
    () => prompts().filter(frame => frame.payload.paneId === "pane-web").length === 1
      && diagnostics.some(line => line.startsWith("report delivered:") && line.includes("session session-web")),
    "web menu orchestrator guide notice write receipt",
  );
  assert.equal((await exchange(browser, { type: "agent.roles.request", requestId: "set-web-repeat", operation: { action: "set", ref: webRef, role: "orchestrator" } }))?.type, "agent.roles.snapshot");
  assert.equal((await exchange(browser, { type: "agent.roles.request", requestId: "set-web-lane", operation: { action: "set", ref: webRef, role: "lane" } }))?.type, "agent.roles.snapshot");
  assert.equal((await exchange(browser, { type: "agent.roles.request", requestId: "set-web-again", operation: { action: "set", ref: webRef, role: "orchestrator" } }))?.type, "agent.roles.snapshot");
  await waitFor(() => prompts().filter(frame => frame.payload.paneId === "pane-web").length >= 2, "second web menu orchestrator guide notice");
  assert.equal(prompts().filter(frame => frame.payload.paneId === "pane-web").length, 2);

  // 2. Director role tool promotes dir-agent.
  const dirReply = await exchange(lane, { type: "director.role.request", requestId: "dir-set", paneId: PANE_ID,
    operation: { action: "set", nodeId: LANE_NODE_ID, occurrenceId: dirTargetRow.occurrenceId } });
  assert.partialDeepStrictEqual(dirReply, { type: "director.role.result", outcome: "done" });
  await waitFor(() => prompts().some(frame => frame.payload.paneId === "pane-dir"), "director role orchestrator guide notice");

  // 3. Tracked work board promotes board-agent.
  const boardReply = await exchange(browser, { type: "tracked-work.orchestrator.set", requestId: "board-set", version: "1", itemId: "item-1", name: "board-agent" });
  assert.deepEqual(boardReply, { type: "tracked-work.orchestrator.saved", requestId: "board-set", itemId: "item-1" });
  await waitFor(() => prompts().some(frame => frame.payload.paneId === "pane-board"), "board orchestrator guide notice");

  // Count after all notices settled: one director naming at PANE_ID, two at pane-web, one at pane-dir, one at pane-board.
  const sent = prompts();
  assert.equal(sent.filter(frame => frame.payload.paneId === PANE_ID).length, 1);
  assert.equal(sent.filter(frame => frame.payload.paneId === "pane-web").length, 2);
  assert.equal(sent.length, 5);
  const directorPrompt = sent.find(frame => frame.payload.paneId === PANE_ID);
  assert.ok(directorPrompt !== undefined);
  assert.equal(directorPrompt.nodeId, LANE_NODE_ID);
  assert.equal(promptBody(directorPrompt), roleGuideLine("director", { name: "lane-target", nodeId: LANE_NODE_ID })!);
  for (const [paneId, agentName] of [["pane-web", "web-agent"], ["pane-dir", "dir-agent"], ["pane-board", "board-agent"]] as const) {
    const match = sent.find(frame => frame.payload.paneId === paneId);
    assert.ok(match !== undefined, paneId);
    assert.equal(match.nodeId, LANE_NODE_ID);
    assert.equal(promptBody(match), roleGuideLine("orchestrator", { name: agentName, nodeId: LANE_NODE_ID })!);
  }
});

async function resetNewsWorld(context: TestContext, provider: "codex" | "gemini" | "musecode") {
  const base = Date.now();
  const hour = 60 * 60 * 1000;
  let now = base - hour;
  let measured = base;
  let used = 70;
  let reportReset = false;
  let whenAvailable = true;
  let round: (() => Promise<void>) | undefined;
  const id = "ce".repeat(32);
  const nextReset = new Date(base + 3 * hour).toISOString();
  const world = await startWorld(context, { usage: true, gatewayOnLane: true }, {
    resetProvider: provider,
    ...(provider === "musecode" ? { launchRoutes: { muse: { route: "configured", label: "model gateway" } } } : {}),
    resetNewsIO: {
      now: () => now,
      schedule: run => { round = run; return undefined; },
      fetch: url => {
        if (url.pathname.endsWith("latest.json")) {
          if (!whenAvailable) return Promise.resolve(new Response(null, { status: 503 }));
          return Promise.resolve(Response.json({ providers: {
            openai: { latest_event: null }, google: { latest_event: null },
          } }));
        }
        return Promise.resolve(Response.json({ data: [{
          id: provider, scheduled_reset: null, active_watch: null,
          latest_reset: reportReset ? { id: "reset-proof", kind: "reset", reset_type: "full", announced: false,
            announced_at: new Date(base + 500).toISOString() } : null,
        }] }));
      },
    },
    ...(provider !== "gemini" ? {} : { geminiResetReading: includeAccountIds => ({
      status: "usage",
      keys: { status: "read", rows: [] },
      accounts: { status: "read", rows: [{ ...(includeAccountIds ? { resetAccountId: id } : {}), state: "active", pausedUntil: null, counts: null,
        limits: { fiveHour: { status: "unavailable", reason: "not-asked" },
          weekly: { status: "read", percentUsed: used, resetAt: used === 0 ? null : nextReset, measuredAt: new Date(measured).toISOString(), after: null } } }] },
    }) }),
  });
  if (provider === "gemini") {
    world.control.send(serializeFrame({ type: "connector.heartbeat", nonce: "1", sentAtMilliseconds: 1, resetAccountIds: true }));
    await waitFor(() => {
      const uplink = world.sidecar.connectorUplink;
      return uplink?.supportsResetAccountIds(LANE_NODE_ID) === true
        && uplink.actionCapabilitiesFor(LANE_NODE_ID).includes("balancer.accounts");
    }, "Gemini account read readiness");
  }
  const statePath = world.config.sidecar.fleet!.statePath;
  const asks = new DatabaseSync(`${statePath}.operator-asks`);
  try {
    const designation = { ref: { kind: "session", node: LANE_NODE_ID, value: JSON.stringify(["claude", SESSION_ID]) },
      label: null, updatedAt: new Date(base).toISOString() };
    asks.prepare("INSERT INTO director_designation VALUES (1, ?)").run(JSON.stringify(designation));
  } finally { asks.close(); }
  const notices = () => {
    const path = `${statePath}.director-inbox.sqlite`;
    if (!existsSync(path)) return [];
    const database = new DatabaseSync(path, { readOnly: true });
    try {
      const table = database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'entries'").get();
      return table === undefined ? [] : database.prepare("SELECT json_extract(record, '$.body.text') AS text FROM entries ORDER BY sequence").all()
        .map(row => String(row.text));
    } finally { database.close(); }
  };
  const poll = async () => {
    await waitFor(() => round !== undefined, "reset news round");
    const run = round!;
    now += hour;
    await run();
  };
  const drop = (future = false) => { used = provider === "gemini" ? 0 : 3; measured = base + (future ? hour : 1000); };
  const publishCodex = async () => {
    const nonce = String(measured);
    const frames: Array<Record<string, unknown>> = [];
    const receive = (data: RawData) => { frames.push(frameOf(data)); };
    world.control.on("message", receive);
    world.control.send(serializeFrame({ type: "connector.heartbeat", nonce, sentAtMilliseconds: 1,
      providerUsageProbe: { version: PROVIDER_USAGE_VERSION, ports: { codex: 2345 } } }));
    const echo = () => frames.find(frame => frame.type === "connector.heartbeat.ack" && frame.nonce === nonce);
    await waitFor(() => echo() !== undefined, "Codex usage grant");
    world.control.off("message", receive);
    const { generation } = (echo()!.providerUsage as { grants: { codex: { generation: number } } }).grants.codex;
    const observed = new Date(measured).toISOString();
    const weekly = { status: "available", percentUsed: used, resetAt: nextReset, measuredAt: observed };
    world.control.send(JSON.stringify({ type: PROVIDER_USAGE_FRAME, provider: "codex", generation,
      revision: used === 70 ? 1 : 2, pollNonce: nonce, body: JSON.stringify({
        version: PROVIDER_USAGE_VERSION, provider: "codex", status: "available", observedAt: observed,
        accounts: [id, "ab".repeat(32)].map(resetAccountId => ({ provider: "codex", resetAccountId, displayLabel: null,
          observedAt: observed, accountState: "active", fiveHour: { status: "unavailable" }, weekly })),
      }) }));
    await waitFor(() => {
      const state = world.sidecar.readUsageSnapshot().providers.codex;
      return state.status === "fresh" && state.observedAt === observed;
    }, "Codex usage snapshot");
  };
  return { world, poll, notices, drop, publishCodex, reportReset: () => { reportReset = true; },
    whenUnavailable: () => { whenAvailable = false; }, whenRecovered: () => { whenAvailable = true; } };
}

void test("Codex account messages confirm a reported reset in one director entry", async context => {
  const fixture = await resetNewsWorld(context, "codex");
  await fixture.publishCodex();
  await fixture.poll();
  fixture.reportReset();
  await fixture.poll();
  assert.equal(fixture.notices().length, 0);
  fixture.drop();
  await fixture.publishCodex();
  await fixture.poll();
  assert.equal(fixture.notices().length, 1);
  assert.match(fixture.notices()[0]!, /^Codex reset landed\. The provider has not posted about it\./u);
  assert.match(fixture.notices()[0]!, /Data from SI Resets/u);
  assert.match(fixture.notices()[0]!, /Account 1: 70% to 3% · Account 2: 70% to 3%/u);
});

void test("Gemini account replies report an early drop only after both sites are read", async context => {
  const fixture = await resetNewsWorld(context, "gemini");
  await fixture.poll();
  const baseline = fixture.world.actionRequests.find(request => request.action === "balancer.accounts");
  assert.partialDeepStrictEqual(baseline?.payload, { resetAccountIds: true });
  fixture.drop(true);
  await fixture.poll();
  await fixture.poll();
  assert.deepEqual(fixture.notices(), []);
  fixture.drop();
  fixture.whenUnavailable();
  await fixture.poll();
  assert.deepEqual(fixture.notices(), []);
  fixture.whenRecovered();
  await fixture.poll();
  assert.deepEqual(fixture.notices(), ["Gemini looks like a reset, no site reports it.\nAccount 1: 70% to 0%"]);
  await fixture.poll();
  assert.equal(fixture.notices().length, 1);
  assert.ok(fixture.world.actionRequests.every(request => request.action !== "balancer.accounts" || request.payload.op !== "usage" || request.payload.limits !== true));
});

void test("Only a Muse catalog reported by the machine enables Muse notices", async context => {
  const fixture = await resetNewsWorld(context, "musecode");
  fixture.reportReset();
  await fixture.poll();
  assert.deepEqual(fixture.notices(), []);
  fixture.world.control.send(serializeFrame({ type: "connector.heartbeat", nonce: "muse-catalog", sentAtMilliseconds: 1,
    launchModels: { muse: ["muse-wonder"] } }));
  await waitFor(() => fixture.world.sidecar.connectorUplink?.launchModelsFor(LANE_NODE_ID)?.muse?.length === 1, "Muse catalog");
  await fixture.poll();
  assert.match(fixture.notices()[0] ?? "", /^Muse Code reset reported\./u);
  const replacement = await fixture.world.openControl("muse-reconnected");
  await fixture.poll();
  const database = new DatabaseSync(`${fixture.world.config.sidecar.fleet!.statePath}${RESET_NEWS_SUFFIX}`, { readOnly: true });
  try {
    const installed = database.prepare("SELECT 1 FROM installed_accounts WHERE provider = 'musecode'");
    assert.ok(installed.get());
    replacement.send(serializeFrame({ type: "connector.heartbeat", nonce: "muse-withdrawn",
      sentAtMilliseconds: 1, museCatalogWithdrawn: true }));
    await waitFor(() => fixture.world.sidecar.connectorUplink?.museCatalogPresence(LANE_NODE_ID) === false, "withdrawn Muse catalog");
    await fixture.poll();
    assert.equal(installed.get(), undefined);
  } finally { database.close(); }
});
