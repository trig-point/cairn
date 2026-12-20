// Native interactive clients can leave a retired stdio child disconnected,
// so bundle publication must preserve the attached server's lifetime.

import {closeSync, fstatSync, openSync, realpathSync, statSync} from "node:fs";
import {dirname, join} from "node:path";
import {fileURLToPath} from "node:url";
import type {Transport} from "@modelcontextprotocol/sdk/shared/transport.js";

/**
 * What resolving the entry produced. `unresolved` carries the errno, because a
 * mid-rebuild ENOENT and an EACCES from a broken install want different
 * operator responses and are otherwise indistinguishable in the log.
 */
type EntryResolution =
	| {readonly kind: "resolved"; readonly path: string}
	| {readonly kind: "unresolved"; readonly detail: string};

export type StalenessVerdict =
	| {readonly kind: "current"}
	| {readonly kind: "stale"; readonly loaded: string; readonly published: string}
	| {readonly kind: "unknown"; readonly reason: string};

/**
 * Compares the bundle this process loaded against the one the entry publishes.
 *
 * An unresolvable entry is `unknown`, never `stale` or `current`: a rebuild is
 * briefly mid-flight on every publish, and reading that instant as either
 * answer would misreport a healthy server or claim an all-clear the check
 * never established.
 */
function compareBundlePaths(
	loadedRealPath: string,
	published: EntryResolution,
): StalenessVerdict {
	if (published.kind === "unresolved") {
		return {kind: "unknown", reason: `the published bundle path did not resolve (${published.detail})`};
	}
	if (published.path === loadedRealPath) return {kind: "current"};
	return {kind: "stale", loaded: loadedRealPath, published: published.path};
}

/**
 * Whether a staleness check should run at all for a given build stamp.
 *
 * Under tsx the server runs from source with no bundle to compare, so an armed
 * check would resolve nothing, read `unknown` forever, and log on every call.
 */
function shouldArm(buildHash: string): boolean {
	return buildHash !== "dev";
}

/**
 * Counts in-flight requests so bundle checks run between completed requests.
 */
class RequestBoundary {
	#inFlight = 0;

	opened(): void {
		this.#inFlight++;
	}

	/** True when this close leaves nothing in flight. */
	closed(): boolean {
		if (this.#inFlight > 0) this.#inFlight--;
		return this.#inFlight === 0;
	}

	get inFlight(): number {
		return this.#inFlight;
	}
}

type JsonRpcish = {readonly id?: unknown; readonly method?: unknown};

function isRequest(message: JsonRpcish): boolean {
	return message.id !== undefined && message.id !== null && typeof message.method === "string";
}

function isResponse(message: JsonRpcish): boolean {
	return message.id !== undefined && message.id !== null && message.method === undefined;
}


declare const __BUNDLE_NAME__: string;

type BundleIdentity =
	| {readonly kind: "resolved"; readonly path: string; readonly device: bigint; readonly inode: bigint}
	| {readonly kind: "unresolved"; readonly detail: string};

type LoadedBundle =
	| (Extract<BundleIdentity, {kind: "resolved"}> & {readonly descriptor: number})
	| Extract<BundleIdentity, {kind: "unresolved"}>;

function resolveEntry(path: string): BundleIdentity {
	try {
		const resolved = realpathSync(path);
		const identity = statSync(resolved, {bigint: true});
		if (!identity.isFile() || identity.ino === 0n) return {kind: "unresolved", detail: "bundle file identity unavailable"};
		return {kind: "resolved", path: resolved, device: identity.dev, inode: identity.ino};
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		return {kind: "unresolved", detail: code ?? String(error)};
	}
}

function pinLoadedBundle(path: string): LoadedBundle {
	let descriptor: number | undefined;
	try {
		const resolved = realpathSync(path);
		descriptor = openSync(resolved, "r");
		const identity = fstatSync(descriptor, {bigint: true});
		if (!identity.isFile() || identity.ino === 0n) {
			closeSync(descriptor);
			return {kind: "unresolved", detail: "bundle file identity unavailable"};
		}
		return {kind: "resolved", path: resolved, device: identity.dev, inode: identity.ino, descriptor};
	} catch (error) {
		if (descriptor !== undefined) closeSync(descriptor);
		const code = (error as NodeJS.ErrnoException).code;
		return {kind: "unresolved", detail: code ?? String(error)};
	}
}

/** Checks the published entry on each call against this process's loaded identity. */
export function createBundleStalenessCheck(
	buildHash: string,
	bundlePath = fileURLToPath(import.meta.url),
): () => StalenessVerdict {
	if (!shouldArm(buildHash)) return () => ({kind: "current"});
	// The compiled name identifies the loaded bytes even if the stable hard link
	// is replaced before this child finishes starting.
	const loadedPath = typeof __BUNDLE_NAME__ === "undefined" ? bundlePath : join(dirname(bundlePath), __BUNDLE_NAME__);
	// Keep one descriptor open for this server's lifetime so retention cannot free
	// the loaded inode and let unrelated bytes reuse its identity.
	const loaded = pinLoadedBundle(loadedPath);
	if (loaded.kind === "unresolved") {
		return () => ({kind: "unknown", reason: `the loaded bundle path did not resolve (${loaded.detail})`});
	}
	const descriptor = loaded.descriptor;
	const entryPath = join(dirname(loaded.path), "server.mjs");
	return () => {
		const published = resolveEntry(entryPath);
		if (published.kind === "unresolved") return compareBundlePaths(loaded.path, published);
		try {
			if (fstatSync(descriptor, {bigint: true}).nlink === 0n) return {kind: "stale", loaded: loaded.path, published: published.path};
		} catch (error) {
			return {kind: "unknown", reason: `the loaded bundle reference is unavailable (${(error as NodeJS.ErrnoException).code ?? String(error)})`};
		}
		if (loaded.device === published.device && loaded.inode === published.inode) return {kind: "current"};
		return {kind: "stale", loaded: loaded.path, published: published.path};
	};
}

/**
 * Reports a replaced bundle once while keeping the attached server available.
 *
 * Call AFTER `server.connect`, which is when the SDK installs the `onmessage`
 * this delegates to.
 */
export function armBundleStalenessWarning(
	transport: Transport,
	buildHash: string,
	checkBundleStaleness = createBundleStalenessCheck(buildHash),
): void {
	if (!shouldArm(buildHash)) return;

	const boundary = new RequestBoundary();
	let unknownReported = false;
	let staleReported = false;

	const deliver = transport.onmessage;
	transport.onmessage = (message, extra) => {
		if (isRequest(message)) boundary.opened();
		deliver?.(message, extra);
	};

	const send = transport.send.bind(transport);
	transport.send = async (message, options) => {
		await send(message, options);
		if (!isResponse(message)) return;
		if (!boundary.closed()) return;

		const verdict = checkBundleStaleness();
		if (verdict.kind === "unknown") {
			// Once only. A publish is mid-flight for an instant on every rebuild,
			// and a line per tool call would bury the one that matters.
			if (!unknownReported) {
				unknownReported = true;
				console.error(`[cairn-mcp] staleness undetermined: ${verdict.reason}. Still serving.`);
			}
			return;
		}
		if (verdict.kind === "current" || staleReported) return;

		staleReported = true;
		console.error("[cairn-mcp] Cairn was updated. Run /mcp to reconnect.");
	};
}
