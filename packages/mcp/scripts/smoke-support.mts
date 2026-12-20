/*
 * Shared pieces of the real-boundary smoke runs: a scratch publisher config that names this host
 * canonical over a scratch authoring root, and an MCP client over the built bundle's stdio.
 */
import {mkdir, mkdtemp, realpath, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join, resolve} from "node:path";
import {fileURLToPath, pathToFileURL} from "node:url";
import {shortHostname} from "@cairn/corpus-core/corpus-write-guard";
import {resolveCorpusWriteLockPath} from "@cairn/corpus-core/backup-inputs";

import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";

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
export async function connectBundle(environment: Record<string, string>): Promise<Client> {
	const transport = new StdioClientTransport({
		command: process.execPath,
		args: [bundlePath],
		env: environment,
		stderr: "pipe",
	});
	transport.stderr?.on("data", (chunk: Buffer) => report("HOST STDERR", chunk.toString("utf8").trimEnd()));
	const client = new Client({name: "cairn-mcp-smoke", version: "1"});
	await client.connect(transport);
	report("SERVER", client.getServerVersion());
	return client;
}
