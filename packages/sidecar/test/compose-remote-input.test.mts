import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test, { beforeEach } from "node:test";
import {
  PROTOCOL_VERSION_MAX,
  PROTOCOL_VERSION_MIN,
  SIDECAR_AUTH_SUBPROTOCOL,
  type AgentCliPresence,
  type ServerMessage,
} from "@cairn/contract";
import {
  CONNECTOR_PROTOCOL_VERSION,
  PROMPT_DELIVERY_DEADLINE_MILLISECONDS,
  decodeSocketText,
  machineSubprotocols,
  serializeFrame,
  type ConnectorActionRequestFrame,
  type UplinkActionName,
} from "@cairn/contract/fleet";
import { configSchema, type CairnConfig } from "@cairn/contract/config";
import type { Deadline } from "@cairn/herdr-client";
import WebSocket, { type RawData } from "ws";
import { apiErrorNoticeParent, composeSidecar, subscribePromptReconnect } from "../src/compose.ts";
import { FeedConsumer } from "../src/feed/consumer.ts";
import { crewNoticeTargets } from "../src/crew-notice.ts";
import { ScriptedFeedSource, agentList, rawAgent } from "./feed-question-harness.mts";
import {
  MachineAuthorityRegistry,
  type AuthorityCaller,
  type DispatchedSettlement,
} from "../src/connector-uplink/machine-authority.ts";
import { runClientHello } from "../src/handshake/hello.ts";
import { RemoteInputPort } from "../src/input/remote-port.ts";
import {
  SessionInputHandler,
  type SessionInputHandlerOptions,
  type InputAdmissionValidator,
} from "../src/input/index.ts";
import { LeaseRegistry } from "../src/lease/index.ts";
import {
  ALLOWED_ORIGIN,
  TEST_HANG_CEILING_MILLISECONDS,
  closeWebSocket,
  openWebSocket,
  withTestDeadline,
} from "./helpers.mts";
import { CompositionFeedServer } from "./composition-daemon-server.mts";
import { openUplinkSocket, waitFor } from "./connector-uplink-harness.mts";
import { useTemporaryStateHome } from "./private-file-fixtures.mts";

beforeEach(context => useTemporaryStateHome(context));

void test("the composed stop-notice route holds unread managers and resolves the designated director", () => {
  const source = new ScriptedFeedSource("127.0.0.1");
  const manager = new ScriptedFeedSource("::1");
  const feed = new FeedConsumer([source, manager], { heartbeatSilenceMs: TEST_HANG_CEILING_MILLISECONDS });
  try {
    source.open(1);
    manager.open(1);
    source.emit(agentList([rawAgent("orch", { role: "orchestrator" }), rawAgent("lane", { role: "lane", dispatch_roster_unavailable: true })]));
    const designation = { ref: { kind: "session" as const, node: manager.nodeId, value: JSON.stringify(["claude", "session-director"]) },
      label: "director", updatedAt: new Date(0).toISOString() };
    const route = (sessionId: string) => {
      const row = feed.getRoster({ completedOnly: true }).find(frame => frame.message.sessionId === sessionId);
      assert.ok(row);
      return apiErrorNoticeParent(feed, { ...row.message, nodeId: row.nodeId }, () => designation,
        subject => crewNoticeTargets(feed, subject, () => designation, () => ["agent-orch"], undefined, assert.fail));
    };
    assert.deepEqual(route("session-lane"), { kind: "wait" });
    assert.deepEqual(route("session-orch"), { kind: "wait" });
    manager.emit(agentList([rawAgent("director", { role: "director", agent_status: "idle" })]));
    assert.partialDeepStrictEqual(route("session-orch"), { kind: "found", target: { nodeId: manager.nodeId, sessionId: "session-director" } });
  } finally {
    feed.close();
  }
});

void test("the retry observer hears an operator write only when the connector confirms it", async () => {
  let accepted = false;
  const writes: string[] = [];
  const authority = { dispatch: () => ({ kind: "dispatched", settled: Promise.resolve({
    settlement: accepted ? { outcome: "ok", result: { accepted: true } } : { outcome: "refused", reason: { code: "daemon-refused" } },
  }) }) } as unknown as ConstructorParameters<typeof RemoteInputPort>[0]["authority"];
  const remote = new RemoteInputPort({ authority, capabilitiesFor: () => ["pane.keys"], callDeadlineMs: 200,
    onWrite: (_admission, keys) => writes.push(...keys ?? []) });
  const admission: InputAdmissionValidator = {
    inputAdmission: { nodeId: REMOTE_NODE_ID, sessionId: "session-a", paneId: REMOTE_PANE_ID, ownerId: "owner", epoch: 1, origin: "operator" },
    admit: () => ({ kind: "ok" }),
  };
  const write = () => remote.sendKeys(REMOTE_NODE_ID, REMOTE_PANE_ID, ["enter"], admission);
  await assert.rejects(write());
  assert.equal(writes.length, 0);
  accepted = true;
  await write();
  assert.deepEqual(writes, ["enter"]);
});

void test("guarded Escape requires the current connector to offer the check", async () => {
  const sent: unknown[] = [];
  const authority = { dispatch: (...args: unknown[]) => {
    sent.push(args[3]);
    return { kind: "dispatched", settled: Promise.resolve({ settlement: {
      outcome: "ok", result: { accepted: true, stopNotice: "A question is open" },
    } }) };
  } } as unknown as ConstructorParameters<typeof RemoteInputPort>[0]["authority"];
  let offered = false;
  const remote = new RemoteInputPort({ authority, isConnectedFor: () => true, callDeadlineMs: 200,
    capabilitiesFor: () => ["pane.keys"], guardedStopFor: () => offered });
  const admission: InputAdmissionValidator = {
    inputAdmission: { nodeId: REMOTE_NODE_ID, sessionId: "session-a", paneId: REMOTE_PANE_ID, ownerId: "owner", epoch: 1 },
    admit: () => ({ kind: "ok" }),
    guardedStop: true,
  };
  const stop = () => remote.sendKeys(REMOTE_NODE_ID, REMOTE_PANE_ID, ["escape"], admission);
  await assert.rejects(stop(), /Not sent/u);
  assert.deepEqual(sent, []);
  offered = true;
  assert.equal(await stop(), "A question is open");
  assert.deepEqual(sent, [{ paneId: REMOTE_PANE_ID, keys: ["escape"], stopSessionId: "session-a" }]);
});

