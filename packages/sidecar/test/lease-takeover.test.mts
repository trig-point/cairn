import { TEST_OPERATOR_ACCESS } from "./helpers.mts";
import assert from "node:assert/strict";
import test from "node:test";
import {
  LEASE_RENEW_CAPABILITY,
  agentKillSchema,
  agentQuestionAnswerSchema,
  leaseClaimSchema,
  leaseReleaseSchema,
  sessionInputSchema,
  sessionKeysSchema,
  sessionPromptSchema,
  type AgentQuestionAnswerMessage,
  type AgentParentSetMessage,
  type AgentRenameMessage,
  type AgentRestartMessage,
  type LeaseClaimMessage,
  type LeaseGrantedMessage,
  type ServerMessage,
  type SessionInputMessage,
} from "@cairn/contract";
import type { QuestionAnswerHandler } from "../src/answer/index.ts";
import { FeedConsumer } from "../src/feed/index.ts";
import { SessionInputHandler, type DaemonInputPort, type InputTimer } from "../src/input/index.ts";
import { SessionKillHandler } from "../src/kill/index.ts";
import type { AgentParentHandler, PageTakeover } from "../src/parent/index.ts";
import type { AgentRenameHandler } from "../src/rename/index.ts";
import type { AgentRestartHandler } from "../src/restart/index.ts";
import {
  LeaseRegistry,
  type LeaseTakeover,
  type LeaseAuthorization,
  type LeaseClaimOptions,
  type LeaseClaimResult,
  type LeaseKey,
} from "../src/lease/index.ts";
import { FeedLeaseRouterController } from "../src/router/feed-lease.ts";
import type { RouterHandlerContext } from "../src/router/router.ts";
import { acceptClose, FakeKillPort, ManualClock, rawAgent, ScriptedFeedSource } from "./kill-harness.mts";

const LEASE_KEY: LeaseKey = { nodeId: "node-a", sessionId: "session-a" };
const NO_EXPIRY = (): (() => void) => () => undefined;

function createRegistry(): LeaseRegistry {
  return new LeaseRegistry({ ttlMs: 1_000, clock: () => 0, schedule: NO_EXPIRY, onListenerError: () => undefined });
}

function granted(result: LeaseClaimResult): LeaseGrantedMessage {
  if (result.type !== "lease.granted") {
    assert.fail(`expected a grant, got ${JSON.stringify(result)}`);
  }
  return result;
}

type LeaseGate = Readonly<{
  claim: (key: LeaseKey, ownerId: string, requestId: string, options?: LeaseClaimOptions) => LeaseClaimResult;
  authorizeInput: (key: LeaseKey, ownerId: string, epoch: number) => LeaseAuthorization;
}>;

/**
 * Runs one takeover and returns every way the old holder's input escaped the fence. The same
 * check runs against the registry and against a fixture whose takeover keeps the old epoch, so a
 * pass here is never a check that cannot fail.
 */
function takeoverFenceFailures(gate: LeaseGate): string[] {
  const failures: string[] = [];
  const first = gate.claim(LEASE_KEY, "tab-a", "claim-a");
  if (first.type !== "lease.granted") {
    return ["the first claim was refused"];
  }
  const takeover = gate.claim(LEASE_KEY, "tab-b", "takeover-b", { takeover: true });
  if (takeover.type !== "lease.granted") {
    return ["the takeover was refused"];
  }
  if (takeover.epoch !== first.epoch + 1) {
    failures.push(`the takeover granted epoch ${String(takeover.epoch)}, not ${String(first.epoch + 1)}`);
  }
  const oldTabInput = gate.authorizeInput(LEASE_KEY, "tab-a", first.epoch);
  const expectedRefusal: LeaseAuthorization = {
    ok: false,
    reason: "stale-owner",
    ownerId: "tab-b",
    epoch: first.epoch + 1,
  };
  if (JSON.stringify(oldTabInput) !== JSON.stringify(expectedRefusal)) {
    failures.push(`the old tab's input met ${JSON.stringify(oldTabInput)}`);
  }
  const newTabInput = gate.authorizeInput(LEASE_KEY, "tab-b", takeover.epoch);
  if (!newTabInput.ok) {
    failures.push(`the new holder's input was refused as ${newTabInput.reason}`);
  }
  return failures;
}


