import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withSharedPowerShell } from "@cairn/host-service";
import { APP_KEY_PREFIX } from "@cairn/contract/app-surface";
import { createAppAgentRelay } from "../src/app-surface/relay.ts";
import { openAppSurfaceStore } from "../src/app-surface/store.ts";
/**
 * A member connector's corpus write, relayed by the host sidecar to the canonical connector. The
 * canonical side is the real ActionExecutor with its operation journal, behind a raw memory leg, so
 * replay and lost-acknowledgement behaviour is the connector's own, not a double's.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { ActionExecutor, FleetConnector, type ActionControlLink, type CorpusPublisherPort, type UplinkSocket } from "@cairn/connector";
import {
  CONNECTOR_PROTOCOL_VERSION,
  parseSidecarFrame,
  type ConnectorCorpusReadFrame,
  type ConnectorCorpusReadReplyFrame,
  type ConnectorCorpusServeFrame,
  type ConnectorCorpusWriteFrame,
  type ConnectorCorpusWriteReplyFrame,
  type CorpusReadResult,
  type ConnectorToSidecarFrame,
  type CorpusRelayPayload,
  type CorpusRelayLocalRequest,
  type DaemonFeedSource,
  type CorpusWriteActionPayload,
  type CorpusWriteActionResult,
  type MachineCredential,
  type KnowledgeRecordReceipt,
  type SidecarToConnectorFrame,
} from "@cairn/contract/fleet";
import { StaticMachineRegistry } from "../src/connector-uplink/registry.ts";
import type { ConnectorUplinkServer } from "../src/connector-uplink/server.ts";
import {
  MachineAuthorityRegistry,
  type AuthorityDispatcherPort,
} from "../src/connector-uplink/machine-authority.ts";
import { CorpusWriteHandler } from "../src/corpus-write/index.ts";
import { CorpusReadRouter } from "../src/corpus-read/index.ts";
import { ManualSourceTimer } from "./support/manual-source-timer.mts";
import { startUplink, type ResourceRegistrar } from "./connector-uplink-harness.mts";
import { memoryUplink, type MemoryUplink } from "./connector-uplink-memory-transport.mts";
import { awaitUplinkOperation, withBoundedUplinkFixture } from "./connector-uplink-test-deadline.mts";

const MEMBER: MachineCredential = { nodeId: "mac", secret: "mac-relay-secret-value-here" };
const CANONICAL: MachineCredential = { nodeId: "jetliner", secret: "jetliner-relay-secret-value" };
const OTHER_MEMBER: MachineCredential = { nodeId: "um870", secret: "um870-relay-secret-value-here" };
const OPERATION_ID = "caller:relay-operation-1";
const MEMBER_STAMP = "cairn-plane:node:mac";
const KNOWLEDGE_RECEIPT: KnowledgeRecordReceipt = {topicId: "11111111-1111-4111-8111-111111111111",
  sourceId: "22222222-2222-4222-8222-222222222222", calibration: "exited", alreadyRecorded: false};

const NAME_RECEIPT = {topicId: KNOWLEDGE_RECEIPT.topicId, alreadyRecorded: false};

const WRITE_PAYLOAD: CorpusRelayPayload = {
  kind: "update",
  relativePath: "_global/personal/cairn/2026-10-12-relay-notes.md",
  mode: "append-section",
  section: "Log",
  content: "one more line\n",
};

function writtenFor(payload: CorpusWriteActionPayload): CorpusWriteActionResult {
  if (payload.kind === "knowledge-record") {
    return "event" in payload.statement ? {outcome: "knowledge-recorded", receipt: KNOWLEDGE_RECEIPT}
      : {outcome: "knowledge-topic-named", receipt: NAME_RECEIPT};
  }
  return {
    outcome: "written",
    written: {
      kind: payload.kind,
      stagedRelativePath: "_inbox/_global/personal/cairn/2026-10-12-relay-notes.md",
      promotesTo: "_global/personal/cairn/2026-10-12-relay-notes.md",
      bytesWritten: 64,
      contentSha256: "c".repeat(64),
      writeResult: null,
      updateResult: payload.kind === "update" ? { baseSha256: "d".repeat(64), inPlace: false } : null,
      handoffResult: null,
    },
  };
}

/** Counts every publish; `hold` pauses later publishes until `release`. */
class CountingPublisher implements CorpusPublisherPort {
  public readonly calls: CorpusWriteActionPayload[] = [];
  #gate: PromiseWithResolvers<void> | undefined;
  readonly #started: Array<() => void> = [];

  public publish(payload: CorpusWriteActionPayload): Promise<CorpusWriteActionResult> {
    this.calls.push(payload);
    this.#started.splice(0).forEach((wake) => wake());
    const gate = this.#gate;
    return gate === undefined ? Promise.resolve(writtenFor(payload)) : gate.promise.then(() => writtenFor(payload));
  }

  public hold(): void {
    this.#gate = Promise.withResolvers<void>();
  }

  public release(): void {
    this.#gate?.resolve();
    this.#gate = undefined;
  }

