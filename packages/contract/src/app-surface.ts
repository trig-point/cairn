import { Buffer } from "node:buffer";
import { z } from "zod";

export const APP_KEY_PREFIX = "hwapp_v1_";
export const APP_SURFACE_CONTRACT_VERSION = "1";
export const APP_SURFACE_HTTP_ERRORS = {
  validation_failed: 400, unsupported_contract_version: 400, invalid_api_key: 401,
  corpus_not_granted: 403, not_found: 404, method_not_allowed: 405,
  definition_mismatch: 409, turn_in_progress: 409, idempotency_conflict: 409, tool_result_conflict: 409,
  tool_call_closed: 409, question_closed: 409, cursor_expired: 410,
  payload_too_large: 413, rate_limited: 429, worker_node_offline: 503,
  claude_route_unavailable: 503,
} as const;

const id = z.string().min(1);
const positive = z.number().int().positive();
const json = z.json();
const jsonObject = z.record(z.string(), json);
const contextNote = z.string().max(32768)
  .refine((value) => Buffer.byteLength(value, "utf8") <= 32768, { message: "contextNote exceeds 32768 UTF-8 bytes" })
  .meta({ "x-max-utf8-bytes": 32768 });
const definitionVersion = positive;
const sourceHash = z.string().min(1).max(128).optional();
const limits = z.strictObject({
  maxToolCalls: positive, turnTimeoutMs: positive, questionTimeoutMs: positive, idleStopMs: positive,
  maxConcurrentTurns: positive, maxBodyBytes: positive, maxContextNoteBytes: positive,
});
const exposedLimits = limits.pick({ maxBodyBytes: true, maxContextNoteBytes: true, maxToolCalls: true, turnTimeoutMs: true, questionTimeoutMs: true });
const capabilities = z.strictObject({
  agent: z.boolean(), images: z.literal(false), questions: z.boolean(), toolCallbacks: z.boolean(),
  stop: z.boolean(), resume: z.boolean(), corpus: z.boolean(),
});

