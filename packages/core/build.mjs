import {rmSync} from "node:fs";
import {dirname, join} from "node:path";
import {fileURLToPath} from "node:url";
import {build} from "esbuild";

// Anchored to the package so a build run from another directory still writes here.
const PACKAGE_DIR = dirname(fileURLToPath(import.meta.url));
const DIST_DIR = join(PACKAGE_DIR, "dist");

rmSync(DIST_DIR, {recursive: true, force: true});

await build({
	entryPoints: [join(PACKAGE_DIR, "src/index.ts")],
	bundle: true,
	packages: "external",
	platform: "node",
	format: "esm",
	target: ["node22"],
	outfile: join(DIST_DIR, "index.js"),
	sourcemap: true,
});