void test("guarded Escape uses the connector refusal to explain why no key was sent", async () => {
  for (const [code, message] of [
    ["stop-approval-open", "An approval is open"],
    ["stop-question-open", "A question is open"],
    ["stop-menu-open", "A menu is open"],
    ["daemon-refused", "Not sent"],
  ]) {
    const authority = { dispatch: () => ({ kind: "dispatched", settled: Promise.resolve({
      settlement: { outcome: "refused", reason: { code } },
    }) }) } as unknown as ConstructorParameters<typeof RemoteInputPort>[0]["authority"];
    const remote = new RemoteInputPort({ authority, isConnectedFor: () => true, callDeadlineMs: 200,
      capabilitiesFor: () => ["pane.keys"], guardedStopFor: () => true });
    const admission: InputAdmissionValidator = {
      inputAdmission: { nodeId: REMOTE_NODE_ID, sessionId: "session-a", paneId: REMOTE_PANE_ID, ownerId: "owner", epoch: 1 },
      admit: () => ({ kind: "ok" }),
      guardedStop: true,
    };
    await assert.rejects(remote.sendKeys(REMOTE_NODE_ID, REMOTE_PANE_ID, ["escape"], admission), { message, routerCode: "validation-failed" });
  }
});

void test("Clear line needs the connector's offer, and its failures name no row", async () => {
  const sent: unknown[] = [];
  let settlement: unknown = { outcome: "ok", result: { accepted: true, inputLine: { rows: ["left"] } } };
  const authority = { dispatch: (...args: unknown[]) => {
    sent.push(args[3]);
    return { kind: "dispatched", settled: Promise.resolve({ settlement }) };
  } } as unknown as ConstructorParameters<typeof RemoteInputPort>[0]["authority"];
  let offered = false;
  const remote = new RemoteInputPort({ authority, isConnectedFor: () => true, callDeadlineMs: 200,
    capabilitiesFor: () => ["pane.keys"], clearLineFor: () => offered });
  const admission: InputAdmissionValidator = {
    inputAdmission: { nodeId: REMOTE_NODE_ID, sessionId: "session-a", paneId: REMOTE_PANE_ID, ownerId: "owner", epoch: 1 },
    admit: () => ({ kind: "ok" }),
    clearLineRows: ["SECRET draft"],
    expectedTerminalId: "term-a",
  };
  const clear = () => remote.sendKeys(REMOTE_NODE_ID, REMOTE_PANE_ID, ["ctrl+u"], admission);
  await assert.rejects(clear(), { message: "Not supported" });
  assert.deepEqual(sent, []);
  offered = true;
  assert.deepEqual(await clear(), { rows: ["left"] });
  assert.deepEqual(sent, [{ paneId: REMOTE_PANE_ID, keys: ["ctrl+u"], clearLine: { sessionId: "session-a", rows: ["SECRET draft"] },
    expectedTerminalId: "term-a" }]);
  for (const [outcome, code, message, routerCode] of [
    ["refused", "not-found", "Agent session changed", "not-found"],
    ["refused", "prompt-composer-unconfirmed", "Input line unreadable", "internal"],
    ["unknown", "transport-failed", "Clear unconfirmed", "delivery-unconfirmed"],
  ]) {
    settlement = { outcome, reason: { code } };
    await assert.rejects(clear(), { message, routerCode });
  }
});

// These connectors send no harness report, so every compared field reads unknown, not reported (CAI-2440).


const REMOTE_NODE_ID = "node-remote-compose";
const REMOTE_SECRET = "remote-compose-secret-value";
const REMOTE_PANE_ID = "remote-compose-pane";

type AuthorityActionPayload<TAction extends UplinkActionName> = Extract<
  ConnectorActionRequestFrame,
  Readonly<{ action: TAction }>
>["payload"];

type AuthorityDispatchOptions<TAction extends UplinkActionName> = Readonly<{
  deadline: Deadline;
  mutation: boolean;
  onLateOk?: (settlement: DispatchedSettlement<TAction>) => void;
  onSent?: (requestId: string) => void;
  holderKeys?: readonly string[];
}>;


function composeRemoteInputConfig(
  socketPath: string,
  statePath: string,
  credentialPath: string,
): CairnConfig {
  return configSchema.parse({
    sidecar: {
      bindHost: "127.0.0.1",
      port: 0,
      helloTimeoutMilliseconds: 500,
      allowedOrigins: [ALLOWED_ORIGIN],
      authToken: null,
      uplink: {
        initialTransitAllowanceMs: 0,
        maximumTransitAllowanceMs: 1,
        minimumActionBudgetMs: 1,
        lateReplyGraceMs: 1,
        maxPendingActions: 16,
      },
      fleet: {
        machines: [{ nodeId: REMOTE_NODE_ID, credentialPath }],
        statePath,
        uplink: { bindHost: "127.0.0.1", port: 0 },
      },
    },
    daemon: {
      baseUrl: "http://127.0.0.1:4000",
      stateFeedUrl: compositionDaemonStateFeedUrl(socketPath),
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
      daemonCallTimeoutMilliseconds: 10_000,
    },
    kill: { deadlineMilliseconds: 10_000, daemonCallTimeoutMilliseconds: 5_000 },
    feed: {
      heartbeatSilenceMilliseconds: 2_000,
      heartbeatIntervalMilliseconds: 1_000,
    },
    paths: { sessionRoot: "/sessions", corpusRoot: "/corpus" },
    tunnel: { name: "cairn" },
  });
}




