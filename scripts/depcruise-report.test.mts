import assert from "node:assert/strict";
import { existsSync, globSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";

import {

  type DependencyCruiseRun,
  readDependencyReport,
} from "./depcruise-report.mts";

const reportWithViolation = JSON.stringify({
  modules: [{ source: "fixture.mts", dependencies: [] }],
  summary: {
    violations: [
      {
        from: "fixture.mts",
        rule: { name: "no-missing-deps", severity: "error" },
        to: "missing.mts",
        type: "dependency",
      },
    ],
    error: 1,
    warn: 0,
    info: 0,
    ignore: 0,
  },
});

function dependencyCruiseRun(
  overrides: Partial<DependencyCruiseRun> = {},
): DependencyCruiseRun {
  return {
    signal: null,
    status: 0,
    stderr: "",
    stdout: reportWithViolation,
    ...overrides,
  };
}

void test("accepts a nonzero exit when the report contains findings", () => {
  const report = readDependencyReport(dependencyCruiseRun({ status: 1 }));
  const [violation] = report.summary.violations;
  assert.equal(violation?.rule.name, "no-missing-deps");
  assert.equal(violation?.from, "fixture.mts");
  assert.equal(violation?.to, "missing.mts");
});


void test("rejects a nonzero exit without a parseable report as a tool failure", () => {
  assert.throws(
    () => readDependencyReport(dependencyCruiseRun({ status: 1, stdout: "not JSON" })),
    /dependency-cruiser tool failure: exited 1/u,
  );
});



void test("rejects a zero-status report that analyzed no modules", () => {
  assert.throws(
    () =>
      readDependencyReport(
        dependencyCruiseRun({
          stdout: JSON.stringify({
            modules: [],
            summary: { violations: [], error: 0, warn: 0, info: 0, ignore: 0 },
          }),
        }),
      ),
    /analyzed no modules/u,
  );
});

const withoutExtension = (path: string) => path.replace(/\.[cm]?[jt]sx?$/u, "");
// CI runs the dependency checks before anything is built, where a missing name resolves to nothing.
void test("the dependency checks' name list leads every exported package name to its source, and holds no other", () => {
  const { paths } = (JSON.parse(readFileSync("tsconfig.depcruise.json", "utf8")) as { compilerOptions: { paths: Record<string, string[]> } }).compilerOptions;
  const exported = globSync("{apps,packages}/*/package.json").flatMap((manifest) => {
    const { name, exports = {} } = JSON.parse(readFileSync(manifest, "utf8")) as { name: string; exports?: Record<string, string | { import: string }> };
    return Object.entries(exports).map(([subpath, target]) => ({ name: name + subpath.slice(1), source: withoutExtension(join(dirname(manifest), (typeof target === "string" ? target : target.import).replace("dist/", "src/")).replaceAll("\\", "/")) }));
  });
  assert.ok(exported.length > 100, `only ${String(exported.length)} exported names found`);
  const wrong = exported.filter(({ name, source }) => {
    const [target = ""] = paths[name] ?? [];
    return withoutExtension(target) !== source || !existsSync(target);
  });
  assert.deepEqual(wrong, []);
  // "@/*" is the web app's own folder.
  const names = new Set(["@/*", ...exported.map(({ name }) => name)]);
  assert.deepEqual(Object.keys(paths).filter((name) => !names.has(name)), []);
});
