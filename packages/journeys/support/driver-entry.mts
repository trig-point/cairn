// Install drivers run from source in the repo or from the prebuilt bundles that install-bundle.mts writes for test machines.
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(import.meta.url);
/** True inside a driver bundle, where every module shares the bundle's own file. */
export const bundled = here.endsWith(".mjs");
/** The folder that holds `packages/journeys`: the repo root from source, the driver artifact folder from a bundle. */
export const harnessRoot = bundled ? dirname(here) : resolve(dirname(here), "..", "..", "..");

/** The file node runs for a named driver: its bundle in the artifact folder, or its source module. */
export function driverPath(name: string): string {
  return bundled ? join(harnessRoot, `${name}.mjs`) : join(harnessRoot, "packages", "journeys", "support", `${name}.mts`);
}

/** True only when node started this module's driver; inside a bundle the imported modules share its URL but not its name. */
export function isEntry(moduleUrl: string, name: string): boolean {
  const started = process.argv[1];
  return started !== undefined && resolve(started) === fileURLToPath(moduleUrl) && basename(started).replace(/\.m[jt]s$/u, "") === name;
}