void test("a restored member roster waits for its held fence acknowledgement before waking a prompt", async () => {
  const composer = await readFile(new URL("./fixtures/prompt/claude-windows-idle.txt", import.meta.url), "utf8");
  for (const first of ["roster", "ack", "live-leg"]) {
    const source = new ScriptedFeedSource(REMOTE_NODE_ID);
    const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 20_000 });
    const authority = new MachineAuthorityRegistry({ sendOnControlLeg: () => true });
    const leg = {};
    const listening = Promise.withResolvers<void>();
    const leases = new LeaseRegistry({ ttlMs: 10_000, schedule: () => () => undefined });
    const lease = leases.claim({ nodeId: REMOTE_NODE_ID, sessionId: "session-remote" }, "owner", "claim");
    assert.equal(lease.type, "lease.granted");
    let connected = first === "live-leg";
    let writes = 0;
    let wakeCount = 0;
    source.open(1);
    source.emit(agentList([rawAgent("remote")]));
    source.close("uplink disconnected");
    try {
      authority.controlAdmitted(REMOTE_NODE_ID, leg);
      source.open(2);
      const roster = () => source.emit(agentList([rawAgent("remote")]));
      const acknowledge = () => assert.equal(authority.fenceAcknowledged(REMOTE_NODE_ID, leg, {
        type: "connector.fence.ack", fence: authority.announcedFence(REMOTE_NODE_ID), legId: "returning-leg", daemonGeneration: 1,
      }).accepted, true);
      if (first === "live-leg") roster();
      const options = {
        leases, locator: consumer, isConnectedFor: () => connected,
        isReadyForPrompt: () => authority.controlReadiness(REMOTE_NODE_ID).acknowledgedFence !== undefined,
        onReconnect: (nodeId: string, wake: () => void) => {
          const stop = subscribePromptReconnect(consumer, authority, nodeId, () => { wakeCount += 1; wake(); });
          listening.resolve();
          return stop;
        },
        observer: { readRecent: () => Promise.resolve().then(() => {
          assert.notEqual(authority.controlReadiness(REMOTE_NODE_ID).acknowledgedFence, undefined, "baseline must wait for the current fence acknowledgement");
          return writes === 0 ? composer : `hello\n${composer}`;
        }) },
        port: { sendText: () => Promise.reject(new Error("unexpected text")), sendKeys: () => Promise.reject(new Error("unexpected keys")), submitPrompt: () => { writes += 1; return Promise.resolve(); } },
        deliveryTimeoutMs: 500, pollIntervalMs: 10, observationLines: 40, now: () => 0, timer: () => () => undefined,
      } satisfies SessionInputHandlerOptions;
      const pending = new SessionInputHandler(options).handleClientMessage({ type: "session.prompt", requestId: "held-ack", nodeId: REMOTE_NODE_ID, sessionId: "session-remote", epoch: lease.epoch, prompt: "hello" }, "owner");
      await Promise.race([listening.promise, pending.then((response) => assert.fail(`${first}: prompt settled before its held acknowledgement: ${JSON.stringify(response)}`))]);
      connected = true;
      if (first === "roster") roster();
      else if (first === "ack") acknowledge();
      assert.equal(wakeCount, 0, "one restored signal cannot authorize the baseline read");
      if (first !== "ack") acknowledge();
      else roster();
      assert.equal((await withTestDeadline(pending, "roster and acknowledged fence")).type, "prompt.accepted");
      assert.equal(wakeCount, 1);
      assert.equal(writes, 1);
    } finally { consumer.close(); }
  }
});

void test("input is refused without dispatch when the lease changes during fence readiness", async () => {
  const dispatchedActions: UplinkActionName[] = [];
  let currentLeaseOwner = "safety-owner-a";
  let readinessSignalRequested = false;
  const authority = new MachineAuthorityRegistry({ sendOnControlLeg: () => true });
  const controlLeg = {};
  authority.controlAdmitted(REMOTE_NODE_ID, controlLeg);
  const dispatchAuthority: MachineAuthorityRegistry["dispatch"] = <TAction extends UplinkActionName>(
    _nodeId: string,
    _caller: AuthorityCaller,
    action: TAction,
    payload: AuthorityActionPayload<TAction>,
    options: AuthorityDispatchOptions<TAction>,
  ) => {
    void payload;
    void options;
    dispatchedActions.push(action);
    return { kind: "refused", reason: "not-authorized" };
  };
  const inputAuthority = {
    dispatch: dispatchAuthority,
    waitForCurrentFenceAcknowledgement: (nodeId: string) => {
      readinessSignalRequested = true;
      return authority.waitForCurrentFenceAcknowledgement(nodeId);
    },
  };
  const remote = new RemoteInputPort({
    authority: inputAuthority,
    capabilitiesFor: () => {
      if (!readinessSignalRequested) {
        currentLeaseOwner = "safety-owner-b";
      }
      return ["pane.keys"];
    },
    isConnectedFor: () => true,
    callDeadlineMs: 200,
  });
  const admission: InputAdmissionValidator = {
    inputAdmission: {
      nodeId: REMOTE_NODE_ID,
      sessionId: "safety-session",
      paneId: REMOTE_PANE_ID,
      ownerId: "safety-owner-a",
      epoch: 1,
    },
    admit: () => currentLeaseOwner === "safety-owner-a"
      ? { kind: "ok" }
      : { kind: "stale-owner", ownerId: currentLeaseOwner, epoch: 2 },
  };

  const pendingInput = remote.sendKeys(REMOTE_NODE_ID, REMOTE_PANE_ID, ["left"], admission);
  currentLeaseOwner = "safety-owner-b";
  const currentFence = authority.inspect(REMOTE_NODE_ID).fence;
  const acknowledgement = authority.fenceAcknowledged(REMOTE_NODE_ID, controlLeg, {
    type: "connector.fence.ack",
    fence: currentFence,
    legId: "safety-control-leg",
    daemonGeneration: 1,
  });
  assert.equal(acknowledgement.accepted, true);
  await assert.rejects(pendingInput, (failureValue: unknown) => {
    if (!(failureValue instanceof Error)) {
      return false;
    }
    assert.equal((failureValue as Error & { routerCode?: unknown }).routerCode, "internal");
    assert.deepEqual(
      (failureValue as Error & { admissionVerdict?: unknown }).admissionVerdict,
      { kind: "stale-owner", ownerId: "safety-owner-b", epoch: 2 },
    );
    return true;
  });
  assert.deepEqual(dispatchedActions, [], "a previous holder is not dispatched after the lease changes");
});