  public async started(count: number): Promise<void> {
    while (this.calls.length < count) {
      await new Promise<void>((wake) => this.#started.push(wake));
    }
  }
}

type RawLeg = Readonly<{
  socket: UplinkSocket;
  received: SidecarToConnectorFrame[];
  /** Each frame's text as it crossed the wire, before the parser's own cap could rewrite it. */
  texts: string[];
  send(frame: ConnectorToSidecarFrame | Readonly<Record<string, unknown>>): void;
  closed: Promise<Readonly<{ code: number; reason: string }>>;
  isClosed(): boolean;
  nextReply(requestId: string): Promise<ConnectorCorpusWriteReplyFrame>;
  nextRead(requestId: string): Promise<ConnectorCorpusReadReplyFrame>;
}>;

function dialLeg(memory: MemoryUplink, credential: MachineCredential, options: Readonly<{
  protocolVersion?: number;
  capabilities?: readonly string[];
  knowledgeRecord?: true;
  knowledgeRead?: true;
  knowledgeTopicList?: true;
  knowledgeNameTopic?: true;
  knowledgeQuiz?: true;
  corpusSectionRead?: true;
  appAgent?: true;
  googleSignIn?: true;
  onFrame?: (frame: SidecarToConnectorFrame, leg: RawLeg) => void;
}> = {}): RawLeg {
  const socket = memory.dialRawLeg(credential.secret);
  if (socket === undefined) {
    throw new Error(`the memory transport refused ${credential.nodeId}`);
  }
  const received: SidecarToConnectorFrame[] = [];
  const texts: string[] = [];
  const waiters: Array<() => void> = [];
  const closed = Promise.withResolvers<Readonly<{ code: number; reason: string }>>();
  let isClosed = false;
  const leg: RawLeg = {
    socket,
    received,
    texts,
    send: (frame) => socket.send(JSON.stringify(frame)),
    closed: closed.promise,
    isClosed: () => isClosed,
    nextReply: async (requestId) => {
      for (;;) {
        const found = received.find((frame): frame is ConnectorCorpusWriteReplyFrame =>
          frame.type === "connector.corpus.write.reply" && frame.requestId === requestId);
        if (found !== undefined) {
          return found;
        }
        await new Promise<void>((wake) => waiters.push(wake));
      }
    },
    nextRead: async (requestId) => {
      for (;;) {
        const found = received.find((frame): frame is ConnectorCorpusReadReplyFrame =>
          frame.type === "connector.corpus.read.reply" && frame.requestId === requestId);
        if (found !== undefined) return found;
        await new Promise<void>((wake) => waiters.push(wake));
      }
    },
  };
  socket.onMessage((text) => {
    texts.push(text);
    const frame = parseSidecarFrame(text);
    received.push(frame);
    options.onFrame?.(frame, leg);
    waiters.splice(0).forEach((wake) => wake());
  });
  socket.onClose((close) => {
    isClosed = true;
    closed.resolve(close);
  });
  socket.send(JSON.stringify({
    type: "connector.hello",
    protocolVersion: options.protocolVersion ?? CONNECTOR_PROTOCOL_VERSION,
    forkCommit: "8504e5cf",
    daemonProtocolVersion: 20,
    ...(options.capabilities === undefined ? {} : { capabilities: options.capabilities }),
    ...(options.knowledgeRecord === true ? {knowledgeRecord: true} : {}),
    ...(options.knowledgeRead === true ? {knowledgeRead: true} : {}),
    ...(options.knowledgeTopicList === true ? {knowledgeTopicList: true} : {}),
    ...(options.knowledgeNameTopic === true ? {knowledgeNameTopic: true} : {}),
    ...(options.knowledgeQuiz === true ? {knowledgeQuiz: true} : {}),
    ...(options.googleSignIn === true ? {googleSignIn: true} : {}),
    ...(options.corpusSectionRead === true ? {corpusSectionRead: true} : {}),
    ...(options.appAgent === true ? {appAgent: true} : {}),
  }));
  return leg;
}

function becomeControl(leg: RawLeg): void {
  leg.send({ type: "connector.feed.status", status: "feed-available" });
}

/** The canonical connector: the real executor answering on whichever leg is current. */
class CanonicalConnector {
  public readonly publisher = new CountingPublisher();
  /** Reads the sidecar sent, held until the test answers them. */
  public readonly serves: Array<Readonly<{ frame: ConnectorCorpusServeFrame; leg: RawLeg }>> = [];
  readonly #served: Array<() => void> = [];
  readonly #executor: ActionExecutor;
  #currentLink: ActionControlLink | undefined;

  public async served(count: number): Promise<ConnectorCorpusServeFrame[]> {
    while (this.serves.length < count) await awaitUplinkOperation(new Promise<void>((wake) => this.#served.push(wake)), `serve ${String(count)}`);
    return this.serves.map((serve) => serve.frame);
  }

  public answer(index: number, result: CorpusReadResult): void {
    const { frame, leg } = this.serves[index]!;
    leg.send({ type: "connector.corpus.serve.reply", requestId: frame.requestId, result });
  }

  public constructor() {
    this.#executor = new ActionExecutor({
      nodeId: CANONICAL.nodeId,
      client: { request: () => Promise.reject(new Error("a corpus write must never reach the daemon")) },
      maxBudgetMilliseconds: 30_000,
      maxOutstandingActions: 8,
      isCurrentLink: (candidate) => candidate === this.#currentLink,
      corpusPublisher: this.publisher,
    });
  }

