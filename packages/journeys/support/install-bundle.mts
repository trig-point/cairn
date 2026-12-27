#!/usr/bin/env node
// Builds the install drivers on Linux, so test machines run them with only Node: no checkout, pnpm install or build.
import { cpSync, lstatSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, join, resolve } from "node:path";
import { harnessRoot, isEntry } from "./driver-entry.mts";
import { writeCorpusBackup } from "./install-corpus-restore.mts";

type Build = (this: void, options: Record<string, unknown>) => Promise<unknown>;
const DRIVERS = ["install-preflight", "install-windows", "install-windows-member", "install-windows-evidence-export", "install-macos-host-guest", "install-macos", "install-macos-member", "install-guests", "stand-in-model", "gateway-installed-host", "gateway-platform", "gateway-installed", "stand-in"];
const PLAYWRIGHT = ["@playwright/test", "playwright", "playwright-core"];
const journeys = join(harnessRoot, "packages", "journeys");
// esbuild's ESM output has no require, and bundled CommonJS dependencies call it.
const banner = { js: 'import { createRequire as cairnRequire } from "node:module"; const require = cairnRequire(import.meta.url);' };

/** Writes the driver bundles, the installed-spawn Playwright config and spec, and the pinned Playwright packages into `out`. */
export async function bundleInstallDrivers(out: string, progress: (step: string) => void = () => undefined): Promise<void> {
  if (!isAbsolute(out)) throw new Error("The driver folder must be absolute");
  const { build } = createRequire(join(harnessRoot, "packages", "cli", "package.json"))("esbuild") as { build: Build };
  const common = { bundle: true, platform: "node", target: "node22", format: "esm", external: ["playwright", "@playwright/test"], banner, logLevel: "warning" };
  rmSync(out, { recursive: true, force: true });
  progress("bundling drivers");
  await build({ ...common, outdir: out, outExtension: { ".js": ".mjs" },
    entryPoints: Object.fromEntries([...DRIVERS.map(name => [name, join(journeys, "support", `${name}.mts`)]), ["check-setup-prerequisites", join(harnessRoot, "scripts", "check-setup-prerequisites.mts")]]) });
  // Playwright's runner finds its config and the installed-spawn spec by these names, so they keep them.
  cpSync(join(harnessRoot, "ci/install-screens-public.pem"), join(out, "install-screens-public.pem"));
  progress("making the corpus that the reinstall stage restores");
  writeCorpusBackup(out);
  progress("bundling the installed-spawn config and spec");
  for (const file of ["playwright.config.ts", "test/installed-spawn.test.mts"]) await build({ ...common, entryPoints: [join(journeys, file)], outfile: join(out, "packages", "journeys", file) });
  writeFileSync(join(out, "packages", "journeys", "package.json"), '{ "type": "module" }\n');
  progress("copying the pinned Playwright packages");
  let playwright = "";
  for (const name of PLAYWRIGHT) {
    const source = realpathSync(name === "playwright-core" ? join(playwright, "..", name) : join(journeys, "node_modules", name));
    if (name === "playwright") playwright = source;
    cpSync(source, join(out, "packages", "journeys", "node_modules", name), { recursive: true, dereference: true });
  }
  const links = symlinksUnder(out);
  if (links.length > 0) throw new Error(`The driver folder holds symlinks: ${links.slice(0, 5).join(", ")}`);
}

function symlinksUnder(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap(entry => {
    const path = join(folder, entry.name);
    return lstatSync(path).isSymbolicLink() ? [path] : entry.isDirectory() ? symlinksUnder(path) : [];
  });
}

if (isEntry(import.meta.url, "install-bundle")) {
  const started = Date.now(), out = process.argv[2];
  if (!out) throw new Error("Usage: install-bundle.mts <output folder>");
  await bundleInstallDrivers(resolve(out), step => { console.log(`${step} (${((Date.now() - started) / 1000).toFixed(1)} s)`); });
  console.log(`Install drivers written to ${resolve(out)} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
}
