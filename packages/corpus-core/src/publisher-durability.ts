import {constants, fstatSync, readSync, type Stats} from "node:fs";
import {open} from "node:fs/promises";
import {Socket} from "node:net";
import {dirname, relative, resolve, sep} from "node:path";
import {WriteError} from "./errors.ts";

export interface PublisherDurabilityOps {
	syncDirectory: (directory: string) => Promise<void>;
}

const realPublisherDurabilityOps: PublisherDurabilityOps = {
	syncDirectory: async (directory) => {
		const handle = await open(directory, constants.O_RDONLY);
		try {
			await handle.sync();
		} finally {
			await handle.close();
		}
	},
};

type LifetimeFileType = "fifo" | "socket";

interface LifetimeIdentity {
	dev: number;
	ino: number;
	type: LifetimeFileType;
}

interface LifetimeState {
	identity: LifetimeIdentity;
	socket: Socket;
	orphaned: boolean;
	reason: string;
}

const lifetimeStates = new Map<string, LifetimeState>();
const descriptorIdentities = new Map<number, string>();
const orphanedDescriptors = new Set<number>();

export function classifyPublishedError(
	error: unknown,
	published: boolean,
	containmentCode: "ESCAPES_INBOX" | "ESCAPES_ROOT",
): {error: unknown; durabilityUnconfirmed: boolean} {
	if (!published || (error instanceof WriteError && error.code === containmentCode)) {
		return {error, durabilityUnconfirmed: false};
	}
	if (error instanceof WriteError && error.code === "DURABILITY_UNCONFIRMED") {
		return {error, durabilityUnconfirmed: true};
	}
	const detail = error instanceof Error ? error.message : String(error);
	return {
		error: new WriteError(
			"DURABILITY_UNCONFIRMED",
			`published file durability could not be confirmed: ${detail}`,
		),
		durabilityUnconfirmed: true,
	};
}

function isInside(root: string, target: string): boolean {
	return target === root || target.startsWith(root + sep);
}

function addUnique(ordered: string[], directory: string): void {
	if (!ordered.includes(directory)) ordered.push(directory);
}

function directoriesAfterPublish(targetParent: string, root: string, createdDirectories: readonly string[]): string[] {
	const ordered: string[] = [targetParent];
	for (const createdDirectory of createdDirectories) {
		const firstCreated = resolve(createdDirectory);
		if (!isInside(root, firstCreated)) {
			throw new Error(`created directory escapes root: ${relative(root, firstCreated)}`);
		}
		let current = targetParent;
		while (isInside(root, current) && isInside(firstCreated, current)) {
			addUnique(ordered, current);
			if (current === firstCreated) break;
			current = dirname(current);
		}
		if (isInside(root, firstCreated)) addUnique(ordered, dirname(firstCreated));
	}
	return ordered;
}

/**
 * Syncs the published entry and every newly-created directory entry below the root.
 * Windows refuses directory fsync with EPERM, so this is the single platform skip.
 */
export async function syncPublishedDirectories(
	target: string,
	root: string,
	createdDirectories: readonly string[],
	ops: PublisherDurabilityOps = realPublisherDurabilityOps,
): Promise<void> {
	if (process.platform === "win32") return;
	const resolvedRoot = resolve(root);
	const targetParent = resolve(dirname(target));
	if (!isInside(resolvedRoot, targetParent)) {
		throw new Error(`published parent escapes root: ${relative(resolvedRoot, targetParent)}`);
	}
	for (const directory of directoriesAfterPublish(targetParent, resolvedRoot, createdDirectories)) {
		await ops.syncDirectory(directory);
	}
}

function lifetimeFd(): number | undefined {
	const raw = process.env.CAIRN_PUBLISHER_LIFETIME_FD;
	if (raw === undefined) return undefined;
	if (!/^\d+$/.test(raw)) {
		throw new WriteError("PUBLISHER_ORPHANED", "CAIRN_PUBLISHER_LIFETIME_FD is not a file descriptor number");
	}
	const descriptor = Number(raw);
	if (!Number.isSafeInteger(descriptor)) {
		throw new WriteError("PUBLISHER_ORPHANED", "CAIRN_PUBLISHER_LIFETIME_FD is outside the valid descriptor range");
	}
	return descriptor;
}

function lifetimeFileType(stats: Stats): LifetimeFileType | undefined {
	if (stats.isFIFO()) return "fifo";
	if (stats.isSocket()) return "socket";
	return undefined;
}

function lifetimeIdentity(stats: Stats, type: LifetimeFileType): LifetimeIdentity {
	// eslint-disable-next-line cairn/no-rounded-ino -- assertPublisherAlive returns immediately on win32.
	return {dev: stats.dev, ino: stats.ino, type};
}

function lifetimeIdentityKey(identity: LifetimeIdentity): string {
	// eslint-disable-next-line cairn/no-rounded-ino -- assertPublisherAlive returns immediately on win32.
	return `${identity.type}:${identity.dev}:${identity.ino}`;
}

