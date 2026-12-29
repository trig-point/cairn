/*
 * Shared pieces of the real-boundary smoke runs: a scratch publisher config that names this host
 * canonical over a scratch authoring root, and an MCP client over the built bundle's stdio.
 */
import {mkdir, mkdtemp, realpath, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join, resolve} from "node:path";
import {fileURLToPath, pathToFileURL} from "node:url";
import {CORPUS_READER_MCP_CLIENT_NAME} from "@cairn/contract";
import type {CorpusReadLocalReply, CorpusReadLocalRequest, CorpusRelayLocalReply, CorpusRelayLocalRequest} from "@cairn/contract/fleet";
import {shortHostname} from "@cairn/corpus-core/corpus-write-guard";
import {resolveCorpusWriteLockPath} from "@cairn/corpus-core/backup-inputs";

import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";

import {fakeRelay} from "../test/support.mts";

export const bundlePath = resolve(dirname(fileURLToPath(import.meta.url)), "..", "dist", "server.mjs");

export function report(label: string, value: unknown): void {
	process.stdout.write(`${label} ${typeof value === "string" ? value : JSON.stringify(value)}\n`);
}

export interface ScratchPublisher {
	readonly directory: string;
	readonly authoringRoot: string;
	/** The variables that point the publisher at the scratch config, root and lock. */
	readonly environment: Record<string, string>;
}

/** A publisher config naming this host canonical over an empty scratch authoring root. */
export async function scratchPublisher(label: string): Promise<ScratchPublisher> {
	const directory = await realpath(await mkdtemp(join(tmpdir(), `cairn-${label}-`)));
	const authoringRoot = join(directory, "authoring-root");
	await mkdir(authoringRoot, {recursive: true});
	const configPath = join(directory, "publisher-config.json");
	const host = shortHostname();
	await writeFile(
		configPath,
		JSON.stringify({
			corpusHome: join(directory, "corpus-home"),
			remoteUrl: pathToFileURL(join(directory, "remote-repository")).href,
			fetchIntervalMinutes: 5,
			freshnessWindowMinutes: 15,
			canonical: {host, authoringRoot},
		}),
		"utf8",
	);
	return {
		directory,
		authoringRoot,
		environment: {
			HOME: directory,
			USERPROFILE: directory,
			XDG_STATE_HOME: join(directory, ".local", "state"),
			AIDB_CORPUS_CONFIG: configPath,
			AIDB_ROOT: authoringRoot,
			CAIRN_CORPUS_WRITE_LOCK_DB: resolveCorpusWriteLockPath({HOME: directory}),
			CAIRN_DISABLE_DENSE: "1",
		},
	};
}

/** An MCP client over a freshly spawned bundle, with its stderr echoed under a label. */
export async function connectBundle(environment: Record<string, string>, clientName = "cairn-mcp-smoke"): Promise<Client> {
	const transport = new StdioClientTransport({
		command: process.execPath,
		args: [bundlePath],
		env: environment,
		stderr: "pipe",
	});
	transport.stderr?.on("data", (chunk: Buffer) => report("HOST STDERR", chunk.toString("utf8").trimEnd()));
	const client = new Client({name: clientName, version: "1"});
	await client.connect(transport);
	report("SERVER", client.getServerVersion());
	return client;
}

export interface HostReadRelay {
	readonly stateRoot: string;
	readonly corpusPublisher: {readonly nodePath: string; readonly serverPath: string};
	startReader(environment: Record<string, string>): Promise<void>;
	close(): Promise<void>;
}

/** Stands in for the host connector relay in smokes by forwarding reads to a real reading process. */
export async function createHostReadRelay(
	onWrite?: (request: CorpusRelayLocalRequest) => CorpusRelayLocalReply | Promise<CorpusRelayLocalReply>,
): Promise<HostReadRelay> {
	let readerClient: Client | undefined;
	const relay = await fakeRelay<CorpusReadLocalRequest | CorpusRelayLocalRequest, CorpusReadLocalReply | CorpusRelayLocalReply>(async (request) => {
		if (!("type" in request)) {
			if (onWrite === undefined) {
				return {
					relay: 1,
					operationId: request.operationId,
					sent: false,
					result: {outcome: "error", code: "internal", message: "Smoke relay has no write handler"},
				};
			}
			return onWrite(request);
		}
		if (readerClient === undefined) {
			return {
				relay: 1,
				type: "connector.corpus.read.reply",
				requestId: request.requestId,
				result: {outcome: "refused", refusal: "host-corpus-restarting", message: "Smoke corpus reader has not started"},
			};
		}
		const result = await readerClient.callTool({name: request.tool, arguments: {...request.arguments}});
		const parts = Array.isArray(result.content) ? result.content as {type?: unknown; text?: unknown}[] : [];
		const text = parts
			.filter((part) => part.type === "text" && typeof part.text === "string")
			.map((part) => part.text as string)
			.join("\n");
		return {
			relay: 1,
			type: "connector.corpus.read.reply",
			requestId: request.requestId,
			result: {
				outcome: "answered",
				isError: result.isError === true,
				text,
				...(result.structuredContent !== undefined ? {structuredContent: result.structuredContent as never} : {}),
			},
		};
	});
	return {
		stateRoot: relay.stateRoot,
		corpusPublisher: {nodePath: process.execPath, serverPath: bundlePath},
		startReader: async (environment) => {
			readerClient = await connectBundle(environment, CORPUS_READER_MCP_CLIENT_NAME);
		},
		close: async () => {
			await readerClient?.close();
			await relay.close();
		},
	};
}
