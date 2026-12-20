/*
 * The canonical connector's last publication collection, as a file in its state root, and the
 * canonical machine's reading of it (CAI-2069). The file holds only the last result, failures
 * included; its wall times are read only on the machine that wrote them.
 */
import {readFile, realpath} from "node:fs/promises";
import {resolve} from "node:path";

import {type CorpusPublicationResult, type CorpusPublicationState, parseCorpusPublicationSample} from "@cairn/contract";

import {derivePublication, type PublicationNoSampleReason} from "./corpus-freshness.ts";
import {corpusConfigPath, parseCorpusConfig} from "./corpus-write-guard.ts";

export const PUBLICATION_REPORT_FILENAME = "corpus-publication.json";
export const PUBLICATION_REPORT_SCHEMA_VERSION = 1;
/** A sample dated further ahead than this was written before the reader's clock was set back. */
export const PUBLICATION_REPORT_FUTURE_TOLERANCE_MILLISECONDS = 5_000;

interface PublicationReportIdentity {
	readonly nodeId: string;
	readonly host: string;
	/** The real path of the observed checkout, or null when the collection failed before resolving it. */
	readonly workTreeRoot: string | null;
	/** `origin`'s URL as read, or null when the collection failed before reading it. */
	readonly remoteUrl: string | null;
}

export interface PublicationReport {
	readonly schemaVersion: typeof PUBLICATION_REPORT_SCHEMA_VERSION;
	readonly identity: PublicationReportIdentity;
	readonly sampleId: number;
	readonly sampledAt: string;
	readonly collectedAt: string;
	readonly result: CorpusPublicationResult;
}

export function serializePublicationReport(report: PublicationReport): string {
	return `${JSON.stringify(report, null, 2)}\n`;
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

function isIsoTime(value: unknown): value is string {
	return isNonEmptyString(value) && !Number.isNaN(Date.parse(value));
}

/** Null for anything the reader cannot trust whole: bad JSON, an unknown schema version, a bad field. */
export function parsePublicationReport(raw: string): PublicationReport | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (typeof parsed !== "object" || parsed === null) return null;
	const candidate = parsed as Record<string, unknown>;
	if (candidate.schemaVersion !== PUBLICATION_REPORT_SCHEMA_VERSION) return null;
	const identity = candidate.identity;
	if (typeof identity !== "object" || identity === null) return null;
	const {nodeId, host, workTreeRoot, remoteUrl} = identity as Record<string, unknown>;
	if (!isNonEmptyString(nodeId) || !isNonEmptyString(host)) return null;
	if (workTreeRoot !== null && !isNonEmptyString(workTreeRoot)) return null;
	if (remoteUrl !== null && !isNonEmptyString(remoteUrl)) return null;
	if (!isIsoTime(candidate.sampledAt) || !isIsoTime(candidate.collectedAt)) return null;
	const sample = parseCorpusPublicationSample({
		sampleId: candidate.sampleId,
		sampleAgeMilliseconds: 0,
		result: candidate.result,
	});
	if (!sample.ok) return null;
	return {
		schemaVersion: PUBLICATION_REPORT_SCHEMA_VERSION,
		identity: {nodeId, host, workTreeRoot, remoteUrl},
		sampleId: sample.sample.sampleId,
		sampledAt: candidate.sampledAt,
		collectedAt: candidate.collectedAt,
		result: sample.sample.result,
	};
}

interface CanonicalPublicationInput {
	/** The report file under this machine's `connector.paths.stateRoot`. */
	readonly reportPath: string;
	/** This machine's `daemon.nodeId`, already known to equal `corpus.canonicalNodeId`. */
	readonly nodeId: string;
	/** The link-resolved root this response was read from. */
	readonly readRoot: string;
	readonly nowMilliseconds?: number;
	readonly environment?: NodeJS.ProcessEnv;
}

function unknownState(reason: PublicationNoSampleReason): CorpusPublicationState {
	return derivePublication({kind: "no-sample", reason});
}

function isMissing(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * Reads the report for one response, with no cache, in the order a reader can be sure of each fact.
 * A stored failure is returned as itself: its null identity fields are explained by that failure.
 */
export async function readCanonicalPublication(input: CanonicalPublicationInput): Promise<CorpusPublicationState> {
	const nowMilliseconds = input.nowMilliseconds ?? Date.now();
	let raw: string;
	try {
		raw = await readFile(input.reportPath, "utf8");
	} catch (error) {
		return unknownState(isMissing(error) ? "report-missing" : "report-unreadable");
	}
	const report = parsePublicationReport(raw);
	if (report === null) return unknownState("report-unparsable");
	if (report.identity.nodeId !== input.nodeId) return unknownState("report-foreign");
	const sampledAtMilliseconds = Date.parse(report.sampledAt);
	if (sampledAtMilliseconds - nowMilliseconds > PUBLICATION_REPORT_FUTURE_TOLERANCE_MILLISECONDS) {
		return unknownState("report-future-dated");
	}
	const sampleEvidence = {kind: "sample", result: report.result, ageMilliseconds: nowMilliseconds - sampledAtMilliseconds} as const;
	if (report.result.kind === "failed") return derivePublication(sampleEvidence);

	let rawCorpusConfig: string;
	try {
		rawCorpusConfig = await readFile(corpusConfigPath(input.environment), "utf8");
	} catch (error) {
		return unknownState(isMissing(error) ? "corpus-config-missing" : "corpus-config-invalid");
	}
	const corpusConfig = parseCorpusConfig(rawCorpusConfig);
	if (corpusConfig === null) return unknownState("corpus-config-invalid");
	const configuredRoot = await realpath(corpusConfig.canonical.authoringRoot).catch(() => resolve(corpusConfig.canonical.authoringRoot));
	const identity = report.identity;
	if (identity.host !== corpusConfig.canonical.host || identity.workTreeRoot !== configuredRoot || identity.remoteUrl !== corpusConfig.remoteUrl) {
		return unknownState("report-foreign");
	}
	if (identity.workTreeRoot !== input.readRoot) return unknownState("read-root-not-observed");
	return derivePublication(sampleEvidence);
}
