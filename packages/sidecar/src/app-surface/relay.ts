import { APP_SURFACE_SCHEMAS as schemas } from "@cairn/contract/app-surface";
import type { AppAgentCorpus, AppAgentEvent, AppAgentRequest, CorpusReadResult } from "@cairn/contract/fleet";
import { appAgentRefusal, type ConnectorUplinkServer } from "../connector-uplink/server.ts";
import { createStreamSecretRedactor } from "./auth.ts";
import type { openAppSurfaceStore } from "./store.ts";
type Store = Awaited<ReturnType<typeof openAppSurfaceStore>>;
type Owner = Parameters<Store["getConversation"]>;
type Envelope = ReturnType<typeof schemas.eventEnvelope.parse>;
type Active = {
  owner: Owner; nodeId: string; leg: object; turnId: string; generation?: number;
  redact: ReturnType<typeof createStreamSecretRedactor>; grants: readonly string[];
};
type Command = Exclude<AppAgentRequest, { action: "app-agent.turn.start" }> | {
  action: "app-agent.turn.start";
  payload: Omit<Extract<AppAgentRequest, { action: "app-agent.turn.start" }>["payload"], "definition">;
};
const notFound = { outcome: "refused", refusal: "NOT_FOUND", message: "Corpus document unavailable" } as const;
function mergeEntries<Entry extends { path: string }>(entries: Entry[], added: Entry[]) {
  const seen = new Set(entries.map(entry => entry.path));
  for (const entry of added) if (!seen.has(entry.path)) { entries.push(entry); seen.add(entry.path); }
}
export function createAppAgentRelay(store: Store, uplink: ConnectorUplinkServer, canonicalNodeId: string | undefined,
  budgetMs: number, onDiagnostic: (error: unknown) => void) {
  const turns = new Map<string, Active>();
  const subscribers = new Set<(envelope: Envelope) => void>();
  function commit(active: Active, event: AppAgentEvent["event"]) {
    const createdAt = new Date().toISOString(), conversationId = active.owner[2];
    const eventId = store.appendEvent(active.owner, JSON.stringify(event), createdAt, undefined,
      event.type === "turn_done" ? { turnId: active.turnId, status: event.reason } : undefined);
    if (event.type === "turn_done") turns.delete(conversationId);
    if (eventId !== null) for (const subscriber of subscribers) {
      try { subscriber({ conversationId, eventId, createdAt, turnId: active.turnId, event }); }
      catch (error) { onDiagnostic(error); }
    }
  }
  function flush(active: Active) {
    const delta = active.redact.flush();
    if (delta !== "") commit(active, { type: "text_delta", turnId: active.turnId, delta });
  }
  const finish = (active: Active) => { flush(active); commit(active, { type: "turn_done", turnId: active.turnId, reason: "failed" }); };
  function current(leg: object, frame: Pick<AppAgentEvent, "conversationId" | "nodeId" | "turnId" | "workerGeneration">) {
    const active = turns.get(frame.conversationId);
    if (active === undefined || active.leg !== leg || active.nodeId !== frame.nodeId || active.turnId !== frame.turnId ||
      (active.generation !== undefined && active.generation !== frame.workerGeneration) ||
      store.getConversation(...active.owner)?.activeTurnId !== frame.turnId) return undefined;
    active.generation = frame.workerGeneration;
    return active;
  }
  const relay = {
    store,
    subscribe(subscriber: (envelope: Envelope) => void) { subscribers.add(subscriber); return () => subscribers.delete(subscriber); },
    async dispatch(owner: Owner, command: Command) {
      const chat = store.getConversation(...owner);
      if (chat === null || command.payload.conversationId !== owner[2]) throw appAgentRefusal(404, "not_found");
      const route = uplink.appAgentRoute(chat.workerNodeId, command.action, budgetMs);
      if (command.action !== "app-agent.turn.start") return route.send(command);
      const saved = store.getDefinition(chat.appId, chat.definitionVersion, chat.grantVersion);
      if (saved === null) throw appAgentRefusal(409, "definition_mismatch");
      const definition = schemas.appDefinition.parse(JSON.parse(saved.definitionJson));
      const { turnId } = command.payload;
      if (!store.updateTurn(owner, null, turnId, JSON.stringify({ turnId, status: "running", finishedAt: null }), new Date().toISOString())) {
        throw appAgentRefusal(409, "turn_in_progress");
      }
      const active: Active = { owner, nodeId: chat.workerNodeId, leg: route.leg, turnId,
        grants: definition.corpusGrants.map(grant => grant.sectionId), redact: createStreamSecretRedactor() };
      turns.set(owner[2], active);
      try {
        const result = await route.send({ action: command.action, payload: { ...command.payload, definition } });
        if ("code" in result && turns.get(owner[2]) === active) finish(active);
        return result;
      } catch (error) {
        if (turns.get(owner[2]) === active) finish(active);
        throw error;
      }
    },
    event(leg: object, frame: AppAgentEvent) {
      const active = current(leg, frame);
      if (active === undefined) return;
      const { event } = frame;
      if (event.type === "text_delta") {
        const delta = active.redact.push(event.delta);
        if (delta !== "") commit(active, { ...event, delta });
      } else {
        if (event.type === "turn_done") flush(active);
        commit(active, event);
      }
    },
    disconnected(leg: object) {
      for (const active of turns.values()) if (active.leg === leg) {
        try { finish(active); } catch (error) { onDiagnostic(error); }
      }
    },
    async corpus(leg: object, frame: AppAgentCorpus): Promise<CorpusReadResult> {
      const active = current(leg, frame);
      if (active === undefined) return notFound;
      const hits = [] as ReturnType<typeof schemas.corpusSearchResponse.parse>["hits"];
      const docs = [] as ReturnType<typeof schemas.corpusListResponse.parse>["docs"];
      let answered = false, searchMode: "hybrid" | "keyword-only" = "keyword-only";
      for (const section of store.listSections().filter(saved => active.grants.includes(saved.sectionId))) {
        const result = await uplink.readCorpusSection(active.nodeId, canonicalNodeId === undefined ? undefined : {
          canonicalNodeId, allowedPrefixes: JSON.parse(section.allowedPrefixesJson) as string[],
          includedPaths: JSON.parse(section.includedPathsJson) as string[], excludedPrefixes: JSON.parse(section.excludedPrefixesJson) as string[],
        }, frame.request);
        if (current(leg, frame) !== active) return notFound;
        if (result.outcome !== "answered" || result.isError) continue;
        if (frame.request.type === "corpus.section.get") return result;
        answered = true;
        const body: unknown = JSON.parse(result.text);
        if (frame.request.type === "corpus.section.search") {
          const parsed = schemas.corpusSearchResponse.parse(body);
          if (parsed.searchMode === "hybrid") searchMode = "hybrid";
          mergeEntries(hits, parsed.hits);
        } else mergeEntries(docs, schemas.corpusListResponse.parse(body).docs);
      }
      const limit = "limit" in frame.request.arguments ? frame.request.arguments.limit : undefined;
      return answered ? { outcome: "answered", isError: false, text: JSON.stringify(frame.request.type === "corpus.section.search"
        ? { hits: hits.slice(0, limit), searchMode } : { docs: docs.slice(0, limit) }) } : notFound;
    },
  };
  uplink.useAppAgentRelay(relay);
  return relay;
}
