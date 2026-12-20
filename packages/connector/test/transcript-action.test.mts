import assert from "node:assert/strict";
import test from "node:test";
import {
  parseConnectorFrame,
  serializeFrame,
  type ConnectorActionReplyFrame,
  type ConnectorActionRequestFrame,
  type MachineCredential,
} from "@cairn/contract/fleet";
import { ActionExecutor, type ActionControlLink } from "../src/actions/executor.ts";
import { FleetConnector, type FleetConnectorOptions } from "../src/index.ts";
import {
  TranscriptReaderRegistry,
  TranscriptReadRefusal,
  type TranscriptReader,
} from "../src/transcript/registry.ts";
import { fakeObservations } from "./support/fake-observation.mts";
import { fakeSocket } from "./support/fake-socket.mts";
import { agentItem, ListReader } from "./support/transcript-fixtures.mts";

const NODE_ID = "node-a";
const CREDENTIAL: MachineCredential = { nodeId: NODE_ID, secret: "node-a-secret-value-here" };
const INLINE_CLIP_BYTES = 256;
const REPLY_FRAME_BYTES = 1_024;

type RecordingLink = ActionControlLink & { readonly frames: string[] };

function recordingLink(): RecordingLink {
  const frames: string[] = [];
  return { frames, send: (text) => frames.push(text) };
}

function transcriptRequest(
  requestId: string,
  payload: Readonly<Record<string, unknown>>,
): ConnectorActionRequestFrame {
  return {
    type: "connector.action.request",
    requestId,
    nodeId: NODE_ID,
    budgetMs: 5_000,
    fence: 1,
    daemonGeneration: 1,
    action: "transcript.read",
    payload: { sessionId: "session-a", vendor: "claude", direction: "after", limit: 50, ...payload },
  };
}

function executorWith(
  readers: ConstructorParameters<typeof TranscriptReaderRegistry>[0],
  diagnostics: string[] = [],
): ActionExecutor {
  return new ActionExecutor({
    onDiagnostic: (message) => diagnostics.push(message),
    nodeId: NODE_ID,
    client: { request: () => Promise.reject(new Error("a transcript read never asks the daemon")) },
    maxBudgetMilliseconds: 5_000,
    maxOutstandingActions: 4,
    isCurrentLink: () => true,
    transcripts: {
      registry: new TranscriptReaderRegistry(readers),
      inlineClipBytes: INLINE_CLIP_BYTES,
      replyFrameBytes: REPLY_FRAME_BYTES,
    },
    controlBufferedBytes: () => 0,
  });
}

function repliesOn(link: RecordingLink): ConnectorActionReplyFrame[] {
  return link.frames.map((text) => JSON.parse(text) as ConnectorActionReplyFrame);
}

async function replyTo(executor: ActionExecutor, request: ConnectorActionRequestFrame): Promise<ConnectorActionReplyFrame> {
  const link = recordingLink();
  executor.receive(request, link);
  for (let round = 0; round < 20 && link.frames.length === 0; round += 1) {
    await Promise.resolve();
  }
  const reply = repliesOn(link)[0];
  assert.notEqual(reply, undefined, "the executor answered the request");
  return reply as ConnectorActionReplyFrame;
}

void test("a page whose items exceed the reply frame is cut to fit and its cursor resumes at the first item left out", async () => {
  const source = Array.from({ length: 12 }, (_unused, index) => agentItem(`item-${index}`, "x".repeat(200)));
  const executor = executorWith({ claude: new ListReader(source) });
  const reply = await replyTo(executor, transcriptRequest("page-1", {}));
  assert.equal(reply.outcome, "ok");
  if (reply.outcome !== "ok" || reply.action !== "transcript.read") {
    return;
  }
  const shownIds = reply.result.items.map((item) => item.itemId);
  assert.ok(shownIds.length > 0 && shownIds.length < source.length, `cut to ${shownIds.length} of 12`);
  assert.deepEqual(shownIds, source.slice(0, shownIds.length).map((item) => item.itemId));
  assert.ok(Buffer.byteLength(serializeFrame(reply), "utf8") <= REPLY_FRAME_BYTES);
  assert.equal(reply.result.reachedEnd, false);

  const next = await replyTo(executor, transcriptRequest("page-2", { cursor: reply.result.cursor }));
  assert.equal(next.outcome === "ok" && next.action === "transcript.read" && next.result.items[0]?.itemId, `item-${shownIds.length}`);
});

