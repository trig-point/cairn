import assert from "node:assert/strict";
import test from "node:test";
import type { AgentKillMessage } from "@cairn/contract";
import {
  type UplinkActionName,
} from "@cairn/contract/fleet";
import {
  FEED_LOST_BEFORE_KILL_WRITE,
  SessionKillHandler,
  type KillCloseRequest,
} from "../src/kill/index.ts";
import { RemoteKillPort } from "../src/kill/remote-port.ts";
import type { DaemonAdmissionVerdict } from "../src/daemon/index.ts";
import type { MachineAuthorityRegistry } from "../src/connector-uplink/machine-authority.ts";
import {
  fleetKillHarness,
  KILL_HARNESS_NODE_ID,
  KILL_HARNESS_OWNER_ID,
} from "./fleet-kill-harness.mts";
import {
  rawAgent,
} from "./kill-harness.mts";
import { waitFor } from "./fleet-fence-harness.mts";
import {
  acceptedSettlement,
  dispatchedSettlement,
  type PaneCloseAuthorityOutcome,
  RemoteAuthorityDouble,
} from "./remote-authority-double.mts";

const KILL_DEADLINE_MS = 10_000;

void test("only a Windows connector with a process table advertises capture on close", async () => {
  for (const processTable of [
    { platform: "windows", identityPlatform: "windows", maxBufferBytes: 4_096 },
    { platform: "posix", identityPlatform: "other", maxBufferBytes: 4_096 },
    undefined,
  ] as const) {
    const harness = await fleetKillHarness(processTable);
    try {
      assert.equal(harness.server.capturesProcessesOnClose(KILL_HARNESS_NODE_ID), processTable?.platform === "windows");
      assert.equal(harness.server.closeCaptureMaxBudgetFor(KILL_HARNESS_NODE_ID), processTable?.platform === "windows" ? 60_000 : undefined);
    } finally {
      await harness.stop();
    }
  }
});

function prepareTarget(
  harness: Awaited<ReturnType<typeof fleetKillHarness>>,
  suffix: string,
): Readonly<{ agentId: string; epoch: number; message: AgentKillMessage }> {
  harness.source.list([rawAgent(suffix, {
    terminal_id: `terminal-${suffix}`,
    pane_id: `pane-${suffix}`,
    workspace_id: `workspace-${suffix}`,
    agent_session: {
      source: "herdr:claude",
      agent: "claude",
      kind: "id",
      value: `session-${suffix}`,
    },
  })]);
  const sessionId = `session-${suffix}`;
  const ownerId = `${KILL_HARNESS_OWNER_ID}-${suffix}`;
  harness.leaseOwners.add(ownerId);
  const lease = harness.leases.claim(
    { nodeId: KILL_HARNESS_NODE_ID, sessionId },
    ownerId,
    `claim-${suffix}`,
  );
  if (lease.type !== "lease.granted") {
    throw new Error(`the lease for ${sessionId} was rejected`);
  }
  const target = harness.consumer.lookupKillTarget(KILL_HARNESS_NODE_ID, `terminal-${suffix}`);
  if (target === undefined || target.sessionId === undefined) {
    throw new Error(`the target for ${suffix} was not retained`);
  }
  return {
    agentId: `terminal-${suffix}`,
    epoch: lease.epoch,
    message: {
      type: "agent.kill",
      requestId: `kill-${suffix}`,
      nodeId: KILL_HARNESS_NODE_ID,
      sessionId: target.sessionId,
      agentId: `terminal-${suffix}`,
      occurrenceId: target.occurrenceId,
      paneId: target.paneId,
      epoch: lease.epoch,
    },
  };
}

function createHandler(
  harness: Awaited<ReturnType<typeof fleetKillHarness>>,
): SessionKillHandler {
  return new SessionKillHandler({
    feed: harness.consumer,
    leases: harness.leases,
    port: harness.remotePort,
    deadlineMs: KILL_DEADLINE_MS,
  });
}

function stalledSender(): void {
  return;
}

function assertUnknown(response: Awaited<ReturnType<SessionKillHandler["handleClientMessage"]>>): void {
  if (response.type !== "agent.kill.ack") {
    assert.fail(`expected an acknowledgement, got ${response.type}`);
  }
  assert.equal(response.daemonResult, "unknown");
}

