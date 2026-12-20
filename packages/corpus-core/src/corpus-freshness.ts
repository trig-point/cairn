/*
 * @cairn/mcp: axis 1 of the corpus freshness readout (CAI-1754).
 *
 * Two axes are never folded together. Axis 1 measures how the local snapshot
 * stands against the tip this machine last fetched. Axis 2 says whether the
 * canonical machine's changes have reached the corpus remote; only the canonical
 * machine can read that from git, so every reader derives it from a collection
 * the canonical connector made (CAI-2069).
 *
 * Pure on purpose: every input arrives as data so the rule can be tabled, and
 * so the MCP rendering layer and the sidecar reader share one implementation
 * instead of two prose readings of the same decision.
 *
 * Evaluation order differs from definition order: snapshot presence and
 * integrity are settled before fetch history means anything. The remaining
 * states then follow the decision's order, so a failed fetch outranks an
 * expired one and the window gates `behind`.
 */

import type {CorpusPublicationResult, CorpusPublicationState} from "@cairn/contract";

/** The per-snapshot metadata file this module parses. */
export const SNAPSHOT_MARKER_FILENAME = ".snapshot.json";

type SnapshotFreshnessState = "current" | "behind" | "diverged" | "unknown";

type SnapshotFreshnessReason =
	| "authoring tree, not a snapshot"
	| "snapshot metadata unreadable"
	| "snapshot modified"
	| "no fetch history"
	| "fetch failed"
	| "fetch expired"
	| "count unavailable";

type FetchOutcome = "fetched" | "unchanged" | "failed" | "skipped";

export interface SnapshotMarker {
	commit: string;
	materializedAt: string;
	fetchedTip: string;
	fetchedAt: string;
}

export interface FetchStatus {
	lastAttemptAt: string;
	lastSuccessAt: string | null;
	outcome: FetchOutcome;
	fetchedTip: string | null;
	error?: string;
}

/** What an ancestry oracle can say about `snapshotCommit..fetchedTip`. */
export type AncestryAnswer =
	| {kind: "ancestor"; behindBy: number}
	| {kind: "not-ancestor"}
	| {kind: "unavailable"; detail?: string};

type AncestryOracle = (snapshotCommit: string, fetchedTip: string) => AncestryAnswer;

export interface SnapshotFreshness {
	state: SnapshotFreshnessState;
	/** Present on every `unknown`, absent on every other state. */
	reason?: SnapshotFreshnessReason;
	/** Present only on `behind`; an `unknown` never carries a count. */
	behindBy?: number;
	/** Carried through a failure or an expiry so the reader can show the last good time. */
	lastSuccessAt?: string | null;
	/** The fetch error string, on `fetch failed` only. */
	error?: string;
	/** Milliseconds since `lastSuccessAt`, on `fetch expired` only. */
	expiredByMs?: number;
}

/** Axis 1 and the snapshot it describes; built with the corpus and cached with it. */
export interface CorpusSnapshotFreshness {
	snapshot: {commit: string; materializedAt: string} | null;
	snapshotFreshness: SnapshotFreshness;
}

/** A sample older than this reads `report-expired`, on the clock of the machine that fixed its time. */
export const PUBLICATION_SAMPLE_LIMIT_MILLISECONDS = 180_000;

/** Every reason a reader states when it holds no collection to derive from. */
export type PublicationNoSampleReason =
	| "no-canonical-machine-configured"
	| "canonical-not-connected"
	| "awaiting-first-report"
	| "canonical-does-not-report"
	| "report-malformed"
	| "config-invalid"
	| "state-root-not-configured"
	| "report-missing"
	| "report-unreadable"
	| "report-unparsable"
	| "report-foreign"
	| "report-future-dated"
	| "corpus-config-missing"
	| "corpus-config-invalid"
	| "read-root-not-observed"
	| "sidecar-not-configured"
	| "sidecar-unreachable"
	| "sidecar-refused-hello"
	| "sidecar-predates-publication"
	| "sidecar-timeout"
	| "sidecar-reply-invalid"
	| "sidecar-error"
	| "client-protocol-19"
	| "no-publication-reader";

type PublicationEvidence =
	| {readonly kind: "sample"; readonly result: CorpusPublicationResult; readonly ageMilliseconds: number}
	| {readonly kind: "no-sample"; readonly reason: PublicationNoSampleReason};

/**
 * The one place `current` is produced: only from a `clean` sample no older than the limit. Every
 * reader calls this with the age as of its own response, so reuse can never outlive the limit.
 */
export function derivePublication(evidence: PublicationEvidence): CorpusPublicationState {
	if (evidence.kind === "no-sample") return {state: "unknown", reason: evidence.reason};
	if (!Number.isFinite(evidence.ageMilliseconds)) return {state: "unknown", reason: "report-expired"};
	const observedAgeMilliseconds = Math.max(0, Math.round(evidence.ageMilliseconds));
	if (observedAgeMilliseconds > PUBLICATION_SAMPLE_LIMIT_MILLISECONDS) {
		return {state: "unknown", reason: "report-expired", observedAgeMilliseconds};
	}
	const result = evidence.result;
	switch (result.kind) {
		case "none-yet":
			return {state: "unknown", reason: "awaiting-first-report"};
		case "clean":
			return {
				state: "current",
				observedAgeMilliseconds,
				commitCheck: result.commitCheck,
				unpublishedCommits: result.unpublishedCommits,
				remoteOnlyCommits: result.remoteOnlyCommits,
			};
		case "lag": {
			const {kind: resultKind, ...lagFields} = result;
			void resultKind;
			return {state: "lag", ...lagFields, observedAgeMilliseconds};
		}
		case "failed":
			return {state: "unknown", reason: result.reason, observedAgeMilliseconds};
	}
}

