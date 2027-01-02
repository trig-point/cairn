import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";

import { routeTree } from "../router.js";
import {
  FleetSourceProvider,
} from "../../shared/index.ts";
import type { FleetSource } from "../../shared/fleet/source.js";
import {
  LeaseKeepaliveRuntimeProvider,
  LeaseProvider,
  LeaseStateStore,
  type LeaseKeepaliveRuntime,
  type LeaseTransportContextValue,
} from "../../features/lease/index.ts";
import { SendProvider, SendStateStore, type SendTransportContextValue } from "../../features/send/index.ts";
import { KeyboardStateStore } from "../../features/keyboard/index.ts";
import { AnswerProvider, AnswerStateStore, type AnswerTransportContextValue } from "../../features/answer/index.ts";
import { SpawnProvider, SpawnStateStore, type SpawnTransportContextValue } from "../../features/spawn/index.ts";
import { KillProvider, KillStateStore, type KillTransportContextValue } from "../../features/kill/index.ts";
import {
  ForgetProvider,
  ForgetStateStore,
  type ForgetResultKind,
  type ForgetTransportContextValue,
} from "../../features/forget/index.ts";
import {
  RenameProvider,
  RenameStateStore,
  type RenameTransportContextValue,
} from "../../features/rename/index.ts";
import {
  RestartProvider,
  RestartStateStore,
  type RestartTransportContextValue,
} from "../../features/restart/index.ts";
import {
  PaneRecentProvider,
  PaneRecentStore,
  unconnectedRecentReader,
  type PaneRecentTransportContextValue,
} from "../../features/recent-history/index.ts";
import {
  createFixtureSnapshot,
  FixtureFleetSource,
  type FixtureScenario,
} from "../../shared/fleet/fixtureSource.js";
import type { AgentRow, FleetSnapshot } from "../../shared/fleet/model.js";
import type { FleetHealthReader, OperatorAskClient, TrackedWorkReader, UsageReader } from "../../features/transport/index.ts";
import { AskNotifier } from "../ask-notifications.tsx";
import { OperatorAskProvider } from "../operator-asks.tsx";
import { AuthProvider } from "../auth.js";
import { AgentRestartsProvider, StuckStartsProvider } from "../../features/fleet/index.ts";
import type { AgentRestartsClient } from "../../shared/fleet/agent-restarts.ts";
import type { StuckStartsClient } from "../../shared/fleet/stuck-starts.ts";

export interface PageStoryOptions {
  readonly fleetSource?: FleetSource;
  /** A verified Access sign-in, which the operator's pages ask for. */
  readonly accessSession?: boolean;
  readonly fleetHealth?: FleetHealthReader;
  readonly usage?: UsageReader | undefined;
  readonly trackedWork?: TrackedWorkReader;
  readonly operatorAsks?: OperatorAskClient;
  readonly stuckStarts?: StuckStartsClient;
  readonly agentRestarts?: AgentRestartsClient;
  readonly killTransport?: KillTransportContextValue;
  readonly forgetTransport?: ForgetTransportContextValue;
  readonly renameTransport?: RenameTransportContextValue;
  readonly restartTransport?: RestartTransportContextValue;
  readonly keepaliveRuntime?: LeaseKeepaliveRuntime;
  readonly leaseTransport?: LeaseTransportContextValue;
  readonly sendTransport?: SendTransportContextValue;
  readonly snapshot?: FleetSnapshot;
  readonly paneRecentTransport?: PaneRecentTransportContextValue;
  /** Lets a test read where the page navigated, which a memory history keeps out of the address bar. */
  readonly history?: ReturnType<typeof createMemoryHistory>;
}

export type RecentAnswer =
  | {
    readonly kind: "rows";
    readonly text: string;
    readonly truncated: boolean;
    readonly coverage?: "complete" | "limit-reached" | "screen-only" | "unconfirmed";
  }
  | { readonly kind: "refused"; readonly code: "not-implemented" | "not-found" | "machine-not-connected" | "internal"; readonly message: string };

