import { z } from "zod";
import { inspectEncodedPromptImage, maxEncodedLength } from "./prompt-attachments.ts";
export { inspectEncodedPromptImage };

export const APP_KEY_PREFIX = "hwapp_v1_";
export const APP_SURFACE_CONTRACT_VERSION = "1";
export const APP_SURFACE_MAX_BODY_BYTES = 256 * 1024;
const APP_SURFACE_MAX_IMAGES_PER_TURN = 4;
const APP_SURFACE_MAX_IMAGE_BYTES = 1024 * 1024;
const APP_SURFACE_MAX_IMAGE_TURN_BODY_BYTES = 8 * 1024 * 1024;
const APP_SURFACE_DEFAULT_MAX_IMAGES_PER_CONVERSATION = 20;
const APP_SURFACE_IMAGE_MEDIA_TYPES = ["image/jpeg", "image/png"] as const;

export function computeMaxTurnBodyBytes(images: { maxCount: number; maxBytes: number }, maxBodyBytes: number): number {
  const imageAndFramingBytes = images.maxCount * (maxEncodedLength(images.maxBytes) + 128) + 1024;
  return Math.min(APP_SURFACE_MAX_IMAGE_TURN_BODY_BYTES, Math.min(maxBodyBytes, APP_SURFACE_MAX_BODY_BYTES) + imageAndFramingBytes);
}

export const APP_SURFACE_HTTP_ERRORS = {
  validation_failed: 400, unsupported_contract_version: 400, invalid_api_key: 401,
  corpus_not_granted: 403, not_found: 404, method_not_allowed: 405,
  definition_mismatch: 409, turn_in_progress: 409, idempotency_conflict: 409, tool_result_conflict: 409,
  tool_call_closed: 409, question_closed: 409, cursor_expired: 410,
  payload_too_large: 413, rate_limited: 429, worker_node_offline: 503,
  claude_route_unavailable: 503, internal_error: 500,
} as const;

const id = z.string().min(1);
const codePointBounded = (max: number) => z.string().min(1)
  .refine((value) => Array.from(value).length <= max, { message: `Must contain at most ${String(max)} characters` })
  .meta({ maxLength: max });
const positive = z.number().int().positive();
const json = z.json();
const jsonObject = z.record(z.string(), json);
const contextNote = z.string().max(32768)
  .refine((value) => new TextEncoder().encode(value).byteLength <= 32768, { message: "contextNote exceeds 32768 UTF-8 bytes" })
  .meta({ "x-max-utf8-bytes": 32768 });
const definitionVersion = positive;
const sourceHash = codePointBounded(128).optional();
const limits = z.strictObject({
  maxToolCalls: positive, turnTimeoutMs: positive, questionTimeoutMs: positive, idleStopMs: positive,
  maxConcurrentTurns: positive, maxBodyBytes: positive, maxContextNoteBytes: positive.max(32768),
});
const imageMediaType = z.enum(APP_SURFACE_IMAGE_MEDIA_TYPES);
const maxImagesPerConversation = positive.max(APP_SURFACE_DEFAULT_MAX_IMAGES_PER_CONVERSATION);
const imageLimits = z.strictObject({
  maxCount: positive.max(APP_SURFACE_MAX_IMAGES_PER_TURN),
  maxBytes: positive.max(APP_SURFACE_MAX_IMAGE_BYTES),
  mediaTypes: z.array(imageMediaType).min(1).max(APP_SURFACE_IMAGE_MEDIA_TYPES.length)
    .refine((types) => new Set(types).size === types.length, { message: "Duplicate image mediaType" })
    .meta({ uniqueItems: true }),
});
const imageSettings = imageLimits.extend({ maxImagesPerConversation: maxImagesPerConversation.optional() });
export function resolveImageLimits(images: z.infer<typeof imageSettings>, maxBodyBytes: number) {
  const count = images.maxImagesPerConversation ?? APP_SURFACE_DEFAULT_MAX_IMAGES_PER_CONVERSATION;
  return { ...images, maxImagesPerConversation: count, maxTurnBodyBytes: computeMaxTurnBodyBytes(images, maxBodyBytes),
    maxEncodedImageBytesPerConversation: count * maxEncodedLength(images.maxBytes) };
}
const exposedLimits = limits.pick({ maxBodyBytes: true, maxContextNoteBytes: true, maxToolCalls: true, turnTimeoutMs: true, questionTimeoutMs: true })
  .extend({ images: imageLimits.extend({
    maxTurnBodyBytes: positive.max(APP_SURFACE_MAX_IMAGE_TURN_BODY_BYTES), maxImagesPerConversation,
    maxEncodedImageBytesPerConversation: positive.max(APP_SURFACE_DEFAULT_MAX_IMAGES_PER_CONVERSATION * maxEncodedLength(APP_SURFACE_MAX_IMAGE_BYTES)),
  }).optional() });