void test("a takeover claim moves the lease at the next epoch and the old holder's input is refused as stale", () => {
  assert.deepEqual(takeoverFenceFailures(createRegistry()), []);
});

void test("a plain claim on a held lease is still refused as already-owned", () => {
  const registry = createRegistry();
  granted(registry.claim(LEASE_KEY, "tab-a", "claim-a"));
  for (const options of [undefined, { takeover: false }]) {
    assert.deepEqual(registry.claim(LEASE_KEY, "tab-b", "claim-b", options), {
      type: "lease.rejected",
      requestId: "claim-b",
      sessionId: LEASE_KEY.sessionId,
      reason: "already-owned",
      ownerId: "tab-a",
      epoch: 1,
    });
  }
  assert.deepEqual(registry.authorizeInput(LEASE_KEY, "tab-a", 1), { ok: true, ownerId: "tab-a", epoch: 1 });
});

class GatedPort implements DaemonInputPort {
  public readonly writes: string[] = [];
  public composerBusy = false;
  public onPromptWrite?: () => Promise<void>;
  public entered: Promise<void> = Promise.resolve();
  #gate: Promise<void> = Promise.resolve();
  #open: () => void = () => undefined;
  #enter: () => void = () => undefined;

  public hold(): void {
    this.#gate = new Promise((resolve) => {
      this.#open = resolve;
    });
    this.entered = new Promise((resolve) => { this.#enter = resolve; });
  }

  public release(): void {
    this.#open();
  }

  public async sendText(nodeId: string, paneId: string, text: string): Promise<void> {
    void nodeId;
    void paneId;
    this.#enter();
    await this.#gate;
    this.writes.push(text);
  }

  public sendKeys(): Promise<void> {
    return Promise.reject(new Error("these tests send typed text only"));
  }

  public async submitPrompt(...[nodeId, paneId, text, , , , options]: Parameters<DaemonInputPort["submitPrompt"]>): Promise<void> {
    if (this.composerBusy && options?.composerGuard === true) {
      throw Object.assign(new Error("Composer busy"), { nothingTyped: true, composerBusy: true });
    }
    await this.sendText(nodeId, paneId, text);
    await this.onPromptWrite?.();
  }
}

type AnswerCall = Readonly<{ ownerId: string; epoch: number; writesBefore: number }>;

type ConnectionOptions = Pick<RouterHandlerContext, "browserSocket" | "operatorAccess" | "automationExpiresAt" | "laneNodeId"
  | "laneCredentialCurrent" | "inputOrigin" | "setupHostCurrent">;

type ClickAction = "agent.rename" | "agent.parent.set" | "agent.restart";

type RouterFixture = Readonly<{
  connect: (ownerId: string, frames: ServerMessage[], version?: number, operatorAccess?: RouterHandlerContext["operatorAccess"], options?: ConnectionOptions) => RouterHandlerContext;
  claim: (context: RouterHandlerContext, message: Record<string, unknown>) => Promise<void>;
  release: (context: RouterHandlerContext, epoch: number) => Promise<void>;
  input: (context: RouterHandlerContext, message: Record<string, unknown>) => Promise<void>;
  answer: (context: RouterHandlerContext, message: Record<string, unknown>) => Promise<void>;
  prompt: (context: RouterHandlerContext, message: Record<string, unknown>) => Promise<void>;
  keys: (context: RouterHandlerContext, message: Record<string, unknown>) => Promise<void>;
  kill: (context: RouterHandlerContext) => Promise<void>;
  click: (action: ClickAction, context: RouterHandlerContext) => Promise<void>;
  freshOwner: () => string;
  expireResumeWindow: () => void;
  holder: () => readonly [string, number] | undefined;
  port: GatedPort;
  answers: AnswerCall[];
  diagnostics: unknown[];
  disconnect: (context: RouterHandlerContext) => void;
  close: () => void;
}>;

function handlerOf<Message>(disposition: unknown, label: string): (message: Message, context: RouterHandlerContext) => Promise<void> {
  const entry = disposition as { kind: string; handle?: (message: Message, context: RouterHandlerContext) => Promise<void> };
  if (entry.kind !== "handler" || entry.handle === undefined) {
    throw new Error(`${label} disposition must be a handler`);
  }
  return entry.handle;
}

