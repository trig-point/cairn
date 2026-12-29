import type {Corpus} from "./corpus.ts";

export const KEPT_SEARCH_WAIT_MS = 20_000;
export const KEPT_SEARCH_RETENTION_MS = 60 * 60_000;
export const KEPT_SEARCH_MAX_WAITING = 3;
export const STILL_SEARCHING_TEXT = "Still searching. Ask again in a few minutes.";

export function searchQueueFullText(): string {
	return "Search queue is full. Ask again in a few minutes.";
}

export type KeptSearchBackgroundErrorSource = "search" | "freshness-check";

export interface KeptSearchTimer {
	setTimeout(callback: () => void, delayMs: number): unknown;
	clearTimeout(handle: unknown): void;
}

export interface KeptSearchOptions {
	readonly now?: () => number;
	readonly timer?: KeptSearchTimer;
	readonly waitMs?: number;
	readonly retentionMs?: number;
	readonly maxWaiting?: number;
	readonly onBackgroundError?: (error: unknown, source: KeptSearchBackgroundErrorSource) => void;
}

export interface KeptSearchRunResult<Value> {
	readonly value: Value;
	readonly corpusId: number | undefined;
	readonly cacheable: boolean;
}

export interface KeptSearchCall<Value> {
	readonly corpusRoot: string;
	readonly tool: string;
	readonly args: Readonly<Record<string, unknown>>;
	readonly signal?: AbortSignal | undefined;
	readonly checkCorpusId: () => Promise<number | undefined>;
	readonly run: () => Promise<KeptSearchRunResult<Value>>;
}

export type KeptSearchOutcome<Value> =
	| Readonly<{status: "result"; value: Value; madeAt: number; corpusUnchanged: boolean; delayed?: boolean}>
	| Readonly<{status: "searching"}>
	| Readonly<{status: "queue-full"}>;

const systemTimer: KeptSearchTimer = {
	setTimeout: (callback, delayMs) => setTimeout(callback, delayMs).unref(),
	clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

// WeakMap keys by Corpus["bodies"] so old corpora and chunk indexes can still be garbage collected.
const corpusBodyIds = new WeakMap<Corpus["bodies"], number>();
let nextCorpusBodyId = 1;

export function corpusBodyIdentity(corpus: Corpus): number | undefined {
	// Non-parse coverage failures mean CorpusCache could not validate the tree against its signature.
	if (corpus.coverageFailures.some((failure) => failure.operation !== "parse")) return undefined;
	let existing = corpusBodyIds.get(corpus.bodies);
	if (existing === undefined) {
		existing = nextCorpusBodyId++;
		corpusBodyIds.set(corpus.bodies, existing);
	}
	return existing;
}

function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	const entries = Object.entries(value as Record<string, unknown>)
		.filter(([, entryValue]) => entryValue !== undefined)
		.sort(([leftKey], [rightKey]) => (leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0));
	return `{${entries.map(([entryKey, entryValue]) => `${JSON.stringify(entryKey)}:${canonicalJson(entryValue)}`).join(",")}}`;
}

export function keptSearchKey(corpusRoot: string, tool: string, args: Readonly<Record<string, unknown>>): string {
	return `${JSON.stringify(corpusRoot)}:${tool}:${canonicalJson(args)}`;
}

function toError(reason: unknown): Error {
	if (reason instanceof Error) return reason;
	return new Error(typeof reason === "string" ? reason : String(reason), {cause: reason});
}

function abortReason(signal: AbortSignal): Error {
	if (signal.reason instanceof Error) return signal.reason;
	const error = new Error(typeof signal.reason === "string" ? signal.reason : "Aborted", {cause: signal.reason});
	error.name = "AbortError";
	return error;
}

type JobOutcome<Value> =
	| Readonly<{ok: true; value: Value; corpusId: number | undefined; cacheable: boolean; madeAt: number; durationMs: number}>
	| Readonly<{ok: false; error: Error; madeAt: number}>;

interface ActiveJob<Value> {
	readonly key: string;
	readonly run: () => Promise<KeptSearchRunResult<Value>>;
	readonly waiters: Set<(outcome: JobOutcome<Value>) => void>;
	startedAt?: number;
}

type FinishedEntry<Value> =
	| Readonly<{kind: "result"; value: Value; corpusId: number | undefined; madeAt: number; expiryHandle: unknown}>
	| Readonly<{kind: "one-shot-result"; value: Value; madeAt: number; expiryHandle: unknown}>
	| Readonly<{kind: "one-shot-error"; error: Error; madeAt: number; expiryHandle: unknown}>;