function sameLifetimeIdentity(left: LifetimeIdentity, right: LifetimeIdentity): boolean {
	// eslint-disable-next-line cairn/no-rounded-ino -- assertPublisherAlive returns immediately on win32.
	return left.dev === right.dev && left.ino === right.ino && left.type === right.type;
}

function markLifetimeOrphaned(state: LifetimeState, reason: string): void {
	state.orphaned = true;
	if (state.reason === "publisher lifetime pipe is open") state.reason = reason;
}

function throwLifetimeOrphaned(reason: string): never {
	throw new WriteError("PUBLISHER_ORPHANED", reason);
}

function createLifetimeState(descriptor: number, identity: LifetimeIdentity): LifetimeState {
	const socket = new Socket({fd: descriptor, readable: false, writable: false});
	const state: LifetimeState = {
		identity,
		socket,
		orphaned: false,
		reason: "publisher lifetime pipe is open",
	};
	socket.on("error", (error: Error) => {
		markLifetimeOrphaned(state, `publisher lifetime pipe emitted an error: ${error.message}`);
	});
	socket.on("end", () => {
		markLifetimeOrphaned(state, "publisher lifetime pipe reached EOF");
	});
	socket.on("close", () => {
		markLifetimeOrphaned(state, "publisher lifetime pipe closed");
	});
	socket.unref();
	return state;
}

function boundLifetimeState(descriptor: number): {identityKey: string | undefined; state: LifetimeState | undefined} {
	if (orphanedDescriptors.has(descriptor)) {
		throwLifetimeOrphaned("publisher lifetime descriptor is permanently orphaned");
	}
	const identityKey = descriptorIdentities.get(descriptor);
	const state = identityKey === undefined ? undefined : lifetimeStates.get(identityKey);
	if (state?.orphaned) throwLifetimeOrphaned(state.reason);
	return {identityKey, state};
}

function readLifetimeStats(descriptor: number, identityKey: string | undefined): Stats {
	try {
		return fstatSync(descriptor);
	} catch (error) {
		if (identityKey !== undefined) {
			const state = lifetimeStates.get(identityKey);
			if (state) markLifetimeOrphaned(state, "publisher lifetime descriptor became invalid");
		}
		orphanedDescriptors.add(descriptor);
		throwLifetimeOrphaned(`publisher lifetime pipe check failed: ${(error as Error).message}`);
	}
}

function resolveLifetimeState(descriptor: number): LifetimeState {
	const bound = boundLifetimeState(descriptor);
	const stats = readLifetimeStats(descriptor, bound.identityKey);
	const type = lifetimeFileType(stats);
	if (type === undefined) {
		if (bound.state) markLifetimeOrphaned(bound.state, "publisher lifetime descriptor changed type");
		orphanedDescriptors.add(descriptor);
		throwLifetimeOrphaned("publisher lifetime descriptor is not a pipe or socket");
	}
	const identity = lifetimeIdentity(stats, type);
	const identityKey = lifetimeIdentityKey(identity);
	if (bound.identityKey === undefined) {
		let state = lifetimeStates.get(identityKey);
		if (state === undefined) {
			try {
				state = createLifetimeState(descriptor, identity);
			} catch (error) {
				orphanedDescriptors.add(descriptor);
				throwLifetimeOrphaned(`publisher lifetime socket setup failed: ${(error as Error).message}`);
			}
		}
		lifetimeStates.set(identityKey, state);
		descriptorIdentities.set(descriptor, identityKey);
		return state;
	}
	if (!bound.state || !sameLifetimeIdentity(bound.state.identity, identity)) {
		if (bound.state) markLifetimeOrphaned(bound.state, "publisher lifetime descriptor identity changed");
		throwLifetimeOrphaned("publisher lifetime descriptor identity changed");
	}
	return bound.state;
}

function drainLifetimePipe(descriptor: number, state: LifetimeState): void {
	const buffer = Buffer.allocUnsafe(4096);
	try {
		while (true) {
			let bytesRead: number;
			try {
				bytesRead = readSync(descriptor, buffer, 0, buffer.length, null);
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (code === "EAGAIN" || code === "EWOULDBLOCK") return;
				throw error;
			}
			if (bytesRead === 0) {
				markLifetimeOrphaned(state, "publisher lifetime pipe reached EOF");
				throwLifetimeOrphaned(state.reason);
			}
		}
	} catch (error) {
		if (error instanceof WriteError) throw error;
		markLifetimeOrphaned(state, `publisher lifetime pipe check failed: ${(error as Error).message}`);
		throwLifetimeOrphaned(state.reason);
	}
}

/** Checks the parent lifetime pipe immediately before a publish syscall. */
export async function assertPublisherAlive(): Promise<void> {
	const descriptor = lifetimeFd();
	if (descriptor === undefined || process.platform === "win32") return;
	const state = resolveLifetimeState(descriptor);
	if (state.orphaned) throwLifetimeOrphaned(state.reason);
	drainLifetimePipe(descriptor, state);
	await Promise.resolve();
}
