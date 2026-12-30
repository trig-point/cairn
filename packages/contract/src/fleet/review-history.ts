import { z as zod } from "zod";
import { judgePreflightInput, judgeTerminalReceipt, reviewJudgeRoundResult, subscriptionTerminalReceipt } from "../judge-history.ts";
import { backfillMode, isJudgeCredentialReference, judgeRoundInput, type MergeReviewsInput, type RepositoryLinkInput, type ReviewsInput } from "../review-tool-input.ts";
import { isGatewayKeyNodeId } from "./gateway-keys.ts";

export const REVIEW_HISTORY_PROTOCOL_VERSION = 40;
export const MAX_REVIEW_HISTORY_FRAME_BYTES = 4 * 1024 * 1024;
const REVIEW_HISTORY_LARGE_REPLY_VERSION = 48;
const maxReviewHistoryReplyBytes = 8 * 1024 * 1024;
export const REVIEW_HISTORY_SERVE_OVERHEAD = '"largeReply":true,'.length;
const MAX_REVIEW_HISTORY_JSON_DEPTH = 32;

const readTools = [
  "review_query",
  "review_recurrence_query",
  "review_recurrence_report",
  "review_disposition_query",
  "review_disposition_family_labels",
  "review_scorecard",
  "review_scorecard_markdown",
  "review_scorecard_verify",
  "review_report",
  "review_run_read",
  "review_repair_start",
  "review_risk_read",
] as const;
const writeTools = ["review_record", "review_disposition_record", "approach_record", "review_run_record", "review_findings_record", "review_repair_record", "review_set_up_record", "review_risk_wrong", "review_no_panel_record"] as const;
const judgeReads = ["judge.runs", "judge.routing-counts"] as const;
const judgeTransitions = ["judge.fail", "judge.skip", "judge.complete"] as const;

export const REVIEW_HISTORY_MCP_TOOLS = [...readTools, ...writeTools, "review_backfill", "review_judge_round"] as const;

export function reviewHistoryToolRoute(tool: string): "history" | "execution-node" | "unknown-review-tool" | "existing" {
  if (tool === "review_judge_round") return "execution-node";
  if (REVIEW_HISTORY_MCP_TOOLS.some((reviewTool) => reviewTool === tool)) return "history";
  return tool.startsWith("review_") ? "unknown-review-tool" : "existing";
}

const idSchema = zod.string().min(1).max(128);
const localJudgeFields = {
  name: zod.literal("review_judge_round"), invocationId: idSchema, arguments: judgeRoundInput, readReceipt: zod.literal(true).optional(),
};
const localJudgeRequest = zod.union([
  zod.strictObject({ ...localJudgeFields, credentialRef: zod.string().refine(isJudgeCredentialReference).optional(), subscription: zod.never().optional() }),
  zod.strictObject({ ...localJudgeFields, subscription: zod.literal(1), credentialRef: zod.never().optional() }),
]);
const recordedJudgeFields = { model: zod.string().min(1).max(256), effort: zod.string().min(1).max(64) };
/** The judge that scored a round. A replay names only model and effort; otherwise the paying pool and route come together. */
const localJudgeTier = zod.union([
  zod.strictObject({ ...recordedJudgeFields, pool: zod.enum(["dollars", "gateway-budget", "claude-cap", "codex-cap"]),
    route: zod.enum(["direct", "openrouter", "gateway", "subscription"]) }),
  zod.strictObject(recordedJudgeFields),
]);
const localJudgeReply = zod.discriminatedUnion("kind", [
  zod.strictObject({ kind: zod.literal("judge"), invocationId: idSchema, result: reviewJudgeRoundResult,
    receipt: zod.union([subscriptionTerminalReceipt, judgeTerminalReceipt]).optional(), tier: localJudgeTier.optional(),
    /** Set when a paid retry is answered from the run its operation ID already settled, which has no terminal receipt to send. */
    replayed: zod.literal(true).optional() }),
  zod.strictObject({ kind: zod.literal("judge-unavailable"), invocationId: idSchema, reason: zod.enum([
    "busy", "conflict", "control-unavailable", "deadline", "stopped", "runner-failed", "reply-too-large", "replay-capacity", "in-doubt",
    "round-too-large", "not-enrolled", "credential-unavailable",
  ]) }),
]);
export const MAX_LOCAL_JUDGE_REQUEST_BYTES = MAX_REVIEW_HISTORY_FRAME_BYTES + ',"invocationId":""'.length + 36;
export const MAX_LOCAL_JUDGE_REPLY_BYTES = maxReviewHistoryReplyBytes + 1024;
export type LocalReviewJudgeRequest = zod.infer<typeof localJudgeRequest>;
export type LocalReviewJudgeReply = zod.infer<typeof localJudgeReply>;
export type LocalReviewJudgeTier = zod.infer<typeof localJudgeTier>;
const roundKeySchema = zod.string().min(1);
const nodeIdSchema = zod.string().refine(isGatewayKeyNodeId);
const jsonObject = zod.record(zod.string(), zod.json());
const optionalOperationId = idSchema.optional();
const judgeReadName = zod.enum(judgeReads);