type RemotePortProbeOptions = Readonly<{
  authorityOutcome?: PaneCloseAuthorityOutcome;
  capabilities?: readonly UplinkActionName[];
  callDeadlineMs?: number;
  closeCaptureMaxBudgetMs?: number;
  expectedGeneration?: number | undefined;
  feedGeneration?: number | undefined;
  throwDispatch?: Error;
  clockStartMs?: number;
  admission?: KillCloseRequest["admission"];
}>;

function createRemotePortProbe(options: RemotePortProbeOptions = {}): Readonly<{
  authority: RemoteAuthorityDouble;
  port: RemoteKillPort;
  request: KillCloseRequest;
  markerCount(): number;
  now(): number;
  setNow(value: number): void;
}> {
  let markerCount = 0;
  let currentTimeMs = options.clockStartMs ?? 100;
  const expectedGeneration = Object.hasOwn(options, "expectedGeneration")
    ? options.expectedGeneration
    : 1;
  const feedGeneration = Object.hasOwn(options, "feedGeneration")
    ? options.feedGeneration
    : 1;
  const capabilities = Object.hasOwn(options, "capabilities")
    ? options.capabilities
    : ["pane.close"] as const;
  const authority = new RemoteAuthorityDouble({
    outcome: options.authorityOutcome ?? dispatchedSettlement(acceptedSettlement()),
    throwDispatch: options.throwDispatch,
  });
  const request: KillCloseRequest = {
    nodeId: "node-remote",
    paneId: "pane-remote",
    expectedGeneration,
    caller: {
      sessionKey: { nodeId: "node-remote", sessionId: "session-remote" },
      ownerId: "owner-remote",
      epoch: 1,
    },
    admission: options.admission ?? { admit: () => ({ kind: "ok" as const }) },
    onWriteAttempted: () => {
      markerCount += 1;
    },
  };
  const port = new RemoteKillPort({
    authority: authority as unknown as MachineAuthorityRegistry,
    capabilitiesFor: () => capabilities,
    feedGenerationFor: () => feedGeneration,
    callDeadlineMs: options.callDeadlineMs ?? 1_000,
    closeCaptureMaxBudgetFor: () => options.closeCaptureMaxBudgetMs,
    clock: () => currentTimeMs,
  });
  return {
    authority,
    port,
    request,
    markerCount: () => markerCount,
    now: () => currentTimeMs,
    setNow: (value) => {
      currentTimeMs = value;
    },
  };
}




void test("C9 not-authorized distinguishes every local admission verdict", async () => {
  const verdicts: readonly DaemonAdmissionVerdict[] = [
    { kind: "no-lease" },
    { kind: "stale-owner", ownerId: "next-owner", epoch: 2 },
    { kind: "not-found" },
    { kind: "moved", paneId: "pane-new" },
    { kind: "ok" },
  ];

  for (const verdict of verdicts) {
    const probe = createRemotePortProbe({
      authorityOutcome: { kind: "refused", reason: "not-authorized" },
      admission: { admit: () => verdict },
    });
    const outcome = await probe.port.closePane(probe.request);

    if (verdict.kind === "ok") {
      assert.equal(outcome.kind, "failed");
    } else {
      assert.equal(outcome.kind, "admission-refused");
      if (outcome.kind === "admission-refused") {
        assert.deepEqual(outcome.verdict, verdict);
      }
    }
    assert.equal(probe.markerCount(), 0);
  }
});

void test("the remote close uses the extra census budget within the connector limit", async () => {
  for (const [maxBudget, expected] of [[60_000, 6_000], [5_500, 5_500], [4_000, 5_000], [undefined, 5_000]] as const) {
    const probe = createRemotePortProbe({ callDeadlineMs: 5_000, ...(maxBudget === undefined ? {} : { closeCaptureMaxBudgetMs: maxBudget }) });
    await probe.port.closePane({ ...probe.request, extraCaptureBudgetMs: 1_000,
      processCapture: { agentKind: "codex", maxProcesses: 300 } });
    assert.equal(probe.authority.dispatchOptions[0]?.deadline.remainingMs(), expected);
    assert.deepEqual(probe.authority.calls[0]?.payload, { paneId: probe.request.paneId, processCapture: { agentKind: "codex", maxProcesses: 300 } });
  }
});

void test("an accepted remote close retains its pre-close process evidence", async () => {
  const processCapture = { status: "unobserved" as const, sampledAt: "t", reason: "table-timeout" as const, diagnostic: [] };
  const probe = createRemotePortProbe({ authorityOutcome: dispatchedSettlement({
    outcome: "ok", result: { accepted: true, processCapture },
  }) });
  assert.deepEqual(await probe.port.closePane(probe.request), { kind: "accepted", processCapture });
  assert.equal(probe.markerCount(), 1);
});