function routerFixture(): RouterFixture {
  const source = new ScriptedFeedSource(LEASE_KEY.nodeId);
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 20_000 });
  const diagnostics: unknown[] = [];
  const leases = createRegistry();
  const port = new GatedPort();
  const answers: AnswerCall[] = [];
  const ownerClock = new ManualClock();
  let now = 0;
  const timer: InputTimer = (callback, delayMs) => {
    queueMicrotask(() => { now += delayMs; callback(); });
    return () => undefined;
  };
  const inputHandler = new SessionInputHandler({
    leases,
    locator: { locate: () => ({ paneId: "pane-a" }) },
    port,
    observer: { readRecent: () => Promise.resolve("> ") },
    deliveryTimeoutMs: 5_000,
    pollIntervalMs: 50,
    observationLines: 40,
    now: () => now,
    timer,
  });
  const answerHandler = {
    handleClientMessage: (message: AgentQuestionAnswerMessage, ownerId: string): Promise<ServerMessage> => {
      const authorization = leases.authorizeInput(LEASE_KEY, ownerId, message.epoch);
      if (!authorization.ok) {
        return Promise.resolve({ type: "error", requestId: message.requestId, code: authorization.reason, message: "refused" });
      }
      answers.push({ ownerId, epoch: message.epoch, writesBefore: port.writes.length });
      return Promise.resolve({
        type: "question.answer.accepted",
        requestId: message.requestId,
        agentId: message.agentId,
        questionId: message.questionId,
        outcome: "written",
      });
    },
  } as unknown as QuestionAnswerHandler;
  const clicked = (requestId: string, takeover: LeaseTakeover | undefined): Promise<ServerMessage> => {
    takeover?.(LEASE_KEY);
    return Promise.resolve({ type: "error", requestId, code: "internal", message: "stub" });
  };
  const controller = new FeedLeaseRouterController(consumer, leases, (entry) => diagnostics.push(entry), {
    inputHandler,
    answerHandler,
    // Each stands for its handler and uses the take-over the router gives it.
    renameHandler: {
      handle: (message: AgentRenameMessage, _ownerId: string, _current: unknown, takeover?: LeaseTakeover) =>
        clicked(message.requestId, takeover),
    } as unknown as AgentRenameHandler,
    parentHandler: {
      handle: (message: AgentParentSetMessage, _ownerId: string, _current: unknown, takeover?: PageTakeover) =>
        clicked(message.requestId, takeover?.claim),
    } as unknown as AgentParentHandler,
    restartHandler: {
      handle: (message: AgentRestartMessage, _ownerId: string, _origin: unknown, _current: unknown, _live: unknown, takeover?: LeaseTakeover) =>
        clicked(message.requestId, takeover),
    } as unknown as AgentRestartHandler,
    leaseResumeWindowMs: 1_000,
    ownerIdentityScheduler: (delayMs, callback) => ownerClock.schedule(callback, delayMs),
    killHandler: new SessionKillHandler({
      feed: consumer,
      leases,
      port: new FakeKillPort([], acceptClose),
      deadlineMs: 1_000,
      inAgentOrder: (nodeId, sessionId, occurrenceId, operation) =>
        inputHandler.runInAgentOrder(nodeId, sessionId, occurrenceId, operation),
    }),
  });
  source.open(1);
  source.list([rawAgent("a", { agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: LEASE_KEY.sessionId } })]);
  const target = consumer.lookupKillTarget(LEASE_KEY.nodeId, "terminal-a");
  assert.ok(target?.announced);
  const table = controller.createDispositionTable();
  const claim = handlerOf<LeaseClaimMessage>(table["lease.claim"], "lease claim");
  const release = handlerOf<ReturnType<typeof leaseReleaseSchema.parse>>(table["lease.release"], "lease release");
  const input = handlerOf<SessionInputMessage>(table["session.input"], "session input");
  const answer = handlerOf<AgentQuestionAnswerMessage>(table["agent.question.answer"], "question answer");
  const prompt = handlerOf<ReturnType<typeof sessionPromptSchema.parse>>(table["session.prompt"], "session prompt");
  const keys = handlerOf<ReturnType<typeof sessionKeysSchema.parse>>(table["session.keys"], "session keys");
  const kill = handlerOf<ReturnType<typeof agentKillSchema.parse>>(table["agent.kill"], "agent kill");
  return {
    click: (action, context) => {
      const named = { type: action, requestId: action, nodeId: "node-a", agentId: "terminal-a", occurrenceId: target.occurrenceId, epoch: 1 };
      const fields = { "agent.rename": { name: "web-lane" }, "agent.parent.set": { parentNodeId: null, parentAgentId: null },
        "agent.restart": { permissionMode: "bypass" } }[action];
      return handlerOf<unknown>(table[action], action)({ ...named, ...fields }, context);
    },
    connect: (ownerId, frames, version = 31, operatorAccess, options) => {
      const context: RouterHandlerContext = {
        ownerId,
        nodeIdDefault: "node-a",
        version,
        peerCapabilities: [LEASE_RENEW_CAPABILITY],
        inputOrigin: "operator",
        ...(options?.inputOrigin === "automation" || options?.setupHostCurrent !== undefined ? {} : { operatorAccess: operatorAccess ?? TEST_OPERATOR_ACCESS }),
        send: (message) => frames.push(message),
        sendWithCompletion: () => Promise.resolve(),
        terminate: () => undefined,
        ...options,
      };
      controller.openConnection(context);
      return context;
    },
    claim: (context, message) => claim(leaseClaimSchema.parse(message), context),
    release: (context, epoch) => release(leaseReleaseSchema.parse({ type: "lease.release", requestId: "release", ...LEASE_KEY, epoch }), context),
    input: (context, message) => input(sessionInputSchema.parse(message), context),
    answer: (context, message) => answer(agentQuestionAnswerSchema.parse(message), context),
    prompt: (context, message) => prompt(sessionPromptSchema.parse(message), context),
    keys: (context, message) => keys(sessionKeysSchema.parse(message), context),
    kill: (context) => kill(agentKillSchema.parse({
      type: "agent.kill", requestId: "kill", ...LEASE_KEY, agentId: "terminal-a",
      paneId: target.paneId, occurrenceId: target.occurrenceId, epoch: 1, takeover: true,
    }), context),
    freshOwner: () => controller.resolveIdentity(undefined).ownerId,
    expireResumeWindow: () => ownerClock.advance(1_000),
    holder: () => {
      const held = leases.heldLeases().find((lease) => lease.key.sessionId === LEASE_KEY.sessionId);
      return held === undefined ? undefined : [held.ownerId, held.epoch];
    },
    port,
    answers,
    diagnostics,
    disconnect: context => controller.closeConnection(context),
    close: () => {
      controller.close();
      consumer.close();
    },
  };
}

