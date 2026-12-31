import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { APP_SURFACE_CONTRACT_VERSION, APP_SURFACE_HTTP_ERRORS, APP_SURFACE_SCHEMAS as schemas } from "@cairn/contract/app-surface";
import { APP_SETTINGS_SCHEMAS } from "@cairn/contract/config";
import { APP_AGENT_ACTIONS } from "@cairn/contract/fleet";
import { readSettingsJson } from "../settings-http.ts";
import { appUserIdHeader, carriesSecret } from "./auth.ts";
import type { createAppAgentRelay } from "./relay.ts";
import { APP_PATH, appError, appHeaders, appReply, type AppRequestTarget } from "./request.ts";
type Relay = ReturnType<typeof createAppAgentRelay>;
type Store = Relay["store"];
type Definition = ReturnType<typeof schemas.appDefinition.parse>;
type Owner = Parameters<Store["getConversation"]>;
type Chat = NonNullable<ReturnType<Store["getConversation"]>>;
type ErrorCode = keyof typeof APP_SURFACE_HTTP_ERRORS;
type Command = Parameters<Relay["dispatch"]>[1];
type Reply = { status: number; body: object } | ErrorCode;
function errorCode(error: unknown) {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
}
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
const oversized = Symbol("oversized conversation body");
const base = `${APP_PATH}/v${APP_SURFACE_CONTRACT_VERSION}/conversations`;
const routes = /^\/([a-z0-9_-]+)(?:\/(events|turns)|\/tool-results\/([a-z0-9_-]+)|\/questions\/([a-z0-9_-]+)\/answer|\/turns\/([a-z0-9_-]+)\/stop)?$/u;
export const isConversationPath = (path: string) => path === base || path.startsWith(base + "/");
function view(chat: Chat) {
  const { conversationId, appId, definitionVersion, workerNodeId, sourceHash, metadataJson, activeTurnId, lastTurnJson, createdAt, updatedAt } = chat;
  return schemas.conversation.parse({ conversationId, appId, definitionVersion, workerNodeId, sourceHash: sourceHash ?? undefined,
    metadata: metadataJson === null ? undefined : JSON.parse(metadataJson) as unknown, activeTurnId,
    lastTurn: lastTurnJson === null ? null : JSON.parse(lastTurnJson) as unknown, createdAt, updatedAt });
}
function fitsContext(note: string | undefined, definition: Definition) {
  return note === undefined || Buffer.byteLength(note) <= definition.limits.maxContextNoteBytes;
}
const success = (body: object, status = 200): Reply => ({ status, body });
function scheduleHeartbeat(run: () => void) {
  const timer = setInterval(run, heartbeatMilliseconds).unref();
  return () => clearInterval(timer);
}
function readEvents(store: Store, owner: Owner, cursor: number) {
  const page = store.readEvents(owner, cursor);
  if (page?.kind !== "events") return page?.kind ?? "not_found";
  return page.events.map(({ eventId, eventJson, createdAt }) => {
    const event = schemas.event.parse(JSON.parse(eventJson));
    return { eventId, conversationId: owner[2], createdAt, event, ...("turnId" in event ? { turnId: event.turnId } : {}) };
  });
}
export function createConversationHandler(options: ConversationOptions | undefined, report?: (message: string) => void) {
  const quotas = { ...defaultQuotas, ...options?.quotas }, now = options?.now ?? (() => new Date());
  const streams = new Map<string, number>(), hours = new Map<string, number>(), pending = new Map<string, Promise<Reply>>();
  let streamCount = 0, hour = -1;
  function refusal(code: string): ErrorCode {
    if (code === "connector_upgrade_required") { report?.(code); return "worker_node_offline"; }
    return Object.hasOwn(APP_SURFACE_HTTP_ERRORS, code) ? code as ErrorCode : "internal_error";
  }
  async function dispatch(relay: Relay, owner: Owner, command: Command) {
    try {
      const result = await relay.dispatch(owner, command);
      return "code" in result ? refusal(result.code) : result;
    } catch (error) {
      const code = errorCode(error);
      if (code !== undefined) return refusal(code);
      throw error;
    }
  }
  function checkNode({ checkWorker }: ConversationOptions, nodeId: string) {
    try { checkWorker(nodeId); }
    catch (error) { const code = errorCode(error); if (code === undefined) throw error; return refusal(code); }
    return undefined;
  }
  function submitTurn(settings: ConversationOptions, store: Store, relay: Relay, owner: Owner, chat: Chat, definition: Definition, input: ReturnType<typeof schemas.createTurnRequest.parse>) {
    const { clientMessageId, text, contextNote = chat.contextNote ?? undefined, expectedDefinitionVersion } = input;
    const requestHash = createHash("sha256").update(JSON.stringify(input)).digest("hex"), operation = "turn";
    const conversationId = owner[2], turnId = randomUUID();
    const payload = { conversationId, turnId, text, contextNote, questions: true }, reply = { conversationId, turnId, idempotent: false };
    const at = now(), window = Math.floor(at.getTime() / hourMilliseconds);
    if (window > hour) { hours.clear(); hour = window; }
    const used = hours.get(owner[0]) ?? 0;
    let denied: ErrorCode | undefined;
    const claim = store.recordIdempotency(owner, operation, clientMessageId, requestHash, () => {
      const [appTurns, allTurns] = store.activeTurnCounts(owner[0]);
      if (expectedDefinitionVersion !== undefined && expectedDefinitionVersion !== chat.definitionVersion) denied = "definition_mismatch";
      else if (chat.activeTurnId !== null) denied = "turn_in_progress";
      else if (!fitsContext(contextNote, definition)) denied = "validation_failed";
      else if (appTurns >= definition.limits.maxConcurrentTurns || allTurns >= quotas.workers || used >= quotas.hourlyTurns) denied = "rate_limited";
      else denied = checkNode(settings, chat.workerNodeId);
      if (denied === undefined) {
        const daily = store.countTurn(owner[0], quotas.dailyTurns, at);
        if (daily.kind === "unavailable") report?.("App surface daily turn count unavailable");
        if (daily.kind !== "counted") denied = "rate_limited";
      }
      return denied === undefined ? JSON.stringify(reply) : null;
    });
    if (denied !== undefined) return denied;
    if (claim === null) return "not_found";
    if (claim.kind === "conflict") return "idempotency_conflict";
    if (claim.kind === "replay") {
      const original = schemas.createTurnResponse.parse(JSON.parse(claim.responseJson));
      const inflight = pending.get(original.turnId);
      return inflight === undefined ? success({ ...original, idempotent: true })
        : inflight.then(result => typeof result === "string" ? result : success({ ...original, idempotent: true }));
    }
    hours.set(owner[0], used + 1);
    const result = (async (): Promise<Reply> => {
      const accepted = await dispatch(relay, owner, { action: startTurnAction, payload });
      if (typeof accepted !== "string") return success(reply, 202);
      if (store.getConversation(...owner)?.lastTurnJson === chat.lastTurnJson) store.forgetIdempotency(owner, operation, clientMessageId, requestHash);
      return accepted;
    })().finally(() => { pending.delete(turnId); });
    pending.set(turnId, result);
    return result;
  }
  function stream(response: ServerResponse, store: Store, relay: Relay, owner: Owner, cursor: number, initial: Exclude<ReturnType<typeof readEvents>, string>,
    accessExpiresAt: number, settings: ConversationOptions): Reply | undefined {
    const appId = owner[0], used = streams.get(appId) ?? 0;
    if (used >= quotas.streamsPerApp || streamCount >= quotas.streams) return "rate_limited";
    if (settings.stopping.aborted || response.destroyed || Date.now() >= accessExpiresAt) return "worker_node_offline";
    streams.set(appId, used + 1); streamCount++;
    let blocked = false;
    const finish = () => { if (blocked) response.destroy(); else response.end(); };
    const write = (frame: string) => {
      if (blocked || response.writableEnded || response.destroyed) return false;
      if (carriesSecret(frame)) { response.destroy(); return false; }
      blocked = !response.write(frame);
      return true;
    };
    const deliver = (events: typeof initial) => {
      for (const event of events) {
        if (!write(`id: ${event.eventId}\nevent: ${event.event.type}\ndata: ${JSON.stringify(event)}\n\n`)) return;
        cursor = event.eventId;
      }
    };
    response.writeHead(200, { ...appHeaders, "content-type": "text/event-stream" });
    response.flushHeaders();
    const flush = () => {
      if (blocked || response.destroyed || response.writableEnded) return;
      if (Date.now() >= accessExpiresAt) { finish(); return; }
      try {
        const page = readEvents(store, owner, cursor);
        if (typeof page === "string") finish();
        else deliver(page);
      } catch (error) {
        response.destroy();
        report?.(`App event stream failed (${error instanceof Error ? error.name : "unknown"})`);
      }
    };
    response.on("drain", () => { blocked = false; flush(); });
    const unsubscribe = relay.subscribe(envelope => { if (envelope.conversationId === owner[2] && envelope.eventId > cursor) flush(); });
    const cancelHeartbeat = (settings.scheduleHeartbeat ?? scheduleHeartbeat)(() => {
      if (Date.now() >= accessExpiresAt) finish();
      else write(": heartbeat\n\n");
    });
    response.once("close", () => {
      cancelHeartbeat();
      unsubscribe();
      settings.stopping.removeEventListener("abort", finish);
      const count = streams.get(appId) ?? 1;
      if (count === 1) streams.delete(appId);
      else streams.set(appId, count - 1);
      streamCount--;
    });
    settings.stopping.addEventListener("abort", finish, { once: true });
    deliver(initial);
    return undefined;
  }
  return async (request: IncomingMessage, response: ServerResponse, target: AppRequestTarget, store: Store, definition: Definition,
    keyId: string, accessExpiresAt: number) => {
    const appUserId = appUserIdHeader(request.headers["x-harborwall-app-user-id"]);
    const reply = appUserId === null ? "validation_failed" : await route(appUserId);
    if (response.destroyed || reply === undefined) return;
    if (typeof reply === "string") return appError(response, reply);
    appReply(response, reply.status, reply.body);
    async function route(appUserId: string): Promise<Reply | undefined> {
      if (options === undefined || options.stopping.aborted) return "worker_node_offline";
      const { path, query } = target, { method } = request, match = routes.exec(path.slice(base.length));
      if (path === base) return collection(options, appUserId);
      const [, conversationId, child, callId, questionId, stopId] = match ?? [];
      if (conversationId === undefined) return "not_found";
      const owner: Owner = [definition.appId, appUserId, conversationId];
      const chat = store.getConversation(...owner);
      if (chat === null) return "not_found";
      if (child === "events") return eventsRoute(options, owner);
      if (query !== "") return "validation_failed";
      if (path === `${base}/${conversationId}`) return method === "GET" ? success(view(chat)) : "method_not_allowed";
      if (method !== "POST") return "method_not_allowed";
      return mutate(options, owner, chat);
      async function mutate(options: ConversationOptions, owner: Owner, chat: Chat): Promise<Reply> {
        const callbackTurn = linkedTurn();
        if (callbackTurn === undefined) return "not_found";
        const pinned = store.getDefinition(chat.appId, chat.definitionVersion, chat.grantVersion);
        if (pinned === null) return "definition_mismatch";
        const pinnedDefinition = schemas.appDefinition.parse(JSON.parse(pinned.definitionJson)), body = await readBody(pinnedDefinition);
        if (typeof body === "string") return body;
        const relay = await options.openRelay();
        const current = store.getConversation(...owner);
        if (current === null || Date.now() >= accessExpiresAt) return "not_found";
        if (relay === undefined) return "worker_node_offline";
        if (child === "turns") {
          const parsed = schemas.createTurnRequest.safeParse(body.value);
          return parsed.success ? submitTurn(options, store, relay, owner, current, pinnedDefinition, parsed.data) : "validation_failed";
        }
        const command = callbackCommand(body.value);
        if (typeof command === "string") return command;
        const result = await dispatch(relay, owner, command);
        return typeof result === "string" ? result : success(command.action === stopAction ? { stopped: true } : result);
        function linkedTurn() {
          if (callId !== undefined) return store.eventTurnId(owner, "tool_call", callId);
          if (questionId !== undefined) return store.eventTurnId(owner, "question", questionId);
          if (stopId === undefined) return null;
          return stopId === chat.activeTurnId || stopId === view(chat).lastTurn?.turnId ? stopId : undefined;
        }
        function callbackCommand(value: unknown): Command | ErrorCode {
          if (callId !== undefined && typeof callbackTurn === "string") {
            const parsed = schemas.toolResultRequest.safeParse(value);
            if (!parsed.success) return "validation_failed";
            return { action: toolResultAction, payload: { conversationId: owner[2], turnId: callbackTurn, callId, response: parsed.data } };
          }
          if (questionId !== undefined && typeof callbackTurn === "string") {
            const parsed = schemas.questionAnswerRequest.safeParse(value);
            if (!parsed.success) return "validation_failed";
            return { action: answerAction, payload: { conversationId: owner[2], turnId: callbackTurn, questionId, response: parsed.data } };
          }
          if (stopId !== undefined) return { action: stopAction, payload: { conversationId: owner[2], turnId: stopId } };
          return "not_found";
        }
      }
    }
    async function collection(options: ConversationOptions, appUserId: string): Promise<Reply> {
      const { appId } = definition, { method } = request, { query } = target;
      if (query !== "") return "validation_failed";
      if (method === "GET") return success({ conversations: store.listConversations(appId, appUserId).map(view) });
      if (method !== "POST") return "method_not_allowed";
      const body = await readBody(definition);
      if (typeof body === "string") return body;
      const parsed = schemas.createConversationRequest.safeParse(body.value);
      if (!parsed.success || !fitsContext(parsed.data.contextNote, definition)) return "validation_failed";
      const row = store.getDefinition(appId);
      if (row === null || row.definitionVersion !== definition.definitionVersion ||
          (parsed.data.expectedDefinitionVersion !== undefined && parsed.data.expectedDefinitionVersion !== row.definitionVersion)) return "definition_mismatch";
      const { workerNodeId } = options;
      const unavailable = checkNode(options, workerNodeId);
      if (unavailable !== undefined) return unavailable;
      const conversationId = randomUUID(), at = now().toISOString(), { sourceHash } = definition, { contextNote, metadata } = parsed.data;
      const chat = { appId, appUserId, conversationId, workerNodeId, definitionVersion: row.definitionVersion, grantVersion: row.grantVersion,
        sourceHash: sourceHash ?? null, metadataJson: metadata === undefined ? null : JSON.stringify(metadata), contextNote: contextNote ?? null, createdAt: at, updatedAt: at };
      if (!store.addConversation(chat)) return "definition_mismatch";
      return success(view({ ...chat, activeTurnId: null, lastTurnJson: null, deletedAt: null }), 201);
    }
    async function eventsRoute(options: ConversationOptions, owner: Owner): Promise<Reply | undefined> {
      const { method } = request, { query } = target;
      if (method !== "GET") return "method_not_allowed";
      const params = new URLSearchParams(query), after = params.get("afterEventId"), streamFlag = params.get("stream");
      if (params.size !== Number(after !== null) + Number(streamFlag !== null) || (streamFlag !== null && streamFlag !== "1")) return "validation_failed";
      const cursorText = request.headers["last-event-id"] ?? after ?? "0";
      const parsed = schemas.eventsRequest.safeParse({ afterEventId: typeof cursorText === "string" && /^\d+$/u.test(cursorText) ? Number(cursorText) : NaN });
      if (!parsed.success) return "validation_failed";
      const cursor = parsed.data.afterEventId ?? 0;
      const sse = streamFlag === "1" || request.headers.accept?.split(",").some(value => value.split(";")[0]?.trim() === "text/event-stream");
      const relay = sse ? await options.openRelay() : undefined;
      const page = readEvents(store, owner, cursor);
      if (typeof page === "string") return page;
      return sse ? (relay === undefined ? "worker_node_offline" : stream(response, store, relay, owner, cursor, page, accessExpiresAt, options))
        : success({ events: page });
    }
    async function readBody(pinned: Definition): Promise<{ value: unknown } | ErrorCode> {
      const value = await readSettingsJson(request, Math.min(pinned.limits.maxBodyBytes, APP_SETTINGS_SCHEMAS.maxBodyBytes), oversized);
      if (value === oversized) return "payload_too_large";
      if (Date.now() >= accessExpiresAt) return "not_found";
      const key = store.getKey(keyId);
      if (key?.revokedAt !== null || (key.expiresAt !== null && Date.parse(key.expiresAt) <= Date.now())) return "invalid_api_key";
      if (response.destroyed || options?.stopping.aborted) return "worker_node_offline";
      return value !== undefined && carriesSecret(JSON.stringify(value)) ? "validation_failed" : { value };
    }
  };
}