import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import test from "node:test";

const repositoryRoot = join(import.meta.dirname, "..");
const read = (path: string): string => readFileSync(join(repositoryRoot, path), "utf8");

// The style sheet, the root program and knip cannot read the list, and each would skip a package without a word.
void test("every browser package in the source root list is scanned for styles, left out of the root program and known to knip", () => {
  const { browserSourceRoots } = JSON.parse(read("scripts/web-boundary-inventory.json")) as { browserSourceRoots: string[] };
  assert.deepEqual(browserSourceRoots.filter((root) => !existsSync(join(repositoryRoot, root))), []);
  const styles = read("apps/web/src/styles.css");
  const rootProgram = JSON.parse(read("tsconfig.json")) as { exclude?: string[] };
  const knip = JSON.parse(read("knip.json").replace(/^\s*\/\/.*$|(?<=[,[{])\s*\/\/.*$|(?<=["\]}],?)\s+\/\/.*$/gmu, "")) as { workspaces: Record<string, unknown> };
  for (const root of browserSourceRoots.filter((entry) => entry.startsWith("packages/"))) {
    const directory = posix.dirname(root);
    assert.ok(styles.includes(`@source "${posix.relative("apps/web/src", root)}";`), `styles.css has no @source for ${root}`);
    assert.ok(rootProgram.exclude?.includes(directory), `tsconfig.json does not exclude ${directory}`);
    assert.ok(Object.hasOwn(knip.workspaces, directory), `knip.json has no workspace for ${directory}`);
  }
});
