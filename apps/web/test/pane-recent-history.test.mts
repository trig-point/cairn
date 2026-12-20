import assert from "node:assert/strict";
import test from "node:test";

import type { ServerMessage } from "@cairn/contract";

import {
  PaneRecentStore,
  recentRowsFromText,
  type PaneRecentState,
} from "../src/features/recent-history/state.ts";
import {
  EARLIER_ROWS_UNAVAILABLE,
  OLDER_ROWS_NOT_SHOWN,
  ROWS_MAY_BE_MISSING,
  historyFromRead,
  rowsAboveScreen,
  scrollbackLines,
  type HeldHistory,
} from "../src/features/terminal/scrollback.ts";
import { createLiveFleetSocketBridge } from "../src/features/transport/useLiveFleetSource.ts";
import { LiveFleetSource } from "../src/shared/fleet/liveSource.ts";

const nodeId = "office-mac";
const paneId = "w1:p2";

// A pane that printed 1 to 4,053 in a 40-row screen: the daemon returns its newest 1,000 rows.
const printedRows = [...Array(4_053).keys()].map((rowIndex) => String(rowIndex + 1));
const recentAnswerRows = [...printedRows.slice(-999), "$ "];
const visibleScreenRows = recentAnswerRows.slice(-40);

interface BridgeFixture {
  readonly bridge: ReturnType<typeof createLiveFleetSocketBridge>;
  readonly sentPayloads: string[];
  readonly store: PaneRecentStore;
  deliver(message: ServerMessage): void;
}

function createBridgeFixture(socket: "accepts" | "not-ready" | "throws" = "accepts"): BridgeFixture {
  const sentPayloads: string[] = [];
  const store = new PaneRecentStore();
  const bridge = createLiveFleetSocketBridge(
    new LiveFleetSource(),
    {
      sendRef: {
        current: (payload: string): boolean => {
          if (socket === "throws") {
            throw new Error("socket closed under the send");
          }
          sentPayloads.push(payload);
          return socket === "accepts";
        },
      },
      closeForReconnectRef: { current: (): void => undefined },
    },
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    store,
  );
  return {
    bridge,
    sentPayloads,
    store,
    deliver: (message) => {
      bridge.callbacks.onMessage(new MessageEvent("message", { data: JSON.stringify(message) }));
    },
  };
}

function requestIdOf(payload: string | undefined): string {
  const message = JSON.parse(payload ?? "null") as { requestId?: unknown };
  assert.equal(typeof message.requestId, "string");
  return message.requestId as string;
}

function heldOf(state: PaneRecentState | undefined): HeldHistory {
  assert.ok(state !== undefined, "the store kept no state for the pane");
  const held = historyFromRead(state);
  assert.ok(held !== undefined, "a settled read gave the scrollback nothing");
  return held;
}

const escapeCharacter = String.fromCharCode(27);

// The headline is drawn dim; its two style sequences are kept out of the comparison.
function plainLines(lines: readonly string[]): string[] {
  return lines.map((line) => line.replaceAll(`${escapeCharacter}[2m`, "").replaceAll(`${escapeCharacter}[0m`, ""));
}


void test("a pane read past its screen puts the rows above the screen into the scrollback, oldest first", () => {
  const fixture = createBridgeFixture();
  fixture.bridge.readPaneRecent(nodeId, paneId);

  const sent = JSON.parse(fixture.sentPayloads[0] ?? "null") as Record<string, unknown>;
  assert.deepEqual({ ...sent, requestId: "checked" }, {
    type: "pane.recent.read",
    requestId: "checked",
    nodeId,
    paneId,
  });
  fixture.deliver({
    type: "pane.recent",
    requestId: requestIdOf(fixture.sentPayloads[0]),
    nodeId,
    paneId,
    text: recentAnswerRows.join("\r\n"),
    truncated: true,
    coverage: "limit-reached",
  });

  const held = heldOf(fixture.store.get(nodeId, paneId));
  assert.equal(held.headline, OLDER_ROWS_NOT_SHOWN);
  const lines = plainLines(scrollbackLines(held, visibleScreenRows));
  assert.equal(lines[0], "", "the line under the coverage label is not left blank");
  assert.equal(lines[1], "3055");
  assert.equal(lines.at(-1), recentAnswerRows.at(-41));
  assert.equal(lines.length, 1 + 1_000 - 40, "rows on the screen were also written above it");
});

void test("each coverage gives the scrollback only the line the machine proved", () => {
  const rows = ["row 1", "row 2"];
  assert.deepEqual(historyFromRead({ kind: "rows", rows, truncated: false, coverage: "complete" }), { rows, headline: undefined });
  assert.deepEqual(historyFromRead({ kind: "rows", rows, truncated: true, coverage: "limit-reached" }), { rows, headline: OLDER_ROWS_NOT_SHOWN });
  assert.deepEqual(historyFromRead({ kind: "rows", rows, truncated: true, coverage: "unconfirmed" }), { rows, headline: OLDER_ROWS_NOT_SHOWN });
  assert.deepEqual(historyFromRead({ kind: "rows", rows, truncated: false, coverage: "screen-only" }), { rows, headline: EARLIER_ROWS_UNAVAILABLE });
  // A connector that predates coverage has only the flag, which never proves older rows exist.
  assert.deepEqual(historyFromRead({ kind: "rows", rows, truncated: true }), { rows, headline: OLDER_ROWS_NOT_SHOWN });
  assert.deepEqual(historyFromRead({ kind: "rows", rows, truncated: false }), { rows, headline: undefined });
  assert.equal(historyFromRead({ kind: "pending" }), undefined);
});

