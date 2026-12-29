import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test, { type TestContext } from "node:test";
import { useTemporaryStateHome } from "./private-file-fixtures.mts";
import {
  LEASE_RENEW_CAPABILITY,
  PROTOCOL_VERSION_MAX,
  PROTOCOL_VERSION_MIN,
  type ServerMessage,
} from "@cairn/contract";
import {
  CONNECTOR_PROTOCOL_VERSION,
  decodeSocketText,
  machineSubprotocols,
  serializeFrame,
  type ConnectorActionReplyFrame,
  type ConnectorActionRequestFrame,
  type UplinkActionName,
} from "@cairn/contract/fleet";
import { configSchema, type CairnConfig } from "@cairn/contract/config";
import WebSocket, { type RawData } from "ws";
import { composeSidecar } from "../src/compose.ts";
import { runClientHello } from "../src/handshake/hello.ts";
import {
  ALLOWED_ORIGIN,
  closeWebSocket,
  openLocalPage,
  VALID_TOKEN,
  TEST_HANG_CEILING_MILLISECONDS,
} from "./helpers.mts";
import { CompositionFeedServer } from "./composition-daemon-server.mts";
import { openUplinkSocket, waitFor } from "./connector-uplink-harness.mts";

const NODE_ID = "node-fence-window-remote";
const REMOTE_SECRET = "fence-window-remote-secret";
const SESSION_ID = "fence-window-session";
const AGENT_ID = "fence-window-agent";
const PANE_ID = "fence-window-pane";
const WORKSPACE_ID = "fence-window-workspace";
const LOCAL_SESSION_ID = "fence-window-local-session";
const LOCAL_PANE_ID = "fence-window-local-pane";
const LOCAL_WORKSPACE_ID = "fence-window-local-workspace";
const INTERACTION_RULE = "────────────────────────────────────────────────────────";
const HELD_ANSWER_TEXT = [
  INTERACTION_RULE,
  "? Which path should be used?",
  "❯ 1. Primary path",
  "  2. Secondary path",
  "Enter to select",
].join("\n");
const HELD_INPUT_TEXT = [
  INTERACTION_RULE,
  "? What should this probe be called?",
  "> _",
  "Enter to submit",
].join("\n");
type ParsedFrame = Readonly<Record<string, unknown>>;
type ProbeAction = "answer.keys" | "answer.prompt" | "kill" | "resize";

function configFor(socketPath: string, statePath: string, credentialPath: string): CairnConfig {
  return configSchema.parse({
    sidecar: {
      bindHost: "127.0.0.1",
      port: 0,
      helloTimeoutMilliseconds: 500,
      allowedOrigins: [ALLOWED_ORIGIN],
      authToken: VALID_TOKEN,
      uplink: {
        initialTransitAllowanceMs: 0,
        maximumTransitAllowanceMs: 1,
        minimumActionBudgetMs: 1,
        lateReplyGraceMs: 1,
        maxPendingActions: 16,
      },
      fleet: {
        machines: [{ nodeId: NODE_ID, credentialPath }],
        statePath,
        uplink: { bindHost: "127.0.0.1", port: 0 },
      },
    },
    daemon: {
      baseUrl: "http://127.0.0.1:4000",
      stateFeedUrl: process.platform === "win32"
        ? `unix:///${encodeURIComponent(socketPath.replaceAll("\\", "/").slice(1))}`
        : `unix://${socketPath}`,
      nodeId: "node-compose",
    },
    lease: { ttlMilliseconds: 10_000 },
    attach: {
      maxQueueBytes: 262_144,
      stalledSendTimeoutMilliseconds: 2_000,
      maxFrameRingBytes: 524_288,
      rebaselineTimeoutMilliseconds: 5_000,
    },
    input: {
      daemonCallDeadlineMilliseconds: TEST_HANG_CEILING_MILLISECONDS,
      maxReplyFrameBytes: 65_536,
      deliveryTimeoutMilliseconds: 500,
      pollIntervalMilliseconds: 10,
      observationLines: 40,
    },
    spawn: {
      startTimeoutMilliseconds: 60_000,
      readinessTimeoutMilliseconds: 30_000,
      daemonCallTimeoutMilliseconds: 5_000,
    },
    kill: { deadlineMilliseconds: 10_000, daemonCallTimeoutMilliseconds: 5_000 },
    feed: { heartbeatSilenceMilliseconds: 2_000, heartbeatIntervalMilliseconds: 1_000 },
    paths: { sessionRoot: "/sessions", corpusRoot: "/corpus" },
    tunnel: { name: "cairn" },
  });
}