type StorableEntry<Value> =
	| Readonly<{kind: "result"; value: Value; corpusId: number | undefined; madeAt: number}>
	| Readonly<{kind: "one-shot-result"; value: Value; madeAt: number}>
	| Readonly<{kind: "one-shot-error"; error: Error; madeAt: number}>;

export class KeptSearchStore<Value> {
	readonly #now: () => number;
	readonly #timer: KeptSearchTimer;
	readonly #waitMs: number;
	readonly #retentionMs: number;
	readonly #maxWaiting: number;
	readonly #onBackgroundError: (error: unknown, source: KeptSearchBackgroundErrorSource) => void;
	readonly #finished = new Map<string, FinishedEntry<Value>>();
	readonly #queue: ActiveJob<Value>[] = [];
	#running: ActiveJob<Value> | undefined;

	public constructor(options: KeptSearchOptions = {}) {
		this.#now = options.now ?? (() => Date.now());
		this.#timer = options.timer ?? systemTimer;
		this.#waitMs = options.waitMs ?? KEPT_SEARCH_WAIT_MS;
		this.#retentionMs = options.retentionMs ?? KEPT_SEARCH_RETENTION_MS;
		this.#maxWaiting = options.maxWaiting ?? KEPT_SEARCH_MAX_WAITING;
		this.#onBackgroundError = options.onBackgroundError ?? (() => undefined);
	}

	public async call(request: KeptSearchCall<Value>): Promise<KeptSearchOutcome<Value>> {
		request.signal?.throwIfAborted();
		const deadline = this.#now() + this.#waitMs;
		this.#pruneExpired();
		const key = keptSearchKey(request.corpusRoot, request.tool, request.args);
		const cached = this.#finished.get(key);
		if (cached !== undefined) {
			return this.#serveFinished(key, cached, deadline, request);
		}
		const job = this.#findOrEnqueue(key, request.run);
		if (job === undefined) return {status: "queue-full"};
		return this.#waitForJob(job, deadline, request.signal, request.checkCorpusId);
	}

