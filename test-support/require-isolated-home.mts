import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { HOME_VARIABLES, ISOLATED_ROOT_PREFIX, ISOLATED_ROOT_VARIABLE } from "./home-variables.mts";

/**
 * Throws on import unless isolated-home.mts already pointed every home and state variable at its scratch root. A test
 * file imports this second, so dropping the first import fails the file before any module under test loads.
 */
const root = process.env[ISOLATED_ROOT_VARIABLE];
const scratchRoot = root !== undefined && isAbsolute(root) && basename(root).startsWith(ISOLATED_ROOT_PREFIX) && resolve(dirname(root)) === resolve(tmpdir());
const escaped = HOME_VARIABLES.filter((name) => {
  const value = process.env[name];
  if (!scratchRoot || root === undefined || value === undefined || !isAbsolute(value)) return true;
  const offset = relative(root, value);
  return offset === "" || offset.startsWith("..") || isAbsolute(offset);
});
if (escaped.length > 0) {
  throw new Error(`home variables are not isolated (${escaped.join(", ")}); import test-support/isolated-home.mts first`);
}
