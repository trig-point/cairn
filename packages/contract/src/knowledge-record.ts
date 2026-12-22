import { z } from "zod";
import { SUPPORTED_AGENT_KINDS } from "./agent-kinds.ts";
import { CORPUS_OPERATION_ID_PATTERN } from "./corpus-operation-id.ts";

export const KNOWLEDGE_RECORD_TEXT_BYTES = 16 * 1024;
export const KNOWLEDGE_RECORD_UPGRADE_REQUIRED = "knowledge-record-upgrade-required";
export const KNOWLEDGE_READ_UPGRADE_REQUIRED = "knowledge-read-upgrade-required";
export const KNOWLEDGE_RESUBMIT = "Re-submit the same statement with a new operation_id.";

const text = z.string().max(KNOWLEDGE_RECORD_TEXT_BYTES).refine(value => value.trim().length > 0);
const knowledgeId = z.uuid().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu);
const identified = (value: {topic_id?: string | undefined; corpus_slug?: string | null | undefined; name?: string | undefined}) =>
  value.topic_id !== undefined || value.corpus_slug != null || value.name !== undefined;
const UNIDENTIFIED = {message: "Supply a topic ID, corpus slug, or name."};

const topicIdentity = {
  topic_id: knowledgeId.optional().describe("The topic ID returned by an earlier write."),
  corpus_slug: z.string().max(256).regex(/^[a-z0-9][a-z0-9-]*$/u).nullable().optional(),
  name: text.optional(),
};

const topic = z.strictObject({
  ...topicIdentity,
  surface_forms: z.array(text).max(32).optional(),
  new_topic_confirmed: z.boolean().optional().describe("True only if the operator also confirmed creating the topic."),
}).refine(identified, UNIDENTIFIED);

export const knowledgeReadInputSchema = z.strictObject({
  topic: z.strictObject(topicIdentity).refine(identified, UNIDENTIFIED),
  written_form: text.optional().describe("A term as written in that topic."),
  list_topics: z.boolean().optional()
    .describe("True also returns the log's topics by name, the terms the name matches and the names of matched topics."),
});

export type KnowledgeReadInput = z.infer<typeof knowledgeReadInputSchema>;

const statement = z.strictObject({
  subject: z.discriminatedUnion("kind", [
    z.strictObject({kind: z.literal("topic"), topic}),
    z.strictObject({kind: z.literal("term-in-topic"), topic, written_form: text}),
  ]),
  event: z.enum(["attested", "level-lowered"]),
  level: z.enum(["new", "encountered", "follows", "fluent"]),
  evidence: text.describe("The operator's words."),
  axis: z.literal("follow").optional().describe("The host stamps the follow axis."),
  date: z.iso.date().optional().describe("The host stamps the current UTC date."),
  context: z.strictObject({
    kind: z.literal("conversation-session"),
    reference: z.string().max(1024).regex(new RegExp(`^(?:${SUPPORTED_AGENT_KINDS.join("|")}):[^\\s:]+$`, "u"))
      .describe("The issuing harness and its existing session ID, for example codex:<session-id>."),
  }),
});

export const knowledgeStatementSchema = statement
  .refine(({event, subject}) => event === "level-lowered" || subject.kind === "topic", {
    message: "A term in a topic is accepted for a lowering.",
  }).refine(({event, level}) => event !== "level-lowered" || level !== "fluent", {
    path: ["level"], message: "A lowering cannot set the top level, fluent.",
  });

export const knowledgeRecordInputSchema = knowledgeStatementSchema.safeExtend({
  operation_id: z.string().regex(new RegExp(CORPUS_OPERATION_ID_PATTERN, "u")).optional()
    .describe("Use a fresh operation ID when re-submitting a statement."),
});

export const knowledgeRecordReceiptSchema = z.strictObject({
  topicId: knowledgeId,
  sourceId: knowledgeId,
  calibration: z.enum(["exited", "calibrated", "uncalibrated"]),
  alreadyRecorded: z.boolean(),
});

export type KnowledgeRecordInput = z.infer<typeof knowledgeRecordInputSchema>;
export type KnowledgeStatement = z.infer<typeof knowledgeStatementSchema>;
export type KnowledgeRecordReceipt = z.infer<typeof knowledgeRecordReceiptSchema>;

export const knowledgeRecordRefusalSchema = z.object({
  code: z.string().regex(/^[a-z][a-z-]*$/u),
  message: z.string().min(1),
  topicId: knowledgeId.optional(),
});

export type KnowledgeRecordRefusal = z.infer<typeof knowledgeRecordRefusalSchema>;