  public dial(memory: MemoryUplink, protocolVersion?: number, advertisesKnowledge: boolean | "record-only" = true,
    listsTopics = false, takesQuiz = false, namesTopics = false): RawLeg {
    const leg = dialLeg(memory, CANONICAL, {
      capabilities: ["corpus.write"],
      ...(advertisesKnowledge === false ? {} : {knowledgeRecord: true}),
      ...(advertisesKnowledge === true ? {knowledgeRead: true} : {}),
      ...(listsTopics ? {knowledgeTopicList: true} : {}),
      ...(namesTopics ? {knowledgeNameTopic: true} : {}),
      ...(takesQuiz ? {knowledgeQuiz: true} : {}),
      ...(protocolVersion === undefined ? {} : { protocolVersion }),
      onFrame: (frame, owner) => {
        if (frame.type === "connector.corpus.serve") {
          this.serves.push({ frame, leg: owner });
          this.#served.splice(0).forEach((wake) => wake());
        }
        if (frame.type === "connector.fence") {
          owner.send({ type: "connector.fence.ack", fence: frame.fence, legId: "canonical-leg", daemonGeneration: 1 });
        }
        if (frame.type === "connector.action.request" && link !== undefined) {
          this.#executor.receive(frame, link);
        }
      },
    });
    const link: ActionControlLink = { send: (text) => leg.socket.send(text) };
    this.#currentLink = link;
    becomeControl(leg);
    return leg;
  }
}

type Sidecar = Readonly<{ server: ConnectorUplinkServer; diagnostics: string[]; readTimer: ManualSourceTimer }>;

async function startSidecar(
  register: ResourceRegistrar,
  memory: MemoryUplink,
  options: Readonly<{ relay?: boolean; canonicalNodeId?: string; maxCorpusRelaysPerLeg?: number }> = {},
): Promise<Sidecar> {
  const diagnostics: string[] = [];
  const server = await startUplink(register, {
    bindHost: "127.0.0.1",
    port: 0,
    verifier: new StaticMachineRegistry([MEMBER, CANONICAL, OTHER_MEMBER]),
    canonicalCorpusNodeId: options.canonicalNodeId ?? CANONICAL.nodeId,
    helloTimeoutMs: 2_000,
    closeDeadlineMs: 10,
    transportFactory: memory.transportFactory,
    onDiagnostic: (message) => diagnostics.push(message),
    ...(options.maxCorpusRelaysPerLeg === undefined ? {} : { maxCorpusRelaysPerLeg: options.maxCorpusRelaysPerLeg }),
  });
  const authority = new MachineAuthorityRegistry({
    sendOnControlLeg: (nodeId, frame) => server.sendOnControlLeg(nodeId, frame),
  });
  server.useAuthority(authority);
  authority.bindDispatcher(server.actionDispatcher as unknown as AuthorityDispatcherPort);
  if (options.relay ?? true) {
    server.useCorpusRelay(new CorpusWriteHandler({
      authority,
      canonicalNodeId: options.canonicalNodeId ?? CANONICAL.nodeId,
      capabilitiesFor: (nodeId) => server.actionCapabilitiesFor(nodeId),
      supportsKnowledgeRecord: (nodeId) => server.supportsKnowledgeRecord(nodeId),
      supportsKnowledgeNameTopic: (nodeId) => server.supportsKnowledgeNameTopic(nodeId),
      supportsKnowledgeQuiz: (nodeId) => server.supportsKnowledgeQuiz(nodeId),
      isConnectedFor: (nodeId) => server.hasControlLeg(nodeId),
      callDeadlineMs: 30_000,
    }));
  }
  const readTimer = new ManualSourceTimer();
  server.useCorpusReadRouter(new CorpusReadRouter({ canonicalNodeId: options.canonicalNodeId ?? CANONICAL.nodeId, timer: readTimer }));
  return { server, diagnostics, readTimer };
}

function relayFrame(requestId: string, overrides: Partial<ConnectorCorpusWriteFrame> = {}): ConnectorCorpusWriteFrame {
  return {
    type: "connector.corpus.write",
    requestId,
    operationId: OPERATION_ID,
    canonicalNodeId: CANONICAL.nodeId,
    payload: WRITE_PAYLOAD,
    ...overrides,
  };
}

function memberControl(memory: MemoryUplink): RawLeg {
  const leg = dialLeg(memory, MEMBER);
  becomeControl(leg);
  return leg;
}

type World = Readonly<{ memory: MemoryUplink; sidecar: Sidecar; canonical: CanonicalConnector }>;

/** `canonicalProtocol` null leaves the canonical machine unconnected. */
async function world(register: ResourceRegistrar, options: Parameters<typeof startSidecar>[2] = {}, canonicalProtocol?: number | null): Promise<World> {
  const memory = memoryUplink((secret) =>
    [MEMBER, CANONICAL, OTHER_MEMBER].find((credential) => credential.secret === secret)?.nodeId);
  const sidecar = await startSidecar(register, memory, options);
  const canonical = new CanonicalConnector();
  if (canonicalProtocol !== null) canonical.dial(memory, canonicalProtocol);
  return { memory, sidecar, canonical };
}

async function reply(leg: RawLeg, requestId: string): Promise<ConnectorCorpusWriteReplyFrame> {
  return await awaitUplinkOperation(leg.nextReply(requestId), `relay reply ${requestId}`);
}

void test("a same-ID retry across a sidecar restart publishes once", async () => {
  const resources: Array<() => void | Promise<void>> = [];
  const register: ResourceRegistrar = (release) => resources.push(release);
  try {
    const { memory, canonical, sidecar } = await world(register);
    const member = memberControl(memory);
    member.send(relayFrame("before-restart"));
    assert.equal((await reply(member, "before-restart")).result.outcome, "written");
    await sidecar.server.close();
    await startSidecar(register, memory);
    canonical.dial(memory);
    const again = memberControl(memory);
    again.send(relayFrame("after-restart"));
    const answer = await reply(again, "after-restart");
    assert.deepEqual(answer.result, (member.received.find((frame) => frame.type === "connector.corpus.write.reply") as ConnectorCorpusWriteReplyFrame).result);
    assert.equal(canonical.publisher.calls.length, 1);
  } finally {
    for (const release of resources.reverse()) {
      await release();
    }
  }
});

void test("a member that names another canonical machine is refused and nothing is sent", async () => {
  await withBoundedUplinkFixture((register) => world(register), async ({ memory, canonical }) => {
    const member = memberControl(memory);
    member.send(relayFrame("wrong-target", { canonicalNodeId: "office-mac" }));
    const answer = await reply(member, "wrong-target");
    assert.equal(answer.result.outcome === "error" ? answer.result.code : answer.result.outcome, "not-canonical-machine");
    assert.equal(canonical.publisher.calls.length, 0);
  }, "wrong canonical");
});

void test("a relay request on a session leg closes that leg and names why", async () => {
  await withBoundedUplinkFixture(async (register) => ({ ...await world(register), register }), async ({
    memory, canonical, sidecar, register,
  }) => {
    const member = memberControl(memory);
    const opened = sidecar.server.open({ nodeId: MEMBER.nodeId, sessionId: "session-1", paneId: "pane-1" }, 524_288);
    if (opened.kind !== "opened") {
      throw new Error("the pane source refused to open");
    }
    const unsubscribe = opened.source.subscribe(() => {});
    register(unsubscribe);
    void opened.source.readSnapshot().catch(() => {});
    const observe = member.received.find((frame) => frame.type === "connector.observe.open");
    assert.ok(observe, "the control leg receives an observation to bind");
    const session = dialLeg(memory, MEMBER);
    session.send({ type: "connector.session.bind", observationId: observe.observationId });
    assert.equal(session.isClosed(), false, "the bind itself is accepted");
    session.send(relayFrame("on-session"));
    // A leg the guard missed would be answered instead of closed, so whichever comes first decides.
    const outcome = await awaitUplinkOperation(Promise.race([
      session.closed.then((close) => ({ close })),
      session.nextReply("on-session").then((answered) => ({ answered })),
    ]), "session leg close or reply");
    assert.deepEqual(outcome, { close: { code: 1002, reason: "a session leg may not carry a corpus write" } });
    assert.equal(canonical.publisher.calls.length, 0);
  }, "session leg");
});

/** A real member connector on the memory uplink, its feed opened when the test says so. */
function memberConnector(memory: MemoryUplink): Readonly<{ connector: FleetConnector; openFeed: () => void; diagnostics: string[] }> {
  const diagnostics: string[] = [];
  let lifecycle: Parameters<DaemonFeedSource["subscribe"]>[1] | undefined;
  let openRequested = false;
  const feedSource: DaemonFeedSource = {
    nodeId: MEMBER.nodeId,
    subscribe: (_listener, feedLifecycle) => {
      lifecycle = feedLifecycle;
      if (openRequested) feedLifecycle.open(1);
      return () => {
        lifecycle = undefined;
      };
    },
  };
  const connector = new FleetConnector({
    uplinkUrl: "memory://uplink/connector",
    credential: MEMBER,
    daemon: { clientSocketPath: "/unused", protocolVersion: 20, forkCommit: "8504e5cf", helloTimeoutMs: 1_000, maxFrameBytes: 4_194_304 },
    session: {
      defaultGeometry: { width: 120, height: 40 },
      maxPendingFrames: 8,
      maxPendingBytes: 65_536,
      reobserveBudget: 4,
      reobserveWindowMs: 60_000,
      baselineTimeoutMs: 1_000,
    },
    feedSource,
    reconnectInitialDelayMs: 5,
    reconnectMaxDelayMs: 5,
    socketFactory: memory.connectorSocketFactory,
    // Far past the hang ceiling, so a lost link is settled by the link's close, never by this timer.
    corpusRelay: { replyTimeoutMs: 600_000, readinessWaitMs: 30_000 },
    onDiagnostic: (message) => diagnostics.push(message),
  });
  return {
    connector,
    diagnostics,
    openFeed: () => {
      openRequested = true;
      lifecycle?.open(1);
    },
  };
}

const LOCAL_REQUEST: CorpusRelayLocalRequest = {
  relay: 1,
  operationId: OPERATION_ID,
  canonicalNodeId: CANONICAL.nodeId,
  payload: WRITE_PAYLOAD,
};

const KNOWLEDGE_REQUEST: CorpusRelayLocalRequest = {...LOCAL_REQUEST, payload: {kind: "knowledge-record", statement: {
  subject: {kind: "topic", topic: {name: "Consensus"}}, event: "attested", level: "follows", evidence: "I can follow it.",
  context: {kind: "conversation-session", reference: "codex:session-id"},
}}};

void test("a member knowledge write returns the host receipt and a settled ID replays it", async () => {
  await withBoundedUplinkFixture((register) => world(register), async ({memory, canonical}) => {
    const {connector, openFeed} = memberConnector(memory);
    openFeed();
    connector.start();
    try {
      const expected = {outcome: "knowledge-recorded", receipt: KNOWLEDGE_RECEIPT};
      const first = await connector.relayCorpusWrite(KNOWLEDGE_REQUEST);
      assert.deepEqual(first.result, expected);
      assert.deepEqual((await connector.relayCorpusWrite(KNOWLEDGE_REQUEST)).result, expected);
      assert.deepEqual(canonical.publisher.calls, [{...KNOWLEDGE_REQUEST.payload, source: MEMBER_STAMP, operationId: OPERATION_ID}]);
    } finally {
      await connector.stop();
    }
  }, "member knowledge receipt");
});

void test("a missing canonical hello capability keeps the knowledge frame off the host leg", async () => {
  await withBoundedUplinkFixture((register) => world(register, {}, null), async ({memory, canonical}) => {
    const canonicalLeg = canonical.dial(memory, undefined, false);
    const member = dialLeg(memory, MEMBER, {knowledgeRecord: true});
    becomeControl(member);
    member.send(relayFrame("older-host", {payload: KNOWLEDGE_REQUEST.payload}));
    assert.deepEqual((await reply(member, "older-host")).result, {outcome: "error", code: "knowledge-record-upgrade-required",
      message: `Upgrade the connector on corpus host ${CANONICAL.nodeId} to record knowledge. Nothing was sent.`});
    assert.deepEqual(canonicalLeg.received.filter(frame => frame.type === "connector.action.request"), []);
  }, "older host knowledge refusal");
});

void test("a member hello without knowledge capability is refused before any relay starts", async () => {
  await withBoundedUplinkFixture((register) => world(register, {relay: false}, null), async ({memory, sidecar}) => {
    const calls: ConnectorCorpusWriteFrame[] = [];
    sidecar.server.useCorpusRelay({relay: (_nodeId, frame) => {
      calls.push(frame);
      return Promise.resolve({outcome: "knowledge-recorded", receipt: KNOWLEDGE_RECEIPT});
    }});
    const member = memberControl(memory);
    member.send(relayFrame("older-member", {payload: KNOWLEDGE_REQUEST.payload}));
    assert.deepEqual((await reply(member, "older-member")).result, {outcome: "error", code: "knowledge-record-upgrade-required",
      message: `Upgrade the connector on ${MEMBER.nodeId} to record knowledge. Nothing was sent.`});
    assert.deepEqual(calls, []);
  }, "older member knowledge refusal");
});

void test("a quiz answer crosses only when the member and the canonical leg both offered it", async () => {
  const payload = {kind: "knowledge-record", statement: {subject: {kind: "topic", topic: {name: "Consensus"}},
    event: "answered-question", level: "new", evidence: {question: "What is a quorum?", answer: "I do not know.", reason: "No answer."},
    context: {kind: "calibration-run", reference: "codex:session-id"}}} as const;
  for (const [hostTakes, memberTakes, upgrade] of [
    [true, false, `the connector on ${MEMBER.nodeId}`], [false, true, `the connector on corpus host ${CANONICAL.nodeId}`], [true, true, undefined],
  ] as const) {
    await withBoundedUplinkFixture((register) => world(register, {}, null), async ({memory, canonical}) => {
      const canonicalLeg = canonical.dial(memory, undefined, true, false, hostTakes);
      becomeControl(canonicalLeg);
      const member = dialLeg(memory, MEMBER, {knowledgeRecord: true, ...(memberTakes ? {knowledgeQuiz: true as const} : {})});
      becomeControl(member);
      member.send(relayFrame("quiz", {payload}));
      const {result} = await reply(member, "quiz");
      if (upgrade === undefined) {
        assert.deepEqual(result, {outcome: "knowledge-recorded", receipt: KNOWLEDGE_RECEIPT});
        assert.ok(member.received.some((frame) => frame.type === "connector.hello.ack" && frame.knowledgeQuiz === true));
      } else {
        assert.deepEqual(result, {outcome: "error", code: "knowledge-record-upgrade-required",
          message: `Upgrade ${upgrade} to record knowledge. Nothing was sent.`});
        assert.deepEqual(canonicalLeg.received.filter(frame => frame.type === "connector.action.request"), []);
      }
    }, "quiz capability");
  }
});

void test("a member's topic name arrives on the host only when both legs offered naming", async () => {
  const payload = {kind: "knowledge-record", statement: {name: "Raft", operator_confirmed: true, new_topic_confirmed: true}} as const;
  for (const [hostTakes, memberTakes, upgrade] of [
    [true, false, `the connector on ${MEMBER.nodeId}`], [false, true, `the connector on corpus host ${CANONICAL.nodeId}`], [true, true, undefined],
  ] as const) {
    await withBoundedUplinkFixture((register) => world(register, {}, null), async ({memory, canonical}) => {
      const canonicalLeg = canonical.dial(memory, undefined, true, false, false, hostTakes);
      becomeControl(canonicalLeg);
      const member = dialLeg(memory, MEMBER, {knowledgeRecord: true, ...(memberTakes ? {knowledgeNameTopic: true as const} : {})});
      becomeControl(member);
      member.send(relayFrame("name", {payload}));
      const {result} = await reply(member, "name");
      if (upgrade === undefined) {
        assert.deepEqual(result, {outcome: "knowledge-topic-named", receipt: NAME_RECEIPT});
        assert.partialDeepStrictEqual(canonical.publisher.calls, [{statement: payload.statement, source: MEMBER_STAMP}]);
        assert.ok(member.received.some((frame) => frame.type === "connector.hello.ack" && frame.knowledgeNameTopic === true));
      } else {
        assert.deepEqual(result, {outcome: "error", code: "knowledge-record-upgrade-required",
          message: `Upgrade ${upgrade} to record knowledge. Nothing was sent.`});
        assert.deepEqual(canonicalLeg.received.filter(frame => frame.type === "connector.action.request"), []);
      }
    }, "naming capability");
  }
});

void test("a member connector's relayed write lands on the canonical connector, stamped with the member", async () => {
  await withBoundedUplinkFixture((register) => world(register), async ({ memory, canonical }) => {
    const { connector, openFeed } = memberConnector(memory);
    openFeed();
    connector.start();
    try {
      const answer = await awaitUplinkOperation(connector.relayCorpusWrite(LOCAL_REQUEST), "member relay");
      assert.equal(answer.sent, true);
      assert.equal(answer.result.outcome, "written");
      assert.deepEqual(canonical.publisher.calls, [{ ...WRITE_PAYLOAD, source: MEMBER_STAMP }]);
    } finally {
      await connector.stop();
    }
  }, "member relay");
});

const ANSWERED: CorpusReadResult = { outcome: "answered", isError: false, text: "1 hit(s):\n\nnotes.md" };

function readFrame(requestId: string, overrides: Partial<ConnectorCorpusReadFrame> = {}): ConnectorCorpusReadFrame {
  return { type: "connector.corpus.read", requestId, canonicalNodeId: CANONICAL.nodeId, tool: "aidb_search", arguments: { query: "relay" }, ...overrides };
}

/** The reply, or the close that a sidecar serving no reads answers with instead. */
async function readOutcome(leg: RawLeg, requestId: string): Promise<CorpusReadResult | string> {
  return await awaitUplinkOperation(Promise.race([leg.closed.then((close) => close.reason), leg.nextRead(requestId).then((reply) => reply.result)]), `read ${requestId}`);
}

const refusalOf = (outcome: CorpusReadResult | string): string => typeof outcome === "string" ? outcome : outcome.outcome === "refused" ? outcome.refusal : outcome.outcome;

void test("a member's read reaches the canonical leg under a sidecar-minted ID and its answer comes back", async () => {
  await withBoundedUplinkFixture((register) => world(register), async ({ memory, canonical }) => {
    const member = dialLeg(memory, MEMBER);
    becomeControl(member);
    member.send(readFrame("read-1"));
    assert.equal(canonical.serves.length, 1);
    const [serve] = await canonical.served(1);
    assert.notEqual(serve!.requestId, "read-1");
    assert.deepEqual([serve!.tool, serve!.arguments], ["aidb_search", { query: "relay" }]);
    canonical.answer(0, { ...ANSWERED, structuredContent: { path: "note.md", content: "", redactions: 0, provenance: {
      review: { state: "unknown", basis: "no stamp" }, agentWritten: { value: "unknown", basis: "no stamp" },
      author: { value: null, reason: "no author field" }, source: { value: null, reason: "no provenance stamp" },
    } } });
    assert.deepEqual(await readOutcome(member, "read-1"), ANSWERED);
  }, "read route");
});

void test("section reads require a capable canonical leg and relay only the saved scope", async () => {
  await withBoundedUplinkFixture((register) => world(register, {}, null), async ({ memory, sidecar }) => {
    const scope = { canonicalNodeId: CANONICAL.nodeId, allowedPrefixes: ["notes"] };
    const request = { type: "corpus.section.search", arguments: { query: "relay", scope: { allowedPrefixes: ["private"] } } } as const;
    const call = () => sidecar.server.readCorpusSection(MEMBER.nodeId, scope, request);
    const refused = { outcome: "refused", refusal: "NOT_FOUND", message: "No such corpus document" };
    const other = dialLeg(memory, OTHER_MEMBER, { corpusSectionRead: true });
    becomeControl(other);
    assert.match(JSON.stringify(await call()), /"refusal":"host-unreachable"/u);
    const answerSection = (frame: SidecarToConnectorFrame, leg: RawLeg): void => {
      if (frame.type === "corpus.section.search" || frame.type === "connector.corpus.serve") {
        leg.send({ type: "connector.corpus.serve.reply", requestId: frame.requestId, result: ANSWERED });
      }
    };
    const legacy = dialLeg(memory, CANONICAL, { onFrame: answerSection });
    becomeControl(legacy);
    assert.deepEqual(await call(), refused);
    assert.equal(legacy.received.some((frame) => frame.type.startsWith("corpus.section.") || frame.type === "connector.corpus.serve"), false);
    const host = dialLeg(memory, CANONICAL, { corpusSectionRead: true, onFrame: answerSection });
    becomeControl(host);
    const invalid = { ...request, arguments: { ...request.arguments, regex: true } };
    assert.deepEqual(await sidecar.server.readCorpusSection(MEMBER.nodeId, scope, invalid), refused);
    assert.deepEqual(await sidecar.server.readCorpusSection(MEMBER.nodeId, undefined, request), refused);
    assert.deepEqual(await sidecar.server.readCorpusSection(MEMBER.nodeId, { ...scope, allowedPrefixes: [] }, request), refused);
    assert.deepEqual(await call(), ANSWERED);
    const sent = host.received.filter((frame) => frame.type === request.type);
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0]?.scope, scope);
    assert.deepEqual(sent[0]?.arguments, { query: "relay" });
    assert.equal(other.received.some((frame) => frame.type.startsWith("corpus.section.") || frame.type === "connector.corpus.serve"), false);
  }, "scoped read route");
});

