import assert from "node:assert/strict";
import test from "node:test";
import type { PromptActionResult, UplinkActionName, UplinkRefusalCode } from "@cairn/contract/fleet";
import { CANCEL_CALL_DEADLINE_MILLISECONDS } from "@cairn/contract";
import {
  createNodeRoutedPaneObserver,
  NodeRoutedPaneObserver,
} from "../src/input/node-routed-observer.ts";
import {
  createRemoteInputPort,
  RemoteInputPort,
  type RemoteInputPortOptions,
} from "../src/input/remote-port.ts";
import type {
  DaemonInputPort,
  InputAdmission,
  InputAdmissionValidator,
  PaneObserver,
  SessionInputHandlerOptions,
  SessionLocator,
} from "../src/input/index.ts";
import { LeaseRegistry, type LeaseScheduler } from "../src/lease/index.ts";
import { fenceHarness, HARNESS_NODE_ID } from "./fleet-fence-harness.mts";

const SESSION_ID = "fleet-input-session";
const OWNER_ID = "fleet-input-owner";
const PANE_ID = "pane-1";
const REMOTE_CAPABILITIES = ["pane.input", "agent.prompt", "pane.keys"] as const satisfies readonly UplinkActionName[];
const NO_EXPIRY_SCHEDULER: LeaseScheduler = (delayMs, callback) => {
  void delayMs;
  void callback;
  return () => undefined;
};

function inputAdmission(ownerId: string, epoch: number): InputAdmissionValidator {
  const admission: InputAdmission = {
    nodeId: HARNESS_NODE_ID,
    sessionId: SESSION_ID,
    paneId: PANE_ID,
    ownerId,
    epoch,
  };
  return {
    inputAdmission: admission,
    admit: () => ({ kind: "ok" }),
  };
}

function leaseRegistry(): LeaseRegistry {
  return new LeaseRegistry({ ttlMs: 10_000, schedule: NO_EXPIRY_SCHEDULER });
}

function sessionLocator(): SessionLocator {
  return { locate: () => ({ paneId: PANE_ID }) };
}

function handlerOptions(
  leases: LeaseRegistry,
  port: DaemonInputPort,
  observer: PaneObserver,
): SessionInputHandlerOptions {
  return {
    leases,
    locator: sessionLocator(),
    port,
    observer,
    deliveryTimeoutMs: 100,
    pollIntervalMs: 1,
    observationLines: 40,
  };
}

function assertRemoteErrorCode(failureValue: unknown, expectedCode: string): boolean {
  if (!(failureValue instanceof Error)) {
    return false;
  }
  assert.equal(
    (failureValue as Error & { readonly routerCode?: unknown }).routerCode,
    expectedCode,
  );
  return true;
}

void test("NodeRoutedPaneObserver selects local and remote observers by node id", async () => {
  const localObserver: PaneObserver = {
    readRecent: () => Promise.resolve("local pane text"),
  };
  const remoteObserver: PaneObserver = {
    readRecent: () => Promise.resolve("remote pane text"),
  };
  const routed = createNodeRoutedPaneObserver({
    localNodeId: "node-local",
    local: localObserver,
    remote: remoteObserver,
  });

  assert.equal(await routed.readRecent("node-local", PANE_ID, 80), "local pane text");
  assert.equal(await routed.readRecent(HARNESS_NODE_ID, PANE_ID, 80), "remote pane text");
  assert.ok(routed instanceof NodeRoutedPaneObserver);
});

async function acknowledgedHarness() {
  const harness = await fenceHarness();
  await harness.settle();
  return harness;
}

void test("replaced lease refuses keys before connector action; red: remote port skips authority", async () => {
  const harness = await acknowledgedHarness();
  try {
    harness.emitLease({
      key: { nodeId: HARNESS_NODE_ID, sessionId: SESSION_ID },
      kind: "granted",
      ownerId: OWNER_ID,
      epoch: 1,
    });
    await harness.settle();
    harness.emitLease({
      key: { nodeId: HARNESS_NODE_ID, sessionId: SESSION_ID },
      kind: "granted",
      ownerId: "replacement-owner",
      epoch: 2,
    });
    await harness.settle();

    const remote = new RemoteInputPort({
      authority: harness.authority,
      capabilitiesFor: () => [...REMOTE_CAPABILITIES],
      callDeadlineMs: 5_000,
      clock: harness.clock.now,
    });
    await assert.rejects(
      remote.sendKeys(HARNESS_NODE_ID, PANE_ID, ["\u001b[B"], inputAdmission(OWNER_ID, 1)),
      /not-authorized/u,
    );
    assert.equal(harness.dispatcher.sentFrames.length, 0);
  } finally {
    await harness.stop();
  }
});

