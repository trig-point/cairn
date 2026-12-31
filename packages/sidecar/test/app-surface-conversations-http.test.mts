import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { APP_KEY_PREFIX, APP_SURFACE_SCHEMAS as schemas } from "@cairn/contract/app-surface";
import { APP_SETTINGS_SCHEMAS } from "@cairn/contract/config";
import { CONNECTOR_PROTOCOL_VERSION, parseSidecarFrame, type AppAgentEvent, type AppAgentResult } from "@cairn/contract/fleet";
import { withSharedPowerShell } from "@cairn/host-service";
import { mintAppKey } from "../src/app-surface/auth.ts";
import { mountAppSurface, type AppSurfaceOptions } from "../src/app-surface/http.ts";
import { createAppAgentRelay } from "../src/app-surface/relay.ts";
import { openAppSurfaceStore } from "../src/app-surface/store.ts";
import { MachineAuthorityRegistry, type AuthorityDispatcherPort } from "../src/connector-uplink/machine-authority.ts";
import { StaticMachineRegistry } from "../src/connector-uplink/registry.ts";
import { startUplink } from "./connector-uplink-harness.mts";
import { memoryUplink } from "./connector-uplink-memory-transport.mts";
import { ACCESS_AUDIENCE_TAG, ACCESS_TEAM_DOMAIN, closeTestSidecar, sidecarConfig, startHandshakeTestSidecar, TEST_HANG_CEILING_MILLISECONDS } from "./helpers.mts";
const { valid, invalid } = JSON.parse(readFileSync(new URL("../../../docs/app-surface-v1/conformance-fixtures.json", import.meta.url), "utf8")) as Record<"valid" | "invalid", Record<string, unknown[]>>;
const definition = schemas.appDefinition.parse(valid.appDefinition?.[0]);
const request = schemas.createTurnRequest.parse(valid.createTurnRequest?.[0]);
const base = "/api/app/v1/conversations", worker = { nodeId: "worker", secret: "fixture-worker-transport" };
const owner = schemas.appUserId.parse(valid.appUserId?.[0]);
const activeFlags = schemas.capabilities.parse(valid.capabilities?.[0]).capabilities;
async function fixture(context: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "cairn-app-conversations-")), release: Array<() => void | Promise<void>> = [];
  context.after(async () => {
    try { for (const close of release.reverse()) await close(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  });
  const store = await openAppSurfaceStore(join(directory, "private", "fleet"));
  release.push(() => store.close());
  const now = new Date(), at = now.toISOString(), reports: string[] = [];
  const seed = (appId: string, maxConcurrentTurns = definition.limits.maxConcurrentTurns) => {
    assert.ok(store.addDefinition({ appId, definitionVersion: definition.definitionVersion, definitionJson: JSON.stringify({ ...definition, appId, limits: { ...definition.limits, maxConcurrentTurns } }), createdAt: at, updatedAt: at }));
    const credential = mintAppKey(store, appId, "test", now);
    assert.ok(credential);
    return { authorization: `Bearer ${credential.key}` };
  };
  const key = seed(definition.appId), otherKey = seed("another-app", 2), thirdKey = seed("third-app");
  const memory = memoryUplink(secret => secret === worker.secret ? worker.nodeId : undefined);
  const uplink = await startUplink(close => release.push(close), {
    bindHost: "127.0.0.1", port: 0, verifier: new StaticMachineRegistry([worker]), helloTimeoutMs: TEST_HANG_CEILING_MILLISECONDS,
    transportFactory: memory.transportFactory,
  });
  const authority = new MachineAuthorityRegistry({ sendOnControlLeg: (nodeId, frame) => uplink.sendOnControlLeg(nodeId, frame) });
  uplink.useAuthority(authority);
  authority.bindDispatcher(uplink.actionDispatcher as unknown as AuthorityDispatcherPort);
  const relay = createAppAgentRelay(store, uplink, undefined, TEST_HANG_CEILING_MILLISECONDS, error => assert.fail(String(error)));
  const startPayloads: Array<{ conversationId: string; turnId: string; workerGeneration: number; contextNote?: string | undefined }> = [];
  const accepted = new Map<string, string>();
  let peer: ReturnType<typeof memory.dialRawLeg>;
  const emit = (event: AppAgentEvent["event"], start = startPayloads.at(-1)) => {
    assert.ok(peer && start);
    peer.send(JSON.stringify({ type: "connector.app-agent.event", nodeId: worker.nodeId, conversationId: start.conversationId,
      turnId: start.turnId, workerGeneration: start.workerGeneration, event }));
  };
  const connect = (appAgent: boolean) => {
    peer?.close(1000, "replace fixture peer");
    const socket = memory.dialRawLeg(worker.secret);
    assert.ok(socket);
    peer = socket;
    socket.onMessage(text => {
      const frame = parseSidecarFrame(text);
      const send = (body: object) => socket.send(JSON.stringify(body));
      if (frame.type === "connector.fence") send({ type: "connector.fence.ack", fence: frame.fence, legId: "worker-leg", daemonGeneration: 1 });
      if (frame.type !== "connector.action.request") return;
      let result: AppAgentResult = { accepted: true };
      if (frame.action === "app-agent.turn.start") startPayloads.push(frame.payload);
      if (frame.action === "app-agent.tool.result") {
        const { callId, response, turnId } = frame.payload, prior = accepted.get(callId);
        if (prior !== undefined) result = prior === JSON.stringify(response)
          ? { accepted: true, idempotent: true, endedTurn: true } : { code: "tool_result_conflict" };
        else if (callId === "closed") result = { code: "tool_call_closed" };
        else {
          accepted.set(callId, JSON.stringify(response));
          result = { accepted: true, endedTurn: response.endTurn === true };
          if (response.endTurn) emit({ type: "turn_done", turnId, reason: "tool_ended_turn" });
        }
      }
      if (frame.action === "app-agent.question.answer") result = schemas.questionAnswerResponse.parse(valid.questionAnswerResponse?.[0]);
      if (frame.action === "app-agent.stop" && frame.payload.turnId) emit({ type: "turn_done", turnId: frame.payload.turnId, reason: "stopped" });
      send({ type: "connector.action.reply", requestId: frame.requestId, action: frame.action, outcome: "ok", result });
    });
    socket.send(JSON.stringify({ type: "connector.hello", protocolVersion: CONNECTOR_PROTOCOL_VERSION, forkCommit: "8504e5cf",
      daemonProtocolVersion: 20, ...(appAgent ? { appAgent: true } : {}) }));
    socket.send(JSON.stringify({ type: "connector.feed.status", status: "feed-available" }));
  };
  const pair = await generateKeyPair("RS256", { extractable: true }), audienceTag = "abcd".repeat(16);
  const assertion = await new SignJWT({ type: "app", common_name: "test" }).setIssuer(`https://${ACCESS_TEAM_DOMAIN}`)
    .setAudience(audienceTag).setExpirationTime("5m").setProtectedHeader({ alg: "RS256" }).sign(pair.privateKey);
  const stopping = new AbortController();
  let clock = new Date(at.slice(0, 10) + "T00:00:00.000Z");
  const heartbeats = new Set<() => void>();
  const start = async (mounted?: boolean, quotas?: NonNullable<AppSurfaceOptions["conversations"]>["quotas"]) => {
    const handle = await startHandshakeTestSidecar({ ...sidecarConfig(), access: { teamDomain: ACCESS_TEAM_DOMAIN, audienceTag: ACCESS_AUDIENCE_TAG, operatorEmail: `operator@${ACCESS_TEAM_DOMAIN}` }, appAccess: { teamDomain: ACCESS_TEAM_DOMAIN, audienceTag } }, {
      accessKeySet: createLocalJWKSet({ keys: [await exportJWK(pair.publicKey)] }),
      appSurface: mountAppSurface({ loadStore: () => store, ...(mounted === undefined ? {} : { mountConversationRoutes: mounted }),
        report: message => reports.push(message), conversations: { openRelay: async () => relay, workerNodeId: worker.nodeId,
          checkWorker: nodeId => { uplink.appAgentRoute(nodeId, "app-agent.turn.start", TEST_HANG_CEILING_MILLISECONDS); },
          stopping: stopping.signal, now: () => clock, scheduleHeartbeat: run => { heartbeats.add(run); return () => { heartbeats.delete(run); }; },
          ...(quotas === undefined ? {} : { quotas }) } }),
    });
    release.push(async () => { stopping.abort(); await closeTestSidecar(handle); });
    return (path: string, body?: unknown, headers?: Record<string, string>, raw?: ReadableStream<Uint8Array>) =>
      fetch(`http://127.0.0.1:${handle.address.port}${path}`, {
        method: body === undefined && raw === undefined ? "GET" : "POST", signal: AbortSignal.timeout(TEST_HANG_CEILING_MILLISECONDS),
        headers: { "cf-access-jwt-assertion": assertion, "x-harborwall-app-user-id": owner, ...key,
          ...(body === undefined && raw === undefined ? {} : { "content-type": "application/json" }), ...headers },
        ...(raw === undefined ? { ...(body === undefined ? {} : { body: JSON.stringify(body) }) } : { body: raw, duplex: "half" }),
      } as RequestInit);
  };
  return { start, store, otherKey, thirdKey, reports, connect, startPayloads, emit, tick: () => { for (const run of heartbeats) run(); },
    advanceHour: () => { clock = new Date(clock.getTime() + 3_600_000); } };
}
async function expectError(response: Response, status: number, code: string) {
  assert.equal(response.status, status); assert.equal(schemas.httpError.parse(await response.json()).error.code, code);
}

await withSharedPowerShell(async () => {
  await test("conversation routes and capability flags share the closed production gate", async context => {
    const world = await fixture(context), production = await world.start(), mounted = await world.start(true);
    await expectError(await production(base), 404, "not_found");
    const flags = async (call: typeof production) => schemas.capabilities.parse(await (await call("/api/app/v1/capabilities")).json()).capabilities;
    assert.deepEqual(await flags(production), { ...activeFlags, agent: false, questions: false, toolCallbacks: false, stop: false, resume: false });
    assert.deepEqual(await flags(mounted), activeFlags);
    assert.deepEqual(schemas.conversationList.parse(await (await mounted(base)).json()).conversations, []);
  });

  await test("turns pin definitions and enforce idempotency and worker and turn quotas", async context => {
    const world = await fixture(context), call = await world.start(true, { workers: 2, hourlyTurns: 2, dailyTurns: 3 });
    world.connect(true);
    const create = async (headers?: Record<string, string>) => base + "/" + schemas.conversation.parse(await (await call(base, valid.createConversationRequest?.[1], headers)).json()).conversationId;
    const first = await create(), second = await create(), other = await create(world.otherKey), third = await create(world.otherKey);
    const turns = first + "/turns";
    const submit = async (path: string, body = request, headers?: Record<string, string>) =>
      schemas.createTurnResponse.parse(await (await call(path + "/turns", body, headers)).json());
    const started = await submit(first);
    assert.equal(world.startPayloads[0]?.contextNote, "hello");
    assert.deepEqual(await submit(first), { ...started, idempotent: true });
    assert.equal(world.startPayloads.length, 1);
    await expectError(await call(turns, { ...request, text: "different" }), 409, "idempotency_conflict");
    await expectError(await call(turns, { ...request, clientMessageId: "mismatch", expectedDefinitionVersion: 2 }), 409, "definition_mismatch");
    await expectError(await call(turns, { ...request, clientMessageId: "busy" }), 409, "turn_in_progress");
    await expectError(await call(second + "/turns", request), 429, "rate_limited");
    const another = await submit(other, request, world.otherKey);
    await expectError(await call(third + "/turns", request, world.otherKey), 429, "rate_limited");
    world.emit({ type: "turn_done", turnId: another.turnId, reason: "completed" });
    world.emit({ type: "turn_done", turnId: started.turnId, reason: "completed" }, world.startPayloads[0]);
    const secondTurn = await submit(second);
    world.emit({ type: "turn_done", turnId: secondTurn.turnId, reason: "completed" });
    const next = { ...request, clientMessageId: "next" };
    await expectError(await call(turns, next), 429, "rate_limited");
    world.advanceHour();
    const last = await submit(first, next);
    world.emit({ type: "turn_done", turnId: last.turnId, reason: "completed" });
    await expectError(await call(turns, { ...request, clientMessageId: "daily" }), 429, "rate_limited");
    await expectError(await call(turns, invalid.createTurnRequest?.[0]), 400, "validation_failed");
    await expectError(await call(turns, { ...request, limits: { maxToolCalls: 1 } }), 400, "validation_failed");
  });
  await test("poll and SSE replay committed redacted events and enforce cursor and stream limits", async context => {
    const world = await fixture(context), call = await world.start(true, { streamsPerApp: 1, streams: 2 });
    world.connect(true);
    const create = async (headers?: Record<string, string>) => base + "/" + schemas.conversation.parse(await (await call(base, {}, headers)).json()).conversationId;
    const chat = await create(), other = await create(world.otherKey), third = await create(world.thirdKey);
    const { turnId } = schemas.createTurnResponse.parse(await (await call(chat + "/turns", request)).json());
    const eventPath = chat + "/events";
    world.emit(schemas.event.parse(valid.event?.[0])); world.emit(schemas.event.parse(valid.event?.[1]));
    const stream = async (path: string, headers: Record<string, string> = {}) => {
      const response = await call(path + "?stream=1", undefined, headers);
      assert.equal(response.status, 200); assert.equal(response.headers.get("content-type"), "text/event-stream");
      const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
      context.after(() => reader.cancel());
      let buffer = "";
      return async () => {
        while (!buffer.includes("\n\n")) {
          const next = await reader.read(); assert.equal(next.done, false);
          buffer += next.value;
        }
        const end = buffer.indexOf("\n\n"), frame = buffer.slice(0, end); buffer = buffer.slice(end + 2);
        return frame;
      };
    };
    const frame = await stream(eventPath, { "last-event-id": "1" });
    assert.match(await frame(), /^id: 2\nevent: status\n/u);
    await expectError(await call(eventPath, undefined, { accept: "text/event-stream" }), 429, "rate_limited");
    const otherFrame = await stream(other + "/events", world.otherKey);
    await expectError(await call(third + "/events?stream=1", undefined, world.thirdKey), 429, "rate_limited");
    await expectError(await call(eventPath, undefined, { accept: "text/event-stream", authorization: "Bearer invalid", "last-event-id": "1" }), 401, "invalid_api_key");
    world.tick();
    assert.equal(await otherFrame(), ": heartbeat"); assert.equal(await frame(), ": heartbeat");
    for (const delta of [APP_KEY_PREFIX, "abc"]) world.emit({ type: "text_delta", delta, turnId });
    world.emit({ type: "turn_done", turnId, reason: "completed" });
    const { events } = schemas.eventsResponse.parse(await (await call(eventPath + "?afterEventId=2")).json());
    assert.equal(events.length, 2); assert.deepEqual(events[0]?.event, { type: "text_delta", turnId, delta: "[REDACTED]" });
    for (const event of events) {
      const [id, type, data] = (await frame()).split("\n");
      assert.deepEqual([id, type], [`id: ${event.eventId}`, `event: ${event.event.type}`]);
      assert.deepEqual(JSON.parse(data!.slice("data: ".length)), event);
    }
    world.store.sweepEvents("9999-01-01");
    await expectError(await call(eventPath, undefined, { accept: "text/event-stream", "last-event-id": "1" }), 410, "cursor_expired");
    await expectError(await call(eventPath + "?afterEventId=1"), 410, "cursor_expired");
    await expectError(await call(eventPath + "?afterEventId=-1"), 400, "validation_failed");
  });

  await test("app callbacks require both IDs and body limits and forward connector outcomes", async context => {
    const world = await fixture(context), call = await world.start(true);
    await expectError(await call(base, {}), 503, "worker_node_offline");
    world.connect(false); await expectError(await call(base, {}), 503, "worker_node_offline");
    assert.ok(world.reports.includes("connector_upgrade_required"));
    world.connect(true);
    const create = async () => base + "/" + schemas.conversation.parse(await (await call(base, {})).json()).conversationId;
    const chat = await create(), other = await create();
    const { turnId } = schemas.createTurnResponse.parse(await (await call(chat + "/turns", request)).json());
    const tool = schemas.event.parse(valid.event?.[5]), question = schemas.event.parse(valid.event?.[6]);
    assert.ok(tool.type === "tool_call" && question.type === "question");
    world.emit({ ...tool, turnId }); world.emit({ ...tool, turnId, callId: "closed" }); world.emit({ ...question, turnId });
    for (const [path, body] of [[`/tool-results/${tool.callId}`, valid.toolResultRequest?.[0]],
      [`/questions/${question.questionId}/answer`, valid.questionAnswerRequest?.[0]], [`/turns/${turnId}/stop`, {}]] as const) {
      await expectError(await call(other + path, body), 404, "not_found");
      await expectError(await call(chat + path, body, world.otherKey), 404, "not_found");
      await expectError(await call(chat + path, body, { "x-harborwall-app-user-id": "other-user" }), 404, "not_found");
    }
    assert.deepEqual(await (await call(chat + `/questions/${question.questionId}/answer`, valid.questionAnswerRequest?.[0])).json(), valid.questionAnswerResponse?.[0]);
    const resultPath = chat + `/tool-results/${tool.callId}`;
    assert.deepEqual(await (await call(resultPath, valid.toolResultRequest?.[0])).json(), { accepted: true, endedTurn: true });
    assert.deepEqual(await (await call(resultPath, valid.toolResultRequest?.[0])).json(), valid.toolResultResponse?.[0]);
    await expectError(await call(resultPath, valid.toolResultRequest?.[1]), 409, "tool_result_conflict");
    await expectError(await call(chat + "/tool-results/closed", valid.toolResultRequest?.[0]), 409, "tool_call_closed");
    const stopped = schemas.createTurnResponse.parse(await (await call(other + "/turns", request)).json());
    assert.deepEqual(await (await call(other + `/turns/${stopped.turnId}/stop`, {})).json(), valid.stopResponse?.[0]);
    const limit = APP_SETTINGS_SCHEMAS.maxBodyBytes, oversized = { ...request, text: "a".repeat(limit) };
    await expectError(await call(chat + "/turns", oversized), 413, "payload_too_large");
    await expectError(await call(chat + "/turns", oversized, { authorization: "Bearer invalid" }), 401, "invalid_api_key");
    const raw = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array(limit + 1)); controller.close(); } });
    await expectError(await call(chat + "/turns", undefined, {}, raw), 413, "payload_too_large");
  });
});
