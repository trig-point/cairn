import {lstat, readFile, realpath} from "node:fs/promises";
import {isAbsolute, relative, resolve, sep} from "node:path";

import {noCorpusMessageFor} from "@cairn/contract";
import {
	type CairnConfig,
	type ConfigEnvironment,
	type ConfigFailure,
	ConfigResolutionError,
	parseExistingConfig,
	resolveConfigFilePath,
} from "@cairn/contract/config";
import {
	CORPUS_MEMBER_READ_DEADLINE_MS,
	CORPUS_READER_WAIT_MS,
	CORPUS_RELAY_READINESS_WAIT_MS,
	CORPUS_RELAY_REPLY_MARGIN_MS,
} from "@cairn/contract/fleet";
import {type ReadRootSelection} from "@cairn/corpus-core";
import {resolveAidbRoot} from "@cairn/corpus-core/aidb-root";
import {type CorpusReadRefusalCode, CorpusReadRefusedError, NoCorpusConfiguredError} from "@cairn/corpus-core/errors";

import {warnOncePerProcess} from "./config-warning.ts";
import {currentCallerContext} from "./caller-context.ts";
import {relayRouteFor, type WriteRoute} from "./forward/route.ts";

const CONFIG_FAILURE_REFUSALS: Readonly<Record<ConfigFailure, CorpusReadRefusalCode>> = {
	missing: "CONFIG_MISSING",
	unreadable: "CONFIG_UNREADABLE",
	malformed: "CONFIG_MALFORMED",
	invalid: "CONFIG_INVALID",
};


// Outwaits the longer readiness or reader-startup wait plus the read deadline and reply margin.
export const READ_RELAY_MIN_TIMEOUT_MILLISECONDS =
	Math.max(CORPUS_READER_WAIT_MS, CORPUS_RELAY_READINESS_WAIT_MS) + CORPUS_MEMBER_READ_DEADLINE_MS + CORPUS_RELAY_REPLY_MARGIN_MS;

/** Selects the canonical host folder for the host reader and publisher; agent reads use the connector relay. */
export async function resolveReadRoot(
	environment: ConfigEnvironment & {readonly AIDB_ROOT?: string} = currentCallerContext()?.environment ?? {},
): Promise<ReadRootSelection> {
	const config = await loadReadConfig(environment);
	const canonicalNodeId = config.corpus.canonicalNodeId;
	if (canonicalNodeId === undefined) throw new NoCorpusConfiguredError(noCorpusMessageFor(config));
	if (canonicalNodeId === config.daemon.nodeId) return authoringSelection(environment, config);

	throw new CorpusReadRefusedError("AUTHORING_ROOT_INVALID");
}

export async function resolveReadRoute(
	environment: ConfigEnvironment = currentCallerContext()?.environment ?? {},
	allowLocalCanonical = false,
): Promise<WriteRoute> {
	const config = await loadReadConfig(environment);
	const canonicalNodeId = config.corpus.canonicalNodeId;
	if (canonicalNodeId === undefined) throw new NoCorpusConfiguredError(noCorpusMessageFor(config));
	const isCanonical = canonicalNodeId === config.daemon.nodeId;
	if (isCanonical && allowLocalCanonical) return {route: "local", reason: "canonical corpus node"};
	if (isCanonical && config.connector?.corpusPublisher === undefined) {
		return {route: "refuse", code: "config-invalid", message: "The host connector has no corpus reader configured"};
	}
	const route = relayRouteFor(config);
	if (route.route === "refuse") {
		return {
			...route,
			message: isCanonical
				? "The host has no usable connector relay for corpus reads"
				: "The member has no usable connector relay for corpus reads",
		};
	}
	return route.route === "forward"
		? {
			route: "forward",
			target: {
				...route.target,
				replyTimeoutMilliseconds: Math.max(route.target.replyTimeoutMilliseconds, READ_RELAY_MIN_TIMEOUT_MILLISECONDS),
			},
		}
		: route;
}

