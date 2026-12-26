/**
 * CAI-2205: a transcript read writes nothing, so a fence raised while one is in flight neither
 * refuses it nor waits for it. A daemon write below the raise is still refused, and a read is still
 * refused when the daemon incarnation it was dispatched under goes away.
 *
 * The rig wires the real `ActionExecutor` to a real `ConnectorFence`. The transcript reader holds
 * its page until the test releases it, so every read is in flight when the raise arrives.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { DaemonRequestOptions } from "@cairn/herdr-client";
import {
  parseConnectorFrame,
  type ConnectorActionReplyFrame,
  type ConnectorActionRequestFrame,
} from "@cairn/contract/fleet";
import { ActionExecutor, type ActionControlLink } from "../src/actions/executor.ts";
import { ConnectorFence } from "../src/actions/fence.ts";
import {
  TranscriptReaderRegistry,
  type TranscriptItemOutput,
  type TranscriptReader,
  type TranscriptReaderPage,
} from "../src/transcript/registry.ts";
import { outputSliceOf } from "../src/transcript/indexed-paging.ts";
import type { MaskedText } from "../src/transcript/mask.ts";
import { agentItem } from "./support/transcript-fixtures.mts";

const NODE_ID = "node-fence-raise";
const ACKNOWLEDGED_FENCE = 4;
const DAEMON_GENERATION = 3;
const HELD_PAGE: TranscriptReaderPage = {
  entries: [{ item: agentItem("item-held", "a page read across a raise"), resumeCursor: "after-held" }],
  cursor: "after-held",
  reachedEnd: true,
};
const HELD_OUTPUT_TEXT = "tool output read across a raise";
const HELD_SCREEN_TEXT = "screen read across a raise";

type Release = () => void;

/** A reader whose every page and item read waits for the test to release it. */
class HeldReader implements TranscriptReader {
  public readonly held: Release[] = [];

  public read(): Promise<TranscriptReaderPage> {
    return new Promise((resolve) => {
      this.held.push(() => resolve(HELD_PAGE));
    });
  }

  public readItem(): Promise<TranscriptItemOutput> {
    return new Promise((resolve) => {
      this.held.push(() => resolve(outputSliceOf(HELD_OUTPUT_TEXT as MaskedText, 0, HELD_OUTPUT_TEXT.length)));
    });
  }

  public releaseAll(): void {
    for (const release of this.held.splice(0)) {
      release();
    }
  }
}

type Rig = Readonly<{
  fence: ConnectorFence;
  reader: HeldReader;
  replies: ConnectorActionReplyFrame[];
  acknowledgements: number[];
  daemonWrites: string[];
  diagnostics: string[];
  receive(request: ConnectorActionRequestFrame): void;
  raise(fence: number): void;
  releaseDaemon(): void;
}>;

function buildRig(): Rig {
  const replies: ConnectorActionReplyFrame[] = [];
  const acknowledgements: number[] = [];
  const daemonWrites: string[] = [];
  const diagnostics: string[] = [];
  const heldDaemonCalls: Release[] = [];
  const link: ActionControlLink = {
    send: (text) => {
      const frame = parseConnectorFrame(text);
      if (frame.type === "connector.action.reply") {
        replies.push(frame);
      }
    },
  };
  // The daemon admits at the moment of the write, as the real client does, and each call waits for
  // the test first, so a write sent before a raise is still unissued when the raise arrives.
  const client = {
    request: async (
      _nodeId: string,
      method: string,
      _params: Readonly<Record<string, unknown>>,
      expectedResultType: string,
      options?: DaemonRequestOptions,
    ): Promise<Readonly<Record<string, unknown>>> => {
      await new Promise<void>((resolve) => {
        heldDaemonCalls.push(resolve);
      });
      const verdict = options?.admission?.admit();
      if (verdict !== undefined && verdict.kind !== "ok") {
        throw new Error(`the daemon write was not admitted: ${verdict.kind}`);
      }
      options?.onAdmitted?.(DAEMON_GENERATION);
      daemonWrites.push(method);
      return method === "pane.read"
        ? { type: expectedResultType, read: { text: HELD_SCREEN_TEXT, truncated: false } }
        : { type: expectedResultType };
    },
  };
  const reader = new HeldReader();
  const executor = new ActionExecutor({
    nodeId: NODE_ID,
    client,
    maxBudgetMilliseconds: 60_000,
    maxOutstandingActions: 8,
    isCurrentLink: (candidate) => candidate === link,
    transcripts: {
      registry: new TranscriptReaderRegistry({ claude: reader }),
      inlineClipBytes: 256,
      replyFrameBytes: 4_096,
    },
    controlBufferedBytes: () => 0,
    onDiagnostic: (message) => diagnostics.push(message),
  });
  const fence = new ConnectorFence({
    outstanding: executor.fenceOutstandingSet,
    currentLink: () => link,
    sendAck: (frame) => {
      acknowledgements.push(frame.fence);
      return true;
    },
    legId: () => "leg-fence-raise",
  });
  executor.setFence(fence);
  fence.daemonGenerationChanged(DAEMON_GENERATION);
  fence.fenceReceived(link, { type: "connector.fence", nodeId: NODE_ID, fence: ACKNOWLEDGED_FENCE });
  assert.equal(fence.highestAcknowledgedFence, ACKNOWLEDGED_FENCE, "the rig starts acknowledged");
  acknowledgements.length = 0;
  return {
    fence,
    reader,
    replies,
    acknowledgements,
    daemonWrites,
    diagnostics,
    receive: (request) => executor.receive(request, link),
    raise: (value) => fence.fenceReceived(link, { type: "connector.fence", nodeId: NODE_ID, fence: value }),
    releaseDaemon: () => {
      for (const release of heldDaemonCalls.splice(0)) {
        release();
      }
    },
  };
}