	async #serveFinished(
		key: string,
		entry: FinishedEntry<Value>,
		deadline: number,
		request: KeptSearchCall<Value>,
	): Promise<KeptSearchOutcome<Value>> {
		if (entry.kind === "one-shot-error") {
			this.#deleteFinished(key, entry);
			throw entry.error;
		}
		if (entry.kind === "one-shot-result") {
			this.#deleteFinished(key, entry);
			return {status: "result", value: entry.value, madeAt: entry.madeAt, corpusUnchanged: false, delayed: true};
		}
		const corpusUnchanged = await this.#isCorpusUnchanged(entry.corpusId, request.checkCorpusId, deadline, request.signal);
		return {status: "result", value: entry.value, madeAt: entry.madeAt, corpusUnchanged};
	}

	#deleteFinished(key: string, entry: FinishedEntry<Value>): void {
		this.#timer.clearTimeout(entry.expiryHandle);
		if (this.#finished.get(key) === entry) this.#finished.delete(key);
	}

	#findOrEnqueue(key: string, run: () => Promise<KeptSearchRunResult<Value>>): ActiveJob<Value> | undefined {
		if (this.#running?.key === key) return this.#running;
		const queued = this.#queue.find((entry) => entry.key === key);
		if (queued !== undefined) return queued;
		const job: ActiveJob<Value> = {key, run, waiters: new Set()};
		if (this.#running === undefined) {
			this.#running = job;
			this.#startJob(job);
			return job;
		}
		if (this.#queue.length >= this.#maxWaiting) return undefined;
		this.#queue.push(job);
		return job;
	}

	#startJob(job: ActiveJob<Value>): void {
		const startedAt = this.#now();
		job.startedAt = startedAt;
		void Promise.resolve().then(() => job.run()).then(
			(result) => {
				const madeAt = this.#now();
				this.#finishJob(job, {ok: true, ...result, madeAt, durationMs: madeAt - startedAt});
			},
			(error: unknown) => this.#finishJob(job, {ok: false, error: toError(error), madeAt: this.#now()}),
		);
	}

	#recordOutcome(job: ActiveJob<Value>, outcome: JobOutcome<Value>): void {
		// Only runs that reach the wait limit stay cached for 60 minutes; fast scans re-run on the next ask.
		if (outcome.ok && outcome.cacheable && outcome.durationMs >= this.#waitMs) {
			this.#storeFinished(job.key, {kind: "result", value: outcome.value, corpusId: outcome.corpusId, madeAt: outcome.madeAt});
			return;
		}
		if (job.waiters.size > 0) return;
		if (outcome.ok) {
			this.#storeFinished(job.key, {kind: "one-shot-result", value: outcome.value, madeAt: outcome.madeAt});
			return;
		}
		this.#onBackgroundError(outcome.error, "search");
		this.#storeFinished(job.key, {kind: "one-shot-error", error: outcome.error, madeAt: outcome.madeAt});
	}

	#finishJob(job: ActiveJob<Value>, outcome: JobOutcome<Value>): void {
		this.#recordOutcome(job, outcome);
		const listeners = [...job.waiters];
		job.waiters.clear();
		for (const notify of listeners) notify(outcome);
		if (this.#running !== job) return;
		this.#running = undefined;
		const nextJob = this.#queue.shift();
		if (nextJob !== undefined) {
			this.#running = nextJob;
			this.#startJob(nextJob);
		}
	}

	#storeFinished(key: string, entry: StorableEntry<Value>): void {
		const previous = this.#finished.get(key);
		if (previous !== undefined) this.#timer.clearTimeout(previous.expiryHandle);
		const expiryHandle = this.#timer.setTimeout(() => {
			if (this.#finished.get(key)?.expiryHandle === expiryHandle) this.#finished.delete(key);
		}, this.#retentionMs);
		this.#finished.set(key, {...entry, expiryHandle});
	}

	#pruneExpired(): void {
		const now = this.#now();
		for (const [key, entry] of this.#finished) {
			if (now - entry.madeAt >= this.#retentionMs) this.#deleteFinished(key, entry);
		}
	}

	#isCorpusUnchanged(
		savedCorpusId: number | undefined,
		checkCorpusId: () => Promise<number | undefined>,
		deadline: number,
		signal: AbortSignal | undefined,
	): Promise<boolean> {
		signal?.throwIfAborted();
		if (savedCorpusId === undefined) return Promise.resolve(false);
		const remainingMs = deadline - this.#now();
		if (remainingMs <= 0) return Promise.resolve(false);
		return new Promise((resolveUnchanged, rejectUnchanged) => {
			let settled = false;
			const cleanup = (): void => {
				this.#timer.clearTimeout(limitHandle);
				signal?.removeEventListener("abort", onAbort);
			};
			const finish = (unchanged: boolean): void => {
				if (settled) return;
				settled = true;
				cleanup();
				resolveUnchanged(unchanged);
			};
			const onAbort = (): void => {
				if (settled) return;
				settled = true;
				cleanup();
				if (signal !== undefined) rejectUnchanged(abortReason(signal));
			};
			const limitHandle = this.#timer.setTimeout(() => finish(false), remainingMs);
			signal?.addEventListener("abort", onAbort, {once: true});
			void Promise.resolve().then(() => checkCorpusId()).then(
				(currentCorpusId) => finish(currentCorpusId !== undefined && currentCorpusId === savedCorpusId),
				(error: unknown) => {
					this.#onBackgroundError(error, "freshness-check");
					finish(false);
				},
			);
		});
	}

	#waitForJob(
		job: ActiveJob<Value>,
		deadline: number,
		signal: AbortSignal | undefined,
		checkCorpusId: () => Promise<number | undefined>,
	): Promise<KeptSearchOutcome<Value>> {
		return new Promise((resolveCall, rejectCall) => {
			const cleanup = (): void => {
				this.#timer.clearTimeout(waitHandle);
				job.waiters.delete(onDone);
				signal?.removeEventListener("abort", onAbort);
			};
			const onDone = (outcome: JobOutcome<Value>): void => {
				cleanup();
				if (!outcome.ok) { rejectCall(outcome.error); return; }
				if (!outcome.cacheable) { resolveCall({status: "result", value: outcome.value, madeAt: outcome.madeAt, corpusUnchanged: false}); return; }
				void this.#isCorpusUnchanged(outcome.corpusId, checkCorpusId, deadline, signal).then(
					(corpusUnchanged) => resolveCall({status: "result", value: outcome.value, madeAt: outcome.madeAt, corpusUnchanged}),
					rejectCall,
				);
			};
			const onAbort = (): void => {
				cleanup();
				if (signal !== undefined) rejectCall(abortReason(signal));
			};
			const waitHandle = this.#timer.setTimeout(() => { cleanup(); resolveCall({status: "searching"}); }, Math.max(0, deadline - this.#now()));
			job.waiters.add(onDone);
			signal?.addEventListener("abort", onAbort, {once: true});
		});
	}
}

export function createKeptSearchStore<Value>(options?: KeptSearchOptions): KeptSearchStore<Value> {
	return new KeptSearchStore<Value>(options);
}
