import { z } from "zod";

export const CORPUS_READER_MCP_CLIENT_NAME = "cairn-corpus-reader";
/** Where the reader's tool results say how much memory its process holds, in bytes. */
export const CORPUS_READER_MEMORY_META_KEY = "cairn/reader-rss-bytes";

/**
 * Every tool the corpus MCP host registers (`registerCorpusTools` in @cairn/corpus-core). A lane
 * hides these on any other server that offers them, so one server answers for the corpus (12.8).
 */
export const CORPUS_MCP_TOOL_NAMES = [
  "aidb_backlinks",
  "aidb_conventions",
  "aidb_disposition_lookup",
  "aidb_find_duplicates",
  "aidb_get",
  "aidb_graph",
  "aidb_propose_topic",
  "aidb_recurrence",
  "aidb_search",
  "aidb_suggest_bridges",
  "aidb_suggest_labels",
  "aidb_topics",
  "aidb_update",
  "aidb_write",
  "cockpit_handoff",
  "create_handoff",
  "index_status",
  "knowledge_read",
  "knowledge_record",
  "knowledge_name_topic",
] as const;

/**
 * The corpus tools a member forwards to the host as reads. The write tools are `aidb_write`,
 * `aidb_update`, `aidb_propose_topic`, `create_handoff`, `knowledge_record` and `knowledge_name_topic`.
 * `cockpit_handoff` writes a local pickup file outside the corpus.
 */
export const CORPUS_READ_TOOL_NAMES = [
  "aidb_backlinks",
  "aidb_conventions",
  "aidb_disposition_lookup",
  "aidb_find_duplicates",
  "aidb_get",
  "aidb_graph",
  "aidb_recurrence",
  "aidb_search",
  "aidb_suggest_bridges",
  "aidb_suggest_labels",
  "aidb_topics",
  "index_status",
  "knowledge_read",
] as const satisfies readonly (typeof CORPUS_MCP_TOOL_NAMES)[number][];

export type CorpusReadToolName = (typeof CORPUS_READ_TOOL_NAMES)[number];

/** Reader-only internal reads carried on the read wire; never registered in agent tool lists. */
export const SUGGEST_TOPICS_INTERNAL_READ = "aidb_suggest_topics_for_content" as const;

export const CORPUS_INTERNAL_READ_TOOL_NAMES = [
  SUGGEST_TOPICS_INTERNAL_READ,
] as const;

export type CorpusInternalReadToolName = (typeof CORPUS_INTERNAL_READ_TOOL_NAMES)[number];
export type CorpusWireReadToolName = CorpusReadToolName | CorpusInternalReadToolName;

export const CORPUS_WIRE_READ_TOOL_NAMES = [
  ...CORPUS_READ_TOOL_NAMES,
  ...CORPUS_INTERNAL_READ_TOOL_NAMES,
] as const satisfies readonly CorpusWireReadToolName[];

/** The reading tool the machine check has its agent call; the connector allows a check's agent this one. */
export const SETUP_CHECK_CORPUS_TOOL = "index_status" satisfies CorpusReadToolName;

const toolRegistration = z.enum(["registered", "missing"]).optional();
/** Per kind, whether a start there gets Cairn's tool server; an absent kind is not reported. */
export const corpusToolsReportSchema = z.object({ claude: toolRegistration, codex: toolRegistration, gemini: z.enum(["registered", "missing", "disabled"]).optional() });
export type CorpusToolsReport = z.infer<typeof corpusToolsReportSchema>;

const provenanceText = z.string().min(1).max(4_096);
const attributedValue = z.strictObject({ value: provenanceText, basis: provenanceText });
const missingAuthor = z.strictObject({
  value: z.null(),
  reason: z.enum(["no author field", "conflicting author fields", "not a single value"]),
});
const missingSource = z.strictObject({
  value: z.null(),
  reason: z.enum(["no provenance stamp", "provenance stamp unreadable"]),
});
const typedCorpusDocumentMaxBytes = 768 * 1024;

export const typedCorpusDocumentSchema = z.strictObject({
  path: z.string().min(1).max(4_096),
  content: z.string().max(typedCorpusDocumentMaxBytes),
  provenance: z.strictObject({
    review: z.strictObject({ state: z.enum(["reviewed", "unreviewed", "unknown"]), basis: provenanceText }),
    // The corpus has no stamp that proves a human authored a document.
    agentWritten: z.strictObject({ value: z.enum(["yes", "unknown"]), basis: provenanceText }),
    author: z.union([attributedValue, missingAuthor]),
    source: z.union([attributedValue, missingSource]),
  }),
  redactions: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
}).refine((document) => new TextEncoder().encode(JSON.stringify(document)).byteLength <= typedCorpusDocumentMaxBytes);

export type TypedCorpusDocument = z.infer<typeof typedCorpusDocumentSchema>;

export function wantsTypedCorpusRead(tool: CorpusWireReadToolName, args: Readonly<Record<string, unknown>>): boolean {
  return tool === "aidb_get" && args.include_typed === true;
}

/**
 * MCP servers the installer registers that serve the corpus tools beside the review and research
 * tools. A lane keeps these servers for review and research and hides their corpus tools.
 */
export const INSTALLED_CORPUS_MCP_SERVER_NAMES = ["cairn-aidb"] as const;
