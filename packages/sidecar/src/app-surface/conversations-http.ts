import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { decodedBase64Length } from "@cairn/contract";
import { APP_SURFACE_HTTP_ERRORS, APP_SURFACE_SCHEMAS as schemas, resolveImageLimits } from "@cairn/contract/app-surface";
import { APP_SETTINGS_SCHEMAS } from "@cairn/contract/config";
import { APP_AGENT_ACTIONS } from "@cairn/contract/fleet";
import { readSettingsJson } from "../settings-http.ts";
import { appUserIdHeader, carriesSecret } from "./auth.ts";
import type { createAppAgentRelay } from "./relay.ts";
import { appError, appHeaders, appReply, conversationPath, type AppRequestTarget } from "./request.ts";
type Relay = ReturnType<typeof createAppAgentRelay>;
type Store = Relay["store"];
type Definition = ReturnType<typeof schemas.appDefinition.parse>;
type Turn = ReturnType<typeof schemas.createTurnRequest.parse>;
type ImageLimits = ReturnType<typeof resolveImageLimits>;
type Owner = Parameters<Store["getConversation"]>;
type Chat = NonNullable<ReturnType<Store["getConversation"]>>;
type ErrorCode = keyof typeof APP_SURFACE_HTTP_ERRORS;
type Command = Parameters<Relay["dispatch"]>[1];
type Reply = { status: number; body: object } | ErrorCode;
const errorCode = (error: unknown) =>
  error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
const [startTurnAction, toolResultAction, answerAction, stopAction] = APP_AGENT_ACTIONS;
const defaultQuotas = { workers: 8, hourlyTurns: 60, dailyTurns: 240, streamsPerApp: 4, streams: 32 };
export type ConversationOptions = {
  openRelay: () => Promise<Relay | undefined>;
  workerNodeId: string;
  checkWorker: (nodeId: string) => void;
  stopping: AbortSignal;
  quotas?: Partial<typeof defaultQuotas>;
  now?: () => Date;
  scheduleHeartbeat?: (run: () => void) => () => void;
};
const heartbeatMilliseconds = 15_000, hourMilliseconds = 60 * 60_000;
const photoUploadTimeoutMs = 30_000, maxConcurrentPhotoUploads = 2;
const oversized = Symbol("oversized conversation body");
const routes = /^\/([a-z0-9_-]+)(?:\/(events|turns)|\/tool-results\/([a-z0-9_-]+)|\/questions\/([a-z0-9_-]+)\/answer|\/turns\/([a-z0-9_-]+)\/stop)?$/u;
function view(chat: Chat) {
  const { conversationId, appId, definitionVersion, workerNodeId, sourceHash, metadataJson, activeTurnId, lastTurnJson, createdAt, updatedAt } = chat;
  return schemas.conversation.parse({ conversationId, appId, definitionVersion, workerNodeId, sourceHash: sourceHash ?? undefined,
    metadata: metadataJson === null ? undefined : JSON.parse(metadataJson) as unknown, activeTurnId,
    lastTurn: lastTurnJson === null ? null : JSON.parse(lastTurnJson) as unknown, createdAt, updatedAt });
}
const fitsContext = (note: string | undefined, definition: Definition) =>
  note === undefined || Buffer.byteLength(note) <= definition.limits.maxContextNoteBytes;
