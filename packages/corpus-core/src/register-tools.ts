/*
 * The AIDB corpus tools and the search self-test. The host creates
 * the server and the transport; everything below is registration only.
 */
import type {McpServer, ToolCallback} from "@modelcontextprotocol/sdk/server/mcp.js";
import {renderConventionsGuide} from "@cairn/core";
import {z} from "zod";

import {formatCorpusRefusal, formatWriteRefusal, ReadError, sanitizeFilesystemRefusalMessage, WriteError} from "./errors.ts";
import {docEmbedText, EMBED_CHARS} from "./chunk.ts";
import {applyReaderTopicSuggestions, hasPendingTopicSuggestions, TOPIC_WARNING_TIMEOUT_MS} from "./topic-warning.ts";
import {redactSecrets} from "./redact.ts";
import {aidbWrite} from "./write.ts";
import type {DirectPublishAdmission} from "./publish-policy.ts";
import {aidbUpdate} from "./update.ts";
import {aidbProposeTopic} from "./propose-topic.ts";
import {createHandoff} from "./handoff.ts";
import {knowledgeReadConfig, knowledgeReadHandler} from "./knowledge-read.ts";
import {registerKnowledgeNameTopic, registerKnowledgeRecord} from "./knowledge-record.ts";
import type {WriteDeadline} from "./stage-live.ts";
import {findDuplicates, formatDispositionDocumentStatus, formatDispositionMatches, getBacklinks, getDoc, getGraph, getIndexStatus, lookupDisposition, searchDocs, searchRecurrence, suggestBridges, suggestBridgesFromCorpus, suggestLabels, suggestTopicsForEmbedText, type SnapshotCommit, type SuggestBridgesResult} from "./read.ts";
import {corpusBodyIdentity, KEPT_SEARCH_RETENTION_MS, KEPT_SEARCH_WAIT_MS, searchQueueFullText, STILL_SEARCHING_TEXT, type KeptSearchStore} from "./kept-bridge-search.ts";
import {type CorpusOptions, loadCorpus} from "./corpus.ts";
import {type CorpusSnapshotFreshness, derivePublication} from "./corpus-freshness.ts";
import {CORPUS_READ_TOOL_NAMES, CORPUS_READER_MCP_CLIENT_NAME, SUGGEST_TOPICS_INTERNAL_READ, isCorpusOperationId, typedCorpusDocumentSchema, type CairnToolName, type CorpusWireReadToolName, type CorpusPublicationState} from "@cairn/contract";
import {MAX_CORPUS_READ_REPLY_BYTES} from "@cairn/contract/fleet";
import {assertHtmlTextSafe} from "./html-document.ts";
import {formatProvenanceHeader, formatProvenanceLine, RETURNED_FRONTMATTER_NOTE} from "./read-provenance.ts";
import {formatTopics} from "./topics.ts";
import {getBm25Index} from "./search.ts";
import {getVecIndex} from "./hybrid.ts";
import {denseEnabled, denseUnavailableReason, embedQuery, type DenseUnavailableReason} from "./embed.ts";
import {writeHandoff} from "./cockpit-handoff.ts";
import {
	type CorpusWriteToolName,
	type ForwardedWrite,
	type ForwardWrite,
	type ForwardOutcome,
	forwardedToolResult,
	handoffSuccessText,
	topicProposalSuccessText,
	updateSuccessText,
	writeSuccessText,
} from "./write-forwarding.ts";

export interface CorpusReadForwardOptions {
	readonly timeoutMs?: number;
	readonly retry?: boolean;
}

/** The build identity index_status reports; the bundler injects it at the host. */
export interface CorpusToolDeps {
	readonly buildHash: string;
	readonly buildTime: string;
	/** Routes writes to the canonical machine. */
	readonly forwardWrite?: ForwardWrite;
	readonly admitDirectPublish?: (refused: (reason: string) => void) => Promise<DirectPublishAdmission | undefined>;
	readonly forwardRead?: (
		tool: CorpusWireReadToolName,
		args: Readonly<Record<string, unknown>>,
		options?: CorpusReadForwardOptions,
	) => Promise<
		{outcome: "local"} | {outcome: "forward" | "refuse"; result: TextToolResult}
	>;
	/** Override the post-write suggestion wait limit in tests. */
	readonly topicSuggestionWaitMs?: number;
	/** Override the reader's internal 4 s suggestion wait limit in tests. */
	readonly topicSuggestionReaderWaitMs?: number;
	/** The corpus the read tools serve, decided once per call. Required, so no host reads a default tree. */
	readonly resolveReadRoot: ReadRootResolver;
	readonly resolveDocumentUrl?: (relativePath: string) => Promise<string | undefined>;
	/**
	 * Axis 2 for one response, given the root it was read from (CAI-2069). Called per response, never
	 * cached with the corpus; absent, the axis reads `unknown` `no-publication-reader`.
	 */
	readonly readPublication?: PublicationReader;
	/** A publisher child's environment, which carries the connector's write budget. Registration takes the budget out of it. */
	readonly publisherEnvironment?: NodeJS.ProcessEnv;
	/** Host reading process store for whole-corpus bridge searches that outlive one call. */
	readonly keptBridgeSearch?: () => KeptSearchStore<SuggestBridgesResult> | undefined;
}

async function admission(deps: CorpusToolDeps) {
	let approvalReason: string | undefined;
	const directPublish = await deps.admitDirectPublish?.((reason) => { approvalReason = reason; });
	return {directPublish, approvalReason};
}

const PUBLISHER_BUDGET_VARIABLE = "CAIRN_PUBLISHER_BUDGET_MS";

/**
 * The connector's budget for this child, counted from process start on the performance.now() axis.
 * Only a publisher child (one given a lifetime pipe) honours it; a malformed value throws.
 */
export function takePublisherDeadline(environment: NodeJS.ProcessEnv, now: () => number = () => performance.now()): WriteDeadline | undefined {
	if (environment.CAIRN_PUBLISHER_LIFETIME_FD === undefined) return undefined;
	const raw = environment[PUBLISHER_BUDGET_VARIABLE];
	delete environment[PUBLISHER_BUDGET_VARIABLE];
	if (raw === undefined) return undefined;
	const budgetMs = Number(raw);
	if (!/^(0|[1-9]\d*)$/u.test(raw) || !Number.isSafeInteger(budgetMs)) {
		throw new RangeError(`${PUBLISHER_BUDGET_VARIABLE} is not a whole number of milliseconds`);
	}
	return {remainingMs: () => budgetMs - now()};
}

/** Total: every failure comes back as a named `unknown`, so it can never fail the read it rides on. */
export type PublicationReader = (readRoot: string) => Promise<CorpusPublicationState>;

/** The corpus one read serves, and the token naming that selection in the reply. */
export interface ReadRootSelection {
	readonly root: string;
	readonly rootIdentity?: CorpusOptions["rootIdentity"];
	/** `canonical-authoring` or `canonical-authoring (AIDB_ROOT)`. */
	readonly source: string;
	/** Compare the corpus files on this read, so a write made just before it shows. */
	readonly forceFresh?: boolean;
}

/** Resolves the read root. Throws a ReadError when this machine has no corpus it may read. */
export type ReadRootResolver = () => Promise<ReadRootSelection>;

interface TextToolResult {
	[key: string]: unknown;
	content: {type: "text"; text: string}[];
	isError?: true;
}

function writeError(error: unknown): TextToolResult & {isError: true} {
	const code = error instanceof WriteError ? error.code : "IO_ERROR";
	const message = error instanceof Error ? error.message : String(error);
	return {isError: true, content: [{type: "text", text: formatWriteRefusal(code, redactSecrets(message).text)}]};
}

function readError(error: unknown): TextToolResult & {isError: true} {
	const code = error instanceof ReadError ? error.code : "IO_ERROR";
	const message = error instanceof Error ? error.message : String(error);
	return {
		isError: true as const,
		content: [{type: "text" as const, text: formatCorpusRefusal(code, message)}],
	};
}

/**
 * Every read tool goes through here: one resolve per request serves both the read and the
 * `read root:` line, so the reply cannot name a different corpus than the one it read.
 */
async function serveRead(
	resolveReadRoot: ReadRootResolver,
	read: (corpus: CorpusOptions & {readonly aidbRoot: string}) => Promise<TextToolResult>,
): Promise<TextToolResult> {
	try {
		const selection = await resolveReadRoot();
		const result = await read({aidbRoot: selection.root, ...(selection.rootIdentity ? {rootIdentity: selection.rootIdentity} : {}),
			...(selection.forceFresh ? {forceFresh: true} : {})});
		const readRootLine = `\n\nread root: ${selection.source}`;
		const lastIndex = result.content.length - 1;
		return {
			...result,
			content: result.content.map((part, index) => (index === lastIndex ? {...part, text: part.text + readRootLine} : part)),
		};
	} catch (error) {
		return readError(error);
	}
}