function typed(requestId: string, data: string, epoch: number, takeover: boolean): Record<string, unknown> {
  return {
    type: "session.input",
    requestId,
    nodeId: "node-a",
    sessionId: "session-a",
    epoch,
    data,
    terminalKeystroke: true,
    ...(takeover ? { takeover: true } : {}),
  };
}


const frameReading = (frame: ServerMessage): unknown => {
  if (frame.type === "lease.granted") {
    return [frame.type, frame.ownerId, frame.epoch];
  }
  return frame.type === "error" ? [frame.type, frame.code] : frame.type;
};

async function heldByTabA(fixture: RouterFixture, tabAFrames: ServerMessage[]): Promise<RouterHandlerContext> {
  const tabA = fixture.connect("tab-a", tabAFrames);
  await fixture.claim(tabA, { type: "lease.claim", requestId: "claim-a", nodeId: "node-a", sessionId: "session-a" });
  tabAFrames.length = 0;
  return tabA;
}

void test("input with takeover from a tab that does not hold the agent moves control, tells both tabs and is delivered", async (testContext) => {
  const fixture = routerFixture();
  testContext.after(fixture.close);
  const tabAFrames: ServerMessage[] = [];
  const tabBFrames: ServerMessage[] = [];
  await heldByTabA(fixture, tabAFrames);
  const tabB = fixture.connect("tab-b", tabBFrames);

  await fixture.input(tabB, typed("key-b", "x", 1, true));

  assert.deepEqual(tabBFrames.map(frameReading), [["lease.granted", "tab-b", 2], "input.accepted"]);
  assert.deepEqual(tabAFrames.map(frameReading), [["lease.granted", "tab-b", 2]]);
  assert.deepEqual(fixture.port.writes, ["x"]);
  assert.deepEqual(fixture.holder(), ["tab-b", 2]);
  assert.deepEqual(fixture.diagnostics, ["lease takeover on node-a session-a: tab-a at epoch 1 to tab-b at epoch 2"]);
});