void test("R1-01 C4 a lost remote reply remains one active-attempt write", async () => {
  const harness = await fleetKillHarness();
  try {
    const target = prepareTarget(harness, "lost-reply");
    const handler = createHandler(harness);
    harness.daemon.pause();
    const firstAttempt = handler.handleClientMessage(
      target.message,
      `${KILL_HARNESS_OWNER_ID}-lost-reply`,
      stalledSender,
    );
    await waitFor(
      () => harness.daemon.closeWrites().length === 1,
      "the remote pane.close frame to reach the daemon",
    );

    const retryAttempt = handler.handleClientMessage(
      target.message,
      `${KILL_HARNESS_OWNER_ID}-lost-reply`,
      stalledSender,
    );
    harness.daemon.restart();
    const firstResponse = await firstAttempt;
    const retryResponse = await retryAttempt;
    const laterRetryResponse = await handler.handleClientMessage(
      target.message,
      `${KILL_HARNESS_OWNER_ID}-lost-reply`,
      stalledSender,
    );

    assertUnknown(firstResponse);
    assertUnknown(retryResponse);
    assertUnknown(laterRetryResponse);
    assert.equal(harness.daemon.closeWrites().length, 1);
  } finally {
    await harness.stop();
  }
});

void test("R1-04 daemon refusal codes have the same local and remote handler result", async () => {
  for (const refusal of [
    { code: "confirmation_required", expectedDaemonCode: "confirmation_required" },
    { code: "pane_not_found", expectedDaemonCode: "pane_not_found" },
  ]) {
    const harness = await fleetKillHarness();
    try {
      const target = prepareTarget(harness, refusal.expectedDaemonCode);
      const handler = createHandler(harness);
      harness.daemon.setCloseResponse({
        code: refusal.code,
        message: `${refusal.code} from the daemon`,
      });
      const response = await handler.handleClientMessage(
        target.message,
        `${KILL_HARNESS_OWNER_ID}-${refusal.expectedDaemonCode}`,
        stalledSender,
      );

      assert.equal(response.type, "error");
      if (response.type === "error") {
        assert.equal(response.code, "kill-refused-by-daemon");
        assert.equal(response.daemonCode, refusal.expectedDaemonCode);
      }
      assert.equal(harness.daemon.closeWrites().length, 1);
    } finally {
      await harness.stop();
    }
  }
});

void test("a generation-ignoring remote port closes a pane id reused after daemon restart", async () => {
  // Red: without the retained feed-generation check, the current pane ID reaches the new daemon
  // incarnation after the connector has acknowledged its newer generation.
  const harness = await fleetKillHarness();
  try {
    const target = prepareTarget(harness, "reuse");
    const handler = createHandler(harness);
    harness.daemon.restart();

    let cause: string | undefined;
    const response = await handler.handleClientMessage(target.message, `${KILL_HARNESS_OWNER_ID}-reuse`, stalledSender,
      { connection: {}, send: () => undefined, onUnconfirmed: value => { cause = value; } });

    if (response.type !== "error") {
      assert.fail(`expected a target refusal, got ${response.type}`);
    }
    assert.equal(response.code, "target-not-found");
    assert.equal(cause, FEED_LOST_BEFORE_KILL_WRITE);
    assert.deepEqual(harness.daemon.closeWrites(), []);
  } finally {
    await harness.stop();
  }
});

void test("missing pane.close capability refuses before remote dispatch", async () => {
  const harness = await fleetKillHarness();
  try {
    const target = prepareTarget(harness, "unsupported");
    const handler = createHandler(harness);
    harness.setCapabilities([
      "workspace.create",
      "agent.start",
      "pane.occupancy",
      "pane.readiness",
      "pane.input",
      "pane.keys",
      "cancel",
    ]);

    const response = await handler.handleClientMessage(
      target.message,
      `${KILL_HARNESS_OWNER_ID}-unsupported`,
      stalledSender,
    );

    if (response.type !== "error") {
      assert.fail(`expected a validation refusal, got ${response.type}`);
    }
    assert.equal(response.code, "validation-failed");
    assert.deepEqual(harness.daemon.closeWrites(), []);
    assert.equal(harness.server.actionDispatcher.pendingCount(KILL_HARNESS_NODE_ID), 0);
  } finally {
    await harness.stop();
  }
});
