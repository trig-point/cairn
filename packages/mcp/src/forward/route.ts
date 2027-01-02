/*
 * Where a corpus write runs, decided from this machine's Cairn config on every call. The publisher's
 * own guard still has the last word on the canonical machine; this only chooses which machine asks it.
 */
import {access} from "node:fs/promises";

import {noCorpusMessageFor} from "@cairn/contract";
import {type CairnConfig, type ConfigEnvironment, loadConfig, resolveConfigFilePath, resolveCorpusRelaySocketPath} from "@cairn/contract/config";
import {CORPUS_RELAY_READINESS_WAIT_MS, CORPUS_RELAY_REPLY_MARGIN_MS} from "@cairn/contract/fleet";
import {SIDECAR_AUTH_SUBPROTOCOL, SIDECAR_TOKEN_SUBPROTOCOL_PREFIX, SIDECAR_WEBSOCKET_PATH} from "@cairn/contract/protocol";

import {warnOncePerProcess} from "../config-warning.ts";
import {currentCallerContext} from "../caller-context.ts";

/** The local sidecar socket a forwarded write is sent through, and the node it must reach. */
export interface SidecarTarget {
	readonly url: string;
	readonly protocols: readonly string[];
	readonly origin: string;
	readonly canonicalNodeId: string;
	readonly replyTimeoutMilliseconds: number;
}

/** This machine's connector relay socket, which carries the write up the connector's own uplink. */
export interface RelayTarget {
	readonly socketPath: string;
	/** This machine, named in the refusals about its connector. */
	readonly nodeId: string;
	readonly canonicalNodeId: string;
	readonly replyTimeoutMilliseconds: number;
}

export type WriteRoute =
	| {readonly route: "local"; readonly reason: string}
	| {readonly route: "forward"; readonly target: RelayTarget}
	| {readonly route: "refuse"; readonly code: string; readonly message: string};

// The sidecar's own round trip is bounded by corpus.writeTimeoutMilliseconds; the host waits a little
// longer so the sidecar's delivery-unconfirmed answer, rather than this timer, reports a slow write.
const REPLY_WAIT_MARGIN_MILLISECONDS = 5_000;
// Outwaits the connector's readiness wait plus its reply margin, so the connector's own answer,
// rather than this timer, reports a slow write.
const RELAY_REPLY_WAIT_MARGIN_MILLISECONDS = CORPUS_RELAY_READINESS_WAIT_MS + CORPUS_RELAY_REPLY_MARGIN_MS + 5_000;

async function fileExists(path: string): Promise<boolean> {
	try {
		await access(path);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

export async function resolveWriteRoute(environment: ConfigEnvironment = currentCallerContext()?.environment ?? {}): Promise<WriteRoute> {
	let configPath: string;
	try {
		configPath = resolveConfigFilePath(environment);
		if (!(await fileExists(configPath))) {
			return {route: "local", reason: `no Cairn config at ${configPath}`};
		}
	} catch {
		return {
			route: "refuse",
			code: "config-invalid",
			message: "the Cairn config could not be resolved, so the write was not sent",
		};
	}

	let config: Awaited<ReturnType<typeof loadConfig>>;
	try {
		config = await loadConfig({environment, configPath, onWarning: warnOncePerProcess});
	} catch {
		// A config that exists but does not load cannot say which machine is canonical, and guessing
		// "this one" would let a non-canonical machine write to its own snapshot copy.
		return {
			route: "refuse",
			code: "config-invalid",
			message: "the Cairn config is invalid, so the write was not sent",
		};
	}

	const canonicalNodeId = config.corpus.canonicalNodeId;
	// No corpus configured: the read tools answer the same code, and no publisher runs anywhere (CAI-2060).
	if (canonicalNodeId === undefined) {
		return {route: "refuse", code: "NO_CORPUS", message: noCorpusMessageFor(config)};
	}
	if (canonicalNodeId === config.daemon.nodeId) {
		return {route: "local", reason: `this machine (${canonicalNodeId}) is the canonical corpus node`};
	}

	return relayRouteFor(config);
}

export function relayRouteFor(config: CairnConfig): WriteRoute {
	const canonicalNodeId = config.corpus.canonicalNodeId;
	if (canonicalNodeId === undefined) return {route: "refuse", code: "NO_CORPUS", message: noCorpusMessageFor(config)};
	const stateRoot = config.connector?.paths.stateRoot;
	if (stateRoot === undefined) {
		return {
			route: "refuse",
			code: "config-invalid",
			message: `the Cairn config has no connector on this machine to relay the write to ${canonicalNodeId}, so the write was not sent`,
		};
	}
	let socketPath: string;
	try {
		socketPath = resolveCorpusRelaySocketPath(stateRoot);
	} catch {
		return {route: "refuse", code: "config-invalid", message: "the connector state root in the Cairn config is not absolute, so the write was not sent"};
	}
	return {
		route: "forward",
		target: {socketPath, nodeId: config.daemon.nodeId, canonicalNodeId, replyTimeoutMilliseconds: config.corpus.writeTimeoutMilliseconds + RELAY_REPLY_WAIT_MARGIN_MILLISECONDS},
	};
}

/** This machine's sidecar socket for publication reads, or undefined when the config gives it no usable token or origin. */
export function sidecarTargetFor(config: CairnConfig, canonicalNodeId: string): SidecarTarget | undefined {
	const sidecar = config.sidecar;
	const origin = sidecar.allowedOrigins[0];
	if (!sidecar.authToken.isConfigured() || origin === undefined) return undefined;
	const token = Buffer.from(sidecar.authToken.reveal(), "utf8").toString("base64url");
	const host = sidecar.bindHost === "::1" ? "[::1]" : sidecar.bindHost;
	return {
		url: `ws://${host}:${String(sidecar.port)}${SIDECAR_WEBSOCKET_PATH}`,
		protocols: [SIDECAR_AUTH_SUBPROTOCOL, `${SIDECAR_TOKEN_SUBPROTOCOL_PREFIX}${token}`],
		origin,
		canonicalNodeId,
		replyTimeoutMilliseconds: config.corpus.writeTimeoutMilliseconds + REPLY_WAIT_MARGIN_MILLISECONDS,
	};
}
