import {execSync} from "node:child_process";
import {
	linkSync,
	mkdirSync,
	readdirSync,
	readlinkSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
} from "node:fs";
import {dirname, join} from "node:path";
import {fileURLToPath} from "node:url";
import {build} from "esbuild";

import {
	bundleFileName,
	isBundleFileName,
	orphanedStagingFiles,
	prunableBundles,
	stagingFileName,
} from "./build/bundle-identity.ts";

/*
 * Bundles the MCP server into a standalone dist/server.mjs, stamping the build
 * identity (git short-hash + UTC build time) so the running server can log
 * WHICH build is live on boot. This makes a stale bundle visible at a glance in
 * the Claude Desktop MCP logs instead of timestamp/ps archaeology.
 */
// Anchors every path and git query below. Run from another directory, this
// script used to stamp a DIFFERENT repository's HEAD onto the bundle, which is
// worse than no stamp because it reads as authoritative.
const PACKAGE_DIR = dirname(fileURLToPath(import.meta.url));

function git(cmd, fallback) {
	try {
		return execSync(cmd, {cwd: PACKAGE_DIR, stdio: ["ignore", "pipe", "ignore"], windowsHide: true})
			.toString()
			.trim();
	} catch {
		return fallback;
	}
}

const hash = git("git rev-parse --short HEAD", "unknown");
const dirty = git("git status --porcelain", "").length > 0 ? "-dirty" : "";
const buildTime = new Date().toISOString();

const DIST_DIR = join(PACKAGE_DIR, "dist");
const ENTRY_NAME = "server.mjs";
const BUNDLES_KEPT = 5;
const bundleName = bundleFileName(`${hash}${dirty}`, buildTime);
const stagedBundle = join(DIST_DIR, stagingFileName(process.pid, bundleName));

mkdirSync(DIST_DIR, {recursive: true});

function isRunning(pid) {
	try {
		// Signal 0 checks for the process without delivering anything.
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM means it exists and is not ours, which still counts as running.
		return error.code === "EPERM";
	}
}

// A build killed between esbuild's write and the publish rename leaves a full
// bundle behind that retention does not match. Sweep those before building.
for (const orphan of orphanedStagingFiles(readdirSync(DIST_DIR), isRunning)) {
	rmSync(join(DIST_DIR, orphan), {force: true});
}

await build({
	entryPoints: [join(PACKAGE_DIR, "src/server.ts")],
	bundle: true,
	platform: "node",
	format: "esm",
	// node22, not node20: undici 8 declares `engines: node >=22.19.0`, so a node20 target was a
	// promise the bundle cannot keep: it would build clean and then break on the runtime it claims to
	// support. CI runs node 22. (cubic P1, PR #291.)
	target: ["node22"],
	outfile: stagedBundle,
	// The dense embedder stack is native (onnxruntime-node + @anush008/tokenizers)
	// and cannot be inlined into a single .mjs: keep it external and let it
	// resolve from apps/mcp/node_modules at runtime (Claude Desktop launches the
	// server from the repo, so node_modules is adjacent). fastembed is imported
	// dynamically in embed.ts, so a missing dep degrades to BM25, never crashes.
	external: ["fastembed", "onnxruntime-node", "@anush008/tokenizers"],
	// undici (added for the citation gate, PR #291) is CJS and calls require("node:assert")
	// internally. An ESM bundle has no `require` in scope, so esbuild emits a shim that THROWS
	// "Dynamic require of X is not supported" on boot: the server dies before it can speak stdio.
	// Define a real require via createRequire so bundled CJS can resolve node builtins.
	banner: {
		js: 'import{createRequire as __createRequire}from"module";const require=__createRequire(import.meta.url);',
	},
	define: {
		__BUILD_HASH__: JSON.stringify(`${hash}${dirty}`),
		__BUILD_TIME__: JSON.stringify(buildTime),
		__BUNDLE_NAME__: JSON.stringify(bundleName),
	},
});

// Keep the Windows staging link until retention finishes so overlapping builders
// can protect bundles that have not reached the stable entry yet.
const bundlePath = join(DIST_DIR, bundleName);
const entryPath = join(DIST_DIR, ENTRY_NAME);
const stagedEntry = `${entryPath}.staging-${process.pid}`;
try {
	if (process.platform === "win32") linkSync(stagedBundle, bundlePath);
	else renameSync(stagedBundle, bundlePath);

	// A killed publisher can leave this entry behind until its PID is reused.
	rmSync(stagedEntry, {force: true});
	// Windows hard links need no symlink privilege. Rename publishes the complete
	// file without changing the bytes an attached child already loaded.
	if (process.platform === "win32") linkSync(bundlePath, stagedEntry);
	else symlinkSync(bundleName, stagedEntry);
	renameSync(stagedEntry, entryPath);

	const candidates = readdirSync(DIST_DIR)
		.filter(isBundleFileName)
		.map((name) => {
			try {return {name, identity: statSync(join(DIST_DIR, name), {bigint: true})};}
			catch (error) {if (error.code === "ENOENT") return null; throw error;}
		})
		.filter((entry) => entry !== null)
		.sort((left, right) => Number(right.identity.mtimeNs - left.identity.mtimeNs));
	const protectedNames = [bundleName];
	if (process.platform === "win32") {
		// Read protections after candidates: a newly staged build cannot already
		// be a deletion candidate, and every older pending build retains its link.
		const protectedFiles = [ENTRY_NAME, ...readdirSync(DIST_DIR).filter((name) => name.startsWith(".staging-"))];
		for (const name of protectedFiles) {
			let identity;
			try {identity = statSync(join(DIST_DIR, name), {bigint: true});}
			catch (error) {if (error.code === "ENOENT" && name !== ENTRY_NAME) continue; throw error;}
			for (const candidate of candidates) {
				if (candidate.identity.dev === identity.dev && candidate.identity.ino === identity.ino) protectedNames.push(candidate.name);
			}
		}
	} else {
		protectedNames.push(readlinkSync(entryPath));
	}
	for (const stale of prunableBundles(candidates.map((entry) => entry.name), protectedNames, BUNDLES_KEPT)) {
		rmSync(join(DIST_DIR, stale), {force: true});
	}
} finally {
	rmSync(stagedEntry, {force: true});
	rmSync(stagedBundle, {force: true});
}

console.log(`bundled @cairn/mcp: ${hash}${dirty} @ ${buildTime} → ${entryPath} -> ${bundleName}`);
