import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import WebSocket from "ws";
import { CONNECTOR_PROTOCOL_VERSION, decodeSocketText, machineSubprotocols, parseSidecarFrame, type RawFeedEvent } from "@cairn/contract/fleet";
import { ConnectorUplinkServer } from "../src/connector-uplink/server.ts";
import { StaticMachineRegistry } from "../src/connector-uplink/registry.ts";
import { TEST_HANG_CEILING_MILLISECONDS } from "./helpers.mts";
const credential = { nodeId: "source", secret: "source-machine-test-secret" };
const request = { type: "connector.agent.spawn", requestId: "new", nodeId: "target", name: "lane", kind: "claude", workingDirectory: "/work", oneShot: false, firstPrompt: "PRIVATE-CANARY" };
void test("real uplink binds identity, rejects duplicates and aborts relays on source revocation", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const diagnostics: string[] = [];
  const server = await ConnectorUplinkServer.start({ bindHost: "127.0.0.1", port: 0, verifier: new StaticMachineRegistry([credential]), helloTimeoutMs: 10_000, closeDeadlineMs: 100, onDiagnostic: message => diagnostics.push(message) });
  const socket = new WebSocket(`ws://127.0.0.1:${server.address().port}/connector`, [...machineSubprotocols(credential.secret)]);
  const entered = Promise.withResolvers<AbortSignal>();
  let sourceId = "";
  let count = 0;
  try {
  server.useSpawnRelay({ relay: async (source, _frame, signal) => {
    sourceId = source; count++; entered.resolve(signal);
    await once(signal, "abort");
    return { relay: 1, outcome: "delivery-unconfirmed" };
  } });
    await once(socket, "open");
    const hello = once(socket, "message");
    socket.send(JSON.stringify({ type: "connector.hello", protocolVersion: CONNECTOR_PROTOCOL_VERSION, forkCommit: "test", daemonProtocolVersion: 20 }));
    assert.partialDeepStrictEqual(parseSidecarFrame(String((await hello)[0])), { type: ["connector", "hello", "ack"].join("."), museRelay: true, geminiRelay: true, claudeResumeRelay: true });
    socket.send(JSON.stringify({ type: "connector.feed.status", status: "feed-available" }));
    socket.send(JSON.stringify(request));
    const signal = await entered.promise;
    assert.equal(sourceId, credential.nodeId);
    const reply = once(socket, "message");
    socket.send(JSON.stringify(request));
    const [bytes] = await reply as unknown[];
    assert.deepEqual(parseSidecarFrame(String(bytes)), {
      type: "connector.agent.spawn.reply",
      requestId: "new", result: { relay: 1, outcome: "refused", code: "duplicate-request" } });
    const closed = once(socket, "close");
    server.closeRevokedLegs(new Map());
    await closed;
    assert.equal(signal.aborted, true);
    assert.equal(count, 1);
    assert.equal(diagnostics.join(" ").includes(request.firstPrompt), false);
    assert.equal(diagnostics.join(" ").includes(credential.secret), false);
  } finally { socket.terminate(); await server.close(); }
});

async function relayRig(protocolVersion = CONNECTOR_PROTOCOL_VERSION, directorRole?: true, localNodeId?: string, updateHeld = false) {
  const diagnostics: string[] = [];
  const server = await ConnectorUplinkServer.start({
    bindHost: "127.0.0.1", port: 0, verifier: new StaticMachineRegistry([credential]),
    helloTimeoutMs: 10_000, closeDeadlineMs: 100,
    onDiagnostic: message => diagnostics.push(message),
    localNodeId, updateHeld: () => updateHeld,
  });
  const socket = new WebSocket(`ws://127.0.0.1:${server.address().port}/connector`, [...machineSubprotocols(credential.secret)]);
  await once(socket, "open");
  const hello = once(socket, "message");
  socket.send(JSON.stringify({ type: "connector.hello", protocolVersion, forkCommit: "test", daemonProtocolVersion: 20, managedPlacement: 1, directorRole }));
  const [bytes] = await hello as unknown[];
  return {
    server, socket, diagnostics, hello: parseSidecarFrame(String(bytes)),
    control: async () => {
      const heartbeat = once(socket, "message");
      socket.send(JSON.stringify({ type: "connector.feed.status", status: "feed-available" }));
      socket.send(JSON.stringify({ type: "connector.heartbeat", nonce: "ready", sentAtMilliseconds: 0 }));
      await heartbeat;
    },
    request: async (requestId: string, payload: object = request) => {
      const stop = new AbortController();
      const reply = Promise.race([
        once(socket, "message", { signal: stop.signal }),
        once(socket, "close", { signal: stop.signal }).then(([code, reason]) => {
          throw new Error(`Relay closed before the reply: ${String(code)} ${String(reason)}`);
        }),
      ]);
      socket.send(JSON.stringify({ ...payload, requestId }));
      try { return parseSidecarFrame(String((await reply)[0])); }
      finally { stop.abort(); }
    },
    close: async () => { socket.terminate(); await server.close(); },
  };
}