const operationSchema = zod.discriminatedUnion("name", [
  zod.strictObject({ name: zod.enum(readTools), arguments: jsonObject }),
  zod.strictObject({ name: zod.enum(writeTools), arguments: jsonObject, operationId: idSchema }),
  zod.strictObject({ name: zod.literal("review_backfill"), arguments: jsonObject, operationId: optionalOperationId }).superRefine((call, context) => {
    const mode = backfillMode(call.arguments);
    if ((mode === "apply" || mode === "reactivate") !== (call.operationId !== undefined)) {
      context.addIssue({ code: "custom", path: ["operationId"], message: "Operation ID is required only for history mutations" });
    }
  }),
  zod.strictObject({ name: judgeReadName, arguments: zod.strictObject({ roundKey: roundKeySchema }) }),
  zod.strictObject({ name: zod.literal("judge.preflight"), arguments: judgePreflightInput }),
  zod.strictObject({ name: zod.literal("judge.claim"), arguments: zod.strictObject({ roundKey: roundKeySchema, judgeRunId: idSchema, details: jsonObject }), operationId: idSchema }),
  zod.strictObject({ name: zod.enum(judgeTransitions), arguments: zod.strictObject({ judgeRunId: idSchema, details: jsonObject }), operationId: idSchema }),
]);

/** The host's own read. Only the frame the sidecar sends to the data host allows it, so no connector or command can ask for it. */
const HOST_REVIEWS = "host_reviews";
const HOST_MERGE_REVIEWS = "host_merge_reviews";
const HOST_REVIEWED_REPOSITORIES = "host_reviewed_repositories";
/** The host's write of a rename it has checked with GitHub, held to the host the same way. */
const HOST_REPOSITORY_LINK = "host_repository_link";
const hostOnlyNames = zod.enum([HOST_REVIEWS, HOST_MERGE_REVIEWS, HOST_REVIEWED_REPOSITORIES, HOST_REPOSITORY_LINK]);
const serveOperationSchema = zod.union([operationSchema, zod.strictObject({ name: hostOnlyNames, arguments: jsonObject })]);

const reviewRequestSchema = zod.union([
  operationSchema,
  zod.strictObject({ name: zod.literal("review_judge_round"), arguments: jsonObject, operationId: optionalOperationId }),
]);

const operationNameSchema = zod.enum([...readTools, ...writeTools, "review_backfill", ...judgeReads, "judge.claim", "judge.preflight", ...judgeTransitions]);

const toolResultSchema = zod.object({
  content: zod.array(zod.object({ type: zod.string() }).catchall(zod.json())),
  structuredContent: jsonObject.optional(),
  isError: zod.boolean().optional(),
  _meta: jsonObject.optional(),
}).catchall(zod.json());

