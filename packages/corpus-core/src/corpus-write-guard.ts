/*
 * @cairn/mcp: positive authorization for every corpus mutation (CAI-1754).
 *
 * Fleet machines run this same server against a read-only snapshot of the
 * canonical corpus. A guard keyed on the absence of something, such as a
 * missing snapshot marker or a cleared read-only bit, authorizes every
 * unconfigured machine, which inverts what defence in depth wants.
 * Authorization here is positive instead: a write proceeds only when this host
 * and this root are the two the operator named in
 * the publisher config file. A host with no config refuses
 * everything, which is the correct answer on a machine nobody designated.
 *
 * The guard runs before the publisher touches the filesystem, so a refusal
 * leaves the tree byte-identical. The write tools stay registered and surface
 * the typed refusal to the agent rather than vanishing from the tool list.
 */
import {execFile, execFileSync} from "node:child_process";
import {DEFAULT_CORPUS_PUBLISHER_CONFIG_RELATIVE_PATH} from "@cairn/contract/config";
import {readHostRefusal} from "@cairn/contract/host-record";
import {lstat, readFile, realpath, stat} from "node:fs/promises";
import {homedir, hostname} from "node:os";
import {basename, dirname, isAbsolute, join, relative, resolve, sep} from "node:path";
import {isAgentProfilePath} from "./inbox/agent-profile-path.ts";
import {isKnowledgePath, KNOWLEDGE_PATH_REFUSAL} from "./inbox/knowledge-path.ts";
import {SNAPSHOT_MARKER_FILENAME} from "./corpus-freshness.ts";
import {type CorpusWriteRefusalCode, CorpusWriteRefusedError} from "./errors.ts";

/** Overrides the config location; the installer and the tests both use it. */
export const CORPUS_CONFIG_ENV = "AIDB_CORPUS_CONFIG";

/** Config path relative to the owning user's home directory. */
export const CORPUS_CONFIG_RELATIVE_PATH = join(DEFAULT_CORPUS_PUBLISHER_CONFIG_RELATIVE_PATH);

interface CanonicalBlock {
	/** `hostname -s` of the machine that owns the writable authoring tree. */
	host: string;
	/** Absolute path of that tree; the only root a write may target. */
	authoringRoot: string;
}

export interface CorpusConfig {
	corpusHome: string;
	remoteUrl?: string;
	fetchIntervalMinutes: number;
	freshnessWindowMinutes: number;
	canonical: CanonicalBlock;
}

/**
 * Parse a corpus config, returning null when the document cannot authorize
 * anything. Null and a throw would be the same outcome here (every write
 * refuses), but null keeps the caller's refusal vocabulary in one place.
 */
export function parseCorpusConfig(raw: string): CorpusConfig | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (typeof parsed !== "object" || parsed === null) return null;
	const candidate = parsed as Record<string, unknown>;
	const canonical = candidate.canonical;
	if (typeof canonical !== "object" || canonical === null) return null;
	const canonicalBlock = canonical as Record<string, unknown>;
	const host = canonicalBlock.host;
	const authoringRoot = canonicalBlock.authoringRoot;
	const corpusHome = candidate.corpusHome;
	const remoteUrl = candidate.remoteUrl;
	if (typeof host !== "string" || host.length === 0) return null;
	if (typeof authoringRoot !== "string" || !isAbsolute(authoringRoot)) return null;
	if (typeof corpusHome !== "string" || !isAbsolute(corpusHome)) return null;
	if (remoteUrl !== undefined && (typeof remoteUrl !== "string" || remoteUrl.length === 0)) return null;
	const fetchIntervalMinutes = positiveNumber(candidate.fetchIntervalMinutes);
	const freshnessWindowMinutes = positiveNumber(candidate.freshnessWindowMinutes);
	if (fetchIntervalMinutes === null || freshnessWindowMinutes === null) return null;
	return {
		corpusHome,
		...(remoteUrl === undefined ? {} : {remoteUrl}),
		fetchIntervalMinutes,
		freshnessWindowMinutes,
		canonical: {host, authoringRoot},
	};
}

function positiveNumber(value: unknown): number | null {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
	return value;
}

/** Absolute path of the config this process reads. */
export function corpusConfigPath(env: NodeJS.ProcessEnv = process.env): string {
	const override = env[CORPUS_CONFIG_ENV]?.trim();
	if (override) return resolve(override);
	const home = env.HOME?.trim() || env.USERPROFILE?.trim();
	if (home) return join(resolve(home), CORPUS_CONFIG_RELATIVE_PATH);
	return resolve(CORPUS_CONFIG_RELATIVE_PATH);
}

/** Null when the file is absent or cannot authorize anything. */
async function loadCorpusConfig(env: NodeJS.ProcessEnv = process.env): Promise<CorpusConfig | null> {
	try {
		return parseCorpusConfig(await readFile(corpusConfigPath(env), "utf8"));
	} catch {
		return null;
	}
}

