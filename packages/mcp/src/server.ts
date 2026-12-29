#!/usr/bin/env node
/*
 * @cairn/mcp: AIDB MCP server (C27.0).
 *
 * The thin host. It creates the server, registers the corpus tools with the write forwarder and
 * every other Cairn tool through one registrar, connects stdio and reports the live build. Review and research stay in aidb (CAI-1895).
 *
 * Transport: local stdio (C27 design §6). HARD stdio constraints: JSON-RPC
 * only on stdout, ALL logs/audit on stderr. `console.log` is therefore banned
 * in this process; use `console.error` / the stderr audit line.
 */
import {realpathSync} from "node:fs";
import {fileURLToPath} from "node:url";
import {CORPUS_READER_MCP_CLIENT_NAME, corpusDocumentHref} from "@cairn/contract";
import {agentInstructions} from "@cairn/contract/guides";
import type {Transport} from "@modelcontextprotocol/sdk/shared/transport.js";
import {withReaderMemory} from "./reader-memory.ts";
import {canonicalBrowserOrigin, configuredPublicBrowserOrigin, loadConfig} from "@cairn/contract/config";
import {CorpusHomePolicyError, preflightCorpusHome} from "@cairn/contract/corpus-home-policy";
import {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js";
import {StdioServerTransport} from "@modelcontextprotocol/sdk/server/stdio.js";

import {createKeptSearchStore, readDirectPublishAdmission, registerCorpusTools, searchHealthcheck, SERVER_VERSION, type SuggestBridgesResult} from "@cairn/corpus-core";
import {windowsPublishPrivacy} from "@cairn/connector/windows-publish-privacy";
import {sanitizeReadPath} from "@cairn/corpus-core/read-path";

import {armBundleStalenessWarning, createBundleStalenessCheck} from "./bundle-staleness.ts";
import {warnOncePerProcess} from "./config-warning.ts";
import {registerDirectorTools} from "./director-tools.ts";
import {registerGuideTool} from "./guide-tool.ts";
import {createForwardWrite} from "./forward/forward-write.ts";
import {createForwardRead} from "./forward/forward-read.ts";
import {createPublicationReader} from "./publication.ts";
import {resolveReadRoot, resolveReadRoute} from "./read-root.ts";
import {createToolRegistrar} from "./tool-registrar.ts";

// Injected by build.mjs at bundle time (esbuild `define`). Under tsx/dev they
// are undefined; `typeof` guards that without throwing, reporting "dev".
declare const __BUILD_HASH__: string;
declare const __BUILD_TIME__: string;
const BUILD_HASH = typeof __BUILD_HASH__ === "string" ? __BUILD_HASH__ : "dev";
const BUILD_TIME = typeof __BUILD_TIME__ === "string" ? __BUILD_TIME__ : "dev";

export function createAidbServer(options: {readonly skipHealthcheck?: boolean} = {}): {
	readonly server: McpServer;
	readonly checkBundleStaleness: ReturnType<typeof createBundleStalenessCheck>;
	readonly describeTools: () => string;
} {
	// The build rides in the reported version, not only the boot banner: a client
	// can read serverInfo, whereas "connected" says nothing about which bundle a
	// session is talking to (CAI-1091).
	const server = new McpServer({
		name: "cairn-aidb",
		version: `${SERVER_VERSION}+${BUILD_HASH}`,
	// The child that publishes serves the connector, not an agent.
	}, process.env.CAIRN_PUBLISHER_LIFETIME_FD === undefined ? {instructions: agentInstructions()} : {});

	const registrar = createToolRegistrar(server, process.env);
	const checkBundleStaleness = createBundleStalenessCheck(BUILD_HASH);

	async function resolveDocumentUrl(relativePath: string): Promise<string | undefined> {
		// Connector helpers require a single text block. The MCP that answers the agent adds the URL.
		if (process.env.CAIRN_PUBLISHER_LIFETIME_FD !== undefined || server.server.getClientVersion()?.name === CORPUS_READER_MCP_CLIENT_NAME) return undefined;
		try {
			const config = await loadConfig({onWarning: warnOncePerProcess});
			const memberOrigin = config.sidecar.fleet === undefined ? config.connector?.uplink.browserOrigin : undefined;
			const origin = memberOrigin === undefined
				? configuredPublicBrowserOrigin(config.sidecar.allowedOrigins, config.tunnel.browserHostname)
				: canonicalBrowserOrigin(memberOrigin);
			return origin?.startsWith("https:") === true ? `${origin}${corpusDocumentHref(sanitizeReadPath(relativePath))}` : undefined;
		} catch {
			return undefined;
		}
	}

	const keptBridgeSearches = createKeptSearchStore<SuggestBridgesResult>({
		onBackgroundError: (error, source) => {
			const label = source === "freshness-check" ? "bridge corpus-change check failed" : "background bridge search failed";
			console.error(`[cairn-mcp] ${label}:`, error);
		},
	});

	registerCorpusTools(server, {
		buildHash: BUILD_HASH,
		buildTime: BUILD_TIME,
		forwardWrite: createForwardWrite(undefined, checkBundleStaleness),
		admitDirectPublish: async (refused) => process.env.CAIRN_PUBLISHER_LIFETIME_FD === undefined || process.env.CAIRN_PUBLISHER_DIRECT_RECEIPTS === "1"
			? readDirectPublishAdmission(undefined, process.platform === "win32" ? windowsPublishPrivacy() : undefined, refused) : undefined,
		forwardRead: createForwardRead(),
		readPublication: createPublicationReader(),
		// The connector's reader answers members, who may read what they wrote a moment ago.
		resolveReadRoot: async () => ({...await resolveReadRoot(), forceFresh: server.server.getClientVersion()?.name === CORPUS_READER_MCP_CLIENT_NAME}),
		resolveDocumentUrl,
		publisherEnvironment: process.env,
		keptBridgeSearch: () => (server.server.getClientVersion()?.name === CORPUS_READER_MCP_CLIENT_NAME ? keptBridgeSearches : undefined),
	});

	registerDirectorTools(registrar, {environment: process.env});
	registerGuideTool(registrar);

	// The SDK holds one handler, so the registrar's runs first from inside this one.
	const registrarInitialized = server.server.oninitialized;
	server.server.oninitialized = () => {
		registrarInitialized?.();
		// Only the connector's reader checks search at its start; an agent's server loads the index at its first search.
		if (options.skipHealthcheck === true || server.server.getClientVersion()?.name !== CORPUS_READER_MCP_CLIENT_NAME) return;
		// Not awaited, so the reader's first answer is not delayed.
		void resolveReadRoute().then((route) => {
			if (route.route === "local") return searchHealthcheck(() => resolveReadRoot());
			return undefined;
		}).catch((error: unknown) => console.error("[cairn-mcp] search healthcheck unavailable:", error));
	};

	return {server, checkBundleStaleness, describeTools: () => registrar.describe()};
}

function isDirectEntry(): boolean {
	if (!process.argv[1]) return false;
	try {
		return realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url));
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return false;
		throw error;
	}
}

async function main(): Promise<void> {
	try {
		await preflightCorpusHome(process.env);
	} catch (error) {
		if (!(error instanceof CorpusHomePolicyError)) throw error;
		console.error(`[cairn-mcp] ${error.message}`);
		process.exit(1);
	}
	const {server, checkBundleStaleness, describeTools} = createAidbServer();
	const transport = new StdioServerTransport();
	await server.connect(transport);
	const send: Transport["send"] = transport.send.bind(transport);
	const sendWithMemory: Transport["send"] = (message, options) => send(server.server.getClientVersion()?.name === CORPUS_READER_MCP_CLIENT_NAME
		? withReaderMemory(message, process.memoryUsage.rss()) : message, options);
	transport.send = sendWithMemory;
	// After connect, so the SDK's own onmessage is in place to delegate to.
	armBundleStalenessWarning(transport, BUILD_HASH, checkBundleStaleness);
	console.error(
		`[cairn-mcp] aidb server ready - v${SERVER_VERSION}, build ${BUILD_HASH} @ ${BUILD_TIME} (stdio). ${describeTools()}`,
	);
}

if (isDirectEntry()) {
	main().catch((error: unknown) => {
		console.error("[cairn-mcp] fatal:", error);
		process.exit(1);
	});
}
