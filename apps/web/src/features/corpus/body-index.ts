import {IncrementalBm25Index, type ParsedDoc} from "./core/index.ts";

/**
 * Posting-list updates one slice of body indexing may make before it yields the main thread.
 * A body larger than this runs alone in its own slice.
 */
const BODY_INDEX_SLICE_BUDGET = 8_000;

type BodyIndexSliceEvent = Readonly<{postingUpdates: number; bodies: number}>;

/** Reports each slice to a test observer; production installs none. */
function recordSlice(event: BodyIndexSliceEvent): void {
	const testGlobal = globalThis as typeof globalThis & {
		__CAIRN_BODY_INDEX_TEST_OBSERVER__?: (observed: BodyIndexSliceEvent) => void;
	};
	testGlobal.__CAIRN_BODY_INDEX_TEST_OBSERVER__?.(event);
}

/**
 * What a render reads from a BodyIndex. Every change to the indexed bodies publishes a new
 * object, and no two indexes ever share one, so a memo keyed on it recomputes exactly when the
 * index it names has changed, even when another index has reached the same revision.
 */
export type BodyIndexSnapshot = Readonly<{
	bodyIndex: BodyIndex;
	/** Indexed-body writes published so far; for tests and diagnostics, never a memo key. */
	revision: number;
}>;

/** A BM25 index over one listing's bodies, read by React as an external store. */
export class BodyIndex {
	readonly index: IncrementalBm25Index;
	readonly root: string;
	readonly #indexedBodies = new Map<number, string>();
	readonly #listeners = new Set<() => void>();
	#snapshot: BodyIndexSnapshot;
	#unpublishedWrites = 0;

	constructor(docs: ReadonlyArray<ParsedDoc>, root: string) {
		this.index = new IncrementalBm25Index(docs);
		this.root = root;
		this.#snapshot = {bodyIndex: this, revision: 0};
	}

	/** The body text the index holds for each document index. */
	get indexedBodies(): ReadonlyMap<number, string> {
		return this.#indexedBodies;
	}

	readonly subscribe = (listener: () => void): (() => void) => {
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	};

	readonly getSnapshot = (): BodyIndexSnapshot => this.#snapshot;

	/** Records the text now indexed for a document; readers see it once publish runs. */
	setIndexedBody(documentIndex: number, body: string): void {
		this.#indexedBodies.set(documentIndex, body);
		this.#unpublishedWrites += 1;
	}

	/** Hands subscribers a new snapshot when anything was recorded since the last one. */
	publish(): void {
		if (this.#unpublishedWrites === 0) return;
		this.#snapshot = {bodyIndex: this, revision: this.#snapshot.revision + this.#unpublishedWrites};
		this.#unpublishedWrites = 0;
		for (const listener of [...this.#listeners]) listener();
	}
}

/*
 * Keyed by the listing's document array, which the corpus store keeps stable while the
 * listing is unchanged, so a remounted view reuses the index instead of rebuilding it (CAI-2137).
 */
const bodyIndexes = new WeakMap<ReadonlyArray<ParsedDoc>, BodyIndex>();

export function bodyIndexFor(docs: ReadonlyArray<ParsedDoc>, root: string): BodyIndex {
	const cached = bodyIndexes.get(docs);
	if (cached !== undefined && cached.root === root) return cached;
	const created = new BodyIndex(docs, root);
	bodyIndexes.set(docs, created);
	return created;
}

/**
 * Adds loaded bodies the index lacks or holds stale, stopping before a body would take the
 * slice past its budget, then publishes one snapshot for the slice. Returns true when loaded
 * bodies remain unindexed.
 */
export function indexBodySlice(
	bodyIndex: BodyIndex,
	bodies: ReadonlyMap<string, string>,
	budget: number = BODY_INDEX_SLICE_BUDGET,
): boolean {
	const {index, indexedBodies, root} = bodyIndex;
	let spent = 0;
	let added = 0;
	let remaining = false;
	for (let documentIndex = 0; documentIndex < index.docs.length; documentIndex++) {
		const doc = index.docs[documentIndex];
		if (doc === undefined) continue;
		const bodyKey = `${root}/${doc.path}`;
		// The web body map counts a missed get as a reader demand and reorders its
		// fetch queue, so a walk over every document calls has() first (CAI-1930).
		if (!bodies.has(bodyKey)) continue;
		const body = bodies.get(bodyKey);
		if (body === undefined || indexedBodies.get(documentIndex) === body) continue;
		const prepared = index.prepareBody(documentIndex, body);
		if (prepared === null) {
			bodyIndex.setIndexedBody(documentIndex, body);
			continue;
		}
		if (added > 0 && spent + prepared.postingUpdates > budget) {
			remaining = true;
			break;
		}
		index.addPreparedBody(prepared);
		bodyIndex.setIndexedBody(documentIndex, body);
		spent += prepared.postingUpdates;
		added += 1;
	}
	if (added > 0) recordSlice({postingUpdates: spent, bodies: added});
	bodyIndex.publish();
	return remaining;
}

export type BodyIndexCoverage = Readonly<{
	/** Documents whose indexed text is the body currently held for them. */
	covered: number;
	/** Documents still indexed under a body that has since changed. */
	outdated: number;
}>;

/** How much of the corpus a search over the snapshot's index reflects, given the bodies held now. */
export function bodyIndexCoverage(snapshot: BodyIndexSnapshot, bodies: ReadonlyMap<string, string>): BodyIndexCoverage {
	const {index, indexedBodies, root} = snapshot.bodyIndex;
	let covered = 0;
	let outdated = 0;
	for (let documentIndex = 0; documentIndex < index.docs.length; documentIndex++) {
		const doc = index.docs[documentIndex];
		const indexedBody = indexedBodies.get(documentIndex);
		if (doc === undefined || indexedBody === undefined) continue;
		const bodyKey = `${root}/${doc.path}`;
		// has() first: a missed get counts as a reader demand in the web body map (CAI-1930).
		const heldBody = bodies.has(bodyKey) ? bodies.get(bodyKey) : undefined;
		if (heldBody === indexedBody) covered += 1;
		else outdated += 1;
	}
	return {covered, outdated};
}
