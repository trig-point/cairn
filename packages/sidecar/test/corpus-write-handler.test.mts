import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { McpStdioCorpusPublisher } from "@cairn/connector";
import { configSchema } from "@cairn/contract/config";
import { shortHostname } from "@cairn/corpus-core/corpus-write-guard";
import type {
  ConnectorActionReplyFrame,
  ConnectorActionRequestFrame,
  ConnectorCorpusWriteFrame,
  CorpusRelayResult,
  CorpusWriteActionResult,
  UplinkActionName,
} from "@cairn/contract/fleet";
import { VALID_TOKEN } from "./helpers.mts";
import { UplinkActionDispatcher } from "../src/connector-uplink/action-dispatcher.ts";
import { sendActionOnLeg } from "../src/connector-uplink/server.ts";
import {
  MachineAuthorityRegistry,
  type AuthorityDispatcherPort,
} from "../src/connector-uplink/machine-authority.ts";
import { CorpusWriteHandler } from "../src/corpus-write/index.ts";

const CANONICAL_NODE_ID = "office-mac";
const OTHER_NODE_ID = "jetliner";
const MEMBER_NODE_ID = "member-writer";
const FRAME_WAIT_MS = 5_000;

// The eleven publisher guard reasons, written out here rather than read from the contract.
const guardRefusals = [
  "no-canonical-config",
  "not-canonical-host",
  "root-is-snapshot",
  "not-authoring-root",
  "snapshot-marker-present",
  "root-unresolvable",
  "authoring-root-unresolvable",
  "destination-is-snapshot",
  "destination-escapes-authoring-root",
  "destination-unresolvable",
  "destination-dangling-symlink",
] as const;

function relayFrame(overrides: Partial<ConnectorCorpusWriteFrame> = {}): ConnectorCorpusWriteFrame {
  return {
    type: "connector.corpus.write",
    operationId: "caller:operation-001",
    requestId: "write-1",
    canonicalNodeId: CANONICAL_NODE_ID,
    payload: {
      kind: "write", relativePath: "_global/personal/cairn/2026-09-23-example-notes.md",
      content: "# Example\n", topics: ["cairn"],
    },
    ...overrides,
  };
}

function world(options: Readonly<{
  callDeadlineMs?: number;
  capabilities?: readonly UplinkActionName[];
  connected?: boolean;
  /** False when the authority never admitted a control leg for the canonical node. */
  authorityAdmitted?: boolean;
  /** False when the dispatcher resolves no control leg at send time. */
  dispatcherLeg?: boolean;
  socketOpen?: boolean;
}> = {}) {
  // Every frame handed to the leg's socket; the real sendActionOnLeg decides whether to pass it on.
  const sentFrames: ConnectorActionRequestFrame[] = [];
  const frameWaiters: Array<() => void> = [];
  const socketOpen = options.socketOpen ?? true;
  const actionLeg = {
    nodeId: CANONICAL_NODE_ID,
    credentialGeneration: 1,
    socket: {
      isOpen: () => socketOpen,
      send: (text: string) => {
        sentFrames.push(JSON.parse(text) as ConnectorActionRequestFrame);
        frameWaiters.splice(0).forEach((wake) => wake());
      },
      close: () => undefined,
      terminate: () => undefined,
      onMessage: () => undefined,
      onClose: () => undefined,
    },
  };
  const dispatcher = new UplinkActionDispatcher({
    resolveControlLeg: () => (options.dispatcherLeg ?? true ? actionLeg : undefined),
    trySend: (_leg, frame) => sendActionOnLeg(actionLeg, frame),
    initialTransitAllowanceMs: 1_000,
    maxPendingActions: 4,
  });
  dispatcher.controlAdmitted(actionLeg, ["corpus.write"]);
  const authority = new MachineAuthorityRegistry({
    dispatcher: dispatcher as unknown as AuthorityDispatcherPort,
    sendOnControlLeg: () => true,
  });
  if (options.authorityAdmitted ?? true) {
    const authorityLeg = {};
    authority.controlAdmitted(CANONICAL_NODE_ID, authorityLeg);
    authority.fenceAcknowledged(CANONICAL_NODE_ID, authorityLeg, {
      type: "connector.fence.ack",
      fence: authority.inspect(CANONICAL_NODE_ID).fence,
      legId: "leg-1",
      daemonGeneration: 1,
    });
  }
  const handler = new CorpusWriteHandler({
    authority,
    canonicalNodeId: CANONICAL_NODE_ID,
    capabilitiesFor: () => options.capabilities ?? ["corpus.write"],
    isConnectedFor: (nodeId) => nodeId === CANONICAL_NODE_ID && (options.connected ?? true),
    callDeadlineMs: options.callDeadlineMs ?? 5_000,
  });

  const nextFrame = async (): Promise<ConnectorActionRequestFrame> => {
    const deadline = Date.now() + FRAME_WAIT_MS;
    while (sentFrames.length === 0) {
      if (Date.now() > deadline) {
        throw new Error("no corpus.write frame was sent before the deadline");
      }
      await new Promise<void>((wake) => {
        frameWaiters.push(wake);
        setTimeout(wake, 50);
      });
    }
    const frame = sentFrames[0];
    if (frame === undefined) {
      throw new Error("expected a sent frame");
    }
    return frame;
  };

  const reply = (frame: ConnectorActionRequestFrame, replyFrame: Partial<ConnectorActionReplyFrame>) => {
    dispatcher.replyReceived(actionLeg, {
      type: "connector.action.reply",
      requestId: frame.requestId,
      action: "corpus.write",
      ...replyFrame,
    } as ConnectorActionReplyFrame);
  };

  const answer = async (
    message: ConnectorCorpusWriteFrame,
    result: CorpusWriteActionResult,
  ): Promise<CorpusRelayResult> => {
    const pending = handler.relay(MEMBER_NODE_ID, message);
    reply(await nextFrame(), { outcome: "ok", result });
    return pending;
  };

  const legDropped = () => dispatcher.legGone(actionLeg, "leg-closed");

  return { answer, handler, legDropped, nextFrame, reply, sentFrames };
}