/** A recent-rows transport that can hold the machine's answer until a test releases it. */
export function answeringRecentTransport(
  answer: RecentAnswer | (() => RecentAnswer),
  options: { readonly holdUntilReleased?: boolean } = {},
): PaneRecentTransportContextValue & { releasePending(): number } {
  const store = new PaneRecentStore();
  let requestCount = 0;
  const pendingAnswers: (() => void)[] = [];
  return {
    store,
    releasePending: () => {
      const pending = pendingAnswers.splice(0);
      for (const deliver of pending) deliver();
      return pending.length;
    },
    readRecent: (nodeId, paneId) => {
      requestCount += 1;
      const requestId = `story-recent-${String(requestCount)}`;
      const currentAnswer = typeof answer === "function" ? answer() : answer;
      store.begin(requestId, nodeId, paneId);
      const deliver = (): void => {
        store.receive(currentAnswer.kind === "rows"
        ? {
            type: "pane.recent",
            requestId,
            nodeId,
            paneId,
            text: currentAnswer.text,
            truncated: currentAnswer.truncated,
            ...(currentAnswer.coverage === undefined ? {} : { coverage: currentAnswer.coverage }),
          }
        : { type: "error", requestId, code: currentAnswer.code, message: currentAnswer.message });
      };
      if (options.holdUntilReleased) pendingAnswers.push(deliver);
      else deliver();
      return requestId;
    },
  };
}

/**
 * The answer from a fake pane that a browser test installed on the page, which keeps what the pane printed;
 * undefined in Storybook itself, where the story's own answer stands in.
 */
export function fakePaneRecentAnswer(): RecentAnswer | undefined {
  const browserWindow = globalThis as typeof globalThis & { __cairnFakePaneRecent?: () => RecentAnswer };
  return browserWindow.__cairnFakePaneRecent?.();
}

/** The send path stories use when none is given: it records nothing and refuses every send. */
export function storySendTransport(): SendTransportContextValue {
  return {
    store: new SendStateStore(),
    keyboardStore: new KeyboardStateStore(),
    sendInput: () => false,
    sendKeys: () => false,
    sendPrompt: () => false,
    // Stories render the current protocol, where input takes control itself.
    takeoverAvailable: () => true,
  };
}

export function createPageStory(
  initialEntry: string,
  scenario: FixtureScenario,
  options: PageStoryOptions = {},
): React.JSX.Element {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
    },
  });
  const memoryHistory = options.history ?? createMemoryHistory({ initialEntries: [initialEntry] });
  const storyRouter = createRouter({
    routeTree,
    history: memoryHistory,
    context: { auth: { token: "fixture-token" } },
  });
  const source = options.fleetSource ?? new FixtureFleetSource(scenario, options.snapshot);
  const auth = { token: "fixture-token", forgetToken: () => undefined, accessSession: options.accessSession === true };
  const leaseTransport: LeaseTransportContextValue = options.leaseTransport ?? {
    store: new LeaseStateStore(),
    claimLease: () => false,
    releaseLease: () => false,
  };
  const sendTransport: SendTransportContextValue = options.sendTransport ?? storySendTransport();
  const answerTransport: AnswerTransportContextValue = {
    store: new AnswerStateStore(),
    sendAnswer: () => null,
  };
  const spawnTransport: SpawnTransportContextValue = {
    store: new SpawnStateStore(),
    spawnAgent: () => null,
  };
  const killTransport: KillTransportContextValue = options.killTransport ?? {
    store: new KillStateStore(),
    sendKill: () => false,
  };
  const forgetTransport: ForgetTransportContextValue = options.forgetTransport ?? {
    store: new ForgetStateStore(),
    sendForget: () => false,
  };
  const renameTransport: RenameTransportContextValue = options.renameTransport ?? {
    store: new RenameStateStore(),
    sendRename: () => false,
  };
  const restartTransport: RestartTransportContextValue = options.restartTransport ?? {
    store: new RestartStateStore(),
    sendRestart: () => false,
    restartAvailable: () => true,
  };
  const recentStore = new PaneRecentStore();
  const paneRecentTransport: PaneRecentTransportContextValue = options.paneRecentTransport ?? {
    store: recentStore,
    readRecent: unconnectedRecentReader(recentStore),
  };

  return (
    <div className="min-h-screen">
      <QueryClientProvider client={queryClient}>
        <AuthProvider value={auth}>
          <LeaseKeepaliveRuntimeProvider value={options.keepaliveRuntime}>
            <LeaseProvider value={leaseTransport}>
              <SendProvider value={sendTransport}>
                <AnswerProvider value={answerTransport}>
                  <SpawnProvider value={spawnTransport}>
                    <KillProvider value={killTransport}>
                      <ForgetProvider value={forgetTransport}>
                        <RenameProvider value={renameTransport}>
                        <RestartProvider value={restartTransport}>
                        <PaneRecentProvider value={paneRecentTransport}>
                          <FleetSourceProvider source={source}>
                            <OperatorAskProvider client={options.operatorAsks}>
                              <AskNotifier router={storyRouter} />
                              <StuckStartsProvider value={options.stuckStarts}>
                              <AgentRestartsProvider value={options.agentRestarts}>
                                <RouterProvider
                                  router={storyRouter}
                                  context={{ auth, fleetHealth: options.fleetHealth, trackedWork: options.trackedWork, usage: options.usage }}
                                />
                              </AgentRestartsProvider>
                              </StuckStartsProvider>
                            </OperatorAskProvider>
                          </FleetSourceProvider>
                        </PaneRecentProvider>
                        </RestartProvider>
                        </RenameProvider>
                      </ForgetProvider>
                    </KillProvider>
                  </SpawnProvider>
                </AnswerProvider>
              </SendProvider>
            </LeaseProvider>
          </LeaseKeepaliveRuntimeProvider>
        </AuthProvider>
      </QueryClientProvider>
    </div>
  );
}