void test("input without takeover from a tab that does not hold the agent is refused and moves nothing", async (testContext) => {
  const fixture = routerFixture();
  testContext.after(fixture.close);
  const tabAFrames: ServerMessage[] = [];
  const tabBFrames: ServerMessage[] = [];
  await heldByTabA(fixture, tabAFrames);

  await fixture.input(fixture.connect("tab-b", tabBFrames), typed("reply-b", "\u001b[1;1R", 1, false));

  assert.equal(tabBFrames.length, 1);
  assert.equal(tabBFrames[0]?.type, "error");
  assert.deepEqual(tabAFrames, []);
  assert.deepEqual(fixture.port.writes, []);
  assert.deepEqual(fixture.holder(), ["tab-a", 1]);
  assert.deepEqual(fixture.diagnostics, []);
});

void test("two tabs typing in turn are delivered in arrival order and the last sender holds the agent", async (testContext) => {
  const fixture = routerFixture();
  testContext.after(fixture.close);
  const tabAFrames: ServerMessage[] = [];
  const tabBFrames: ServerMessage[] = [];
  const tabA = await heldByTabA(fixture, tabAFrames);
  const tabB = fixture.connect("tab-b", tabBFrames);
  fixture.port.hold();

  // Both are sent while the first write is held, so the second can only run in its queued turn.
  const sent = [
    fixture.input(tabB, typed("key-b", "b", 1, true)),
    fixture.input(tabA, typed("key-a", "a", 1, true)),
  ];
  fixture.port.release();
  await Promise.all(sent);

  assert.deepEqual(fixture.port.writes, ["b", "a"]);
  assert.deepEqual(fixture.holder(), ["tab-a", 3]);
  // A reply may land on either side of the next grant; the grants themselves arrive in order.
  const grants = (frames: ServerMessage[]): unknown[] => frames
    .filter((frame) => frame.type === "lease.granted")
    .map(frameReading);
  assert.deepEqual(grants(tabBFrames), [["lease.granted", "tab-b", 2], ["lease.granted", "tab-a", 3]]);
  assert.deepEqual(grants(tabAFrames), [["lease.granted", "tab-b", 2], ["lease.granted", "tab-a", 3]]);
  assert.deepEqual([tabBFrames, tabAFrames].map((frames) => frames.filter((frame) => frame.type === "input.accepted").length), [1, 1]);
});

void test("a queued takeover whose Access sign-in expires leaves the previous holder in place", async (testContext) => {
  const fixture = routerFixture();
  testContext.after(fixture.close);
  const now = Date.now();
  testContext.mock.timers.enable({ apis: ["Date"], now });
  const holder = await heldByTabA(fixture, []);
  const replies: ServerMessage[] = [];
  const claimant = fixture.connect("operator", replies, 31, { email: "operator@example.invalid", expiresAt: now + 1, assertion: "verified" });
  fixture.port.hold();
  const first = fixture.input(holder, typed("held", "a", 1, false));
  const queued = fixture.input(claimant, typed("expired", "b", 1, true));
  testContext.mock.timers.tick(1);
  fixture.port.release();
  await Promise.all([first, queued]);
  assert.deepEqual(replies.map(frameReading), [["error", "unauthorized"]]);
  assert.deepEqual(fixture.holder(), ["tab-a", 1]);
  assert.deepEqual(fixture.port.writes, ["a"]);
});