/*
 * The config stores `hostname -s`, so the comparison runs the same command
 * rather than a lookalike. Windows has no such flag and a failed spawn must not
 * invent a name, so both fall back to the first label of os.hostname().
 */
export function shortHostname(platform: NodeJS.Platform = process.platform): string {
	if (platform !== "win32") {
		try {
			return shortHostnameFromOutput(execFileSync("hostname", ["-s"], {encoding: "utf8", timeout: 5_000}));
		} catch {
			/* fall through to the os module */
		}
	}
	return fallbackHostname();
}

export async function shortHostnameAsync(platform: NodeJS.Platform = process.platform): Promise<string> {
	if (platform !== "win32") {
		try {
			const observed = await new Promise<string>((resolve, reject) => {
				execFile("hostname", ["-s"], {encoding: "utf8", timeout: 5_000}, (error, stdout) => {
					if (error !== null) reject(new Error(error.message, {cause: error}));
					else resolve(stdout);
				});
			});
			return shortHostnameFromOutput(observed);
		} catch {
			/* fall through to the os module */
		}
	}
	return fallbackHostname();
}

function shortHostnameFromOutput(output: string): string {
	const observed = output.trim();
	return observed.length > 0 ? observed : fallbackHostname();
}

function fallbackHostname(): string {
	return hostname().split(".")[0] ?? "";
}

function isInside(parent: string, child: string): boolean {
	return child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}

/*
 * Fail closed. An earlier version fell back to a lexical resolve whenever
 * realpath threw, which authorized a canonical root that did not exist: the
 * fallback read as proof of identity while proving nothing.
 */
async function requireRealPath(target: string, unresolvable: CorpusWriteRefusalCode): Promise<string> {
	try {
		return await realpath(target);
	} catch (err) {
		throw new CorpusWriteRefusedError(unresolvable, `${resolve(target)} cannot be resolved: ${(err as Error).message}`);
	}
}

/*
 * The one path allowed a lexical answer: the store does not exist before the
 * first install, and an absent store contains nothing to be inside of.
 */
async function resolveSnapshotStore(corpusHome: string): Promise<string> {
	const snapshots = join(corpusHome, "snapshots");
	try {
		return await realpath(snapshots);
	} catch {
		return resolve(snapshots);
	}
}

/**
 * Realpath of the nearest existing component with the missing tail rejoined, so
 * a destination that does not exist yet still resolves through the symlinks
 * above it. This catches an `_inbox` alias pointing into a snapshot.
 *
 * The walk asks lstat first, and that ordering is what makes it correct. An
 * earlier version asked realpath and read any failure as "this segment does not
 * exist". That is wrong for a dangling symlink: the link is there, realpath
 * fails on its absent target, and the walk stepped over it and authorized the
 * link's own path. The write then followed the link into a snapshot. A
 * component that exists but does not resolve is a refusal, never a gap.
 */
export async function resolveCorpusDestination(target: string): Promise<string> {
	const missingTail: string[] = [];
	let probe = resolve(target);
	for (;;) {
		let entry;
		try {
			entry = await lstat(probe);
		} catch {
			const parent = dirname(probe);
			if (parent === probe) {
				throw new CorpusWriteRefusedError("DESTINATION_UNRESOLVABLE", `no existing ancestor of ${resolve(target)}`);
			}
			missingTail.push(basename(probe));
			probe = parent;
			continue;
		}
		try {
			return join(await realpath(probe), ...missingTail.slice().reverse());
		} catch (err) {
			const shape = entry.isSymbolicLink() ? "a symlink that does not resolve" : "unresolvable";
			throw new CorpusWriteRefusedError(
				"DESTINATION_DANGLING_SYMLINK",
				`${probe} exists and is ${shape}: ${(err as Error).message}`,
			);
		}
	}
}

async function fileExists(target: string): Promise<boolean> {
	try {
		await stat(target);
		return true;
	} catch {
		return false;
	}
}

/**
 * Throw unless this host and `root` are the canonical pair the operator
 * configured, and return the resolved real root. Callers write THROUGH the
 * returned path rather than their own argument, so the path that was checked
 * is the path that is used. Called as the first act of every corpus mutator,
 * before any filesystem call, so a refusal mutates nothing.
 */
export async function assertWriteAuthorized(root: string, env: NodeJS.ProcessEnv = process.env, observedHost?: string): Promise<string> {
	const configPath = corpusConfigPath(env);
	const config = await loadCorpusConfig(env);
	if (config === null) {
		throw new CorpusWriteRefusedError("NO_CANONICAL_CONFIG", `expected a canonical block in ${configPath}`);
	}

	assertCorpusHost(config, observedHost);
	await assertHostNotStopped(env);

	const realRoot = await requireRealPath(root, "ROOT_UNRESOLVABLE");

	// Ahead of the authoring-root comparison on purpose: a config whose
	// authoringRoot was retargeted into the snapshot store would otherwise pass.
	// The equality half of isInside is load-bearing here: it is the only clause
	// that refuses an authoringRoot that IS the snapshots directory, since the
	// prefix clause compares against a trailing separator.
	const snapshotsDir = await resolveSnapshotStore(config.corpusHome);
	if (isInside(snapshotsDir, realRoot)) {
		throw new CorpusWriteRefusedError("ROOT_IS_SNAPSHOT", `${realRoot} resolves under ${snapshotsDir}`);
	}

	const authoringRoot = await requireRealPath(config.canonical.authoringRoot, "AUTHORING_ROOT_UNRESOLVABLE");
	assertCorpusRootIdentity(realRoot, authoringRoot, snapshotsDir);

	if (await fileExists(join(realRoot, SNAPSHOT_MARKER_FILENAME))) {
		throw new CorpusWriteRefusedError(
			"SNAPSHOT_MARKER_PRESENT",
			`${join(realRoot, SNAPSHOT_MARKER_FILENAME)} exists; remove it if this tree is really the authoring tree`,
		);
	}
	return realRoot;
}

