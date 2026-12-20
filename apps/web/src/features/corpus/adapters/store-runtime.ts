import type { CorpusListingEntryLike } from "./store-mapping.ts";
export interface CorpusRuntimeStore {
	/** Rises on each invalidate: bodies stay on screen, marked stale, and are read again. */
	readonly invalidations: number;
	/** Rises on each clear: every body is dropped at once. */
	readonly clears: number;
	subscribe(listener: () => void): () => void;
	getDocument(
		nodeId: string,
		relativePath: string,
	):
		| {
				kind: "pending" | "document" | "error" | "unknown";
				document?: { content: string };
				code?: string;
		  }
		| undefined;
}

const MAX_CONCURRENT_BODY_READS = 2;
/** Holds the slot across the bridge call, where a synchronous publish re-enters the pump. */
const RESERVED_READ_SLOT = "\u0000reserved-read-slot";

type PendingReadCancellations = Readonly<{
	nodeId: string | undefined;
	cancelDocument: ((nodeId: string, requestId: string) => void) | undefined;
	requestIds: readonly string[];
}>;

export class CorpusHostSelection {
	#nodeId: string | undefined;
	#clears: number | undefined;

	/** Keeps the last host while the transport has none, until a clear drops it with everything else. */
	public update(transportNodeId: string | undefined, clears: number): string | undefined {
		if (clears !== this.#clears) {
			this.#clears = clears;
			this.#nodeId = transportNodeId;
		} else if (transportNodeId !== undefined) this.#nodeId = transportNodeId;
		return this.#nodeId;
	}
}

type BodyDemand = Readonly<{
	onMissing: (relativePath: string) => void;
	onStale: (relativePath: string) => void;
	isStale: (relativePath: string) => boolean;
}>;

class CorpusBodyMap extends Map<string, string> {
	readonly #demand: BodyDemand;

	public constructor(demand: BodyDemand) {
		super();
		this.#demand = demand;
	}

	public override get(key: string): string | undefined {
		const body = super.get(key);
		if (!key.startsWith("/")) return body;
		const relativePath = key.slice(1);
		if (body === undefined) this.#demand.onMissing(relativePath);
		else if (this.#demand.isStale(relativePath)) this.#demand.onStale(relativePath);
		return body;
	}
}

export class CorpusAdapterRuntime {
	#bodies: CorpusBodyMap;
	readonly #listeners = new Set<() => void>();
	readonly #requested = new Set<string>();
	readonly #active = new Map<string, string>();
	readonly #queued: string[] = [];
	// Bodies kept from before a discard: still shown, and read again when next asked for.
	readonly #stale = new Set<string>();
	#unreadable: ReadonlySet<string> = new Set<string>();
	#unconfirmed: ReadonlySet<string> = new Set<string>();
	readonly #request: CorpusRuntimeStore;
	#consumers = 0;
	#seenInvalidations: number;
	#seenClears: number;
	#nodeId: string | undefined;
	#readDocument: ((nodeId: string, relativePath: string) => string | null) | undefined;
	#cancelDocument: ((nodeId: string, requestId: string) => void) | undefined;