function errorOf(result: CorpusRelayResult): Extract<CorpusRelayResult, { outcome: "error" }> {
  assert.equal(result.outcome, "error", JSON.stringify(result));
  if (result.outcome !== "error") throw new Error("expected an error");
  return result;
}

const writtenFacts = {
  kind: "write",
  stagedRelativePath: "_inbox/_global/personal/cairn/2026-09-23-example-notes.md",
  promotesTo: "_global/personal/cairn/2026-09-23-example-notes.md",
  bytesWritten: 180,
  contentSha256: "a".repeat(64),
  writeResult: {},
  updateResult: null,
  handoffResult: null,
} as const;

void test("a relayed write reaches the canonical connector once and returns the written facts", async () => {
  const { answer, sentFrames } = world();
  const response = await answer(relayFrame(), { outcome: "written", written: writtenFacts });
  assert.deepEqual(response, { outcome: "written", written: writtenFacts });
  assert.equal(sentFrames.length, 1);
  assert.equal(sentFrames[0]?.nodeId, CANONICAL_NODE_ID);
});

for (const outcome of ["operation-conflict", "operation-capacity-exhausted", "delivery-unconfirmed"] as const) {
  void test(`operation handler: ${outcome} reaches the member`, async () => {
    const target = world();
    const operationId = "caller:operation-001";
    const message = { ...relayFrame(), operationId };
    const pending = target.handler.relay(MEMBER_NODE_ID, message);
    const frame = await target.nextFrame();
    target.reply(frame, { outcome: "ok", result: { outcome, operationId, detail: "Check the document before repeating the change." } });
    const reply = errorOf(await pending);
    assert.equal(reply.code, outcome);
    assert.equal(frame.payload.operationId, operationId);
  });
}

void test("the forwarded payload carries the admitted member and its source stamp", async () => {
  const { answer, sentFrames } = world();
  await answer(relayFrame(), { outcome: "written", written: writtenFacts });
  assert.deepEqual(sentFrames[0]?.payload, {
    operationId: "caller:operation-001",
    kind: "write",
    relativePath: "_global/personal/cairn/2026-09-23-example-notes.md",
    content: "# Example\n",
    source: `cairn-plane:node:${MEMBER_NODE_ID}`,
    memberNodeId: MEMBER_NODE_ID,
    topics: ["cairn"],
  });
});