function formattedHtml(html: NonNullable<Awaited<ReturnType<typeof getDoc>>["html"]>, source: string, details: string[]): TextToolResult {
	const {visibleText, ...metadata} = html;
	const header = JSON.stringify({
		...metadata, details, visibleTextBytes: Buffer.byteLength(visibleText), sourceBytes: Buffer.byteLength(source),
	});
	assertHtmlTextSafe(details.join("\n"));
	// Keep the two lengths outside the payloads so embedded delimiters cannot consume the read-root footer.
	const text = `AIDB HTML 1\n${header}\n${visibleText}${source}`;
	if (Buffer.byteLength(JSON.stringify(text), "utf8") > MAX_CORPUS_READ_REPLY_BYTES - 4096) {
		throw new ReadError("HTML_TOO_LARGE", "HTML reply exceeds the read limit");
	}
	return {content: [{type: "text", text}]};
}

async function forwardWriteSafely(
	forwardWrite: ForwardWrite | undefined,
	tool: CorpusWriteToolName,
	args: Readonly<Record<string, unknown>>,
): Promise<ForwardOutcome | undefined> {
	if (forwardWrite === undefined) return undefined;
	try {
		return await forwardWrite(tool, args);
	} catch (error) {
		const code = error instanceof WriteError ? error.code : "IO_ERROR";
		const message = error instanceof Error ? error.message : String(error);
		return {outcome: "failed", code, message, reply: {code, message, ...(isCorpusOperationId(args.operation_id) ? {operationId: args.operation_id} : {})}};
	}
}

async function responseFreshness(
	readPublication: PublicationReader | undefined,
	snapshotFreshness: CorpusSnapshotFreshness | undefined,
	readRoot: string | undefined,
): Promise<string> {
	const publication =
		readPublication === undefined || readRoot === undefined
			? derivePublication({kind: "no-sample", reason: "no-publication-reader"})
			: await readPublication(readRoot);
	return JSON.stringify({...snapshotFreshness, publication});
}

/** The one line an agent and the operator read when search ran without its model. */
function keywordOnlyLine(reason: DenseUnavailableReason): string {
	return `Keyword-only: ${reason.detail}.`;
}

/** A similarity tool has no keyword fallback: without the embedder it refuses with the reason rather than answering empty. */
function similarityUnavailable(
	feature: string,
	result: {readonly anchor?: string; readonly unavailableReason: DenseUnavailableReason | null},
): TextToolResult {
	const reason = result.unavailableReason;
	if (reason !== null) {
		return {isError: true, content: [{type: "text", text: formatCorpusRefusal(reason.code, `${feature} unavailable: ${reason.detail}.`)}]};
	}
	const why = result.anchor === undefined ? "the vector index is not built" : `${result.anchor} has no vector in the index`;
	return {content: [{type: "text", text: `${feature} unavailable: ${why}.`}]};
}

function formatSnapshotCommit(snapshotCommit: SnapshotCommit): string {
	if (snapshotCommit === null) return "none (authoring tree)";
	if (typeof snapshotCommit !== "string") return `unknown (${snapshotCommit.reason})`;
	return snapshotCommit;
}

/** Search self-test (CAI-118b), run by the connector's reader once it has initialized; other servers load at
 *  their first search. It builds both indexes, then runs a corpus-derived two-token probe, which a silent
 *  fall back to substring matching fails, and logs loudly when a healthy search path returns nothing. */
export async function searchHealthcheck(resolveReadRoot: ReadRootResolver): Promise<void> {
	let corpus: Awaited<ReturnType<typeof loadCorpus>> | undefined;
	try {
		const selection = await resolveReadRoot();
		corpus = await loadCorpus({aidbRoot: selection.root, ...(selection.rootIdentity ? {rootIdentity: selection.rootIdentity} : {})}, true);
		const index = getBm25Index(corpus);
		const vec = await getVecIndex(corpus);
		const chunks = vec ? vec.chunks.length : 0;
		// Two highest-document-frequency terms (lowest idf), length-gated and
		// stopword-filtered so the probe reads cleanly: corpus-agnostic, no
		// hardcoded query.
		const STOPWORDS = new Set([
			"with", "that", "this", "from", "have", "your", "will", "what", "when", "they",
			"there", "their", "would", "about", "which", "should", "these", "than", "then",
			"into", "more", "some", "only", "also", "been", "were", "such", "here",
		]);
		const terms = [...index.idf.entries()]
			.filter(([t]) => t.length >= 4 && !STOPWORDS.has(t))
			.sort((a, b) => a[1] - b[1])
			.slice(0, 2)
			.map(([t]) => t);
		let note = "probe skipped (corpus too small)";
		let probeMode: "hybrid" | "keyword-only" | null = null;
		let probeKeywordOnly: DenseUnavailableReason | null = null;
		if (terms.length === 2) {
			const probe = terms.join(" ");
			const hits = await searchDocs({query: probe, corpus: {aidbRoot: corpus.root}});
			probeMode = hits.searchMode === "hybrid" ? "hybrid" : "keyword-only";
			probeKeywordOnly = hits.keywordOnlyReason;
			if (hits.length === 0) {
				console.error(
					`[cairn-mcp] ⚠ SEARCH HEALTHCHECK FAILED: "${probe}" returned 0 hits; search path is broken (serving substring?).`,
				);
				note = `PROBE FAILED ("${probe}" → 0 hits)`;
			} else {
				note = `probe "${probe}" → ${hits.length} hits`;
			}
		} else if (denseEnabled()) {
			// A warm vector cache builds the index without the model, so without a probe nothing would load it.
			await embedQuery("healthcheck");
		}
		// Engine comes from the probe's own search mode when a probe ran, so a probe that fell back
		// to keyword-only (for instance while loading) cannot log "hybrid ready".
		const engine = probeMode !== null ? (probeMode === "hybrid" ? "hybrid" : "bm25") : vec && denseEnabled() ? "hybrid" : "bm25";
		const unavailableReason = denseUnavailableReason();
		const keywordOnly = probeKeywordOnly ?? unavailableReason;
		const modeNote = keywordOnly === null ? "" : ` ${keywordOnlyLine(keywordOnly)}`;
		console.error(
			`[cairn-mcp] search: ${engine} ready (${corpus.docs.length} docs, ${chunks} chunks, read root: ${selection.source}): ${note}.${modeNote}`,
		);
		if (unavailableReason?.code === "embedder-not-loaded") {
			console.error(
				`[cairn-mcp] ⚠ SEARCH HEALTHCHECK FAILED: ${keywordOnlyLine(unavailableReason)} Keyword search still serves; similarity tools refuse.`,
			);
		}
	} catch (e) {
		const code = e instanceof ReadError ? `[${e.code}] ` : "";
		console.error(`[cairn-mcp] search healthcheck error: ${code}${(e as Error).message}`);
	}
}