const capabilities = z.strictObject({
  agent: z.boolean(), images: z.boolean(), questions: z.boolean(), toolCallbacks: z.boolean(),
  stop: z.boolean(), resume: z.boolean(), corpus: z.boolean(),
});

const appDefinitionSchema = z.strictObject({
  appId: id, name: id, definitionVersion, sourceHash, kind: z.literal("claude"), model: id, effort: id, systemPrompt: z.string(),
  tools: z.array(z.strictObject({ name: id, description: z.string(), inputSchema: jsonObject, terminal: z.boolean().optional() })),
  corpusGrants: z.array(z.strictObject({ sectionId: id, access: z.literal("read") })), limits,
  images: imageSettings.optional(),
});
const appUserIdSchema = z.string().min(1).max(128).regex(/^[\x21-\x7E]{1,128}$(?![\s\S])/u);
const appCapabilitiesSchema = z.strictObject({
  contractVersion: z.literal(APP_SURFACE_CONTRACT_VERSION), appId: id, definitionVersion, sourceHash, capabilities, limits: exposedLimits,
}).refine((value) => value.capabilities.images === (value.limits.images !== undefined), {
  path: ["limits", "images"], message: "Image limits must match the images capability",
}).meta({
  if: { properties: { capabilities: { properties: { images: { const: true } } } } },
  then: { properties: { limits: { required: ["images"] } } },
  else: { properties: { limits: { not: { required: ["images"] } } } },
});
const createConversationRequestSchema = z.strictObject({
  expectedDefinitionVersion: definitionVersion.optional(), contextNote: contextNote.optional(), metadata: jsonObject.optional(),
});
const conversationSchema = z.strictObject({
  conversationId: id, appId: id, definitionVersion, sourceHash, workerNodeId: id,
  createdAt: z.iso.datetime(), updatedAt: z.iso.datetime(), metadata: jsonObject.optional(),
  activeTurnId: id.nullable(),
  lastTurn: z.strictObject({ turnId: id, status: z.enum(["running", "completed", "tool_ended_turn", "stopped", "failed"]), finishedAt: z.iso.datetime().nullable() }).nullable(),
});
const conversationListSchema = z.strictObject({ conversations: z.array(conversationSchema) });
const deleteConversationResponseSchema = z.strictObject({ deleted: z.literal(true), conversationId: id, purgeStatus: z.enum(["purged", "purge_pending"]) });
const turnImageSchema = z.strictObject({
  mediaType: imageMediaType,
  data: z.string().min(4).max(maxEncodedLength(APP_SURFACE_MAX_IMAGE_BYTES))
    .meta({ contentEncoding: "base64", "x-max-decoded-bytes": APP_SURFACE_MAX_IMAGE_BYTES,
      pattern: String.raw`^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/][AQgw]==|[A-Za-z0-9+/]{2}[AEIMQUYcgkosw048]=)?$(?![\s\S])` }),
}).superRefine((value, context) => {
  const image = inspectEncodedPromptImage(value.data, APP_SURFACE_MAX_IMAGE_BYTES);
  if (!image.ok || value.mediaType !== `image/${image.imageType}`) {
    context.addIssue({ code: "custom", path: ["data"], message: "Invalid image data for the declared media type" });
  }
}).meta({ allOf: [
  { if: { properties: { mediaType: { const: "image/jpeg" } } }, then: { properties: { data: { pattern: "^/9j/" } } } },
  { if: { properties: { mediaType: { const: "image/png" } } }, then: { properties: { data: { pattern: "^iVBORw0KGg[opqr]" } } } },
] });
const createTurnRequestSchema = z.strictObject({
  clientMessageId: id, text: z.string(), contextNote: contextNote.optional(), expectedDefinitionVersion: definitionVersion.optional(),
  images: z.array(turnImageSchema).min(1).max(APP_SURFACE_MAX_IMAGES_PER_TURN).optional(),
});
const createTurnResponseSchema = z.strictObject({ turnId: id, conversationId: id, idempotent: z.boolean() });
const appSurfaceStreamErrorCodeSchema = z.enum([
  "key_revoked", "worker_node_offline", "claude_route_unavailable", "grant_narrowed", "turn_timeout", "internal_error",
]);
const appSurfaceEventSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("status"), state: z.enum(["working", "waiting_for_tool", "waiting_for_question", "stopping"]) }),
  z.strictObject({ type: z.literal("text_delta"), turnId: id, delta: z.string() }),
  z.strictObject({ type: z.literal("tool_call"), turnId: id, callId: id, name: id, args: json, expiresAt: z.iso.datetime() }),
  z.strictObject({ type: z.literal("question"), turnId: id, questionId: id, prompt: z.string(), mode: z.enum(["single", "multi"]),
    options: z.array(z.strictObject({ id, label: z.string(), description: z.string().optional() })), allowFreeText: z.boolean(), expiresAt: z.iso.datetime() }),
  z.strictObject({ type: z.literal("card"), turnId: id, cardType: id, cardVersion: positive, payload: json, proposalId: id.optional(), costsMoney: z.boolean().optional() }),
  z.strictObject({ type: z.literal("turn_done"), turnId: id, reason: z.enum(["completed", "tool_ended_turn", "stopped", "failed"]) }),
  z.strictObject({ type: z.literal("error"), turnId: id.optional(), code: appSurfaceStreamErrorCodeSchema, message: z.string() }),
]);
const appEventEnvelopeSchema = z.strictObject({
  eventId: positive, conversationId: id, turnId: id.optional(), createdAt: z.iso.datetime(), event: appSurfaceEventSchema,
});
const eventsRequestSchema = z.strictObject({ afterEventId: z.number().int().nonnegative().optional() });
const eventsResponseSchema = z.strictObject({ events: z.array(appEventEnvelopeSchema) });
const toolResultRequestSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), result: json, endTurn: z.boolean().optional() }),
  z.strictObject({ ok: z.literal(false), error: z.string(), endTurn: z.boolean().optional() }),
]);
const toolResultResponseSchema = z.strictObject({ accepted: z.literal(true), idempotent: z.boolean().optional(), endedTurn: z.boolean().optional() });
const questionAnswerRequestSchema = z.union([
  z.strictObject({ selectedIds: z.array(id).min(1) }), z.strictObject({ freeText: z.string().min(1) }),
]);
const questionAnswerResponseSchema = z.strictObject({ accepted: z.literal(true), idempotent: z.boolean().optional() });
const stopResponseSchema = z.strictObject({ stopped: z.literal(true) });
const corpusSearchRequestSchema = z.strictObject({ query: codePointBounded(512), pathPrefix: z.string().optional(), limit: positive.optional() });
const corpusDocRequestSchema = z.strictObject({ path: id });
const corpusListRequestSchema = z.strictObject({ pathPrefix: z.string().optional(), limit: positive.optional() });
const corpusDocument = z.strictObject({ path: id, h1: z.string().nullable(), mtimeMs: z.number() });
const corpusSearchResponseSchema = z.strictObject({
  hits: z.array(corpusDocument.extend({ matchedIn: z.array(z.enum(["filename", "title", "body"])), snippet: z.string().nullable() })),
  searchMode: z.enum(["hybrid", "keyword-only"]),
});
const corpusDocResponseSchema = corpusDocument.extend({ content: z.string(), redactions: z.number().int().nonnegative(), sha256: z.string().optional() });
const corpusListResponseSchema = z.strictObject({ docs: z.array(corpusDocument) });
const appHttpErrorCodeSchema = z.enum(Object.keys(APP_SURFACE_HTTP_ERRORS) as [keyof typeof APP_SURFACE_HTTP_ERRORS, ...(keyof typeof APP_SURFACE_HTTP_ERRORS)[]]);
const appHttpErrorSchema = z.strictObject({ error: z.strictObject({ code: appHttpErrorCodeSchema, message: z.string() }) });

