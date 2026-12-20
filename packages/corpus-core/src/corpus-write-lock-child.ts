/*
 * The far side of the process boundary for corpus-write-lock-node.test.ts (CAI-278).
 *
 * Contention between two OS processes cannot be observed from inside one of them: two tasks in one
 * runtime share a connection pool, an event loop and a heap, so they can pass a test that a real pair
 * of processes would fail. This child takes the lock for real and reports over stdout.
 *
 * Modes:
 *   hold <resource>                      take the lock until stdin receives RELEASE, then release it
 *   try-acquire <resource>              print ACQUIRED or REFUSED <code>, then exit 0 either way
 *   canonical-resource <resource>       print ACCEPT <canonical> or REFUSED <code>
 *   append <resource> <file> <suffix> <locked|unlocked>
 *                                       append once, optionally after acquiring the lock
 *   read-modify-write <resource> <file> <suffix> <locked|unlocked>
 *                                       read, wait for CONTINUE on stdin, then write the saved base
 *
 * `try-acquire` exits 0 on a refusal on purpose: the Rust cross-runtime test needs to tell a refusal
 * (the outcome under test) apart from a crash, and an exit code cannot carry that distinction.
 */
import {readFileSync, writeFileSync} from "node:fs";
import {createInterface} from "node:readline";

import {CorpusWriteLockError, canonicalCorpusResource} from "@cairn/core";
import {NodeCorpusWriteLock} from "./corpus-write-lock-node.ts";

function say(line: string): void {
	process.stdout.write(`${line}\n`);
}

/** A missing argument is a broken invocation, and saying so beats letting `undefined` reach SQLite. */
function requireArg(rest: readonly string[], index: number, name: string): string {
	const value = rest[index];
	if (value === undefined) throw new Error(`the corpus-write-lock child needs a <${name}> argument at position ${index}`);
	return value;
}

async function waitForCommand(expectedCommand: string): Promise<void> {
	const inputLines = createInterface({input: process.stdin});
	try {
		for await (const commandLine of inputLines) {
			if (commandLine !== expectedCommand) {
				throw new Error(`expected ${expectedCommand} on stdin, received ${commandLine}`);
			}
			return;
		}
		throw new Error(`stdin closed before ${expectedCommand} arrived`);
	} finally {
		inputLines.close();
		process.stdin.pause();
	}
}

async function append(lock: NodeCorpusWriteLock, rest: readonly string[]): Promise<void> {
	const resource = requireArg(rest, 0, "resource");
	const file = requireArg(rest, 1, "file");
	const suffix = requireArg(rest, 2, "suffix");
	const serialized = requireArg(rest, 3, "locked|unlocked") === "locked";
	if (serialized) say("WAITING");
	const handle = serialized ? await lock.acquire(resource) : undefined;
	try {
		const before = readFileSync(file, "utf8");
		writeFileSync(file, before + suffix);
		say("WROTE");
	} finally {
		await handle?.release();
	}
}

async function readModifyWrite(lock: NodeCorpusWriteLock, rest: readonly string[]): Promise<void> {
	const resource = requireArg(rest, 0, "resource");
	const file = requireArg(rest, 1, "file");
	const suffix = requireArg(rest, 2, "suffix");
	const serialized = requireArg(rest, 3, "locked|unlocked") === "locked";
	const handle = serialized ? await lock.acquire(resource) : undefined;
	try {
		const before = readFileSync(file, "utf8");
		say("READ");
		await waitForCommand("CONTINUE");
		writeFileSync(file, before + suffix);
		say("WROTE");
	} finally {
		await handle?.release();
	}
}

async function main(): Promise<void> {
	const [mode, ...rest] = process.argv.slice(2);
	if (mode === "canonical-resource") {
		const resource = requireArg(rest, 0, "resource");
		try {
			say(`ACCEPT ${canonicalCorpusResource(resource)}`);
		} catch (error) {
			if (!(error instanceof CorpusWriteLockError)) throw error;
			say(`REFUSED ${error.code}`);
		}
		return;
	}

	const lock = new NodeCorpusWriteLock({busyTimeoutMs: Number(process.env.CAIRN_TEST_BUSY_TIMEOUT_MS ?? 1_000)});

	if (mode === "hold") {
		const handle = await lock.acquire(requireArg(rest, 0, "resource"));
		say(`PID ${process.pid}`);
		say("READY");
		await waitForCommand("RELEASE");
		await handle.release();
		say("RELEASED");
		return;
	}

	if (mode === "append") {
		await append(lock, rest);
		return;
	}

	if (mode === "try-acquire") {
		try {
			const handle = await lock.acquire(requireArg(rest, 0, "resource"));
			say("ACQUIRED");
			await handle.release();
		} catch (error) {
			if (!(error instanceof CorpusWriteLockError)) throw error;
			say(`REFUSED ${error.code}`);
		}
		return;
	}

	if (mode === "read-modify-write") {
		await readModifyWrite(lock, rest);
		return;
	}

	throw new Error(`unknown corpus-write-lock child mode "${String(mode)}"`);
}

await main();
