import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import test, { type TestContext } from "node:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { APP_KEY_PREFIX, APP_SURFACE_SCHEMAS as schemas } from "@cairn/contract/app-surface";
import { APP_SETTINGS_SCHEMAS } from "@cairn/contract/config";
import { APP_SURFACE_SQLITE_SUFFIX } from "@cairn/contract/host-state-list";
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
import { ACCESS_AUDIENCE_TAG, ACCESS_TEAM_DOMAIN, ALLOWED_ORIGIN, closeTestSidecar, sidecarConfig, startHandshakeTestSidecar, TEST_HANG_CEILING_MILLISECONDS, UNTRUSTED_ORIGIN } from "./helpers.mts";
const { valid, invalid } = JSON.parse(readFileSync(new URL("../../../docs/app-surface-v1/conformance-fixtures.json", import.meta.url), "utf8")) as Record<"valid" | "invalid", Record<string, unknown[]>>;
const definition = schemas.appDefinition.parse(valid.appDefinition?.[0]);
const request = schemas.createTurnRequest.parse(valid.createTurnRequest?.[0]);
const base = "/api/app/v1/conversations", worker = { nodeId: "worker", secret: "fixture-worker-transport" };
const secondWorker = { nodeId: "second-worker", secret: "fixture-second-transport" }, workers = [worker, secondWorker];
const settings = "/api/settings/app-surface", conversationSettings = settings + "/conversations", operator = `operator@${ACCESS_TEAM_DOMAIN}`;
const owner = schemas.appUserId.parse(valid.appUserId?.[0]), appId = definition.appId;
const activeFlags = schemas.capabilities.parse(valid.capabilities?.[0]).capabilities;
async function fixture(context: TestContext, appTurns = definition.limits.maxConcurrentTurns) {
  const directory = await mkdtemp(join(tmpdir(), "cairn-app-conversations-")), fleet = join(directory, "private", "fleet"), release: Array<() => void | Promise<void>> = [];
  context.after(async () => {
    try { for (const close of release.reverse()) await close(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  });
  let store = await openAppSurfaceStore(fleet); release.push(() => store.close());
  const now = new Date(), at = now.toISOString(), reports: string[] = [], thirdApp = "third-app";
  const seed = (appId: string, maxConcurrentTurns = definition.limits.maxConcurrentTurns) => {
    assert.ok(store.addDefinition({ appId, definitionVersion: definition.definitionVersion, definitionJson: JSON.stringify({ ...definition, appId, limits: { ...definition.limits, maxConcurrentTurns } }), createdAt: at, updatedAt: at }));
    const credential = mintAppKey(store, appId, "test", now); assert.ok(credential);
    return { authorization: `Bearer ${credential.key}` };
  };
  const key = seed(definition.appId, appTurns), otherKey = seed("another-app", 2), thirdKey = seed(thirdApp);
  const memory = memoryUplink(secret => workers.find(node => node.secret === secret)?.nodeId);
  const uplink = await startUplink(close => release.push(close), {
    bindHost: "127.0.0.1", port: 0, verifier: new StaticMachineRegistry(workers), helloTimeoutMs: TEST_HANG_CEILING_MILLISECONDS, transportFactory: memory.transportFactory,
  });
  const authority = new MachineAuthorityRegistry({ sendOnControlLeg: (nodeId, frame) => uplink.sendOnControlLeg(nodeId, frame) });
  uplink.useAuthority(authority); authority.bindDispatcher(uplink.actionDispatcher as unknown as AuthorityDispatcherPort);
  let relay: ReturnType<typeof createAppAgentRelay> | undefined, refuseStart = false, pendingPurgeReplies = 0, peakPurgeReplies = 0;
  let disconnectOnStart = false;
  let holdFence: ((acknowledge: () => void) => void) | undefined;
  const refusal = { purge: false, stop: false };
  const openRelay = () => Promise.resolve(relay ??= createAppAgentRelay(store, uplink, undefined, TEST_HANG_CEILING_MILLISECONDS, error => reports.push(String(error))));
  let replay: Promise<void> | undefined, replayAfterReconnect = false;
  release.push(authority.onFenceAcknowledged(nodeId => { if (replayAfterReconnect) replay = openRelay().then(active => active.purgePending(nodeId)); }));
  const stops: string[] = [], purges: string[] = [];
  const startPayloads: Array<{ conversationId: string; turnId: string; workerGeneration: number; contextNote?: string | undefined;
    images?: ReturnType<typeof schemas.createTurnRequest.parse>["images"] }> = [];
  const accepted = new Map<string, string>();
  let peer: ReturnType<typeof memory.dialRawLeg>;
  const emit = (event: AppAgentEvent["event"], start = startPayloads.at(-1)) => {
    assert.ok(peer && start);
    peer.send(JSON.stringify({ type: "connector.app-agent.event", nodeId: worker.nodeId, conversationId: start.conversationId,
      turnId: start.turnId, workerGeneration: start.workerGeneration, event }));
  };
  const connect = (appAgent: boolean, node = worker) => {
    const socket = memory.dialRawLeg(node.secret); assert.ok(socket);
    if (node === worker) { peer?.close(1000, "replace fixture peer"); peer = socket; }
    const send = (body: object) => socket.send(JSON.stringify(body));
    socket.onMessage(text => {
      const frame = parseSidecarFrame(text);
      if (frame.type === "connector.fence") return replyToFence(() =>
        send({ type: "connector.fence.ack", fence: frame.fence, legId: "worker-leg", daemonGeneration: 1 }));
      if (frame.type !== "connector.action.request") return;
      const reply = (result: AppAgentResult) => send({ type: "connector.action.reply", requestId: frame.requestId, action: frame.action, outcome: "ok", result });
      if (frame.action === "app-agent.turn.start") return startReply(frame.payload, socket, reply);
      let result: AppAgentResult = { accepted: true };
      if (frame.action === "app-agent.tool.result") {
        const { callId, response, turnId } = frame.payload, prior = accepted.get(callId);
        if (callId === "closed" || turnId !== startPayloads.findLast(start => start.conversationId === frame.payload.conversationId)?.turnId)
          result = { code: "tool_call_closed" };
        else if (prior !== undefined) result = prior === JSON.stringify(response) ? { accepted: true, idempotent: true, endedTurn: true } : { code: "tool_result_conflict" };
        else {
          accepted.set(callId, JSON.stringify(response)); result = { accepted: true, endedTurn: response.endTurn === true };
          if (response.endTurn) emit({ type: "turn_done", turnId, reason: "tool_ended_turn" });
        }
      }
      if (frame.action === "app-agent.question.answer") result = schemas.questionAnswerResponse.parse(valid.questionAnswerResponse?.[0]);
      if (frame.action === "app-agent.stop" && frame.payload.turnId) return reply(stopReply(frame.payload.turnId));
      if (frame.action !== "app-agent.purge") return reply(result);
      purges.push(frame.payload.conversationId);
      peakPurgeReplies = Math.max(peakPurgeReplies, ++pendingPurgeReplies);
      queueMicrotask(() => { pendingPurgeReplies--; reply(refusal.purge ? { code: "internal_error" } : { accepted: true }); });
    });
    send({ type: "connector.hello", protocolVersion: CONNECTOR_PROTOCOL_VERSION, forkCommit: "8504e5cf", daemonProtocolVersion: 20, ...(appAgent ? { appAgent: true } : {}) });
    send({ type: "connector.feed.status", status: "feed-available" });
  };
  const replyToFence = (acknowledge: () => void) => holdFence === undefined ? acknowledge() : holdFence(acknowledge);
  const connectWithoutFenceAck = async () => {
    const fence = Promise.withResolvers<() => void>();
    holdFence = fence.resolve;
    connect(true);
    const acknowledge = await fence.promise;
    return async () => {
      const acknowledged = Promise.withResolvers<void>();
      const unsubscribe = authority.onFenceAcknowledged(nodeId => { if (nodeId === worker.nodeId) acknowledged.resolve(); });
      try { holdFence = undefined; acknowledge(); await acknowledged.promise; } finally { unsubscribe(); }
    };
  };
  const startReply = (payload: typeof startPayloads[number], socket: typeof peer, reply: (result: AppAgentResult) => void) => {
    startPayloads.push(payload);
    if (disconnectOnStart) { socket.close(1000, "fixture disconnected before reply"); return; }
    reply(refuseStart ? { code: "claude_route_unavailable" } : { accepted: true });
  };
  const stopReply = (turnId: string): AppAgentResult => {
    stops.push(turnId);
    if (refusal.stop) return { code: "internal_error" };
    emit({ type: "turn_done", turnId, reason: "stopped" }); return { accepted: true };
  };
  const audienceTag = "abcd".repeat(16), pair = await generateKeyPair("RS256", { extractable: true });
  const sign = (claims: object, audience: string) => new SignJWT({ type: "app", ...claims }).setIssuer(`https://${ACCESS_TEAM_DOMAIN}`)
    .setAudience(audience).setExpirationTime("5m").setProtectedHeader({ alg: "RS256" }).sign(pair.privateKey);
  const assertion = await sign({ common_name: "test" }, audienceTag), operatorAssertion = await sign({ email: operator }, ACCESS_AUDIENCE_TAG);
  const stopping = new AbortController(), heartbeats = new Set<() => void>();
  let clock = new Date(at.slice(0, 10) + "T00:00:00.000Z");
  const start = async (mounted?: boolean, quotas?: NonNullable<AppSurfaceOptions["conversations"]>["quotas"], held = false, checkPerson = false, photoUploads = false) => {
    const handle = await startHandshakeTestSidecar({ ...sidecarConfig(), access: { teamDomain: ACCESS_TEAM_DOMAIN, audienceTag: ACCESS_AUDIENCE_TAG, operatorEmail: operator }, appAccess: { teamDomain: ACCESS_TEAM_DOMAIN, audienceTag } }, {
      ...(checkPerson ? { personWebOrigin: ALLOWED_ORIGIN } : {}),
      readUpdateHold: () => held ? {} : undefined, accessKeySet: createLocalJWKSet({ keys: [await exportJWK(pair.publicKey)] }),
      appSurface: mountAppSurface({ loadStore: () => store, photoUploads, ...(mounted === undefined ? {} : { mountConversationRoutes: mounted }),
        report: message => reports.push(message), conversations: { openRelay, workerNodeId: worker.nodeId,
          checkWorker: nodeId => { uplink.appAgentRoute(nodeId, "app-agent.turn.start", TEST_HANG_CEILING_MILLISECONDS); },
          stopping: stopping.signal, now: () => clock, scheduleHeartbeat: run => { heartbeats.add(run); return () => { heartbeats.delete(run); }; },
          ...(quotas === undefined ? {} : { quotas }) } }),
    });
    release.push(async () => { stopping.abort(); await closeTestSidecar(handle); });
    return (path: string, body?: unknown, headers?: Record<string, string>, raw?: ReadableStream<Uint8Array>,
      method = body === undefined && raw === undefined ? "GET" : "POST", signal?: AbortSignal) =>
      fetch(`http://127.0.0.1:${handle.address.port}${path}`, {
        method, signal: signal ?? AbortSignal.timeout(TEST_HANG_CEILING_MILLISECONDS),
        headers: { ...(path.startsWith(settings) ? { "cf-access-jwt-assertion": operatorAssertion, origin: ALLOWED_ORIGIN }
          : { "cf-access-jwt-assertion": assertion, "x-harborwall-app-user-id": owner, ...key }),
          ...(body === undefined && raw === undefined ? {} : { "content-type": "application/json" }), ...headers },
        ...(raw === undefined ? { ...(body === undefined ? {} : { body: JSON.stringify(body) }) } : { body: raw, duplex: "half" }),
      });
  };
  return { start, connect, connectWithoutFenceAck, openRelay, get store() { return store; }, refuseStart: (refuse: boolean) => { refuseStart = refuse; },
    databasePath: fleet + APP_SURFACE_SQLITE_SUFFIX, disconnectOnStart: () => { disconnectOnStart = true; },
    reopenStore: async (beforeOpen?: (path: string) => void) => {
      relay = undefined; store.close(); beforeOpen?.(fleet + APP_SURFACE_SQLITE_SUFFIX); store = await openAppSurfaceStore(fleet);
    },
    get relayOpened() { return relay !== undefined; },
    otherKey, thirdKey, thirdApp, reports, startPayloads, emit, stops, purges, get replay() { return replay; },
    get peakPurgeReplies() { return peakPurgeReplies; }, refusal,
    disconnect: () => { replayAfterReconnect = true; peer.close(1000, "fixture offline"); },
    tick: () => { for (const run of heartbeats) run(); },
    get now() { return clock; }, advanceHour: (hours = 1) => { clock = new Date(clock.getTime() + hours * 3_600_000); } };
}
const createChat = async (call: Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>["start"]>>, body: unknown = {}, headers?: Record<string, string>) =>
  base + "/" + schemas.conversation.parse(await (await call(base, body, headers)).json()).conversationId;
const chatId = (path: string) => path.slice(base.length + 1);
type ImageSettings = NonNullable<typeof definition.images>;
const jpeg = { mediaType: "image/jpeg", data: "/9j/" };
function enablePhotos(world: Awaited<ReturnType<typeof fixture>>, images: ImageSettings) {
  const at = world.now.toISOString(), photo = { ...definition, definitionVersion: definition.definitionVersion + 1, images };
  assert.ok(world.store.addDefinition({ appId, definitionVersion: photo.definitionVersion,
    definitionJson: JSON.stringify(photo), createdAt: at, updatedAt: at }));
}
async function connected(context: TestContext, appTurns?: number) {
  const world = await fixture(context, appTurns); world.connect(true);
  return { world, call: await world.start() };
}
async function expectError(response: Response, status: number, code: string) {
  assert.equal(response.status, status); assert.equal(schemas.httpError.parse(await response.json()).error.code, code);
}
await withSharedPowerShell(async () => {
  await test("production mounts conversation routes and capabilities unless explicitly disabled", async context => {
    const world = await fixture(context), production = await world.start(), disabled = await world.start(false);
    await expectError(await disabled(base), 404, "not_found");
    const held = await world.start(undefined, undefined, true), disabledHeld = await world.start(false, undefined, true);
    for (const [call, path, status, code] of [[held, base, 405, "method_not_allowed"], [held, base + "/chat/events", 405, "method_not_allowed"],
      [disabledHeld, base, 404, "not_found"], [held, "/api/app/v1/capabilities", 405, "method_not_allowed"]] as const)
      await expectError(await call(path, undefined, {}, undefined, "OPTIONS"), status, code);
    const flags = async (call: typeof production) => schemas.capabilities.parse(await (await call("/api/app/v1/capabilities")).json()).capabilities;
    assert.deepEqual(await flags(disabled), { ...activeFlags, agent: false, questions: false, toolCallbacks: false, stop: false, resume: false });
    assert.deepEqual(await flags(production), activeFlags);
    assert.deepEqual(schemas.conversationList.parse(await (await production(base)).json()).conversations, []);
  });
  await test("rotated keys keep chats and revoked keys close streams and cancel turns", async context => {
    const { world, call } = await connected(context), chat = await createChat(call);
    const events = chat + "/events", keys = settings + "/apps/" + appId + "/keys";
    const { turnId } = schemas.createTurnResponse.parse(await (await call(chat + "/turns", request)).json());
    const stream = await call(events + "?stream=1"); assert.equal(stream.status, 200);
    const { key } = await (await call(keys, { label: "replacement" })).json() as { key: string };
    assert.ok(key); const replacement = { authorization: `Bearer ${key}` };
    assert.equal((await call(chat, undefined, replacement)).status, 200);
    const replacementStream = await call(events + "?stream=1", undefined, replacement); assert.equal(replacementStream.status, 200);
    const replacementReader = replacementStream.body!.pipeThrough(new TextDecoderStream()).getReader(); context.after(() => replacementReader.cancel());
    const [old] = world.store.listKeys(appId).filter(key => key.label === "test"); assert.ok(old);
    const tool = schemas.event.parse(valid.event?.[5]); assert.equal(tool.type, "tool_call");
    world.emit({ ...tool, turnId });
    assert.match((await replacementReader.read()).value ?? "", /^id: \d+\nevent: tool_call\n/u);
    world.refusal.stop = true;
    assert.equal((await call(keys + "/" + old.keyId, undefined, {}, undefined, "DELETE")).status, 200);
    assert.deepEqual(world.stops, [turnId]);
    const data = (await stream.text()).split("\n").find(line => line.startsWith("data: ") && line.includes("key_revoked")); assert.ok(data);
    assert.deepEqual(schemas.eventEnvelope.parse(JSON.parse(data.slice(6))).event, { type: "error", code: "key_revoked", message: "Key revoked" });
    const replay = async () => schemas.eventsResponse.parse(await (await call(events, undefined, replacement)).json()).events;
    world.emit({ type: "status", state: "working" });
    assert.equal(schemas.conversation.parse(await (await call(chat, undefined, replacement)).json()).activeTurnId, turnId);
    const result = await call(chat + "/tool-results/" + tool.callId, valid.toolResultRequest?.[0], replacement);
    assert.deepEqual([result.status, world.store.recordIdempotency([definition.appId, owner, chatId(chat)], "tool_result", tool.callId, "0".repeat(64), () => null)], [409, null]);
    assert.deepEqual((await replay()).map(({ event }) => event.type), ["tool_call"]);
    world.refusal.stop = false; await (await world.openRelay()).purgePending(worker.nodeId);
    assert.deepEqual(world.stops, [turnId, turnId]);
    assert.match((await replacementReader.read()).value ?? "", /^id: \d+\nevent: turn_done\n/u);
    assert.deepEqual((await replay()).map(({ event }) => event.type), ["tool_call", "turn_done"]);
    for (const path of [events, events + "?stream=1"]) await expectError(await call(path), 401, "invalid_api_key");
    assert.ok(world.store.getKey(old.keyId)?.revokedAt);
    assert.equal(schemas.conversation.parse(await (await call(chat, undefined, replacement)).json()).lastTurn?.status, "stopped");
  });
  await test("four full-size photos reach the worker through the advertised turn budget", async context => {
    const world = await fixture(context); world.connect(true);
    const call = await world.start(undefined, undefined, false, false, true), textChat = await createChat(call);
    const maxBytes = 1024 * 1024, maxCount = 4;
    enablePhotos(world, { maxBytes, maxCount, mediaTypes: ["image/jpeg"] });
    const photoChat = await createChat(call);
    const { limits } = schemas.capabilities.parse(await (await call("/api/app/v1/capabilities")).json());
    assert.ok(limits.images);
    const jpegBytes = Buffer.alloc(maxBytes); jpegBytes.set([255, 216, 255]);
    const images = Array.from({ length: maxCount }, () => ({ ...jpeg, data: jpegBytes.toString("base64") }));
    const body = JSON.stringify({ ...request, images }).padEnd(limits.images.maxTurnBodyBytes, " ");
    const stream = (value: string) => new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(Buffer.from(value)); controller.close(); } });
    const reply = await call(photoChat + "/turns", undefined, {}, stream(body));
    assert.equal(reply.status, 202);
    assert.deepEqual(world.startPayloads[0]?.images, images);
    const large = "x".repeat(APP_SETTINGS_SCHEMAS.maxBodyBytes + 1);
    await expectError(await call(textChat + "/turns", { ...request, text: large }), 413, "payload_too_large");
    await expectError(await call(base, { metadata: { large } }), 413, "payload_too_large");
    await expectError(await call(photoChat + "/turns", { ...request, text: large }), 413, "payload_too_large");
    await expectError(await call(photoChat + "/turns", undefined, {}, stream(body + " ")), 413, "payload_too_large");
  });

  await test("photo turn refusals enforce pinned image limits and the conversation budget", async context => {
    const world = await fixture(context); world.connect(true);
    enablePhotos(world, { maxBytes: 3, maxCount: 1, mediaTypes: ["image/jpeg"], maxImagesPerConversation: 1 });
    const call = await world.start(undefined, undefined, false, false, true);
    const turns = await createChat(call) + "/turns", full = await createChat(call) + "/turns";
    const accepted = await call(full, { ...request, images: [jpeg] });
    assert.equal(accepted.status, 202);
    const { turnId } = schemas.createTurnResponse.parse(await accepted.json());
    world.emit({ type: "turn_done", turnId, reason: "completed" });
    for (const [path, body, status, code] of [
      [turns, { padding: " ".repeat(APP_SETTINGS_SCHEMAS.maxBodyBytes + 4096) }, 413, "payload_too_large"],
      [turns, { images: [{ ...jpeg, data: "/9j/AA==" }] }, 413, "payload_too_large"],
      [turns, { images: [{ ...jpeg, data: "AAAA" }] }, 400, "validation_failed"],
      [turns, { images: [{ ...jpeg, data: "****" }] }, 400, "validation_failed"],
      [turns, { images: [jpeg, jpeg] }, 400, "validation_failed"],
      [turns, { images: [{ mediaType: "image/png", data: "iVBORw0KGgo=" }] }, 400, "validation_failed"],
      [full, { clientMessageId: "next", images: [jpeg] }, 400, "validation_failed"],
    ] as const) await expectError(await call(path, { ...request, ...body }), status, code);
    assert.equal(world.startPayloads.length, 1);
  });

  await test("an active photo turn replays its turn ID and rejects changed images", async context => {
    const world = await fixture(context); world.connect(true);
    enablePhotos(world, { maxBytes: 4, maxCount: 1, mediaTypes: ["image/jpeg"], maxImagesPerConversation: 1 });
    const call = await world.start(undefined, undefined, false, false, true), chat = await createChat(call), turns = chat + "/turns";
    const body = { ...request, images: [jpeg] }, accepted = await call(turns, body);
    assert.equal(accepted.status, 202);
    const first = schemas.createTurnResponse.parse(await accepted.json()), retry = await call(turns, body);
    assert.equal(retry.status, 200);
    assert.deepEqual(await retry.json(), { ...first, idempotent: true });
    await expectError(await call(turns, { ...body, images: [{ ...jpeg, data: "/9j/AA==" }] }), 409, "idempotency_conflict");
    assert.equal(world.startPayloads.length, 1);
  });

  await test("refused photos stay counted without entering reports, HTTP errors or SQLite", async context => {
    const world = await fixture(context); world.connect(true);
    const data = jpeg.data + Buffer.from("photo-sentinel").toString("base64");
    enablePhotos(world, { maxBytes: 64, maxCount: 1, mediaTypes: ["image/jpeg"] });
    const call = await world.start(undefined, undefined, false, false, true), chat = await createChat(call);
    world.refuseStart(true);
    const reply = await call(chat + "/turns", { ...request, images: [{ ...jpeg, data }] });
    assert.ok(!(await reply.clone().text()).includes(data));
    await expectError(reply, 503, "claude_route_unavailable");
    assert.equal(world.startPayloads[0]?.images?.[0]?.data, data);
    assert.ok(!world.reports.join("\n").includes(data));
    const database = new DatabaseSync(world.databasePath, { readOnly: true });
    try {
      const usage = database.prepare("SELECT imageCount, encodedBytes FROM conversation_image_usage WHERE conversationId = ?").get(chatId(chat));
      assert.deepEqual({ ...usage }, { imageCount: 1, encodedBytes: data.length });
      for (const { name } of database.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all()) {
        assert.equal(typeof name, "string");
        const rows = database.prepare(`SELECT * FROM "${String(name).replaceAll('"', '""')}"`).all();
        assert.ok(!JSON.stringify(rows).includes(data), String(name));
      }
    } finally { database.close(); }
  });

  await test("photo turns reject secrets in validated text and context notes", async context => {
    const world = await fixture(context); world.connect(true);
    enablePhotos(world, { maxBytes: 3, maxCount: 1, mediaTypes: ["image/jpeg"] });
    const call = await world.start(undefined, undefined, false, false, true), chat = await createChat(call);
    for (const field of ["text", "contextNote"]) {
      await expectError(await call(chat + "/turns", { ...request, images: [jpeg], [field]: APP_KEY_PREFIX + "fixture" }), 400, "validation_failed");
    }
    assert.equal(world.startPayloads.length, 0);
  });

  await test("large photo upload slots spare small turns and return after success, refusal and disconnect", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async context => {
    const world = await fixture(context); world.connect(true);
    enablePhotos(world, { maxBytes: 3, maxCount: 1, mediaTypes: ["image/jpeg"] });
    const call = await world.start(undefined, undefined, false, false, true), chat = await createChat(call), turns = chat + "/turns";
    const body = { ...request, images: [jpeg] }, header = "x-test-photo-upload";
    const reads = new Map<string, { started: () => void; closed: () => void }>();
    context.mock.method(IncomingMessage.prototype, "iterator", function (
      this: IncomingMessage, options: Parameters<IncomingMessage["iterator"]>[0],
    ) {
      const marker = this.headers[header];
      const read = typeof marker === "string" ? reads.get(marker) : undefined;
      if (read !== undefined) { this.once("close", read.closed); read.started(); }
      return Readable.prototype.iterator.call(this, options);
    });
    async function hold(marker: string) {
      const started = Promise.withResolvers<void>(), closed = Promise.withResolvers<void>(), abort = new AbortController();
      reads.set(marker, { started: started.resolve, closed: closed.resolve });
      const encoder = new TextEncoder();
      let stream!: ReadableStreamDefaultController<Uint8Array>;
      const raw = new ReadableStream<Uint8Array>({ start(controller) { stream = controller; stream.enqueue(encoder.encode("{")); } });
      context.after(() => abort.abort());
      const reply = call(turns, undefined, { [header]: marker }, raw, "POST",
        AbortSignal.any([abort.signal, AbortSignal.timeout(TEST_HANG_CEILING_MILLISECONDS)]));
      await started.promise;
      return { closed: closed.promise, reply, abort, finish: (tail: string) => { stream.enqueue(encoder.encode(tail)); stream.close(); } };
    }
    const first = await hold("first"), second = await hold("second");
    const textTurns = await createChat(call) + "/turns", photoTurns = await createChat(call) + "/turns";
    for (const [path, payload] of [[textTurns, request], [photoTurns, body]] as const) {
      const reply = await call(path, payload);
      assert.equal(reply.status, 202);
      const { turnId } = schemas.createTurnResponse.parse(await reply.json());
      world.emit({ type: "turn_done", turnId, reason: "completed" });
    }
    await expectError(await call(turns, { ...body, text: "x".repeat(APP_SETTINGS_SCHEMAS.maxBodyBytes) }), 429, "rate_limited");
    first.finish(JSON.stringify(body).slice(1));
    assert.equal((await first.reply).status, 202);
    const refused = await hold("refused");
    refused.finish("}");
    await expectError(await refused.reply, 400, "validation_failed");
    const disconnected = await hold("disconnected"), rejected = assert.rejects(disconnected.reply, { name: "AbortError" });
    disconnected.abort.abort();
    await rejected;
    await disconnected.closed;
    const recovered = await hold("recovered");
    recovered.finish(JSON.stringify(body).slice(1));
    assert.equal((await recovered.reply).status, 200);
    second.finish("}");
    await expectError(await second.reply, 400, "validation_failed");
  });

  await test("an unacknowledged fence refunds photo usage and allows the same request after acknowledgment", async context => {
    const world = await fixture(context), acknowledge = await world.connectWithoutFenceAck();
    enablePhotos(world, { maxBytes: 3, maxCount: 1, mediaTypes: ["image/jpeg"], maxImagesPerConversation: 1 });
    const call = await world.start(undefined, undefined, false, false, true), chat = await createChat(call);
    const body = { ...request, images: [jpeg] }, turns = chat + "/turns", db = new DatabaseSync(world.databasePath);
    try {
      await expectError(await call(turns, body), 503, "claude_route_unavailable");
      const usage = db.prepare("SELECT imageCount, encodedBytes FROM conversation_image_usage WHERE conversationId = ?").get(chatId(chat));
      assert.equal(usage?.imageCount ?? 0, 0);
      assert.equal(usage?.encodedBytes ?? 0, 0);
      assert.equal(world.startPayloads.length, 0);
      await acknowledge();
      assert.equal((await call(turns, body)).status, 202);
      assert.equal(world.startPayloads.length, 1);
    } finally { db.close(); }
  });

  await test("image usage survives uncertain delivery and clears on purge, with failed admission refunded", async context => {
    const world = await fixture(context); world.connect(true);
    enablePhotos(world, { maxBytes: 3, maxCount: 1, mediaTypes: ["image/jpeg"], maxImagesPerConversation: 1 });
    const call = await world.start(undefined, undefined, false, false, true), chat = await createChat(call);
    const db = new DatabaseSync(world.databasePath);
    try {
      const usage = () => db.prepare("SELECT imageCount, encodedBytes FROM conversation_image_usage WHERE conversationId = ?").get(chatId(chat));
      const body = { ...request, images: [jpeg] }, turns = chat + "/turns";
      db.exec(`CREATE TRIGGER ignore_start BEFORE UPDATE OF activeTurnId ON conversations
        WHEN NEW.activeTurnId IS NOT NULL BEGIN SELECT RAISE(IGNORE); END`);
      await expectError(await call(turns, body), 409, "turn_in_progress");
      assert.equal(usage()?.imageCount ?? 0, 0);
      assert.equal(usage()?.encodedBytes ?? 0, 0);
      assert.equal(world.startPayloads.length, 0);
      db.exec("DROP TRIGGER ignore_start");
      world.disconnectOnStart();
      await expectError(await call(turns, body), 503, "worker_node_offline");
      assert.equal(world.startPayloads.length, 1);
      assert.deepEqual({ ...usage() }, { imageCount: 1, encodedBytes: 4 });
      assert.equal((await call(chat, undefined, {}, undefined, "DELETE")).status, 200);
      assert.equal(usage(), undefined);
    } finally {
      db.close();
    }
  });

  await test("idle photo chats expire using their pinned definition and pre-restart activity", async context => {
    const world = await fixture(context);
    const call = await world.start(undefined, undefined, false, false, true);
    world.connect(true);
    const text = await createChat(call);
    enablePhotos(world, { maxBytes: 3, maxCount: 1, mediaTypes: ["image/jpeg"] });
    const idle = await createChat(call), orphan = await createChat(call), active = await createChat(call);
    const old = world.now.toISOString();
    const read = (chat: string) => world.store.getConversation(appId, owner, chatId(chat));
    const begin = (chat: string) => world.store.updateTurn([appId, owner, chatId(chat)], null, "turn", null, old);
    assert.equal(begin(orphan), true);
    world.advanceHour(25);
    const recent = await createChat(call);
    await world.reopenStore();
    world.store.recoverTurns(world.now.toISOString());
    assert.equal(read(orphan)?.updatedAt, old);
    assert.equal(read(orphan)?.activeTurnId, null);
    assert.equal(begin(active), true);
    assert.equal(world.store.sweepIdleImageConversations(world.now), 2);
    assert.equal(read(idle), null);
    assert.equal(read(orphan), null);
    assert.equal(read(active)?.activeTurnId, "turn");
    assert.ok(read(text));
    assert.ok(read(recent));
    assert.deepEqual(world.store.pendingPurges().map(row => row.reason), ["expired", "expired"]);
  });

  await test("disabled photo turns respect the existing body cap and never dispatch", async context => {
    const { world, call } = await connected(context), chat = await createChat(call);
    const images = [{ mediaType: "image/jpeg", data: "/9j/" }];
    const reply = await call(chat + "/turns", { ...request, images });
    assert.deepEqual([reply.status, world.startPayloads.length], [400, 0]);
    assert.equal(schemas.httpError.parse(await reply.json()).error.code, "validation_failed");
    const sized = [{ ...images[0]!, data: "/9j/" + "AAAA".repeat(65_536) }];
    await expectError(await call(chat + "/turns", { ...request, images: sized }), 413, "payload_too_large");
    assert.equal(world.startPayloads.length, 0);
  });
  await test("one photo switch controls capabilities and dispatch for pinned definitions", async context => {
    const { world, call } = await connected(context), textChat = await createChat(call);
    const enabled = await world.start(true, undefined, false, false, true);
    const unmounted = await world.start(false, undefined, false, false, true);
    const flags = async (client: typeof call) => schemas.capabilities.parse(await (await client("/api/app/v1/capabilities")).json());
    assert.equal((await flags(enabled)).capabilities.images, false);
    const imageSettings = { maxCount: 1, maxBytes: 100, mediaTypes: ["image/jpeg"] };
    const photoDefinition = { ...definition, definitionVersion: definition.definitionVersion + 1, images: imageSettings };
    assert.ok(world.store.addDefinition({ appId, definitionVersion: photoDefinition.definitionVersion,
      definitionJson: JSON.stringify(photoDefinition), createdAt: world.now.toISOString(), updatedAt: world.now.toISOString() }));
    const photoChat = await createChat(enabled);
    const off = await flags(call), on = await flags(enabled);
    assert.equal(off.capabilities.images, false);
    assert.equal(Object.hasOwn(off.limits, "images"), false);
    assert.equal((await flags(unmounted)).capabilities.images, false);
    assert.equal(on.capabilities.images, true);
    assert.deepEqual(on.limits.images, { ...imageSettings, maxImagesPerConversation: 20, maxTurnBodyBytes: 263432,
      maxEncodedImageBytesPerConversation: 2720 });
    const images = [{ mediaType: "image/jpeg", data: "/9j/" }];
    await expectError(await call(photoChat + "/turns", { ...request, images }), 400, "validation_failed");
    await expectError(await enabled(textChat + "/turns", { ...request, images }), 400, "validation_failed");
    assert.equal(world.startPayloads.length, 0);
    const accepted = await enabled(photoChat + "/turns", { ...request, images });
    assert.equal(accepted.status, 202);
    assert.equal(world.startPayloads.length, 1);
    assert.deepEqual(world.startPayloads[0]?.images, images);
  });
  await test("revocation between request admission and dispatch refuses a new turn and late events", async context => {
    const { world, call } = await connected(context, 2), chat = await createChat(call), second = await createChat(call);
    const relay = await world.openRelay();
    const dispatch = relay.dispatch.bind(relay), key = world.store.listKeys(appId)[0]!;
    assert.equal((await call(chat + "/turns", request)).status, 202);
    context.mock.method(relay, "dispatch", (...args: Parameters<typeof dispatch>) => {
      assert.ok(world.store.revokeKey(appId, key.keyId, world.now.toISOString()));
      world.emit({ type: "status", state: "working" });
      return dispatch(...args);
    });
    await expectError(await call(second + "/turns", request), 401, "invalid_api_key");
    assert.equal(world.startPayloads.length, 1);
    assert.deepEqual(world.store.readEvents([appId, owner, chatId(chat)], 0), { kind: "events", events: [] });
  });
  await test("narrowing corpus access fences warm chats and advances the effective grant version", async context => {
    const { world, call } = await connected(context), sections = settings + "/sections/notes", apps = settings + "/apps/" + appId;
    world.store.syncProtectedPrefixes(["Protected"], world.now.toISOString());
    const scope = { name: "Notes", allowedPrefixes: ["docs", "protected", "private"], includedPaths: ["private/note.md"], excludedPrefixes: ["private"] };
    const put = (body: object) => call(sections, body, {}, undefined, "PUT").then(reply => reply.status);
    assert.equal(await put(scope), 200);
    const chat = await createChat(call), events = chat + "/events";
    for (const edit of [{ name: "Renamed notes" }, { excludedPrefixes: ["private", "archive"] }, { allowedPrefixes: ["docs"] }]) {
      assert.equal(await put({ ...scope, ...edit }), 200);
      assert.equal((await call(chat)).status, 200, JSON.stringify(edit));
    }
    const turn = schemas.createTurnResponse.parse(await (await call(chat + "/turns", request)).json());
    const stream = await call(events + "?stream=1"); assert.equal(stream.status, 200);
    world.refusal.purge = true;
    assert.equal(await put({ name: "Notes", allowedPrefixes: ["docs/public"] }), 200);
    assert.deepEqual(world.stops, [turn.turnId]);
    assert.equal(await stream.text(), "");
    await expectError(await call(events), 404, "not_found");
    await expectError(await call(chat + "/turns", request), 404, "not_found");
    const narrowed = world.store.getDefinition(appId);
    assert.deepEqual([narrowed?.grantVersion, narrowed?.definitionVersion], [2, definition.definitionVersion]);
    assert.equal(world.store.pendingPurges(worker.nodeId)[0]?.conversationId, chatId(chat));
    const next = await createChat(call);
    assert.equal((await call(apps, { ...definition, definitionVersion: definition.definitionVersion + 1, corpusGrants: [] }, {}, undefined, "PUT")).status, 200);
    await expectError(await call(next), 404, "not_found");
    assert.equal(world.store.getDefinition(appId)?.grantVersion, 3);
  });
  await test("protected prefix additions and clearing fence persisted grants", async context => {
    const { world, call } = await connected(context), first = await createChat(call);
    await world.reopenStore(path => {
      const db = new DatabaseSync(path);
      try { db.exec("DROP TABLE corpus_protection; ALTER TABLE event_sequences DROP COLUMN sweptThrough; PRAGMA user_version = 3"); } finally { db.close(); }
    });
    const reopened = await world.start();
    world.store.syncProtectedPrefixes(["restricted"], new Date().toISOString());
    assert.equal((await reopened(first)).status, 200);
    world.store.syncProtectedPrefixes(["restricted", "staff"], new Date().toISOString());
    await expectError(await reopened(first), 404, "not_found");
    const second = await createChat(reopened), grantVersion = world.store.getDefinition(appId)?.grantVersion;
    world.store.syncProtectedPrefixes([], new Date().toISOString());
    await expectError(await reopened(second), 404, "not_found");
    assert.equal(world.store.getDefinition(appId)?.grantVersion, Number(grantVersion) + 1);
  });
  await test("offline deletes and operator purges replay on the owning connector until acknowledged", async context => {
    const { world, call } = await connected(context), purgeUser = { "x-harborwall-app-user-id": "purge-user" };
    const deleted = await createChat(call), purged = await createChat(call, {}, purgeUser), appDeleted = await createChat(call, {}, world.otherKey);
    const conversationId = chatId(deleted), stop = `${conversationSettings}/${conversationId}/stop`, purge = conversationSettings + "/purge";
    const { turnId } = schemas.createTurnResponse.parse(await (await call(deleted + "/turns", request)).json());
    assert.match(await (await call(conversationSettings)).text(), new RegExp(turnId, "u"));
    const guarded = await world.start(undefined, undefined, false, true);
    assert.deepEqual([(await guarded(stop, {})).status, (await guarded(purge, { appId })).status, (await call(deleted)).status], [403, 403, 200]);
    assert.deepEqual([(await call(stop, {}, { origin: UNTRUSTED_ORIGIN })).status, (await call(stop, {})).status], [403, 200]);
    assert.deepEqual(world.stops, [turnId]);
    const remove = (path: string, headers?: Record<string, string>) => call(path, undefined, headers, undefined, "DELETE");
    for (const headers of [world.otherKey, purgeUser]) await expectError(await remove(deleted, headers), 404, "not_found");
    world.disconnect();
    const offlineStop = await call(stop, {}), queryPurge = await call(purge + "?appUserId=purge-user", { appId });
    assert.deepEqual([offlineStop.status, await offlineStop.json(), queryPurge.status], [503, { error: "Worker unavailable" }, 400]);
    assert.deepEqual(await (await remove(deleted)).json(), { deleted: true, conversationId, purgeStatus: "purge_pending" });
    assert.deepEqual([(await call(purge, { appId }, { origin: UNTRUSTED_ORIGIN })).status,
      (await call(purge, { appId, appUserID: "purge-user" })).status, (await call(purge, { appId, appUserId: "purge-user" })).status], [403, 400, 200]);
    assert.equal((await remove(settings + "/apps/another-app")).status, 200);
    await expectError(await call(deleted + "/events"), 404, "not_found");
    await expectError(await call(purged, undefined, purgeUser), 404, "not_found");
    await world.reopenStore();
    assert.deepEqual([world.store.pendingPurges(worker.nodeId).length, world.store.pendingPurges("wrong-node")], [3, []]);
    world.refusal.purge = true; world.connect(true); assert.ok(world.replay); await world.replay;
    assert.equal(world.store.pendingPurges(worker.nodeId).length, 3);
    world.refusal.purge = false; await (await world.openRelay()).purgePending(worker.nodeId);
    assert.deepEqual(world.purges.slice(-3).sort(), [deleted, purged, appDeleted].map(chatId).sort());
    assert.deepEqual(world.store.pendingPurges(worker.nodeId), []);
  });
  await test("an owning connector drains a backlog in bounded batches while DELETE purges only its target", async context => {
    const { world, call } = await connected(context), chat = await createChat(call), conversationId = chatId(chat);
    const row = world.store.getConversation(appId, owner, conversationId)!;
    const pending = (id: string, workerNodeId = worker.nodeId) => {
      assert.ok(world.store.addConversation({ ...row, conversationId: id, workerNodeId }));
      assert.ok(world.store.deleteConversation([appId, owner, id], "deleted", world.now.toISOString()));
    };
    for (let index = 0; index < 70; index++) pending(`pending-${index}`);
    assert.equal(schemas.deleteConversationResponse.parse(await (await call(chat, undefined, {}, undefined, "DELETE")).json()).purgeStatus, "purged");
    assert.deepEqual(world.purges, [conversationId]);
    const relay = await world.openRelay();
    pending("pending-other-node", secondWorker.nodeId); world.connect(true, secondWorker);
    await Promise.all([relay.purgePending(worker.nodeId), relay.purgePending(secondWorker.nodeId)]);
    assert.ok(world.peakPurgeReplies <= 4, `Peak purge fan-out: ${world.peakPurgeReplies}`);
    assert.deepEqual(world.store.pendingPurges(), []);
  });
  await test("event retention expires old cursors without recycling event IDs", async context => {
    const { world, call } = await connected(context), chat = await createChat(call), path = chat + "/events";
    const event = { type: "status", state: "working" };
    const append = (event: object) => world.store.appendEvent([appId, owner, chatId(chat)], JSON.stringify(event), world.now.toISOString());
    const beforeClockReset = append(event); assert.ok(beforeClockReset);
    world.advanceHour(-2); const oldId = append(event); assert.ok(oldId);
    const idle = (await call(path + "?stream=1&afterEventId=" + oldId)).body!.getReader(); context.after(() => idle.cancel());
    world.advanceHour(25);
    await expectError(await call(path, undefined, { "last-event-id": String(beforeClockReset), accept: "text/event-stream" }), 410, "cursor_expired");
    assert.deepEqual(await (await call(path + "?afterEventId=" + oldId)).json(), { events: [] });
    const sweep = context.mock.method(world.store, "sweepExpiredEvents", world.store.sweepExpiredEvents.bind(world.store));
    world.tick(); world.tick();
    assert.match(new TextDecoder().decode((await idle.read()).value), /^: heartbeat\n\n/u);
    assert.equal(sweep.mock.callCount(), 0);
    const nextId = append(event); assert.ok(nextId !== null && nextId > oldId);
    assert.deepEqual(schemas.eventsResponse.parse(await (await call(path)).json()).events.map(entry => entry.eventId), [beforeClockReset, nextId]);
    assert.ok(append({ type: "error", code: "key_revoked", message: "Key revoked" }));
    assert.equal(world.store.sweepEvents("9999-01-01"), 3);
    assert.deepEqual(await (await call(path + "?afterEventId=" + nextId)).json(), { events: [] });
  });
  await test("turns pin definitions and enforce idempotency and worker and turn quotas", async context => {
    const world = await fixture(context), call = await world.start(true, { workers: 2, hourlyTurns: 3, dailyTurns: 4 });
    world.connect(true);
    const create = (headers?: Record<string, string>) => createChat(call, valid.createConversationRequest?.[1], headers);
    const first = await create(), second = await create(), other = await create(world.otherKey), third = await create(world.otherKey), turns = first + "/turns";
    const submit = async (path: string, body = request, headers?: Record<string, string>) =>
      schemas.createTurnResponse.parse(await (await call(path + "/turns", body, headers)).json());
    world.refuseStart(true);
    await expectError(await call(turns, request), 503, "claude_route_unavailable");
    world.refuseStart(false); const retry = await call(turns, request);
    assert.equal(retry.status, 202); const started = schemas.createTurnResponse.parse(await retry.json());
    assert.equal(world.startPayloads[1]?.contextNote, "hello");
    assert.deepEqual(await submit(first), { ...started, idempotent: true });
    assert.equal(world.startPayloads.length, 2);
    await expectError(await call(turns, { ...request, text: "different" }), 409, "idempotency_conflict");
    await expectError(await call(turns, { ...request, clientMessageId: "mismatch", expectedDefinitionVersion: 2 }), 409, "definition_mismatch");
    await expectError(await call(turns, { ...request, clientMessageId: "busy" }), 409, "turn_in_progress");
    await expectError(await call(second + "/turns", request), 429, "rate_limited");
    const another = await submit(other, request, world.otherKey);
    await expectError(await call(third + "/turns", request, world.otherKey), 429, "rate_limited");
    world.emit({ type: "turn_done", turnId: another.turnId, reason: "completed" });
    world.emit({ type: "turn_done", turnId: started.turnId, reason: "completed" }, world.startPayloads[1]);
    world.emit({ type: "turn_done", turnId: (await submit(second)).turnId, reason: "completed" });
    const next = { ...request, clientMessageId: "next" };
    await expectError(await call(turns, next), 429, "rate_limited");
    world.advanceHour();
    world.emit({ type: "turn_done", turnId: (await submit(first, next)).turnId, reason: "completed" });
    await expectError(await call(turns, { ...request, clientMessageId: "daily" }), 429, "rate_limited");
    for (const invalidTurn of [invalid.createTurnRequest?.[0], { ...request, limits: { maxToolCalls: 1 } }])
      await expectError(await call(turns, invalidTurn), 400, "validation_failed");
  });
  await test("poll and SSE replay committed redacted events and enforce cursor and stream limits", async context => {
    const world = await fixture(context), streamQuotas = { streamsPerApp: 1, streams: 2 };
    let call = await world.start(true, streamQuotas); world.connect(true);
    const chat = await createChat(call), other = await createChat(call, {}, world.otherKey), third = await createChat(call, {}, world.thirdKey);
    const orphan = third.slice(base.length + 1), interrupted = { turnId: "interrupted", status: "running", finishedAt: null };
    assert.ok(world.store.updateTurn([world.thirdApp, owner, orphan], null, interrupted.turnId, JSON.stringify(interrupted), new Date().toISOString()));
    await world.reopenStore(); call = await world.start(true, streamQuotas);
    const recovered = schemas.conversation.parse(await (await call(third, undefined, world.thirdKey)).json());
    assert.equal(recovered.activeTurnId, null); assert.equal(recovered.lastTurn?.status, "failed");
    const { events: recovery } = schemas.eventsResponse.parse(await (await call(third + "/events", undefined, world.thirdKey)).json());
    assert.deepEqual(recovery.map(entry => entry.event), [{ type: "turn_done", turnId: interrupted.turnId, reason: "failed" }]); assert.equal(world.relayOpened, false);
    const { turnId } = schemas.createTurnResponse.parse(await (await call(chat + "/turns", request)).json()), eventPath = chat + "/events";
    world.emit(schemas.event.parse(valid.event?.[0])); world.emit(schemas.event.parse(valid.event?.[1]));
    const stream = async (path: string, headers: Record<string, string> = {}) => {
      const response = await call(path + "?stream=1", undefined, headers);
      assert.equal(response.status, 200); assert.equal(response.headers.get("content-type"), "text/event-stream");
      const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader(); context.after(() => reader.cancel());
      let buffer = "";
      return async () => {
        while (!buffer.includes("\n\n")) {
          const next = await reader.read(); assert.equal(next.done, false); buffer += next.value;
        }
        const end = buffer.indexOf("\n\n"), frame = buffer.slice(0, end); buffer = buffer.slice(end + 2); return frame;
      };
    };
    const frame = await stream(eventPath, { "last-event-id": "1" }); assert.match(await frame(), /^id: 2\nevent: status\n/u);
    await expectError(await call(eventPath, undefined, { accept: "text/event-stream" }), 429, "rate_limited");
    const otherFrame = await stream(other + "/events", world.otherKey);
    await expectError(await call(third + "/events?stream=1", undefined, world.thirdKey), 429, "rate_limited");
    await expectError(await call(eventPath, undefined, { accept: "text/event-stream", authorization: "Bearer invalid", "last-event-id": "1" }), 401, "invalid_api_key");
    world.tick(); assert.equal(await otherFrame(), ": heartbeat"); assert.equal(await frame(), ": heartbeat");
    for (const delta of [APP_KEY_PREFIX, "abc"]) world.emit({ type: "text_delta", delta, turnId });
    world.emit({ type: "turn_done", turnId, reason: "completed" });
    const { events } = schemas.eventsResponse.parse(await (await call(eventPath + "?afterEventId=2")).json()); assert.equal(events.length, 2);
    assert.deepEqual(events[0]?.event, { type: "text_delta", turnId, delta: "[REDACTED]" });
    for (const event of events) {
      const [id, type, data] = (await frame()).split("\n");
      assert.deepEqual([id, type, JSON.parse(data!.slice("data: ".length))], [`id: ${event.eventId}`, `event: ${event.event.type}`, event]);
    }
    world.store.sweepEvents("9999-01-01");
    await expectError(await call(eventPath, undefined, { accept: "text/event-stream", "last-event-id": "1" }), 410, "cursor_expired");
    await expectError(await call(eventPath + "?afterEventId=1"), 410, "cursor_expired"); await expectError(await call(eventPath + "?afterEventId=-1"), 400, "validation_failed");
  });
  await test("app callbacks require both IDs and body limits and forward connector outcomes", async context => {
    const world = await fixture(context), call = await world.start(true);
    await expectError(await call(base, {}), 503, "worker_node_offline");
    world.connect(false); await expectError(await call(base, {}), 503, "worker_node_offline");
    assert.ok(world.reports.includes("connector_upgrade_required")); world.connect(true);
    const chat = await createChat(call), other = await createChat(call);
    const { turnId } = schemas.createTurnResponse.parse(await (await call(chat + "/turns", request)).json());
    const tool = schemas.event.parse(valid.event?.[5]), question = schemas.event.parse(valid.event?.[6]); assert.ok(tool.type === "tool_call" && question.type === "question");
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
    await expectError(await call(chat + "/tool-results/closed", valid.toolResultRequest?.[0]), 409, "tool_call_closed");
    const next = await call(chat + "/turns", { ...request, clientMessageId: "next" }); assert.equal(next.status, 202);
    const retry = await call(resultPath, valid.toolResultRequest?.[0]); assert.equal(retry.status, 200);
    assert.deepEqual(await retry.json(), valid.toolResultResponse?.[0]);
    await expectError(await call(resultPath, valid.toolResultRequest?.[1]), 409, "tool_result_conflict");
    world.emit({ type: "turn_done", turnId: schemas.createTurnResponse.parse(await next.json()).turnId, reason: "completed" });
    const stopped = schemas.createTurnResponse.parse(await (await call(other + "/turns", request)).json());
    assert.deepEqual(await (await call(other + `/turns/${stopped.turnId}/stop`, {})).json(), valid.stopResponse?.[0]);
    const limit = APP_SETTINGS_SCHEMAS.maxBodyBytes, oversized = { ...request, text: "a".repeat(limit) };
    await expectError(await call(chat + "/turns", oversized), 413, "payload_too_large");
    await expectError(await call(chat + "/turns", oversized, { authorization: "Bearer invalid" }), 401, "invalid_api_key");
    const raw = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array(limit + 1)); controller.close(); } });
    await expectError(await call(chat + "/turns", undefined, {}, raw), 413, "payload_too_large");
  });
});
