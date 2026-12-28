import assert from "node:assert/strict";
import test from "node:test";

import type { ClientMessage } from "@cairn/contract";
import { createPaneTerminalController } from "../src/features/terminal/controller.ts";
import {
  SEND_FAILURE_NOTES,
  paneSizeEvent,
  paneLeaseChangedEvent,
  type PaneLeaseReading,
} from "../src/features/terminal/state-machine.ts";

const paneConfig = {
  nodeId: "jetliner",
  sessionId: "session-1",
  paneId: "w1D:p1",
} as const;

function snapshotEvent(requestId: string) {
  return {
    type: "server-message" as const,
    message: {
      type: "pane.snapshot" as const,
      full: true as const,
      geometry: { width: 80, height: 24 },
      epochReason: "resubscribe" as const,
      requestId,
      paneId: paneConfig.paneId,
      epoch: 1,
      sequence: 0,
      truncated: false,
      data: Buffer.from("snapshot").toString("base64"),
    },
  };
}

/**
 * Drives the same path the pane hook drives: the page's lease reading through
 * `paneLeaseChangedEvent`, then the real controller, whose send is the socket write.
 */
function drive(leaseReading: PaneLeaseReading | undefined, fittedWidth: number) {
  const sent: ClientMessage[] = [];
  const controller = createPaneTerminalController({
    ...paneConfig,
    send: (message) => {
      sent.push(message);
      return true;
    },
    closeForReconnect: () => undefined,
    writeFrame: () => undefined,
    resetTerminal: () => undefined,
  });
  controller.handle({ type: "socket-status", status: "authenticated" });
  controller.handle(paneLeaseChangedEvent(leaseReading));
  controller.handle({
    type: "browser-resized",
    geometry: { width: fittedWidth, height: 48 },
  });
  const attachRequestId = controller.getState().activeAttachRequestId;
  if (attachRequestId !== undefined) {
    controller.handle(snapshotEvent(attachRequestId));
  }
  return { controller, sent };
}

function resizes(sent: readonly ClientMessage[]) {
  return sent.filter((message) => message.type === "pane.resize");
}

void test("a page holding the lease drives exactly one pane.resize at the fitted size", () => {
  const { sent } = drive({ kind: "yours", epoch: 9 }, 180);
  const resizeMessages = resizes(sent);
  assert.equal(resizeMessages.length, 1, "one resize reaches the socket, not none and not two");
  const message = resizeMessages[0];
  assert.equal(message?.type, "pane.resize");
  if (message?.type !== "pane.resize") {
    throw new Error("expected a pane.resize message");
  }
  assert.deepEqual(message.geometry, { width: 180, height: 48 });
  assert.ok("paneId" in message);
  assert.equal(message.epoch, 9);
  assert.equal(message.paneId, paneConfig.paneId);
});

void test("a page that does not hold the lease drives no pane.resize at all", () => {
  const { sent } = drive({ kind: "held-by-someone-else", epoch: 9 }, 180);
  assert.deepEqual(resizes(sent), []);
});

void test("a lease granted while the attach is in flight is sent once the pane attaches", () => {
  const sent: ClientMessage[] = [];
  const controller = createPaneTerminalController({
    ...paneConfig,
    send: (message) => {
      sent.push(message);
      return true;
    },
    closeForReconnect: () => undefined,
    writeFrame: () => undefined,
    resetTerminal: () => undefined,
  });
  controller.handle({ type: "socket-status", status: "authenticated" });
  controller.handle({ type: "browser-resized", geometry: { width: 150, height: 44 } });
  const attachRequestId = controller.getState().activeAttachRequestId;
  assert.notEqual(attachRequestId, undefined, "the attach is in flight");

  // The grant lands before the snapshot, so there is no attached pane to resize yet.
  controller.handle(paneLeaseChangedEvent({ kind: "yours", epoch: 4 }));
  assert.deepEqual(resizes(sent), [], "nothing goes out while the attach is still in flight");

  controller.handle(snapshotEvent(attachRequestId!));
  const resizeMessages = resizes(sent);
  assert.equal(resizeMessages.length, 1, "the remembered grant is sent on the attach");
  if (resizeMessages[0]?.type !== "pane.resize") {
    throw new Error("expected a pane.resize message");
  }
  assert.deepEqual(resizeMessages[0].geometry, { width: 150, height: 44 });
});