export interface FreshnessInput {
	/** Null when the root carries no `.snapshot.json`. */
	snapshot: SnapshotMarker | null;
	/** True if a snapshot root could not provide valid `.snapshot.json` bytes. */
	snapshotMetadataUnreadable?: boolean;
	/** True when the materialized tree no longer matches what was installed. */
	snapshotModified?: boolean;
	/** Null when `fetch-status.json` is absent or unparseable. */
	fetchStatus: FetchStatus | null;
	freshnessWindowMinutes: number;
	now: Date;
	ancestry?: AncestryOracle;
}

function unknown(reason: SnapshotFreshnessReason, extra: Partial<SnapshotFreshness> = {}): SnapshotFreshness {
	return {state: "unknown", reason, ...extra};
}

function parsedTime(value: string | null | undefined): number | null {
	if (typeof value !== "string") return null;
	const millis = Date.parse(value);
	return Number.isNaN(millis) ? null : millis;
}

/**
 * Derive axis 1. Every `unknown` names a reason and omits `behindBy`, so a
 * caller can never read a count that was not actually computed.
 */
export function deriveSnapshotFreshness(input: FreshnessInput): SnapshotFreshness {
	const {snapshot, fetchStatus} = input;
	if (snapshot === null) {
		return unknown(input.snapshotMetadataUnreadable === true ? "snapshot metadata unreadable" : "authoring tree, not a snapshot");
	}
	if (input.snapshotModified === true) return unknown("snapshot modified");

	if (fetchStatus === null) return unknown("no fetch history");
	if (fetchStatus.outcome === "failed") {
		const failed: SnapshotFreshness = unknown("fetch failed", {lastSuccessAt: fetchStatus.lastSuccessAt});
		if (typeof fetchStatus.error === "string" && fetchStatus.error.length > 0) failed.error = fetchStatus.error;
		return failed;
	}

	const lastSuccessMillis = parsedTime(fetchStatus.lastSuccessAt);
	if (lastSuccessMillis === null || fetchStatus.fetchedTip === null) return unknown("no fetch history");

	const windowMillis = input.freshnessWindowMinutes * 60_000;
	const elapsedMillis = input.now.getTime() - lastSuccessMillis;
	if (elapsedMillis > windowMillis) {
		return unknown("fetch expired", {
			lastSuccessAt: fetchStatus.lastSuccessAt,
			expiredByMs: elapsedMillis - windowMillis,
		});
	}

	if (snapshot.commit === fetchStatus.fetchedTip) return {state: "current"};

	const answer = input.ancestry?.(snapshot.commit, fetchStatus.fetchedTip) ?? {kind: "unavailable" as const};
	if (answer.kind === "not-ancestor") return {state: "diverged"};
	if (answer.kind === "unavailable") return unknown("count unavailable");
	return {state: "behind", behindBy: answer.behindBy};
}

/** The snapshot half of the `corpus` block a read tool attaches; the tool adds `publication` per response. */
export function deriveCorpusFreshness(input: FreshnessInput): CorpusSnapshotFreshness {
	return {
		snapshot:
			input.snapshot === null
				? null
				: {commit: input.snapshot.commit, materializedAt: input.snapshot.materializedAt},
		snapshotFreshness: deriveSnapshotFreshness(input),
	};
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

/** Returns null rather than throwing: an unreadable marker is a state the table covers. */
export function parseSnapshotMarker(raw: string): SnapshotMarker | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (typeof parsed !== "object" || parsed === null) return null;
	const candidate = parsed as Record<string, unknown>;
	const {commit, materializedAt, fetchedTip, fetchedAt} = candidate;
	if (!isNonEmptyString(commit) || !isNonEmptyString(materializedAt)) return null;
	if (!isNonEmptyString(fetchedTip) || !isNonEmptyString(fetchedAt)) return null;
	return {commit, materializedAt, fetchedTip, fetchedAt};
}

const FETCH_OUTCOMES: readonly FetchOutcome[] = ["fetched", "unchanged", "failed", "skipped"];

function isFetchOutcome(value: unknown): value is FetchOutcome {
	return typeof value === "string" && (FETCH_OUTCOMES as readonly string[]).includes(value);
}

/** Returns null rather than throwing; the caller reports `no fetch history`. */
export function parseFetchStatus(raw: string): FetchStatus | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (typeof parsed !== "object" || parsed === null) return null;
	const candidate = parsed as Record<string, unknown>;
	const {lastAttemptAt, lastSuccessAt, outcome, fetchedTip, error} = candidate;
	if (!isNonEmptyString(lastAttemptAt)) return null;
	if (!isFetchOutcome(outcome)) return null;
	if (lastSuccessAt !== null && !isNonEmptyString(lastSuccessAt)) return null;
	if (fetchedTip !== null && !isNonEmptyString(fetchedTip)) return null;
	const status: FetchStatus = {
		lastAttemptAt,
		lastSuccessAt,
		outcome,
		fetchedTip,
	};
	if (isNonEmptyString(error)) status.error = error;
	return status;
}