export const APP_SURFACE_SCHEMAS = {
  appDefinition: appDefinitionSchema, appUserId: appUserIdSchema,
  capabilities: appCapabilitiesSchema, createConversationRequest: createConversationRequestSchema, conversation: conversationSchema,
  conversationList: conversationListSchema, deleteConversationResponse: deleteConversationResponseSchema,
  createTurnRequest: createTurnRequestSchema, createTurnResponse: createTurnResponseSchema, event: appSurfaceEventSchema,
  eventEnvelope: appEventEnvelopeSchema, eventsRequest: eventsRequestSchema, eventsResponse: eventsResponseSchema,
  toolResultRequest: toolResultRequestSchema, toolResultResponse: toolResultResponseSchema,
  questionAnswerRequest: questionAnswerRequestSchema, questionAnswerResponse: questionAnswerResponseSchema,
  stopResponse: stopResponseSchema, corpusSearchRequest: corpusSearchRequestSchema, corpusDocRequest: corpusDocRequestSchema,
  corpusListRequest: corpusListRequestSchema, corpusSearchResponse: corpusSearchResponseSchema,
  corpusDocResponse: corpusDocResponseSchema, corpusListResponse: corpusListResponseSchema, httpError: appHttpErrorSchema,
} as const;
export function buildAppSurfaceJsonSchemas() {
  return Object.fromEntries(Object.entries(APP_SURFACE_SCHEMAS).map(([name, schema]) => [name, z.toJSONSchema(schema, { unrepresentable: "any" })]));
}