const MAX_READ_CONFIG_CACHE_ENTRIES = 32;
const cachedReadConfigs = new Map<string, Readonly<{contents: string; config: CairnConfig}>>();

// Only key paths cross into the refusal: the loader's own message carries the config path.
async function loadReadConfig(environment: ConfigEnvironment): Promise<CairnConfig> {
	try {
		const configPath = resolveConfigFilePath(environment);
		const contents = await readFile(configPath, "utf8");
		const cacheKey = `${configPath}\0${environment.HOME ?? ""}`;
		const cached = cachedReadConfigs.get(cacheKey);
		if (cached !== undefined && cached.contents === contents) {
			cachedReadConfigs.delete(cacheKey);
			cachedReadConfigs.set(cacheKey, cached);
			return cached.config;
		}
		// Reuse the parsed config while its bytes stay identical so repeated reads do not rebuild Zod schemas.
		const config = parseExistingConfig(contents, configPath, {environment, onWarning: warnOncePerProcess});
		cachedReadConfigs.delete(cacheKey);
		if (cachedReadConfigs.size >= MAX_READ_CONFIG_CACHE_ENTRIES) cachedReadConfigs.delete(cachedReadConfigs.keys().next().value!);
		cachedReadConfigs.set(cacheKey, {contents, config});
		return config;
	} catch (error) {
		if (error instanceof ConfigResolutionError && error.failure !== undefined) {
			const keyPaths = error.failure === "invalid" ? [...new Set(error.issues.map((issue) => issue.path))] : [];
			throw new CorpusReadRefusedError(CONFIG_FAILURE_REFUSALS[error.failure], keyPaths);
		}
		const failure: ConfigFailure = (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable";
		throw new CorpusReadRefusedError(CONFIG_FAILURE_REFUSALS[failure]);
	}
}

async function authoringSelection(
	environment: ConfigEnvironment & {readonly AIDB_ROOT?: string},
	config: CairnConfig,
): Promise<ReadRootSelection> {
	let root: string;
	try {
		root = resolveAidbRoot(environment, config);
	} catch (error) {
		if (!(error instanceof ConfigResolutionError)) throw error;
		throw new CorpusReadRefusedError("CONFIG_INVALID", ["corpus.authoringRoot"]);
	}
	const verifiedRoot = await verifiedAuthoringRoot(root, config.paths.corpusRoot);
	if (verifiedRoot === undefined) throw new CorpusReadRefusedError("AUTHORING_ROOT_INVALID");
	const source = environment.AIDB_ROOT?.trim() ? "canonical-authoring (AIDB_ROOT)" : "canonical-authoring";
	return {...verifiedRoot, source};
}

// Returns the link-resolved directory it checked, so a link retargeted afterwards cannot move the read.
async function verifiedAuthoringRoot(root: string, corpusRoot: string): Promise<Omit<ReadRootSelection, "source"> | undefined> {
	let realRoot: string;
	let rootIdentity: NonNullable<ReadRootSelection["rootIdentity"]>;
	try {
		realRoot = await realpath(root);
		const info = await lstat(realRoot, {bigint: true});
		if (!info.isDirectory()) return undefined;
		rootIdentity = {dev: info.dev, ino: info.ino};
	} catch {
		return undefined;
	}
	const realCorpusRoot = await realpath(corpusRoot).catch(() => resolve(corpusRoot));
	const servable = !isSameOrInside(resolve(corpusRoot), resolve(root)) && !isSameOrInside(realCorpusRoot, realRoot);
	return servable ? {root: realRoot, rootIdentity} : undefined;
}

function isSameOrInside(parent: string, candidate: string): boolean {
	const offset = relative(parent, candidate);
	return offset === "" || (offset !== ".." && !offset.startsWith(`..${sep}`) && !isAbsolute(offset));
}
