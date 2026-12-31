import { z } from "zod";
import { APP_SURFACE_SCHEMAS as schemas } from "../app-surface.ts";
const id = z.string().min(1).max(128);
const conversation = z.strictObject({ conversationId: id });
const turn = conversation.extend({ turnId: id }), generation = z.number().int().positive();
export const APP_AGENT_ACTIONS = ["app-agent.turn.start", "app-agent.tool.result", "app-agent.question.answer", "app-agent.stop", "app-agent.purge"] as const;
const payloads = {
  "app-agent.turn.start": turn.extend({ workerGeneration: generation, definition: schemas.appDefinition, questions: z.boolean(),
    text: z.string(), contextNote: schemas.createTurnRequest.shape.contextNote, images: schemas.createTurnRequest.shape.images }),
  "app-agent.tool.result": turn.extend({ callId: id, response: schemas.toolResultRequest }),
  "app-agent.question.answer": turn.extend({ questionId: id, response: schemas.questionAnswerRequest }),
  "app-agent.stop": conversation.extend({ turnId: id.optional() }), "app-agent.purge": conversation,
};
type Action = typeof APP_AGENT_ACTIONS[number];
export type AppAgentRequest = { [Name in Action]: { action: Name; payload: z.infer<typeof payloads[Name]> } }[Action];
export function parseAppAgentAction(action: Action, payload: unknown): AppAgentRequest {
  if (!APP_AGENT_ACTIONS.includes(action)) throw new Error("Unknown app agent action");
  return { action, payload: payloads[action].parse(payload) } as AppAgentRequest;
}
export const appAgentResult = z.union([schemas.toolResultResponse, schemas.questionAnswerResponse, z.strictObject({ code: z.enum([
    "definition_mismatch", "turn_in_progress", "claude_route_unavailable", "connector_upgrade_required", "internal_error",
    "tool_call_closed", "tool_result_conflict", "question_closed", "idempotency_conflict", "validation_failed",
  ]) })]);
export type AppAgentResult = z.infer<typeof appAgentResult>;
export type AppAgentReply = { [Name in Action]: { type: "connector.action.reply"; requestId: string; action: Name;
  outcome: "ok"; result: AppAgentResult; executionDurationMs?: number } }[Action];
const fence = turn.extend({ nodeId: id, workerGeneration: generation });
export const appAgentEvent = fence.extend({ type: z.literal("connector.app-agent.event"), event: schemas.event });
export type AppAgentEvent = z.infer<typeof appAgentEvent>;
export const appAgentCorpus = fence.extend({ type: z.literal("connector.app-agent.corpus"), requestId: id, request: z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("corpus.section.search"), arguments: schemas.corpusSearchRequest }),
    z.strictObject({ type: z.literal("corpus.section.get"), arguments: schemas.corpusDocRequest }),
    z.strictObject({ type: z.literal("corpus.section.list"), arguments: schemas.corpusListRequest }),
  ]) });
export type AppAgentCorpus = z.infer<typeof appAgentCorpus>;
