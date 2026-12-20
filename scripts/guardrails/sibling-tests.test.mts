import assert from "node:assert/strict";
import test from "node:test";
import { checkSiblingTests } from "./sibling-tests.mts";

const original = "packages/example/test/widget.test.mts";
const sibling = "packages/example/test/widget-controls.test.mts";
const moved = "packages/example/smoke/widget-guard.test.mts";
const source = (...names: string[]) => `import test from "node:test"; ${names.map((name) => `test(${JSON.stringify(name)}, () => {});`).join("\n")}`;
const snapshot = (files: Record<string, string>) => ({ paths: Object.keys(files), read: (path: string) => files[path] });
const check = (before: Record<string, string>, after: Record<string, string>, changes: { status: string; path: string; beforePath?: string }[], body = "") => checkSiblingTests({ before: snapshot(before), after: snapshot(after), changes, body });

void test("rejects added siblings while accepting first files and existing counts", () => {
  assert.match(check({ [original]: source("kept") }, { [original]: source("kept"), [sibling]: source("other") }, [{ status: "A", path: sibling }]).join("\n"), /new sibling.*widget\.test.*widget-controls/u);
  assert.deepEqual(check({}, { [original]: source("kept") }, [{ status: "A", path: original }]), []);
  assert.deepEqual(check({ [original]: source("kept"), [sibling]: source("other") }, { [original]: source("kept"), [sibling]: source("changed") }, [{ status: "M", path: sibling, beforePath: sibling }]), []);
  assert.match(check({}, { [original]: source("kept"), [sibling]: source("other") }, [{ status: "A", path: original }, { status: "A", path: sibling }]).join("\n"), /widget\.test.*widget-controls/u);
  assert.deepEqual(check({ [original]: source("kept"), [sibling]: source("other") }, { [original]: source("kept"), [moved]: source("other") }, [{ status: "R100", beforePath: sibling, path: moved }]), []);
});