	public constructor(store: CorpusRuntimeStore) {
		this.#request = store;
		this.#seenInvalidations = store.invalidations;
		this.#seenClears = store.clears;
		this.#bodies = this.#newBodyMap();
		store.subscribe(() => this.#onStoreChange());
	}

	/**
	 * A fresh Map on every body arrival. The ported consumers memoise on this
	 * reference, so mutating one in place leaves their indexes stale forever.
	 */
	public get bodies(): Map<string, string> {
		return this.#bodies;
	}

	/** Body keys whose latest read settled without a body; any other missing body is still loading. */
	public get unreadable(): ReadonlySet<string> {
		return this.#unreadable;
	}

	/** Body keys still shown from before an invalidate whose re-read failed, so they are not confirmed. */
	public get unconfirmed(): ReadonlySet<string> {
		return this.#unconfirmed;
	}

	public get nodeId(): string | undefined {
		return this.#nodeId;
	}

	public subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Reference count: a selector hook must never dispose work its siblings still need. */
	public acquire(): void {
		this.#consumers += 1;
	}

	public release(): void {
		this.#consumers -= 1;
		if (this.#consumers <= 0) this.dispose();
	}

	public configure(
		nodeId: string | undefined,
		readDocument: (nodeId: string, relativePath: string) => string | null,
		cancelDocument?: (nodeId: string, requestId: string) => void,
	): void {
		// The body key carries no host, so a cached body would be served for the wrong
		// machine's document. Drop the cache and the in-flight work when the host moves.
		if (nodeId !== undefined && this.#nodeId !== undefined && nodeId !== this.#nodeId) {
			this.forgetBodies();
		}
		if (nodeId !== undefined) this.#nodeId = nodeId;
		this.#readDocument = readDocument;
		this.#cancelDocument = cancelDocument;
		this.#pump();
	}

	public enqueueListing(entries: readonly CorpusListingEntryLike[]): void {
		for (const entry of entries) this.ensureBody(entry.relativePath, false);
	}

	public ensureBody(relativePath: string, priority: boolean): void {
		if (this.#nodeId === undefined) return;
		if (this.#bodies.has(this.#bodyKey(relativePath)) && !this.#stale.has(relativePath)) return;
		if (this.#requested.has(relativePath)) {
			// Already known, but a reader click on a path still waiting behind the
			// background fill has to jump the queue rather than be dropped here.
			if (priority) this.#promoteQueued(relativePath);
			return;
		}
		this.#requested.add(relativePath);
		this.#unreadable = withKey(this.#unreadable, this.#bodyKey(relativePath), false);
		if (priority) this.#queued.unshift(relativePath);
		else this.#queued.push(relativePath);
		this.#pump();
	}

	public dispose(): void {
		this.#consumers = 0;
		const pendingCancellations = this.#takePendingReadCancellations();
		this.#listeners.clear();
		this.#sendPendingReadCancellations(pendingCancellations);
	}

	#promoteQueued(relativePath: string): void {
		const queueIndex = this.#queued.indexOf(relativePath);
		if (queueIndex <= 0) return;
		this.#queued.splice(queueIndex, 1);
		this.#queued.unshift(relativePath);
	}

	#onStoreChange(): void {
		const cleared = this.#request.clears !== this.#seenClears;
		const invalidated = this.#request.invalidations !== this.#seenInvalidations;
		this.#seenClears = this.#request.clears;
		this.#seenInvalidations = this.#request.invalidations;
		if (cleared) this.forgetBodies(false);
		else if (invalidated) this.#forgetReads();
		this.#settleResponses();
	}

	// The discarded request ids may belong to a closed connection, so nothing is cancelled; a late
	// reply is dropped by the store. Loaded bodies stay on screen and are read again when next asked for.
	#forgetReads(): void {
		this.#takePendingReadCancellations();
		for (const key of this.#bodies.keys()) this.#stale.add(key.slice(1));
		this.#unreadable = new Set<string>();
		this.#unconfirmed = new Set<string>();
		this.#bodies = this.#newBodyMap(this.#bodies);
		this.#publish();
	}

	/**
	 * Drops every body, for a clear, a host change or a host that now answers no corpus. A clear sends
	 * no cancellation, since its request ids may belong to a closed connection.
	 */
	public forgetBodies(cancelReads = true): void {
		const pendingCancellations = this.#takePendingReadCancellations();
		if (cancelReads) this.#sendPendingReadCancellations(pendingCancellations);
		this.#stale.clear();
		this.#unreadable = new Set<string>();
		this.#unconfirmed = new Set<string>();
		this.#bodies = this.#newBodyMap();
		this.#publish();
	}

	#takePendingReadCancellations(): PendingReadCancellations {
		const pendingCancellations = {
			nodeId: this.#nodeId,
			cancelDocument: this.#cancelDocument,
			requestIds: [...this.#active.values()].filter((requestId) => requestId !== RESERVED_READ_SLOT),
		};
		this.#queued.length = 0;
		this.#requested.clear();
		this.#active.clear();
		return pendingCancellations;
	}

	#sendPendingReadCancellations(pendingCancellations: PendingReadCancellations): void {
		if (pendingCancellations.nodeId === undefined || pendingCancellations.cancelDocument === undefined) return;
		for (const requestId of pendingCancellations.requestIds) {
			pendingCancellations.cancelDocument(pendingCancellations.nodeId, requestId);
		}
	}

	#newBodyMap(previous?: CorpusBodyMap): CorpusBodyMap {
		const bodyMap = new CorpusBodyMap({
			onMissing: (relativePath) => this.ensureBody(relativePath, true),
			onStale: (relativePath) => this.ensureBody(relativePath, false),
			isStale: (relativePath) => this.#stale.has(relativePath),
		});
		if (previous !== undefined) {
			for (const [key, value] of previous.entries()) bodyMap.set(key, value);
		}
		return bodyMap;
	}