void test("an item larger than the inline limit arrives clipped with its full size stated", async () => {
  const longText = "é".repeat(1_000);
  const executor = executorWith({ claude: new ListReader([agentItem("long", longText)]) });
  const reply = await replyTo(executor, transcriptRequest("clip", {}));
  assert.equal(reply.outcome, "ok");
  if (reply.outcome !== "ok" || reply.action !== "transcript.read") {
    return;
  }
  const item = reply.result.items[0];
  assert.equal(item?.kind, "agent");
  if (item?.kind !== "agent") {
    return;
  }
  assert.deepEqual(item.clip, { clipped: true, shownBytes: INLINE_CLIP_BYTES, totalBytes: 2_000 });
  assert.equal(item.text, "é".repeat(INLINE_CLIP_BYTES / 2));
  assert.equal(reply.result.reachedEnd, true);
});

void test("a vendor with no registered reader is refused by code, and a reader's own refusal keeps its code", async () => {
  const refusing: TranscriptReader = {
    read: () => Promise.reject(new TranscriptReadRefusal("cursor-stale", "the session file was replaced")),
  };
  const executor = executorWith({ claude: refusing });
  const unregistered = await replyTo(executor, transcriptRequest("codex-read", { vendor: "codex" }));
  assert.deepEqual(
    { outcome: unregistered.outcome, reason: unregistered.outcome === "refused" ? unregistered.reason : undefined },
    { outcome: "refused", reason: { code: "vendor-unsupported" } },
  );
  const stale = await replyTo(executor, transcriptRequest("stale-read", {}));
  assert.deepEqual(
    { outcome: stale.outcome, reason: stale.outcome === "refused" ? stale.reason : undefined },
    { outcome: "refused", reason: { code: "cursor-stale" } },
  );
});

function connectorOn(
  socket: ReturnType<typeof fakeSocket>,
  transcript: FleetConnectorOptions["transcript"],
): FleetConnector {
  return new FleetConnector({
    uplinkUrl: "ws://127.0.0.1:1/connector",
    credential: CREDENTIAL,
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
    daemonClient: { request: () => Promise.resolve({ type: "ok" }) },
    ...(transcript === undefined ? {} : { transcript }),
  });
}

function helloCapabilities(sent: readonly string[]): readonly string[] | undefined {
  const hello = parseConnectorFrame(sent[0] ?? "");
  assert.equal(hello.type, "connector.hello");
  return hello.type === "connector.hello" ? hello.capabilities : undefined;
}

void test("the hello omits transcript.read with no reader registered and includes it once one is", () => {
  for (const transcript of [undefined, { readers: {} }]) {
    const socket = fakeSocket();
    const connector = connectorOn(socket, transcript);
    try {
      connector.start();
      socket.open();
      const capabilities = helloCapabilities(socket.sent);
      assert.equal(capabilities?.includes("pane.read"), true);
      assert.equal(capabilities?.includes("transcript.read"), false);
    } finally {
      void connector.stop();
    }
  }
  const socket = fakeSocket();
  const connector = connectorOn(socket, { readers: { codex: new ListReader([]) } });
  try {
    connector.start();
    socket.open();
    const capabilities = helloCapabilities(socket.sent);
    assert.equal(capabilities?.includes("transcript.read"), true);
    assert.equal(capabilities?.includes("transcript.item.read"), false);
  } finally {
    void connector.stop();
  }
});