void test("a knowledge read reaches only a canonical connector that offered to read knowledge", async () => {
  for (const offered of [false, true]) {
    await withBoundedUplinkFixture((register) => world(register, {}, null), async ({ memory, canonical }) => {
      canonical.dial(memory, undefined, offered ? true : "record-only");
      const member = dialLeg(memory, MEMBER, {knowledgeRead: true});
      becomeControl(member);
      member.send(readFrame("knowledge", { tool: "knowledge_read", arguments: { topic: { name: "Consensus" } } }));
      if (offered) {
        const [serve] = await canonical.served(1);
        assert.equal(serve!.tool, "knowledge_read");
        canonical.answer(0, ANSWERED);
        assert.deepEqual(await readOutcome(member, "knowledge"), ANSWERED);
      } else {
        assert.deepEqual(canonical.serves, []);
        assert.deepEqual(await readOutcome(member, "knowledge"), { outcome: "refused", refusal: "knowledge-read-upgrade-required",
          message: `Upgrade the connector on corpus host ${CANONICAL.nodeId} to read knowledge. Nothing was sent.` });
      }
      assert.ok(member.received.some((frame) => frame.type === "connector.hello.ack" && frame.knowledgeRead === true));
    }, "knowledge read capability");
  }
});

void test("a topic list crosses only when the member and the canonical leg both offered it", async () => {
  for (const [hostLists, memberLists, upgrade] of [
    [true, false, "this machine's connector"], [false, true, `the connector on corpus host ${CANONICAL.nodeId}`], [true, true, undefined],
  ] as const) {
    await withBoundedUplinkFixture((register) => world(register, {}, null), async ({ memory, canonical }) => {
      canonical.dial(memory, undefined, true, hostLists);
      const member = dialLeg(memory, MEMBER, {knowledgeRead: true, ...(memberLists ? {knowledgeTopicList: true as const} : {})});
      becomeControl(member);
      const args = {topic: {name: "Consensus"}, list_topics: false};
      member.send(readFrame("topics", { tool: "knowledge_read", arguments: args }));
      if (upgrade === undefined) {
        const [serve] = await canonical.served(1);
        assert.deepEqual(serve!.arguments, args);
        canonical.answer(0, ANSWERED);
        assert.deepEqual(await readOutcome(member, "topics"), ANSWERED);
        assert.ok(member.received.some((frame) => frame.type === "connector.hello.ack" && frame.knowledgeTopicList === true));
      } else {
        assert.deepEqual(await readOutcome(member, "topics"), { outcome: "refused", refusal: "knowledge-read-upgrade-required",
          message: `Upgrade ${upgrade} to list topics. Nothing was sent.` });
        member.send(readFrame("plain", { tool: "knowledge_read", arguments: { topic: { name: "Consensus" } } }));
        await canonical.served(1);
        canonical.answer(0, ANSWERED);
        assert.deepEqual(await readOutcome(member, "plain"), ANSWERED);
      }
    }, "topic list capability");
  }
});