export const spawnedAgentWithoutSession = {
  nodeId: "orbit",
  agentId: "starting-agent",
  occurrenceId: "occurrence-starting-agent",
  paneId: "wO1:p3",
  routePath: "/agents/on/orbit/starting-agent?occurrence=occurrence-starting-agent",
} as const;

/**
 * A live fleet plus the occurrence an operator just spawned, which holds a terminal but no session.
 *
 * Every shipped fixture row carries a session id, so none can reach the pre-session route.
 */
export function spawnedAgentWithoutSessionSnapshot(): FleetSnapshot {
  const fleet = createFixtureSnapshot("orchestratorWithQuestion");
  const startingAgent: AgentRow = {
    id: spawnedAgentWithoutSession.agentId,
    name: spawnedAgentWithoutSession.agentId,
    machine: spawnedAgentWithoutSession.nodeId,
    parentId: null,
    sessionId: null,
    paneId: "pane-starting-agent",
    questionId: null,
    liveness: "starting",
    assignment: "waiting",
    quietSeconds: null,
    asOf: null,
    feed: "live",
    inputReady: false,
    occurrenceId: spawnedAgentWithoutSession.occurrenceId,
  };
  return {
    ...fleet,
    agents: [...fleet.agents, startingAgent],
    feeds: fleet.feeds.map((machineFeed) => (
      machineFeed.machine === spawnedAgentWithoutSession.nodeId
        ? { ...machineFeed, actionCapabilities: ["pane.keys"] }
        : machineFeed
    )),
  };
}

export function stuckStartingAgentWithoutSessionSnapshot(): FleetSnapshot {
  const snapshot = spawnedAgentWithoutSessionSnapshot();
  return {
    ...snapshot,
    agents: snapshot.agents.map((agent) => (
      agent.id === spawnedAgentWithoutSession.agentId
        ? { ...agent, startingSeconds: 180 }
        : agent
    )),
  };
}

/** An unprompted Codex launch past the stuck threshold that herdr reports ready for input. */
export function readyStartingCodexAgentSnapshot(): FleetSnapshot {
  const snapshot = spawnedAgentWithoutSessionSnapshot();
  return {
    ...snapshot,
    agents: snapshot.agents.map((agent) => (
      agent.id === spawnedAgentWithoutSession.agentId
        ? { ...agent, agentKind: "codex", startingSeconds: 180, inputReady: true }
        : agent
    )),
  };
}

/** The same launch after herdr saw it finish a turn without reporting its session (CAI-2129). */
export function workedStartingCodexAgentSnapshot(): FleetSnapshot {
  const snapshot = readyStartingCodexAgentSnapshot();
  return {
    ...snapshot,
    agents: snapshot.agents.map((agent) => (
      agent.id === spawnedAgentWithoutSession.agentId ? { ...agent, hasWorked: true } : agent
    )),
  };
}

/** The stuck row on a machine whose sidecar advertises agent.forget, which enables the control. */
export function stuckStartingOnForgetMachineSnapshot(): FleetSnapshot {
  const snapshot = stuckStartingAgentWithoutSessionSnapshot();
  return {
    ...snapshot,
    feeds: snapshot.feeds.map((machineFeed) => (
      machineFeed.machine === spawnedAgentWithoutSession.nodeId
        ? {
            ...machineFeed,
            actionCapabilities: [...(machineFeed.actionCapabilities ?? []), "pane.close", "agent.forget"],
          }
        : machineFeed
    )),
  };
}