const resultSchema = zod.discriminatedUnion("outcome", [
  zod.strictObject({ outcome: zod.literal("tool-result"), result: toolResultSchema }),
  zod.strictObject({ outcome: zod.literal("judge-result"), result: zod.json() }),
  zod.strictObject({ outcome: zod.literal("denied"), reason: zod.enum(["caller-not-admitted", "wrong-data-host", "operation-denied"]) }),
  zod.strictObject({ outcome: zod.literal("unavailable"), reason: zod.enum(["not-configured", "unsupported-version", "data-host-unavailable", "request-too-large", "reply-too-large"]) }),
  zod.strictObject({ outcome: zod.literal("delivery-unconfirmed") }),
]);

export type ReviewHistoryResult = zod.infer<typeof resultSchema>;
type ReviewHistoryRouteRefusal = Extract<ReviewHistoryResult, { outcome: "denied" | "unavailable" }>;

const requestFields = { requestId: idSchema, dataHostNodeId: nodeIdSchema, operation: operationSchema };
const replyFields = { requestId: idSchema, name: operationNameSchema, operationId: optionalOperationId, result: resultSchema };
const REQUEST_TYPE = "connector.review-history.request";
const requestSchema = zod.strictObject({ type: zod.literal(REQUEST_TYPE), ...requestFields });

/** What the host asks of the review store for itself. */
export type HostReviewOperation =
  | Readonly<{ name: "review_report"; arguments: { date: string } }>
  | Readonly<{ name: typeof HOST_REVIEWS; arguments: ReviewsInput }>
  | Readonly<{ name: typeof HOST_MERGE_REVIEWS; arguments: MergeReviewsInput }>
  | Readonly<{ name: typeof HOST_REVIEWED_REPOSITORIES; arguments: Record<string, never> }>
  | Readonly<{ name: typeof HOST_REPOSITORY_LINK; arguments: RepositoryLinkInput }>;

/** The host's own request, in the shape a connector sends. */
export function hostReviewRequest(requestId: string, dataHostNodeId: string, operation: HostReviewOperation) {
  return { type: REQUEST_TYPE, requestId, dataHostNodeId, operation } as const;
}
const serveSchema = zod.strictObject({ type: zod.literal("connector.review-history.serve"), ...requestFields, operation: serveOperationSchema, callerNodeId: nodeIdSchema,
  judgeWriter: zod.literal(true).optional(),
  largeReply: zod.literal(true).optional() });
const replySchema = zod.strictObject({ type: zod.literal("connector.review-history.reply"), ...replyFields });
const dataReplySchema = zod.strictObject({ type: zod.literal("connector.review-history.serve.reply"), ...replyFields,
  name: zod.union([operationNameSchema, hostOnlyNames]) });
const fromConnectorSchema = zod.discriminatedUnion("type", [requestSchema, dataReplySchema]);
const fromSidecarSchema = zod.discriminatedUnion("type", [serveSchema, replySchema]);

export type ReviewHistoryRequest = zod.infer<typeof requestSchema>;
export type ReviewHistoryOperation = ReviewHistoryRequest["operation"];
/** What a data host is asked to serve: a connector's operation or the host's own read. */
export type ReviewHistoryServeOperation = zod.infer<typeof serveOperationSchema>;
export function reviewHistoryOperationId(operation: ReviewHistoryServeOperation): string | undefined {
  return "operationId" in operation ? operation.operationId : undefined;
}

export function requiresJudgeWriter(operation: ReviewHistoryServeOperation): boolean {
  return operation.name === "judge.preflight" ||
    operation.name === "judge.claim" ||
    judgeTransitions.some(name => name === operation.name);
}

export type ReviewHistoryReply = zod.infer<typeof replySchema>;
export type ReviewHistoryServe = zod.infer<typeof serveSchema>;
export type ReviewHistoryServeReply = zod.infer<typeof dataReplySchema>;
type ReviewHistoryConnectorFrame = zod.infer<typeof fromConnectorSchema>;
type ReviewHistorySidecarFrame = zod.infer<typeof fromSidecarSchema>;

function hasBoundedDepth(value: unknown, depth = 0): boolean {
  if (depth > MAX_REVIEW_HISTORY_JSON_DEPTH) return false;
  if (value === null || typeof value !== "object") return true;
  return Object.values(value).every((child: unknown) => hasBoundedDepth(child, depth + 1));
}