void test("32 reads of one machine stay open beside four writes, the 33rd is refused at once after a reconnect too, and another machine gets through", async () => {
  await withBoundedUplinkFixture((register) => world(register), async ({ memory, canonical }) => {
    canonical.publisher.hold();
    const member = memberControl(memory);
    for (let index = 0; index < 4; index += 1) member.send(relayFrame(`write-${String(index)}`, { operationId: `caller:held-${String(index)}` }));
    await canonical.publisher.started(4);
    for (let index = 0; index < 32; index += 1) member.send(readFrame(`read-${String(index)}`));
    await canonical.served(32);
    member.send(readFrame("over"));
    assert.equal(canonical.serves.length, 32);
    assert.equal(refusalOf(await readOutcome(member, "over")), "read-limit-reached");
    const again = memberControl(memory);
    again.send(readFrame("after-reconnect"));
    assert.equal(canonical.serves.length, 32);
    assert.equal(refusalOf(await readOutcome(again, "after-reconnect")), "read-limit-reached");
    const other = dialLeg(memory, OTHER_MEMBER);
    becomeControl(other);
    other.send(readFrame("other"));
    await canonical.served(33);
    canonical.answer(32, ANSWERED);
    assert.deepEqual(await readOutcome(other, "other"), ANSWERED);
    canonical.answer(0, ANSWERED);
    again.send(readFrame("freed"));
    await canonical.served(34);
    canonical.answer(33, ANSWERED);
    assert.deepEqual(await readOutcome(again, "freed"), ANSWERED);
    canonical.publisher.release();
    assert.equal(canonical.publisher.calls.length, 4);
  }, "read limit");
});