void test("start-only rejects nonlocal requests without closing the control leg", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const { firstPrompt, ...ordinary } = request;
  void firstPrompt;
  for (const localNode of [undefined, "different-host", credential.nodeId]) {
    const rig = await relayRig(CONNECTOR_PROTOCOL_VERSION, undefined, localNode, localNode === credential.nodeId);
    const result = { relay: 1, outcome: "start-only", ok: true, closed: true, stage: "complete", dispatch: "request=start", paneId: "pane", occurrenceId: "new" } as const;
    let relayed = 0;
    rig.server.useSpawnRelay({ relay: () => { relayed += 1; return Promise.resolve(result); } });
    try {
      await rig.control();
      if (localNode === credential.nodeId) {
        const calls = [
          [{ type: "connector.corpus.read", canonicalNodeId: credential.nodeId, tool: "aidb_search", arguments: { query: "notes" } }, { outcome: "refused", refusal: "host-corpus-restarting" }],
          [{ type: "connector.corpus.write", canonicalNodeId: credential.nodeId, operationId: "caller:write", payload: { kind: "write", relativePath: "notes.md", content: "notes" } }, { outcome: "error", code: "machine-not-connected" }],
          [{ type: "connector.revoke.self" }, { kind: "refused", reason: "lock-unavailable" }],
        ] as const;
        const replies: unknown[] = [];
        const collect = (bytes: WebSocket.RawData) => { replies.push(parseSidecarFrame(decodeSocketText(bytes))); };
        rig.socket.on("message", collect);
        for (const [payload] of calls) rig.socket.send(JSON.stringify({ ...payload, requestId: "held" }));
        const barrier = Promise.withResolvers<void>();
        const acknowledge = (bytes: WebSocket.RawData) => {
          if (parseSidecarFrame(decodeSocketText(bytes)).type === "connector.heartbeat.ack") barrier.resolve();
        };
        rig.socket.on("message", acknowledge);
        rig.socket.send(JSON.stringify({ type: "connector.heartbeat", nonce: "held", sentAtMilliseconds: 0 }));
        await barrier.promise;
        rig.socket.off("message", acknowledge);
        rig.socket.off("message", collect);
        assert.partialDeepStrictEqual(replies.slice(0, -1), calls.map(([, result]) => ({ result })));
        const profile = await rig.request("profile", { type: "connector.agent-profile.request", request: { operation: "desired" } });
        assert.partialDeepStrictEqual(profile, { type: "connector.agent-profile.reply", result: { outcome: "refused", reason: "unavailable" } });
      }
      const start = { ...ordinary, startOnly: true, nodeId: credential.nodeId };
      const denied = await rig.request("foreign", { ...start, nodeId: "target" });
      assert.partialDeepStrictEqual(denied, { type: "connector.agent.spawn.reply", result: { outcome: "start-only", code: "start-only-local-control-required" } });
      const local = await rig.request("local", start);
      assert.partialDeepStrictEqual(local, { type: "connector.agent.spawn.reply", result: localNode === credential.nodeId
        ? result : { outcome: "start-only", code: "start-only-local-control-required" } });
      assert.equal(relayed, localNode === credential.nodeId ? 1 : 0);
    } finally { await rig.close(); }
  }
});

for (const legCase of ["non-control", "non-current"] as const) {
  void test(`spawn rejects a ${legCase} leg`, { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
    const rig = await relayRig();
    let relayed = 0;
    rig.server.useSpawnRelay({ relay: () => { relayed++; return Promise.resolve({ relay: 1, outcome: "delivery-unconfirmed" } as const); } });
    try {
      if (legCase === "non-current") {
        await rig.control();
        const internals = rig.server as unknown as { connections: Map<string, unknown> };
        internals.connections.delete(credential.nodeId);
      }
      const settled = Promise.race([
        once(rig.socket, "close").then(values => ({ kind: "close", values: values as unknown[] })),
        once(rig.socket, "message").then(values => ({ kind: "reply", values: values as unknown[] })),
      ]);
      rig.socket.send(JSON.stringify(request));
      const result = await settled;
      assert.equal(result.kind, "close");
      const [code, reason] = result.values;
      assert.equal(code, 1002);
      assert.equal(String(reason), "spawn requires the current control leg");
      assert.equal(relayed, 0);
    } finally { await rig.close(); }
  });
}

void test("managed spawn replay projects a director for a legacy connector leg", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const replay = { relay: 1, outcome: "placement", status: "replay", result: {
    nodeId: "target", agentId: "agent", name: "agent", occurrenceId: "launch", paneId: "pane", sessionId: "session",
    role: "director", parentAgentId: "parent", parentRef: { kind: "name", node: "target", value: "parent" },
  } } as const;
  for (const directorRole of [undefined, true] as const) {
    const rig = await relayRig(CONNECTOR_PROTOCOL_VERSION, directorRole);
    const received = Promise.withResolvers<RawFeedEvent>();
    const stop = rig.server.feedSourceFor(credential.nodeId).subscribe(received.resolve, {
      open: () => undefined, closed: () => undefined, error: received.reject,
    });
    try {
      rig.server.useSpawnRelay({ relay: () => Promise.resolve(replay) });
      await rig.control();
      rig.socket.send(JSON.stringify({ type: "connector.feed", event: { event: "agent.list", agents: [{
        terminal_id: "agent", pane_id: "pane", workspace_id: "workspace", agent_status: "idle",
        role: "director", parent_agent_id: "parent",
      }] } }));
      const listing = await received.promise;
      assert.equal(listing.event, "agent.list");
      assert.deepEqual(listing.agents.map(agent => [agent.role, agent.parent_agent_id]),
        directorRole ? [["director", "parent"]] : [["orchestrator", undefined]]);
      const reply = await rig.request("replayed", { ...request, nodeId: undefined, placement: {
        mode: "explicit", nodeId: request.nodeId, version: "1", startId: "22222222-2222-4222-8222-222222222222",
      } });
      assert.equal(reply.type, "connector.agent.spawn.reply");
      assert.equal(reply.result.outcome, "placement");
      const actual = reply.result.result;
      assert.deepEqual([actual?.role, actual?.parentAgentId, actual?.parentRef], directorRole
        ? ["director", "parent", replay.result.parentRef] : ["orchestrator", null, undefined]);
      assert.equal(rig.hello.type, "connector.hello.ack");
      assert.equal(rig.hello.directorRole, directorRole);
    } finally { stop(); await rig.close(); }
  }
});
