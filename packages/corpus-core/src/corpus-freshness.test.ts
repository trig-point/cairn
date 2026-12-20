import {describe, expect, it, vi} from "vitest";
import {
	type AncestryAnswer,
	type FetchStatus,
	type SnapshotMarker,
	deriveCorpusFreshness,
	deriveSnapshotFreshness,
	parseFetchStatus,
	parseSnapshotMarker,
} from "./corpus-freshness.ts";

const SNAPSHOT_SHA = "1111111111111111111111111111111111111111";
const TIP_SHA = "2222222222222222222222222222222222222222";
const NOW = new Date("2026-09-14T12:00:00.000Z");
const WINDOW_MINUTES = 15;

function marker(commit = SNAPSHOT_SHA): SnapshotMarker {
	return {
		commit,
		materializedAt: "2026-09-14T11:50:00.000Z",
		fetchedTip: commit,
		fetchedAt: "2026-09-14T11:50:00.000Z",
	};
}

function status(overrides: Partial<FetchStatus> = {}): FetchStatus {
	return {
		lastAttemptAt: "2026-09-14T11:55:00.000Z",
		lastSuccessAt: "2026-09-14T11:55:00.000Z",
		outcome: "fetched",
		fetchedTip: SNAPSHOT_SHA,
		...overrides,
	};
}

function derive(overrides: {
	snapshot?: SnapshotMarker | null;
	snapshotModified?: boolean;
	fetchStatus?: FetchStatus | null;
	ancestry?: (snapshotCommit: string, fetchedTip: string) => AncestryAnswer;
	now?: Date;
}) {
	return deriveSnapshotFreshness({
		snapshot: overrides.snapshot === undefined ? marker() : overrides.snapshot,
		fetchStatus: overrides.fetchStatus === undefined ? status() : overrides.fetchStatus,
		freshnessWindowMinutes: WINDOW_MINUTES,
		now: overrides.now ?? NOW,
		...(overrides.snapshotModified === undefined ? {} : {snapshotModified: overrides.snapshotModified}),
		...(overrides.ancestry === undefined ? {} : {ancestry: overrides.ancestry}),
	});
}