void test("a replaced canonical leg names the unreachable host, and no other leg can answer its reads", async () => {
  await withBoundedUplinkFixture((register) => world(register), async ({ memory, canonical }) => {
    const member = memberControl(memory);
    member.send(readFrame("before"));
    const [serve] = await canonical.served(1);
    member.send({ type: "connector.corpus.serve.reply", requestId: serve!.requestId, result: { ...ANSWERED, text: "forged" } });
    canonical.dial(memory);
    assert.deepEqual(await readOutcome(member, "before"), { outcome: "refused", refusal: "host-unreachable", canonicalNodeId: CANONICAL.nodeId, message: `Corpus host ${CANONICAL.nodeId} is unreachable: the connection to it was lost during the read` });
    member.send(readFrame("after"));
    await canonical.served(2);
    canonical.answer(1, ANSWERED);
    assert.deepEqual(await readOutcome(member, "after"), ANSWERED);
  }, "host replacement");
});

const NOT_SERVED: ReadonlyArray<readonly [string, number | null | undefined, Partial<ConnectorCorpusReadFrame>, string]> = [
  ["names another canonical machine", undefined, { canonicalNodeId: "office-mac" }, "not-canonical-host"],
  ["finds no canonical connector", null, {}, "host-unreachable"],
];

for (const [name, canonicalProtocol, overrides, refusal] of NOT_SERVED) {
  void test(`a read that ${name} is refused by name and never reaches a reader`, async () => {
    await withBoundedUplinkFixture((register) => world(register, {}, canonicalProtocol), async ({ memory, canonical }) => {
      const member = memberControl(memory);
      member.send(readFrame("refused", overrides));
      assert.equal(canonical.serves.length, 0);
      assert.equal(refusalOf(await readOutcome(member, "refused")), refusal);
      if (refusal === "host-unreachable") assert.deepEqual(await readOutcome(member, "refused"), { outcome: "refused", refusal, canonicalNodeId: CANONICAL.nodeId, message: `Corpus host ${CANONICAL.nodeId} is unreachable: its connector is not connected (stopped, or the machine is off)` });
    }, name);
  });
}

