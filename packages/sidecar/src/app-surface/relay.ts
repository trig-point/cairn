import { randomInt } from "node:crypto";
import { APP_SURFACE_SCHEMAS as schemas } from "@cairn/contract/app-surface";
import type { AppAgentCorpus, AppAgentEvent, AppAgentRequest, CorpusReadResult } from "@cairn/contract/fleet";
import { appAgentRefusal, type ConnectorUplinkServer } from "../connector-uplink/server.ts";
import { createStreamSecretRedactor } from "./auth.ts";
import type { openAppSurfaceStore } from "./store.ts";
type Store = Awaited<ReturnType<typeof openAppSurfaceStore>>;
type Owner = Parameters<Store["getConversation"]>;
type Envelope = ReturnType<typeof schemas.eventEnvelope.parse>;
type Active = { owner: Owner; nodeId: string; leg: object; turnId: string; generation: number;
  redact: ReturnType<typeof createStreamSecretRedactor>; grants: readonly string[] };
type Start = Extract<AppAgentRequest, { action: "app-agent.turn.start" }>;
type Command = Exclude<AppAgentRequest, Start> | { action: Start["action"]; payload: Omit<Start["payload"], "definition" | "workerGeneration"> };
const notFound = { outcome: "refused", refusal: "NOT_FOUND", message: "Corpus document unavailable" } as const;
const sectionReply = (data: object): CorpusReadResult => ({ outcome: "answered", isError: false, text: JSON.stringify(data) });
function merge<Entry extends { path: string }>(entries: Map<string, Entry>, incoming: Entry[]) {
  for (const entry of incoming) if (!entries.has(entry.path)) entries.set(entry.path, entry);
}
export function createAppAgentRelay(store: Store, uplink: ConnectorUplinkServer, canonicalNodeId: string | undefined,
  budgetMs: number, onDiagnostic: (error: unknown) => void) {
  store.recoverTurns(new Date().toISOString());
  const turns = new Map<string, Active>(), subscribers = new Set<(envelope: Envelope) => void>();
  function commit(active: Active, event: AppAgentEvent["event"]) {
    const createdAt = new Date().toISOString(), conversationId = active.owner[2], eventId = store.appendEvent(active.owner, JSON.stringify(event), createdAt, undefined,
      event.type === "turn_done" ? { turnId: active.turnId, status: event.reason } : undefined);
    if (event.type === "turn_done") turns.delete(conversationId);
    if (eventId !== null) for (const subscriber of subscribers) {
      try { subscriber({ conversationId, eventId, createdAt, turnId: active.turnId, event }); } catch (error) { onDiagnostic(error); }
    }
  }
  function flush(active: Active) {
    const delta = active.redact.flush(); if (delta !== "") commit(active, { type: "text_delta", turnId: active.turnId, delta });
  }
  function finish(active: Active) {
    try { flush(active); } catch (error) { onDiagnostic(error); }
    try { commit(active, { type: "turn_done", turnId: active.turnId, reason: "failed" }); }
    catch (error) { onDiagnostic(error); turns.delete(active.owner[2]); }
  }
  function current(leg: object, frame: Pick<AppAgentEvent, "conversationId" | "nodeId" | "turnId" | "workerGeneration">) {
    const active = turns.get(frame.conversationId);
    return active?.leg === leg && active.nodeId === frame.nodeId && active.turnId === frame.turnId && active.generation === frame.workerGeneration ? active : undefined;
  }
  const app = {
    store,
    subscribe(subscriber: (envelope: Envelope) => void) { subscribers.add(subscriber); return () => subscribers.delete(subscriber); },
    async dispatch(owner: Owner, command: Command) {
      const chat = store.getConversation(...owner);
      const nodeId = chat?.workerNodeId ?? (command.action === "app-agent.purge" ? store.purgeNode(owner) : undefined);
      if (nodeId === undefined || command.payload.conversationId !== owner[2]) throw appAgentRefusal(404, "not_found");
      const route = uplink.appAgentRoute(nodeId, command.action, budgetMs);
      if (command.action !== "app-agent.turn.start") return route.send(command);
      const saved = chat === null ? null : store.getDefinition(chat.appId, chat.definitionVersion, chat.grantVersion);
      if (saved === null) throw appAgentRefusal(409, "definition_mismatch");
      const definition = schemas.appDefinition.parse(JSON.parse(saved.definitionJson));
      const { turnId } = command.payload;
      const prior = turns.has(owner[2]) ? null : chat?.activeTurnId ?? null;
      if (!store.updateTurn(owner, prior, turnId, JSON.stringify({ turnId, status: "running", finishedAt: null }), new Date().toISOString()))
        throw appAgentRefusal(409, "turn_in_progress");
      const active: Active = { owner, nodeId, leg: route.leg, turnId, generation: randomInt(1, 2 ** 48 - 1),
        grants: definition.corpusGrants.map(grant => grant.sectionId), redact: createStreamSecretRedactor() };
      turns.set(owner[2], active);
      try {
        const result = await route.send({ action: command.action, payload: { ...command.payload, definition, workerGeneration: active.generation } });
        if ("code" in result && turns.get(owner[2]) === active) finish(active);
        return result;
      } catch (error) {
        if (turns.get(owner[2]) === active) finish(active);
        throw error;
      }
    },
    event(leg: object, frame: AppAgentEvent) {
      const active = current(leg, frame), { event } = frame;
      if (active === undefined || ("turnId" in event && event.turnId !== undefined && event.turnId !== frame.turnId)) return;
      try {
        if (store.getConversation(...active.owner)?.activeTurnId !== frame.turnId) return;
        if (event.type === "text_delta") {
          const delta = active.redact.push(event.delta);
          if (delta !== "") commit(active, { ...event, delta });
        } else {
          if (event.type === "turn_done") flush(active);
          commit(active, event);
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
      const hits = new Map<string, ReturnType<typeof schemas.corpusSearchResponse.parse>["hits"][number]>(),
        docs = new Map<string, ReturnType<typeof schemas.corpusListResponse.parse>["docs"][number]>();
      let answered = false, searchMode: ReturnType<typeof schemas.corpusSearchResponse.parse>["searchMode"] = "keyword-only";
      for (const section of store.listSections().filter(saved => stillActive() && active.grants.includes(saved.sectionId))) {
        const result = await uplink.readCorpusSection(active.nodeId, canonicalNodeId === undefined ? undefined : {
          canonicalNodeId, allowedPrefixes: JSON.parse(section.allowedPrefixesJson) as string[],
          includedPaths: JSON.parse(section.includedPathsJson) as string[], excludedPrefixes: JSON.parse(section.excludedPrefixesJson) as string[],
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
