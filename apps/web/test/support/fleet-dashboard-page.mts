import { PROTOCOL_VERSION_MAX, PROTOCOL_VERSION_MIN } from "@cairn/contract";
import type { UsageReading } from "../../src/features/transport/index.ts";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ReactNode } from "react";
import type { Browser, BrowserContext, BrowserContextOptions, Page } from "playwright";

import type { ProjectDetail, TrackedWorkPage, TrackedWorkPageRequest } from "@cairn/contract/tracked-work-page";
import type { AgentRolesRequestMessage, AskOperation, AskResult, FleetHealthSnapshotMessage, FleetRailGroupsRequestMessage, FleetRailGroupsSnapshotMessage, OperatorAnswer, OperatorAsk, OperatorAskRequestMessage, ServerMessage, SessionKeysMessage } from "@cairn/contract";
import type { ChatTranscriptTransport, TranscriptReadOutcome } from "../../src/features/chat/index.ts";
import { dashboardStorySnapshot } from "../../src/features/fleet/dashboard/dashboardStoryFleet.ts";
import type { AgentRow, FleetSnapshot } from "../../src/shared/fleet/model.ts";
import { sharedWebTestServerUrl } from "./shared-web-test-server.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./smoke-runtime.mts";

/** The design's fleet with some rows changed and others added. */
export function storyFleet(change: (rows: AgentRow[]) => AgentRow[]): FleetSnapshot {
  const snapshot = dashboardStorySnapshot();
  return { ...snapshot, agents: change(snapshot.agents) };
}

export const laneOrchestrator = "claude-cairn-orch";

export function workingLanesFleet(state: "lanes-working" | "idle" | "working"): FleetSnapshot {
  const working = state === "working";
  const assignment = state === "idle" ? "waiting" : "working";
  return storyFleet((rows) => rows.map((row): AgentRow => {
    switch (row.name) {
      case laneOrchestrator: return { ...row, liveness: working ? "live" : "idle", assignment: working ? "working" : "waiting", quietSeconds: null };
      case "codex-cairn-orch": return { ...row, liveness: "live", assignment: "working", parentId: "name:cairn-web-cai-2566",
        parentRef: { kind: "name", node: "mac", name: "cairn-web-cai-2566" } };
      case "cairn-web-cai-2565": return { ...row, liveness: "live", assignment, questionId: null,
        parentRef: { kind: "session", node: "mac", id: JSON.stringify(["claude", `session-${laneOrchestrator}`]) } };
      case "cairn-web-cai-2566": return { ...row, liveness: "live", assignment, questionId: null };
      case "design-muse": return { ...row, assignment: "working" };
      case "pwa-orch": return { ...row, quietSeconds: 2_700 };
      default: return row;
    }
  }));
}

interface PageHarness {
  readonly createLiveFleetSocketBridge: typeof import("../../src/features/transport/index.ts").createLiveFleetSocketBridge;
  readonly LiveFleetSource: typeof import("../../src/shared/fleet/liveSource.ts").LiveFleetSource;
  readonly act: (callback: () => void | Promise<void>) => Promise<void>;
  readonly createElement: (type: unknown, props?: unknown, ...children: unknown[]) => ReactNode;
  readonly createRoot: (container: HTMLElement) => { readonly render: (children: ReactNode) => void };
  readonly createMemoryHistory: (options: { initialEntries: string[] }) => {
    location: { pathname: string; searchStr: string };
    push: (path: string) => void;
    back: () => void;
    forward: () => void;
  };
  readonly SentImagesProvider: typeof import("@cairn/chat-view/sentImages").SentImagesProvider;
  readonly createPageStory: (initialEntry: string, scenario: "allLive", options: Record<string, unknown>) => ReactNode;
}

/** A restart the page's store holds for an agent, so the board shows its notice. */
export interface StoryRestart {
  readonly nodeId: string;
  readonly agentId: string;
  readonly occurrenceId: string;
  readonly agentName: string;
}

/** The page's lease and restart traffic, for tests that drive a switch by hand. */
export interface StoryWire {
  /** Session ids the page asked a lease for, in order. */
  readonly claims: string[];
  /** Agent ids the page sent a restart for, in order. */
  readonly restarts: string[];
  /** Kills the page sent, with the session and occurrence each one named. */
  readonly kills: { sessionId: string; occurrenceId: string }[];
  readonly keys: SessionKeysMessage[];
  /** Every frame the page sent on the wire, in order. */
  readonly sent: Record<string, unknown>[];
  /** Closes the keyboard wire socket, as a drop would. */
  readonly drop: () => void;
  /** Reopens the keyboard wire socket and answers its hello again. */
  readonly reconnect: () => void;
  readonly replyToKey: (reply: Record<string, unknown>) => void;
  /** Grants the latest claim on that session. */
  readonly grant: (sessionId: string) => void;
  readonly restartStatus: (agentId: string) => string | undefined;
  /** The page's lease reading for a session, so a test can prove an injected lease landed. */
  readonly leaseHolder: (nodeId: string, sessionId: string) => { kind: string; ownerId: string | null };
  /** Delivers a lease grant from the wire, as another page's claim or a takeover would. */
  readonly receiveGrant: (lease: StoryHeldLease, epoch: number) => void;
}