function parseReviewHistoryFrame<Frame>(
  text: string, schema: zod.ZodType<Frame>, limit: number, bytes?: number,
): Frame | undefined {
  if (text.length > limit || (bytes ?? new TextEncoder().encode(text).byteLength) > limit) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!hasBoundedDepth(raw)) return undefined;
  const parsed = schema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

export function parseReviewHistoryConnectorFrame(text: string, replyId?: string): ReviewHistoryConnectorFrame | undefined {
  const frame = parseReviewHistoryFrame(text, fromConnectorSchema, reviewHistoryReplyLimit(replyId !== undefined));
  if (replyId === undefined) return frame;
  return frame?.type === "connector.review-history.serve.reply" && frame.requestId === replyId ? frame : undefined;
}

export function parseReviewHistorySidecarFrame(text: string, replyId?: string): ReviewHistorySidecarFrame | undefined {
  const limit = reviewHistoryReplyLimit(replyId !== undefined);
  const bytes = new TextEncoder().encode(text).byteLength;
  const frame = parseReviewHistoryFrame(text, fromSidecarSchema,
    limit + (replyId === undefined ? REVIEW_HISTORY_SERVE_OVERHEAD : 0), bytes);
  if (replyId === undefined) {
    return bytes <= limit || (frame?.type === "connector.review-history.serve" && frame.largeReply === true) ? frame : undefined;
  }
  return frame?.type === "connector.review-history.reply" && frame.requestId === replyId ? frame : undefined;
}

export function reviewHistoryReplyLimit(largeReply: boolean): number {
  return largeReply ? maxReviewHistoryReplyBytes : MAX_REVIEW_HISTORY_FRAME_BYTES;
}

type ReviewHistoryFrame = ReviewHistoryConnectorFrame | ReviewHistorySidecarFrame;

function serializeReviewHistoryFrame(frame: ReviewHistoryFrame): string | undefined {
  if (!hasBoundedDepth(frame)) return undefined;
  const fromConnector = frame.type === "connector.review-history.request" || frame.type === "connector.review-history.serve.reply";
  const parsed = (fromConnector ? fromConnectorSchema : fromSidecarSchema).safeParse(frame);
  if (!parsed.success) return undefined;
  return JSON.stringify(parsed.data);
}

export function encodeReviewHistoryFrame(frame: ReviewHistoryFrame): string | undefined {
  const text = serializeReviewHistoryFrame(frame);
  const overhead = frame.type === "connector.review-history.serve" && frame.largeReply === true ? REVIEW_HISTORY_SERVE_OVERHEAD : 0;
  return text !== undefined && new TextEncoder().encode(text).byteLength <= MAX_REVIEW_HISTORY_FRAME_BYTES + overhead ? text : undefined;
}

export function encodeReviewHistoryReply(
  frame: ReviewHistoryReply | ReviewHistoryServeReply, largeReply: boolean,
): { text: string; replyId?: string } | undefined {
  const text = serializeReviewHistoryFrame(frame);
  const bytes = text === undefined ? 0 : new TextEncoder().encode(text).byteLength;
  if (text !== undefined && bytes <= reviewHistoryReplyLimit(largeReply)) {
    return bytes > MAX_REVIEW_HISTORY_FRAME_BYTES ? { text, replyId: frame.requestId } : { text };
  }
  const result: ReviewHistoryResult = text !== undefined && largeReply && frame.operationId === undefined
    ? { outcome: "unavailable", reason: "reply-too-large" }
    : reviewHistoryDeliveryFailure(true);
  const fallback = encodeReviewHistoryFrame({ ...frame, result });
  return fallback === undefined ? undefined : { text: fallback };
}

export interface ReviewHistoryLeg {
  readonly nodeId: string;
  readonly role: "control" | "session";
  readonly current: boolean;
  readonly protocolVersion: number;
  readonly judgeHistory?: "request" | "serve" | undefined;
}

