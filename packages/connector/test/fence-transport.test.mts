/**
 * The fence's transport answers, against the real ws adapter rather than a fake of it.
 *
 * ws returns silently from `send` on CLOSING and CLOSED, so "it did not throw" is not acceptance.
 * The fence records `acknowledgedGeneration` off the send's answer, so a wrong answer here means the
 * sidecar is believed to know an incarnation it was never told about.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { WebSocket } from "ws";
import { OwnedSocket, webSocketUplink } from "../src/uplink/socket.ts";
import { ConnectorFence } from "../src/actions/fence.ts";

/** A ws in a chosen readyState, built without a peer, which is what the closed states need. */
function socketInState(readyState: number): WebSocket {
  const socket = Object.create(WebSocket.prototype) as WebSocket & {
    _readyState: number;
    sent: string[];
  };
  Object.defineProperty(socket, "readyState", { get: () => readyState });
  socket.sent = [];
  return socket;
}

function ownedAround(socket: WebSocket, onDiagnostic: (message: string) => void): OwnedSocket {
  return new OwnedSocket(webSocketUplink(socket), "test link", {
    closeGraceMs: 10,
    onDiagnostic,
    onLeaked: () => undefined,
  });
}

void test("a CLOSING ws reports refusal rather than acceptance (negative: a send that reports true because ws returned silently)", () => {
  const diagnostics: string[] = [];
  const socket = socketInState(WebSocket.CLOSING);
  let sendCalls = 0;
  Object.defineProperty(socket, "send", { value: () => { sendCalls += 1; } });

  const owned = ownedAround(socket, (message) => diagnostics.push(message));
  assert.equal(owned.sendChecked("{}"), false, "CLOSING is not acceptance");
  assert.equal(sendCalls, 0, "the frame was never handed to a transport that would drop it");
  assert.equal(diagnostics.some((line) => line.includes("not open")), true);
});

void test("a CLOSED ws reports refusal rather than acceptance", () => {
  const socket = socketInState(WebSocket.CLOSED);
  let sendCalls = 0;
  Object.defineProperty(socket, "send", { value: () => { sendCalls += 1; } });

  const owned = ownedAround(socket, () => undefined);
  assert.equal(owned.sendChecked("{}"), false);
  assert.equal(sendCalls, 0);
});

void test("an OPEN ws that throws from send reports refusal, not acceptance", () => {
  const diagnostics: string[] = [];
  const socket = socketInState(WebSocket.OPEN);
  Object.defineProperty(socket, "send", {
    value: () => {
      throw new Error("this socket refuses the frame");
    },
  });

  const owned = ownedAround(socket, (message) => diagnostics.push(message));
  assert.equal(owned.sendChecked("{}"), false, "a throw is not acceptance either");
  assert.equal(diagnostics.some((line) => line.includes("could not send")), true);
});

void test("an OPEN ws that takes the frame reports acceptance", () => {
  const socket = socketInState(WebSocket.OPEN);
  const sent: string[] = [];
  Object.defineProperty(socket, "send", { value: (text: string) => sent.push(text) });

  const owned = ownedAround(socket, () => undefined);
  assert.equal(owned.sendChecked("{\"type\":\"connector.fence.ack\"}"), true);
  assert.deepEqual(sent, ["{\"type\":\"connector.fence.ack\"}"]);
});

void test("a refused acknowledgement is not recorded as delivered, so the next chance re-sends it (negative: a fence that records delivery whatever the transport answered)", () => {
  const acks: Array<{ fence: number; daemonGeneration: number }> = [];
  let transportAccepts = false;
  const link = {};
  const fence = new ConnectorFence({
    outstanding: {
      hasEntryBelow: () => false,
      hasEntryFromPreviousIncarnation: () => false,
      isEmpty: () => true,
      refuseUnissued: () => 0,
    },
    currentLink: () => link,
    sendAck: (frame) => {
      if (!transportAccepts) {
        return false;
      }
      acks.push({ fence: frame.fence, daemonGeneration: frame.daemonGeneration });
      return true;
    },
    legId: () => "leg-1",
  });

  fence.daemonGenerationChanged(1);
  fence.fenceReceived(link, { type: "connector.fence", nodeId: "node-1", fence: 1 });
  assert.deepEqual(acks, [], "the transport refused it, so nothing was delivered");
  assert.equal(fence.highestAcknowledgedFence, 1, "this side still enforces the raise it took");

  // The transport comes back. Because the refusal was never recorded as delivery, the next chance
  // sends the acknowledgement the sidecar is still owed.
  transportAccepts = true;
  fence.outstandingChanged();
  assert.deepEqual(
    acks,
    [{ fence: 1, daemonGeneration: 1 }],
    "the owed acknowledgement went once the transport would take it",
  );
});