declare global {
  interface Window {
    dashboardHistory?: ReturnType<PageHarness["createMemoryHistory"]>;
    storyWire?: StoryWire;
    /** The page's fleet source, so a test can deliver a later snapshot. */
    storyFleet?: { push: (snapshot: FleetSnapshot) => Promise<void>; receive: (message: ServerMessage) => Promise<void>; disconnect: () => Promise<void>; reconnect: () => Promise<void>; signOut: () => Promise<void>; answerFromHost: (nodeId: string) => Promise<void> };
    storyTranscriptReads?: () => number;
    storyTranscriptCursors?: () => Promise<(string | null)[]>;
    publishStoryHealth?: (readings: FleetHealthSnapshotMessage["readings"], gatewayKeyFailures?: FleetHealthSnapshotMessage["gatewayKeyFailures"], disks?: FleetHealthSnapshotMessage["disks"]) => Promise<void>;
    storyAsks?: StoryAsks;
    /** Present when the page was opened with `hovers`. */
    storyHovers?: StoryHovers;
    /** Present when the page was opened with `roles`. */
    storyRoles?: StoryRoles;
    /** The real-size host behind tracked work, when the page was opened with `realSize`. */
    realSizeHost?: import("./tracked-work-real-size.mts").RealSizeHost;
    /** Serves revised detail on the next refresh. */
    refreshTrackedWork?: (detail: ProjectDetail) => Promise<void>;
    /** Once set, the tracked work host keeps each page read here until the test answers or fails it. */
    heldReads?: { readonly project: string | null; readonly answer: () => Promise<void>; readonly fail: () => Promise<void> }[];
    /** While true, the tracked work host keeps the reply to a removal or an orchestrator choice until `releaseReply` runs. */
    holdReply?: boolean;
    releaseReply?: () => Promise<void>;
  }
}

/** What the next ask list request answers: an open count, or an error as an unreadable store gives. */
export type StoryAskFeed = number | "unreadable";

/** The page's ask feed, so a test can post or answer asks between polls. */
export interface StoryAsks {
  readonly set: (feed: StoryAskFeed) => void;
  /** Sets the asks that the next list request returns. */
  readonly list: (asks: NonNullable<DashboardPageOptions["listedAsks"]>) => void;
  /** Drops the ask feed's connection, as a lost socket does. */
  readonly disconnect: () => void;
  /** Drops the updates' connection and makes a new one, which asks for the list again. */
  readonly reconnectUpdates: () => Promise<void>;
  readonly connect: () => void;
  readonly refuseAnswers: (message: string) => void;
  /** List requests answered so far. */
  readonly answered: () => number;
  /** Replaces the stored ask with the same id, for the next read of it. */
  readonly replace: (ask: OperatorAsk) => void;
  /** Run, output and terminal frames the page sent; a test answers them with `receive`. */
  readonly sent: Array<Record<string, unknown> & { type: string; requestId: string }>;
  readonly receive: (frame: Record<string, unknown>) => Promise<void>;
  /** How reads of one ask go from now on; "answer" and "fail" also settle the reads held until now. */
  readonly reads: (mode: "answer" | "hold" | "fail") => void;
  /** Reads of one ask that were held or failed so far. */
  readonly unanswered: () => number;
}

/** The page's role requests, which a test answers as the sidecar would. */
export interface StoryRoles {
  readonly sent: AgentRolesRequestMessage[];
  readonly receive: (frame: ServerMessage) => Promise<void>;
}

/** The page's definition and ticket sources, on a clock the test steps. */
export interface StoryHovers {
  /** Definition requests the page has sent. */
  readonly definitions: Array<{ requestId: string; term: string }>;
  /** Ticket keys the page has asked for, recorded as each lookup starts. */
  readonly tickets: string[];
  /** Hands the page a reply frame, as the host's connection does. */
  readonly reply: (frame: Record<string, unknown>) => Promise<void>;
  readonly advance: (milliseconds: number) => Promise<void>;
}

export interface DashboardPageOptions {
  /** Every machine offers Clear line; a press is kept on `data-cleared` and finds these rows standing. */
  readonly clearLineFinds?: readonly string[];
  readonly route?: string;
  readonly transcript?: { readonly sessionId: string; readonly page: TranscriptReadOutcome; readonly nextPage?: TranscriptReadOutcome };
  /** The fleet to show; the design's fleet from dashboardStoryFleet.ts when absent. */
  readonly snapshot?: FleetSnapshot;
  readonly context?: BrowserContextOptions;
  /** Runs before the page opens, to add init scripts (a storage patch) to the fresh context. */
  readonly prepare?: (context: BrowserContext) => Promise<void>;
  readonly restart?: StoryRestart;
  /** Lease claims that a test grants by hand and restarts that are counted; inert transports otherwise. */
  readonly wire?: boolean | "keyboard" | "fleet";
  readonly health?: boolean;
  /** The usage reading the Usage page shows. */
  readonly usage?: UsageReading;
  /** Serves tracked work through the real reader: the installer is tracked once the form submits, and the first project is too large to show. */
  readonly trackedWork?: boolean;
  /** Served in place of the sample's detail when its project is selected. */
  readonly trackedWorkDetail?: ProjectDetail;
  /** The numbers above the projects; the sample page has none. */
  readonly trackedWorkNumbers?: TrackedWorkPage["numbers"];
  /** Serves the real-size Web V1 project through the real reader, from a sidecar that pages it or one that predates paging. */
  readonly realSize?: "paged" | "legacy";
  readonly railGroupsUnavailable?: boolean;
  /** Serves the ask list through the real ask transport, starting from this feed. */
  readonly asks?: StoryAskFeed;
  /** Operator answers the ask transport serves, newest first; opening one marks it read. Needs `asks`. */
  readonly answers?: readonly OperatorAnswer[];
  /** Asks the ask transport returns by id. Needs `asks`. */
  readonly askDetails?: readonly OperatorAsk[];
  /** Asks the list request returns. Needs `asks`. */
  readonly listedAsks?: Readonly<Extract<AskResult, { kind: "list" }>["asks"]>;
  /** Mounts the definition and ticket sources the app mounts around every page. */
  readonly hovers?: boolean;
  /** Mounts the real role transport, connected, with its requests on `window.storyRoles`. */
  readonly roles?: boolean;
  /** Leases held before the page opens; needs `wire`. The operator's own owner id is `story-operator`. */
  readonly heldLeases?: readonly StoryHeldLease[];
  /** Session commands are offered (Model, New conversation); the story answers them refused. */
  readonly sessionCommands?: boolean;
}