void test("a write aimed at a node that is not canonical is refused typed and nothing is sent", async () => {
  const { handler, sentFrames } = world();
  const response = errorOf(await handler.relay(MEMBER_NODE_ID, relayFrame({ canonicalNodeId: OTHER_NODE_ID })));
  assert.equal(response.code, "not-canonical-machine");
  assert.match(response.message, new RegExp(CANONICAL_NODE_ID, "u"));
  assert.deepEqual(sentFrames, []);
});

function assertCanonicalUnreachable(response: CorpusRelayResult, sentFrames: readonly ConnectorActionRequestFrame[]) {
  const refusal = errorOf(response);
  assert.equal(refusal.code, "canonical-unreachable");
  assert.equal(
    refusal.message,
    `The canonical corpus machine ${CANONICAL_NODE_ID} could not be sent this write (no open control connection), so nothing was written. Retry once its connector is connected; if it stays unreachable, the fleet screen shows why.`,
  );
  assert.equal(sentFrames.length, 0, "no corpus.write frame may reach any leg");
}

void test("a canonical node with no admitted control leg is canonical-unreachable and nothing is sent", async () => {
  const { handler, sentFrames } = world({ connected: false });
  assertCanonicalUnreachable(await handler.relay(MEMBER_NODE_ID, relayFrame()), sentFrames);
});

void test("a leg that drops after the frame is sent stays delivery-unconfirmed, never canonical-unreachable", async () => {
  const { handler, legDropped, nextFrame, sentFrames } = world();
  const pending = handler.relay(MEMBER_NODE_ID, relayFrame());
  await nextFrame();
  legDropped();
  assert.equal(errorOf(await pending).code, "delivery-unconfirmed");
  assert.equal(sentFrames.length, 1);
});

void test("a canonical connector that does not offer corpus.write is not-implemented", async () => {
  const { handler, sentFrames } = world({ capabilities: ["pane.read"] });
  assert.equal(errorOf(await handler.relay(MEMBER_NODE_ID, relayFrame())).code, "not-implemented");
  assert.deepEqual(sentFrames, []);
});

void test("each of the eleven guard refusals crosses as corpus-write-refused with its reason", async () => {
  for (const refusal of guardRefusals) {
    const { answer } = world();
    const response = errorOf(await answer(relayFrame(), { outcome: "guard-refused", refusal }));
    assert.equal(response.code, "corpus-write-refused", refusal);
    assert.equal(response.corpusWriteRefusal, refusal);
  }
});

void test("a publisher rejection crosses as validation-failed with its code and text verbatim", async () => {
  const { answer } = world();
  const response = errorOf(await answer(relayFrame(), {
    outcome: "publisher-rejected",
    code: "UNKNOWN_TOPIC",
    message: "unknown topic slug(s): no-such-topic.",
  }));
  assert.equal(response.code, "validation-failed");
  assert.equal(response.message, "UNKNOWN_TOPIC: unknown topic slug(s): no-such-topic.");
  assert.equal(response.corpusWriteRefusal, undefined);
});
void test("a deadline refusal crosses as a definite validation-failed that says a new operation ID is safe", async () => {
  const { answer } = world();
  const response = errorOf(await answer(relayFrame(), {
    outcome: "publisher-rejected",
    code: "DEADLINE_EXCEEDED",
    message: "the write deadline passed before INDEX was repointed.",
  }));
  assert.equal(response.code, "validation-failed");
  assert.equal(response.message, "DEADLINE_EXCEEDED: the write deadline passed before INDEX was repointed. Nothing was published. A new operation ID is safe.");
});
const PUBLISHER_BUNDLE = fileURLToPath(new URL("../../mcp/dist/server.mjs", import.meta.url));

