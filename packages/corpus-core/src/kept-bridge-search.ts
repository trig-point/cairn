import type {Corpus} from "./corpus.ts";

export const KEPT_SEARCH_WAIT_MS = 20_000;
export const KEPT_SEARCH_RETENTION_MS = 60 * 60_000;
export const KEPT_SEARCH_MAX_WAITING = 3;
export const STILL_SEARCHING_TEXT = "Still searching. Ask again in a few minutes.";

export function searchQueueFullText(maxWaiting: number): string {
	return `Another search is already running and ${maxWaiting} other searches are waiting. Ask again in a few minutes.`;
}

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
	readonly onBackgroundError?: (error: unknown) => void;
}

export interface KeptSearchRunResult<Value> {
	readonly value: Value;
	readonly corpusId: number;
	readonly cacheable: boolean;
}

export interface KeptSearchCall<Value> {
	readonly tool: string;
	readonly args: Readonly<Record<string, unknown>>;
	readonly signal?: AbortSignal;
	readonly checkCorpusId: () => Promise<number>;
	readonly run: () => Promise<KeptSearchRunResult<Value>>;
}

export type KeptSearchOutcome<Value> =
	| Readonly<{status: "result"; value: Value; madeAt: number; corpusChanged: boolean}>
	| Readonly<{status: "searching"}>
	| Readonly<{status: "queue-full"; maxWaiting: number}>;

const systemTimer: KeptSearchTimer = {
	setTimeout: (callback, delayMs) => setTimeout(callback, delayMs).unref(),
	clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

// WeakMap keys by Corpus["bodies"] so old corpora and chunk indexes can still be garbage collected.
const corpusBodyIds = new WeakMap<Corpus["bodies"], number>();
let nextCorpusBodyId = 1;

export function corpusBodyIdentity(corpus: Corpus): number {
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

export function keptSearchKey(tool: string, args: Readonly<Record<string, unknown>>): string {
	return `${tool}:${canonicalJson(args)}`;
}

function abortReason(signal: AbortSignal): Error {
	if (signal.reason instanceof Error) return signal.reason;
	const error = new Error(typeof signal.reason === "string" ? signal.reason : "Aborted");
	error.name = "AbortError";
	return error;
}

type JobOutcome<Value> =
	| Readonly<{ok: true; value: Value; corpusId: number; cacheable: boolean; madeAt: number}>
	| Readonly<{ok: false; error: unknown}>;

interface ActiveJob<Value> {
	readonly key: string;
	readonly run: () => Promise<KeptSearchRunResult<Value>>;
	readonly waiters: Set<(outcome: JobOutcome<Value>) => void>;
}

interface FinishedEntry<Value> {
	readonly value: Value;
	readonly corpusId: number;
	readonly madeAt: number;
	readonly expiryHandle: unknown;
}

export class KeptSearchStore<Value> {
	readonly #now: () => number;
	readonly #timer: KeptSearchTimer;
	readonly #waitMs: number;
	readonly #retentionMs: number;
	readonly #maxWaiting: number;
	readonly #onBackgroundError: (error: unknown) => void;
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
		this.#pruneExpired();
		const key = keptSearchKey(request.tool, request.args);
		const cached = this.#finished.get(key);
		if (cached !== undefined) {
			const currentCorpusId = await request.checkCorpusId();
			request.signal?.throwIfAborted();
			return {status: "result", value: cached.value, madeAt: cached.madeAt, corpusChanged: currentCorpusId !== cached.corpusId};
		}
		const job = this.#findOrEnqueue(key, request.run);
		if (job === undefined) return {status: "queue-full", maxWaiting: this.#maxWaiting};
		return this.#waitForJob(job, request.signal, request.checkCorpusId);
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
		void Promise.resolve().then(() => job.run()).then(
			(result) => this.#finishJob(job, {ok: true, ...result, madeAt: this.#now()}),
			(error: unknown) => this.#finishJob(job, {ok: false, error}),
		);
	}

	#finishJob(job: ActiveJob<Value>, outcome: JobOutcome<Value>): void {
		if (outcome.ok && outcome.cacheable) this.#storeFinished(job.key, outcome.value, outcome.corpusId, outcome.madeAt);
		else if (!outcome.ok && job.waiters.size === 0) this.#onBackgroundError(outcome.error);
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

	#storeFinished(key: string, value: Value, corpusId: number, madeAt: number): void {
		const previous = this.#finished.get(key);
		if (previous !== undefined) this.#timer.clearTimeout(previous.expiryHandle);
		const expiryHandle = this.#timer.setTimeout(() => {
			if (this.#finished.get(key)?.expiryHandle === expiryHandle) this.#finished.delete(key);
		}, this.#retentionMs);
		this.#finished.set(key, {value, corpusId, madeAt, expiryHandle});
	}

	#pruneExpired(): void {
		const now = this.#now();
		for (const [key, entry] of this.#finished) {
			if (now - entry.madeAt >= this.#retentionMs) {
				this.#timer.clearTimeout(entry.expiryHandle);
				this.#finished.delete(key);
			}
		}
	}

	#waitForJob(job: ActiveJob<Value>, signal: AbortSignal | undefined, checkCorpusId: () => Promise<number>): Promise<KeptSearchOutcome<Value>> {
		return new Promise((resolveCall, rejectCall) => {
			const cleanup = (): void => {
				this.#timer.clearTimeout(waitHandle);
				job.waiters.delete(onDone);
				signal?.removeEventListener("abort", onAbort);
			};
			const onDone = (outcome: JobOutcome<Value>): void => {
				cleanup();
				if (!outcome.ok) { rejectCall(outcome.error); return; }
				if (!outcome.cacheable) { resolveCall({status: "result", value: outcome.value, madeAt: outcome.madeAt, corpusChanged: false}); return; }
				void checkCorpusId().then((currentCorpusId) => {
					if (signal?.aborted) { rejectCall(abortReason(signal)); return; }
					resolveCall({status: "result", value: outcome.value, madeAt: outcome.madeAt, corpusChanged: currentCorpusId !== outcome.corpusId});
				}, rejectCall);
			};
			const onAbort = (): void => {
				cleanup();
				if (signal !== undefined) rejectCall(abortReason(signal));
			};
			const waitHandle = this.#timer.setTimeout(() => { cleanup(); resolveCall({status: "searching"}); }, this.#waitMs);
			job.waiters.add(onDone);
			signal?.addEventListener("abort", onAbort, {once: true});
		});
	}
}

export function createKeptSearchStore<Value>(options?: KeptSearchOptions): KeptSearchStore<Value> {
	return new KeptSearchStore<Value>(options);
}