function compositionDaemonSocketPath(root: string): string {
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\${basename(root)}`;
  }
  return join(root, "daemon.sock");
}

function compositionDaemonStateFeedUrl(socketPath: string): string {
  if (process.platform === "win32") {
    const normalizedSocketPath = socketPath.replaceAll("\\", "/");
    return `unix:///${encodeURIComponent(normalizedSocketPath.slice(1))}`;
  }
  return `unix://${socketPath}`;
}

void test("composition relays each connector hello's launch models to the browser for that machine", async () => {
  const root = await mkdtemp(join(tmpdir(), "cairn-compose-launch-models-"));
  const credentialPath = join(root, "remote.json");
  await writeFile(credentialPath, JSON.stringify({ nodeId: REMOTE_NODE_ID, secret: REMOTE_SECRET }), "utf8");
  const daemonSocketPath = compositionDaemonSocketPath(root);
  const daemon = new CompositionFeedServer(daemonSocketPath, { agents: [] });
  await daemon.ready();
  let sidecar: Awaited<ReturnType<typeof composeSidecar>> | undefined;
  let browser: WebSocket | undefined;
  const controls: WebSocket[] = [];
  const diagnostics: unknown[] = [];
  try {
    sidecar = await composeSidecar(
      composeRemoteInputConfig(daemonSocketPath, join(root, "state", "fleet-revocation.json"), credentialPath),
      { onDiagnostic: (message) => diagnostics.push(message) },
    );
    const uplink = sidecar.connectorUplink;
    if (uplink === undefined) {
      throw new Error("remote composition did not create an uplink");
    }
    browser = await openWebSocket(sidecar, [SIDECAR_AUTH_SUBPROTOCOL]);
    const browserMessages: ServerMessage[] = [];
    browser.on("message", (data: RawData) => {
      browserMessages.push(JSON.parse(decodeSocketText(data)) as ServerMessage);
    });
    await runClientHello(browser, {
      requestId: "compose-launch-models-hello",
      protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
      capabilities: [],
      timeoutMilliseconds: 500,
    });
    browser.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "compose-launch-models-feed" }));

    const connect = async (launchModels: Readonly<Record<string, readonly string[]>>, agentCliPresence?: AgentCliPresence, geminiKind?: true, codexModelEfforts?: readonly object[], strictInputLine?: true): Promise<WebSocket> => {
      const control = await openUplinkSocket(() => undefined, uplink.address().port, machineSubprotocols(REMOTE_SECRET));
      controls.push(control);
      control.send(serializeFrame({
        type: "connector.hello",
        protocolVersion: CONNECTOR_PROTOCOL_VERSION,
        forkCommit: "8504e5cf4fd5cc0cbe7558fd730be42f6fab3dc8",
        daemonProtocolVersion: 20,
        launchModels,
        ...(strictInputLine === true ? { strictInputLine, capabilities: ["agent.prompt"] as const } : {}),
        ...(codexModelEfforts === undefined ? {} : { codexModelEfforts }),
        ...(agentCliPresence === undefined ? {} : { agentCliPresence }), ...(geminiKind === undefined ? {} : { geminiKind }),
      }));
      control.send(serializeFrame({ type: "connector.feed.status", status: "feed-available" }));
      return control;
    };
    const latestRemoteLaunchModels = (): unknown => browserMessages.findLast(
      (message) => message.type === "agent.feed.status"
        && message.nodeId === REMOTE_NODE_ID
        && message.status === "feed-available",
    )?.launchModels;

    const latestPresence = (): unknown => browserMessages.findLast((message) => message.type === "agent.feed.status"
      && message.nodeId === REMOTE_NODE_ID && message.status === "feed-available")?.agentCliPresence;
    const efforts = [{ model: "gpt-6-luna", efforts: ["low", "max"] }];
    const first = await connect({ codex: ["gpt-6.2-sol", "gpt-6-luna"] }, { claude: "missing", codex: "present" }, undefined, efforts, true);
    await waitFor(() => JSON.stringify(latestRemoteLaunchModels()) === JSON.stringify({ codex: ["gpt-6.2-sol", "gpt-6-luna"] }), "the first hello's launch models in the browser feed");
    assert.deepEqual(browserMessages.findLast((message) => message.type === "agent.feed.status"
      && message.nodeId === REMOTE_NODE_ID && message.status === "feed-available")?.codexModelEfforts, efforts);
    assert.deepEqual(latestPresence(), { claude: "missing", codex: "present" });
    assert.equal(uplink.strictInputLineFor(REMOTE_NODE_ID), true);
    await closeWebSocket(first);
    const second = await connect({ claude: ["opus"], codex: ["gpt-7"] }, { claude: "present", codex: "missing" });
    await waitFor(() => JSON.stringify(latestRemoteLaunchModels()) === JSON.stringify({ claude: ["opus"], codex: ["gpt-7"] }), "the second hello's launch models in the browser feed");
    assert.deepEqual(latestPresence(), { claude: "present", codex: "missing" });
    assert.equal(uplink.strictInputLineFor(REMOTE_NODE_ID), false);
    await closeWebSocket(second);
    const legacy = await connect({ zed: ["example-model"], gemini: ["gemini-4-neon"], claude: [], codex: ["gpt-7.1"] });
    await waitFor(
      () => JSON.stringify(latestRemoteLaunchModels()) === JSON.stringify({ codex: ["gpt-7.1"] }),
      "a hello naming an unknown kind still connecting and relaying its known kinds",
    );
    assert.equal(latestPresence(), undefined);
    await closeWebSocket(legacy);
    const negotiated = await connect({ claude: ["opus"] }, { gemini: "present" }, true);
    const latestRouteModels = (): unknown => browserMessages.findLast(
      (message) => message.type === "agent.feed.status" && message.nodeId === REMOTE_NODE_ID && message.status === "feed-available",
    )?.geminiRouteModels;
    negotiated.send(serializeFrame({ type: "connector.heartbeat", nonce: "models", sentAtMilliseconds: 0,
      launchModels: { gemini: ["gemini-4-neon"], muse: ["muse-spark-1.3"] },
      geminiRouteModels: { gateway: ["gemini-helium", "gemini-4-neon"], "own-login": ["gemini-4-neon-high", "gemini-4-carbon-high"] } }));
    await waitFor(() => JSON.stringify(latestRemoteLaunchModels()) === JSON.stringify({ claude: ["opus"], muse: ["muse-spark-1.3"], gemini: ["gemini-4-neon"] }), "negotiated models in the browser feed");
    await waitFor(() => JSON.stringify(latestRouteModels()) === JSON.stringify({
      gateway: ["gemini-helium", "gemini-4-neon"], "own-login": ["gemini-4-neon-high", "gemini-4-carbon-high"],
    }), "both Gemini route model lists in the browser feed");
    negotiated.send(serializeFrame({ type: "connector.heartbeat", nonce: "models-own", sentAtMilliseconds: 1,
      geminiRouteModels: { "own-login": ["gemini-4-neon-high"] } }));
    await waitFor(() => JSON.stringify(latestRouteModels()) === JSON.stringify({ "own-login": ["gemini-4-neon-high"] }), "failed gateway list dropped");
    negotiated.send(serializeFrame({ type: "connector.heartbeat", nonce: "models-gone", sentAtMilliseconds: 2,
      geminiRouteModelsWithdrawn: true }));
    await waitFor(() => latestRouteModels() === undefined, "withdrawn Gemini route model lists");
    assert.ok(diagnostics.some((message) => String(message).includes(
      `connector ${REMOTE_NODE_ID} hello: launch models ignored (zed: unknown agent kind; claude: empty list)`,
    )));
  } finally {
    if (browser !== undefined) {
      await closeWebSocket(browser);
    }
    for (const control of controls) {
      await closeWebSocket(control);
    }
    await sidecar?.close();
    await daemon.close();
    await rm(root, { force: true, recursive: true });
  }
});

