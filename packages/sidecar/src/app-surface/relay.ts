import { randomInt } from "node:crypto";
import { ATTACHMENT_PROMPT_DEADLINE_MILLISECONDS } from "@cairn/contract";
import { APP_SURFACE_SCHEMAS as schemas } from "@cairn/contract/app-surface";
import { APP_AGENT_ACTIONS, type AppAgentCorpus, type AppAgentEvent, type AppAgentRequest, type CorpusReadResult } from "@cairn/contract/fleet";
import { appAgentRefusal, type ConnectorUplinkServer } from "../connector-uplink/server.ts";
import { createStreamSecretRedactor } from "./auth.ts";
import type { openAppSurfaceStore } from "./store.ts";
type Store = Awaited<ReturnType<typeof openAppSurfaceStore>>;
type Owner = Parameters<Store["getConversation"]>;
type Purge = Pick<ReturnType<Store["pendingPurges"]>[number], "appId" | "workerNodeId" | "conversationId">;
type Envelope = ReturnType<typeof schemas.eventEnvelope.parse>;
type Active = { owner: Owner; nodeId: string; leg: object; turnId: string; generation: number; keyId?: string; failed?: true;
  redact: ReturnType<typeof createStreamSecretRedactor>; grants: readonly string[];
  stop?: { kind: "pending" } | { kind: "sending"; running: Promise<void> } };