void test("an unanswered read settles as restarting at its 30 s deadline", async () => {
  await withBoundedUplinkFixture((register) => world(register), async ({ memory, canonical, sidecar }) => {
    const member = memberControl(memory);
    member.send(readFrame("slow"));
    await canonical.served(1);
    sidecar.readTimer.advance(29_999);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(member.received.some((frame) => frame.type === "connector.corpus.read.reply"), false);
    sidecar.readTimer.advance(1);
    assert.equal(refusalOf(await readOutcome(member, "slow")), "host-corpus-restarting");
  }, "read deadline");
});

void test("a reply within the cap on the host hop is refused by name when the member's envelope exceeds it", async () => {
  await withBoundedUplinkFixture((register) => world(register), async ({ memory, canonical }) => {
    const member = memberControl(memory);
    const requestId = "m".repeat(64);
    member.send(readFrame(requestId));
    const [serve] = await canonical.served(1);
    const empty = { type: "connector.corpus.serve.reply", requestId: serve!.requestId, result: { ...ANSWERED, text: "" } };
    const text = "x".repeat(1_048_576 - JSON.stringify(empty).length);
    canonical.answer(0, { ...ANSWERED, text });
    const memberBytes = Buffer.byteLength(JSON.stringify({ type: "connector.corpus.read.reply", requestId, result: { ...ANSWERED, text } }));
    const refusal = { outcome: "refused", refusal: "reply-too-large", message: `The corpus reply was ${String(memberBytes)} bytes, over the 1048576 byte cap` };
    assert.deepEqual(await readOutcome(member, requestId), refusal);
    assert.deepEqual((JSON.parse(member.texts.at(-1)!) as ConnectorCorpusReadReplyFrame).result, refusal);
  }, "member hop cap");
});

void test("the host remembers from the hello which connector can take a Google sign-in", async () => {
  for (const takes of [true, false]) {
    await withBoundedUplinkFixture((register) => world(register, {}, null), async ({memory, sidecar}) => {
      const member = dialLeg(memory, MEMBER, takes ? {googleSignIn: true} : {});
      becomeControl(member);
      while (!member.received.some((frame) => frame.type === "connector.hello.ack")) await new Promise((wake) => setImmediate(wake));
      assert.equal(sidecar.server.takesGoogleSignIn(MEMBER.nodeId), takes);
    }, "google sign-in word");
  }
});

