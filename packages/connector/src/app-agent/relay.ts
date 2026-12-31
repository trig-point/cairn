import { randomUUID } from "node:crypto";
import { APP_SURFACE_SCHEMAS as schemas } from "@cairn/contract/app-surface";
import { serializeFrame, type AppAgentCorpus, type AppAgentRequest, type AppAgentResult,
  type ConnectorCorpusReadReplyFrame } from "@cairn/contract/fleet";
import type { createAppAgentSupervisor } from "./supervisor.ts";
import type { CorpusToolPort } from "./tool-bridge.ts";
type Link = { send(text: string): void };
type Options = Omit<Parameters<typeof createAppAgentSupervisor>[0], "corpus">;
export function createAppAgentRelay(nodeId: string, options: Options) {
  type Running = Awaited<ReturnType<ReturnType<typeof createAppAgentSupervisor>["startTurn"]>>;
  type Turn = { turnId: string; link: Link; running?: Running };
  const turns = new Map<string, Turn>();
  const reads = new Map<string, { link: Link; resolve(result: ConnectorCorpusReadReplyFrame["result"]): void }>();
  let supervisor: ReturnType<typeof createAppAgentSupervisor> | undefined;
  function corpus(conversationId: string, turnId: string, workerGeneration: number): CorpusToolPort {
    async function read(request: AppAgentCorpus["request"], signal: AbortSignal): Promise<unknown> {
      const turn = turns.get(conversationId);
      if (turn?.turnId !== turnId) throw new Error("App agent turn closed");
      signal.throwIfAborted();
      const requestId = randomUUID();
      const { promise, resolve, reject } = Promise.withResolvers<ConnectorCorpusReadReplyFrame["result"]>();
      const cancel = () => reject(signal.reason);
      reads.set(requestId, { link: turn.link, resolve });
      signal.addEventListener("abort", cancel, { once: true });
      try {
        turn.link.send(serializeFrame({ type: "connector.app-agent.corpus", requestId, conversationId, turnId, nodeId, workerGeneration, request }));
        const result = await promise;
        if (result.outcome !== "answered" || result.isError) throw new Error("App corpus read refused");
        return JSON.parse(result.text) as unknown;
      } finally { reads.delete(requestId); signal.removeEventListener("abort", cancel); }
    }
    return {
      search: async (args, signal) =>
        schemas.corpusSearchResponse.parse(await read({ type: "corpus.section.search", arguments: args }, signal)),
      get: async (args, signal) =>
        schemas.corpusDocResponse.parse(await read({ type: "corpus.section.get", arguments: args }, signal)),
      list: async (args, signal) =>
        schemas.corpusListResponse.parse(await read({ type: "corpus.section.list", arguments: args }, signal)),
    };
  }
  async function start(runtime: ReturnType<typeof createAppAgentSupervisor>,
    payload: Extract<AppAgentRequest, { action: "app-agent.turn.start" }>["payload"], link: Link,
    signal: AbortSignal): Promise<AppAgentResult> {
    const { conversationId } = payload;
    const previous = turns.get(conversationId);
    const turn: Turn = { turnId: payload.turnId, link };
    if (previous !== undefined && previous.running === undefined) return { code: "turn_in_progress" };
    turns.set(conversationId, turn);
    const cancel = () => { void runtime.stop(conversationId).catch(error => options.diagnostic?.(String(error))); };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      turn.running = await runtime.startTurn({ ...payload, emit(event, workerGeneration) {
        link.send(serializeFrame({ type: "connector.app-agent.event", conversationId, turnId: turn.turnId, nodeId, workerGeneration, event }));
      } });
    } catch (error) {
      if (turns.get(conversationId) === turn) {
        if (previous === undefined) turns.delete(conversationId); else turns.set(conversationId, previous);
      }
      if (error instanceof Error && (error.message === "definition_mismatch" || error.message === "turn_in_progress" ||
        error.message === "claude_route_unavailable")) return { code: error.message };
      throw error;
    } finally { signal.removeEventListener("abort", cancel); }
    return { accepted: true };
  }
  return {
    async execute(request: AppAgentRequest, link: Link, signal: AbortSignal): Promise<AppAgentResult> {
      const { conversationId } = request.payload;
      const { createAppAgentSupervisor: create } = await import("./supervisor.ts");
      signal.throwIfAborted();
      const runtime = supervisor ??= create({ ...options, corpus });
      if (request.action === "app-agent.turn.start") return start(runtime, request.payload, link, signal);
      if (request.action === "app-agent.purge") { await runtime.purge(conversationId); turns.delete(conversationId); }
      else if (request.action === "app-agent.stop") await runtime.stop(conversationId);
      else {
        const turn = turns.get(conversationId);
        const running = turn?.turnId === request.payload.turnId && turn.link === link ? turn.running : undefined;
        return request.action === "app-agent.tool.result"
          ? running?.submitToolResult(request.payload.callId, request.payload.response) ?? { code: "tool_call_closed" }
          : running?.submitQuestionAnswer(request.payload.questionId, request.payload.response) ?? { code: "question_closed" };
      }
      return { accepted: true };
    },
    readReply(frame: ConnectorCorpusReadReplyFrame, link: Link) {
      const pending = reads.get(frame.requestId);
      if (pending?.link !== link) return false;
      pending.resolve(frame.result); return true;
    },
    uplinkLost: () => supervisor?.uplinkLost(),
    uplinkRestored: () => supervisor?.uplinkRestored(),
    stop: () => supervisor?.onHostMove(),
  };
}
