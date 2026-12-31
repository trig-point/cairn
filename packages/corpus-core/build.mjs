import {rmSync} from "node:fs";
import {dirname, join} from "node:path";
import {fileURLToPath} from "node:url";
import {build} from "esbuild";

// Anchored to the package so a build run from another directory still writes here.
const PACKAGE_DIR = dirname(fileURLToPath(import.meta.url));
const DIST_DIR = join(PACKAGE_DIR, "dist");

// One entry per subpath export. Splitting keeps shared modules in common chunks, so an error
// class or a cache has one identity across entries and `instanceof` holds between them.
const ENTRIES = [
	{source: "index.ts", output: "index"},
	{source: "aidb-root.ts", output: "aidb-root"},
	{source: "agent-profile.ts", output: "agent-profile"},
	{source: "corpus.ts", output: "corpus"},
	{source: "corpus-lease.ts", output: "corpus-lease"},
	{source: "errors.ts", output: "errors"},
	{source: "redact.ts", output: "redact"},
	{source: "read-public.ts", output: "read-public"},
	{source: "read-path.ts", output: "read-path"},
	{source: "section-port.ts", output: "section-port"},
	{source: "inbox/index.ts", output: "inbox/index"},
	{source: "inbox/knowledge-path.ts", output: "inbox/knowledge-path"},
	{source: "inbox-publisher.ts", output: "inbox-publisher"},
	{source: "knowledge-read-count.ts", output: "knowledge-read-count"},
	{source: "corpus-write-guard.ts", output: "corpus-write-guard"},
	{source: "publication.ts", output: "publication"},
	{source: "write-forwarding.ts", output: "write-forwarding"},
	{source: "secret-shapes.ts", output: "secret-shapes"},
	{source: "backup-inputs.ts", output: "backup-inputs"},
	{source: "inbox/corpus-replace.testing.ts", output: "inbox/corpus-replace.testing"},
	{source: "snapshot/current-pointer.mts", output: "snapshot/current-pointer"},
];

rmSync(DIST_DIR, {recursive: true, force: true});

await build({
	entryPoints: ENTRIES.map(({source, output}) => ({in: join(PACKAGE_DIR, "src", source), out: output})),
	bundle: true,
	splitting: true,
	packages: "external",
	platform: "node",
	format: "esm",
	target: ["node22"],
	outdir: DIST_DIR,
	// The editor tsconfig maps workspace packages to their src for lint; the build keeps them external.
	tsconfig: join(PACKAGE_DIR, "tsconfig.build.json"),
	chunkNames: "chunks/[name]-[hash]",
	sourcemap: true,
});