function supportsReviewHistory(leg: ReviewHistoryLeg | undefined): leg is ReviewHistoryLeg {
  return leg?.current === true && leg.role === "control" && leg.protocolVersion >= REVIEW_HISTORY_PROTOCOL_VERSION;
}

export function authorizeReviewHistoryServe(
  frame: ReviewHistoryServe,
  localNodeId: string,
  configuredDataHost: string | undefined,
  authenticatedSidecar: Pick<ReviewHistoryLeg, "role" | "current" | "protocolVersion" | "judgeHistory"> | undefined,
): ReviewHistoryRouteRefusal | undefined {
  if (authenticatedSidecar?.current !== true || authenticatedSidecar.role !== "control") {
    return { outcome: "denied", reason: "caller-not-admitted" };
  }
  if (authenticatedSidecar.protocolVersion < REVIEW_HISTORY_PROTOCOL_VERSION) {
    return { outcome: "unavailable", reason: "unsupported-version" };
  }
  if (configuredDataHost === undefined) return { outcome: "unavailable", reason: "not-configured" };
  if (frame.dataHostNodeId !== localNodeId || configuredDataHost !== localNodeId) {
    return { outcome: "denied", reason: "wrong-data-host" };
  }
  if (requiresJudgeWriter(frame.operation) && (frame.judgeWriter !== true || authenticatedSidecar.judgeHistory !== "serve" ||
      frame.callerNodeId === localNodeId)) {
    return { outcome: "denied", reason: "operation-denied" };
  }
  return undefined;
}

export type ReviewHistoryRelay = Readonly<{
  outcome: "forward";
  requester: ReviewHistoryLeg;
  dataHost: ReviewHistoryLeg;
  requestId: string;
  frame: ReviewHistoryServe;
  text: string;
}>;

export function prepareReviewHistoryRelay(
  request: Omit<ReviewHistoryRequest, "operation"> & { operation: ReviewHistoryServeOperation },
  forwardedRequestId: string,
  configuredDataHost: string | undefined,
  requester: ReviewHistoryLeg | undefined,
  dataHost: ReviewHistoryLeg | undefined,
): ReviewHistoryRelay | ReviewHistoryRouteRefusal {
  if (requester?.current !== true || requester.role !== "control" || !isGatewayKeyNodeId(requester.nodeId)) {
    return { outcome: "denied", reason: "caller-not-admitted" };
  }
  if (!supportsReviewHistory(requester)) return { outcome: "unavailable", reason: "unsupported-version" };
  if (configuredDataHost === undefined) return { outcome: "unavailable", reason: "not-configured" };
  if (request.dataHostNodeId !== configuredDataHost) return { outcome: "denied", reason: "wrong-data-host" };
  if (dataHost?.current !== true || dataHost.role !== "control" || dataHost.nodeId !== configuredDataHost) {
    return { outcome: "unavailable", reason: "data-host-unavailable" };
  }
  if (!supportsReviewHistory(dataHost)) return { outcome: "unavailable", reason: "unsupported-version" };
  const judgeWriter = requiresJudgeWriter(request.operation);
  if (judgeWriter && (requester.judgeHistory !== "request" || dataHost.judgeHistory !== "serve")) {
    return { outcome: "denied", reason: "operation-denied" };
  }
  const frame: ReviewHistoryServe = {
    type: "connector.review-history.serve",
    requestId: forwardedRequestId, dataHostNodeId: configuredDataHost,
    callerNodeId: requester.nodeId, operation: request.operation,
    ...(judgeWriter ? { judgeWriter: true as const } : {}),
    ...(requester.protocolVersion >= REVIEW_HISTORY_LARGE_REPLY_VERSION &&
      dataHost.protocolVersion >= REVIEW_HISTORY_LARGE_REPLY_VERSION ? { largeReply: true } : {}),
  };
  const text = encodeReviewHistoryFrame(frame);
  if (text === undefined) return { outcome: "unavailable", reason: "request-too-large" };
  return { outcome: "forward", requester, dataHost, requestId: request.requestId, frame, text };
}