const bodyLimit = (pinned: Definition) => Math.min(pinned.limits.maxBodyBytes, APP_SETTINGS_SCHEMAS.maxBodyBytes);
function checkImage(image: unknown, imageLimits: ImageLimits): ErrorCode | undefined {
  if (image === null || typeof image !== "object" || !("data" in image) || !("mediaType" in image)) return "validation_failed";
  const { data, mediaType } = image;
  if (typeof data !== "string" || !imageLimits.mediaTypes.some(type => type === mediaType)) return "validation_failed";
  const bytes = decodedBase64Length(data);
  if (bytes === undefined) return "validation_failed";
  if (bytes > imageLimits.maxBytes) return "payload_too_large";
  return undefined;
}
function parseTurn(body: unknown, maxBodyBytes: number, imageLimits?: ImageLimits): Turn | ErrorCode {
  if (imageLimits !== undefined && body !== null && typeof body === "object" && "images" in body && Array.isArray(body.images)) {
    if (body.images.length > imageLimits.maxCount) return "validation_failed";
    for (const image of body.images as unknown[]) {
      const refusal = checkImage(image, imageLimits);
      if (refusal !== undefined) return refusal;
    }
  }
  const parsed = schemas.createTurnRequest.safeParse(body);
  if (!parsed.success) return "validation_failed";
  const { images, text, contextNote = "", clientMessageId } = parsed.data;
  if (images !== undefined && imageLimits === undefined) return "validation_failed";
  const fields = [text, contextNote, clientMessageId];
  if (fields.reduce((bytes, field) => bytes + Buffer.byteLength(field), 0) > maxBodyBytes) return "payload_too_large";
  if (fields.some(field => carriesSecret(field))) return "validation_failed";
  return parsed.data;
}
const success = (body: object, status = 200): Reply => ({ status, body });
function hashPayload(value: object) {
  const json = JSON.stringify(value, (_key, entry: unknown) => entry !== null && typeof entry === "object" && !Array.isArray(entry)
    ? Object.fromEntries(Object.keys(entry).sort().map(key => [key, (entry as Record<string, unknown>)[key]])) : entry);
  return createHash("sha256").update(json).digest("hex");
}
function scheduleHeartbeat(run: () => void) {
  const timer = setInterval(run, heartbeatMilliseconds).unref(); return () => clearInterval(timer);
}
function readEvents(store: Store, owner: Owner, cursor: number) {
  const page = store.readEvents(owner, cursor);
  if (page?.kind !== "events") return page?.kind ?? "not_found";
  return page.events.map(({ eventId, eventJson, createdAt }) => {
    const event = schemas.event.parse(JSON.parse(eventJson));
    return { eventId, conversationId: owner[2], createdAt, event, ...("turnId" in event ? { turnId: event.turnId } : {}) };
  });
}
export function createConversationHandler(options: ConversationOptions | undefined, photoUploads: boolean, report?: (message: string) => void) {
  const quotas = { ...defaultQuotas, ...options?.quotas }, now = options?.now ?? (() => new Date());
  const streams = new Map<string, number>(), hours = new Map<string, number>(), pending = new Map<string, Promise<Reply>>();
  let streamCount = 0, hour = -1, uploads = 0;
  function turnImageLimits(definition: Definition, child: string | undefined) {
    if (!photoUploads || child !== "turns" || definition.images === undefined) return undefined;
    return resolveImageLimits(definition.images, bodyLimit(definition));
  }
  function refusal(code: string): ErrorCode {
    if (code === "connector_upgrade_required") { report?.(code); return "worker_node_offline"; }
    return Object.hasOwn(APP_SURFACE_HTTP_ERRORS, code) ? code as ErrorCode : "internal_error";
  }
  async function dispatch(relay: Relay, owner: Owner, command: Command, keyId?: string, onSent?: () => void) {
    try {
      const result = await relay.dispatch(owner, command, keyId, onSent);
      return "code" in result ? refusal(result.code) : result;
    } catch (error) {
      const code = errorCode(error);
      if (code === undefined) throw error;
      return refusal(code);
    }
  }
  function checkNode({ checkWorker }: ConversationOptions, nodeId: string) {
    try { checkWorker(nodeId); return undefined; }
    catch (error) { const code = errorCode(error); if (code === undefined) throw error; return refusal(code); }
  }
  function submitTurn(settings: ConversationOptions, store: Store, relay: Relay, owner: Owner, chat: Chat, definition: Definition, input: Turn, keyId: string, imageLimits?: ImageLimits) {
    const { clientMessageId, text, contextNote = chat.contextNote ?? undefined, expectedDefinitionVersion, images } = input;
    const requestHash = createHash("sha256").update(JSON.stringify(input)).digest("hex"), operation = "turn";
    const conversationId = owner[2], turnId = randomUUID(), reply = { conversationId, turnId, idempotent: false };
    const usage = images === undefined ? undefined : {
      imageCount: images.length, encodedBytes: images.reduce((bytes, image) => bytes + image.data.length, 0),
    };
    const at = now(), window = Math.floor(at.getTime() / hourMilliseconds);
    if (window > hour) { hours.clear(); hour = window; }
    const used = hours.get(owner[0]) ?? 0; let denied: ErrorCode | undefined;
    const claim = store.recordIdempotency(owner, operation, clientMessageId, requestHash, () => {
      const [appTurns, allTurns] = store.activeTurnCounts(owner[0]);
      if (expectedDefinitionVersion !== undefined && expectedDefinitionVersion !== chat.definitionVersion) denied = "definition_mismatch";
      else if (chat.activeTurnId !== null) denied = "turn_in_progress";
      else if (!fitsContext(contextNote, definition)) denied = "validation_failed";
      else if (appTurns >= definition.limits.maxConcurrentTurns || allTurns >= quotas.workers || used >= quotas.hourlyTurns) denied = "rate_limited";
      else denied = checkNode(settings, chat.workerNodeId);
      if (denied === undefined && usage !== undefined &&
          (imageLimits === undefined || !store.reserveImages(conversationId, usage, imageLimits))) denied = "validation_failed";
      if (denied === undefined) {
        const daily = store.countTurn(owner[0], quotas.dailyTurns, at);
        if (daily.kind === "unavailable") report?.("App surface daily turn count unavailable");
        if (daily.kind !== "counted") {
          if (usage !== undefined) store.releaseImages(conversationId, usage);
          denied = "rate_limited";
        }
      }
      return denied === undefined ? JSON.stringify(reply) : null;
    });
    if (claim === null) return denied ?? "not_found";
    if (claim.kind === "conflict") return "idempotency_conflict";
    if (claim.kind === "replay") {
      const original = schemas.createTurnResponse.parse(JSON.parse(claim.responseJson)), inflight = pending.get(original.turnId);
      return inflight === undefined ? success({ ...original, idempotent: true })
        : inflight.then(result => typeof result === "string" ? result : success({ ...original, idempotent: true }));
    }
    hours.set(owner[0], used + 1);
    const result = (async (): Promise<Reply> => {
      let accepted = false, sent = false;
      try {
        const result = await dispatch(relay, owner, { action: startTurnAction, payload: { conversationId, turnId, text, contextNote, questions: true,
          ...(images === undefined ? {} : { images }) } }, keyId, () => { sent = true; });
        if (store.getKey(keyId)?.revokedAt !== null) return "invalid_api_key";
        if (store.getConversation(...owner) === null) return "not_found";
        if (typeof result === "string") return result;
        accepted = true; return success(reply, 202);
      } finally { if (!accepted) store.forgetIdempotency(owner, operation, clientMessageId, requestHash, sent ? undefined : usage); }
    })().finally(() => { pending.delete(turnId); });
    pending.set(turnId, result); return result;
  }
  function stream(response: ServerResponse, store: Store, relay: Relay, owner: Owner, cursor: number, initial: Exclude<ReturnType<typeof readEvents>, string>,
    accessExpired: () => boolean, settings: ConversationOptions, keyId: string): Reply | undefined {
    const appId = owner[0], used = streams.get(appId) ?? 0;
    if (used >= quotas.streamsPerApp || streamCount >= quotas.streams) return "rate_limited";
    if (settings.stopping.aborted || response.destroyed || accessExpired()) return "worker_node_offline";
    streams.set(appId, used + 1); streamCount++;
    let blocked = false;
    const finish = () => blocked ? response.destroy() : response.end();
    const write = (frame: string) => {
      if (blocked || response.writableEnded || response.destroyed) return false;
      if (carriesSecret(frame)) { response.destroy(); return false; }
      blocked = !response.write(frame); return true;
    };
    const deliver = (events: typeof initial) => {
      for (const event of events) {
        if (!write(`id: ${event.eventId}\nevent: ${event.event.type}\ndata: ${JSON.stringify(event)}\n\n`)) return;
        cursor = event.eventId;
      }
    };
    response.writeHead(200, { ...appHeaders, "content-type": "text/event-stream" }).flushHeaders();
    const flush = () => {
      if (blocked || response.destroyed || response.writableEnded) return;
      if (accessExpired()) { finish(); return; }
      try {
        const page = readEvents(store, owner, cursor);
        if (typeof page === "string") finish(); else deliver(page);
      } catch (error) {
        response.destroy(); report?.(`App event stream failed (${error instanceof Error ? error.name : "unknown"})`);
      }
    };
    response.on("drain", () => { blocked = false; flush(); });
    const unsubscribe = relay.subscribe(envelope => { if (envelope.conversationId === owner[2] && envelope.eventId > cursor) flush(); });
    const unwatch = relay.watchStream(owner, keyId, event => { if (event !== undefined) deliver([event]); finish(); });
    const cancelHeartbeat = (settings.scheduleHeartbeat ?? scheduleHeartbeat)(() => {
      try {
        if (accessExpired() || store.readEvents(owner, cursor)?.kind !== "events") finish(); else write(": heartbeat\n\n");
      } catch (error) { response.destroy(); report?.(`App event retention failed (${error instanceof Error ? error.name : "unknown"})`); }
    });
    response.once("close", () => {
      cancelHeartbeat(); unsubscribe(); unwatch(); settings.stopping.removeEventListener("abort", finish);
      const count = streams.get(appId) ?? 1;
      if (count === 1) streams.delete(appId); else streams.set(appId, count - 1);
      streamCount--;
    });
    settings.stopping.addEventListener("abort", finish, { once: true }); deliver(initial); return undefined;
  }
  return async (request: IncomingMessage, response: ServerResponse, target: AppRequestTarget, store: Store, definition: Definition,
    keyId: string, accessExpiresAt: number | undefined) => {
    const accessExpired = () => accessExpiresAt !== undefined && Date.now() >= accessExpiresAt;
    const appUserId = appUserIdHeader(request.headers["x-harborwall-app-user-id"]), reply = appUserId === null ? "validation_failed" : await route(appUserId);
    if (response.destroyed || reply === undefined) return;
    if (typeof reply === "string") appError(response, reply); else appReply(response, reply.status, reply.body);
    async function route(appUserId: string): Promise<Reply | undefined> {
      if (options === undefined || options.stopping.aborted) return "worker_node_offline";
      store.recoverTurns(now().toISOString());
      const { path, query } = target, { method } = request;
      if (path === conversationPath) return collection(options, appUserId);
      const [, conversationId, child, callId, questionId, stopId] = routes.exec(path.slice(conversationPath.length)) ?? [];
      if (conversationId === undefined) return "not_found";
      const owner: Owner = [definition.appId, appUserId, conversationId];
      const chat = store.getConversation(...owner); if (chat === null) return "not_found";
      if (child === "events") return eventsRoute(options, owner);
      if (query !== "") return "validation_failed";
      if (path === `${conversationPath}/${conversationId}`) {
        if (method === "GET") return success(view(chat));
        if (method !== "DELETE") return "method_not_allowed";
        const relay = await options.openRelay();
        if (store.getKey(keyId)?.revokedAt !== null) return "invalid_api_key";
        if (accessExpired() || !store.deleteConversation(owner, "deleted", now().toISOString())) return "not_found";
        relay?.fence();
        await relay?.purge({ appId: owner[0], conversationId, workerNodeId: chat.workerNodeId });
        return success({ deleted: true, conversationId, purgeStatus: store.purgeNode(owner) === undefined ? "purged" : "purge_pending" });
      }
      if (method !== "POST") return "method_not_allowed";
      return mutate(options, owner, chat);
      async function mutate(options: ConversationOptions, owner: Owner, chat: Chat): Promise<Reply> {
        const questionTurn = questionId === undefined ? undefined : store.eventTurnId(owner, "question", questionId);
        if (questionId !== undefined && questionTurn === undefined) return "not_found";
        if (stopId !== undefined && stopId !== chat.activeTurnId && stopId !== view(chat).lastTurn?.turnId) return "not_found";
        const pinned = store.getDefinition(chat.appId, chat.definitionVersion, chat.grantVersion); if (pinned === null) return "definition_mismatch";
        const pinnedDefinition = schemas.appDefinition.parse(JSON.parse(pinned.definitionJson));
        const imageLimits = turnImageLimits(pinnedDefinition, child);
        const body = await readBody(pinnedDefinition, imageLimits);
        if (typeof body === "string") return body;
        if (callId !== undefined) return submitToolResult(options, owner, callId, body.value);
        if (child === "turns") return turnRoute(options, owner, pinnedDefinition, body.value, imageLimits);
        const context = await relayContext(options, owner); if (typeof context === "string") return context;
        const { relay } = context;
        if (questionId !== undefined && questionTurn !== undefined) {
          const parsed = schemas.questionAnswerRequest.safeParse(body.value); if (!parsed.success) return "validation_failed";
          const result = await dispatch(relay, owner, { action: answerAction, payload: { conversationId: owner[2], turnId: questionTurn, questionId, response: parsed.data } }, keyId);
          return typeof result === "string" ? result : success(result);
        }
        if (stopId === undefined) return "not_found";
        const result = await dispatch(relay, owner, { action: stopAction, payload: { conversationId: owner[2], turnId: stopId } }, keyId);
        return typeof result === "string" ? result : success({ stopped: true });
      }
    }
    async function turnRoute(options: ConversationOptions, owner: Owner, pinned: Definition, body: unknown, imageLimits?: ImageLimits): Promise<Reply> {
      const maxBodyBytes = bodyLimit(pinned), photoTurn = imageLimits === undefined ? undefined : parseTurn(body, maxBodyBytes, imageLimits);
      if (typeof photoTurn === "string") return photoTurn;
      const context = await relayContext(options, owner);
      if (typeof context === "string") return context;
      const input = photoTurn ?? parseTurn(body, maxBodyBytes);
      if (typeof input === "string") return input;
      return submitTurn(options, store, context.relay, owner, context.current, pinned, input, keyId, imageLimits);
    }
    async function relayContext(options: ConversationOptions, owner: Owner): Promise<{ relay: Relay; current: Chat } | ErrorCode> {
      const relay = await options.openRelay(), current = store.getConversation(...owner);
      if (store.getKey(keyId)?.revokedAt !== null) return "invalid_api_key";
      if (current === null || accessExpired()) return "not_found";
      return relay === undefined ? "worker_node_offline" : { relay, current };
    }
    async function submitToolResult(options: ConversationOptions, owner: Owner, callId: string, body: unknown): Promise<Reply> {
      const turnId = store.eventTurnId(owner, "tool_call", callId), parsed = schemas.toolResultRequest.safeParse(body);
      if (!parsed.success) return turnId === undefined ? "not_found" : "validation_failed";
      const key = [owner, "tool_result", callId, hashPayload(parsed.data)] as const, saved = store.recordIdempotency(...key, () => null);
      if (saved?.kind === "conflict") return "tool_result_conflict";
      if (saved?.kind === "replay") return success(schemas.toolResultResponse.parse(JSON.parse(saved.responseJson)));
      if (turnId === undefined) return "not_found";
      const context = await relayContext(options, owner); if (typeof context === "string") return context;
      const callbackFenced = context.relay.callbackFence(owner);
      const result = await dispatch(context.relay, owner, { action: toolResultAction, payload: { conversationId: owner[2], turnId, callId, response: parsed.data } }, keyId);
      if (typeof result === "string") return result;
      if (store.getKey(keyId)?.revokedAt !== null) return "invalid_api_key";
      if (callbackFenced()) return "tool_call_closed";
      const replay = { accepted: true, idempotent: true, endedTurn: "endedTurn" in result && result.endedTurn === true };
      const committed = store.recordIdempotency(...key, () => JSON.stringify(replay));
      return committed === null ? "not_found" : committed.kind === "conflict" ? "tool_result_conflict" : success(result);
    }
    async function collection(options: ConversationOptions, appUserId: string): Promise<Reply> {
      const { appId } = definition, { method } = request, { query } = target;
      if (query !== "") return "validation_failed";
      if (method === "GET") return success({ conversations: store.listConversations(appId, appUserId).map(view) });
      if (method !== "POST") return "method_not_allowed";
      const body = await readBody(definition); if (typeof body === "string") return body;
      const parsed = schemas.createConversationRequest.safeParse(body.value);
      if (!parsed.success || !fitsContext(parsed.data.contextNote, definition)) return "validation_failed";
      const row = store.getDefinition(appId);
      if (row === null || row.definitionVersion !== definition.definitionVersion ||
          (parsed.data.expectedDefinitionVersion !== undefined && parsed.data.expectedDefinitionVersion !== row.definitionVersion)) return "definition_mismatch";
      const { workerNodeId } = options, unavailable = checkNode(options, workerNodeId);
      if (unavailable !== undefined) return unavailable;
      const conversationId = randomUUID(), at = now().toISOString(), { sourceHash } = definition, { contextNote, metadata } = parsed.data;
      const chat = { appId, appUserId, conversationId, workerNodeId, definitionVersion: row.definitionVersion, grantVersion: row.grantVersion,
        sourceHash: sourceHash ?? null, metadataJson: metadata === undefined ? null : JSON.stringify(metadata), contextNote: contextNote ?? null, createdAt: at, updatedAt: at };
      return store.addConversation(chat) ? success(view({ ...chat, activeTurnId: null, lastTurnJson: null, deletedAt: null }), 201) : "definition_mismatch";
    }
    async function eventsRoute(options: ConversationOptions, owner: Owner): Promise<Reply | undefined> {
      if (request.method !== "GET") return "method_not_allowed";
      const params = new URLSearchParams(target.query), after = params.get("afterEventId"), streamFlag = params.get("stream");
      if (params.size !== Number(after !== null) + Number(streamFlag !== null) || (streamFlag !== null && streamFlag !== "1")) return "validation_failed";
      const cursorText = request.headers["last-event-id"] ?? after ?? "0";
      const parsed = schemas.eventsRequest.safeParse({ afterEventId: typeof cursorText === "string" && /^\d+$/u.test(cursorText) ? Number(cursorText) : NaN });
      if (!parsed.success) return "validation_failed";
      const sse = streamFlag === "1" || request.headers.accept?.split(",").some(value => value.split(";")[0]?.trim() === "text/event-stream");
      const relay = sse ? await options.openRelay() : undefined, cursor = parsed.data.afterEventId ?? 0;
      if (store.getKey(keyId)?.revokedAt !== null) return "invalid_api_key";
      store.sweepExpiredEvents(now()); const page = readEvents(store, owner, cursor);
      if (typeof page === "string" || !sse) return typeof page === "string" ? page : success({ events: page });
      return relay === undefined ? "worker_node_offline" : stream(response, store, relay, owner, cursor, page, accessExpired, options, keyId);
    }
    async function readBody(pinned: Definition, imageLimits?: ImageLimits): Promise<{ value: unknown } | ErrorCode> {
      const ordinaryLimit = bodyLimit(pinned), contentLength = request.headers["content-length"];
      const largeUpload = imageLimits !== undefined && (contentLength === undefined || Number(contentLength) > ordinaryLimit);
      if (largeUpload && uploads >= maxConcurrentPhotoUploads) return "rate_limited";
      const value = largeUpload ? await readPhotoBody(imageLimits) : await readSettingsJson(request, ordinaryLimit, oversized);
      if (value === oversized) return "payload_too_large";
      if (accessExpired()) return "not_found";
      const key = store.getKey(keyId);
      if (key?.revokedAt !== null || (key.expiresAt !== null && Date.parse(key.expiresAt) <= Date.now())) return "invalid_api_key";
      if (response.destroyed || options?.stopping.aborted) return "worker_node_offline";
      return imageLimits === undefined && value !== undefined && carriesSecret(JSON.stringify(value)) ? "validation_failed" : { value };
    }
    async function readPhotoBody(limits: ImageLimits) {
      uploads++;
      let released = false;
      const release = () => { if (!released) { released = true; uploads--; } };
      request.once("close", release);
      try {
        return await readSettingsJson(request, limits.maxTurnBodyBytes, oversized, photoUploadTimeoutMs);
      } finally { request.off("close", release); release(); }
    }
  };
}