void test("app agent uplink pins controls, scopes corpus reads and persists redacted events before delivery", context => withSharedPowerShell(async () => {
  const root = await mkdtemp(join(tmpdir(), "app-relay-")), store = await openAppSurfaceStore(join(root, "private", "fleet"));
  context.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const at = "2026-12-30T12:00:00.000Z", owner: [string, string, string] = ["app", "user", "chat"];
  const [appId, appUserId, conversationId] = owner, times = { createdAt: at, updatedAt: at }, definition = { appId, definitionVersion: 1, grantVersion: 1, ...times };
  assert.ok(store.addDefinition({ ...definition, definitionJson: JSON.stringify({ appId, definitionVersion: definition.definitionVersion,
    name: "Fixture", kind: "claude", model: "model", effort: "low", systemPrompt: "fixed", tools: [],
    corpusGrants: [{ sectionId: "granted", access: "read" }], limits: { maxToolCalls: 4, turnTimeoutMs: 1000,
      idleStopMs: 1000, questionTimeoutMs: 1000, maxConcurrentTurns: 1, maxBodyBytes: 1000, maxContextNoteBytes: 1000 } }) }));
  assert.ok(store.addConversation({ ...definition, conversationId, appUserId, workerNodeId: MEMBER.nodeId, sourceHash: null, metadataJson: null }));
  for (const sectionId of ["granted", "private"]) store.putSection({ ...times, sectionId, name: sectionId, allowedPrefixesJson: JSON.stringify([sectionId]),
    includedPathsJson: "[]", excludedPrefixesJson: "[]" });
  await withBoundedUplinkFixture(register => world(register, {}, null), async ({ memory, sidecar }) => {
    assert.ok(store.updateTurn(owner, null, "orphan", null, at));
    const errors: unknown[] = [], events: string[] = [], app = createAppAgentRelay(store, sidecar.server, CANONICAL.nodeId, 5_000, error => { errors.push(error); });
    const replay = store.readEvents(owner, 0); assert.ok(replay?.kind === "events");
    assert.deepEqual([JSON.parse(replay.events[0]!.eventJson), store.getConversation(...owner)?.activeTurnId], [{ type: "turn_done", turnId: "orphan", reason: "failed" }, null]);
    let commitsBeforeDelivery = true; app.subscribe(envelope => {
      const saved = store.readEvents(owner, 0); commitsBeforeDelivery &&= saved?.kind === "events" && saved.events.some(row => row.eventId === envelope.eventId);
      events.push(JSON.stringify(envelope.event));
    });
    const start = (turnId: string) => app.dispatch(owner,
      { action: "app-agent.turn.start", payload: { conversationId, turnId, questions: true, text: "hello" } });
    const canonical = dialLeg(memory, CANONICAL, { corpusSectionRead: true, onFrame(frame, leg) {
      if (frame.type === "corpus.section.list") leg.send({ type: "connector.corpus.serve.reply",
        requestId: frame.requestId, result: { outcome: "answered", isError: false, text: '{"docs":[]}' } });
    } }); becomeControl(canonical);
    for (const code of ["worker_node_offline", "connector_upgrade_required"]) {
      await assert.rejects(start("turn"), { status: 503, code });
      if (code === "worker_node_offline") becomeControl(dialLeg(memory, MEMBER));
    }
    let workerGeneration = 0; const connect = () => {
      const leg = dialLeg(memory, MEMBER, { appAgent: true, onFrame(frame, peer) {
        if (frame.type === "connector.fence") peer.send({ type: "connector.fence.ack", fence: frame.fence, legId: "worker-leg", daemonGeneration: 1 });
        if (frame.type !== "connector.action.request") return;
        if (frame.action === "app-agent.turn.start") {
          workerGeneration = frame.payload.workerGeneration;
          peer.send({ type: "connector.app-agent.event", conversationId, turnId: frame.payload.turnId, nodeId: MEMBER.nodeId,
            workerGeneration: workerGeneration + 1, event: { type: "status", state: "working" } });
        }
        peer.send({ type: "connector.action.reply", requestId: frame.requestId, action: frame.action, outcome: "ok", result: { accepted: true } });
      } });
      becomeControl(leg); return leg;
    };
    const member = connect(); assert.deepEqual(await start("turn"), { accepted: true });
    const fenced = { nodeId: MEMBER.nodeId, conversationId, turnId: "turn", workerGeneration }, emit = (leg: RawLeg, event: Extract<ConnectorToSidecarFrame, { type: "connector.app-agent.event" }>["event"],
      fence = fenced) => leg.send({ type: "connector.app-agent.event", ...fence, event });
    const done = { type: "turn_done", turnId: "turn", reason: "completed" } as const; emit(member, { ...done, turnId: "unrelated" }); assert.equal(member.isClosed(), false);
    member.send({ type: "connector.app-agent.corpus", requestId: "read", ...fenced, request: { type: "corpus.section.list", arguments: {} } });
    assert.equal((await member.nextRead("read")).result.outcome, "answered");
    const sectionReads = canonical.received.filter(frame => frame.type === "corpus.section.list").map(frame => {
      assert.ok(frame.scope !== null && !("kind" in frame.scope));
      return [frame.scope.allowedPrefixes, frame.arguments];
    });
    assert.deepEqual(sectionReads, [[["granted"], {}]]);
    emit(member, { type: "tool_call", turnId: "turn", callId: "call", name: "tool", args: {}, expiresAt: at }); await app.dispatch(owner, { action: "app-agent.tool.result", payload: { conversationId, turnId: "turn", callId: "call", response: { ok: true, result: "ok" } } });
    emit(member, { type: "question", turnId: "turn", questionId: "question", prompt: "Choose", mode: "single", options: [], allowFreeText: true, expiresAt: at }); await app.dispatch(owner, { action: "app-agent.question.answer", payload: { conversationId, turnId: "turn", questionId: "question", response: { freeText: "answer" } } });
    for (const delta of [APP_KEY_PREFIX + "abc ", APP_KEY_PREFIX, "abc"]) emit(member, { type: "text_delta", turnId: "turn", delta });
    for (const patch of [{ workerGeneration: workerGeneration + 1 }, { nodeId: CANONICAL.nodeId }]) emit(member, done, { ...fenced, ...patch });
    assert.equal(store.getConversation(...owner)?.activeTurnId, "turn");
    member.socket.close(1000, "test loss"); await member.closed;
    const rejoined = connect(); emit(rejoined, done); assert.equal(store.getConversation(...owner)?.activeTurnId, null);
    assert.equal(rejoined.received.some(frame => frame.type === "connector.action.request"), false);
    const expected = store.readEvents(owner, replay.events[0]!.eventId); assert.ok(commitsBeforeDelivery && expected?.kind === "events");
    assert.deepEqual(expected.events.map(event => event.eventJson), events); assert.deepEqual(events.map(event => (JSON.parse(event) as { type: string }).type), ["tool_call", "question", "text_delta", "text_delta", "turn_done"]);
    assert.deepEqual([events.filter(event => event.includes("[REDACTED]")).length, events.some(event => event.includes(APP_KEY_PREFIX) || event.includes("abc"))], [2, false]);
    assert.deepEqual(JSON.parse(events.at(-1)!), { ...done, reason: "failed" });
    await start("second"); emit(rejoined, { type: "error", turnId: "second", code: "internal_error", message: APP_KEY_PREFIX + "abc" }, { ...fenced, turnId: "second", workerGeneration });
    assert.deepEqual([rejoined.isClosed(), errors.length, store.getConversation(...owner)?.activeTurnId], [false, 1, null]);
    await start("third"); const append = store.appendEvent.bind(store); store.appendEvent = () => { throw new Error("fixture write failed"); };
    rejoined.socket.close(1000, "test loss"); await rejoined.closed; store.appendEvent = append;
    connect(); await start("fourth"); const recovered = store.readEvents(owner, 0);
    assert.ok(recovered?.kind === "events" && recovered.events.some(event => event.eventJson === JSON.stringify({ ...done, turnId: "third", reason: "failed" })));
    assert.ok(store.deleteConversation(owner, "deleted", at)); assert.deepEqual(await app.dispatch(owner, { action: "app-agent.purge", payload: { conversationId } }), { accepted: true });
  }, "app-agent control and event relay");
}));