/**
 * Throw unless `destination` lands inside the authoring tree, and return the
 * resolved real path. Authorizing the root is not enough on its own: the
 * publishers resolve an alias under the root and then treat ITS realpath as the
 * containment boundary, so a static `<authoringRoot>/_inbox` symlink pointing
 * at a writable snapshot carried a write straight into that snapshot through a
 * fully authorized root. Bind the decision to the path that will actually be
 * mutated, before any mkdir, temporary file or rename, and hand that resolved
 * path back so the caller writes through it.
 *
 * A retarget between this resolution and the write is the standard filesystem
 * race every checker on a path has, and it is left as a residual rather than
 * chased with a fourth check: Node exposes no openat, so the chain cannot be
 * pinned, and another check would only move the same window.
 */
export async function assertDestinationAuthorized(destination: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
	const configPath = corpusConfigPath(env);
	const config = await loadCorpusConfig(env);
	if (config === null) {
		throw new CorpusWriteRefusedError("NO_CANONICAL_CONFIG", `expected a canonical block in ${configPath}`);
	}

	// Re-checked here so this function is correct on its own. Every caller runs
	// assertWriteAuthorized first today, and that ordering is not a guarantee a
	// future caller inherits.
	const observedHost = shortHostname();
	if (observedHost !== config.canonical.host) {
		throw new CorpusWriteRefusedError(
			"NOT_CANONICAL_HOST",
			`this host is ${observedHost}, canonical is ${config.canonical.host}`,
		);
	}

	await assertHostNotStopped(env);

	const realDestination = await resolveCorpusDestination(destination);
	const snapshotsDir = await resolveSnapshotStore(config.corpusHome);
	if (isInside(snapshotsDir, realDestination)) {
		throw new CorpusWriteRefusedError(
			"DESTINATION_IS_SNAPSHOT",
			`${resolve(destination)} resolves to ${realDestination}, under ${snapshotsDir}`,
		);
	}

	const authoringRoot = await requireRealPath(config.canonical.authoringRoot, "AUTHORING_ROOT_UNRESOLVABLE");
	const requestedPath = relative(authoringRoot, resolve(destination));
	const resolvedPath = relative(authoringRoot, realDestination);
	if (isKnowledgePath(requestedPath) || isKnowledgePath(resolvedPath)) {
		throw new CorpusWriteRefusedError("DESTINATION_ESCAPES_AUTHORING_ROOT", KNOWLEDGE_PATH_REFUSAL);
	}
	if (isAgentProfilePath(requestedPath) || isAgentProfilePath(resolvedPath)) {
		throw new CorpusWriteRefusedError("DESTINATION_ESCAPES_AUTHORING_ROOT", "agent profile storage is private");
	}
	if (!isInside(authoringRoot, realDestination)) {
		throw new CorpusWriteRefusedError(
			"DESTINATION_ESCAPES_AUTHORING_ROOT",
			`${resolve(destination)} resolves to ${realDestination}, outside ${authoringRoot}`,
		);
	}
	return realDestination;
}

/** Without a host entry, the canonical host above decides alone: a corpus can exist without a Cairn host. */
export async function assertHostNotStopped(env: NodeJS.ProcessEnv = process.env): Promise<void> {
	const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
	const refusal = await readHostRefusal({...env, HOME: home});
	if (refusal !== undefined) throw new CorpusWriteRefusedError("HOST_STOPPED", refusal);
}

export function assertCorpusHost(config: CorpusConfig, observedHost?: string): void {
	const host = observedHost ?? shortHostname();
	if (host !== config.canonical.host) {
		throw new CorpusWriteRefusedError("NOT_CANONICAL_HOST", `this host is ${host}, canonical is ${config.canonical.host}`);
	}
}

export function assertCorpusRootIdentity(root: string, authoringRoot: string, snapshots: string): void {
  if (isInside(snapshots, root)) throw new CorpusWriteRefusedError("ROOT_IS_SNAPSHOT", `${root} resolves under ${snapshots}`);
  if (root !== authoringRoot) throw new CorpusWriteRefusedError("NOT_AUTHORING_ROOT", `${root} is not ${authoringRoot}`);
}