void test("live lease settles handler text through a pane.input action", async () => {
  const harness = await acknowledgedHarness();
  try {
    const leases = leaseRegistry();
    const claimResult = leases.claim(
      { nodeId: HARNESS_NODE_ID, sessionId: SESSION_ID },
      OWNER_ID,
      "fleet-input-claim",
    );
    assert.equal(claimResult.type, "lease.granted");
    if (claimResult.type !== "lease.granted") {
      throw new Error("input lease was not granted");
    }
    harness.emitLease({
      key: { nodeId: HARNESS_NODE_ID, sessionId: SESSION_ID },
      kind: "granted",
      ownerId: OWNER_ID,
      epoch: claimResult.epoch,
    });
    await harness.settle();

    let readCount = 0;
    const remote = new RemoteInputPort({
      authority: harness.authority,
      capabilitiesFor: () => [...REMOTE_CAPABILITIES],
      callDeadlineMs: 5_000,
      clock: harness.clock.now,
    });
    const handler = new (await import("../src/input/index.ts")).SessionInputHandler(
      handlerOptions(
        leases,
        remote,
        {
          readRecent: () => {
            readCount += 1;
            return Promise.resolve(readCount === 1 ? "history" : "history remote text");
          },
        },
      ),
    );
    const responsePromise = handler.handleClientMessage({
      type: "session.input",
      requestId: "fleet-input-text",
      nodeId: HARNESS_NODE_ID,
      sessionId: SESSION_ID,
      epoch: claimResult.epoch,
      data: "remote text",
    }, OWNER_ID);

    await harness.settle();
    const frame = harness.dispatcher.sentFrames[0];
    assert.notEqual(frame, undefined);
    if (frame === undefined) {
      throw new Error("remote input did not dispatch an action frame");
    }
    assert.equal(frame.action, "pane.input");
    assert.deepEqual(frame.payload, { paneId: PANE_ID, text: "remote text" });
    harness.dispatcher.settle(HARNESS_NODE_ID, {
      requestId: frame.requestId,
      action: "pane.input",
      outcome: "ok",
      cause: "reply",
      result: { accepted: true },
    });
    assert.deepEqual(await responsePromise, {
      type: "input.accepted",
      requestId: "fleet-input-text",
      sessionId: SESSION_ID,
      epoch: claimResult.epoch,
    });

    const keys = ["first-key"];
    const keysPromise = remote.sendKeys(
      HARNESS_NODE_ID,
      PANE_ID,
      keys,
      inputAdmission(OWNER_ID, claimResult.epoch),
    );
    keys.push("mutated-after-dispatch");
    await harness.settle();
    const keysFrame = harness.dispatcher.sentFrames[1];
    assert.notEqual(keysFrame, undefined);
    if (keysFrame === undefined) {
      throw new Error("remote keys did not dispatch an action frame");
    }
    assert.equal(keysFrame.action, "pane.keys");
    assert.deepEqual(keysFrame.payload, { paneId: PANE_ID, keys: ["first-key"] });
    harness.dispatcher.settle(HARNESS_NODE_ID, {
      requestId: keysFrame.requestId,
      action: "pane.keys",
      outcome: "ok",
      cause: "reply",
      result: { accepted: true },
    });
    await keysPromise;

    const promptPromise = remote.submitPrompt(
      HARNESS_NODE_ID,
      PANE_ID,
      "remote prompt",
      inputAdmission(OWNER_ID, claimResult.epoch),
    );
    await harness.settle();
    const promptFrame = harness.dispatcher.sentFrames[2];
    assert.notEqual(promptFrame, undefined);
    if (promptFrame === undefined) {
      throw new Error("remote prompt did not dispatch an action frame");
    }
    assert.equal(promptFrame.action, "agent.prompt");
    assert.deepEqual(promptFrame.payload, { paneId: PANE_ID, text: "remote prompt" });
    harness.dispatcher.settle(HARNESS_NODE_ID, {
      requestId: promptFrame.requestId,
      action: "agent.prompt",
      outcome: "ok",
      cause: "reply",
      result: { accepted: true },
    });
    await promptPromise;
  } finally {
    await harness.stop();
  }
});