	#bodyKey(relativePath: string): string {
		return `/${relativePath}`;
	}

	#pump(): void {
		if (this.#readDocument === undefined || this.#nodeId === undefined) return;
		while (this.#active.size < MAX_CONCURRENT_BODY_READS && this.#queued.length > 0) {
			const relativePath = this.#queued.shift();
			if (relativePath === undefined) return;
			this.#active.set(relativePath, RESERVED_READ_SLOT);
			const requestId = this.#readDocument(this.#nodeId, relativePath);
			// A dispose or host change inside the bridge call already dropped this slot.
			if (this.#active.get(relativePath) !== RESERVED_READ_SLOT) continue;
			if (requestId === null) this.#active.delete(relativePath);
			else this.#active.set(relativePath, requestId);
		}
	}

	#settleResponses(): void {
		if (this.#nodeId === undefined) return;
		let changed = false;
		for (const relativePath of this.#active.keys()) {
			const state = this.#request.getDocument(this.#nodeId, relativePath);
			if (state?.kind === "error" && state.code === "no-corpus") {
				this.#dropBodiesOfGoneCorpus();
				return;
			}
			if (state?.kind === "document") {
				changed = this.#acceptBody(relativePath, state.document) || changed;
				this.#active.delete(relativePath);
			} else if (state?.kind === "error" || state?.kind === "unknown") {
				this.#active.delete(relativePath);
				changed = this.#markReadFailed(relativePath) || changed;
			}
		}
		this.#pump();
		if (changed) this.#publish();
	}

	// The corpus is gone: no body kept from it may stay on screen, and what was asked stays asked
	// until the next invalidate or clear, so a reader still mounted does not ask again in a loop.
	#dropBodiesOfGoneCorpus(): void {
		this.#queued.length = 0;
		this.#active.clear();
		this.#stale.clear();
		this.#unreadable = new Set<string>();
		this.#unconfirmed = new Set<string>();
		this.#bodies = this.#newBodyMap();
		this.#publish();
	}

	#acceptBody(relativePath: string, document: { content: string } | undefined): boolean {
		if (document === undefined) return false;
		this.#stale.delete(relativePath);
		this.#unconfirmed = withKey(this.#unconfirmed, this.#bodyKey(relativePath), false);
		this.#bodies = this.#newBodyMap(this.#bodies);
		this.#bodies.set(this.#bodyKey(relativePath), document.content);
		return true;
	}

	// A kept body stays as the last confirmed one, marked unconfirmed; with none kept, the path is unreadable.
	#markReadFailed(relativePath: string): boolean {
		const key = this.#bodyKey(relativePath);
		const before = [this.#unconfirmed, this.#unreadable];
		if (this.#bodies.has(key)) this.#unconfirmed = withKey(this.#unconfirmed, key, true);
		else this.#unreadable = withKey(this.#unreadable, key, true);
		return before[0] !== this.#unconfirmed || before[1] !== this.#unreadable;
	}

	#publish(): void {
		for (const listener of this.#listeners) listener();
	}
}

// A new set only when membership changes, so subscribers see a new reference exactly then.
function withKey(keys: ReadonlySet<string>, key: string, present: boolean): ReadonlySet<string> {
	if (keys.has(key) === present) return keys;
	const next = new Set(keys);
	if (present) next.add(key);
	else next.delete(key);
	return next;
}