void test("accepted browser input keeps its held epoch through a disconnect", async (testContext) => {
  const fixture = routerFixture();
  testContext.after(fixture.close);
  const tab = await heldByTabA(fixture, []);
  fixture.port.hold();
  const writes = ["a", "b"].map(text => fixture.input(tab, typed(text, text, 1, false)));
  fixture.disconnect(tab);
  fixture.port.release();
  await Promise.all(writes);
  assert.deepEqual(fixture.port.writes, ["a", "b"]);
  assert.deepEqual(fixture.holder(), ["tab-a", 1]);
});

const browserView: ConnectionOptions = { browserSocket: true, operatorAccess: TEST_OPERATOR_ACCESS };
const lane: ConnectionOptions = { laneNodeId: "lane-node", laneCredentialCurrent: () => true, inputOrigin: "automation" };
const serviceConnection = (): ConnectionOptions => ({ automationExpiresAt: Date.now() + 60_000, inputOrigin: "automation" });

function hold(fixture: RouterFixture, context: RouterHandlerContext): Promise<void> {
  return fixture.claim(context, { type: "lease.claim", requestId: "claim", ...LEASE_KEY });
}

function sendPrompt(fixture: RouterFixture, context: RouterHandlerContext, takeover = true): Promise<void> {
  return fixture.prompt(context, { type: "session.prompt", requestId: "prompt", ...LEASE_KEY, epoch: 1, takeover, prompt: "Service prompt" });
}

function expectRefusal(frames: ServerMessage[], requestId: string, message: string, code = "no-lease"): void {
  assert.deepEqual(frames.find((frame) => frame.type === "error" && frame.requestId === requestId),
    { type: "error", requestId, code, message });
}

async function setUpHolder(
  fixture: RouterFixture,
  owner: RouterHandlerContext | undefined,
  entry: Readonly<{ name: string; sibling?: ConnectionOptions; resume?: "open" | "expired" | "non-browser-last" }>,
): Promise<void> {
  if (owner === undefined) return;
  if (entry.resume === "non-browser-last") {
    const browser = fixture.connect(owner.ownerId, [], 35, undefined, browserView);
    await hold(fixture, owner);
    assert.deepEqual(fixture.holder(), [owner.ownerId, 1], entry.name);
    fixture.disconnect(browser);
    fixture.disconnect(owner);
    return;
  }
  await hold(fixture, owner);
  assert.deepEqual(fixture.holder(), [owner.ownerId, 1], entry.name);
  if (entry.sibling !== undefined) fixture.connect(owner.ownerId, [], 35, undefined, entry.sibling);
  if (entry.resume !== undefined) fixture.disconnect(owner);
  if (entry.resume === "expired") {
    fixture.expireResumeWindow();
    assert.equal(fixture.holder(), undefined, entry.name);
  }
}