describe("axis 1 derivation table", () => {
	it("reports the authoring tree when there is no snapshot marker", () => {
		expect(derive({snapshot: null})).toStrictEqual({state: "unknown", reason: "authoring tree, not a snapshot"});
	});

	it("reports a modified snapshot ahead of anything about fetch history", () => {
		expect(derive({snapshotModified: true, fetchStatus: null})).toStrictEqual({
			state: "unknown",
			reason: "snapshot modified",
		});
	});

	it("reports no fetch history when the status file is absent", () => {
		expect(derive({fetchStatus: null})).toStrictEqual({state: "unknown", reason: "no fetch history"});
	});

	it("reports no fetch history when no run has ever succeeded", () => {
		expect(derive({fetchStatus: status({lastSuccessAt: null, fetchedTip: null, outcome: "skipped"})})).toStrictEqual({
			state: "unknown",
			reason: "no fetch history",
		});
	});

	it("reports a failed fetch, keeps the prior success, and never consults the clone", () => {
		const ancestry = vi.fn<(a: string, b: string) => AncestryAnswer>(() => ({kind: "unavailable"}));
		const result = derive({
			fetchStatus: status({outcome: "failed", error: "ssh: connect to host github.com port 22: timed out"}),
			ancestry,
		});
		expect(result).toStrictEqual({
			state: "unknown",
			reason: "fetch failed",
			lastSuccessAt: "2026-09-14T11:55:00.000Z",
			error: "ssh: connect to host github.com port 22: timed out",
		});
		expect(ancestry).not.toHaveBeenCalled();
	});

	it("treats a last success exactly at the window edge as inside it", () => {
		expect(derive({fetchStatus: status({lastSuccessAt: "2026-09-14T11:45:00.000Z"})})).toStrictEqual({
			state: "current",
		});
	});

	it("expires one millisecond past the edge", () => {
		const result = derive({fetchStatus: status({lastSuccessAt: "2026-09-14T11:44:59.999Z"})});
		expect(result.reason).toBe("fetch expired");
		expect(result.expiredByMs).toBe(1);
	});

	it("treats an unparseable last success as no history at all", () => {
		expect(derive({fetchStatus: status({lastSuccessAt: "not a date"})})).toStrictEqual({
			state: "unknown",
			reason: "no fetch history",
		});
	});

	it("treats a fetched outcome with no tip as no history", () => {
		expect(derive({fetchStatus: status({fetchedTip: null})})).toStrictEqual({
			state: "unknown",
			reason: "no fetch history",
		});
	});

	it("reports a failed fetch with no error string and no prior success", () => {
		expect(derive({fetchStatus: status({outcome: "failed", lastSuccessAt: null, fetchedTip: null})})).toStrictEqual({
			state: "unknown",
			reason: "fetch failed",
			lastSuccessAt: null,
		});
	});

	it("drops an empty error string rather than reporting a blank reason", () => {
		expect(derive({fetchStatus: status({outcome: "failed", error: ""})})).toStrictEqual({
			state: "unknown",
			reason: "fetch failed",
			lastSuccessAt: "2026-09-14T11:55:00.000Z",
		});
	});

	it("passes the snapshot commit and the fetched tip to the oracle, in that order", () => {
		const seen: string[][] = [];
		derive({
			fetchStatus: status({fetchedTip: TIP_SHA}),
			ancestry: (snapshotCommit, fetchedTip) => {
				seen.push([snapshotCommit, fetchedTip]);
				return {kind: "ancestor", behindBy: 1};
			},
		});
		expect(seen).toStrictEqual([[SNAPSHOT_SHA, TIP_SHA]]);
	});

	it("reports behind 0 as a completed comparison, never as current", () => {
		expect(
			derive({fetchStatus: status({fetchedTip: TIP_SHA}), ancestry: () => ({kind: "ancestor", behindBy: 0})}),
		).toStrictEqual({state: "behind", behindBy: 0});
	});

	it("still reports a modified snapshot when the fetch itself is healthy", () => {
		expect(derive({snapshotModified: true})).toStrictEqual({state: "unknown", reason: "snapshot modified"});
	});

	it("treats snapshotModified false as not modified", () => {
		expect(derive({snapshotModified: false})).toStrictEqual({state: "current"});
	});

	it("reports an expired fetch once the last success falls outside the window", () => {
		const result = derive({fetchStatus: status({lastSuccessAt: "2026-09-14T11:40:00.000Z"})});
		expect(result.state).toBe("unknown");
		expect(result.reason).toBe("fetch expired");
		expect(result.expiredByMs).toBe(5 * 60_000);
		expect(result.lastSuccessAt).toBe("2026-09-14T11:40:00.000Z");
	});

	it("reports current when the snapshot commit is the fetched tip inside the window", () => {
		expect(derive({})).toStrictEqual({state: "current"});
	});

	it("reports diverged with no count when the snapshot is not an ancestor", () => {
		const result = derive({fetchStatus: status({fetchedTip: TIP_SHA}), ancestry: () => ({kind: "not-ancestor"})});
		expect(result).toStrictEqual({state: "diverged"});
		expect(result).not.toHaveProperty("behindBy");
	});

	it("reports behind N only for an ancestor inside the window", () => {
		const result = derive({
			fetchStatus: status({fetchedTip: TIP_SHA}),
			ancestry: () => ({kind: "ancestor", behindBy: 3}),
		});
		expect(result).toStrictEqual({state: "behind", behindBy: 3});
	});

	it("never reports behind past the window, even for a known ancestor", () => {
		const ancestry = vi.fn<(a: string, b: string) => AncestryAnswer>(() => ({kind: "ancestor", behindBy: 3}));
		const result = derive({
			fetchStatus: status({fetchedTip: TIP_SHA, lastSuccessAt: "2026-09-14T11:30:00.000Z"}),
			ancestry,
		});
		expect(result.state).toBe("unknown");
		expect(result.reason).toBe("fetch expired");
		expect(ancestry).not.toHaveBeenCalled();
	});

	it("reports count unavailable rather than a count-less behind when the clone cannot answer", () => {
		const result = derive({fetchStatus: status({fetchedTip: TIP_SHA}), ancestry: () => ({kind: "unavailable"})});
		expect(result).toStrictEqual({state: "unknown", reason: "count unavailable"});
	});

	it("reports count unavailable when no ancestry oracle is supplied at all", () => {
		expect(derive({fetchStatus: status({fetchedTip: TIP_SHA})})).toStrictEqual({
			state: "unknown",
			reason: "count unavailable",
		});
	});

	it("never attaches a count to an unknown", () => {
		const unknowns = [
			derive({snapshot: null}),
			derive({snapshotModified: true}),
			derive({fetchStatus: null}),
			derive({fetchStatus: status({outcome: "failed"})}),
			derive({fetchStatus: status({lastSuccessAt: "2026-09-13T00:00:00.000Z"})}),
			derive({fetchStatus: status({fetchedTip: TIP_SHA})}),
		];
		for (const entry of unknowns) {
			expect(entry.state).toBe("unknown");
			expect(entry.behindBy).toBeUndefined();
		}
	});
});

