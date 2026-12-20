import {lstat, realpath} from "node:fs/promises";
import {isAbsolute, relative, resolve, sep} from "node:path";

import {noCorpusMessageFor} from "@cairn/contract";
import {
	type CairnConfig,
	type ConfigEnvironment,
	type ConfigFailure,
	ConfigResolutionError,
	loadConfig,
} from "@cairn/contract/config";
import {type ReadRootSelection} from "@cairn/corpus-core";
import {resolveAidbRoot} from "@cairn/corpus-core/aidb-root";
import {type CorpusReadRefusalCode, CorpusReadRefusedError, NoCorpusConfiguredError} from "@cairn/corpus-core/errors";

import {warnOncePerProcess} from "./config-warning.ts";
import {relayRouteFor, type WriteRoute} from "./forward/route.ts";

const CONFIG_FAILURE_REFUSALS: Readonly<Record<ConfigFailure, CorpusReadRefusalCode>> = {
	missing: "CONFIG_MISSING",
	unreadable: "CONFIG_UNREADABLE",
	malformed: "CONFIG_MALFORMED",
	invalid: "CONFIG_INVALID",
};


/** Selects the canonical host folder; member reads must use the connector relay. */
export async function resolveReadRoot(
	environment: ConfigEnvironment & {readonly AIDB_ROOT?: string} = process.env,
): Promise<ReadRootSelection> {
	const config = await loadReadConfig(environment);
	const canonicalNodeId = config.corpus.canonicalNodeId;
	if (canonicalNodeId === undefined) throw new NoCorpusConfiguredError(noCorpusMessageFor(config));
	if (canonicalNodeId === config.daemon.nodeId) return authoringSelection(environment, config);

	throw new CorpusReadRefusedError("AUTHORING_ROOT_INVALID");
}

export async function resolveReadRoute(environment: ConfigEnvironment = process.env): Promise<WriteRoute> {
	const config = await loadReadConfig(environment);
	const canonicalNodeId = config.corpus.canonicalNodeId;
	if (canonicalNodeId === undefined) throw new NoCorpusConfiguredError(noCorpusMessageFor(config));
	if (canonicalNodeId === config.daemon.nodeId) return {route: "local", reason: "canonical corpus node"};
	const route = relayRouteFor(config);
	return route.route === "refuse" ? {...route, message: "The member has no usable connector relay for corpus reads"} : route;
}

// Only key paths cross into the refusal: the loader's own message carries the config path.
async function loadReadConfig(environment: ConfigEnvironment): Promise<CairnConfig> {
	try {
		return await loadConfig({environment, onWarning: warnOncePerProcess});
	} catch (error) {
		if (!(error instanceof ConfigResolutionError) || error.failure === undefined) {
			throw new CorpusReadRefusedError("CONFIG_UNREADABLE");
		}
		const keyPaths = error.failure === "invalid" ? [...new Set(error.issues.map((issue) => issue.path))] : [];
		throw new CorpusReadRefusedError(CONFIG_FAILURE_REFUSALS[error.failure], keyPaths);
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