void test("Access prompt takeover depends on the current holder and browser resume window", async () => {
  const service = serviceConnection();
  const cases: ReadonlyArray<{
    name: string;
    holder?: ConnectionOptions;
    sender?: ConnectionOptions;
    sibling?: ConnectionOptions;
    resume?: "open" | "expired" | "non-browser-last";
    sameOwner?: boolean;
    refusal?: string;
    epoch?: number;
    releases?: boolean;
  }> = [
    { name: "browser", holder: browserView, epoch: 2, releases: true },
    { name: "lane sender", holder: browserView, sender: lane, refusal: "Open or restarting in Cairn Web. Retry a minute after that ends." },
    { name: "lane", holder: lane, refusal: "Session held by a lane on lane-node" },
    { name: "other automation", holder: service, refusal: "Session held by a service connection" },
    { name: "non-browser", holder: {}, refusal: "Session held by another connection" },
    { name: "automation with browser header", holder: { ...service, browserSocket: true }, refusal: "Session held by a service connection" },
    { name: "browser with automation sibling", holder: browserView, sibling: service, refusal: "Open or restarting in Cairn Web. Retry a minute after that ends." },
    { name: "browser with setup sibling", holder: browserView, sibling: { setupHostCurrent: () => true }, refusal: "Open or restarting in Cairn Web. Retry a minute after that ends." },
    { name: "browser with lane sibling", holder: browserView, sibling: lane, refusal: "Open or restarting in Cairn Web. Retry a minute after that ends." },
    { name: "resume window open", holder: browserView, resume: "open", epoch: 2, releases: true },
    { name: "non-browser closed last", holder: {}, resume: "non-browser-last", refusal: "Session held by another connection" },
    { name: "resume window expired", holder: browserView, resume: "expired", epoch: 2 },
    { name: "no holder", epoch: 1 },
    { name: "same owner", holder: service, sameOwner: true, epoch: 1 },
  ];
  for (const entry of cases) {
    const fixture = routerFixture();
    try {
      const replies: ServerMessage[] = [];
      const sender = fixture.connect("service", replies, 35, undefined, entry.sender ?? service);
      const owner = entry.sameOwner === true ? sender
        : entry.holder === undefined ? undefined
          : fixture.connect(fixture.freshOwner(), [], 35, undefined, entry.holder);
      await setUpHolder(fixture, owner, entry);
      await sendPrompt(fixture, sender);
      if (entry.refusal !== undefined) {
        expectRefusal(replies, "prompt", entry.refusal);
        assert.deepEqual(fixture.holder(), [owner?.ownerId, 1], entry.name);
        assert.deepEqual(fixture.port.writes, [], entry.name);
      } else {
        assert.deepEqual(replies.find((frame) => frame.type === "prompt.delivered"),
          { type: "prompt.delivered", requestId: "prompt", sessionId: LEASE_KEY.sessionId, epoch: entry.epoch }, entry.name);
        assert.deepEqual(fixture.port.writes, ["Service prompt"], entry.name);
        assert.deepEqual(fixture.holder(), entry.releases === true ? undefined : ["service", entry.epoch], entry.name);
      }
    } finally {
      fixture.close();
    }
  }
});

void test("a second Access sender can prompt while the first socket stays open", async (testContext) => {
  const fixture = routerFixture();
  testContext.after(fixture.close);
  await hold(fixture, fixture.connect("browser", [], 35, undefined, browserView));
  const first = fixture.connect("first", [], 35, undefined, serviceConnection());
  const replies: ServerMessage[] = [];
  const second = fixture.connect("second", replies, 35, undefined, serviceConnection());
  await sendPrompt(fixture, first);
  await sendPrompt(fixture, second);
  assert.deepEqual(fixture.port.writes, ["Service prompt", "Service prompt"]);
  assert.ok(replies.some((frame) => frame.type === "prompt.delivered" && frame.epoch === 3));
  assert.deepEqual(fixture.holder(), ["second", 3]);
});

void test("a queued browser write with its displaced epoch is fenced and its takeover wins", async (testContext) => {
  const fixture = routerFixture();
  testContext.after(fixture.close);
  const browserReplies: ServerMessage[] = [];
  const browser = fixture.connect("browser", browserReplies, 35, undefined, browserView);
  await hold(fixture, browser);
  const service = fixture.connect("service", [], 35, undefined, serviceConnection());
  fixture.port.hold();
  const pending = [
    fixture.input(browser, typed("held", "before", 1, false)),
    sendPrompt(fixture, service),
    fixture.input(browser, typed("stale", "stale", 1, false)),
    fixture.input(browser, typed("retake", "after", 1, true)),
  ];
  await fixture.port.entered;
  fixture.port.release();
  await Promise.all(pending);
  assert.ok(browserReplies.some((frame) => frame.type === "error" && frame.requestId === "stale"));
  assert.ok(browserReplies.some((frame) => frame.type === "input.accepted" && frame.requestId === "retake"));
  assert.deepEqual(fixture.port.writes, ["before", "Service prompt", "after"]);
  assert.deepEqual(fixture.holder(), ["browser", 3]);
});

void test("prompt settlement leaves a newer browser grant in place", async (testContext) => {
  const fixture = routerFixture();
  testContext.after(fixture.close);
  const browser = fixture.connect("browser", [], 35, undefined, browserView);
  const replies: ServerMessage[] = [];
  const service = fixture.connect("service", replies, 35, undefined, serviceConnection());
  await hold(fixture, browser);
  fixture.port.onPromptWrite = async () => {
    await fixture.release(service, 2);
    await hold(fixture, browser);
    assert.deepEqual(fixture.holder(), ["browser", 3]);
  };
  await sendPrompt(fixture, service);
  assert.ok(replies.some((frame) => frame.type === "prompt.delivered" && frame.epoch === 2));
  assert.deepEqual(fixture.holder(), ["browser", 3]);
});