export const appDefinitionSchema = z.strictObject({
  appId: id, name: id, definitionVersion, sourceHash, kind: z.literal("claude"), model: id, effort: id, systemPrompt: z.string(),
  tools: z.array(z.strictObject({ name: id, description: z.string(), inputSchema: jsonObject, terminal: z.boolean().optional() })),
  corpusGrants: z.array(z.strictObject({ sectionId: id, access: z.literal("read") })), limits,
});
export const appDefinitionImportSchema = appDefinitionSchema;
export const appUserIdSchema = z.string().min(1).max(256);
export const appCapabilitiesSchema = z.strictObject({
  contractVersion: z.literal(APP_SURFACE_CONTRACT_VERSION), appId: id, definitionVersion, sourceHash, capabilities, limits: exposedLimits,
});
export const createConversationRequestSchema = z.strictObject({
  expectedDefinitionVersion: definitionVersion.optional(), contextNote: contextNote.optional(), metadata: jsonObject.optional(),
});
export const conversationSchema = z.strictObject({
  conversationId: id, appId: id, definitionVersion, sourceHash, workerNodeId: id,
  createdAt: z.iso.datetime(), updatedAt: z.iso.datetime(), metadata: jsonObject.optional(),
  activeTurnId: id.nullable(),
  lastTurn: z.strictObject({ turnId: id, status: z.enum(["running", "completed", "tool_ended_turn", "stopped", "failed"]), finishedAt: z.iso.datetime().nullable() }).nullable(),
});
export const conversationListSchema = z.strictObject({ conversations: z.array(conversationSchema) });
export const deleteConversationResponseSchema = z.strictObject({ deleted: z.literal(true), conversationId: id, purgeStatus: z.enum(["purged", "purge_pending"]) });
export const createTurnRequestSchema = z.strictObject({
  clientMessageId: id, text: z.string(), contextNote: contextNote.optional(), expectedDefinitionVersion: definitionVersion.optional(),
});
export const createTurnResponseSchema = z.strictObject({ turnId: id, conversationId: id, idempotent: z.boolean() });
export const appSurfaceStreamErrorCodeSchema = z.enum([
  "key_revoked", "worker_node_offline", "claude_route_unavailable", "grant_narrowed", "turn_timeout", "internal_error",
]);
export const appSurfaceEventSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("status"), state: z.enum(["working", "waiting_for_tool", "waiting_for_question", "stopping"]) }),
  z.strictObject({ type: z.literal("text_delta"), turnId: id, delta: z.string() }),
  z.strictObject({ type: z.literal("tool_call"), turnId: id, callId: id, name: id, args: json, expiresAt: z.iso.datetime() }),
  z.strictObject({ type: z.literal("question"), turnId: id, questionId: id, prompt: z.string(), mode: z.enum(["single", "multi"]),
    options: z.array(z.strictObject({ id, label: z.string(), description: z.string().optional() })), allowFreeText: z.boolean(), expiresAt: z.iso.datetime() }),
  z.strictObject({ type: z.literal("card"), turnId: id, cardType: id, cardVersion: positive, payload: json, proposalId: id.optional(), costsMoney: z.boolean().optional() }),
  z.strictObject({ type: z.literal("turn_done"), turnId: id, reason: z.enum(["completed", "tool_ended_turn", "stopped", "failed"]) }),
  z.strictObject({ type: z.literal("error"), turnId: id.optional(), code: appSurfaceStreamErrorCodeSchema, message: z.string() }),
]);
export const appEventEnvelopeSchema = z.strictObject({
  eventId: positive, conversationId: id, turnId: id.optional(), createdAt: z.iso.datetime(), event: appSurfaceEventSchema,
});
export const eventsRequestSchema = z.strictObject({ afterEventId: z.number().int().nonnegative().optional() });
export const eventsResponseSchema = z.strictObject({ events: z.array(appEventEnvelopeSchema) });
export const toolResultRequestSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), result: json, endTurn: z.boolean().optional() }),
  z.strictObject({ ok: z.literal(false), error: z.string(), endTurn: z.boolean().optional() }),
]);
export const toolResultResponseSchema = z.strictObject({ accepted: z.literal(true), idempotent: z.boolean().optional(), endedTurn: z.boolean().optional() });
export const questionAnswerRequestSchema = z.strictObject({ selectedIds: z.array(id).optional(), freeText: z.string().optional() });
export const questionAnswerResponseSchema = z.strictObject({ accepted: z.literal(true), idempotent: z.boolean().optional() });
export const stopResponseSchema = z.strictObject({ stopped: z.literal(true) });
export const corpusSearchRequestSchema = z.strictObject({ query: z.string().min(1).max(512), pathPrefix: z.string().optional(), limit: positive.optional() });
export const corpusDocRequestSchema = z.strictObject({ path: id });
export const corpusListRequestSchema = z.strictObject({ pathPrefix: z.string().optional(), limit: positive.optional() });
const corpusDocument = z.strictObject({ path: id, h1: z.string().nullable(), mtimeMs: z.number() });
export const corpusSearchResponseSchema = z.strictObject({
  hits: z.array(corpusDocument.extend({ matchedIn: z.array(z.enum(["filename", "title", "body"])), snippet: z.string().nullable() })),
  searchMode: z.enum(["hybrid", "keyword-only"]),
});
export const corpusDocResponseSchema = corpusDocument.extend({ content: z.string(), redactions: z.number().int().nonnegative(), sha256: z.string().optional() });
export const corpusListResponseSchema = z.strictObject({ docs: z.array(corpusDocument) });
export const appHttpErrorCodeSchema = z.enum(Object.keys(APP_SURFACE_HTTP_ERRORS) as [keyof typeof APP_SURFACE_HTTP_ERRORS, ...(keyof typeof APP_SURFACE_HTTP_ERRORS)[]]);
export const appHttpErrorSchema = z.strictObject({ error: z.strictObject({ code: appHttpErrorCodeSchema, message: z.string() }) });

export const appSurfaceSchemas = {
  appDefinition: appDefinitionSchema, appDefinitionImport: appDefinitionImportSchema, appUserId: appUserIdSchema,
  capabilities: appCapabilitiesSchema, createConversationRequest: createConversationRequestSchema, conversation: conversationSchema,
  conversationList: conversationListSchema, deleteConversationResponse: deleteConversationResponseSchema,
  createTurnRequest: createTurnRequestSchema, createTurnResponse: createTurnResponseSchema, event: appSurfaceEventSchema,
  eventEnvelope: appEventEnvelopeSchema, eventsRequest: eventsRequestSchema, eventsResponse: eventsResponseSchema,
  toolResultRequest: toolResultRequestSchema, toolResultResponse: toolResultResponseSchema,
  questionAnswerRequest: questionAnswerRequestSchema, questionAnswerResponse: questionAnswerResponseSchema,
  stopResponse: stopResponseSchema, corpusSearchRequest: corpusSearchRequestSchema, corpusDocRequest: corpusDocRequestSchema,
  corpusListRequest: corpusListRequestSchema, corpusSearchResponse: corpusSearchResponseSchema,
  corpusDocResponse: corpusDocResponseSchema, corpusListResponse: corpusListResponseSchema, httpError: appHttpErrorSchema,
};
export function buildAppSurfaceJsonSchemas() {
  return Object.fromEntries(Object.entries(appSurfaceSchemas).map(([name, schema]) => [name, z.toJSONSchema(schema, { unrepresentable: "any" })]));
}
export type AppDefinition = z.infer<typeof appDefinitionSchema>;
export type AppSurfaceEvent = z.infer<typeof appSurfaceEventSchema>;
export type AppSurfaceStreamErrorCode = z.infer<typeof appSurfaceStreamErrorCodeSchema>;
export type AppSurfaceHttpErrorCode = keyof typeof APP_SURFACE_HTTP_ERRORS;
