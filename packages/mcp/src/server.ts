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
import {CORPUS_READER_MCP_CLIENT_NAME, corpusDocumentHref} from "@cairn/contract";
import {agentInstructions} from "@cairn/contract/guides";
import type {Transport} from "@modelcontextprotocol/sdk/shared/transport.js";
import {withReaderMemory} from "./reader-memory.ts";
import {canonicalBrowserOrigin, configuredPageOrigin, configuredPublicBrowserOrigin, loadConfig} from "@cairn/contract/config";
import {CorpusHomePolicyError, preflightCorpusHome} from "@cairn/contract/corpus-home-policy";
import {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js";
import {StdioServerTransport} from "@modelcontextprotocol/sdk/server/stdio.js";

import {createKeptSearchStore, readDirectPublishAdmission, registerCorpusTools, searchHealthcheck, SERVER_VERSION, type SuggestBridgesResult} from "@cairn/corpus-core";
import {windowsPublishPrivacy} from "@cairn/connector/windows-publish-privacy";
import {sanitizeReadPath} from "@cairn/corpus-core/read-path";

import {armBundleStalenessWarning, createBundleStalenessCheck} from "./bundle-staleness.ts";
import {callerContextFromEnvironment, currentCallerContext, type CallerContext} from "./caller-context.ts";
import {warnOncePerProcess} from "./config-warning.ts";
import {registerDirectorTools} from "./director-tools.ts";
import {registerGuideTool} from "./guide-tool.ts";
import {createForwardWrite} from "./forward/forward-write.ts";
import {createForwardRead} from "./forward/forward-read.ts";
import {exchangeCorpusRelay} from "./forward/relay-client.ts";
import {resolveWriteRoute} from "./forward/route.ts";
import {readLaneModelSettings} from "./lane-model-settings.ts";
import {createPublicationReader} from "./publication.ts";
import {resolveReadRoot, resolveReadRoute} from "./read-root.ts";
import {createToolRegistrar} from "./tool-registrar.ts";

if (process.argv.length === 3 && process.argv[2] === "--read-lane-model-settings") {
	const started = performance.now();
	const progress = setInterval(() => {
		const seconds = Math.floor((performance.now() - started) / 1000);
		process.stderr.write(`cairn: Reading lane model settings (${seconds}s)\n`);
	}, 2_000).unref();
	const answer = await readLaneModelSettings(process.env, line => process.stderr.write(`${line}\n`))
		.finally(() => clearInterval(progress));
	await new Promise<void>(resolve => process.stdout.write(`${JSON.stringify(answer)}\n`, () => resolve()));
	process.exit(answer.status === "unreadable" ? 1 : 0);
}

try {
	await preflightCorpusHome(process.env);
} catch (error) {
	if (!(error instanceof CorpusHomePolicyError)) throw error;
	console.error(`[cairn-mcp] ${error.message}`);
	process.exit(1);
}

// Injected by build.mjs at bundle time (esbuild `define`). Under tsx/dev they
// are undefined; `typeof` guards that without throwing, reporting "dev".
declare const __BUILD_HASH__: string;
declare const __BUILD_TIME__: string;
const BUILD_HASH = typeof __BUILD_HASH__ === "string" ? __BUILD_HASH__ : "dev";
const BUILD_TIME = typeof __BUILD_TIME__ === "string" ? __BUILD_TIME__ : "dev";

const startupEnvironment: NodeJS.ProcessEnv = {...process.env};
let stdioClientName: string | undefined;
const activeCaller = (): CallerContext => currentCallerContext(callerContextFromEnvironment(startupEnvironment, stdioClientName));
// The build rides in the reported version, not only the boot banner: a client
// can read serverInfo, whereas "connected" says nothing about which bundle a
// session is talking to (CAI-1091).
const server = new McpServer({
	name: "cairn-aidb",
	version: `${SERVER_VERSION}+${BUILD_HASH}`,
// The child that publishes serves the connector, not an agent.
}, startupEnvironment.CAIRN_PUBLISHER_LIFETIME_FD === undefined ? {instructions: agentInstructions()} : {});

const registrar = createToolRegistrar(server, startupEnvironment);
const checkBundleStaleness = createBundleStalenessCheck(BUILD_HASH);

function isLocalCanonicalClient(caller: CallerContext = activeCaller()): boolean {
	return caller.environment.CAIRN_PUBLISHER_LIFETIME_FD !== undefined || caller.clientName === CORPUS_READER_MCP_CLIENT_NAME;
}

async function resolveDocumentUrl(relativePath: string): Promise<string | undefined> {
	const caller = activeCaller();
	// Connector helpers require a single text block. The MCP that answers the agent adds the URL.
	if (isLocalCanonicalClient(caller)) return undefined;
	try {
		const config = await loadConfig({environment: caller.environment, onWarning: warnOncePerProcess});
		const host = config.sidecar.fleet?.machines.some(machine => machine.nodeId === config.daemon.nodeId) === true;
		const memberOrigin = canonicalBrowserOrigin(config.connector?.uplink.browserOrigin ?? "");
		const origin = host ? configuredPageOrigin(config.sidecar, config.tunnel.browserHostname)
			: memberOrigin?.startsWith("https:") === true ? memberOrigin
			: configuredPublicBrowserOrigin(config.sidecar.allowedOrigins, config.tunnel.browserHostname);
		return origin === undefined ? undefined : `${origin}${corpusDocumentHref(sanitizeReadPath(relativePath))}`;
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
	forwardWrite: createForwardWrite({resolveRoute: () => resolveWriteRoute(activeCaller().environment), exchange: (target, request, signal) => exchangeCorpusRelay(target, request, undefined, undefined, signal), log: line => console.error(line)}, checkBundleStaleness),
	admitDirectPublish: async (refused) => activeCaller().environment.CAIRN_PUBLISHER_LIFETIME_FD === undefined || activeCaller().environment.CAIRN_PUBLISHER_DIRECT_RECEIPTS === "1"
		? readDirectPublishAdmission(undefined, process.platform === "win32" ? windowsPublishPrivacy() : undefined, refused) : undefined,
	forwardRead: createForwardRead(() => resolveReadRoute(activeCaller().environment, isLocalCanonicalClient())),
	readPublication: createPublicationReader({environment: () => activeCaller().environment}),
	// The connector's reader answers members, who may read what they wrote a moment ago.
	resolveReadRoot: async () => ({...await resolveReadRoot(activeCaller().environment), forceFresh: activeCaller().clientName === CORPUS_READER_MCP_CLIENT_NAME}),
	resolveDocumentUrl,
	publisherEnvironment: startupEnvironment,
	keptBridgeSearch: () => (activeCaller().clientName === CORPUS_READER_MCP_CLIENT_NAME ? keptBridgeSearches : undefined),
});

registerDirectorTools(registrar, {environment: startupEnvironment});
registerGuideTool(registrar);

// The SDK holds one handler, so the registrar's runs first from inside this one.
const registrarInitialized = server.server.oninitialized;
server.server.oninitialized = () => {
	registrarInitialized?.();
	stdioClientName = server.server.getClientVersion()?.name;
	// Only the connector's reader checks search at its start; other servers forward reads to it.
	if (stdioClientName !== CORPUS_READER_MCP_CLIENT_NAME) return;
	// Not awaited, so the reader's first answer is not delayed.
	void resolveReadRoute(startupEnvironment, true).then((route) => {
		if (route.route === "local") return searchHealthcheck(() => resolveReadRoot(startupEnvironment));
		return undefined;
	}).catch((error: unknown) => console.error("[cairn-mcp] search healthcheck unavailable:", error));
};

async function main(): Promise<void> {
	const transport = new StdioServerTransport();
	await server.connect(transport);
	const send: Transport["send"] = transport.send.bind(transport);
	const sendWithMemory: Transport["send"] = (message, options) => send(activeCaller().clientName === CORPUS_READER_MCP_CLIENT_NAME
		? withReaderMemory(message, process.memoryUsage.rss()) : message, options);
	transport.send = sendWithMemory;
	// After connect, so the SDK's own onmessage is in place to delegate to.
	armBundleStalenessWarning(transport, BUILD_HASH, checkBundleStaleness);
	console.error(
		`[cairn-mcp] aidb server ready - v${SERVER_VERSION}, build ${BUILD_HASH} @ ${BUILD_TIME} (stdio). ${registrar.describe()}`,
	);
}

main().catch((error: unknown) => {
	console.error("[cairn-mcp] fatal:", error);
	process.exit(1);
});
