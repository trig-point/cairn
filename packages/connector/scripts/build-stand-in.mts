#!/usr/bin/env node
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

type Build = (options: Record<string, unknown>) => Promise<unknown>;

const here = dirname(fileURLToPath(import.meta.url));
const connectorRoot = resolve(here, "..");
const repoRoot = resolve(connectorRoot, "..", "..");
const { build } = createRequire(join(repoRoot, "packages", "cli", "package.json"))("esbuild") as { build: Build };

// esbuild's ESM output has no require, and bundled CommonJS dependencies call it.
const banner = { js: 'import { createRequire as cairnRequire } from "node:module"; const require = cairnRequire(import.meta.url);' };

await build({
  entryPoints: [join(connectorRoot, "src", "stand-in-model", "bin.ts")],
  outfile: join(connectorRoot, "dist", "stand-in-model.mjs"),
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  minify: true,
  banner,
  logLevel: "warning",
});
