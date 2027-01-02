#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const connectorRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(connectorRoot, "dist");
// esbuild's ESM output has no require, and bundled CommonJS dependencies call it.
const banner = { js: 'import { createRequire as cairnRequire } from "node:module"; const require = cairnRequire(import.meta.url);' };

const result = await build({
  entryPoints: [join(connectorRoot, "src", "stand-in-model", "bin.ts")],
  outfile: join(outDir, "stand-in-model.mjs"),
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  minify: true,
  metafile: true,
  banner,
  logLevel: "warning",
});

const pkgRoots = new Map<string, string>();
for (const input of Object.keys(result.metafile.inputs)) {
  const match = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//u.exec(input);
  if (match?.[1] !== undefined && !pkgRoots.has(match[1])) {
    const root = resolve(connectorRoot, match[1]);
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { name: string; version: string };
    pkgRoots.set(`${pkg.name}@${pkg.version}`, root);
  }
}
const notices = [...pkgRoots.entries()].sort(([first], [second]) => first.localeCompare(second)).map(([label, root]) => {
  const licensePath = join(root, "LICENSE");
  if (!existsSync(licensePath)) throw new Error(`Missing LICENSE for bundled package ${label}`);
  return `${label}\n${readFileSync(licensePath, "utf8").trim()}\n`;
});
writeFileSync(join(outDir, "stand-in-model.NOTICES.txt"), notices.join("\n---\n\n"));