void test("a prompt refused while waiting for the fence logs its settlement line with the browser request", async () => {
  for (const row of [
    { fenceAcknowledged: false, admit: { kind: "ok" } as const, code: "machine-not-connected" },
    { fenceAcknowledged: true, admit: { kind: "stale-owner", ownerId: "fence-owner-b", epoch: 2 } as const, code: "stale-owner" },
  ]) {
  const diagnostics: string[] = [];
  const authority = new MachineAuthorityRegistry({ sendOnControlLeg: () => true, onDiagnostic: (message) => diagnostics.push(String(message)) });
  const controlLeg = {};
  authority.controlAdmitted(REMOTE_NODE_ID, controlLeg);
  if (row.fenceAcknowledged) {
    authority.fenceAcknowledged(REMOTE_NODE_ID, controlLeg, { type: "connector.fence.ack", fence: authority.inspect(REMOTE_NODE_ID).fence, legId: "fence-leg", daemonGeneration: 1 });
  }
  const remote = new RemoteInputPort({
    authority,
    capabilitiesFor: () => ["agent.prompt"],
    isConnectedFor: () => true,
    callDeadlineMs: 200,
    timer: (callback) => {
      callback();
      return () => undefined;
    },
  });
  const admission: InputAdmissionValidator = {
    inputAdmission: { nodeId: REMOTE_NODE_ID, sessionId: "fence-session", paneId: REMOTE_PANE_ID, ownerId: "fence-owner", epoch: 1 },
    admit: () => row.admit,
  };
  await assert.rejects(remote.submitPrompt(REMOTE_NODE_ID, REMOTE_PANE_ID, "secret prompt words", admission, undefined, undefined, { composerGuard: true, requestId: "browser-request-9" }));
  assert.deepEqual(diagnostics.filter((line) => line.startsWith("action agent.prompt")).map((line) => line.replace(/after \d+ ms/u, "after N ms")), [
    `action agent.prompt none settled refused code ${row.code} after N ms browser request browser-request-9`,
  ]);
  }
});

void test("a prompt that requires an idle empty composer is sent only to a connector that offers the check, and returns its mark", async () => {
  for (const offered of [false, true]) {
    const sent: unknown[] = [];
    const authority = { dispatch: (...args: unknown[]) => {
      sent.push(args[3]);
      return { kind: "dispatched", settled: Promise.resolve({ settlement: { outcome: "ok", result: { accepted: true, transcriptMark: 9 } } }) };
    } } as unknown as ConstructorParameters<typeof RemoteInputPort>[0]["authority"];
    const remote = new RemoteInputPort({ authority, isConnectedFor: () => true, callDeadlineMs: 200,
      capabilitiesFor: () => offered ? ["agent.prompt", "agent.command.proof"] : ["agent.prompt"] });
    const admission: InputAdmissionValidator = {
      inputAdmission: { nodeId: REMOTE_NODE_ID, sessionId: "claude-session", paneId: REMOTE_PANE_ID, ownerId: "owner", epoch: 1 },
      admit: () => ({ kind: "ok" }),
    };
    const marks: number[] = [];
    const submitted = remote.submitPrompt(REMOTE_NODE_ID, REMOTE_PANE_ID, "/mcp reconnect cairn-corpus", admission, undefined, undefined,
      { requireIdleEmpty: { claudeSessionId: "claude-session", onMark: (mark) => marks.push(mark) } });
    if (offered) await submitted;
    else await assert.rejects(submitted, /update Harborwall on that machine/u);
    assert.deepEqual(sent, offered ? [{ paneId: REMOTE_PANE_ID, text: "/mcp reconnect cairn-corpus", requireIdleEmpty: { claudeSessionId: "claude-session" } }] : []);
    assert.deepEqual(marks, offered ? [9] : []);
  }
});