/** The stuck row has departed, so the route lands on the departed screen for this launch. */
export function departedOnForgetMachineSnapshot(): FleetSnapshot {
  const snapshot = stuckStartingOnForgetMachineSnapshot();
  return {
    ...snapshot,
    agents: snapshot.agents.filter((agent) => agent.id !== spawnedAgentWithoutSession.agentId),
    departures: [
      ...snapshot.departures,
      {
        machine: spawnedAgentWithoutSession.nodeId,
        sessionId: null,
        agentId: spawnedAgentWithoutSession.agentId,
        occurrenceId: spawnedAgentWithoutSession.occurrenceId,
        name: spawnedAgentWithoutSession.agentId,
        reason: "pane-closed",
      },
    ],
  };
}

export const stuckForgetTarget = {
  nodeId: spawnedAgentWithoutSession.nodeId,
  agentId: spawnedAgentWithoutSession.agentId,
  occurrenceId: spawnedAgentWithoutSession.occurrenceId,
  paneId: spawnedAgentWithoutSession.paneId,
  agentName: spawnedAgentWithoutSession.agentId,
} as const;

function killTargetForStory(occurrenceId: string) {
  return {
    nodeId: "orbit",
    sessionId: `occurrence:${occurrenceId}`,
    agentId: spawnedAgentWithoutSession.agentId,
    occurrenceId,
    paneId: "wO1:p3",
  };
}

export function acceptedKillTransport(occurrenceId: string): KillTransportContextValue {
  const store = new KillStateStore();
  const target = killTargetForStory(occurrenceId);
  const confirmationId = store.beginConfirm(target) ?? "";
  store.confirm(target.occurrenceId, confirmationId);
  store.beginKill({ ...target, requestId: "kill-request-accepted", confirmationId });
  store.receive({
    type: "agent.gone",
    nodeId: target.nodeId,
    agentId: target.agentId,
    sessionId: null,
    paneId: target.paneId,
    occurrenceId,
    reason: "pane-closed",
  });
  return { store, sendKill: () => true };
}

export function refusedKillTransport(occurrenceId: string): KillTransportContextValue {
  const store = new KillStateStore();
  const target = killTargetForStory(occurrenceId);
  const confirmationId = store.beginConfirm(target) ?? "";
  store.confirm(target.occurrenceId, confirmationId);
  store.beginKill({ ...target, requestId: "kill-request-refused", confirmationId });
  store.receive({
    type: "error",
    requestId: "kill-request-refused",
    code: "not-found",
    message: "no session for this pane",
  });
  return { store, sendKill: () => false };
}

/** A forget that already returned, so a story shows the result kind in the operator's words. */
export function settledForgetTransport(
  target: Readonly<{
    nodeId: string;
    agentId: string;
    occurrenceId: string;
    paneId: string;
    agentName?: string;
  }>,
  kind: ForgetResultKind,
): ForgetTransportContextValue {
  const store = new ForgetStateStore();
  store.begin({ ...target, requestId: "forget-request" });
  store.receive({
    type: "agent.forget.result",
    requestId: "forget-request",
    nodeId: target.nodeId,
    agentId: target.agentId,
    occurrenceId: target.occurrenceId,
    kind,
  });
  return { store, sendForget: () => true };
}

/** A login-only tree, so a story can render the page with props the shipped route does not pass. */
function loginRouteTreeRendering(loginElement: React.JSX.Element) {
  const storyRootRoute = createRootRoute();
  const storyLoginRoute = createRoute({
    getParentRoute: () => storyRootRoute,
    path: "/login",
    validateSearch: (search: Record<string, unknown>) => ({
      redirect: typeof search.redirect === "string" ? search.redirect : undefined,
    }),
    component: () => loginElement,
  });
  return storyRootRoute.addChildren([storyLoginRoute]);
}

export function createLoginStory(
  initialEntry = "/login",
  loginElement?: React.JSX.Element,
): React.JSX.Element {
  const memoryHistory = createMemoryHistory({ initialEntries: [initialEntry] });
  const auth = {};
  const storyRouter = createRouter({
    routeTree: loginElement === undefined ? routeTree : loginRouteTreeRendering(loginElement),
    history: memoryHistory,
    context: { auth },
  });

  return (
    <div className="min-h-screen">
      <AuthProvider value={auth}>
        <RouterProvider
          router={storyRouter}
          context={{ auth }}
        />
      </AuthProvider>
    </div>
  );
}