void test("a refused read says earlier rows are unavailable, never an empty history", () => {
  const fixture = createBridgeFixture();
  fixture.bridge.readPaneRecent(nodeId, paneId);
  const reason = `Recent rows of pane ${paneId} on node ${nodeId} cannot be read: the machine does not support pane.read`;
  fixture.deliver({
    type: "error",
    requestId: requestIdOf(fixture.sentPayloads[0]),
    code: "not-implemented",
    message: reason,
  });

  const state = fixture.store.get(nodeId, paneId);
  assert.deepEqual(state, { kind: "refused", code: "not-implemented", message: reason });
  assert.equal(heldOf(state).headline, EARLIER_ROWS_UNAVAILABLE);
  assert.deepEqual(scrollbackLines(heldOf(state), visibleScreenRows), [""], "no blank line is left for the label to sit over");
});

void test("a connection that closes before the answer leaves the read as no answer, and a late reply cannot fill it", () => {
  const fixture = createBridgeFixture();
  fixture.bridge.readPaneRecent(nodeId, paneId);
  const requestId = requestIdOf(fixture.sentPayloads[0]);
  fixture.bridge.callbacks.onClose({} as CloseEvent);
  assert.equal(fixture.store.get(nodeId, paneId)?.kind, "no-answer");
  assert.deepEqual(heldOf(fixture.store.get(nodeId, paneId)), { rows: [], headline: EARLIER_ROWS_UNAVAILABLE });

  fixture.deliver({ type: "pane.recent", requestId, nodeId, paneId, text: "late", truncated: false });
  assert.equal(fixture.store.get(nodeId, paneId)?.kind, "no-answer");
});

void test("only the newest read of a pane can settle it, and an answer naming another pane is refused", () => {
  const store = new PaneRecentStore();
  store.begin("read-1", nodeId, paneId);
  store.begin("read-2", nodeId, paneId);
  assert.equal(store.receive({ type: "pane.recent", requestId: "read-1", nodeId, paneId, text: "old", truncated: false }), false);
  assert.equal(store.get(nodeId, paneId)?.kind, "pending");

  assert.equal(store.receive({ type: "pane.recent", requestId: "read-2", nodeId, paneId: "w9:p9", text: "other", truncated: false }), true);
  const state = store.get(nodeId, paneId);
  assert.equal(state?.kind, "refused");
  assert.equal(state?.kind === "refused" ? state.code : null, "wrong-pane");
});

void test("the seam drops the rows that are still on the screen, however far the screen has moved", () => {
  const history = ["a", "b", "c", "d", "e", "f"];
  assert.deepEqual(rowsAboveScreen(history, ["d", "e", "f"]), { rows: ["a", "b", "c"], seamFound: true });
  // Two rows printed since the read: the screen now starts at the read's last screen row.
  assert.deepEqual(rowsAboveScreen(history, ["f", "g", "h"]), { rows: ["a", "b", "c", "d", "e"], seamFound: true });
  // A screen that holds fewer rows than it has room for still matches its own top.
  assert.deepEqual(rowsAboveScreen(["a", "b", "$ "], ["a", "b", "$", "", ""]), { rows: [], seamFound: true });
});

void test("the seam holds when an agent's footer redraws in place", () => {
  const history = ["older", "reply 1", "reply 2", "reply 3", "─────", "> ", "esc to interrupt"];
  const screen = ["reply 1", "reply 2", "reply 3", "─────", "> ", "working (3s)"];
  assert.deepEqual(rowsAboveScreen(history, screen), { rows: ["older"], seamFound: true });
});

void test("rows that no longer meet the screen are kept and marked as possibly missing rows between", () => {
  const held: HeldHistory = { rows: ["a", "b", "c"], headline: undefined };
  assert.deepEqual(rowsAboveScreen(held.rows, ["x", "y", "z"]), { rows: ["a", "b", "c"], seamFound: false });
  assert.deepEqual(plainLines(scrollbackLines(held, ["x", "y", "z"])), ["a", "b", "c", ROWS_MAY_BE_MISSING]);
});

void test("recent text becomes display rows with drawing sequences removed", () => {
  assert.deepEqual(recentRowsFromText(""), []);
  assert.deepEqual(recentRowsFromText("one\r\ntwo\r\n"), ["one", "two"]);
  assert.deepEqual(recentRowsFromText("one\r\n\r\nthree"), ["one", "", "three"]);
  assert.deepEqual(
    recentRowsFromText("\u001b[1;32mgreen\u001b[0m\r\n\u001b]0;title\u0007after\r\n\u001b(Bline\u001b[K"),
    ["green", "after", "line"],
  );
  assert.deepEqual(recentRowsFromText("tab\there"), ["tab\there"]);
});
