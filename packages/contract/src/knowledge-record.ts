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

const corpusSlug = z.string().max(256).regex(/^[a-z0-9][a-z0-9-]*$/u);

const topicIdentity = {
  topic_id: knowledgeId.optional().describe("The topic ID returned by an earlier write."),
  corpus_slug: corpusSlug.nullable().optional(),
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

// The levels each quiz event can record.
export const QUIZ_LEVELS = {
  "answered-question": ["new", "encountered"],
  "prompted-elaboration": ["encountered", "follows"],
} as const;

export const isQuizEvent = (event: string): event is keyof typeof QUIZ_LEVELS => Object.hasOwn(QUIZ_LEVELS, event);

const quizEvidence = z.strictObject({
  question: text,
  answer: text,
  reason: text.describe("The reason for the level."),
});

// Both forms fail a union, so the missing parts must be named here.
function missingQuizParts({input}: {input?: unknown}): string | undefined {
  if (typeof input !== "object" || input === null) return undefined;
  const missing = Object.keys(quizEvidence.shape)
    .filter(part => !text.safeParse((input as Record<string, unknown>)[part]).success);
  return missing.length === 0 ? undefined : `A quiz answer needs its ${missing.join(", ")}.`;
}

const statement = z.strictObject({
  subject: z.discriminatedUnion("kind", [
    z.strictObject({kind: z.literal("topic"), topic}),
    z.strictObject({kind: z.literal("term-in-topic"), topic, written_form: text}),
  ]),
  event: z.enum(["attested", "level-lowered", "answered-question", "prompted-elaboration"]),
  level: z.enum(["new", "encountered", "follows", "fluent"]),
  evidence: z.union([text, quizEvidence], {error: missingQuizParts})
    .describe("The operator's words. For a quiz answer, the question, the answer and the reason for the level."),
  axis: z.literal("follow").optional().describe("The host stamps the follow axis."),
  date: z.iso.date().optional().describe("The host stamps the current UTC date."),
  context: z.strictObject({
    kind: z.enum(["conversation-session", "calibration-run"]).describe("calibration-run for a quiz answer only."),
    reference: z.string().max(1024).regex(new RegExp(`^(?:${SUPPORTED_AGENT_KINDS.join("|")}):[^\\s:]+$`, "u"))
      .describe("The issuing harness and its existing session ID, for example codex:<session-id>."),
  }),
});

export const knowledgeStatementSchema = statement
  .refine(({event, subject}) => event === "level-lowered" || subject.kind === "topic", {
    message: "A term in a topic is accepted for a lowering.",
  }).refine(({event, level}) => event !== "level-lowered" || level !== "fluent", {
    path: ["level"], message: "A lowering cannot set the top level, fluent.",
  }).superRefine(({event, level, evidence, context}, refinement) => {
    const quiz = isQuizEvent(event);
    const refuse = (path: string, message: string) => refinement.addIssue({code: "custom", path: [path], message});
    if (quiz !== (context.kind === "calibration-run")) {
      refuse("context", quiz ? "A quiz answer is accepted only in a calibration-run context."
        : "An attestation or lowering is accepted only in a conversation-session context.");
    }
    if (quiz === (typeof evidence === "string")) {
      refuse("evidence", quiz ? "A quiz answer needs its question, answer, reason."
        : "An attestation or lowering takes the operator's words as one string.");
    }
    if (isQuizEvent(event) && !(QUIZ_LEVELS[event] as readonly string[]).includes(level)) {
      refuse("level", `${event} records ${QUIZ_LEVELS[event].join(" or ")}.`);
    }
  });

const operationId = z.string().regex(new RegExp(CORPUS_OPERATION_ID_PATTERN, "u")).optional()
  .describe("Use a fresh operation ID when re-submitting a statement.");

export const knowledgeRecordInputSchema = knowledgeStatementSchema.safeExtend({operation_id: operationId});

const naming = z.strictObject({
  name: text,
  operator_confirmed: z.literal(true).describe("True only if the operator confirmed this name for this subject."),
  topic_id: knowledgeId.optional().describe("Adds the name to this topic. A name cannot be removed."),
  new_topic_confirmed: z.literal(true).optional().describe("Creates a topic; the operator confirmed it is new."),
  corpus_slug: corpusSlug.optional().describe("For a new topic only."),
  surface_forms: z.array(text).max(32).optional().describe("Other names, for a new topic only."),
});

export const knowledgeNamingSchema = naming
  .refine(({topic_id, new_topic_confirmed}) => (topic_id === undefined) !== (new_topic_confirmed === undefined), {
    message: "Supply exactly one of topic_id or new_topic_confirmed.",
  }).refine(({topic_id, corpus_slug, surface_forms}) =>
    topic_id === undefined || corpus_slug === undefined && surface_forms === undefined, {
    message: "A corpus slug and other names are accepted for a new topic only.",
  });

export const knowledgeNameTopicInputSchema = knowledgeNamingSchema.safeExtend({operation_id: operationId});

/** Both knowledge writes cross the relay as one kind; a naming is the one without an event. */
export const knowledgeWriteSchema = z.union([knowledgeStatementSchema, knowledgeNamingSchema]);

export const isTopicNaming = (write: KnowledgeWrite): write is KnowledgeNaming => !("event" in write);

export const isQuizWrite = (write: KnowledgeWrite) => !isTopicNaming(write) && isQuizEvent(write.event);

export const knowledgeNameReceiptSchema = z.strictObject({
  topicId: knowledgeId,
  alreadyRecorded: z.boolean(),
});

export type KnowledgeNaming = z.infer<typeof knowledgeNamingSchema>;
export type KnowledgeNameTopicInput = z.infer<typeof knowledgeNameTopicInputSchema>;
export type KnowledgeWrite = z.infer<typeof knowledgeWriteSchema>;
export type KnowledgeNameReceipt = z.infer<typeof knowledgeNameReceiptSchema>;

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