function parsedFrame(data: RawData): ParsedFrame {
  const value: unknown = JSON.parse(decodeSocketText(data));
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("uplink test frame is not an object");
  }
  return value as ParsedFrame;
}

async function openProbe(context: TestContext, action: ProbeAction, readinessGate?: Readonly<{
  timer: (callback: () => void, delayMs: number) => () => void;
  clock: () => number;
  timerCalls: number;
  pendingTimers: number;
  trigger: () => void;
}>) {
  await useTemporaryStateHome(context);
  const root = await mkdtemp(join(tmpdir(), "cairn-compose-fence-mutations-"));
  const credentialsDirectory = join(root, "credentials");
  await mkdir(credentialsDirectory, { recursive: true });
  const credentialPath = join(credentialsDirectory, "remote.json");
  await writeFile(credentialPath, JSON.stringify({ nodeId: NODE_ID, secret: REMOTE_SECRET }), "utf8");
  const socketPath = process.platform === "win32"
    ? `\\\\.\\pipe\\${basename(root)}`
    : join(root, "daemon.sock");
  const daemon = new CompositionFeedServer(socketPath, {
    agents: [{
      terminal_id: "fence-window-local-terminal",
      agent_status: "working",
      agent: "codex",
      name: "fence-window-local-agent",
      agent_session: {
        source: "herdr:codex",
        agent: "codex",
        kind: "id",
        value: LOCAL_SESSION_ID,
      },
      pane_id: LOCAL_PANE_ID,
      workspace_id: LOCAL_WORKSPACE_ID,
    }],
  });
  await daemon.ready();
  const diagnostics: unknown[] = [];
  const sidecar = await composeSidecar(configFor(
    socketPath,
    join(root, "state", "fleet-revocation.json"),
    credentialPath,
  ), {
    onDiagnostic: (message) => diagnostics.push(message),
    ...(readinessGate === undefined ? {} : {
      fenceReadinessTimer: readinessGate.timer,
      fenceReadinessClock: readinessGate.clock,
    }),
  });
  let control: WebSocket | undefined;
  let browser: WebSocket | undefined;
  let otherBrowser: WebSocket | undefined;
  let holdAcknowledgements = false;
  const heldFences: number[] = [];
  const actionRequests: ConnectorActionRequestFrame[] = [];
  const browserMessages: ServerMessage[] = [];
  const otherBrowserMessages: ServerMessage[] = [];
  const uplinkFrames: ParsedFrame[] = [];
  let promptSubmitted = false;
  try {
    const uplink = sidecar.connectorUplink;
    assert.notEqual(uplink, undefined);
    if (uplink === undefined) {
      throw new Error("remote composition did not create an uplink");
    }
    control = await openUplinkSocket(
      () => undefined,
      uplink.address().port,
      machineSubprotocols(REMOTE_SECRET),
    );
    control.on("message", (data: RawData) => {
      const frame = parsedFrame(data);
      uplinkFrames.push(frame);
      if (frame.type === "connector.fence" && typeof frame.fence === "number") {
        if (holdAcknowledgements) {
          heldFences.push(frame.fence);
          return;
        }
        control?.send(serializeFrame({
          type: "connector.fence.ack",
          fence: frame.fence,
          legId: "fence-window-control",
          daemonGeneration: 1,
        }));
        return;
      }
      if (frame.type !== "connector.action.request") {
        return;
      }
      const actionRequest = frame as unknown as ConnectorActionRequestFrame;
      actionRequests.push(actionRequest);
      let reply: ConnectorActionReplyFrame | undefined;
      if (actionRequest.action === "pane.read") {
        reply = {
          type: "connector.action.reply",
          requestId: actionRequest.requestId,
          action: "pane.read",
          outcome: "ok",
          result: {
            text: promptSubmitted
              ? readFileSync(new URL("./fixtures/answer/codex-mac-submitted-2260-ansi.txt", import.meta.url), "utf8")
                .replaceAll("Summer", "fence window probe")
              : action === "answer.keys" ? HELD_ANSWER_TEXT : HELD_INPUT_TEXT,
            truncated: false,
          },
        };
      } else if (actionRequest.action === "pane.processes") {
        reply = {
          type: "connector.action.reply",
          requestId: actionRequest.requestId,
          action: "pane.processes",
          outcome: "ok",
          result: {
            status: "unobserved",
            sampledAt: "2026-09-29T00:00:00.000Z",
            reason: "table-timeout",
            diagnostic: [],
          },
        };
      } else if (actionRequest.action === "process.status") {
        reply = {
          type: "connector.action.reply",
          requestId: actionRequest.requestId,
          action: "process.status",
          outcome: "ok",
          result: { status: "read", sampledAt: "2026-09-29T00:00:00.000Z", rows: [] },
        };
      } else if (actionRequest.action === "pane.keys" || actionRequest.action === "pane.input"
        || actionRequest.action === "agent.prompt") {
        promptSubmitted = actionRequest.action === "agent.prompt";
        reply = {
          type: "connector.action.reply",
          requestId: actionRequest.requestId,
          action: actionRequest.action,
          outcome: "ok",
          result: { accepted: true },
        };
      } else if (actionRequest.action === "pane.close") {
        control?.send(serializeFrame({
          type: "connector.feed",
          event: {
            event: "pane.closed",
            data: { pane_id: PANE_ID, workspace_id: WORKSPACE_ID },
          },
        }));
        reply = {
          type: "connector.action.reply",
          requestId: actionRequest.requestId,
          action: "pane.close",
          outcome: "ok",
          result: { accepted: true },
        };
      } else if (actionRequest.action === "pane.resize") {
        reply = {
          type: "connector.action.reply",
          requestId: actionRequest.requestId,
          action: "pane.resize",
          outcome: "ok",
          result: {
            columns: actionRequest.payload.columns,
            rows: actionRequest.payload.rows,
            outcome: "applied",
            requested: {
              columns: actionRequest.payload.columns,
              rows: actionRequest.payload.rows,
            },
            confirmed: "rows",
          },
        };
      }
      if (reply !== undefined) {
        control?.send(serializeFrame(reply));
      }
    });
    control.send(serializeFrame({
      type: "connector.hello",
      protocolVersion: CONNECTOR_PROTOCOL_VERSION,
      forkCommit: "8504e5cf4fd5cc0cbe7558fd730be42f6fab3dc8",
      daemonProtocolVersion: 20,
      capabilities: [
        "pane.input",
        "agent.prompt",
        "pane.keys",
        "pane.read",
        "pane.close",
        "pane.resize",
        "pane.processes",
        "process.status",
      ],
    }));
    control.send(serializeFrame({ type: "connector.feed.status", status: "feed-available" }));
    await waitFor(() => uplinkFrames.some((frame) => frame.type === "connector.fence"), "initial control fence");

    browser = await openLocalPage(sidecar.address.port, VALID_TOKEN);
    browser.on("message", (data: RawData) => {
      browserMessages.push(JSON.parse(decodeSocketText(data)) as ServerMessage);
    });
    const browserIdentity = await runClientHello(browser, {
      requestId: "fence-window-hello",
      protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
      capabilities: [LEASE_RENEW_CAPABILITY],
      timeoutMilliseconds: 500,
    });
    browser.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "fence-window-feed" }));
    control.send(serializeFrame({
      type: "connector.feed",
      event: {
        event: "agent.list",
        agents: [{
          terminal_id: AGENT_ID,
          agent_status: action.startsWith("answer") ? "blocked" : "working",
          agent: "codex",
          name: "fence-window-agent",
          agent_session: { source: "herdr:codex", agent: "codex", kind: "id", value: SESSION_ID },
          pane_id: PANE_ID,
          workspace_id: WORKSPACE_ID,
        }],
      },
    }));
    await waitFor(
      () => browserMessages.some((message) => message.type === "agent.feed.status"
        && message.nodeId === NODE_ID && message.status === "feed-available"),
      "remote feed readiness",
    );
    await waitFor(
      () => browserMessages.some((message) => message.type === "agent.state"
        && message.nodeId === NODE_ID && message.agentId === AGENT_ID),
      "remote target state",
    );
    if (action.startsWith("answer")) {
      await waitFor(
        () => browserMessages.some((message) => message.type === "agent.state"
          && message.nodeId === NODE_ID && message.agentId === AGENT_ID
          && message.questionId !== null),
        "remote question state",
      ).catch((failure: unknown) => {
        throw new Error(`${String(failure)}; browserMessages=${JSON.stringify(browserMessages)}; actions=${JSON.stringify(actionRequests)}`);
      });
    }

    otherBrowser = await openLocalPage(sidecar.address.port, VALID_TOKEN);
    otherBrowser.on("message", (data: RawData) => {
      otherBrowserMessages.push(JSON.parse(decodeSocketText(data)) as ServerMessage);
    });
    await runClientHello(otherBrowser, {
      requestId: "fence-window-barrier-hello",
      protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
      capabilities: [LEASE_RENEW_CAPABILITY],
      timeoutMilliseconds: 500,
    });
    // Open both signed-in browsers before freezing incidental deadlines.
    context.mock.timers.enable({ apis: ["setTimeout"] });
    otherBrowser.send(JSON.stringify({
      type: "lease.claim",
      requestId: "fence-window-local-lease",
      nodeId: "node-compose",
      sessionId: LOCAL_SESSION_ID,
    }));
    await waitFor(
      () => otherBrowserMessages.some((message) => message.type === "lease.granted"
        && message.requestId === "fence-window-local-lease"),
      "local barrier lease",
    );
    const localLease = otherBrowserMessages.find((message) => message.type === "lease.granted"
      && message.requestId === "fence-window-local-lease");
    assert.ok(localLease !== undefined && localLease.type === "lease.granted");

    browser.send(JSON.stringify({
      type: "lease.claim",
      requestId: "fence-window-remote-lease",
      nodeId: NODE_ID,
      sessionId: SESSION_ID,
    }));
    await waitFor(
      () => browserMessages.some((message) => message.type === "lease.granted"
        && message.requestId === "fence-window-remote-lease"),
      "remote lease",
    );
    holdAcknowledgements = true;
    const authority = sidecar.connectorUplink?.["authority"];
    assert.ok(authority);
    authority.credentialGenerationChanged([NODE_ID]);
    await waitFor(() => heldFences.length > 0, "held fence acknowledgement");
    const remoteLease = browserMessages.find((message) => message.type === "lease.granted"
      && message.requestId === "fence-window-remote-lease");
    assert.ok(remoteLease !== undefined && remoteLease.type === "lease.granted");
    const questionState = browserMessages.find((message) => message.type === "agent.state"
      && message.nodeId === NODE_ID && message.agentId === AGENT_ID && message.questionId !== null);

    const actionRequestId = `fence-window-${action}`;
    const readinessTimerCallsBeforeAction = readinessGate?.timerCalls;
    if (action.startsWith("answer")) {
      assert.ok(questionState !== undefined && questionState.type === "agent.state"
        && questionState.questionId !== null);
      browser.send(JSON.stringify({
        type: "agent.question.answer",
        requestId: actionRequestId,
        nodeId: NODE_ID,
        sessionId: SESSION_ID,
        agentId: AGENT_ID,
        questionId: questionState.questionId,
        epoch: remoteLease.epoch,
        answer: action === "answer.keys" ? "Primary path" : "fence window probe",
      }));
    } else if (action === "kill") {
      const state = browserMessages.find((message) => message.type === "agent.state"
        && message.nodeId === NODE_ID && message.agentId === AGENT_ID);
      assert.ok(state !== undefined && state.type === "agent.state");
      browser.send(JSON.stringify({
        type: "agent.kill",
        requestId: actionRequestId,
        nodeId: NODE_ID,
        sessionId: SESSION_ID,
        agentId: AGENT_ID,
        occurrenceId: state.occurrenceId,
        paneId: PANE_ID,
        epoch: remoteLease.epoch,
      }));
    } else {
      browser.send(JSON.stringify({
        type: "pane.resize",
        requestId: actionRequestId,
        nodeId: NODE_ID,
        sessionId: SESSION_ID,
        paneId: PANE_ID,
        epoch: remoteLease.epoch,
        geometry: { width: 80, height: 24 },
      }));
    }

    otherBrowser.send(JSON.stringify({
      type: "session.keys",
      requestId: "fence-window-barrier",
      nodeId: "node-compose",
      sessionId: LOCAL_SESSION_ID,
      epoch: localLease.epoch,
      data: "down",
    }));
    await waitFor(
      () => otherBrowserMessages.some((message) => message.requestId === "fence-window-barrier"),
      "barrier after the remote mutation was routed",
    );
    return {
      action,
      actionRequests,
      diagnostics,
      readinessTimerCalls: () => readinessGate?.timerCalls ?? 0,
      readinessTimerCallsBeforeAction,
      browserMessages,
      browserIdentity,
      browser,
      control,
      daemon,
      otherBrowser,
      heldFences,
      actionRequestId,
      remoteLease,
      sidecar,
      uplinkFrames,
      release: () => {
        const currentFence = heldFences.at(-1);
        assert.notEqual(currentFence, undefined);
        holdAcknowledgements = false;
        control?.send(serializeFrame({
          type: "connector.fence.ack",
          fence: currentFence,
          legId: "fence-window-control",
          daemonGeneration: 1,
        }));
      },
      cleanup: async () => {
        context.mock.timers.reset();
        if (otherBrowser !== undefined) await closeWebSocket(otherBrowser);
        if (browser !== undefined) await closeWebSocket(browser);
        control?.close();
        await sidecar.close();
        await daemon.close();
        await rm(root, { recursive: true, force: true });
      },
    };
  } catch (error: unknown) {
    context.mock.timers.reset();
    if (otherBrowser !== undefined) await closeWebSocket(otherBrowser).catch(() => undefined);
    if (browser !== undefined) await closeWebSocket(browser).catch(() => undefined);
    control?.close();
    await sidecar.close();
    await daemon.close();
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

async function assertReleased(rig: Awaited<ReturnType<typeof openProbe>>, expectedAction: UplinkActionName): Promise<void> {
  rig.release();
  await waitFor(
    () => rig.actionRequests.filter((request) => request.action === expectedAction).length === 1,
    `${expectedAction} dispatch after fence acknowledgement`,
  );
  await waitFor(
    () => rig.browserMessages.some((message) => message.requestId === rig.actionRequestId
      && message.type !== "error"),
    `${rig.action} response after fence acknowledgement`,
  );
  assert.equal(rig.actionRequests.filter((request) => request.action === expectedAction).length, 1);
}

async function waitForMutationPortBarrier(
  rig: Awaited<ReturnType<typeof openProbe>>,
  expectedAction: UplinkActionName,
  description: string,
): Promise<void> {
  const timerCallsBeforeAction = rig.readinessTimerCallsBeforeAction ?? 0;
  await waitFor(
    () => rig.readinessTimerCalls() > timerCallsBeforeAction
      || rig.actionRequests.some((request) => request.action === expectedAction)
      || rig.browserMessages.some((message) => message.requestId === rig.actionRequestId),
    `${description} entered its mutation port`,
  );
}

async function waitForReadinessTimerArmed(
  rig: Awaited<ReturnType<typeof openProbe>>,
  description: string,
): Promise<void> {
  const timerCallsBeforeAction = rig.readinessTimerCallsBeforeAction ?? 0;
  await waitFor(
    () => rig.readinessTimerCalls() > timerCallsBeforeAction,
    `${description} readiness timer`,
  );
}

void test("a held pane.keys answer dispatches only after the fence acknowledgement", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  let timerCalls = 0;
  const rig = await openProbe(context, "answer.keys", {
    clock: () => 0,
    timer: () => {
      timerCalls += 1;
      return () => undefined;
    },
    get timerCalls() { return timerCalls; },
    get pendingTimers() { return timerCalls; },
    trigger: () => undefined,
  });
  try {
    await waitForMutationPortBarrier(rig, "pane.keys", "pane.keys answer");
    assert.equal(rig.browserMessages.find((message) => message.requestId === rig.actionRequestId), undefined);
    assert.deepEqual(rig.actionRequests.filter((request) => request.action === "pane.keys"), []);
    await assertReleased(rig, "pane.keys");
  } finally {
    await rig.cleanup();
  }
});

