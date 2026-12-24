import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import {
  PROTOCOL_VERSION_MAX, PROTOCOL_VERSION_MIN, SIDECAR_AUTH_SUBPROTOCOL, SIDECAR_WEBSOCKET_PATH,
  parseServerMessage, SPAWN_ACTION_CAPABILITIES,
} from "@cairn/contract";
import { configSchema } from "@cairn/contract/config";
import { buildInstallConfig } from "@cairn/contract/install-config";
import {
  CONNECTOR_PROTOCOL_VERSION, decodeSocketText, machineSubprotocols, parseSidecarFrame, serializeFrame,
  type ConnectorFenceFrame, type SidecarToConnectorFrame,
} from "@cairn/contract/fleet";
import { composeSidecar, runClientHello, type ComposedSidecar } from "@cairn/sidecar";
import WebSocket, { type RawData } from "ws";
import { probeAdmission } from "../src/admission-probe.ts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";

const connectorFenceType: ConnectorFenceFrame["type"] = "connector.fence";
const controlCapabilities = ["corpus.write", ...SPAWN_ACTION_CAPABILITIES] as const;

function collectFrames<Message>(socket: WebSocket, parse: (data: RawData) => Message, signal: AbortSignal) {
  const messages: Message[] = [];
  const listeners = new Set<() => void>();
  let failed = false;
  socket.on("error", () => { failed = true; listeners.forEach((listener) => listener()); });
  socket.on("close", () => listeners.forEach((listener) => listener()));
  socket.on("message", (data) => {
    try { messages.push(parse(data)); }
    catch { failed = true; }
    listeners.forEach((listener) => listener());
  });
  return {
    messages,
    wait(predicate: (message: Message) => boolean): Promise<Message> {
      return new Promise((settle, reject) => {
        const cancel = () => { listeners.delete(check); signal.removeEventListener("abort", abort); };
        const abort = () => { cancel(); reject(new Error("wire observation was cancelled")); };
        const check = () => {
          const found = messages.find(predicate);
          if (found !== undefined) { cancel(); settle(found); }
          else if (failed || socket.readyState === WebSocket.CLOSED) { cancel(); reject(new Error("wire observation failed before its named event")); }
        };
        listeners.add(check);
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
        else check();
      });
    },
  };
}

async function openSocket(socket: WebSocket, signal: AbortSignal): Promise<void> {
  await new Promise<void>((settle, reject) => {
    const cleanup = () => { socket.off("open", opened); socket.off("error", failed); signal.removeEventListener("abort", aborted); };
    const opened = () => { cleanup(); settle(); };
    const failed = () => { cleanup(); reject(new Error("contained socket did not open")); };
    const aborted = () => { cleanup(); reject(new Error("contained socket open was cancelled")); };
    socket.once("open", opened);
    socket.once("error", failed);
    signal.addEventListener("abort", aborted, { once: true });
    if (signal.aborted) aborted();
  });
}

async function waitForClosed(socket: WebSocket, signal: AbortSignal): Promise<void> {
  while (socket.readyState !== WebSocket.CLOSED) {
    signal.throwIfAborted();
    await nextTurn(undefined, { signal });
  }
}

