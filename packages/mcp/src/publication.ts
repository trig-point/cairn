/*
 * The publication axis for one read response (CAI-2069). On the canonical machine it reads the
 * connector's report file; anywhere else it asks the sidecar the canonical connector reports to.
 * Total: every failure is a named `unknown`, so it never fails the read it rides on.
 */
import {join} from "node:path";
import {performance} from "node:perf_hooks";

import type {CorpusPublicationEvidence, CorpusPublicationResult, CorpusPublicationState} from "@cairn/contract";
import {type CairnConfig, type ConfigEnvironment, loadConfig, resolveConfigFilePath} from "@cairn/contract/config";
import type {RetryClock} from "@cairn/contract/connect-retry";
import type {PublicationReader} from "@cairn/corpus-core";
import {
	derivePublication,
	PUBLICATION_REPORT_FILENAME,
	type PublicationNoSampleReason,
	readCanonicalPublication,
} from "@cairn/corpus-core/publication";

import {warnOncePerProcess} from "./config-warning.ts";
import {currentCallerContext} from "./caller-context.ts";
import {askPublicationWithRetry, type AskTimers, type PublicationAskResult} from "./forward/publication-client.ts";
import {sidecarTargetFor, type SidecarTarget} from "./forward/route.ts";

/** A reply is reused at most this long after it arrived. */
const PUBLICATION_REUSE_MILLISECONDS = 10_000;
/** A running connector cannot replace a sample younger than one collection interval. */
const PUBLICATION_REUSE_SAMPLE_AGE_MILLISECONDS = 60_000;

const SIDECAR_NO_SAMPLE_REASONS: ReadonlySet<string> = new Set<PublicationNoSampleReason>([
	"no-canonical-machine-configured",
	"canonical-not-connected",
	"awaiting-first-report",
	"canonical-does-not-report",
	"report-malformed",
	"report-foreign",
]);

type Stored =
	| {readonly kind: "sample"; readonly result: CorpusPublicationResult; readonly sampleTimeMilliseconds: number}
	| {readonly kind: "absent"; readonly reason: PublicationNoSampleReason};

type Reuse = {readonly key: string; readonly receivedAtMilliseconds: number; readonly stored: Stored};

export type PublicationReaderOptions = Readonly<{
	environment?: (ConfigEnvironment & NodeJS.ProcessEnv) | (() => ConfigEnvironment & NodeJS.ProcessEnv);
	monotonicNowMilliseconds?: () => number;
	ask?: (target: SidecarTarget) => Promise<PublicationAskResult>;
	askTimers?: AskTimers;
	retryClock?: RetryClock;
}>;

export function createPublicationReader(options: PublicationReaderOptions = {}): PublicationReader {
	const readEnvironment = () => typeof options.environment === "function"
		? options.environment()
		: options.environment ?? currentCallerContext()?.environment ?? {};
	const now = options.monotonicNowMilliseconds ?? (() => performance.now());
	const ask = options.ask ?? ((target: SidecarTarget) => askPublicationWithRetry(target, options.askTimers, options.retryClock));
	let reuse: Reuse | undefined;

	return async (readRoot: string): Promise<CorpusPublicationState> => {
		const environment = readEnvironment();
		const loaded = await loadPublicationConfig(environment);
		if (loaded.kind === "state") return loaded.state;
		const config = loaded.config;
		const canonicalNodeId = config.corpus.canonicalNodeId;
		if (canonicalNodeId === undefined) return absent("no-canonical-machine-configured");
		if (canonicalNodeId === config.daemon.nodeId) {
			const stateRoot = config.connector?.paths.stateRoot;
			if (stateRoot === undefined) return absent("state-root-not-configured");
			return await readCanonicalPublication({
				reportPath: join(stateRoot, PUBLICATION_REPORT_FILENAME),
				nodeId: config.daemon.nodeId,
				readRoot,
				environment,
			});
		}
		const target = sidecarTargetFor(config, canonicalNodeId);
		if (target === undefined) return absent("sidecar-not-configured");
		const key = JSON.stringify([canonicalNodeId, target.url, target.protocols, target.origin]);
		const at = now();
		if (reuse === undefined || !reusable(reuse, key, at)) {
			// Stamped after the ask: a give-up takes the 15 s retry budget, longer than the reuse window.
			const answer = await ask(target);
			const receivedAtMilliseconds = now();
			reuse = {key, receivedAtMilliseconds, stored: stored(answer, receivedAtMilliseconds)};
		}
		return derived(reuse.stored, now());
	};
}

function absent(reason: PublicationNoSampleReason): CorpusPublicationState {
	return derivePublication({kind: "no-sample", reason});
}

function reusable(candidate: Reuse, key: string, at: number): boolean {
	if (candidate.key !== key || at - candidate.receivedAtMilliseconds >= PUBLICATION_REUSE_MILLISECONDS) return false;
	return candidate.stored.kind !== "sample" || at - candidate.stored.sampleTimeMilliseconds < PUBLICATION_REUSE_SAMPLE_AGE_MILLISECONDS;
}

function stored(answer: PublicationAskResult, receivedAtMilliseconds: number): Stored {
	if (!answer.ok) return {kind: "absent", reason: answer.reason};
	return fromEvidence(answer.evidence, receivedAtMilliseconds);
}

function fromEvidence(evidence: CorpusPublicationEvidence, receivedAtMilliseconds: number): Stored {
	if (evidence.kind === "sample") {
		return {kind: "sample", result: evidence.result, sampleTimeMilliseconds: receivedAtMilliseconds - evidence.sampleAgeMilliseconds};
	}
	return SIDECAR_NO_SAMPLE_REASONS.has(evidence.reason)
		? {kind: "absent", reason: evidence.reason as PublicationNoSampleReason}
		: {kind: "absent", reason: "sidecar-reply-invalid"};
}

function derived(entry: Stored, at: number): CorpusPublicationState {
	return entry.kind === "sample"
		? derivePublication({kind: "sample", result: entry.result, ageMilliseconds: at - entry.sampleTimeMilliseconds})
		: absent(entry.reason);
}

type LoadedConfig = {readonly kind: "config"; readonly config: CairnConfig} | {readonly kind: "state"; readonly state: CorpusPublicationState};

async function loadPublicationConfig(environment: ConfigEnvironment): Promise<LoadedConfig> {
	let configPath: string;
	try {
		configPath = resolveConfigFilePath(environment);
	} catch {
		return {kind: "state", state: absent("config-invalid")};
	}
	try {
		return {kind: "config", config: await loadConfig({environment, configPath, onWarning: warnOncePerProcess})};
	} catch (error) {
		const missing = (error as {failure?: unknown}).failure === "missing";
		return {kind: "state", state: absent(missing ? "no-canonical-machine-configured" : "config-invalid")};
	}
}
