import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { HOME_VARIABLES, ISOLATED_ROOT_PREFIX, ISOLATED_ROOT_VARIABLE } from "./home-variables.mts";

const root = mkdtempSync(join(tmpdir(), ISOLATED_ROOT_PREFIX));
for (const name of HOME_VARIABLES) {
  const folder = join(root, name.toLowerCase());
  mkdirSync(folder);
  process.env[name] = folder;
}
process.env[ISOLATED_ROOT_VARIABLE] = root;
process.on("exit", () => rmSync(root, { recursive: true, force: true }));

/**
 * Importing this module first points each home and state variable of the test process at a scratch folder, before any
 * module under test can read one, so a default that reads the environment never reaches a real folder.
 */
export const isolatedHome = Object.freeze({
  root,
  variables: HOME_VARIABLES,
  inside: (path: string): boolean => {
    const offset = relative(root, path);
    return offset !== "" && !offset.startsWith("..") && !isAbsolute(offset);
  },
});
