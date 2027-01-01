import { randomUUID } from "node:crypto";
import { APP_SURFACE_SCHEMAS as schemas } from "@cairn/contract/app-surface";
import { serializeFrame, type AppAgentCorpus, type AppAgentRequest, type AppAgentResult, type ConnectorCorpusReadReplyFrame } from "@cairn/contract/fleet";
import type { createAppAgentSupervisor } from "./supervisor.ts";
import type { CorpusToolPort } from "./tool-bridge.ts";
type Link = { send(text: string): void };
export function createAppAgentRelay(nodeId: string, options: Omit<Parameters<typeof createAppAgentSupervisor>[0], "corpus">,
  createSupervisor?: typeof createAppAgentSupervisor) {
  type Runtime = ReturnType<typeof createAppAgentSupervisor>;
  type Turn = { turnId: string; workerGeneration: number; link: Link; running?: Awaited<ReturnType<Runtime["startTurn"]>> };
  const turns = new Map<string, Turn>(), reads = new Map<string, { link: Link; resolve(result: ConnectorCorpusReadReplyFrame["result"]): void; cancel(): void }>();
  let supervisor: Runtime | undefined;
  function corpus(conversationId: string): CorpusToolPort {
    async function read(request: AppAgentCorpus["request"], signal: AbortSignal): Promise<unknown> {
      signal.throwIfAborted();
      const turn = turns.get(conversationId); if (turn === undefined) throw new Error("App agent turn closed");
      const { link, turnId, workerGeneration } = turn, requestId = randomUUID(), deferred = Promise.withResolvers<ConnectorCorpusReadReplyFrame["result"]>();
      const cancel = () => deferred.reject(signal.reason);
      reads.set(requestId, { link, resolve: deferred.resolve, cancel: () => deferred.reject(new Error("Worker uplink closed")) });
      signal.addEventListener("abort", cancel, { once: true });
      try {
        link.send(serializeFrame({ type: "connector.app-agent.corpus", requestId, conversationId, turnId, nodeId, workerGeneration, request }));
        const result = await deferred.promise; if (result.outcome !== "answered" || result.isError) throw new Error("App corpus read refused");
        return JSON.parse(result.text) as unknown;
      } finally { reads.delete(requestId); signal.removeEventListener("abort", cancel); }
    }
    return {
      search: async (args, signal) => schemas.corpusSearchResponse.parse(await read({ type: "corpus.section.search", arguments: args }, signal)),
      get: async (args, signal) => schemas.corpusDocResponse.parse(await read({ type: "corpus.section.get", arguments: args }, signal)),
      list: async (args, signal) => schemas.corpusListResponse.parse(await read({ type: "corpus.section.list", arguments: args }, signal)),
    };
  }
  function eventSender(conversationId: string, turnId: string, workerGeneration: number, link: Link) {
    return (event: ReturnType<typeof schemas.event.parse>) =>
      link.send(serializeFrame({ type: "connector.app-agent.event", conversationId, turnId, nodeId, workerGeneration, event }));
  }
  async function start(runtime: Runtime, payload: Extract<AppAgentRequest, { action: "app-agent.turn.start" }>["payload"], link: Link, signal: AbortSignal): Promise<AppAgentResult> {
    const { images, ...input } = payload;
    const { conversationId, turnId, workerGeneration } = input, previous = turns.get(conversationId), turn: Turn = { turnId, workerGeneration, link };
    if (previous !== undefined && previous.running === undefined) return { code: "turn_in_progress" };
    turns.set(conversationId, turn);
    const cancel = () => { void runtime.stop(conversationId).catch(error => options.diagnostic?.(String(error))); };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      turn.running = await runtime.startTurn({ ...input, emit: eventSender(conversationId, turnId, workerGeneration, link) }, images);
      return { accepted: true };
    } catch (error) {
      if (turns.get(conversationId) === turn && previous?.link === link) turns.set(conversationId, previous);
      else if (turns.get(conversationId) === turn) turns.delete(conversationId);
      if (error instanceof Error && (error.message === "validation_failed" || error.message === "definition_mismatch" || error.message === "turn_in_progress" || error.message === "claude_route_unavailable")) return { code: error.message };
      throw error;
    } finally { signal.removeEventListener("abort", cancel); }
  }
  return {
    async execute(request: AppAgentRequest, link: Link, signal: AbortSignal, admit: () => void): Promise<AppAgentResult> {
      const { conversationId } = request.payload, { createAppAgentSupervisor: create } = await import("./supervisor.ts");
      admit(); const runtime = supervisor ??= createSupervisor?.({ ...options, corpus }) ?? create({ ...options, corpus });
      if (request.action === "app-agent.turn.start") return start(runtime, request.payload, link, signal);
      if (request.action === "app-agent.purge") { await runtime.purge(conversationId); turns.delete(conversationId); return { accepted: true }; }
      if (request.action === "app-agent.stop") {
        if (request.payload.turnId === undefined || turns.get(conversationId)?.turnId === request.payload.turnId) await runtime.stop(conversationId);
        return { accepted: true };
      }
      const turn = turns.get(conversationId), running = turn?.turnId === request.payload.turnId && turn.link === link ? turn.running : undefined;
      return request.action === "app-agent.tool.result"
        ? running?.submitToolResult(request.payload.callId, request.payload.response) ?? { code: "tool_call_closed" }
        : running?.submitQuestionAnswer(request.payload.questionId, request.payload.response) ?? { code: "question_closed" };
    },
    readReply(frame: ConnectorCorpusReadReplyFrame, link: Link) {
      const pending = reads.get(frame.requestId); if (pending?.link !== link) return false;
      pending.resolve(frame.result); return true;
    },
    uplinkLost(link: Link) {
      for (const read of reads.values()) if (read.link === link) read.cancel();
      supervisor?.uplinkLost([...turns].filter(([, turn]) => turn.link === link).map(([id]) => id));
    },
    uplinkRestored: () => supervisor?.uplinkRestored(),
    stop: () => supervisor?.onHostMove(),
  };
}