void test("remote prompt forwards a late ok correction after reporting delivery unconfirmed", async () => {
  let lateOk: ((settlement: {
    requestId: string;
    action: "agent.prompt";
    outcome: "ok";
    cause: "reply";
    result: PromptActionResult;
  }) => void) | undefined;
  const authority: RemoteInputPortOptions["authority"] = {
    dispatch: (_nodeId, _caller, action, _payload, options) => {
      if (action !== "agent.prompt") {
        return { kind: "refused" as const, reason: "unsupported-action" as const };
      }
      lateOk = options.onLateOk as typeof lateOk;
      return {
        kind: "dispatched" as const,
        settled: Promise.resolve({
          settlement: {
            requestId: "late-remote-prompt",
            action: "agent.prompt" as const,
            outcome: "unknown" as const,
            cause: "reply",
          },
          provenance: "unknown" as const,
        }),
      };
    },
  };
  const writes: unknown[] = [];
  const remote = createRemoteInputPort({
    authority,
    capabilitiesFor: () => ["agent.prompt"],
    callDeadlineMs: 2_000,
    clock: () => 0,
    onWrite: (...write) => { writes.push(write); },
  });
  let corrected = 0;
  await assert.rejects(
    remote.submitPrompt(
      HARNESS_NODE_ID,
      PANE_ID,
      "/model",
      inputAdmission(OWNER_ID, 1),
      () => {
        corrected += 1;
      },
    ),
    (failureValue: unknown) => assertRemoteErrorCode(failureValue, "delivery-unconfirmed"),
  );
  assert.equal(corrected, 0);
  assert.ok(lateOk !== undefined);
  lateOk({
    requestId: "late-remote-prompt",
    action: "agent.prompt",
    outcome: "ok",
    cause: "reply",
    result: { accepted: true, sessionCommand: "not-in-menu" },
  });
  assert.deepEqual([corrected, writes.length], [0, 0]);
  lateOk({
    requestId: "late-remote-prompt",
    action: "agent.prompt",
    outcome: "ok",
    cause: "reply",
    result: { accepted: true },
  });
  assert.equal(corrected, 1);
  assert.equal(writes.length, 1);
});



void test("a retry's prompt carries only its failed turn, and the write is heard before it leaves", async () => {
  const seen: unknown[] = [];
  const failed = { sessionId: SESSION_ID, turnId: "turn-1" };
  const remote = createRemoteInputPort({
    authority: { dispatch: (_nodeId, _caller, _action, payload) => {
      seen.push(payload);
      return { kind: "dispatched" as const, settled: Promise.resolve({
        settlement: { requestId: "retry", action: "agent.prompt" as const, outcome: "refused" as const, reason: "failed-turn-changed" as const },
        provenance: "unknown" as const,
      }) };
    } },
    capabilitiesFor: () => ["agent.prompt"],
    callDeadlineMs: 2_000,
    clock: () => 0,
    onWrite: () => { seen.push("heard"); },
  });
  await assert.rejects(remote.submitPrompt(HARNESS_NODE_ID, PANE_ID, "go on", { ...inputAdmission(OWNER_ID, 1), expectedTerminalId: "terminal-1" },
    undefined, undefined, { composerGuard: true, requireFailedTurn: failed }),
    (error: unknown) => (error as { refusal?: string }).refusal === "failed-turn-changed");
  assert.deepEqual(seen, ["heard", { paneId: PANE_ID, text: "go on", requireFailedTurn: failed }]);
});

void test("a guarded Stop is recorded once before the connector receives it", async () => {
  const seen: string[] = [];
  const remote = createRemoteInputPort({
    authority: { dispatch: () => {
      seen.push("dispatched");
      return { kind: "dispatched", settled: Promise.resolve({
        settlement: { requestId: "stop", action: "pane.keys", outcome: "ok", cause: "reply", result: { accepted: true } },
        provenance: "unknown",
      }) } as never;
    } },
    capabilitiesFor: () => ["pane.keys"],
    guardedStopFor: () => true,
    callDeadlineMs: 2_000,
    clock: () => 0,
    onWrite: () => { seen.push("recorded"); },
  });
  await remote.sendKeys(HARNESS_NODE_ID, PANE_ID, ["escape"], { ...inputAdmission(OWNER_ID, 1), guardedStop: true });
  assert.deepEqual(seen, ["recorded", "dispatched"]);
});