void test("a busy composer returns the Access prompt error and frees the displaced lease", async (testContext) => {
  const fixture = routerFixture();
  testContext.after(fixture.close);
  await hold(fixture, fixture.connect("browser", [], 35, undefined, browserView));
  fixture.port.composerBusy = true;
  const replies: ServerMessage[] = [];
  await sendPrompt(fixture, fixture.connect("service", replies, 35, undefined, serviceConnection()));
  expectRefusal(replies, "prompt", "Failed to deliver session prompt to pane pane-a: Composer busy", "internal");
  assert.deepEqual(fixture.port.writes, []);
  assert.equal(fixture.holder(), undefined);
});

void test("an Access prompt queued past credential expiry leaves the browser lease unchanged", async (testContext) => {
  const fixture = routerFixture();
  testContext.after(fixture.close);
  const now = Date.now();
  testContext.mock.timers.enable({ apis: ["Date"], now });
  const browser = fixture.connect("browser", [], 35, undefined, browserView);
  await hold(fixture, browser);
  const replies: ServerMessage[] = [];
  const service = fixture.connect("service", replies, 35, undefined, { ...serviceConnection(), automationExpiresAt: now + 1 });
  fixture.port.hold();
  const blocker = fixture.input(browser, typed("before", "before", 1, false));
  const queued = sendPrompt(fixture, service);
  await fixture.port.entered;
  testContext.mock.timers.tick(1);
  fixture.port.release();
  await Promise.all([blocker, queued]);
  expectRefusal(replies, "prompt", "Operator sign-in required", "unauthorized");
  assert.deepEqual(fixture.holder(), ["browser", 1]);
  assert.deepEqual(fixture.port.writes, ["before"]);
  replies.length = 0;
  await sendPrompt(fixture, service);
  expectRefusal(replies, "prompt", "Operator sign-in required", "unauthorized");
  assert.deepEqual(fixture.holder(), ["browser", 1]);
});

void test("Access keys, kill and answers and lane keys still refuse a browser-held session", async (testContext) => {
  const fixture = routerFixture();
  testContext.after(fixture.close);
  await hold(fixture, fixture.connect("browser", [], 35, undefined, browserView));
  const replies: ServerMessage[] = [];
  const service = fixture.connect("service", replies, 35, undefined, serviceConnection());
  const laneContext = fixture.connect("lane", replies, 35, undefined, lane);
  for (const [context, requestId] of [[service, "service-keys"], [laneContext, "lane-keys"]] as const) {
    await fixture.keys(context, { type: "session.keys", requestId, ...LEASE_KEY, epoch: 1, takeover: true, data: "x" });
  }
  await fixture.kill(service);
  await fixture.answer(service, { type: "agent.question.answer", requestId: "answer", ...LEASE_KEY,
    epoch: 1, takeover: true, agentId: "terminal-a", questionId: "question", answer: "yes" });
  for (const requestId of ["service-keys", "lane-keys", "kill", "answer"]) {
    expectRefusal(replies, requestId, "Open or restarting in Cairn Web. Retry a minute after that ends.");
  }
  assert.deepEqual(fixture.holder(), ["browser", 1]);
  assert.deepEqual(fixture.port.writes, []);
  assert.deepEqual(fixture.answers, []);
});

void test("a browser's click takes control of a held agent, and an agent program's click does not", async (testContext) => {
  for (const action of ["agent.rename", "agent.parent.set", "agent.restart"] as const) {
    const fixture = routerFixture();
    testContext.after(fixture.close);
    const service = fixture.connect("service", [], 35, undefined, serviceConnection());
    await fixture.click(action, service);
    assert.equal(fixture.holder(), undefined, action);
    await heldByTabA(fixture, []);
    await fixture.click(action, service);
    assert.deepEqual(fixture.holder(), ["tab-a", 1], action);
    await fixture.click(action, fixture.connect("tab-b", []));
    assert.deepEqual(fixture.holder(), ["tab-b", 2], action);
  }
});
