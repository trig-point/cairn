/*
 * Naming and retention for the built MCP bundle.
 *
 * Each build lands under its own name so a running server can tell whether the
 * bundle it loaded is still the one the entry path resolves to. Comparing
 * resolved paths is one syscall; comparing bundle content would mean re-reading
 * a multi-megabyte file on every request.
 *
 * The build time is in the name because the git hash alone does not identify a
 * build: local rebuilds are almost always `-dirty` at the same HEAD, so two
 * different bundles would otherwise share a name and staleness would be
 * undetectable exactly where it is most common.
 */

const BUNDLE_PREFIX = "server-";
const BUNDLE_SUFFIX = ".mjs";
const STAGING_PREFIX = ".staging-";

/**
 * Compact `20260821T174549029Z` form; `:`, `-` and `.` are awkward in filenames.
 *
 * The milliseconds are load-bearing, not decoration. Truncated to the second,
 * two builds of the same commit a few hundred milliseconds apart produce one
 * name, and a server comparing resolved paths would read two different bundles
 * as the same one, which is the exact comparison this naming exists to serve.
 */
function compactBuildTime(isoBuildTime: string): string {
	return isoBuildTime.replace(/[-:.]/g, "");
}

export function bundleFileName(buildStamp: string, isoBuildTime: string): string {
	return `${BUNDLE_PREFIX}${buildStamp}-${compactBuildTime(isoBuildTime)}${BUNDLE_SUFFIX}`;
}

export function stagingFileName(pid: number, bundleName: string): string {
	return `${STAGING_PREFIX}${pid}-${bundleName}`;
}

/**
 * Leftover staging files from builds that died between esbuild's write and the
 * rename that publishes it. Each is a full bundle, and retention skips them
 * because they do not carry the published prefix.
 *
 * Keyed on whether the owning pid is still running rather than on age, because
 * a concurrent build's staging file is live and deleting it breaks that build.
 * A recycled pid reads as alive, which only delays a cleanup to the next build:
 * the error is always toward keeping a file, never toward deleting a live one.
 */
export function orphanedStagingFiles(
	names: readonly string[],
	isRunning: (pid: number) => boolean,
): string[] {
	return names.filter((name) => {
		const pid = stagingPid(name);
		return pid !== null && !isRunning(pid);
	});
}

function stagingPid(name: string): number | null {
	if (!name.startsWith(STAGING_PREFIX)) return null;
	const [digits] = name.slice(STAGING_PREFIX.length).split("-");
	if (digits === undefined || !/^\d+$/.test(digits)) return null;
	return Number(digits);
}

export function isBundleFileName(name: string): boolean {
	return name.startsWith(BUNDLE_PREFIX) && name.endsWith(BUNDLE_SUFFIX);
}

/**
 * Which built bundles to delete, given every candidate newest-first and the
 * names no build may remove.
 *
 * Deleting a bundle a live server loaded is safe because Node reads the file
 * at load and closes it. Deleting what the entry points at is not: the next
 * spawn would have nothing to load. Callers protect the resolved entry target
 * rather than their own output, since a concurrent build may have already
 * repointed the entry at a bundle this process knows nothing about.
 */
export function prunableBundles(
	newestFirst: readonly string[],
	protectedNames: readonly string[],
	keep: number,
): string[] {
	const bundles = newestFirst.filter(isBundleFileName);
	const protectedSet = new Set(protectedNames);
	return bundles.slice(keep).filter((name) => !protectedSet.has(name));
}
