/*
 * The additive-judging runner (design D1; the runner contract in queries/judge-prompt-v1.md): one
 * query, one whole document, one call per seat; a strict answer check; a failed call is retried and
 * never stored; every stored grade names its seat, model, prompt version and time; a grade already
 * stored for a (query, document, judge, prompt version) is never asked for again, so a crashed run resumes.
 */
import {createHash} from "node:crypto";
import {existsSync} from "node:fs";
import {appendFile, readFile, truncate} from "node:fs/promises";
import {basename} from "node:path";
import {z} from "zod";

import {EvalError} from "./errors.ts";
import {GRADES, type Grade} from "./inputs.ts";

export interface JudgePrompt {
	/** From the file name, `judge-prompt-v1.md` gives `v1`; every stored grade records it. */
	readonly version: string;
	readonly templateDigest: string;
	readonly template: string;
}

const PLACEHOLDERS = ["{{query}}", "{{path}}", "{{document}}"] as const;

/** The template is the first `text` fence after the "## Prompt template" heading. */
export function parseJudgePrompt(markdown: string, version: string): JudgePrompt {
	const section = markdown.split(/^## Prompt template$/m)[1];
	const fence = section === undefined ? null : /^```text\n([\s\S]*?)\n```$/m.exec(section);
	if (fence === null) throw new EvalError("JUDGE_PROMPT_INVALID", `judge prompt ${version} has no text fence under "## Prompt template"`);
	const template = fence[1];
	for (const placeholder of PLACEHOLDERS) {
		if (template.split(placeholder).length !== 2) throw new EvalError("JUDGE_PROMPT_INVALID", `judge prompt ${version} must hold ${placeholder} exactly once`);
	}
	return {version, templateDigest: `sha256:${createHash("sha256").update(template).digest("hex")}`, template};
}

export async function loadJudgePrompt(path: string): Promise<JudgePrompt> {
	const version = /^judge-prompt-(v\d+)\.md$/.exec(basename(path));
	if (version === null) throw new EvalError("JUDGE_PROMPT_INVALID", `${path} is not named judge-prompt-v<N>.md`);
	let markdown: string;
	try {
		markdown = await readFile(path, "utf8");
	} catch (error) {
		throw new EvalError("JUDGE_PROMPT_INVALID", `${path}: ${(error as Error).message}`);
	}
	return parseJudgePrompt(markdown, version[1]);
}

/** One pass, so a document holding `{{query}}` or `$&` is sent exactly as written. */
export function renderPrompt(template: string, fields: {readonly query: string; readonly path: string; readonly document: string}): string {
	return template.replace(/\{\{(query|path|document)\}\}/g, (_match, name: "query" | "path" | "document") => fields[name]);
}

export type AnswerFailure = "not-json" | "wrong-shape" | "empty-quote" | "unmatched-quote" | "tool-use";

export type AnswerCheck =
	| {readonly ok: true; readonly reason: string; readonly quote: string; readonly grade: Grade}
	| {readonly ok: false; readonly failure: AnswerFailure; readonly detail: string};

const ANSWER_KEYS = ["reason", "quote", "grade"];

export function collapseWhitespace(text: string): string {
	return text.replace(/\s+/g, " ");
}

/** The contract's output check: exactly the object, keys in order, and a supporting quote found verbatim for grade 1 or 2. */
export function checkAnswer(answer: string, document: {readonly path: string; readonly text: string}): AnswerCheck {
	let value: unknown;
	try {
		value = JSON.parse(answer.trim());
	} catch {
		return {ok: false, failure: "not-json", detail: answer.slice(0, 300)};
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) return {ok: false, failure: "not-json", detail: answer.slice(0, 300)};
	const record = value as Record<string, unknown>;
	const keys = Object.keys(record);
	if (keys.length !== ANSWER_KEYS.length || keys.some((key, index) => key !== ANSWER_KEYS[index])) {
		return {ok: false, failure: "wrong-shape", detail: `keys ${JSON.stringify(keys)}`};
	}
	const {reason, quote, grade} = record;
	if (typeof reason !== "string" || typeof quote !== "string" || !GRADES.includes(grade as Grade)) {
		return {ok: false, failure: "wrong-shape", detail: answer.slice(0, 300)};
	}
	if (grade !== 0) {
		const needle = collapseWhitespace(quote).trim();
		if (needle.length === 0) return {ok: false, failure: "empty-quote", detail: `grade ${String(grade)} with an empty quote`};
		if (!collapseWhitespace(document.text).includes(needle) && !collapseWhitespace(document.path).includes(needle)) {
			return {ok: false, failure: "unmatched-quote", detail: quote.slice(0, 300)};
		}
	}
	return {ok: true, reason, quote, grade: grade as Grade};
}

export const SEAT_NAMES = ["claude", "sonnet", "codex", "grok", "muse"] as const;
export type SeatName = (typeof SEAT_NAMES)[number];

export type SeatFailure = "exit" | "timeout" | "rate-limit" | "too-long" | "seat-error";

/** A seat call that produced no answer to check; `too-long` is the contract's named length refusal and is not retried. */
export class SeatCallError extends Error {
	readonly kind: SeatFailure;

	constructor(kind: SeatFailure, message: string) {
		super(`${kind}: ${message}`);
		this.name = "SeatCallError";
		this.kind = kind;
	}
}

export interface TokenUsage {
	readonly input: number | null;
	readonly output: number | null;
	readonly total: number;
	/** Input tokens served from the provider's cache, where the seat reports them; they bill at a lower rate. */
	readonly cached?: number;
}

/** The share of the seat's plan windows used so far, where the seat reports it (Claude does). */
export interface PlanUtilization {
	readonly fiveHour: number | null;
	readonly sevenDay: number | null;
}

export interface SeatAnswer {
	readonly text: string;
	readonly usage: TokenUsage | null;
	/** Tool calls the seat's own output shows; any above zero breaks "tools off" and is reported. */
	readonly toolCalls: number;
	readonly plan: PlanUtilization | null;
	/** The model id the provider says served the call, where the seat reports it (an alias can move). */
	readonly servedModel?: string;
}

export interface Seat {
	readonly name: SeatName;
	readonly model: string;
	/** What the seat ran with, temperature included where the CLI does not expose it. */
	readonly settings: Readonly<Record<string, string>>;
	call(prompt: string): Promise<SeatAnswer>;
}

const storedGradeSchema = z.strictObject({
	query_id: z.string().min(1),
	doc: z.string().min(1),
	judge: z.enum(SEAT_NAMES),
	model: z.string().min(1),
	prompt_version: z.string().min(1),
	prompt_digest: z.string().min(1),
	graded_at: z.string().min(1),
	grade: z.union([z.literal(0), z.literal(1), z.literal(2)]),
	reason: z.string(),
	quote: z.string(),
	attempts: z.number().int().positive(),
	settings: z.record(z.string(), z.string()),
	served_model: z.string().min(1).optional(),
});

export type StoredGrade = z.infer<typeof storedGradeSchema>;

/** A grade under a new prompt version is a new grade, not a regrade of the old one. */
function gradeKey(queryId: string, doc: string, judge: string, promptVersion: string): string {
	return JSON.stringify([queryId, doc, judge, promptVersion]);
}

/**
 * The per-judge grades file, JSON Lines, append only. Appends are serialized so concurrent workers
 * never interleave a line. A crash can leave one torn final line, which opening drops.
 */
export class GradeStore {
	readonly path: string;
	/** True when opening dropped a torn final line left by a crash mid-append. */
	readonly droppedTornLine: boolean;
	private readonly grades: Map<string, StoredGrade>;
	private pending: Promise<void> = Promise.resolve();

	private constructor(path: string, grades: Map<string, StoredGrade>, droppedTornLine: boolean) {
		this.path = path;
		this.grades = grades;
		this.droppedTornLine = droppedTornLine;
	}

	static async open(path: string): Promise<GradeStore> {
		if (!existsSync(path)) return new GradeStore(path, new Map(), false);
		let text = await readFile(path, "utf8");
		let droppedTornLine = false;
		const lastNewline = text.lastIndexOf("\n");
		const tail = text.slice(lastNewline + 1);
		if (tail.length > 0) {
			let complete = true;
			try {
				storedGradeSchema.parse(JSON.parse(tail));
			} catch {
				complete = false;
			}
			if (complete) {
				await appendFile(path, "\n", "utf8");
				text += "\n";
			} else {
				await truncate(path, Buffer.byteLength(text.slice(0, lastNewline + 1), "utf8"));
				text = text.slice(0, lastNewline + 1);
				droppedTornLine = true;
			}
		}
		const grades = new Map<string, StoredGrade>();
		text.split("\n").forEach((line, index) => {
			if (line.trim().length === 0) return;
			let parsed: StoredGrade;
			try {
				parsed = storedGradeSchema.parse(JSON.parse(line));
			} catch (error) {
				throw new EvalError("INVALID_GRADES_FILE", `${path}:${index + 1}: ${(error as Error).message.slice(0, 300)}`);
			}
			const key = gradeKey(parsed.query_id, parsed.doc, parsed.judge, parsed.prompt_version);
			if (grades.has(key)) {
				throw new EvalError("DUPLICATE_GRADE", `${path}:${index + 1}: ${parsed.judge} already graded ${parsed.query_id} ${parsed.doc} under prompt ${parsed.prompt_version}`);
			}
			grades.set(key, parsed);
		});
		return new GradeStore(path, grades, droppedTornLine);
	}

	/**
	 * Reads the grades another process may still be appending to, without touching the file: a torn
	 * final line is skipped in memory, never truncated, so the writer's next append stays whole.
	 */
	static async snapshot(path: string): Promise<StoredGrade[]> {
		let text: string;
		try {
			text = await readFile(path, "utf8");
		} catch (error) {
			throw new EvalError("FILE_UNREADABLE", `${path}: ${(error as Error).message}`);
		}
		const complete = text.slice(0, text.lastIndexOf("\n") + 1);
		return complete
			.split("\n")
			.filter((line) => line.trim().length > 0)
			.map((line, index) => {
				try {
					return storedGradeSchema.parse(JSON.parse(line));
				} catch (error) {
					throw new EvalError("INVALID_GRADES_FILE", `${path}:${index + 1}: ${(error as Error).message.slice(0, 300)}`);
				}
			});
	}

	has(queryId: string, doc: string, judge: string, promptVersion: string): boolean {
		return this.grades.has(gradeKey(queryId, doc, judge, promptVersion));
	}

	all(): StoredGrade[] {
		return [...this.grades.values()];
	}

	/** Labels are additive: a second grade from the same judge for the same pair is refused, never overwritten. */
	add(grade: StoredGrade): Promise<void> {
		const row = storedGradeSchema.parse(grade);
		const key = gradeKey(row.query_id, row.doc, row.judge, row.prompt_version);
		if (this.grades.has(key)) {
			return Promise.reject(new EvalError("DUPLICATE_GRADE", `${row.judge} already graded ${row.query_id} ${row.doc} under prompt ${row.prompt_version}`));
		}
		this.grades.set(key, row);
		const write = this.pending.then(() => appendFile(this.path, `${JSON.stringify(row)}\n`, "utf8"));
		this.pending = write.catch(() => undefined);
		return write;
	}
}

export interface CallEvent {
	readonly at: string;
	readonly judge: SeatName;
	readonly query_id: string;
	readonly doc: string;
	readonly attempt: number;
	readonly outcome: "graded" | AnswerFailure | SeatFailure;
	readonly elapsed_ms: number;
	readonly usage: TokenUsage | null;
	readonly tool_calls: number;
	readonly plan_utilization: PlanUtilization | null;
	readonly detail: string;
}

/** Every call, graded or failed, for timing, retry, rate-limit and token counts. Serialized like the grades. */
export class CallLog {
	private pending: Promise<void> = Promise.resolve();

	constructor(readonly path: string) {}

	record(event: CallEvent): Promise<void> {
		const write = this.pending.then(() => appendFile(this.path, `${JSON.stringify(event)}\n`, "utf8"));
		this.pending = write.catch(() => undefined);
		return write;
	}
}

export interface JudgeTask {
	readonly queryId: string;
	readonly query: string;
	readonly doc: string;
}

export interface JudgingOptions {
	readonly tasks: readonly JudgeTask[];
	readonly seats: readonly Seat[];
	readonly concurrency: Readonly<Partial<Record<SeatName, number>>>;
	readonly prompt: JudgePrompt;
	readonly readDocument: (doc: string) => Promise<string>;
	readonly store: GradeStore;
	readonly log: CallLog;
	/** Milliseconds from any fixed origin; only differences are used. */
	readonly clock: () => number;
	readonly now: () => Date;
	readonly sleep: (ms: number) => Promise<void>;
	readonly maxAttempts: number;
	/** A seat that rate-limits this many calls in a row stops taking pairs, so a run does not burn its plan on refusals. */
	readonly rateLimitStop: number;
}

export interface SeatOutcome {
	readonly graded: number;
	readonly alreadyStored: number;
	readonly failed: readonly {readonly queryId: string; readonly doc: string; readonly lastFailure: string}[];
	readonly stoppedForRateLimit: boolean;
	readonly notAttempted: number;
}

/** Back off longer on a rate limit than on a bad answer; attempt is 1-based. */
export function retryDelayMs(attempt: number, failure: AnswerFailure | SeatFailure): number {
	if (failure === "rate-limit") return 60_000 * attempt;
	if (failure === "timeout" || failure === "exit" || failure === "seat-error") return 10_000 * attempt;
	return 2_000 * attempt;
}

async function eachWithConcurrency<Item>(items: readonly Item[], limit: number, stop: () => boolean, work: (item: Item) => Promise<void>): Promise<number> {
	let next = 0;
	const worker = async () => {
		while (next < items.length && !stop()) {
			const item = items[next++];
			await work(item);
		}
	};
	await Promise.all(Array.from({length: Math.max(1, Math.min(limit, items.length))}, worker));
	return items.length - next;
}

type AttemptResult = {readonly kind: "graded"} | {readonly kind: AnswerFailure | SeatFailure; readonly failure: string};

/** One call for one pair: stores the grade when the answer passes, and logs the call either way. */
async function attemptGrade(seat: Seat, options: JudgingOptions, task: JudgeTask, document: {prompt: string; text: string}, attempt: number): Promise<AttemptResult> {
	const started = options.clock();
	const event = {judge: seat.name, query_id: task.queryId, doc: task.doc, attempt};
	let answer: SeatAnswer;
	try {
		answer = await seat.call(document.prompt);
	} catch (error) {
		if (!(error instanceof SeatCallError)) throw error;
		const elapsed = options.clock() - started;
		await options.log.record({...event, at: options.now().toISOString(), outcome: error.kind, elapsed_ms: elapsed, usage: null, tool_calls: 0, plan_utilization: null, detail: error.message.slice(0, 500)});
		return {kind: error.kind, failure: error.kind === "too-long" ? `DOCUMENT_TOO_LONG: ${error.message}` : error.message};
	}
	const elapsed = options.clock() - started;
	// grok keeps server-side X search that no flag removes; a grade made with any tool is not stored.
	const check: AnswerCheck =
		answer.toolCalls > 0 ? {ok: false, failure: "tool-use", detail: `${answer.toolCalls} tool calls`} : checkAnswer(answer.text, {path: task.doc, text: document.text});
	const at = options.now().toISOString();
	await options.log.record({
		...event,
		at,
		outcome: check.ok ? "graded" : check.failure,
		elapsed_ms: elapsed,
		usage: answer.usage,
		tool_calls: answer.toolCalls,
		plan_utilization: answer.plan,
		detail: check.ok ? "" : check.detail,
	});
	if (!check.ok) return {kind: check.failure, failure: `${check.failure}: ${check.detail}`};
	await options.store.add({
		query_id: task.queryId,
		doc: task.doc,
		judge: seat.name,
		model: seat.model,
		prompt_version: options.prompt.version,
		prompt_digest: options.prompt.templateDigest,
		graded_at: at,
		grade: check.grade,
		reason: check.reason,
		quote: check.quote,
		attempts: attempt,
		settings: {...seat.settings},
		...(answer.servedModel === undefined ? {} : {served_model: answer.servedModel}),
	});
	return {kind: "graded"};
}

async function judgeWithSeat(seat: Seat, options: JudgingOptions): Promise<SeatOutcome> {
	const pending = options.tasks.filter((task) => !options.store.has(task.queryId, task.doc, seat.name, options.prompt.version));
	const failed: {queryId: string; doc: string; lastFailure: string}[] = [];
	let graded = 0;
	let consecutiveRateLimits = 0;
	const stop = () => consecutiveRateLimits >= options.rateLimitStop;
	const limit = options.concurrency[seat.name] ?? 1;
	const notAttempted = await eachWithConcurrency(pending, limit, stop, async (task) => {
		const text = await options.readDocument(task.doc);
		const prompt = renderPrompt(options.prompt.template, {query: task.query, path: task.doc, document: text});
		let lastFailure = "not attempted: the seat stopped after repeated rate limits";
		for (let attempt = 1; attempt <= options.maxAttempts && !stop(); attempt++) {
			const result = await attemptGrade(seat, options, task, {prompt, text}, attempt);
			consecutiveRateLimits = result.kind === "rate-limit" ? consecutiveRateLimits + 1 : 0;
			if (result.kind === "graded") {
				graded++;
				return;
			}
			lastFailure = result.failure;
			if (result.kind === "too-long" || stop()) break;
			await options.sleep(retryDelayMs(attempt, result.kind));
		}
		failed.push({queryId: task.queryId, doc: task.doc, lastFailure: lastFailure.slice(0, 500)});
	});
	return {graded, alreadyStored: options.tasks.length - pending.length, failed, stoppedForRateLimit: stop(), notAttempted};
}

/** Seats run side by side, each with its own concurrency. The outcome lists every pair a seat failed or never reached. */
export async function runJudging(options: JudgingOptions): Promise<Record<string, SeatOutcome>> {
	const outcomes = await Promise.all(options.seats.map(async (seat) => [seat.name, await judgeWithSeat(seat, options)] as const));
	return Object.fromEntries(outcomes);
}