export function registerCorpusTools(server: McpServer, deps: CorpusToolDeps): void {
const publisherDeadline = deps.publisherEnvironment === undefined ? undefined : takePublisherDeadline(deps.publisherEnvironment);
const BUILD_HASH = deps.buildHash;
const BUILD_TIME = deps.buildTime;

async function withDocumentUrl(result: TextToolResult, path: string): Promise<TextToolResult> {
	if (result.isError) return result;
	const url = await deps.resolveDocumentUrl?.(path);
	return url === undefined ? result : {...result, url, content: [...result.content, {type: "text", text: `Corpus: ${url}`}]};
}

function withWrittenDocumentUrl(result: TextToolResult, written: Pick<ForwardedWrite, "stagedRelativePath" | "promotesTo">): TextToolResult | Promise<TextToolResult> {
	return written.stagedRelativePath === written.promotesTo ? withDocumentUrl(result, written.stagedRelativePath) : result;
}

function forwardedDocumentResult(
	outcome: Exclude<ForwardOutcome, {outcome: "local"}>,
	successText: (written: ForwardedWrite) => string,
): TextToolResult | Promise<TextToolResult> {
	const result = forwardedToolResult(outcome, successText);
	return outcome.outcome === "written" ? withWrittenDocumentUrl(result, outcome.written) : result;
}

async function enrichTopicWarning(topicWarning: string | undefined, content: string): Promise<string | undefined> {
	if (deps.forwardRead === undefined || !hasPendingTopicSuggestions(topicWarning)) return topicWarning;
	const embedText = docEmbedText(content).slice(0, EMBED_CHARS);
	if (embedText.length === 0) return topicWarning;
	const waitMs = deps.topicSuggestionWaitMs ?? TOPIC_WARNING_TIMEOUT_MS;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<null>((resolveTimeout) => {
		timer = setTimeout(() => resolveTimeout(null), waitMs);
		(timer as {unref?: () => void}).unref?.();
	});
	try {
		const answer = await Promise.race([
			deps.forwardRead(SUGGEST_TOPICS_INTERNAL_READ, {embed_text: embedText}, {timeoutMs: waitMs, retry: false}),
			timeout,
		]);
		if (answer === null || answer.outcome !== "forward" || answer.result.isError) return topicWarning;
		const replyText = answer.result.content[0]?.text;
		if (typeof replyText !== "string") return topicWarning;
		return applyReaderTopicSuggestions(topicWarning!, replyText);
	} catch (error) {
		console.error(`[cairn-mcp] post-write topic suggestions failed: ${error instanceof Error ? sanitizeFilesystemRefusalMessage(error.message) : "unknown error"}`);
		return topicWarning;
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

async function enrichForwardedWriteOutcome(
	outcome: Exclude<ForwardOutcome, {outcome: "local"}>,
	content: string,
): Promise<Exclude<ForwardOutcome, {outcome: "local"}>> {
	if (outcome.outcome !== "written") return outcome;
	const updatedWarning = await enrichTopicWarning(outcome.written.topicWarning, content);
	if (updatedWarning === outcome.written.topicWarning || updatedWarning === undefined) return outcome;
	const reply = {...outcome.reply};
	if (typeof reply.writeResult === "object" && reply.writeResult !== null && "topicWarning" in reply.writeResult) {
		reply.writeResult = {...(reply.writeResult as Record<string, unknown>), topicWarning: updatedWarning};
	}
	if (typeof reply.updateResult === "object" && reply.updateResult !== null && "topicWarning" in reply.updateResult) {
		reply.updateResult = {...(reply.updateResult as Record<string, unknown>), topicWarning: updatedWarning};
	}
	return {...outcome, written: {...outcome.written, topicWarning: updatedWarning}, reply};
}

function documentWriteError(error: unknown, written = "document") {
	if (error instanceof WriteError && error.code === "LIVE_DURABILITY_UNCONFIRMED") {
		return {isError: true as const, content: [{type: "text" as const, text: `[delivery-unconfirmed] The ${written} may have been written. Check it before retrying.`}]};
	}
	return writeError(error);
}

function registerTool<InputArgs extends z.ZodRawShape | z.ZodType>(
	name: CairnToolName,
	config: {title: string; description: string; inputSchema: InputArgs},
	callback: ToolCallback<InputArgs>,
) {
	const readTool = CORPUS_READ_TOOL_NAMES.find((tool) => tool === name);
	// The kinds ship with every release, so this server answers them while the corpus host cannot.
	if (readTool === undefined || readTool === "aidb_conventions" || deps.forwardRead === undefined) return server.registerTool<z.ZodRawShape, InputArgs>(name, config, callback);
	const routed = (async (...parameters: Parameters<ToolCallback<InputArgs>>) => {
		const [input] = parameters;
		const args = input as Readonly<Record<string, unknown>>;
		// Forward before local formatting, which would overwrite the host's source and build identity.
		if (readTool !== undefined && deps.forwardRead !== undefined) {
			const answer = await deps.forwardRead(readTool, args);
			if (answer.outcome === "forward") {
				if (readTool === "index_status") {
					return {
						...answer.result,
						content: answer.result.content.map((part) => ({
							...part,
							text: `build: ${BUILD_HASH} @ ${BUILD_TIME}\n${part.text.replace(/^build: /mu, "reader build: ")}`,
						})),
					};
				}
				return readTool === "aidb_get" && typeof args.relative_path === "string"
					? withDocumentUrl(answer.result, args.relative_path) : answer.result;
			}
			if (answer.outcome === "refuse") {
				if (readTool !== "index_status") return answer.result;
				return {...answer.result, content: answer.result.content.map((part) => ({...part, text: `build: ${BUILD_HASH} @ ${BUILD_TIME}\n${part.text}`}))};
			}
		}
		const invoke = callback as (...values: typeof parameters) => ReturnType<ToolCallback<z.ZodRawShape>>;
		return invoke(...parameters);
	}) as ToolCallback<InputArgs>;
	return server.registerTool<z.ZodRawShape, InputArgs>(name, config, routed);
}

registerTool(
	"aidb_conventions",
	{
		title: "AIDB document conventions",
		description:
			"Lists the supported AIDB document kinds, including orchestration reports, with the " +
			"purpose, filename, folder, and frontmatter rules for each. Call this before aidb_write " +
			"to pick the right kind. aidb_write checks those rules.",
		inputSchema: {},
	},
	() => ({
		content: [{type: "text" as const, text: renderConventionsGuide()}],
	}),
);

registerTool(
	"aidb_write",
	{
		title: "Write a new AIDB document",
		description:
			"Create a new markdown document. The corpus policy determines whether it is staged for review " +
			"or published directly. The reply reports which happened. Existing documents cannot be overwritten. " +
			"Pass the eventual live path without an _inbox/ prefix. CONVENTIONS ARE ENFORCED: a recognized kind (by suffix or " +
			"folder) must satisfy its filename, folder, and frontmatter rules or the write " +
			"is rejected with instructions: call aidb_conventions first to pick a kind and " +
			"its required fields. Direct publication always scans for secrets. " +
			"Pass `topics` to request topic memberships (call aidb_topics for valid slugs). " +
				"If no existing topic fits, set `create:true` to MINT an unknown slug as a new proposed " +
				"topic seeded with this doc (live when the document is published directly, else staged for review); for a titled/described new topic use aidb_propose_topic.",
		inputSchema: {
			operation_id: z.string().optional().describe("Optional; a routed write without one gets a fresh ID. Reuse this caller-chosen ID with identical arguments after a lost reply; the connector replays retained results, including after restart."),
			relative_path: z
				.string()
				.describe(
					"Eventual AIDB-relative path, kebab-case, ending in .md, no _inbox/ prefix, no _topics/.",
				),
			content: z.string().describe("Full markdown body. Frontmatter optional; provenance is stamped by the server."),
			source: z
				.string()
				.describe("Writer identity stamped as provenance, e.g. 'mcp:claude-desktop'.")
				.default("mcp:unknown"),
			allow_secrets: z
				.boolean()
				.describe("Override the secret scan for staged writes only, when the match is known to be harmless.")
				.optional(),
			topics: z
				.array(z.string())
				.describe("Topic slugs to propose for this doc (see aidb_topics). Applied on publication.")
				.optional(),
			create: z
				.boolean()
				.describe("Mint an unknown proposed topic slug as a new topic seeded with this doc (reviewed where the document is), instead of rejecting it.")
				.optional(),
			status: z
				.string()
				.describe("Workflow status to propose (Idea/Scoping/Investigating/Final Review/Reference/Review/Postmortem/Guide). Applied on publication.")
				.optional(),
		},
	},
	async ({relative_path, content, source, allow_secrets, topics, create, status, operation_id}) => {
		const forwarded = await forwardWriteSafely(deps.forwardWrite, "aidb_write", {relative_path, content, source, allow_secrets, topics, create, status, operation_id});
		if (forwarded !== undefined && forwarded.outcome !== "local") {
			return forwardedDocumentResult(await enrichForwardedWriteOutcome(forwarded, content), writeSuccessText);
		}
		try {
			const {directPublish, approvalReason} = await admission(deps);
			const result = await aidbWrite({
				...(directPublish === undefined ? {} : {directPublish}),
				approvalReason,
				deadline: publisherDeadline,
				relativePath: relative_path,
				content,
				source,
				allowSecrets: allow_secrets,
				topics,
				create,
				status,
			});
			const topicWarning = await enrichTopicWarning(result.topicWarning, content);
			return withWrittenDocumentUrl({content: [{type: "text", text: writeSuccessText({...result, topicWarning})}]}, result);
		} catch (error) {
			return documentWriteError(error);
		}
	},
);

registerTool(
	"aidb_update",
	{
		title: "Update an existing AIDB document",
		description:
			"Revise an EXISTING AIDB document without creating a duplicate. The doc to " +
			"edit must already exist (use aidb_write for a brand-new doc). The corpus policy determines whether " +
				"a LIVE-tree path (no prefix) is published directly or reviewed first; the reply reports which happened. " +
				"Published directly: the live file changes at once, replace and replace_section need expected_sha256 " +
				"(the sha256 aidb_get gives), an update that removes more than half of a longer document needs allow_wipe, " +
				"a document that contains secret-like text can't be updated directly, and a topic the write mints goes live with it. " +
				"Reviewed: this does NOT change the live file: it stages the complete proposed revision into " +
			"_inbox/, where the user reviews a diff vs the live doc and promotes it (which " +
			"overwrites the live file) or discards it. A live handoff (a *-handoff.md under handoffs/) is the " +
			"exception: it is rewritten in place, as create_handoff publishes one, and takes no topics or status. " +
			"An _inbox/-prefixed path instead edits " +
				"an ALREADY-STAGED doc IN PLACE (it is already in the review quarantine), letting " +
				"you refine a doc you just wrote before a human promotes it. Pass `relative_path` " +
			"as the live-tree path, OR with an _inbox/ prefix to edit a staged doc in place. " +
				"`mode`: 'replace' swaps the whole body (pass the " +
			"full new content); 'replace_section' / 'append_section' target one heading (pass " +
			"`section` as the heading text, e.g. 'Summary'): replace swaps that section's " +
			"content, append adds to its end. The doc's existing frontmatter is preserved and " +
			"conventions are re-validated on the result. Token-like content is refused unless " +
			"allow_secrets is set. _topics/ is edited via its own writer, not here. " +
			"`topics` proposes topic memberships (see aidb_topics): omit to keep an existing " +
			"staged proposal, pass a list to replace it, pass [] to clear it.",
		inputSchema: {
			operation_id: z.string().optional().describe("Optional; a routed write without one gets a fresh ID. Reuse this caller-chosen ID with identical arguments after a lost reply; replay protection lasts for one connector process."),
			relative_path: z
				.string()
				.describe("Path of the existing doc to edit: a live-tree path, OR an _inbox/-prefixed path to edit a staged doc in place. No _topics/."),
			mode: z
				.enum(["replace", "replace_section", "append_section"])
				.describe("replace = whole body; replace_section/append_section target one heading (needs `section`)."),
			content: z.string().describe("Full new body (replace) or the section content (section modes)."),
			section: z
				.string()
				.describe("Heading text for section modes, e.g. 'Summary' or '## Summary'. Ignored for replace.")
				.optional(),
			source: z
				.string()
				.describe("Writer identity stamped as provenance, e.g. 'mcp:claude-desktop'.")
				.default("mcp:unknown"),
			allow_secrets: z
				.boolean()
				.describe("Override the secret-scan refusal. Only when the match is provably not a live credential.")
				.optional(),
			topics: z
				.array(z.string())
				.describe("Topic slugs to propose (see aidb_topics). Omit = keep existing proposal; [] = clear; list = replace.")
				.optional(),
			create: z
				.boolean()
				.describe("Mint an unknown proposed topic slug as a new topic seeded with this doc (reviewed where the document is), instead of rejecting it.")
				.optional(),
			status: z
				.string()
				.describe("Workflow status to propose. Omit = keep existing proposal; a value = replace. Mutually exclusive with clear_status.")
				.optional(),
			clear_status: z
				.boolean()
				.describe("Propose clearing the doc's status on promote. Mutually exclusive with status.")
				.optional(),
			expected_sha256: z
				.string()
				.describe("The sha256 aidb_get gave for the text this edit is based on. Needed by replace and replace_section when the update publishes directly.")
				.optional(),
			allow_wipe: z
				.boolean()
				.describe("A direct update may remove more than half of a longer document.")
				.optional(),
		},
	},
	async ({relative_path, mode, content, section, source, allow_secrets, topics, create, status, clear_status, expected_sha256, allow_wipe, operation_id}) => {
		const forwarded = await forwardWriteSafely(deps.forwardWrite, "aidb_update", {
			relative_path, mode, content, section, source, allow_secrets, topics, create, status, clear_status, expected_sha256, allow_wipe, operation_id,
		});
		if (forwarded !== undefined && forwarded.outcome !== "local") {
			return forwardedDocumentResult(await enrichForwardedWriteOutcome(forwarded, content), (written) =>
				updateSuccessText({...written, inPlace: written.inPlace ?? false, baseSha256: written.baseSha256 ?? ""}),
			);
		}
		try {
			const {directPublish, approvalReason} = await admission(deps);
			const result = await aidbUpdate({
				...(directPublish === undefined ? {} : {directPublish}),
				approvalReason,
				deadline: publisherDeadline,
				...(expected_sha256 === undefined ? {} : {expectedSha256: expected_sha256}),
				...(allow_wipe === undefined ? {} : {allowWipe: allow_wipe}),
				relativePath: relative_path,
				mode,
				content,
				section,
				source,
				allowSecrets: allow_secrets,
				topics,
				create,
				status,
				clearStatus: clear_status,
			});
			const topicWarning = await enrichTopicWarning(result.topicWarning, content);
			return withWrittenDocumentUrl({content: [{type: "text", text: updateSuccessText({...result, topicWarning})}]}, result);
		} catch (error) {
			return documentWriteError(error);
		}
	},
);

registerTool(
	"aidb_propose_topic",
	{
		title: "Propose a new AIDB topic",
		description:
			"Propose a BRAND-NEW topic when no existing one fits (call aidb_topics first to be " +
			"sure). The corpus policy decides whether the topic is published at once or reviewed; the reply reports which. " +
			"Published directly: seed_docs must name at least one live document. " +
			"Reviewed: this does NOT create the topic live: it stages a _topics/<slug>.md manifest " +
			"into _inbox/ marked as a new-topic proposal, and the human mints it by promoting it " +
			"in the Inbox review (or discards it). Pass a canonical `slug` (lowercase kebab), a " +
			"human `title`, an optional `description` (the manifest body), and optional `seed_docs` " +
			"(eventual live-tree doc paths, no _inbox/ prefix, to seed the topic's membership). " +
			"To just tag a doc onto a new topic in one call, prefer aidb_write/aidb_update with " +
			"create:true. Fails with TOPIC_EXISTS if the slug already exists (assign to it instead).",
		inputSchema: {
			operation_id: z.string().optional().describe("Optional; a routed write without one gets a fresh ID. Reuse this caller-chosen ID with identical arguments after a lost reply; replay protection lasts for one connector process."),
			slug: z
				.string()
				.describe("Canonical kebab slug for the new topic, becomes _topics/<slug>.md (lowercase, digits, single dashes)."),
			title: z.string().describe("Human-facing topic title stamped into the manifest."),
			description: z
				.string()
				.describe("Optional prose written as the topic manifest body.")
				.optional(),
			seed_docs: z
				.array(z.string())
				.describe("Optional eventual live-tree doc paths (no _inbox/ prefix) to seed the topic's docs list.")
				.optional(),
			source: z
				.string()
				.describe("Writer identity stamped as provenance, e.g. 'mcp:claude-desktop'.")
				.default("mcp:unknown"),
		},
	},
	async ({slug, title, description, seed_docs, source, operation_id}) => {
		const forwarded = await forwardWriteSafely(deps.forwardWrite, "aidb_propose_topic", {slug, title, description, seed_docs, source, operation_id});
		if (forwarded !== undefined && forwarded.outcome !== "local") return forwardedToolResult(forwarded, topicProposalSuccessText);
		try {
			const {directPublish, approvalReason} = await admission(deps);
			const result = await aidbProposeTopic({
				...(directPublish === undefined ? {} : {directPublish}),
				approvalReason,
				deadline: publisherDeadline,
				slug,
				title,
				source,
				...(description === undefined ? {} : {description}),
				...(seed_docs === undefined ? {} : {seedDocs: seed_docs}),
			});
			return {content: [{type: "text" as const, text: topicProposalSuccessText(result)}]};
		} catch (error) {
			return documentWriteError(error, "topic");
		}
	},
);

registerTool(
	"create_handoff",
	{
		title: "Publish a handoff directly to the live AIDB tree",
		description:
			"Publish a session handoff directly to the live AIDB tree so the resuming session can read it immediately. " +
			"REJECTS any non-handoff doc with NOT_A_HANDOFF. Use aidb_write for other documents. Pass " +
			"`relative_path` as the dated handoff's live-tree path (…/handoffs/YYYY-MM-DD-<slug>-handoff.md), " +
			"the full handoff `content` (banner frontmatter + body; the server stamps trust:trusted), the chain " +
			"`scope` (e.g. topic:mcp-aws-deploy or subject:handoff-on-clear), and a one-line `summary`. It " +
			"updates the chain ATOMICALLY: writes the dated file, repoints handoffs/INDEX.md's head row for the " +
			"scope (appending a row for a new chain), and relinks the prior head's SupersededBy / this file's " +
			"Supersedes. A concurrent INDEX change aborts the whole write (STALE_INDEX) and rolls back. Token-like " +
			"content is refused unless allow_secrets is set.",
		inputSchema: {
			operation_id: z.string().optional().describe("Optional; a routed write without one gets a fresh ID. Reuse this caller-chosen ID with identical arguments after a lost reply; replay protection lasts for one connector process."),
			relative_path: z
				.string()
				.describe("Live-tree path of the dated handoff, no _inbox/ prefix: …/handoffs/YYYY-MM-DD-<slug>-handoff.md."),
			content: z.string().describe("Full handoff markdown (banner frontmatter + body). trust:trusted is stamped by the server; Supersedes is set authoritatively from the chain."),
			scope: z
				.string()
				.regex(
					/^(repo|(topic|subject):[a-z0-9][a-z0-9-]*)$/,
					"scope must be the chain key 'repo', 'topic:<slug>', or 'subject:<slug>' (kebab slug).",
				)
				.describe("The chain key: 'repo' | 'topic:<slug>' | 'subject:<slug>'. Supersession follows same scope."),
			summary: z.string().describe("One-line Summary cell for this chain's current head in handoffs/INDEX.md."),
			status: z
				.enum(["active", "sealed", "stale"])
				.describe("INDEX Status cell: active (expect a successor) | sealed (done) | stale (past Expires).")
				.optional(),
			source: z
				.string()
				.describe("Writer identity stamped as provenance, e.g. 'mcp:claude-code'.")
				.default("mcp:unknown"),
			allow_secrets: z
				.boolean()
				.describe("Override the secret-scan refusal. Only when the match is provably not a live credential.")
				.optional(),
		},
	},
	async ({relative_path, content, scope, summary, status, source, allow_secrets, operation_id}) => {
		const forwarded = await forwardWriteSafely(deps.forwardWrite, "create_handoff", {relative_path, content, scope, summary, status, source, allow_secrets, operation_id});
		if (forwarded !== undefined && forwarded.outcome !== "local") {
			return forwardedDocumentResult(forwarded, (written) =>
				handoffSuccessText(
					{...written, indexPath: written.indexPath ?? "", supersedes: written.supersedes ?? null},
					scope,
				),
			);
		}
		try {
			const result = await createHandoff({
				relativePath: relative_path,
				content,
				scope,
				summary,
				status,
				source,
				// Only forward when set: exactOptionalPropertyTypes rejects an explicit
				// `undefined` for the optional field (strict-TS ratchet).
				...(allow_secrets === undefined ? {} : {allowSecrets: allow_secrets}),
				...(publisherDeadline === undefined ? {} : {deadline: publisherDeadline}),
			});
			return withWrittenDocumentUrl({content: [{type: "text", text: handoffSuccessText(result, scope)}]}, result);
		} catch (error) {
			return writeError(error);
		}
	},
);

registerTool("knowledge_read", knowledgeReadConfig,
	knowledgeReadHandler(async () => (await deps.resolveReadRoot()).root));

registerKnowledgeRecord(server, async () => (await deps.resolveReadRoot()).root,
	input => forwardWriteSafely(deps.forwardWrite, "knowledge_record", input));
registerKnowledgeNameTopic(server, async () => (await deps.resolveReadRoot()).root,
	input => forwardWriteSafely(deps.forwardWrite, "knowledge_name_topic", input));

const SUFFIX_VALUES = [
	"plan",
	"notes",
	"investigation",
	"analysis",
	"proposal",
	"guide",
	"pr-review",
	"postmortem",
	"runbook",
	"logbook",
	"orchestration-report",
	"transcript",
	"incident-live",
	"none",
] as const;

registerTool(
	"aidb_search",
	{
		title: "Search the AIDB corpus",
		description:
			"Hybrid semantic + keyword search across the AIDB knowledge base (all of the AIDB root, " +
			"excluding the _inbox/ staging quarantine). Fuses BM25 keyword ranking with dense-vector " +
			"(embedding) similarity via Reciprocal Rank Fusion, degrading to BM25-only when the embedder is " +
			"unavailable. Every answer names its `search mode`, and a keyword-only answer says why in one line. " +
			"Pass a natural-language or keyword query: it is ranked by relevance over filenames, " +
			"H1 titles, and body text (filename and title weighted highest), returning hits with a redacted " +
			"snippet around the first body match. Scope with " +
			"`path_prefix` (e.g. _global/personal/cairn/) and/or `kind` (a doc-kind suffix). Set `regex` for an " +
			"exact case-insensitive regular-expression match instead of keyword ranking (use for IDs / patterns). " +
			"Read-only.",
		inputSchema: {
			query: z
				.string()
				.describe("Natural-language or keyword query, hybrid-ranked (semantic + BM25). With regex:true, a case-insensitive regex instead."),
			path_prefix: z.string().describe("Restrict to AIDB-relative paths starting with this prefix.").optional(),
			kind: z.enum(SUFFIX_VALUES).describe("Restrict to one doc kind (filename suffix).").optional(),
			regex: z.boolean().describe("Treat `query` as a case-insensitive regex.").optional(),
			limit: z.number().int().describe("Max hits (1–100, default 20).").optional(),
		},
	},
	({query, path_prefix, kind, regex, limit}) => {
		return serveRead(deps.resolveReadRoot, async (corpus) => {
			const hits = await searchDocs({query, pathPrefix: path_prefix, kind, regex, limit, corpus});
			const freshness = await responseFreshness(deps.readPublication, hits.corpusFreshness, corpus.aidbRoot);
			// Put the keyword-only notice in front of hits so reply truncation cannot hide it.
			const keywordOnlyPrefix = hits.keywordOnlyReason === null ? "" : `${keywordOnlyLine(hits.keywordOnlyReason)}\n\n`;
			const responseMetadata =
				`\n\nsnapshot commit: ${formatSnapshotCommit(hits.snapshotCommit)}` +
				`\nsearch mode: ${hits.searchMode}` +
				`\ncorpus freshness: ${freshness}`;
			if (hits.length === 0) {
				return {content: [{type: "text" as const, text: `${keywordOnlyPrefix}No matches for "${query}".${responseMetadata}`}]};
			}
			const lines = hits.map((h) => {
				const where = h.matchedIn.join("+");
				const head = `${h.path}${h.h1 ? `: ${h.h1}` : ""} [${h.suffix}, matched ${where}]\n${formatProvenanceLine(h.provenance)}`;
				return h.snippet ? `${head}\n    ${h.snippet.replace(/\n/g, "\n    ")}` : head;
			});
			return {content: [{type: "text" as const, text: `${keywordOnlyPrefix}${hits.length} hit(s):\n\n${lines.join("\n\n")}${responseMetadata}`}]};
		});
	},
);

registerTool(
	"aidb_get",
	{
		title: "Get an AIDB document",
		description:
			"Return one AIDB document's full content (secret-redacted) plus parsed metadata (title, kind, " +
			"referenced Jira keys, mtime). Pass the AIDB-relative path (e.g. " +
			"_global/personal/cairn/2026-05-23-foo-notes.md). Cannot read the _inbox/ quarantine. Set " +
			"`include_status` to also fetch the app DB's status + recent audit trail for this doc (best-effort; " +
			"returns nothing if the app DB is unavailable). HTML includes exact UTF-8 source and static visible text. " +
			"The formatted HTML reply starts with AIDB HTML 1 and a JSON header, then the visible text and source " +
			"at the stated UTF-8 byte lengths, followed by the read-root footer. Typed HTML replies place " +
			"the exact source in structuredContent.content and the header and visible text in the text block. " +
			"HTML is supported outside dedicated Markdown folders. The reply for a Markdown document, formatted or typed, gives " +
			"its `sha256`, which aidb_update takes as expected_sha256; a redacted document gets none. Read-only.",
		inputSchema: {
			relative_path: z.string().describe("AIDB-relative path to an existing .md or lowercase .html document. No _inbox/ prefix."),
			include_status: z
				.boolean()
				.describe("In the formatted reply, also fetch app-DB status and recent audit (best-effort).")
				.optional(),
			include_typed: z.boolean().optional().describe("Return the redacted document and provenance as structured data instead of the formatted reply."),
		},
	},
	async ({relative_path, include_status, include_typed}) => {
		const result = await serveRead(deps.resolveReadRoot, async (corpus) => {
			const doc = await getDoc({relativePath: relative_path, includeStatus: include_typed ? undefined : include_status, typed: include_typed, corpus});
			if (include_typed) {
				const {path, content, provenance, redactions, html, sha256} = doc;
				const typed = typedCorpusDocumentSchema.safeParse({path, content, provenance, redactions, sha256});
				if (html !== undefined && !typed.success) throw new ReadError("HTML_TOO_LARGE", "HTML reply exceeds the structured read limit");
				if (!typed.success) throw new ReadError("IO_ERROR", "Document exceeds the structured read limits");
				const reply = html === undefined ? {content: [{type: "text" as const, text: "Document read"}]}
					: formattedHtml(html, "", [path]);
				return {...reply, structuredContent: typed.data};
			}
			const meta: string[] = [
				`# ${doc.path}`,
				doc.h1 ? `title: ${doc.h1}` : null,
				`kind: ${doc.suffix}`,
				...formatProvenanceHeader(doc.provenance),
				doc.jiraKeys.length ? `jira: ${doc.jiraKeys.join(", ")}` : null,
				doc.sha256 ? `sha256: ${doc.sha256}` : null,
				doc.redactions > 0 ? `⚠ ${doc.redactions} secret-like run(s) redacted` : null,
			].filter((l): l is string => l !== null);
			meta.push(`snapshot commit: ${formatSnapshotCommit(doc.snapshotCommit)}`);
			meta.push(`corpus freshness: ${await responseFreshness(deps.readPublication, doc.corpusFreshness, corpus.aidbRoot)}`);
			if (doc.status) {
				const tix = doc.status.tickets.map((t) => `${t.ticketKey}(${t.role})`).join(", ");
				meta.push(`status: ${doc.status.status ?? "\u2014"}${tix ? ` · tickets: ${tix}` : ""}`);
			}
			if (doc.audit && doc.audit.length > 0) {
				const recent = doc.audit
					.slice(0, 5)
					.map((a) => `  ${a.timestamp}: ${a.beforeStatus ?? "\u2014"}→${a.afterStatus ?? "\u2014"} (${a.source})`)
					.join("\n");
				meta.push(`recent audit:\n${recent}`);
			}
			if (doc.html !== undefined) return formattedHtml(doc.html, doc.content, meta);
			return {
				content: [{type: "text" as const, text: `${meta.join("\n")}\n\n---\n\n${RETURNED_FRONTMATTER_NOTE}\n\n${doc.content}`}],
			};
		});
		return withDocumentUrl(result, relative_path);
	},
);

registerTool(
	"aidb_backlinks",
	{
		title: "AIDB document backlinks",
		description:
			"Return the wikilink graph edges for one AIDB document: `inbound` (docs that [[link]] to it) and " +
			"`outbound` (docs it [[links]] to, resolved). Read-only.",
		inputSchema: {
			relative_path: z.string().describe("AIDB-relative path to an existing .md document."),
		},
	},
	({relative_path}, {signal}) => {
		return serveRead(deps.resolveReadRoot, async (corpus) => {
			const result = await getBacklinks(relative_path, corpus, signal);
			const text =
				`${result.path}\n` +
				`inbound (${result.inbound.length}):\n${result.inbound.map((p) => `  ← ${p}`).join("\n") || "  (none)"}\n` +
				`outbound (${result.outbound.length}):\n${result.outbound.map((p) => `  → ${p}`).join("\n") || "  (none)"}`;
			return {content: [{type: "text" as const, text}]};
		});
	},
);

registerTool(
	"aidb_graph",
	{
		title: "AIDB doc↔ticket↔topic graph",
		description:
			"Return the doc↔ticket↔topic neighborhood for exactly ONE anchor: a doc path, a topic slug, or a " +
			"Jira ticket key. A doc anchor yields its referenced tickets + the topics that include it; a topic " +
			"anchor yields its member docs + tickets; a ticket anchor yields the docs + topics referencing it. " +
			"Read-only edge projection over existing markdown.",
		inputSchema: {
			doc: z.string().describe("Anchor on this AIDB-relative doc path.").optional(),
			topic: z.string().describe("Anchor on this topic slug (the _topics/<slug>.md stem).").optional(),
			ticket: z.string().describe("Anchor on this Jira key, e.g. CAI-34.").optional(),
		},
	},
	({doc, topic, ticket}) => {
		return serveRead(deps.resolveReadRoot, async (corpus) => {
			const g = await getGraph({doc, topic, ticket, corpus});
			const text =
				`anchor: ${g.anchor.kind} ${g.anchor.id}\n` +
				`docs (${g.docs.length}): ${g.docs.join(", ") || "\u2014"}\n` +
				`tickets (${g.tickets.length}): ${g.tickets.join(", ") || "\u2014"}\n` +
				`topics (${g.topics.length}): ${g.topics.join(", ") || "\u2014"}`;
			return {content: [{type: "text" as const, text}]};
		});
	},
);

registerTool(
	"aidb_topics",
	{
		title: "List AIDB topics",
		description:
			"List every topic in the corpus: the curated `_topics/` manifests a doc can belong to. " +
			"Topic membership is many-to-many, so a document can and often should belong to several topics. " +
			"Without `slug`, return each canonical topic's slug, title, member-doc count, and one-line description. " +
			"With `slug`, inspect the topic's prose, members, and tickets. Use this to check fit before assigning " +
			"memberships via the `topics` param on aidb_write / aidb_update. Topics whose manifest filename is not " +
			"a canonical lowercase-kebab slug are omitted (they cannot be assigned over MCP). Read-only.",
		inputSchema: {
			slug: z.string().describe("Canonical topic slug to inspect. Omit to list the topic roster.").optional(),
		},
	},
	({slug}) => {
		return serveRead(deps.resolveReadRoot, async (corpus) => {
			const text = slug === undefined ? await formatTopics({corpus}) : await formatTopics({slug, corpus});
			return {content: [{type: "text" as const, text}]};
		});
	},
);

registerTool(
	"aidb_find_duplicates",
	{
		title: "Find near-duplicate / overlapping AIDB docs",
		description:
			"Surface possible duplicate or heavily-overlapping documents in the corpus using dense-embedding " +
			"cosine similarity: high-precision because it only trusts the near-identical end of the signal. " +
			"No argument → full-corpus scan (every flagged pair). Pass `relative_path` → only the near-dups of " +
			"that one existing doc (useful before writing something similar). Two tiers: `near-identical` " +
			"(cosine ≥ 0.97) and `possible-overlap` (0.92–0.97 AND a shared filename stem, the versioned-copy " +
			"signal). The handoff genre and near-empty docs are excluded (both produce structural false " +
			"positives). SUGGESTION-ONLY: it never merges; a human decides merge / mark-superseded / dismiss. " +
			"Refuses with the reason (a tool error, not a silent empty) when the embedder is down: cosine " +
			"is the whole signal, no keyword fallback. Read-only.",
		inputSchema: {
			relative_path: z
				.string()
				.describe("Restrict to near-dups of this one existing AIDB-relative doc. Omit for a full-corpus scan.")
				.optional(),
		},
	},
	({relative_path}, {signal}) => {
		return serveRead(deps.resolveReadRoot, async (corpus) => {
			const result = await findDuplicates({relativePath: relative_path, corpus, signal});
			if (!result.available) {
				return similarityUnavailable("Near-dup detection", result);
			}
			if (result.mode === "doc") {
				const hits = result.hits ?? [];
				if (hits.length === 0) {
					return {content: [{type: "text" as const, text: `No near-duplicates of ${result.anchor}.`}]};
				}
				const lines = hits.map((h) => `${h.cosine.toFixed(4)} [${h.tier}] ${h.path}`);
				return {
					content: [{type: "text" as const, text: `Near-duplicates of ${result.anchor}:\n\n${lines.join("\n")}`}],
				};
			}
			const pairs = result.pairs ?? [];
			if (pairs.length === 0) {
				return {content: [{type: "text" as const, text: "No near-duplicate pairs found in the corpus."}]};
			}
			const lines = pairs.map((p) => `${p.cosine.toFixed(4)} [${p.tier}]\n  ${p.pathA}\n  ${p.pathB}`);
			return {content: [{type: "text" as const, text: `${pairs.length} near-duplicate pair(s):\n\n${lines.join("\n\n")}`}]};
		});
	},
);

registerTool(
	"aidb_suggest_labels",
	{
		title: "Suggest tags / topics for an AIDB doc (gap-finder)",
		description:
			"Surface curated labels, frontmatter `tags:` and topic memberships, that a doc PROBABLY should carry " +
			"but doesn't, using kNN label propagation over dense embeddings: a label is suggested only when the " +
			"doc's nearest neighbours already carry it (\"docs similar to this that you tagged X, but this one " +
			"isn't tagged X\"). It leans on existing hand-curation as ground truth, never invents labels. " +
			"No argument → full-corpus scan (highest-confidence gaps, capped). Pass `relative_path` → just that " +
			"doc's suggestions. Each carries a confidence (mean cosine over the supporting neighbours, ~0–1), a " +
			"support count, a tier (`strong` ≥0.78 / `likely` ≥0.70), and exemplar neighbour paths. " +
			"SUGGESTION-ONLY: it never writes a tag or edits a topic; a human approves each. Refuses with the reason when " +
			"the embedder is unavailable (cosine is the whole signal: no keyword fallback). Read-only.",
		inputSchema: {
			relative_path: z
				.string()
				.describe("Suggest labels for this one existing AIDB-relative doc. Omit for a full-corpus scan.")
				.optional(),
			limit: z
				.number()
				.int()
				.positive()
				.describe("Scan mode only: max suggestions to return (default 100).")
				.optional(),
		},
	},
	({relative_path, limit}, {signal}) => {
		return serveRead(deps.resolveReadRoot, async (corpus) => {
			const result = await suggestLabels({relativePath: relative_path, limit, corpus, signal});
			if (!result.available) {
				return similarityUnavailable("Label suggestions", result);
			}
			const fmt = (s: {kind: string; value: string; confidence: number; support: number; tier: string; exemplars: string[]}) =>
				`${s.confidence.toFixed(3)} [${s.tier}] ${s.kind}:${s.value} (×${s.support})\n    e.g. ${s.exemplars.join(", ")}`;
			if (result.mode === "doc") {
				const suggestions = result.suggestions ?? [];
				if (suggestions.length === 0) {
					return {content: [{type: "text" as const, text: `No label suggestions for ${result.anchor}.`}]};
				}
				return {
					content: [{type: "text" as const, text: `Suggested labels for ${result.anchor}:\n\n${suggestions.map(fmt).join("\n")}`}],
				};
			}
			const scan = result.scan ?? [];
			if (scan.length === 0) {
				return {content: [{type: "text" as const, text: "No label gaps found in the corpus."}]};
			}
			const total = result.total ?? scan.length;
			const header = scan.length < total ? `Top ${scan.length} of ${total} label gap(s):` : `${total} label gap(s):`;
			const lines = scan.map((s) => `${s.confidence.toFixed(3)} [${s.tier}] ${s.kind}:${s.value} (×${s.support})\n  ${s.path}`);
			return {content: [{type: "text" as const, text: `${header}\n\n${lines.join("\n\n")}`}]};
		});
	},
);

function formatBridgeScanReply(result: SuggestBridgesResult, freshnessLine?: string): TextToolResult {
	if (!result.available) {
		const unavailable = similarityUnavailable("Bridge detection", result);
		if (freshnessLine === undefined) return unavailable;
		return {
			...unavailable,
			content: unavailable.content.map((part, idx) => (idx === 0 ? {...part, text: `${part.text}\n${freshnessLine}`} : part)),
		};
	}
	const bridges = result.bridges ?? [];
	if (bridges.length === 0) {
		const text = freshnessLine === undefined
			? "No cross-domain bridges found in the corpus."
			: `No cross-domain bridges found in the corpus.\n${freshnessLine}`;
		return {content: [{type: "text" as const, text}]};
	}
	const total = result.total ?? bridges.length;
	const header = bridges.length < total ? `Top ${bridges.length} of ${total} cross-domain bridge(s):` : `${total} cross-domain bridge(s):`;
	const lines = bridges.map(
		(bridge) => `${bridge.similarity.toFixed(3)} [${bridge.tier}] ${bridge.domainA} ⇿ ${bridge.domainB}\n  ${bridge.pathA}\n  ${bridge.pathB}\n    a: "${bridge.excerptA.slice(0, 120)}…"\n      ${formatProvenanceLine(bridge.provenanceA)}\n    b: "${bridge.excerptB.slice(0, 120)}…"\n      ${formatProvenanceLine(bridge.provenanceB)}`,
	);
	const heading = freshnessLine === undefined ? header : `${header}\n${freshnessLine}`;
	return {content: [{type: "text" as const, text: `${heading}\n\n${lines.join("\n\n")}`}]};
}

function formatBridgeFreshness(madeAt: number, corpusUnchanged: boolean): string {
	const madeIso = new Date(madeAt).toISOString();
	const corpusNote = corpusUnchanged ? "corpus unchanged since" : "corpus may have changed since";
	return `Made at ${madeIso} (${corpusNote}).`;
}

async function serveKeptBridgeScan(
	keptStore: KeptSearchStore<SuggestBridgesResult>,
	corpus: CorpusOptions & {readonly aidbRoot: string},
	limit: number | undefined,
	signal: AbortSignal | undefined,
): Promise<TextToolResult> {
	if (corpus.aidbRoot.length === 0) {
		throw new ReadError("IO_ERROR", "aidbRoot is required for kept bridge search");
	}
	const outcome = await keptStore.call({
		corpusRoot: corpus.aidbRoot,
		tool: "aidb_suggest_bridges",
		args: limit === undefined ? {} : {limit},
		signal,
		checkCorpusId: async () => corpusBodyIdentity(await loadCorpus(corpus)),
		run: async () => {
			const loaded = await loadCorpus(corpus);
			const scanResult = await suggestBridgesFromCorpus(loaded, limit);
			return {value: scanResult, corpusId: corpusBodyIdentity(loaded), cacheable: scanResult.available};
		},
	});
	if (outcome.status === "searching") {
		return {content: [{type: "text" as const, text: STILL_SEARCHING_TEXT}]};
	}
	if (outcome.status === "queue-full") {
		return {content: [{type: "text" as const, text: searchQueueFullText()}]};
	}
	const freshness = outcome.value.available || outcome.delayed === true
		? formatBridgeFreshness(outcome.madeAt, outcome.corpusUnchanged)
		: undefined;
	return formatBridgeScanReply(outcome.value, freshness);
}

registerTool(
	"aidb_suggest_bridges",
	{
		title: "Suggest cross-domain bridges between AIDB docs",
		description:
			"Surface NON-OBVIOUS connections between docs in DIFFERENT domains (`_global/<org>`): the rare gem " +
			"where you solved the same problem, or made the opposite call, in two projects you keep separate " +
			"(e.g. \"both independently chose Feature-Sliced Design\", \"one repo adopted TanStack Query, another " +
			"rejected it for auth\"). This is a deterministic Stage-1 FUNNEL, not top-k-nearest: it uses chunked " +
			"dense similarity then aggressively drops the obvious + the noise (same domain, already linked, shared " +
			"ticket, copied boilerplate, handoff/status/inventory dumps), leaving a small judge-ready candidate set " +
			"(an LLM judge that confirms shared-idea-vs-shared-format and writes the rationale is a later phase). " +
			`No argument → full-corpus scan (capped, total reported). In the host reading process, a full-corpus ` +
			`scan that is not done after ${KEPT_SEARCH_WAIT_MS / 1000} s replies "${STILL_SEARCHING_TEXT}" while the ` +
			`search keeps running; ask again with the same arguments to read the finished result. Only searches ` +
			`taking ${KEPT_SEARCH_WAIT_MS / 1000} s or longer stay in memory for ${KEPT_SEARCH_RETENTION_MS / 60_000} minutes ` +
			"with their timestamp and whether the corpus may have changed since. One full-corpus search runs at a " +
			"time and a small fixed number with other arguments wait in turn. Pass `relative_path` → bridges for " +
			"that one doc directly. Each carries a similarity, a tier (`strong` ≥0.85 / `likely` ≥0.80), the two " +
			"domains, and the two matching excerpts (the evidence). SUGGESTION-ONLY: it never writes an edge. " +
			"Refuses with the reason when the embedder is unavailable on a cache miss (cosine is the whole signal). Read-only.",
		inputSchema: {
			relative_path: z
				.string()
				.describe("Bridges anchored on this one existing AIDB-relative doc. Omit for a full-corpus scan.")
				.optional(),
			limit: z
				.number()
				.int()
				.positive()
				.describe("Scan mode only: max bridges to return (default 50).")
				.optional(),
		},
	},
	({relative_path, limit}, {signal}) => {
		return serveRead(deps.resolveReadRoot, async (corpus) => {
			const isWholeCorpus = relative_path === undefined || relative_path === "";
			const keptStore = isWholeCorpus ? deps.keptBridgeSearch?.() : undefined;
			if (keptStore !== undefined) {
				return serveKeptBridgeScan(keptStore, corpus, limit, signal);
			}
			const result = await suggestBridges({relativePath: relative_path, limit, corpus, signal});
			if (!result.available) {
				return similarityUnavailable("Bridge detection", result);
			}
			if (result.mode === "doc") {
				const hits = result.hits ?? [];
				if (hits.length === 0) {
					return {content: [{type: "text" as const, text: `No cross-domain bridges for ${result.anchor}.`}]};
				}
				const lines = hits.map(
					(bridgeHit) => `${bridgeHit.similarity.toFixed(3)} [${bridgeHit.tier}] → ${bridgeHit.domain}\n  ${bridgeHit.path}\n    a: "${bridgeHit.excerptA.slice(0, 120)}…"\n      ${formatProvenanceLine(bridgeHit.provenanceA)}\n    b: "${bridgeHit.excerptB.slice(0, 120)}…"\n      ${formatProvenanceLine(bridgeHit.provenanceB)}`,
				);
				return {content: [{type: "text" as const, text: `Cross-domain bridges for ${result.anchor}:\n\n${lines.join("\n\n")}`}]};
			}
			return formatBridgeScanReply(result);
		});
	},
);

registerTool(
	"aidb_recurrence",
	{
		title: "Query the recurrence corpus",
		description:
			"Search the incident corpus (postmortems + investigations) for a prior occurrence of a bug BEFORE " +
			"re-debugging it: the recurrence-check surface as a tool. Matches the `symptom`, " +
			"`root_cause_category`, and `affects_stack` frontmatter (symptom weighted highest) plus body text, " +
			"and surfaces sealed canonical records first. Use at the start of a debugging task. Read-only.",
		inputSchema: {
			query: z.string().describe("Symptom keywords / stack tag, matched case-insensitively."),
			limit: z.number().int().describe("Max hits (1–100, default 20).").optional(),
		},
	},
	({query, limit}) => {
		return serveRead(deps.resolveReadRoot, async (corpus) => {
			const hits = await searchRecurrence({query, limit, corpus});
			if (hits.length === 0) {
				return {content: [{type: "text" as const, text: `No prior AIDB incident record for "${query}".`}]};
			}
			const lines = hits.map((h) => {
				const tag = h.canonical ? "CANONICAL" : "recurrence";
				const fm = [
					h.symptom ? `symptom: ${h.symptom}` : null,
					h.rootCauseCategory ? `category: ${h.rootCauseCategory}` : null,
					h.affectsStack ? `stack: ${h.affectsStack}` : null,
				]
					.filter(Boolean)
					.join(" · ");
				const head = `[${tag}] ${h.path} (matched ${h.matchedIn.join("+")})\n${formatProvenanceLine(h.provenance)}`;
				const body = [fm ? `    ${fm}` : null, h.snippet ? `    ${h.snippet.replace(/\n/g, "\n    ")}` : null]
					.filter(Boolean)
					.join("\n");
				return body ? `${head}\n${body}` : head;
			});
			return {content: [{type: "text" as const, text: `${hits.length} prior record(s):\n\n${lines.join("\n\n")}`}]};
		});
	},
);

registerTool(
	"aidb_disposition_lookup",
	{
		title: "Look up a logbook disposition",
		description:
			"Look up an exact dedupe_key across dispositions and parked entries in every logbook document. " +
			"Returns matching entries with their source documents and reports malformed logbooks as unavailable. Read-only.",
		inputSchema: {
			dedupe_key: z.string().min(1).describe("Exact, case-sensitive disposition dedupe_key."),
		},
	},
	({dedupe_key: dedupeKey}) => {
		return serveRead(deps.resolveReadRoot, async (corpus) => {
			const result = await lookupDisposition({dedupeKey, corpus});
			const documentLines = result.documents.map(formatDispositionDocumentStatus);
			const matches = formatDispositionMatches(result);
			const documents = documentLines.length > 0 ? documentLines.join("\n") : "No logbook documents found.";
			return {
				content: [
					{
						type: "text" as const,
						text: `Exact dedupe_key lookup: ${dedupeKey}\n\nMatches:\n${matches}\n\nDocument read status:\n${documents}`,
					},
				],
			};
		});
	},
);

registerTool(
	"cockpit_handoff",
	{
		title: "Hand the current session off to the Cairn cockpit",
		description:
			"Transfer THIS in-progress session into the Cairn multi-model cockpit, where it becomes the " +
			"orchestrator of a multi-model team. Call this from inside a live session when the user wants the " +
			"cockpit / a multi-model team on the current work. You author a COMPACT handoff summary from your own " +
			"context: it is NOT a transcript replay. Structure `summary` as markdown: the original task, current " +
			"state (what's done / what remains), files touched, open issues/decisions, and the most recent action. " +
			"Keep it tight (under 64 KiB): the cockpit folds it into the orchestrator's system context so it lands " +
			"primed but idle. Pass `cwd` as the absolute working directory so file paths resolve in the cockpit. " +
			"This persists a pickup descriptor the cockpit drains when its window opens (open the cockpit window " +
			"after calling this). It does NOT touch the durable AIDB corpus.",
		inputSchema: {
			summary: z
				.string()
				.describe(
					"Compact handoff markdown authored from your own context: task, current state, files touched, open issues, last action. Not a transcript dump.",
				),
			title: z.string().describe("Short label for the cockpit pickup (e.g. 'CAI-149 cockpit transfer').").default("Session handoff"),
			cwd: z
				.string()
				.describe("Absolute working directory of this session, so the cockpit spawns the orchestrator there.")
				.optional(),
			source: z.string().describe("Writer identity stamped as provenance, e.g. 'warp:claude'.").default("mcp:unknown"),
		},
	},
	async ({summary, title, cwd, source}) => {
		try {
			const result = await writeHandoff({summary, title, cwd, source});
			return {
				content: [
					{
						type: "text" as const,
						text:
							`Handoff staged (${result.bytes} bytes, id ${result.id}). ` +
							`Open the Cairn cockpit window: it will pick this up and seed an orchestrator pane. ` +
							`Then add worker panes and dispatch.`,
					},
				],
			};
		} catch (e) {
			const message = e instanceof Error ? e.message : String(e);
			return {
				isError: true,
				content: [{type: "text" as const, text: formatWriteRefusal("HANDOFF_ERROR", message)}],
			};
		}
	},
);


registerTool(
	"index_status",
	{
		title: "AIDB search index status",
		description:
			"Report the live retrieval-index state: which engine a search is served by right now (hybrid | " +
			"bm25), the corpus doc count, the embedder model id + vector dimension, whether the dense layer is " +
			"degraded (and why), and the on-disk vector-cache size + the last build's cache hit-rate. The " +
			"queryable form of the self-test's `search: … ready` log line. Read-only.",
		inputSchema: {},
	},
	async () => {
		const buildLine = `build: ${BUILD_HASH} @ ${BUILD_TIME}`;
		const result = await serveRead(deps.resolveReadRoot, async (corpus) => {
			const s = await getIndexStatus({corpus});
			const lb = s.vectorCache.lastBuild;
			const lines = [
				buildLine,
				`engine: ${s.engine}`,
				`docs: ${s.docCount}`,
				`embedder: ${s.embedder.model} (${s.embedder.dim}d)${s.embedder.enabled ? "" : ": DISABLED"}`,
				`dense: ${s.dense.degraded ? `DEGRADED (${s.dense.reasonCode}): ${s.dense.reason}` : "ok"}`,
				`vector cache: ${s.vectorCache.size} vectors on disk`,
				lb
					? `last build: ${lb.distinctChunks} chunks, ${lb.cacheHits} cache-hit / ${lb.misses} embedded (${(lb.hitRate * 100).toFixed(0)}% hit-rate)`
					: "last build: none this session",
			];
			return {content: [{type: "text" as const, text: lines.join("\n")}]};
		});
		if (result.isError !== true) return result;
		return {...result, content: result.content.map((part) => ({...part, text: `${buildLine}\n${part.text}`}))};
	},
);

// Enabled only for the host reading process so agents never list or invoke this internal endpoint.
const suggestTopicsInternalTool = server.registerTool(
	SUGGEST_TOPICS_INTERNAL_READ satisfies CairnToolName,
	{
		title: "Internal topic suggestions for staged content",
		description: "Internal host-reader endpoint for post-write topic suggestions.",
		inputSchema: {
			embed_text: z.string().min(1).max(EMBED_CHARS),
		},
	},
	async ({embed_text}) => {
		try {
			const selection = await deps.resolveReadRoot();
			const result = await suggestTopicsForEmbedText({
				embedText: embed_text,
				corpus: {
					aidbRoot: selection.root,
					...(selection.rootIdentity ? {rootIdentity: selection.rootIdentity} : {}),
					...(selection.forceFresh ? {forceFresh: true} : {}),
				},
				...(deps.topicSuggestionReaderWaitMs === undefined ? {} : {waitMs: deps.topicSuggestionReaderWaitMs}),
			});
			return {content: [{type: "text" as const, text: JSON.stringify(result)}]};
		} catch (error) {
			const message = error instanceof Error ? sanitizeFilesystemRefusalMessage(error.message) : "unknown error";
			return {
				content: [{
					type: "text" as const,
					text: JSON.stringify({status: "unavailable", reason: `Topic suggestions are unavailable because ${message}`}),
				}],
			};
		}
	},
);
suggestTopicsInternalTool.enabled = false;
const previousInitialized = server.server.oninitialized;
server.server.oninitialized = () => {
	previousInitialized?.();
	if (server.server.getClientVersion()?.name === CORPUS_READER_MCP_CLIENT_NAME) {
		suggestTopicsInternalTool.enabled = true;
	}
};

}