void test("a second pane at the same fitted size is resized too", () => {
  const sent: ClientMessage[] = [];
  const controller = createPaneTerminalController({
    ...paneConfig,
    send: (message) => {
      sent.push(message);
      return true;
    },
    closeForReconnect: () => undefined,
    writeFrame: () => undefined,
    resetTerminal: () => undefined,
  });
  controller.handle({ type: "socket-status", status: "authenticated" });
  controller.handle(paneLeaseChangedEvent({ kind: "yours", epoch: 2 }));
  controller.handle({ type: "browser-resized", geometry: { width: 170, height: 46 } });
  const firstAttach = controller.getState().activeAttachRequestId;
  controller.handle(snapshotEvent(firstAttach!));
  assert.equal(resizes(sent).length, 1, "the first pane is resized");

  // The viewport never changes, so only a cleared per-pane memory makes the second pane resize.
  controller.handle({
    type: "config-changed",
    config: { nodeId: paneConfig.nodeId, sessionId: paneConfig.sessionId, paneId: "w1D:p2" },
  });
  controller.handle(paneLeaseChangedEvent({ kind: "yours", epoch: 2 }));
  const secondAttach = controller.getState().activeAttachRequestId;
  controller.handle({
    ...snapshotEvent(secondAttach!),
    message: { ...snapshotEvent(secondAttach!).message, paneId: "w1D:p2" },
  });
  const secondResizes = resizes(sent).filter((message) =>
    message.type === "pane.resize" && "paneId" in message && message.paneId === "w1D:p2");
  assert.equal(secondResizes.length, 1, "the second pane is resized at the same viewport size");
});

void test("a failed resize send is resent on the next fit rather than swallowed", () => {
  const sent: ClientMessage[] = [];
  let resizeSendsFail = true;
  const controller = createPaneTerminalController({
    ...paneConfig,
    send: (message) => {
      if (message.type === "pane.resize" && resizeSendsFail) {
        return false;
      }
      sent.push(message);
      return true;
    },
    closeForReconnect: () => undefined,
    writeFrame: () => undefined,
    resetTerminal: () => undefined,
  });
  controller.handle({ type: "socket-status", status: "authenticated" });
  controller.handle(paneLeaseChangedEvent({ kind: "yours", epoch: 3 }));
  controller.handle({ type: "browser-resized", geometry: { width: 160, height: 45 } });
  const attachRequestId = controller.getState().activeAttachRequestId;
  controller.handle(snapshotEvent(attachRequestId!));
  assert.deepEqual(resizes(sent), [], "every resize so far was refused by the socket");
  assert.equal(controller.getState().note, "resize-send-failed");
  assert.equal(
    controller.getState().sentResizeGeometry,
    undefined,
    "a refused send must not be remembered as sent",
  );

  // The socket recovers and the pane reattaches at the SAME fitted size. That is what makes this
  // bind on the clear: a retained sentResizeGeometry would match this geometry and send nothing.
  resizeSendsFail = false;
  controller.handle({ type: "socket-status", status: "connecting" });
  controller.handle({ type: "socket-status", status: "authenticated" });
  const nextAttach = controller.getState().activeAttachRequestId;
  if (nextAttach !== undefined) {
    controller.handle(snapshotEvent(nextAttach));
  }
  const resent = resizes(sent);
  assert.equal(resent.length, 1, "the reattach resends rather than matching a size never sent");
  if (resent[0]?.type !== "pane.resize") {
    throw new Error("expected a pane.resize message");
  }
  assert.deepEqual(resent[0].geometry, { width: 160, height: 45 });
});

// Stryker generates no mutants inside an as-const object literal, so a wrong row here survives
// every run while the file still reports a score (AGENTS.md, CAI-1611). Each pair is written out
// by hand rather than derived from the table.
void test("the send-failure note table holds exactly these three pairs and nothing else", () => {
  const expectedPairs: readonly (readonly [string, string])[] = [
    ["attach", "attach-send-failed"],
    ["detach", "detach-send-failed"],
    ["resize", "resize-send-failed"],
  ];
  for (const [commandType, note] of expectedPairs) {
    assert.equal(
      (SEND_FAILURE_NOTES as Record<string, string>)[commandType],
      note,
      `${commandType} must map to ${note}`,
    );
  }
  assert.deepEqual(
    Object.keys(SEND_FAILURE_NOTES).sort(),
    expectedPairs.map(([commandType]) => commandType).sort(),
    "the table covers every command type and nothing else",
  );
});

void test("leaving a kept pane for one that is not kept sends no size in the old pane's name", () => {
  const { controller, sent } = drive({ kind: "yours", epoch: 9 }, 180);
  controller.handle(paneSizeEvent(controller.getState(), { ...paneConfig, fixedSize: true }));
  const before = sent.length;
  controller.handle(paneSizeEvent(controller.getState(), { ...paneConfig, paneId: "w1D:p2", sessionId: "session-2", fixedSize: false }));
  assert.deepEqual(resizes(sent.slice(before)), []);
  assert.equal(controller.getState().paneId, "w1D:p2");
  assert.equal(controller.getState().fixedSize, false);
});