/** Keep the real publisher inside temporary homes and a local canonical config. */
function publisherSandbox() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "cairn-sidecar-publisher-")));
  const authoringRoot = join(base, "authoring");
  const home = join(base, "home");
  const xdgConfigHome = join(base, "xdg");
  const localNodeId = shortHostname();
  mkdirSync(home, { recursive: true });
  mkdirSync(join(authoringRoot, "_topics"), { recursive: true });
  mkdirSync(join(authoringRoot, "_global", "personal", "cairn"), { recursive: true });
  mkdirSync(join(base, "corpus-home", "snapshots"), { recursive: true });
  mkdirSync(join(xdgConfigHome, "cairn"), { recursive: true });
  const configPath = join(base, "corpus-config.json");
  writeFileSync(configPath, JSON.stringify({
    corpusHome: join(base, "corpus-home"),
    remoteUrl: pathToFileURL(join(base, "remote")).href,
    fetchIntervalMinutes: 5,
    freshnessWindowMinutes: 60,
    canonical: { host: localNodeId, authoringRoot },
  }));
  const cairnConfigPath = join(xdgConfigHome, "cairn", "config.json");
  const localCairnConfigInput = {
    sidecar: {
      bindHost: "127.0.0.1",
      port: 8420,
      helloTimeoutMilliseconds: 5_000,
      allowedOrigins: ["https://127.0.0.1"],
      authToken: VALID_TOKEN,
    },
    daemon: { baseUrl: "http://127.0.0.1:4000", stateFeedUrl: "unix:///daemon-socket", nodeId: localNodeId },
    lease: { ttlMilliseconds: 30_000 },
    attach: {
      maxQueueBytes: 262_144,
      stalledSendTimeoutMilliseconds: 15_000,
      maxFrameRingBytes: 524_288,
      rebaselineTimeoutMilliseconds: 5_000,
    },
    input: {
      daemonCallDeadlineMilliseconds: 2_000,
      maxReplyFrameBytes: 1_048_576,
      deliveryTimeoutMilliseconds: 30_000,
      pollIntervalMilliseconds: 250,
      observationLines: 40,
    },
    spawn: { startTimeoutMilliseconds: 60_000, readinessTimeoutMilliseconds: 30_000, daemonCallTimeoutMilliseconds: 10_000 },
    kill: { deadlineMilliseconds: 10_000, daemonCallTimeoutMilliseconds: 5_000 },
    feed: { heartbeatSilenceMilliseconds: 15_000, heartbeatIntervalMilliseconds: 5_000, reconnectAttempts: 3 },
    corpus: { writeTimeoutMilliseconds: 2_000, canonicalNodeId: localNodeId },
    paths: { sessionRoot: join(base, "sessions"), corpusRoot: join(base, "corpus-home") },
    tunnel: { name: "cairn" },
  };
  configSchema.parse(localCairnConfigInput);
  writeFileSync(cairnConfigPath, JSON.stringify(localCairnConfigInput));
  return {
    authoringRoot,
    publisher: new McpStdioCorpusPublisher(
      { nodePath: process.execPath, serverPath: PUBLISHER_BUNDLE },
      {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        XDG_CONFIG_HOME: xdgConfigHome,
        AIDB_ROOT: authoringRoot,
        AIDB_CORPUS_CONFIG: configPath,
      },
      (kill) => kill(),
    ),
    remove: () => rmSync(base, { recursive: true, force: true }),
  };
}

void test("a relayed member write passes the real publisher's source check and stages", async () => {
  const sandbox = publisherSandbox();
  try {
    // A real publisher child under a loaded machine took 13 s; the default deadline would call it unknown.
    const { handler, nextFrame, reply } = world({ callDeadlineMs: 120_000 });
    const untopicked = relayFrame({
      payload: { kind: "write", relativePath: writtenFacts.promotesTo, content: "# Example\n\n## Summary\n\nStaged by a member.\n" },
    });
    const pending = handler.relay(MEMBER_NODE_ID, untopicked);
    const frame = await nextFrame();
    const publishDeadlineMs = 60_000;
    const result = await sandbox.publisher.publish(
      frame.payload as Parameters<typeof sandbox.publisher.publish>[0],
      AbortSignal.timeout(publishDeadlineMs),
      publishDeadlineMs,
    );
    reply(frame, { outcome: "ok", result });
    const response = await pending;
    assert.equal(response.outcome, "written", JSON.stringify(response));
    const staged = readFileSync(join(sandbox.authoringRoot, writtenFacts.stagedRelativePath), "utf8");
    assert.match(staged, /^source: cairn-plane:node:member-writer$/mu);
  } finally {
    sandbox.remove();
  }
});