void test("a held pane.close dispatches only after the fence acknowledgement", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  let timerCalls = 0;
  const rig = await openProbe(context, "kill", {
    clock: () => 0,
    timer: () => {
      timerCalls += 1;
      return () => undefined;
    },
    get timerCalls() { return timerCalls; },
    get pendingTimers() { return timerCalls; },
    trigger: () => undefined,
  });
  try {
    await waitForMutationPortBarrier(rig, "pane.close", "pane.close kill");
    assert.ok(rig.diagnostics.some((message) => typeof message === "string" && message.includes('"action":"kill-capture"')), "kill capture reaches the composed diagnostic sink");
    assert.equal(rig.browserMessages.find((message) => message.requestId === rig.actionRequestId), undefined);
    assert.deepEqual(rig.actionRequests.filter((request) => request.action === "pane.close"), []);
    await assertReleased(rig, "pane.close");
  } finally {
    await rig.cleanup();
  }
});

void test("answer fence timeout returns machine-not-connected without dispatch on a frozen clock", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  let timerCallback: (() => void) | undefined;
  let timerCalls = 0;
  let pendingTimers = 0;
  const readinessGate = {
    clock: () => 0,
    timer: (callback: () => void) => {
      timerCalls += 1;
      pendingTimers += 1;
      timerCallback = callback;
      return () => {
        pendingTimers -= 1;
      };
    },
    trigger: () => {
      assert.notEqual(timerCallback, undefined);
      timerCallback?.();
    },
    get timerCalls() {
      return timerCalls;
    },
    get pendingTimers() {
      return pendingTimers;
    },
  };
  const rig = await openProbe(context, "answer.keys", readinessGate);
  try {
    await waitForReadinessTimerArmed(rig, "answer timeout");
    assert.equal(readinessGate.timerCalls - (rig.readinessTimerCallsBeforeAction ?? 0), 1);
    assert.equal(readinessGate.timerCalls, 1);
    assert.equal(readinessGate.pendingTimers, 1);
    readinessGate.trigger();
    await waitFor(
      () => rig.browserMessages.some((message) => message.requestId === rig.actionRequestId),
      "answer timeout response",
    );
    const response = rig.browserMessages.find((message) => message.requestId === rig.actionRequestId);
    assert.equal(response?.type, "error");
    assert.equal(response?.type === "error" ? response.code : undefined, "machine-not-connected");
    assert.equal(readinessGate.pendingTimers, 0);
    assert.deepEqual(rig.actionRequests.filter((request) => ["pane.keys", "pane.input"].includes(request.action)), []);
  } finally {
    await rig.cleanup();
  }
});