void test("the CLI hello-only probe preserves the existing control socket, fence, feed and corpus sample", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "admission-coexistence-")));
  const sockets: WebSocket[] = [];
  let sidecar: ComposedSidecar | undefined;
  let daemonServer: Server | undefined;
  try {
    const environment = { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
    const origin = "https://127.0.0.1";
    const nodeId = "coexistence-member";
    const secret = randomBytes(32).toString("base64url");
    const credentialPath = join(root, "credentials", "member.json");
    await mkdir(join(root, "credentials"), { recursive: true, mode: 0o700 });
    await writeFile(credentialPath, JSON.stringify({ nodeId, secret }), { mode: 0o600 });
    const raw = buildInstallConfig({ role: "host", nodeId: "coexistence-host", browserOrigin: origin, tunnelName: "contained", environment });
    daemonServer = createServer((_request, response) => { response.writeHead(404); response.end(); });
    daemonServer.listen({ host: new URL(raw.daemon.baseUrl).hostname, port: 0 });
    await once(daemonServer, "listening", { signal: context.signal });
    const daemonAddress = daemonServer.address();
    if (daemonAddress === null || typeof daemonAddress === "string") throw new Error("contained daemon address was unavailable");
    const daemonBaseUrl = new URL(raw.daemon.baseUrl);
    daemonBaseUrl.hostname = daemonAddress.address;
    daemonBaseUrl.port = String(daemonAddress.port);
    const config = configSchema.parse({
      ...raw,
      daemon: { ...raw.daemon, baseUrl: daemonBaseUrl.toString() },
      sidecar: { ...raw.sidecar, port: 0, fleet: { machines: [{ nodeId, credentialPath }], uplink: { bindHost: "127.0.0.1", port: 0 }, statePath: join(root, "state", "fleet.json") } },
      fleet: { dispatchRosterPath: join(root, "state", "dispatch-roster.json") },
      corpus: { canonicalNodeId: nodeId },
    });
    sidecar = await composeSidecar(config, { onDiagnostic: () => undefined });
    const uplink = sidecar.connectorUplink;
    assert.notEqual(uplink, undefined);
    if (uplink === undefined) throw new Error("contained sidecar did not compose its uplink");
    const url = `ws://127.0.0.1:${uplink.address().port}/connector`;
    const control = new WebSocket(url, [...machineSubprotocols(secret)]);
    sockets.push(control);
    const controlFrames = collectFrames(control, (data) => parseSidecarFrame(decodeSocketText(data)), context.signal);
    const closes: number[] = [];
    control.on("close", (code) => closes.push(code));
    control.on("message", (data) => {
      const frame = parseSidecarFrame(decodeSocketText(data));
      if (frame.type === "connector.fence") control.send(serializeFrame({ type: "connector.fence.ack", fence: frame.fence, legId: "existing-control", daemonGeneration: 1 }));
    });
    await openSocket(control, context.signal);
    control.send(serializeFrame({ type: "connector.hello", protocolVersion: CONNECTOR_PROTOCOL_VERSION, forkCommit: "cca4af8dfad1", daemonProtocolVersion: 22, capabilities: controlCapabilities }));
    await controlFrames.wait((frame) => frame.type === "connector.hello.ack");
    control.send(serializeFrame({ type: "connector.feed.status", status: "feed-available" }));
    const fence = await controlFrames.wait((frame) => frame.type === "connector.fence");
    if (fence.type !== "connector.fence") throw new Error("control promotion did not name a fence");

    const browser = new WebSocket(new URL(SIDECAR_WEBSOCKET_PATH, `ws://127.0.0.1:${sidecar.address.port}`).toString(), [SIDECAR_AUTH_SUBPROTOCOL], { origin });
    sockets.push(browser);
    const browserFrames = collectFrames(browser, (data) => parseServerMessage(JSON.parse(decodeSocketText(data))), context.signal);
    await openSocket(browser, context.signal);
    await runClientHello(browser, { requestId: "coexistence-browser", protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX }, capabilities: [], timeoutMilliseconds: BACKUP_TEST_HANG_CEILING_MILLISECONDS });
    const firstSubscriptionStart = Date.now();
    browser.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "before-probe" }));
    control.send(serializeFrame({ type: "connector.feed", event: { event: "agent.list", agents: [{ terminal_id: "retained-agent", agent_status: "working", agent: "claude", name: "retained-agent", pane_id: "retained-pane", workspace_id: "retained-workspace", agent_session: null }] } }));
    const beforeAgent = await browserFrames.wait((message) => message.type === "agent.state" && message.nodeId === nodeId);
    const firstSubscriptionEnd = Date.now();
    await browserFrames.wait((message) => message.type === "agent.feed.status" && message.nodeId === nodeId && message.status === "feed-available");
    const sample = { sampleId: 17, sampleAgeMilliseconds: 0, result: { kind: "clean", commitCheck: "equal", unpublishedCommits: 0, remoteOnlyCommits: 0 } } as const;
    control.send(JSON.stringify({ type: "connector.heartbeat", nonce: "sample-before-probe", sentAtMilliseconds: 1, corpusPublication: sample }));
    await controlFrames.wait((frame) => frame.type === "connector.heartbeat.ack" && frame.nonce === "sample-before-probe");
    browser.send(JSON.stringify({ type: "corpus.publication", requestId: "corpus-before-probe", canonicalNodeId: nodeId }));
    const beforeCorpus = await browserFrames.wait((message) => message.type === "corpus.publication.state" && message.requestId === "corpus-before-probe");
    assert.equal(beforeCorpus.type, "corpus.publication.state");
    if (beforeCorpus.type !== "corpus.publication.state") throw new Error("corpus publication did not answer");
    assert.equal(beforeCorpus.evidence.kind, "sample", "the preserved sample must exist before probing");
    const generation = uplink.feedGenerationFor(nodeId);
    assert.notEqual(generation, undefined);
    const capabilities = uplink.offeredCapabilitiesFor(nodeId);
    assert.deepEqual(capabilities, controlCapabilities);
    const originalFences = controlFrames.messages.filter((frame) => frame.type === connectorFenceType);
    let probeSocket: WebSocket | undefined;
    const probeFrames: SidecarToConnectorFrame[] = [];
    const result = await probeAdmission({
      url, nodeId, secret, forkCommit: "cca4af8dfad1", daemonProtocolVersion: 22,
      signal: context.signal,
      socket: (address, protocols, timeout) => {
        const socket = new WebSocket(address, [...protocols], { handshakeTimeout: timeout, followRedirects: false });
        probeSocket = socket;
        sockets.push(socket);
        socket.on("message", (data) => probeFrames.push(parseSidecarFrame(decodeSocketText(data))));
        return socket;
      },
    });
    assert.equal(result.kind, "admitted");
    if (result.kind === "admitted") assert.equal(result.nodeId, nodeId);
    assert.notEqual(probeSocket, undefined);
    if (probeSocket === undefined) throw new Error("the CLI did not open its real probe socket");
    await waitForClosed(probeSocket, context.signal);
    const probeAck = probeFrames.find((frame) => frame.type === "connector.hello.ack");
    assert.notEqual(probeAck, undefined);
    assert.equal(probeAck?.fence, fence.fence, "the probe must announce the current control fence");
    assert.equal(uplink.sendOnControlLeg(nodeId, { type: "connector.heartbeat.ack", nonce: "original-control-witness" }), true);
    await controlFrames.wait((frame) => frame.type === "connector.heartbeat.ack" && frame.nonce === "original-control-witness");
    const replayFrom = browserFrames.messages.length;
    browser.send(JSON.stringify({ type: "agent.feed.unsubscribe", requestId: "before-probe" }));
    const secondSubscriptionStart = Date.now();
    browser.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "after-probe" }));
    browser.send(JSON.stringify({ type: "corpus.publication", requestId: "corpus-after-probe", canonicalNodeId: nodeId }));
    const afterCorpus = await browserFrames.wait((message) => message.type === "corpus.publication.state" && message.requestId === "corpus-after-probe");
    const secondSubscriptionEnd = Date.now();
    const replay = browserFrames.messages.slice(replayFrom);
    const afterAgent = replay.find((message) => message.type === "agent.state" && message.nodeId === nodeId);
    if (beforeAgent.type !== "agent.state" || afterAgent?.type !== "agent.state") throw new Error("fresh browser subscription lost the retained feed occurrence");
    const { sidecarNow: firstObservedAt, ...beforeRetained } = beforeAgent;
    const { sidecarNow: secondObservedAt, ...afterRetained } = afterAgent;
    assert.deepEqual(afterRetained, beforeRetained, "fresh browser subscription must retain every feed field except its observation time");
    assert.ok(typeof firstObservedAt === "string" && typeof secondObservedAt === "string");
    const firstObservedMilliseconds = Date.parse(firstObservedAt);
    const secondObservedMilliseconds = Date.parse(secondObservedAt);
    assert.equal(new Date(firstObservedMilliseconds).toISOString(), firstObservedAt);
    assert.equal(new Date(secondObservedMilliseconds).toISOString(), secondObservedAt);
    assert.ok(firstObservedMilliseconds >= firstSubscriptionStart && firstObservedMilliseconds <= firstSubscriptionEnd);
    assert.ok(secondObservedMilliseconds >= secondSubscriptionStart && secondObservedMilliseconds <= secondSubscriptionEnd);
    assert.ok(secondObservedMilliseconds >= firstObservedMilliseconds);
    const afterStatus = replay.find((message) => message.type === "agent.feed.status" && message.nodeId === nodeId);
    assert.equal(afterStatus?.type, "agent.feed.status");
    if (afterStatus?.type === "agent.feed.status") assert.equal(afterStatus.status, "feed-available");
    assert.equal(afterCorpus.type, "corpus.publication.state");
    if (afterCorpus.type !== "corpus.publication.state" || beforeCorpus.evidence.kind !== "sample" || afterCorpus.evidence.kind !== "sample") throw new Error("the existing corpus sample was lost across the probe");
    assert.equal(afterCorpus.evidence.sampleId, beforeCorpus.evidence.sampleId);
    assert.deepEqual(afterCorpus.evidence.result, beforeCorpus.evidence.result);
    assert.equal(control.readyState, WebSocket.OPEN);
    assert.deepEqual(closes, []);
    assert.equal(uplink.hasControlLeg(nodeId), true);
    assert.equal(uplink.feedGenerationFor(nodeId), generation);
    assert.deepEqual(uplink.offeredCapabilitiesFor(nodeId), capabilities);
    assert.deepEqual(controlFrames.messages.filter((frame) => frame.type === connectorFenceType), originalFences);
    // Uninstall reads a denial as "the host does not know this credential" (CAI-4508).
    for (const probed of ["never-admitted-member", nodeId]) {
      const unknown = await probeAdmission({ url, nodeId: probed, secret: randomBytes(32).toString("base64url"),
        forkCommit: "cca4af8dfad1", daemonProtocolVersion: 22, signal: context.signal });
      assert.deepEqual(unknown, { kind: "denied" }, probed);
    }
  } finally {
    sockets.forEach((socket) => socket.terminate());
    await sidecar?.close();
    if (daemonServer !== undefined) await new Promise<void>((settle, reject) => { daemonServer!.close((error) => { if (error === undefined) settle(); else reject(error); }); });
    await rm(root, { recursive: true, force: true });
  }
});