describe("deriveCorpusFreshness", () => {
	// Test contract corrected because: spec task 12.7 replaces the constant V1 publication status,
	// and publication is now added per response, outside the cached snapshot build (CAI-2069).
	it("carries the snapshot identity and axis 1 only", () => {
		expect(
			deriveCorpusFreshness({
				snapshot: marker(),
				fetchStatus: status(),
				freshnessWindowMinutes: WINDOW_MINUTES,
				now: NOW,
			}),
		).toStrictEqual({
			snapshot: {commit: SNAPSHOT_SHA, materializedAt: "2026-09-14T11:50:00.000Z"},
			snapshotFreshness: {state: "current"},
		});
	});

	it("carries a null snapshot on the authoring tree", () => {
		const result = deriveCorpusFreshness({
			snapshot: null,
			fetchStatus: null,
			freshnessWindowMinutes: WINDOW_MINUTES,
			now: NOW,
		});
		expect(result.snapshot).toBeNull();
		expect(result.snapshotFreshness.reason).toBe("authoring tree, not a snapshot");
	});
});

describe("file parsers", () => {
	it("round-trips a complete snapshot marker", () => {
		expect(parseSnapshotMarker(JSON.stringify(marker()))).toStrictEqual(marker());
	});

	it.each([
		["not json", "{"],
		["an array", "[]"],
		["null", "null"],
		["missing commit", JSON.stringify({...marker(), commit: undefined})],
		["a non-string commit", JSON.stringify({...marker(), commit: 7})],
		["missing fetchedAt", JSON.stringify({...marker(), fetchedAt: undefined})],
		["a non-string fetchedAt", JSON.stringify({...marker(), fetchedAt: 7})],
		["missing fetchedTip", JSON.stringify({...marker(), fetchedTip: undefined})],
		["an empty fetchedTip", JSON.stringify({...marker(), fetchedTip: ""})],
		["empty materializedAt", JSON.stringify({...marker(), materializedAt: ""})],
		["a missing materializedAt", JSON.stringify({...marker(), materializedAt: undefined})],
	])("rejects a snapshot marker with %s", (_label, raw) => {
		expect(parseSnapshotMarker(raw)).toBeNull();
	});

	it("round-trips a complete fetch status", () => {
		expect(parseFetchStatus(JSON.stringify(status()))).toStrictEqual(status());
	});

	it("accepts a never-succeeded fetch status with explicit nulls", () => {
		const never = status({lastSuccessAt: null, fetchedTip: null, outcome: "failed", error: "boom"});
		expect(parseFetchStatus(JSON.stringify(never))).toStrictEqual(never);
	});

	it.each([
		["not json", "{"],
		["an array", "[]"],
		["null", "null"],
		["an unknown outcome", JSON.stringify({...status(), outcome: "maybe"})],
		["a non-string outcome", JSON.stringify({...status(), outcome: 7})],
		["a missing attempt time", JSON.stringify({...status(), lastAttemptAt: undefined})],
		["an empty attempt time", JSON.stringify({...status(), lastAttemptAt: ""})],
		["a non-string tip", JSON.stringify({...status(), fetchedTip: 7})],
		["an empty tip", JSON.stringify({...status(), fetchedTip: ""})],
		["a non-string last success", JSON.stringify({...status(), lastSuccessAt: 7})],
		["an empty last success", JSON.stringify({...status(), lastSuccessAt: ""})],
	])("rejects a fetch status with %s", (_label, raw) => {
		expect(parseFetchStatus(raw)).toBeNull();
	});

	it("drops an empty error field rather than carrying a blank one", () => {
		expect(parseFetchStatus(JSON.stringify({...status(), error: ""}))).toStrictEqual(status());
	});

	it("accepts every outcome the installer can record", () => {
		for (const outcome of ["fetched", "unchanged", "failed", "skipped"] as const) {
			expect(parseFetchStatus(JSON.stringify(status({outcome})))?.outcome).toBe(outcome);
		}
	});
});