export function acceptReviewHistoryReply(
  relay: ReviewHistoryRelay,
  arrivingLeg: ReviewHistoryLeg,
  frame: ReviewHistoryServeReply,
): ReviewHistoryResult | undefined {
  const { operation } = relay.frame;
  const operationId = reviewHistoryOperationId(operation);
  if (arrivingLeg !== relay.dataHost || !supportsReviewHistory(arrivingLeg) || !supportsReviewHistory(relay.requester)
    || frame.requestId !== relay.frame.requestId || frame.name !== operation.name || frame.operationId !== operationId) {
    return undefined;
  }
  if (frame.result.outcome === "tool-result" && operation.name.startsWith("judge.")) return undefined;
  if (frame.result.outcome === "judge-result" && !operation.name.startsWith("judge.")) return undefined;
  if (frame.result.outcome === "unavailable" && frame.result.reason === "reply-too-large" &&
    (relay.frame.largeReply !== true || operationId !== undefined)) return undefined;
  return frame.result;
}

export function reviewHistoryDeliveryFailure(sent: boolean): ReviewHistoryResult {
  return sent ? { outcome: "delivery-unconfirmed" } : { outcome: "unavailable", reason: "data-host-unavailable" };
}

export function parseLocalReviewHistoryOperation(text: string): ReviewHistoryOperation | undefined {
  const operation = parseLocalReviewHistoryBody(text, operationSchema, MAX_REVIEW_HISTORY_FRAME_BYTES);
  return operation && (reviewHistoryToolRoute(operation.name) === "history" ||
    judgeReadName.safeParse(operation.name).success) ? operation : undefined;
}

export function parseReviewRequest(text: string) {
  const operation = parseLocalReviewHistoryBody(text, reviewRequestSchema, MAX_REVIEW_HISTORY_FRAME_BYTES);
  return operation && (operation.name === "review_judge_round" ||
    reviewHistoryToolRoute(operation.name) === "history") ? operation : undefined;
}

export function localReviewHistoryResultLimit(): number {
  return reviewHistoryReplyLimit(true);
}

export function parseLocalReviewHistoryResult(text: string): ReviewHistoryResult | undefined {
  return parseLocalReviewHistoryBody(text, resultSchema, localReviewHistoryResultLimit());
}

export function parseLocalReviewJudgeRequest(text: string): LocalReviewJudgeRequest | undefined {
  const request = parseLocalReviewHistoryBody(text, localJudgeRequest, MAX_LOCAL_JUDGE_REQUEST_BYTES);
  if (request === undefined) return undefined;
  const { roundKey, repoRoot, skip } = request.arguments;
  const { name, invocationId, credentialRef, subscription } = request;
  if (subscription === 1 && skip === true) return undefined;
  // Older peers can refuse an unknown field only if the request fits their frame.
  if (credentialRef !== undefined && (skip === true || Buffer.byteLength(text) > MAX_REVIEW_HISTORY_FRAME_BYTES)) {
    return undefined;
  }
  const fields = { name, invocationId, ...(request.readReceipt === true && { readReceipt: true as const }), arguments: { roundKey: roundKey.trim(), repoRoot: repoRoot.trim(), skip: skip ?? false } };
  return subscription === 1 ? { ...fields, subscription } : { ...fields, ...(credentialRef === undefined ? {} : { credentialRef }) };
}

export function parseLocalReviewJudgeReply(text: string): LocalReviewJudgeReply | undefined {
  return parseLocalReviewHistoryBody(text, localJudgeReply, MAX_LOCAL_JUDGE_REPLY_BYTES);
}

function parseLocalReviewHistoryBody<Body>(text: string, schema: zod.ZodType<Body>, limit: number): Body | undefined {
  if (text.length > limit || new TextEncoder().encode(text).byteLength > limit) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(text, (_key, value: unknown) => {
      if (typeof value === "number" && !Number.isFinite(value)) throw new Error("Invalid JSON number");
      return value;
    });
  } catch { return undefined; }
  if (!hasBoundedDepth(raw, 1)) return undefined;
  return schema.safeParse(raw).success ? raw as Body : undefined;
}