function frame(
  requestId: string,
  action: "transcript.read" | "transcript.item.read" | "pane.keys" | "pane.read",
): ConnectorActionRequestFrame {
  const common = {
    type: "connector.action.request" as const,
    requestId,
    nodeId: NODE_ID,
    budgetMs: 30_000,
    fence: ACKNOWLEDGED_FENCE,
    daemonGeneration: DAEMON_GENERATION,
  };
  switch (action) {
    case "transcript.read":
      return {
        ...common,
        action,
        payload: { sessionId: "session-held", vendor: "claude", direction: "after", limit: 50 },
      };
    case "transcript.item.read":
      return {
        ...common,
        action,
        // Another session, so it does not queue behind the page read's reply.
        payload: { sessionId: "session-item", vendor: "claude", itemId: "item-held", offset: 0 },
      };
    case "pane.keys":
      return { ...common, action, payload: { paneId: "pane-held", keys: ["Enter"] } };
    case "pane.read":
      return { ...common, action, payload: { paneId: "pane-held", source: "visible", lines: 50 } };
  }
}

async function settleTurns(): Promise<void> {
  for (let turn = 0; turn < 12; turn += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function outcomes(replies: readonly ConnectorActionReplyFrame[]): readonly string[] {
  return replies.map((reply) =>
    reply.outcome === "refused"
      ? `${reply.requestId} refused ${reply.reason.code}`
      : `${reply.requestId} ${reply.outcome}`,
  );
}

void test("a transcript read dispatched before a raise settles with its page after the raise, and the raise is acknowledged without waiting for it", async () => {
  const rig = buildRig();
  rig.receive(frame("page-read", "transcript.read"));
  rig.receive(frame("item-read", "transcript.item.read"));
  await settleTurns();
  assert.equal(rig.reader.held.length, 2, "both reads are in the reader when the fence rises");
  assert.deepEqual(outcomes(rig.replies), [], "nothing has settled before the raise");

  rig.raise(ACKNOWLEDGED_FENCE + 1);
  await settleTurns();
  assert.deepEqual(outcomes(rig.replies), [], "the raise refused no read");
  assert.deepEqual(rig.acknowledgements, [ACKNOWLEDGED_FENCE + 1], "the raise did not wait on the reads");

  rig.reader.releaseAll();
  await settleTurns();
  assert.deepEqual(outcomes(rig.replies).toSorted(), ["item-read ok", "page-read ok"]);
  const page = rig.replies.find((reply) => reply.requestId === "page-read");
  assert.equal(page?.outcome === "ok" && page.action === "transcript.read" && page.result.items[0]?.itemId, "item-held");
  const chunk = rig.replies.find((reply) => reply.requestId === "item-read");
  assert.equal(chunk?.outcome === "ok" && chunk.action === "transcript.item.read" && chunk.result.text, HELD_OUTPUT_TEXT);
});

void test("a daemon write dispatched before a raise is still refused after it, while a read beside it survives", async () => {
  const rig = buildRig();
  rig.receive(frame("page-read", "transcript.read"));
  rig.receive(frame("keys-write", "pane.keys"));
  await settleTurns();

  rig.raise(ACKNOWLEDGED_FENCE + 1);
  rig.releaseDaemon();
  rig.reader.releaseAll();
  await settleTurns();
  assert.deepEqual(outcomes(rig.replies).toSorted(), ["keys-write refused stale-fence", "page-read ok"]);
  assert.deepEqual(rig.daemonWrites, [], "the refused write never reached the daemon");
});

void test("a visible screen read admitted before a raise but not yet written completes after it, and the raise does not wait for it", async () => {
  const rig = buildRig();
  rig.receive(frame("screen-read", "pane.read"));
  await settleTurns();

  rig.raise(ACKNOWLEDGED_FENCE + 1);
  await settleTurns();
  assert.deepEqual(outcomes(rig.replies), [], "the raise refused no screen read");
  assert.deepEqual(rig.acknowledgements, [ACKNOWLEDGED_FENCE + 1], "the raise did not wait on the read");

  rig.releaseDaemon();
  await settleTurns();
  assert.deepEqual(outcomes(rig.replies), ["screen-read ok"]);
  const screen = rig.replies[0];
  assert.equal(screen?.outcome === "ok" && screen.action === "pane.read" && screen.result.text, HELD_SCREEN_TEXT);
  assert.match(rig.diagnostics.join("\n"), /pane\.read settled pane=pane-held source=visible request=screen-read outcome=ok /u);
});

void test("a visible read's settlement line carries no text from a pane id that would forge a second line", async () => {
  const rig = buildRig();
  const read = frame("forged-read", "pane.read");
  rig.receive({ ...read, payload: { ...read.payload, paneId: "pane\n2026-11-19T00:00:00.000Z forged" } } as ConnectorActionRequestFrame);
  await settleTurns();
  rig.releaseDaemon();
  await settleTurns();
  assert.match(rig.diagnostics.join("\n"), /pane\.read settled pane=invalid source=visible request=forged-read /u);
  assert.equal(rig.diagnostics.some((line) => line.includes("forged ")), false);
});

void test("a transcript read in flight is still refused when the daemon incarnation changes", async () => {
  const rig = buildRig();
  rig.receive(frame("page-read", "transcript.read"));
  await settleTurns();

  rig.fence.daemonGenerationChanged(DAEMON_GENERATION + 1);
  await settleTurns();
  assert.deepEqual(outcomes(rig.replies), ["page-read refused stale-daemon-generation"]);
});
