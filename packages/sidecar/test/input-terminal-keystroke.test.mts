import assert from "node:assert/strict";
import test from "node:test";
import { type ServerMessage } from "@cairn/contract";
import { LeaseRegistry, type LeaseKey } from "../src/lease/index.ts";
import {
  SessionInputHandler,
  type DaemonInputPort,
  type InputTimer,
  type PaneObserver,
} from "../src/input/index.ts";

const LEASE_KEY: LeaseKey = { nodeId: "node-a", sessionId: "session-a" };
const DELIVERY_TIMEOUT_MS = 5_000;

class RecordingPort implements DaemonInputPort {
  public readonly writes: string[] = [];

  public sendText(nodeId: string, paneId: string, text: string): Promise<void> {
    void nodeId;
    void paneId;
    this.writes.push(text);
    return Promise.resolve();
  }

  public sendKeys(): Promise<void> {
    return Promise.reject(new Error("a typed key never goes out as key names"));
  }

  public submitPrompt(): Promise<void> {
    return Promise.reject(new Error("a typed key is never a prompt"));
  }
}

/** A pane that has not redrawn yet: every read shows none of the typed text. */
class UnechoingPane implements PaneObserver {
  public reads = 0;

  public readRecent(): Promise<string> {
    this.reads += 1;
    return Promise.resolve("> ");
  }
}

const immediateTimer: InputTimer = (callback) => {
  queueMicrotask(callback);
  return () => undefined;
};

// Every reading of the clock is a full delivery window later, so a wait for an echo ends at once.
function leapingClock(): () => number {
  let elapsed = 0;
  return () => {
    elapsed += DELIVERY_TIMEOUT_MS;
    return elapsed;
  };
}

function createHandler(port: DaemonInputPort, pane: PaneObserver): { handler: SessionInputHandler; epoch: number } {
  const leases = new LeaseRegistry({ ttlMs: 60_000, schedule: () => () => undefined });
  const claim = leases.claim(LEASE_KEY, "owner-a", "claim-a");
  assert.equal(claim.type, "lease.granted");
  const handler = new SessionInputHandler({
    leases,
    locator: { locate: () => ({ paneId: "pane-a" }) },
    port,
    observer: pane,
    deliveryTimeoutMs: DELIVERY_TIMEOUT_MS,
    pollIntervalMs: 50,
    observationLines: 40,
    now: leapingClock(),
    timer: immediateTimer,
  });
  return { handler, epoch: claim.epoch };
}

function keystroke(epoch: number, index: number, data: string, terminalKeystroke = true) {
  return {
    type: "session.input" as const,
    requestId: `key-${String(index)}`,
    nodeId: LEASE_KEY.nodeId,
    sessionId: LEASE_KEY.sessionId,
    epoch,
    data,
    ...(terminalKeystroke ? { terminalKeystroke: true } : {}),
  };
}

function acceptedIds(replies: readonly ServerMessage[]): string[] {
  return replies.filter((reply) => reply.type === "input.accepted").map((reply) => String(reply.requestId));
}

void test("a burst of typed keys is written in order, every key acked, before the pane echoes any", async () => {
  const port = new RecordingPort();
  const pane = new UnechoingPane();
  const { handler, epoch } = createHandler(port, pane);
  const typed = [..."the quick brown fox"];

  const replies = await Promise.all(typed.map((data, index) => handler.handleClientMessage(keystroke(epoch, index, data), "owner-a")));

  assert.deepEqual(acceptedIds(replies), typed.map((_data, index) => `key-${String(index)}`));
  assert.deepEqual(port.writes, typed);
  assert.equal(pane.reads, 0);
});

void test("input that is not a typed key is still confirmed by its echo", async () => {
  const port = new RecordingPort();
  const pane = new UnechoingPane();
  const { handler, epoch } = createHandler(port, pane);

  const reply = await handler.handleClientMessage(keystroke(epoch, 0, "pasted text", false), "owner-a");

  assert.equal(reply.type, "error");
  assert.equal((reply as { code?: string }).code, "delivery-unconfirmed");
  assert.ok(pane.reads > 0);
});