void test("a marked command never reaches a machine lacking command support and a missing receipt stays unknown", async () => {
  const sent: unknown[] = [];
  let offered = false;
  const authority = { dispatch: (...args: unknown[]) => {
    sent.push(args[3]);
    return { kind: "dispatched", settled: Promise.resolve({ settlement: { outcome: "unknown", reason: "timeout" } }) };
  } } as unknown as ConstructorParameters<typeof RemoteInputPort>[0]["authority"];
  const remote = new RemoteInputPort({ authority, isConnectedFor: () => true, callDeadlineMs: 200,
    capabilitiesFor: () => ["agent.prompt", "agent.command.proof"], sessionCommandsFor: () => offered });
  const admission: InputAdmissionValidator = {
    inputAdmission: { nodeId: REMOTE_NODE_ID, sessionId: "claude-session", paneId: REMOTE_PANE_ID, ownerId: "owner", epoch: 1 },
    expectedTerminalId: "terminal-a",
    admit: () => ({ kind: "ok" }),
  };
  const send = () => remote.submitPrompt(REMOTE_NODE_ID, REMOTE_PANE_ID, "/model haiku", admission, undefined, undefined,
    { requireIdleEmpty: { claudeSessionId: "claude-session", sessionCommand: true } });
  await assert.rejects(send(), /Not supported/u);
  assert.deepEqual(sent, []);
  offered = true;
  await assert.rejects(send(), { routerCode: "delivery-unconfirmed" });
  assert.deepEqual(sent, [{ paneId: REMOTE_PANE_ID, text: "/model haiku",
    expectedAgent: { terminalId: "terminal-a", sessionId: "claude-session" },
    requireIdleEmpty: { claudeSessionId: "claude-session", sessionCommand: true } }]);
});

for (const { title, origin, offered, command, marked } of [
  { title: "the operator's prompt carries the input line check", origin: "operator", offered: true, marked: true },
  { title: "the operator's session command carries the input line check", origin: "operator", offered: true, command: true, marked: true },
  { title: "an agent's prompt carries no input line check", origin: "automation", offered: true, marked: false },
  { title: "a machine without Clear line is asked for no check", origin: "operator", offered: false, marked: false },
] as const) {
  void test(title, async () => {
    const sent: Record<string, unknown>[] = [];
    const inputLine = { rows: ["half a draft"] };
    const authority = { dispatch: (...args: unknown[]) => {
      sent.push(args[3] as Record<string, unknown>);
      return { kind: "dispatched", settled: Promise.resolve({ settlement: { outcome: "refused", reason: { code: "prompt-draft-present", inputLine } } }) };
    } } as unknown as ConstructorParameters<typeof RemoteInputPort>[0]["authority"];
    const remote = new RemoteInputPort({ authority, isConnectedFor: () => true, callDeadlineMs: 200,
      capabilitiesFor: () => ["agent.prompt", "agent.command.proof"], sessionCommandsFor: () => true, clearLineFor: () => offered });
    const admission: InputAdmissionValidator = {
      inputAdmission: { nodeId: REMOTE_NODE_ID, sessionId: "session-a", paneId: REMOTE_PANE_ID, ownerId: "owner", epoch: 1, origin },
      admit: () => ({ kind: "ok" }),
    };
    const send = remote.submitPrompt(REMOTE_NODE_ID, REMOTE_PANE_ID, command === true ? "/model" : "do it", admission, undefined, undefined,
      command === true ? { requireIdleEmpty: { claudeSessionId: "session-a", sessionCommand: true } } : undefined);
    await assert.rejects(send, (failure: Error & { inputLine?: unknown; nothingTyped?: boolean }) => {
      assert.deepEqual([failure.inputLine, failure.nothingTyped], [inputLine, true]);
      assert.match(failure.message, /Input line has text$/u);
      return true;
    });
    assert.equal(sent[0]?.inputLineCheck, marked ? true : undefined);
  });
}

void test("submitPrompt forwards delivery, requests verifySubmission for queued text, omits it for queued images, and preserves not-proven refusals", async () => {
  const sent: Record<string, unknown>[] = [];
  const authority = { dispatch: (...args: unknown[]) => {
    sent.push(args[3] as Record<string, unknown>);
    const refusal = sent.length === 4
      ? { outcome: "refused", reason: { code: "prompt-delivery-not-proven", cause: "Photo delivery \"now\" is not proven for codex on darwin" } }
      : sent.length === 2
        ? { outcome: "ok", result: { accepted: true, attachmentPaths: ["/tmp/img.png"] } }
        : { outcome: "ok", result: { accepted: true } };
    return { kind: "dispatched", settled: Promise.resolve({ settlement: refusal }) };
  } } as unknown as ConstructorParameters<typeof RemoteInputPort>[0]["authority"];
  const remote = new RemoteInputPort({ authority, isConnectedFor: () => true, callDeadlineMs: 200,
    capabilitiesFor: () => ["agent.prompt"], clearLineFor: () => true, promptAttachmentsFor: () => true });
  const admission: InputAdmissionValidator = {
    inputAdmission: { nodeId: REMOTE_NODE_ID, sessionId: "session-a", paneId: REMOTE_PANE_ID, ownerId: "owner", epoch: 1, origin: "operator" },
    admit: () => ({ kind: "ok" }),
  };

  await remote.submitPrompt(REMOTE_NODE_ID, REMOTE_PANE_ID, "queue this", admission, undefined, undefined, { composerGuard: false, delivery: "queue" });
  await remote.submitPrompt(REMOTE_NODE_ID, REMOTE_PANE_ID, "queue image", admission, undefined, [{ data: "iVBORw0KGgo=" }], { composerGuard: false, delivery: "queue" });
  await remote.submitPrompt(REMOTE_NODE_ID, REMOTE_PANE_ID, "send now", admission, undefined, undefined, { composerGuard: false, delivery: "now" });
  await assert.rejects(
    remote.submitPrompt(REMOTE_NODE_ID, REMOTE_PANE_ID, "photo", admission, undefined, undefined, { composerGuard: false, delivery: "now" }),
    (failure: Error & { nothingTyped?: boolean }) => failure.nothingTyped === true && /not proven/u.test(failure.message),
  );

  assert.equal(sent[0]?.delivery, "queue");
  assert.equal(sent[0]?.verifySubmission, true);
  assert.equal(sent[1]?.delivery, "queue");
  assert.equal(sent[1]?.verifySubmission, undefined);
  assert.equal(sent[2]?.delivery, "now");
  assert.equal(sent[2]?.verifySubmission, true);
});

