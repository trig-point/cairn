import {chmod, mkdir, mkdtemp, realpath, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";

import type {CorpusPublicationResult} from "@cairn/contract";
import {afterEach, beforeEach, describe, expect, it} from "vitest";

import {
	derivePublication,
	PUBLICATION_REPORT_FILENAME,
	PUBLICATION_SAMPLE_LIMIT_MILLISECONDS,
	type PublicationNoSampleReason,
	type PublicationReport,
	readCanonicalPublication,
	serializePublicationReport,
} from "./publication.ts";

const RESULTS: Readonly<Record<CorpusPublicationResult["kind"], CorpusPublicationResult>> = {
	"none-yet": {kind: "none-yet"},
	clean: {kind: "clean", commitCheck: "equal", unpublishedCommits: 0, remoteOnlyCommits: 0},
	lag: {
		kind: "lag",
		lagMilliseconds: 604_800_000,
		basis: "file-time",
		clockSkew: false,
		pendingPaths: 150,
		uncommittedPaths: 150,
		committedPaths: 0,
		unpublishedCommits: 0,
		remoteOnlyCommits: 0,
		commitCheck: "equal",
	},
	failed: {kind: "failed", reason: "remote-unreachable"},
};

const AGES = [0, PUBLICATION_SAMPLE_LIMIT_MILLISECONDS, PUBLICATION_SAMPLE_LIMIT_MILLISECONDS + 1] as const;

describe("derivePublication", () => {
	// Oracle: the table below is written out by hand for every result kind at the three boundary ages.
	const expected = new Map<string, unknown>(Object.entries({
		"none-yet@0": {state: "unknown", reason: "awaiting-first-report"},
		"none-yet@180000": {state: "unknown", reason: "awaiting-first-report"},
		"none-yet@180001": {state: "unknown", reason: "report-expired", observedAgeMilliseconds: 180_001},
		"clean@0": {state: "current", observedAgeMilliseconds: 0, commitCheck: "equal", unpublishedCommits: 0, remoteOnlyCommits: 0},
		"clean@180000": {state: "current", observedAgeMilliseconds: 180_000, commitCheck: "equal", unpublishedCommits: 0, remoteOnlyCommits: 0},
		"clean@180001": {state: "unknown", reason: "report-expired", observedAgeMilliseconds: 180_001},
		"lag@0": {state: "lag", ...lagFields(), observedAgeMilliseconds: 0},
		"lag@180000": {state: "lag", ...lagFields(), observedAgeMilliseconds: 180_000},
		"lag@180001": {state: "unknown", reason: "report-expired", observedAgeMilliseconds: 180_001},
		"failed@0": {state: "unknown", reason: "remote-unreachable", observedAgeMilliseconds: 0},
		"failed@180000": {state: "unknown", reason: "remote-unreachable", observedAgeMilliseconds: 180_000},
		"failed@180001": {state: "unknown", reason: "report-expired", observedAgeMilliseconds: 180_001},
	}));

	function lagFields(): Record<string, unknown> {
		const {kind: resultKind, ...fields} = RESULTS.lag;
		void resultKind;
		return fields;
	}

	it("maps every result kind at every boundary age to exactly one state", () => {
		const observed = new Map<string, unknown>();
		for (const [kind, result] of Object.entries(RESULTS)) {
			for (const ageMilliseconds of AGES) {
				observed.set(`${kind}@${String(ageMilliseconds)}`, derivePublication({kind: "sample", result, ageMilliseconds}));
			}
		}
		expect(observed).toStrictEqual(expected);
	});

	it("never returns current unless the result is clean and no older than the limit", () => {
		for (const [kind, result] of Object.entries(RESULTS)) {
			for (const ageMilliseconds of [...AGES, -5, 1, 179_999, 10_000_000, Number.NaN, Number.POSITIVE_INFINITY]) {
				const state = derivePublication({kind: "sample", result, ageMilliseconds});
				const allowed = kind === "clean" && ageMilliseconds <= PUBLICATION_SAMPLE_LIMIT_MILLISECONDS;
				if (state.state === "current") expect(allowed, `${kind}@${String(ageMilliseconds)}`).toBe(true);
			}
		}
	});

	// A keepalive interval longer than the limit leaves a sample standing between heartbeats; it must
	// read as a named expiry, never as current.
	it("reads a clean sample older than 180 s as report-expired, never current", () => {
		expect(derivePublication({kind: "sample", result: RESULTS.clean, ageMilliseconds: 250_000})).toStrictEqual({
			state: "unknown",
			reason: "report-expired",
			observedAgeMilliseconds: 250_000,
		});
		expect(derivePublication({kind: "sample", result: RESULTS.clean, ageMilliseconds: Number.NaN})).toStrictEqual({
			state: "unknown",
			reason: "report-expired",
		});
	});

	it("derives every no-sample reason to unknown with that reason and no age", () => {
		const reasons: PublicationNoSampleReason[] = [
			"no-canonical-machine-configured",
			"canonical-not-connected",
			"awaiting-first-report",
			"canonical-does-not-report",
			"report-malformed",
			"config-invalid",
			"state-root-not-configured",
			"report-missing",
			"report-unreadable",
			"report-unparsable",
			"report-foreign",
			"report-future-dated",
			"corpus-config-missing",
			"corpus-config-invalid",
			"read-root-not-observed",
			"sidecar-not-configured",
			"sidecar-unreachable",
			"sidecar-refused-hello",
			"sidecar-predates-publication",
			"sidecar-timeout",
			"sidecar-reply-invalid",
			"sidecar-error",
			"client-protocol-19",
			"no-publication-reader",
		];
		for (const reason of reasons) {
			expect(derivePublication({kind: "no-sample", reason})).toStrictEqual({state: "unknown", reason});
		}
	});
});

describe("readCanonicalPublication", () => {
	const NOW = Date.parse("2026-09-28T12:00:00.000Z");
	const REMOTE_URL = "/srv/git/corpus.git";
	let scratch: string;
	let authoringRoot: string;
	let stateRoot: string;
	let corpusConfigFile: string;
	let environment: NodeJS.ProcessEnv;

	beforeEach(async () => {
		scratch = await realpath(await mkdtemp(join(tmpdir(), "cairn-publication-report-")));
		authoringRoot = join(scratch, "authoring");
		stateRoot = join(scratch, "state");
		corpusConfigFile = join(scratch, "aidb-corpus.json");
		await mkdir(authoringRoot, {recursive: true});
		await mkdir(stateRoot, {recursive: true});
		await writeCorpusConfig({});
		environment = {AIDB_CORPUS_CONFIG: corpusConfigFile};
	});

	afterEach(async () => {
		await chmod(join(stateRoot, PUBLICATION_REPORT_FILENAME), 0o600).catch(() => undefined);
		await rm(scratch, {recursive: true, force: true});
	});

	async function writeCorpusConfig(overrides: Record<string, unknown>): Promise<void> {
		await writeFile(corpusConfigFile, JSON.stringify({
			corpusHome: join(scratch, "corpus-home"),
			remoteUrl: REMOTE_URL,
			fetchIntervalMinutes: 5,
			freshnessWindowMinutes: 15,
			canonical: {host: "canonical-host", authoringRoot},
			...overrides,
		}));
	}

	function report(overrides: Partial<PublicationReport> & {ageMilliseconds?: number} = {}): PublicationReport {
		const {ageMilliseconds = 1_000, ...rest} = overrides;
		return {
			schemaVersion: 1,
			identity: {nodeId: "canonical", host: "canonical-host", workTreeRoot: authoringRoot, remoteUrl: REMOTE_URL},
			sampleId: 4,
			sampledAt: new Date(NOW - ageMilliseconds).toISOString(),
			collectedAt: new Date(NOW - ageMilliseconds + 300).toISOString(),
			result: RESULTS.clean,
			...rest,
		};
	}

	async function writeReport(content: PublicationReport | string): Promise<void> {
		const text = typeof content === "string" ? content : serializePublicationReport(content);
		await writeFile(join(stateRoot, PUBLICATION_REPORT_FILENAME), text);
	}

	async function read(readRoot = authoringRoot) {
		return await readCanonicalPublication({
			reportPath: join(stateRoot, PUBLICATION_REPORT_FILENAME),
			nodeId: "canonical",
			readRoot,
			nowMilliseconds: NOW,
			environment,
		});
	}

	it("reads a clean report as current and a lag report as lag, as derivePublication would", async () => {
		for (const result of Object.values(RESULTS)) {
			for (const ageMilliseconds of AGES) {
				await writeReport(report({result, ageMilliseconds}));
				expect(await read()).toStrictEqual(derivePublication({kind: "sample", result, ageMilliseconds}));
			}
		}
	});

	it("names a missing, unreadable, unparsable or unknown-version file", async () => {
		expect(await read()).toStrictEqual({state: "unknown", reason: "report-missing"});
		await writeReport("{not json");
		expect(await read()).toStrictEqual({state: "unknown", reason: "report-unparsable"});
		await writeReport(JSON.stringify({...report(), schemaVersion: 2}));
		expect(await read()).toStrictEqual({state: "unknown", reason: "report-unparsable"});
		await writeReport(JSON.stringify({...report(), result: {kind: "clean"}}));
		expect(await read()).toStrictEqual({state: "unknown", reason: "report-unparsable"});
		await writeReport(report());
		await rm(join(stateRoot, PUBLICATION_REPORT_FILENAME)); await mkdir(join(stateRoot, PUBLICATION_REPORT_FILENAME));
		expect(await read()).toStrictEqual({state: "unknown", reason: "report-unreadable"});
	});

	it("names a report from another node, host, checkout or remote as foreign", async () => {
		const identity = report().identity;
		const foreign = [
			{...identity, nodeId: "other"},
			{...identity, host: "other-host"},
			{...identity, workTreeRoot: join(scratch, "elsewhere")},
			{...identity, remoteUrl: "/srv/git/other.git"},
		];
		for (const candidate of foreign) {
			await writeReport(report({identity: candidate}));
			expect(await read(), JSON.stringify(candidate)).toStrictEqual({state: "unknown", reason: "report-foreign"});
		}
	});

	it("names a future-dated report and expires an old one", async () => {
		await writeReport(report({ageMilliseconds: -6_000}));
		expect(await read()).toStrictEqual({state: "unknown", reason: "report-future-dated"});
		await writeReport(report({ageMilliseconds: -4_000}));
		expect(await read()).toMatchObject({state: "current", observedAgeMilliseconds: 0});
		await writeReport(report({ageMilliseconds: 180_001}));
		expect(await read()).toStrictEqual({state: "unknown", reason: "report-expired", observedAgeMilliseconds: 180_001});
	});

	it("returns a stored failure as itself, whatever identity fields it left null or mismatched", async () => {
		const failures = [
			{reason: "corpus-config-missing", identity: {nodeId: "canonical", host: "canonical-host", workTreeRoot: null, remoteUrl: null}},
			{reason: "authoring-root-missing", identity: {nodeId: "canonical", host: "canonical-host", workTreeRoot: null, remoteUrl: null}},
			{reason: "head-unborn", identity: {nodeId: "canonical", host: "canonical-host", workTreeRoot: authoringRoot, remoteUrl: null}},
			{reason: "not-canonical-host", identity: {nodeId: "canonical", host: "wrong-host", workTreeRoot: null, remoteUrl: null}},
		] as const;
		await writeCorpusConfig({remoteUrl: "anything-else"});
		for (const failure of failures) {
			await writeReport(report({identity: failure.identity, result: {kind: "failed", reason: failure.reason}}));
			expect(await read(join(scratch, "not-read"))).toStrictEqual({state: "unknown", reason: failure.reason, observedAgeMilliseconds: 1_000});
		}
	});

	it("names its own corpus config when it is missing or invalid", async () => {
		await writeReport(report());
		await rm(corpusConfigFile);
		expect(await read()).toStrictEqual({state: "unknown", reason: "corpus-config-missing"});
		await writeFile(corpusConfigFile, "{}");
		expect(await read()).toStrictEqual({state: "unknown", reason: "corpus-config-invalid"});
	});

	it("reports read-root-not-observed when the response was read from another tree", async () => {
		await writeReport(report());
		expect(await read(join(scratch, "override-tree"))).toStrictEqual({state: "unknown", reason: "read-root-not-observed"});
	});
});