void test("remote refusal codes preserve the input handler's existing error vocabulary", async () => {
  const refusalCases: readonly Readonly<{ reason: UplinkRefusalCode; code: string }>[] = [
    { reason: "unsupported-action", code: "validation-failed" },
    { reason: "not-found", code: "not-found" },
    { reason: "not-connected", code: "machine-not-connected" },
    { reason: "stale-fence", code: "machine-not-connected" },
    { reason: "stale-daemon-generation", code: "machine-not-connected" },
    { reason: "stale-leg", code: "machine-not-connected" },
    { reason: "no-control-connection", code: "machine-not-connected" },
    { reason: "socket-not-open", code: "machine-not-connected" },
    { reason: "send-failed", code: "machine-not-connected" },
    { reason: "transport-failed", code: "machine-not-connected" },
    { reason: "not-authorized", code: "internal" },
    { reason: "invalid-payload", code: "internal" },
  ];

  for (const refusalCase of refusalCases) {
    const remote = new RemoteInputPort({
      authority: {
        dispatch: () => ({ kind: "refused" as const, reason: refusalCase.reason }),
      },
      capabilitiesFor: () => [...REMOTE_CAPABILITIES],
      callDeadlineMs: 500,
      clock: () => 12,
    });
    await assert.rejects(
      remote.sendText(HARNESS_NODE_ID, PANE_ID, "text", inputAdmission(OWNER_ID, 1)),
      (failureValue: unknown) => assertRemoteErrorCode(failureValue, refusalCase.code),
      refusalCase.reason,
    );
  }
});

void test("a Cancel gets its own call deadline, and a refused one says so in our words", async () => {
  let budget = 0;
  const remote = new RemoteInputPort({
    authority: {
      dispatch: (...args: unknown[]) => {
        budget = (args[4] as { deadline: { remainingMs(): number } }).deadline.remainingMs();
        return { kind: "refused" as const, reason: "invalid-payload" as const };
      },
    },
    capabilitiesFor: () => [...REMOTE_CAPABILITIES],
    callDeadlineMs: 500,
    clock: () => 12,
  });
  const admission = { ...inputAdmission(OWNER_ID, 1), cancelSendIds: ["send-a"], expectedTerminalId: "term-a" };
  await assert.rejects(remote.sendKeys(HARNESS_NODE_ID, PANE_ID, ["up"], admission), { message: "Not sent" });
  assert.equal(budget, CANCEL_CALL_DEADLINE_MILLISECONDS);
});

void test("an idle composer prompt requires connector support and stays plain on the wire", async () => {
  let capable = false;
  const sent: unknown[] = [];
  const remote = createRemoteInputPort({
    authority: { dispatch: (_nodeId, _caller, action, payload) => {
      sent.push({ action, payload });
      return { kind: "dispatched", settled: Promise.resolve({
        settlement: { requestId: "wake", action, outcome: "ok", cause: "reply", result: { accepted: true } },
        provenance: "unknown",
      }) } as never;
    } },
    capabilitiesFor: () => REMOTE_CAPABILITIES, requireIdleComposerFor: () => capable,
    strictInputLineFor: () => true, callDeadlineMs: 2_000,
  });
  const admission = { ...inputAdmission(OWNER_ID, 1), expectedTerminalId: "terminal-1" };
  const send = () => remote.submitPrompt(HARNESS_NODE_ID, PANE_ID, "Inbox waiting", admission, undefined, undefined,
    { requireIdleComposer: true, composerGuard: true, delivery: "queue", requireSubmissionProof: true, respectDraft: true });
  await assert.rejects(send(), /connector.*idle composer/i);
  assert.deepEqual(sent, []);
  capable = true;
  await send();
  assert.deepEqual(sent, [{ action: "agent.prompt", payload: {
    paneId: PANE_ID, text: "Inbox waiting", expectedAgent: { sessionId: SESSION_ID, terminalId: "terminal-1" }, requireIdleComposer: true,
  } }]);
});