void test("SessionInputHandler requests verifySubmission for queued text, omits it for queued images, and returns delivery-unconfirmed Prompt not submitted on held", async () => {
  const source = new ScriptedFeedSource(REMOTE_NODE_ID);
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 20_000 });
  source.open();
  source.emit(agentList([rawAgent("queue-held", { pane_id: REMOTE_PANE_ID, terminal_id: "terminal-queue-held", agent_status: "working" })]));
  const leases = new LeaseRegistry({ ttlMs: 20_000, schedule: () => () => undefined, onListenerError: () => undefined });
  const grant = leases.claim({ nodeId: REMOTE_NODE_ID, sessionId: "session-queue-held" }, "owner", "claim-held");
  assert.equal(grant.type, "lease.granted");
  if (grant.type !== "lease.granted") throw new Error("expected lease grant");
  const sent: Record<string, unknown>[] = [];
  const authority = { dispatch: (...args: unknown[]) => {
    sent.push(args[3] as Record<string, unknown>);
    const result = sent.length === 1
      ? { accepted: true, submission: "held" }
      : { accepted: true, attachmentPaths: ["/tmp/img.png"] };
    return {
      kind: "dispatched",
      settled: Promise.resolve({ settlement: { outcome: "ok", result } }),
    };
  } } as unknown as ConstructorParameters<typeof RemoteInputPort>[0]["authority"];
  const remote = new RemoteInputPort({ authority, isConnectedFor: () => true, callDeadlineMs: 200,
    capabilitiesFor: () => ["agent.prompt"], clearLineFor: () => true, promptAttachmentsFor: () => true });
  const handler = new SessionInputHandler({
    leases,
    locator: consumer,
    observer: { readRecent: () => Promise.resolve("❯\u00a0") },
    port: remote,
    deliveryTimeoutMs: 500, pollIntervalMs: 10, observationLines: 40, now: () => 0, timer: () => () => undefined,
  });
  try {
    const delivered: unknown[] = [];
    const heldReply = await handler.handleClientMessage({
      type: "session.prompt",
      requestId: "queue-held-1",
      nodeId: REMOTE_NODE_ID,
      sessionId: "session-queue-held",
      epoch: grant.epoch,
      prompt: "stay held",
      delivery: "queue",
    }, "owner", undefined, (stage) => { delivered.push(stage); }, undefined, "operator");

    const imageReply = await handler.handleClientMessage({
      type: "session.prompt",
      requestId: "queue-img-1",
      nodeId: REMOTE_NODE_ID,
      sessionId: "session-queue-held",
      epoch: grant.epoch,
      prompt: "with photo",
      attachments: [{ data: "iVBORw0KGgo=" }],
      delivery: "queue",
    }, "owner", undefined, (stage) => { delivered.push(stage); }, undefined, "operator");

    assert.equal(sent[0]?.delivery, "queue");
    assert.equal(sent[0]?.verifySubmission, true);
    assert.deepEqual(delivered, []);
    assert.deepEqual(heldReply, {
      type: "error",
      requestId: "queue-held-1",
      code: "delivery-unconfirmed",
      message: "Prompt not submitted",
    });
    assert.equal(sent[1]?.delivery, "queue");
    assert.equal(sent[1]?.verifySubmission, undefined);
    assert.deepEqual(imageReply, {
      type: "prompt.delivered",
      requestId: "queue-img-1",
      sessionId: "session-queue-held",
      epoch: grant.epoch,
    });
  } finally {
    consumer.close();
  }
});

void test("submitPrompt treats submission held and unconfirmed on delivery prompts without nothingTyped", async () => {
  for (const [submission, expectedMessage] of [
    ["held", "Prompt not submitted"],
    ["unconfirmed", "Prompt submission unconfirmed"],
  ] as const) {
    for (const delivery of ["now", "queue"] as const) {
      const authority = { dispatch: () => ({
        kind: "dispatched",
        settled: Promise.resolve({ settlement: { outcome: "ok", result: { accepted: true, submission } } }),
      }) } as unknown as ConstructorParameters<typeof RemoteInputPort>[0]["authority"];
      const remote = new RemoteInputPort({ authority, isConnectedFor: () => true, callDeadlineMs: 200,
        capabilitiesFor: () => ["agent.prompt"], clearLineFor: () => true });
      const admission: InputAdmissionValidator = {
        inputAdmission: { nodeId: REMOTE_NODE_ID, sessionId: "session-a", paneId: REMOTE_PANE_ID, ownerId: "owner", epoch: 1, origin: "operator" },
        admit: () => ({ kind: "ok" }),
      };

      await assert.rejects(
        remote.submitPrompt(REMOTE_NODE_ID, REMOTE_PANE_ID, "prompt text", admission, undefined, undefined, { composerGuard: false, delivery }),
        (failure: Error & { nothingTyped?: boolean; routerCode?: string }) =>
          failure.routerCode === "delivery-unconfirmed" && failure.nothingTyped !== true && failure.message === expectedMessage,
      );
    }
  }
});

void test("submitPrompt requests inputLineCheck with delivery even without clearLine and forwards non-clearable rows", async () => {
  const sent: Record<string, unknown>[] = [];
  const inputLine = { rows: ["first line draft"], clearable: false as const };
  const authority = { dispatch: (...args: unknown[]) => {
    sent.push(args[3] as Record<string, unknown>);
    return {
      kind: "dispatched",
      settled: Promise.resolve({ settlement: { outcome: "refused", reason: { code: "prompt-draft-present", inputLine } } }),
    };
  } } as unknown as ConstructorParameters<typeof RemoteInputPort>[0]["authority"];
  const remote = new RemoteInputPort({ authority, isConnectedFor: () => true, callDeadlineMs: 200,
    capabilitiesFor: () => ["agent.prompt"], clearLineFor: () => false });
  const admission: InputAdmissionValidator = {
    inputAdmission: { nodeId: REMOTE_NODE_ID, sessionId: "session-a", paneId: REMOTE_PANE_ID, ownerId: "owner", epoch: 1, origin: "operator" },
    admit: () => ({ kind: "ok" }),
  };

  await assert.rejects(
    remote.submitPrompt(REMOTE_NODE_ID, REMOTE_PANE_ID, "queue this", admission, undefined, undefined, { composerGuard: false, delivery: "queue" }),
    (failure: Error & { inputLine?: unknown; nothingTyped?: boolean }) =>
      failure.nothingTyped === true && JSON.stringify(failure.inputLine) === JSON.stringify(inputLine),
  );
  assert.equal(sent[0]?.inputLineCheck, true);
});