type Start = Extract<AppAgentRequest, { action: "app-agent.turn.start" }>;
type Command = Exclude<AppAgentRequest, Start> | { action: Start["action"]; payload: Omit<Start["payload"], "definition" | "workerGeneration"> };
const notFound = { outcome: "refused", refusal: "NOT_FOUND", message: "Corpus document unavailable" } as const;
const sectionReply = (data: object): CorpusReadResult => ({ outcome: "answered", isError: false, text: JSON.stringify(data) });
const [, , , stopAction, purgeAction] = APP_AGENT_ACTIONS;
const purgeConcurrency = 4, keyRevoked = { type: "error", code: "key_revoked", message: "Key revoked" } as const;
function merge<Entry extends { path: string }>(entries: Map<string, Entry>, incoming: Entry[]) {
  for (const entry of incoming) if (!entries.has(entry.path)) entries.set(entry.path, entry);
}
export function createAppAgentRelay(store: Store, uplink: ConnectorUplinkServer, canonicalNodeId: string | undefined,
  budgetMs: number, onDiagnostic: (error: unknown) => void) {
  const turns = new Map<string, Active>(), subscribers = new Set<(envelope: Envelope) => void>(); store.recoverTurns(new Date().toISOString());
  const streams = new Set<{ owner: Owner; keyId: string; close: (event?: Envelope) => void }>();
  const purges = new Map<string, { leg: object; running: Promise<void> }>(), drains = new Map<string | undefined, Promise<void>>();
  let draining = Promise.resolve();
  const revoked = (keyId?: string) => keyId !== undefined && store.getKey(keyId)?.revokedAt !== null;
  const fenced = (active?: Active) => active !== undefined && (active.stop !== undefined || revoked(active.keyId));
  function commit(active: Active, event: AppAgentEvent["event"], fenceEvent = false) {
    if (!fenceEvent && fenced(active)) return;
    const createdAt = new Date().toISOString(), conversationId = active.owner[2], eventId = store.appendEvent(active.owner, JSON.stringify(event), createdAt, undefined,
      event.type === "turn_done" ? { turnId: active.turnId, status: event.reason } : undefined);
    if (event.type === "turn_done") turns.delete(conversationId);
    if (eventId !== null) for (const subscriber of subscribers) {
      try { subscriber({ conversationId, eventId, createdAt, turnId: active.turnId, event }); } catch (error) { onDiagnostic(error); }
    }
  }
  function text(active: Active, delta: string) { if (delta !== "") commit(active, { type: "text_delta", turnId: active.turnId, delta }); }
  function finish(active: Active) {
    try { text(active, active.redact.flush()); } catch (error) { onDiagnostic(error); }
    try { commit(active, { type: "turn_done", turnId: active.turnId, reason: "failed" }); } catch (error) { active.failed = true; onDiagnostic(error); }
  }
  function current(leg: object, frame: AppAgentEvent | AppAgentCorpus) {
    const active = turns.get(frame.conversationId);
    return active?.leg === leg && !active.failed && !fenced(active) && active.nodeId === frame.nodeId && active.turnId === frame.turnId && active.generation === frame.workerGeneration ? active : undefined;
  }
  function stopFenced(active: Active) {
    if (active.stop?.kind === "sending") return active.stop.running;
    const running = app.stop(active.nodeId, active.owner[2], active.turnId).then(result => {
      if ("code" in result) { onDiagnostic(result.code); return; }
      commit(active, { type: "turn_done", turnId: active.turnId, reason: "stopped" }, true);
    }).catch(onDiagnostic).finally(() => { active.stop = { kind: "pending" }; });
    active.stop = { kind: "sending", running }; return running;
  }
  const app = {
    store,
    watchStream(owner: Owner, keyId: string, close: (event?: Envelope) => void) {
      const stream = { owner, keyId, close }; streams.add(stream); return () => streams.delete(stream);
    },
    async purge({ conversationId, appId, workerNodeId }: Purge): Promise<void> {
      try {
        const route = uplink.appAgentRoute(workerNodeId, purgeAction, budgetMs), pending = purges.get(conversationId);
        if (pending?.leg === route.leg) return pending.running;
        if (purges.size >= purgeConcurrency) return;
        const running = route.send({ action: purgeAction, payload: { conversationId } }).then(result => {
          if ("code" in result) { onDiagnostic(result.code); return; }
          if (store.completePurge(appId, workerNodeId, conversationId, new Date().toISOString())) turns.delete(conversationId);
        }).catch(onDiagnostic).finally(() => { if (purges.get(conversationId)?.leg === route.leg) purges.delete(conversationId); });
        purges.set(conversationId, { leg: route.leg, running }); return running;
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "worker_node_offline")) onDiagnostic(error);
      }
    },
    async purgePending(nodeId?: string) {
      const pending = drains.get(nodeId); if (pending !== undefined) return pending;
      const running = draining.then(async () => {
        for (const active of [...turns.values()]) if (active.stop !== undefined && (nodeId === undefined || active.nodeId === nodeId)) await stopFenced(active);
        const queue = store.pendingPurges(nodeId);
        for (let offset = 0; offset < queue.length; offset += purgeConcurrency)
          await Promise.all(queue.slice(offset, offset + purgeConcurrency).map(row => app.purge(row)));
      }).finally(() => { drains.delete(nodeId); });
      drains.set(nodeId, running);
      draining = running.catch(onDiagnostic); return running;
    },
    fence() {
      const errors = new Map<string, Envelope>(), createdAt = new Date().toISOString();
      for (const stream of streams) {
        if (store.getConversation(...stream.owner) === null) { stream.close(); continue; }
        if (!revoked(stream.keyId)) continue;
        const conversationId = stream.owner[2]; let envelope = errors.get(conversationId);
        if (envelope === undefined) {
          const eventId = store.appendEvent(stream.owner, JSON.stringify(keyRevoked), createdAt);
          if (eventId !== null) { envelope = { conversationId, eventId, createdAt, event: keyRevoked }; errors.set(conversationId, envelope); }
        }
        stream.close(envelope);
      }
      for (const active of turns.values()) {
        const deleted = store.getConversation(...active.owner) === null;
        if (active.stop !== undefined || (!deleted && !revoked(active.keyId))) continue;
        if (!deleted) commit(active, { ...keyRevoked, turnId: active.turnId }, true);
        void stopFenced(active);
      }
    },
    stop: async (nodeId: string, conversationId: string, turnId?: string) =>
      uplink.appAgentRoute(nodeId, stopAction, budgetMs).send({ action: stopAction, payload: { conversationId, turnId } }),
    subscribe(subscriber: (envelope: Envelope) => void) { subscribers.add(subscriber); return () => subscribers.delete(subscriber); },
    callbackFence([, , conversationId]: Owner) {
      const active = turns.get(conversationId); return () => fenced(active) || fenced(turns.get(conversationId));
    },
    async dispatch(owner: Owner, command: Command, keyId?: string, onSending?: () => void) {
      if (revoked(keyId)) throw appAgentRefusal(401, "invalid_api_key");
      const chat = store.getConversation(...owner), nodeId = chat?.workerNodeId ?? (command.action === "app-agent.purge" ? store.purgeNode(owner) : undefined);
      if (nodeId === undefined || command.payload.conversationId !== owner[2]) throw appAgentRefusal(404, "not_found");
      const prior = turns.get(owner[2]);
      if (command.action === "app-agent.question.answer" && fenced(prior)) throw appAgentRefusal(409, "question_closed");
      if (command.action === "app-agent.tool.result" && fenced(prior)) throw appAgentRefusal(409, "tool_call_closed");
      const budget = command.action === "app-agent.turn.start" && command.payload.images !== undefined
        ? Math.max(budgetMs, ATTACHMENT_PROMPT_DEADLINE_MILLISECONDS) : budgetMs;
      const route = uplink.appAgentRoute(nodeId, command.action, budget);
      if (command.action !== "app-agent.turn.start") return route.send(command);
      const saved = chat === null ? null : store.getDefinition(chat.appId, chat.definitionVersion, chat.grantVersion); if (saved === null) throw appAgentRefusal(409, "definition_mismatch");
      const definition = schemas.appDefinition.parse(JSON.parse(saved.definitionJson)), { turnId } = command.payload;
      if (prior?.failed) finish(prior);
      const started = store.updateTurn(owner, null, turnId, JSON.stringify({ turnId, status: "running", finishedAt: null }), new Date().toISOString());
      if (!started) throw appAgentRefusal(409, "turn_in_progress");
      const active: Active = { owner, nodeId, leg: route.leg, turnId, ...(keyId === undefined ? {} : { keyId }), generation: randomInt(1, 2 ** 48 - 1),
        grants: definition.corpusGrants.map(grant => grant.sectionId), redact: createStreamSecretRedactor() };
      turns.set(owner[2], active);
      try {
        onSending?.();
        const result = await route.send({ action: command.action, payload: { ...command.payload, definition, workerGeneration: active.generation } });
        if ("code" in result && turns.get(owner[2]) === active) finish(active);
        return result;
      } catch (error) { if (turns.get(owner[2]) === active) finish(active); throw error; }
    },
    event(leg: object, frame: AppAgentEvent) {
      const active = current(leg, frame), { event } = frame;
      if (active === undefined || ("turnId" in event && event.turnId !== undefined && event.turnId !== frame.turnId)) return;
      try {
        if (store.getConversation(...active.owner)?.activeTurnId !== frame.turnId) return;
        if (event.type === "text_delta") text(active, active.redact.push(event.delta));
        else {
          if (event.type === "turn_done") text(active, active.redact.flush()); commit(active, event);
        }
      } catch (error) {
        onDiagnostic(error); finish(active);
        void app.dispatch(active.owner, { action: "app-agent.stop", payload: { conversationId: frame.conversationId, turnId: frame.turnId } }).catch(onDiagnostic);
      }
    },
    disconnected(leg: object) { for (const active of turns.values()) if (active.leg === leg) finish(active); },
    async corpus(leg: object, frame: AppAgentCorpus): Promise<CorpusReadResult> {
      const active = current(leg, frame); if (active === undefined) return notFound;
      const stillActive = () => current(leg, frame) === active && store.getConversation(...active.owner)?.activeTurnId === frame.turnId;
      const hits = new Map<string, ReturnType<typeof schemas.corpusSearchResponse.parse>["hits"][number]>(), docs = new Map<string, ReturnType<typeof schemas.corpusListResponse.parse>["docs"][number]>();
      let answered = false, searchMode: ReturnType<typeof schemas.corpusSearchResponse.parse>["searchMode"] = "keyword-only";
      for (const section of store.listSections().filter(saved => stillActive() && active.grants.includes(saved.sectionId))) {
        const result = await uplink.readCorpusSection(active.nodeId, canonicalNodeId === undefined ? undefined : {
          canonicalNodeId, allowedPrefixes: JSON.parse(section.allowedPrefixesJson) as string[], includedPaths: JSON.parse(section.includedPathsJson) as string[],
          excludedPrefixes: JSON.parse(section.excludedPrefixesJson) as string[],
        }, frame.request);
        if (!stillActive()) return notFound;
        if (result.outcome !== "answered" || result.isError) continue;
        if (frame.request.type === "corpus.section.get") return result;
        answered = true;
        const body: unknown = JSON.parse(result.text);
        if (frame.request.type === "corpus.section.search") {
          const parsed = schemas.corpusSearchResponse.parse(body);
          searchMode = searchMode === "hybrid" ? searchMode : parsed.searchMode; merge(hits, parsed.hits);
        } else merge(docs, schemas.corpusListResponse.parse(body).docs);
      }
      const limit = "limit" in frame.request.arguments ? frame.request.arguments.limit : undefined;
      return answered ? sectionReply(frame.request.type === "corpus.section.list" ? { docs: [...docs.values()].slice(0, limit) } : { hits: [...hits.values()].slice(0, limit), searchMode }) : notFound;
    },
  };
  uplink.useAppAgentRelay(app); return app;
}
