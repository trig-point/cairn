import {lstat, open, readFile} from "node:fs/promises";
import {join} from "node:path";
import {appendSynced} from "@cairn/knowledge-model";

import {assertCorpusHost, corpusConfigPath, parseCorpusConfig} from "./corpus-write-guard.ts";
import {CorpusWriteRefusedError} from "./errors.ts";
import {KNOWLEDGE_DIRECTORY} from "./inbox/knowledge-path.ts";

const READS_FILE = "reads.jsonl";
const DAY_MS = 24 * 60 * 60 * 1000;

export interface KnowledgeReadRecord {
	readonly time: string;
	readonly subject: object;
	readonly status: string;
	readonly level?: string;
}

export interface KnowledgeReadCount {
	readonly reads: number;
	readonly byStatus: Readonly<Record<string, number>>;
	readonly damagedLines: number;
}

export class KnowledgeReadCountError extends Error {
	constructor(readonly code: "no-knowledge-log" | "knowledge-reads-unreadable", message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "KnowledgeReadCountError";
	}
}

const noLog = () => new KnowledgeReadCountError("no-knowledge-log",
	"No knowledge log on this machine, and reads are not counted without one. Run this on the corpus host.");

const unreadable = (path: string, cause?: unknown) => {
	const code = (cause as NodeJS.ErrnoException | undefined)?.code;
	return new KnowledgeReadCountError("knowledge-reads-unreadable", `Could not read ${path}${code === undefined ? "" : ` (${code})`}.`, {cause});
};

function absentAs<Value>(value: Value) {
	return (error: unknown): Value => {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return value;
		throw error;
	};
}

const entryAt = (path: string) => lstat(path).catch(absentAs(undefined));

// A link or a pipe here could send the line elsewhere or hold the lock.
async function readsFile(directory: string) {
	const path = join(directory, READS_FILE);
	const entry = await entryAt(path);
	if (entry !== undefined && (!entry.isFile() || entry.nlink !== 1)) throw unreadable(path);
	return {path, size: entry?.size ?? 0};
}

async function endsMidLine(path: string, size: number): Promise<boolean> {
	const handle = await open(path, "r");
	try {
		const {buffer} = await handle.read(Buffer.alloc(1), 0, 1, size - 1);
		return buffer.toString() !== "\n";
	} finally {
		await handle.close();
	}
}

/** Call under the knowledge write lock. */
export async function appendKnowledgeRead(directory: string, record: KnowledgeReadRecord): Promise<void> {
	const {path, size} = await readsFile(directory);
	// A crash can leave half a line; ending it first keeps this record whole.
	const start = size > 0 && await endsMidLine(path, size) ? "\n" : "";
	await appendSynced(path, `${start}${JSON.stringify(record)}\n`);
}

async function hostKnowledgeDirectory(env: NodeJS.ProcessEnv): Promise<string> {
	const configPath = corpusConfigPath(env);
	const text = await readFile(configPath, "utf8").catch(absentAs(undefined));
	if (text === undefined) throw noLog();
	const config = parseCorpusConfig(text);
	if (config === null) throw unreadable(configPath);
	try {
		assertCorpusHost(config);
	} catch (error) {
		if (error instanceof CorpusWriteRefusedError) throw noLog();
		throw error;
	}
	const directory = join(config.canonical.authoringRoot, KNOWLEDGE_DIRECTORY);
	const entry = await entryAt(directory);
	if (entry === undefined) throw noLog();
	if (!entry.isDirectory()) throw unreadable(directory);
	if (await entryAt(join(directory, "identity.jsonl")) === undefined) throw noLog();
	return directory;
}

function parseLine(line: string): {time: number; status: string} | undefined {
	try {
		const {time, status} = JSON.parse(line) as {time?: unknown; status?: unknown};
		const at = typeof time === "string" ? Date.parse(time) : Number.NaN;
		return Number.isFinite(at) && typeof status === "string" ? {time: at, status} : undefined;
	} catch (error) {
		if (error instanceof SyntaxError || error instanceof TypeError) return undefined;
		throw error;
	}
}

function tally(path: string, text: string, since: number): KnowledgeReadCount {
	const lines = text.split("\n");
	const statuses = new Map<string, number>();
	let parsed = 0;
	let damagedLines = 0;
	let damagedWholeLines = 0;
	for (const [index, line] of lines.entries()) {
		if (line === "") continue;
		const record = parseLine(line);
		if (record === undefined) {
			damagedLines += 1;
			if (index < lines.length - 1) damagedWholeLines += 1;
			continue;
		}
		parsed += 1;
		if (record.time >= since) statuses.set(record.status, (statuses.get(record.status) ?? 0) + 1);
	}
	// A lone half line is a crash; finished lines with no record among them are not this file.
	if (parsed === 0 && damagedWholeLines > 0) {
		throw new KnowledgeReadCountError("knowledge-reads-unreadable", `${path} holds no readable line.`);
	}
	const reads = [...statuses.values()].reduce((sum, count) => sum + count, 0);
	return {reads, byStatus: Object.fromEntries(statuses), damagedLines};
}

/** Counts the reads this corpus host recorded, over the last `days` days or all of them. Creates nothing. */
export async function countKnowledgeReads(env: NodeJS.ProcessEnv, days?: number): Promise<KnowledgeReadCount> {
	let path: string | undefined;
	try {
		const directory = await hostKnowledgeDirectory(env);
		path = join(directory, READS_FILE);
		await readsFile(directory);
		const text = await readFile(path, "utf8").catch(absentAs(""));
		return tally(path, text, days === undefined ? Number.NEGATIVE_INFINITY : Date.now() - days * DAY_MS);
	} catch (error) {
		if (error instanceof KnowledgeReadCountError) throw error;
		throw unreadable(path ?? "the knowledge log", error);
	}
}