void test("submitPrompt gives text-only delivery prompts the dedicated delivery deadline instead of callDeadlineMs", async () => {
  const remainingBudgets: number[] = [];
  const authority = { dispatch: (_nodeId: unknown, _caller: unknown, _action: unknown, _payload: unknown, options: { deadline: Deadline }) => {
    remainingBudgets.push(options.deadline.remainingMs());
    return {
      kind: "dispatched",
      settled: Promise.resolve({ settlement: { outcome: "ok", result: { accepted: true, submission: "confirmed" } } }),
    };
  } } as unknown as ConstructorParameters<typeof RemoteInputPort>[0]["authority"];
  const remote = new RemoteInputPort({
    authority,
    isConnectedFor: () => true,
    callDeadlineMs: 2_000,
    transitAllowanceFor: () => 500,
    clock: () => 10_000,
    capabilitiesFor: () => ["agent.prompt"],
    clearLineFor: () => true,
  });
  const admission: InputAdmissionValidator = {
    inputAdmission: { nodeId: REMOTE_NODE_ID, sessionId: "session-a", paneId: REMOTE_PANE_ID, ownerId: "owner", epoch: 1, origin: "operator" },
    admit: () => ({ kind: "ok" }),
  };

  await remote.submitPrompt(REMOTE_NODE_ID, REMOTE_PANE_ID, "a".repeat(5_000), admission, undefined, undefined, { delivery: "queue" });
  assert.equal(remainingBudgets[0], PROMPT_DELIVERY_DEADLINE_MILLISECONDS + 500);
});

void test("submitPrompt formats delivery composer-unconfirmed and setting-changed refusals across agents", async () => {
  for (const [code, expectedSubstring] of [
    ["prompt-composer-unconfirmed", "no ready composer was recognised"],
    ["prompt-delivery-setting-changed", "Gemini Queued Messages setting is not Queue or could not be read"],
  ] as const) {
    const authority = { dispatch: () => ({
      kind: "dispatched",
      settled: Promise.resolve({ settlement: { outcome: "refused", reason: { code } } }),
    }) } as unknown as ConstructorParameters<typeof RemoteInputPort>[0]["authority"];
    const remote = new RemoteInputPort({
      authority,
      isConnectedFor: () => true,
      callDeadlineMs: 2_000,
      capabilitiesFor: () => ["agent.prompt"],
      clearLineFor: () => true,
    });
    const admission: InputAdmissionValidator = {
      inputAdmission: { nodeId: REMOTE_NODE_ID, sessionId: "session-a", paneId: REMOTE_PANE_ID, ownerId: "owner", epoch: 1, origin: "operator" },
      admit: () => ({ kind: "ok" }),
    };

    await assert.rejects(
      remote.submitPrompt(REMOTE_NODE_ID, REMOTE_PANE_ID, "hello", admission, undefined, undefined, { delivery: "now" }),
      (failure: Error & { nothingTyped?: boolean }) =>
        failure.nothingTyped === true && failure.message.includes(expectedSubstring),
    );
  }
});

void test("stopped orchestrator notices follow director crew assignments", () => {
  const source = new ScriptedFeedSource("node-crew"), manager = new ScriptedFeedSource("node-director");
  const feed = new FeedConsumer([source, manager], { heartbeatSilenceMs: TEST_HANG_CEILING_MILLISECONDS });
  const crew = rawAgent("crew", { name: "crew-one", role: "orchestrator", agent_status: "idle" });
  const director = rawAgent("director", { name: "director", role: "director", agent_status: "idle" });
  const designation = { ref: { kind: "session" as const, node: manager.nodeId, value: JSON.stringify(["claude", "session-director"]) },
    label: "director", updatedAt: new Date(0).toISOString() };
  try {
    source.open(1); manager.open(1); manager.emit(agentList([director]));
    const scenarios = [
      { name: "directed on another machine", crews: ["crew-one"], kind: "found" },
      { name: "same crew name on another machine", crews: ["crew-one"], kind: "found", duplicateMachine: true },
      { name: "foreign opens an operator question", crews: [], kind: "none" },
      { name: "orchestrator roster missing", crews: [], kind: "wait", missingRoster: true },
      { name: "unknown crew", crews: [], kind: "found", unknown: true, missing: true },
      { name: "duplicate crew", crews: ["crew-one"], kind: "found", duplicate: true },
      { name: "unreadable list waits", crews: ["crew-one"], kind: "wait", unread: true },
    ] as const;
    function verifyScenario(scenario: typeof scenarios[number]) {
      source.emit(agentList([crew, ...("duplicate" in scenario ? [rawAgent("duplicate", { name: "crew-one", role: "orchestrator" })] : [])]));
      manager.emit(agentList([director, ...("duplicateMachine" in scenario ? [rawAgent("remote-crew", { name: "crew-one", role: "orchestrator" })] : [])]));
      const row = feed.getRoster({ completedOnly: true }).find(entry => entry.message.sessionId === "session-crew");
      assert.ok(row);
      if ("missingRoster" in scenario) source.close("test feed lost");
      const errors: unknown[] = [];
      const answer = apiErrorNoticeParent(feed, { ...row.message, nodeId: row.nodeId, ...("missing" in scenario ? { agentId: "missing" } : {}) }, () => designation,
        subject => crewNoticeTargets(feed, subject, () => designation, () => {
          if ("unread" in scenario) throw new Error("Crew list unreadable");
          return scenario.crews;
        }, undefined, error => errors.push(error)));
      assert.equal(answer.kind, scenario.kind, scenario.name);
      if (answer.kind === "found") {
        assert.equal(answer.target.sessionId, "session-director", scenario.name);
        assert.equal(answer.unknownCrew === true, "unknown" in scenario, scenario.name);
      }
      if ("unread" in scenario) assert.ok(errors.length > 0, scenario.name);
      if ("missingRoster" in scenario) {
        source.open(2); source.emit(agentList([crew]));
        assert.deepEqual(apiErrorNoticeParent(feed, { ...row.message, nodeId: row.nodeId }, () => designation,
          subject => crewNoticeTargets(feed, subject, () => designation, () => scenario.crews, undefined, error => errors.push(error))), { kind: "none" });
      }
    }
    for (const scenario of scenarios) verifyScenario(scenario);
  } finally { feed.close(); }
});