export interface StoryHeldLease {
  readonly nodeId: string;
  readonly sessionId: string;
  readonly ownerId: string;
}

// The URLs the dev server gives the pages' own imports, so the test's providers share their contexts.
const packageModule = (name: string): string => `/@fs${pathToFileURL(fileURLToPath(import.meta.resolve(name))).pathname}`;
const HOVER_MODULES = {
  glossary: packageModule("@cairn/chat-view/GlossaryPopover"),
  ticket: packageModule("@cairn/chat-view/TicketLink"),
};

/**
 * Opens the app's page story in a fresh context, wrapped in a transcript connection that answers
 * each agent's last line from the story fleet. The memory history is on `window.dashboardHistory`.
 */
export async function openDashboardPage(
  browser: Browser,
  viewport: { readonly width: number; readonly height: number },
  options: DashboardPageOptions = {},
): Promise<Page> {
  const origin = sharedWebTestServerUrl();
  const context = await browser.newContext({ viewport, ...options.context });
  await options.prepare?.(context);
  const page = await context.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.goto(`${origin}/`, { waitUntil: "load" });
  if (options.transcript?.nextPage !== undefined) { await page.clock.install({ time: 0 }); await page.clock.pauseAt(86_400_000); }
  await page.evaluate(async ({ harnessOrigin, route, snapshot, restart, wire, protocolFloor, protocolMax, heldLeases, health, trackedWorkHost, trackedWorkDetail, trackedWorkNumbers, realSize, asks, answers, askDetails, listedAsks, railGroupsUnavailable, transcript, hoverModules, roles, clearLineFinds, usageReading, sessionCommands }) => {
    const harness = await import(`${harnessOrigin}/session-replacement-browser-harness.js`) as unknown as PageHarness;
    const fleet = await import(`${harnessOrigin}/src/features/fleet/dashboard/dashboardStoryFleet.ts`) as
      typeof import("../../src/features/fleet/dashboard/dashboardStoryFleet.ts");
    const chat = await import(`${harnessOrigin}/src/features/chat/index.ts`) as typeof import("../../src/features/chat/index.ts");
    const restarts = await import(`${harnessOrigin}/src/features/restart/index.ts`) as typeof import("../../src/features/restart/index.ts");
    const leases = await import(`${harnessOrigin}/src/features/lease/index.ts`) as typeof import("../../src/features/lease/index.ts");
    const fixtures = await import(`${harnessOrigin}/src/shared/fleet/fixtureSource.ts`) as typeof import("../../src/shared/fleet/fixtureSource.ts");
    const { storySendTransport } = await import(`${harnessOrigin}/src/app/pages/storySupport.tsx`) as typeof import("../../src/app/pages/storySupport.tsx");
    const restartStore = new restarts.RestartStateStore();
    const killing = await import(`${harnessOrigin}/src/features/kill/index.ts`) as typeof import("../../src/features/kill/index.ts");
    const killStore = new killing.KillStateStore();
    const sentKills: StoryWire["kills"] = [];
    const leaseStore = new leases.LeaseStateStore();
    leaseStore.setConnectionIdentity("story-operator");
    const claims: string[] = [];
    const sentRestarts: string[] = [];
    const keys: SessionKeysMessage[] = [];
    const sentFrames: Record<string, unknown>[] = [];
    const keyboardSocket: { drop?: () => void; reconnect?: () => void; source?: InstanceType<typeof harness.LiveFleetSource> } = {};
    let receive: StoryWire["replyToKey"] | undefined;
    const claimRequests = new Map<string, { nodeId: string; requestId: string }>();
    window.storyWire = {
      claims,
      restarts: sentRestarts,
      kills: sentKills,
      keys,
      sent: sentFrames,
      drop: () => keyboardSocket.drop?.(),
      reconnect: () => keyboardSocket.reconnect?.(),
      replyToKey: (reply) => receive?.(reply),
      grant: (sessionId) => {
        const request = claimRequests.get(sessionId);
        if (request === undefined) {
          throw new Error(`no claim on ${sessionId}`);
        }
        leaseStore.receive({
          type: "lease.granted",
          nodeId: request.nodeId,
          sessionId,
          requestId: request.requestId,
          ownerId: "story-operator",
          epoch: claims.length,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          expiresInMilliseconds: 60_000,
        });
      },
      restartStatus: (agentId) => restartStore.list().find((record) => record.agentId === agentId)?.status,
      receiveGrant: (lease, epoch) => {
        leaseStore.receive({
          type: "lease.granted",
          nodeId: lease.nodeId,
          sessionId: lease.sessionId,
          requestId: `story-grant-${String(epoch)}`,
          ownerId: lease.ownerId,
          epoch,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          expiresInMilliseconds: 60_000,
        });
      },
      leaseHolder: (nodeId, sessionId) => {
        const state = leaseStore.get({ nodeId, sessionId });
        return { kind: state.kind, ownerId: state.ownerId };
      },
    };
    for (const [index, held] of heldLeases.entries()) {
      leaseStore.receive({
        type: "lease.granted",
        nodeId: held.nodeId,
        sessionId: held.sessionId,
        requestId: `story-held-${String(index)}`,
        ownerId: held.ownerId,
        epoch: 1,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        expiresInMilliseconds: 60_000,
      });
    }
    if (restart !== null) {
      const { agentName, ...target } = restart;
      restartStore.begin(target, "default", "claude", agentName);
    }
    const leaseTransport = wire
      ? {
          store: leaseStore,
          claimLease: (key: { nodeId: string; sessionId: string }) => {
            claims.push(key.sessionId);
            const requestId = `story-claim-${String(claims.length)}`;
            claimRequests.set(key.sessionId, { nodeId: key.nodeId, requestId });
            return leaseStore.beginClaim(key, requestId);
          },
          releaseLease: () => false,
        }
      : undefined;
    const killTransport = wire
      ? {
          store: killStore,
          takeoverAvailable: () => true,
          sendKill: (key: { nodeId: string; sessionId: string }, epoch: number, target: Parameters<typeof killStore.beginKill>[0], takeover = false) => {
            const lease = leaseStore.get(key);
            if (!takeover && (lease.kind !== "yours" || lease.epoch !== epoch)) return false;
            if (!killStore.beginKill({ ...target, ...key, requestId: `story-kill-${String(sentKills.length + 1)}` })) return false;
            sentKills.push({ sessionId: key.sessionId, occurrenceId: target.occurrenceId });
            return true;
          },
        }
      : undefined;
    const restartTransport = {
      store: restartStore,
      sendRestart: (target: { nodeId: string; agentId: string; occurrenceId: string }) => {
        if (!wire) {
          return false;
        }
        sentRestarts.push(target.agentId);
        restartStore.markSending(target, `story-restart-${String(sentRestarts.length)}`);
        return true;
      },
      restartAvailable: () => true,
    };
    const shownFleet = snapshot ?? fleet.dashboardStorySnapshot();
    const keyboardTransport = wire === "keyboard" ? (() => {
      const send = storySendTransport();
      let helloId: string | undefined;
      const keyboardSource = new harness.LiveFleetSource({ initialSnapshot: shownFleet, requireInputInference: true });
      const bridge = harness.createLiveFleetSocketBridge(keyboardSource, {
        sendRef: { current: (payload) => {
          const frame = JSON.parse(payload) as SessionKeysMessage | { type: "hello"; requestId: string };
          sentFrames.push(frame);
          if (frame.type === "hello") helloId = frame.requestId;
          if (frame.type === "session.keys") keys.push(frame);
          return true;
        } },
        closeForReconnectRef: { current: () => undefined },
      }, leaseStore, undefined, undefined, undefined, send.store, undefined, undefined, undefined, send.keyboardStore);
      receive = (message) => bridge.callbacks.onMessage(new MessageEvent("message", { data: JSON.stringify(message) }));
      bridge.callbacks.onOpen(new Event("open"), () => true, () => undefined);
      receive({ type: "hello.ack", requestId: helloId, nodeId: "mac", ownerId: "story-operator", protocolVersion: protocolFloor, protocolVersions: { min: protocolFloor, max: protocolFloor }, capabilities: [] });
      if (!bridge.takeoverAvailable()) throw new Error("fixture did not negotiate takeover support");
      keyboardSocket.source = keyboardSource;
      keyboardSocket.drop = () => bridge.callbacks.onClose({} as CloseEvent);
      keyboardSocket.reconnect = () => {
        bridge.callbacks.onOpen(new Event("open"), () => true, () => undefined);
        receive?.({ type: "hello.ack", requestId: helloId, nodeId: "mac", ownerId: "story-operator", protocolVersion: protocolMax, protocolVersions: { min: protocolFloor, max: protocolMax }, capabilities: [] });
      };
      return { ...send, sendKeys: bridge.sendKeys, sendPrompt: bridge.sendPrompt, sendInput: bridge.sendInput, sendTerminalReply: bridge.sendTerminalReply, sendAnswer: bridge.sendAnswer, sendSessionCommand: bridge.sendSessionCommand, sessionCommandsAvailable: bridge.sessionCommandsAvailable, clearInputLine: bridge.clearInputLine, cancelWaiting: bridge.cancelWaiting, compact: bridge.compact, attachmentsNegotiated: bridge.attachmentsNegotiated, takeoverAvailable: bridge.takeoverAvailable, effortKeysAvailable: bridge.effortKeysAvailable };
    })() : undefined;
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const container = document.getElementById("root");
    if (container === null) {
      throw new Error("index.html has no #root");
    }
    const history = harness.createMemoryHistory({ initialEntries: [route] });
    const fixtureSource = new fixtures.FixtureFleetSource("allLive", clearLineFinds === null ? shownFleet
      : { ...shownFleet, feeds: shownFleet.feeds.map((feed) => ({ ...feed, clearLine: true })) });
    function liveFleetFixture() {
      if (wire !== "fleet") return undefined;
      const source = new harness.LiveFleetSource({ initialSnapshot: shownFleet, requireInputInference: true });
      source.setNegotiatedVersion(protocolMax);
      const bridge = harness.createLiveFleetSocketBridge(source,
        { sendRef: { current: () => false }, closeForReconnectRef: { current: () => undefined } }, leaseStore);
      return { source, bridge };
    }
    const liveFleet = liveFleetFixture();
    const fleetSource = liveFleet?.source ?? keyboardSocket.source ?? fixtureSource;
    const sessionCommandTransport = !sessionCommands ? undefined : { ...storySendTransport(), sessionCommandsAvailable: () => true, sendSessionCommand: () => Promise.resolve({ outcome: "refused" as const, reason: "story" }), compact: { available: () => true, request: () => Promise.resolve({ outcome: "refused" as const, reason: "story" }) } };
    const clearing = clearLineFinds === null ? undefined : { ...storySendTransport(), clearInputLine: (_key: unknown, _epoch: number, rows: readonly string[]) => {
      document.body.dataset["cleared"] = rows.join("/");
      return Promise.resolve({ rows: clearLineFinds });
    } };
    const fleetHealth = health ? await import(`${harnessOrigin}/src/features/transport/fleet-health.ts`).then(module => {
      let requestId: string | undefined;
      const bridge = (module as typeof import("../../src/features/transport/fleet-health.ts")).createFleetHealthReader(payload => {
        requestId = (JSON.parse(payload) as { requestId: string }).requestId;
        return true;
      });
      bridge.connect("test-host");
      window.publishStoryHealth = async (readings, gatewayKeyFailures, disks) => {
        if (requestId === undefined) throw new Error("Fleet Health did not request a snapshot");
        await harness.act(() => {
          bridge.receive({ type: "fleet.health.snapshot", version: "1", requestId, readings,
            ...(gatewayKeyFailures === undefined ? {} : { gatewayKeyFailures }),
            ...(disks === undefined ? {} : { disks }) });
        });
      };
      return bridge.reader;
    }) : undefined;
    /** Keeps a page read for the test once it set `heldReads`; false leaves the reply to the host. */
    const holdRead = (message: { type: string; requestId: string; request?: string }, reply: object, receive: (frame: object) => Promise<void>) => {
      if (window.heldReads === undefined || (message.type !== "tracked-work.page.get" && message.type !== "tracked-work.summary.get")) return false;
      const { project } = JSON.parse(message.request ?? "") as TrackedWorkPageRequest;
      window.heldReads.push({ project, answer: () => receive(reply), fail: () => receive({ type: "error", requestId: message.requestId, code: "internal", message: "Refused" }) });
      return true;
    };
    const trackedWork = trackedWorkHost ? await import(`${harnessOrigin}/src/features/transport/tracked-work.ts`).then(async (module) => {
      const { trackedWorkSamplePage } = await import(`${harnessOrigin}/source-indicators-harness.js`) as { trackedWorkSamplePage: (project: string | null) => TrackedWorkPage };
      const tracked = new Set(["tracker", "review-service", "antigravity", "muse"]);
      // A tracked initiative lists three projects, all at the tier it was added at.
      const launchProjects = ["launch-core", "launch-web", "launch-keel"];
      let initiativeTracked = false;
      // Stays on the board when the initiative is removed, as a project tracked on its own does.
      const launchOwn = "launch-web";
      let launchOwnLeft = false;
      const removeInitiative = () => {
        if (!initiativeTracked) return [];
        [initiativeTracked, launchOwnLeft] = [false, true];
        return launchProjects.filter((project) => project !== launchOwn);
      };
      const remove = (requestId: string, itemId: string) => {
        const wasThere = itemId === "launch" ? initiativeTracked : tracked.delete(itemId);
        const itemIds = itemId === "launch" ? removeInitiative() : wasThere ? [itemId] : [];
        return { type: "tracked-work.removed", requestId, removed: wasThere, itemIds };
      };
      const listedInLaunch = () => (initiativeTracked ? launchProjects : launchOwnLeft ? [launchOwn] : []);
      const orchestrators = new Map<string, string>();
      const setOrchestrator = ({ requestId, itemId, name }: { requestId: string; itemId: string; name: string | null }) => {
        if (name === null) orchestrators.delete(itemId);
        else orchestrators.set(itemId, name);
        return { type: "tracked-work.orchestrator.saved", requestId, itemId };
      };
      const withOrchestrator = (entry: TrackedWorkPage["rail"][number]) => {
        const name = orchestrators.get(entry.itemId);
        return name === undefined ? entry : { ...entry, orchestrator: null, namedOrchestrator: { name, state: "not-running" } };
      };
      const registerInitiative = (requestId: string, externalId: string) => {
        if (externalId !== "a1b2c3d4e5f6") return { type: "error", requestId, code: "invalid-request", message: `unexpected initiative ${externalId}` };
        const created = !initiativeTracked;
        initiativeTracked = true;
        return { type: "tracked-work.registered", requestId, itemId: "launch", created };
      };
      let currentDetail = trackedWorkDetail;
      const answer = (message: { type: string; requestId: string; request?: string }) => {
        if (message.type === "tracked-work.register") {
          const { initiativeRef } = JSON.parse((message as unknown as { registration: string }).registration) as { initiativeRef?: { externalId: string } };
          if (initiativeRef !== undefined) return registerInitiative(message.requestId, initiativeRef.externalId);
          const submitted = (JSON.parse((message as unknown as { registration: string }).registration) as { projectRef: { externalId: string } }).projectRef.externalId;
          if (submitted !== "0123456789ab") return { type: "error", requestId: message.requestId, code: "invalid-request", message: `unexpected project ${submitted}` };
          const created = !tracked.has("installer");
          tracked.add("installer");
          return { type: "tracked-work.registered", requestId: message.requestId, itemId: "installer", created };
        }
        if (message.type === "tracked-work.remove") {
          return remove(message.requestId, (message as unknown as { itemId: string }).itemId);
        }
        if (message.type === "tracked-work.orchestrator.set") return setOrchestrator(message as unknown as Parameters<typeof setOrchestrator>[0]);
        const request = JSON.parse(message.request ?? "") as TrackedWorkPageRequest;
        const sample = trackedWorkSamplePage(request.project);
        const single = sample.rail.filter((entry) => tracked.has(entry.itemId));
        const grouped = listedInLaunch().map((itemId) => ({ ...sample.rail[0]!, itemId, words: itemId, project: { name: `Launch ${itemId.slice(7)}`, url: sample.rail[0]!.project!.url.replace("tracker", itemId) }, tier: "now", ...(initiativeTracked ? { initiative: { id: "launch", name: "Launch 1.0" } } : {}) }));
        const afterNow = single.findLastIndex((entry) => entry.tier === "now") + 1;
        const rail = [...single.slice(0, afterNow), ...grouped, ...single.slice(afterNow)].map(withOrchestrator);
        const tooLarge = (request.project ?? rail[0]?.itemId) === "tracker";
        // Installer carries a keel, as a project with a Keel link does; Antigravity has none and its keel is not set up.
        const keel = { sections: [{ section: 1, title: "Build" }], criticalPath: ["1.1", "1.2"], openCriticalPath: ["1.2"], tasks: [
          { task: "1.1", section: 1, wave: 1, line: "Read the link", title: "Read the link", flag: null, complexity: "standard", dependsOn: [], state: "done" },
          { task: "1.2", section: 1, wave: 2, line: "Show the keel", title: "Show the keel", flag: null, complexity: "standard", dependsOn: ["1.1"], state: "ready" },
        ] };
        const selection = currentDetail !== null && currentDetail.itemId === request.project ? { kind: "project", detail: currentDetail }
          : sample.selection.kind === "project" && sample.selection.detail.itemId === "installer" ? { ...sample.selection, detail: { ...sample.selection.detail, keel } } : sample.selection;
        const page = { ...sample, rail, ...trackedWorkNumbers === null ? {} : { numbers: trackedWorkNumbers }, ...request.project === "antigravity" ? { notSetUp: ["keel"] } : {}, selection: tooLarge ? { kind: "too-large", itemId: "tracker" } : selection };
        return { type: "tracked-work.page.snapshot", requestId: message.requestId, page: JSON.stringify(page) };
      };
      const bridge = (module as typeof import("../../src/features/transport/tracked-work.ts")).createTrackedWorkReader((text) => {
        const message = JSON.parse(text) as { type: string; requestId: string; request?: string };
        const reply = answer(message);
        const receive = (frame: object) => harness.act(() => { bridge.receive(frame, JSON.stringify(frame)); });
        const deliver = () => receive(reply);
        if (holdRead(message, reply, receive)) return true;
        if ((message.type === "tracked-work.remove" || message.type === "tracked-work.orchestrator.set") && window.holdReply === true) window.releaseReply = deliver;
        else queueMicrotask(() => void deliver());
        return true;
      });
      bridge.connect("test-host");
      window.refreshTrackedWork = async (detail) => {
        currentDetail = detail;
        await harness.act(() => { bridge.reader.refresh(); });
      };
      return bridge.reader;
    }) : undefined;
    const realSizeWork = realSize === null ? undefined : await import(`${harnessOrigin}/src/features/transport/tracked-work.ts`).then(async (module) => {
      const { createRealSizeHost } = await import(`${harnessOrigin}/test/support/tracked-work-real-size.mts`) as typeof import("./tracked-work-real-size.mts");
      const host = createRealSizeHost(realSize === "paged");
      window.realSizeHost = host;
      const bridge = (module as typeof import("../../src/features/transport/tracked-work.ts")).createTrackedWorkReader((text) => {
        const message = JSON.parse(text) as { type: string; requestId: string; request?: string };
        const reply = host.answer(message);
        const receive = (frame: object) => harness.act(() => { bridge.receive(frame, JSON.stringify(frame)); });
        if (!holdRead(message, reply, receive)) queueMicrotask(() => void receive(reply));
        return true;
      });
      bridge.connect("test-host", realSize === "paged");
      return bridge.reader;
    });
    const sent: StoryAsks["sent"] = [];
    const terminals = asks === null ? undefined : await import(`${harnessOrigin}/src/features/transport/terminals.ts`) as
      typeof import("../../src/features/transport/terminals.ts");
    const terminalBridge = terminals?.createTerminalTransport(text => { sent.push(JSON.parse(text) as StoryAsks["sent"][number]); return true; });
    terminalBridge?.connect();
    const updates = asks === null ? undefined : await import(`${harnessOrigin}/src/features/transport/machine-updates.ts`) as
      typeof import("../../src/features/transport/machine-updates.ts");
    const updateBridge = updates?.createMachineUpdateTransport(text => { sent.push(JSON.parse(text) as StoryAsks["sent"][number]); return true; });
    updateBridge?.connect();
    const operatorAsks = asks === null ? undefined : await import(`${harnessOrigin}/src/features/transport/operator-asks.ts`).then(module => {
      let feed: StoryAskFeed = asks;
      let stored = answers ?? [];
      let details = askDetails;
      let answered = 0;
      let answerRefusal: string | undefined;
      let reads: "answer" | "hold" | "fail" = "answer";
      let unanswered = 0;
      const held: { requestId: string; operation: AskOperation }[] = [];
      let listed = listedAsks;
      const unreadAnswers = () => stored.filter(answer => answer.readAt === null).length;
      const answerResult = (operation: AskOperation): AskResult | undefined => {
        if (operation.action === "list-answers") {
          return { kind: "answers", answers: [...stored], unreadCount: unreadAnswers(), nextOffset: null };
        }
        const asked = operation.action === "get" || operation.action === "answer"
          ? details.find(ask => ask.id === operation.id && (operation.action === "get" || ask.status === "answered"))
          : undefined;
        if (asked !== undefined) return { kind: "detail", link: null, ask: asked };
        if (operation.action !== "open-answer") return undefined;
        stored = stored.map(answer => answer.id === operation.id ? { ...answer, readAt: answer.readAt ?? "2026-11-24T21:00:00.000Z" } : answer);
        const opened = stored.find(answer => answer.id === operation.id);
        return opened === undefined ? undefined : { kind: "answer", link: null, answer: opened };
      };
      const bridge = (module as typeof import("../../src/features/transport/operator-asks.ts")).createOperatorAskTransport(payload => {
        const frame = JSON.parse(payload) as OperatorAskRequestMessage;
        if (frame.type !== "operator.ask.request") {
          sent.push(frame);
          return true;
        }
        const { requestId, operation } = frame;
        if (operation.action === "answer") { sent.push(frame); if (reads === "hold") return true; }
        if (operation.action === "get" && reads !== "answer") {
          unanswered += 1;
          if (reads === "fail") queueMicrotask(() => void harness.act(() => { fail(requestId); }));
          else held.push({ requestId, operation });
          return true;
        }
        const served = feed;
        const answerReply = answerResult(operation);
        queueMicrotask(() => {
          answered += 1;
          void harness.act(() => {
            bridge.receive(operation.action === "answer" && answerRefusal !== undefined
              ? { type: "error", requestId, code: "validation-failed", message: answerRefusal }
              : answerReply !== undefined ? { type: "operator.ask.result", requestId, result: answerReply }
              : served === "unreadable" ? { type: "error", requestId, code: "internal", message: "Ask store unreadable" }
                : { type: "operator.ask.result", requestId, result: { kind: "list", asks: [...listed], openCount: served, nextOffset: null, unreadAnswers: unreadAnswers() } });
          });
        });
        return true;
      });
      const fail = (requestId: string) => { bridge.receive({ type: "error", requestId, code: "internal", message: "Ask store unreadable" }); };
      bridge.connect();
      window.storyAsks = { set: (next) => { feed = next; }, list: (next) => { listed = next; }, disconnect: () => { bridge.disconnect(); }, connect: () => { bridge.connect(); },
        reconnectUpdates: () => harness.act(() => { updateBridge?.disconnect(); updateBridge?.connect(); }), answered: () => answered,
        replace: (ask) => { details = details.map(kept => kept.id === ask.id ? ask : kept); },
        sent, refuseAnswers: message => { answerRefusal = message; }, unanswered: () => unanswered,
        reads: (mode) => {
          reads = mode;
          if (mode === "hold") return;
          void harness.act(() => {
            for (const { requestId, operation } of held.splice(0)) {
              const result = answerResult(operation);
              if (mode === "answer" && result !== undefined) bridge.receive({ type: "operator.ask.result", requestId, result });
              else fail(requestId);
            }
          });
        },
        receive: (reply) => harness.act(() => {
          const message = reply as unknown as Parameters<typeof bridge.receive>[0];
          if (!bridge.receive(message) && updateBridge?.receive(message) !== true) terminalBridge?.receive(message);
        }) };
      return bridge.client;
    });
    const rail = await import(`${harnessOrigin}/src/features/fleet/state/railGroupsStore.ts`) as
      typeof import("../../src/features/fleet/state/railGroupsStore.ts");
    const { RailGroupsContext } = await import(`${harnessOrigin}/src/features/fleet/state/useRailGroups.ts`) as
      typeof import("../../src/features/fleet/state/useRailGroups.ts");
    let groups: FleetRailGroupsSnapshotMessage["groups"] = [];
    const railGroups = new rail.RailGroupsStore(text => {
      const { requestId, operation } = JSON.parse(text) as FleetRailGroupsRequestMessage;
      if (operation.action !== "read") groups = operation.groups;
      railGroups.receive({ type: "fleet.rail-groups.snapshot", requestId, groups });
      return true;
    }, () => ({ getItem: () => null, removeItem: () => undefined }));
    if (!railGroupsUnavailable) railGroups.connect();
    window.storyFleet = {
      push: (next) => harness.act(() => Promise.resolve(fixtureSource.push(next))),
      receive: (message) => harness.act(() => { liveFleet?.source.receive(message); }),
      disconnect: () => harness.act(() => { liveFleet?.bridge.callbacks.onClose({} as CloseEvent); }),
      reconnect: () => harness.act(() => { leaseStore.setConnectionIdentity("story-operator"); liveFleet?.source.beginTransportRecovery(); liveFleet?.source.setNegotiatedVersion(protocolMax); liveFleet?.source.setTransportState("live"); }),
      signOut: () => harness.act(() => { liveFleet?.source.setTransportState("unauthenticated"); }),
      answerFromHost: (nodeId: string) => harness.act(() => { liveFleet?.source.acknowledgeHost(nodeId); }),
    };
    window.dashboardHistory = history;
    const transcripts = fleet.dashboardStoryTranscripts();
    let reads = 0;
    window.storyTranscriptReads = () => reads;
    let readStarted = (): void => {}; const ready = new Promise<void>((resolve) => { readStarted = resolve; });
    const cursors: (string | null)[] = []; window.storyTranscriptCursors = async () => { await ready; return cursors; };
    const chatTransport: ChatTranscriptTransport = {
      ...transcripts,
      readTranscript: (request, settle) => {
        reads += 1;
        if (transcript?.sessionId !== request.sessionId) return transcripts.readTranscript(request, settle);
        cursors.push(request.cursor ?? null); readStarted();
        queueMicrotask(() => settle(request.cursor === undefined ? transcript.page : transcript.nextPage ?? transcript.page));
        return `fixture-transcript-${String(reads)}`;
      },
    };
    const hoverProviders = hoverModules === null ? undefined : await (async () => {
      const popover = await import(`${harnessOrigin}${hoverModules.glossary}`) as typeof import("@cairn/chat-view/GlossaryPopover");
      const ticketLink = await import(`${harnessOrigin}${hoverModules.ticket}`) as typeof import("@cairn/chat-view/TicketLink");
      const glossary = await import(`${harnessOrigin}/src/features/transport/glossary.ts`) as typeof import("../../src/features/transport/glossary.ts");
      const facts = await import(`${harnessOrigin}/src/features/transport/ticket-facts.ts`) as typeof import("../../src/features/transport/ticket-facts.ts");
      let now = Date.now();
      const timers: Array<{ at: number; run: () => void; live: boolean }> = [];
      const clock = {
        now: () => now,
        schedule: (delay: number, run: () => void) => {
          const timer = { at: now + delay, run, live: true };
          timers.push(timer);
          return () => { timer.live = false; };
        },
      };
      const definitions: StoryHovers["definitions"] = [];
      const client = glossary.createGlossaryClient((text) => {
        definitions.push(JSON.parse(text) as StoryHovers["definitions"][number]);
        return true;
      }, clock);
      client.connect();
      const source = facts.createTicketFactsSource(undefined, clock);
      const tickets: string[] = [];
      window.storyHovers = {
        definitions,
        tickets,
        async reply(frame) {
          await harness.act(() => { client.receive(frame, JSON.stringify(frame)); });
        },
        async advance(milliseconds) {
          await harness.act(() => {
            now += milliseconds;
            for (let due = timers.find(timer => timer.live && timer.at <= now); due !== undefined; due = timers.find(timer => timer.live && timer.at <= now)) {
              due.live = false;
              due.run();
            }
          });
        },
      };
      const recorded = { ...source, read: (key: string) => { tickets.push(key); return source.read(key); } };
      return (children: ReactNode) => harness.createElement(popover.GlossaryProvider, { source: client.source },
        harness.createElement(ticketLink.TicketFactsProvider, { source: recorded }, children));
    })();
    const terminalViews = await import(`${harnessOrigin}/src/shared/fleet/terminals.ts`) as typeof import("../../src/shared/fleet/terminals.ts");
    const updateViews = await import(`${harnessOrigin}/src/shared/fleet/machine-updates.ts`) as typeof import("../../src/shared/fleet/machine-updates.ts");
    const agentRoles = !roles ? undefined : await (async () => {
      const transport = await import(`${harnessOrigin}/src/features/transport/agent-roles.ts`) as typeof import("../../src/features/transport/agent-roles.ts");
      const shared = await import(`${harnessOrigin}/src/shared/fleet/agent-roles.ts`) as typeof import("../../src/shared/fleet/agent-roles.ts");
      const sentRoles: StoryRoles["sent"] = [];
      const bridge = transport.createAgentRolesTransport((text) => { sentRoles.push(JSON.parse(text) as StoryRoles["sent"][number]); return true; });
      window.storyRoles = { sent: sentRoles, receive: (frame) => harness.act(() => { bridge.receive(frame); }) };
      bridge.connect();
      return (children: ReactNode) => harness.createElement(shared.AgentRolesContext.Provider, { value: bridge.client }, children);
    })();
    const askToaster = operatorAsks === undefined ? undefined : (await import(`${harnessOrigin}/src/shared/ui/sonner.tsx`) as typeof import("../../src/shared/ui/sonner.tsx")).Toaster;
    const savedImages = !askDetails.some(ask => ask.answerImages?.length) ? undefined : await (async () => {
      const { createSentImageSource } = await import(`${harnessOrigin}/src/features/transport/sent-images.ts`) as typeof import("../../src/features/transport/sent-images.ts");
      const { SentImageDialog } = await import(`${harnessOrigin}/src/features/chat/SentImageDialog.tsx`) as typeof import("../../src/features/chat/SentImageDialog.tsx");
      return (children: ReactNode) => harness.createElement(harness.SentImagesProvider, { source: createSentImageSource(undefined), viewer: SentImageDialog, children });
    })();
    await harness.act(async () => {
      const page = harness.createElement(
        chat.ChatTranscriptProvider,
        { value: chatTransport },
        harness.createElement(RailGroupsContext.Provider, { value: railGroups }, harness.createPageStory(route, "allLive", {
          fleetSource,
          history,
          fleetHealth,
          ...(usageReading === null ? {} : { usage: { read: () => usageReading, subscribe: () => () => undefined, activate: () => () => undefined, refresh: () => undefined } }),
          ...(trackedWork === undefined ? {} : { trackedWork }),
          ...(realSizeWork === undefined ? {} : { trackedWork: realSizeWork }),
          restartTransport,
          ...(killTransport === undefined ? {} : { killTransport }),
          ...(operatorAsks === undefined ? {} : { operatorAsks }),
          ...(leaseTransport === undefined ? {} : { leaseTransport }),
          ...(keyboardTransport === undefined ? {} : { sendTransport: keyboardTransport }),
          ...(clearing === undefined ? {} : { sendTransport: clearing }),
          ...(sessionCommandTransport === undefined ? {} : { sendTransport: sessionCommandTransport }),
        })),
      );
      // Outside the page story, so that a test which wraps the story in a provider of its own is not hidden by this one.
      const story = terminalBridge === undefined ? page
        : harness.createElement(terminalViews.TerminalProvider, { value: terminalBridge.client },
          harness.createElement(updateViews.MachineUpdateProvider, { value: updateBridge?.client }, page));
      const hovered = hoverProviders === undefined ? story : hoverProviders(story);
      const content = agentRoles === undefined ? hovered : agentRoles(hovered);
      const rendered = savedImages?.(content) ?? content;
      harness.createRoot(container).render(askToaster === undefined ? rendered
        : harness.createElement("div", { className: "contents" }, rendered, harness.createElement(askToaster, {})));
      await Promise.resolve();
    });
  }, { harnessOrigin: origin, route: options.route ?? "/", snapshot: options.snapshot ?? null, restart: options.restart ?? null, wire: options.wire ?? false, protocolFloor: PROTOCOL_VERSION_MIN, protocolMax: PROTOCOL_VERSION_MAX, heldLeases: options.heldLeases ?? [], health: options.health === true, trackedWorkHost: options.trackedWork === true, trackedWorkDetail: options.trackedWorkDetail ?? null, trackedWorkNumbers: options.trackedWorkNumbers ?? null, realSize: options.realSize ?? null, asks: options.asks ?? null, answers: options.answers ?? null, askDetails: options.askDetails ?? [], listedAsks: options.listedAsks ?? [], railGroupsUnavailable: options.railGroupsUnavailable === true, transcript: options.transcript ?? null, hoverModules: options.hovers === true ? HOVER_MODULES : null, roles: options.roles === true, clearLineFinds: options.clearLineFinds ?? null, usageReading: options.usage ?? null, sessionCommands: options.sessionCommands === true });
  await page.locator("[data-layout-range]").first().waitFor();
  return page;
}

/** The path the page's router is on, which a memory history keeps out of the address bar. */
export async function routerPath(page: Page): Promise<string> {
  return page.evaluate(() => window.dashboardHistory?.location.pathname ?? "");
}

export async function closeDashboardPage(page: Page): Promise<void> {
  await page.context().close();
}
