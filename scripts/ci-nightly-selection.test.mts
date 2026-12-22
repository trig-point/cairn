import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { loadImportScanner, nightlyPackageLaunches, readNightlyEntries, readTouchedNightlyFiles, repositoryRoot, selectTestFiles, selectTouchedNightlyEntries, touchedNightlyFiles, type NightlyEntry } from "./ci-nightly-selection.mts";

const entries: NightlyEntry[] = [
  { file: "packages/cli/test/setup.test.mts", prCheck: "build-test-cli", platform: "win32" },
  { file: "packages/cli/test/other.test.mts", prCheck: "build-test-cli", platform: "win32" },
];
const sources = new Map<string, string>(Object.entries({
  "packages/cli/test/setup.test.mts": [
    `import { setup } from "../src/setup.ts";`,
    `import type { Answers } from "../src/answers.ts";`,
    `import "../src/registered.ts";`,
    `import { fixture } from "./support/fixture.mts";`,
    `import { configSchema } from "@cairn/contract/config";`,
    `import { helper } from "../../connector/src/helper.ts";`,
  ].join("\n"),
  "packages/cli/test/other.test.mts": `import { other } from "../src/other.ts";`,
}));
const scan = await loadImportScanner();
const touched = (paths: string[] | null) => touchedNightlyFiles(paths, entries, (file) => sources.get(file)!, scan);
const files = ["packages/cli/test/setup.test.mts", "packages/cli/test/other.test.mts", "packages/cli/test/kept.test.mts"];

void test("a PR diff touching a nightly-only test file runs it on its listed platform", () => {
  const selected = touched(["packages/cli/test/setup.test.mts"]);
  assert.deepEqual(selected, ["packages/cli/test/setup.test.mts"]);
  assert.deepEqual(selectTestFiles(files, entries, "pr", "win32", selected), ["packages/cli/test/setup.test.mts", "packages/cli/test/kept.test.mts"]);
  assert.deepEqual(selectTestFiles(files, entries, "pr", "win32", []), ["packages/cli/test/kept.test.mts"]);
});

void test("Windows launches only routed nightly-only files with one Node test worker per package", () => {
  const cli = ["packages/cli/test/admit.test.mts", "packages/cli/test/backup-run.test.mts"];
  const sidecar = "packages/sidecar/test/self-revoke.test.mts";
  const entries = readNightlyEntries();
  const launches = nightlyPackageLaunches(selectTouchedNightlyEntries(entries, [...cli, sidecar], "win32"));
  assert.deepEqual([...launches.keys()], ["@cairn/cli", "@cairn/sidecar"]);
  for (const [name, expected] of [["@cairn/cli", cli], ["@cairn/sidecar", [sidecar]]] as const) {
    const launch = launches.get(name)!;
    assert.ok(launch.args.includes("--test-concurrency=1"));
    assert.equal(launch.env.CAIRN_TEST_SELECTION, "nightly");
    assert.deepEqual(launch.args.filter(arg => arg.endsWith(".test.mts")).map(file => relative(repositoryRoot, file).replaceAll("\\", "/")), expected);
  }
  assert.deepEqual(selectTouchedNightlyEntries(entries, [], "win32"), []);
  assert.throws(() => selectTouchedNightlyEntries(entries, [cli[0]!], "darwin"), /not listed for darwin/u);
  assert.throws(() => selectTouchedNightlyEntries(entries, ["packages/cli/test/run.test.mts"], "win32"), /not listed for win32/u);
  assert.throws(() => nightlyPackageLaunches([{ ...entries[0]!, file: "packages/cli/test/no-longer-exists.test.mts" }]), /test file is missing/u);
});

void test("a PR diff touching a nightly-only test's directly covered source selects that test", () => {
  for (const source of ["packages/cli/src/setup.ts", "packages/cli/src/answers.ts", "packages/cli/src/registered.ts"]) {
    assert.deepEqual(touched([source]), ["packages/cli/test/setup.test.mts"], source);
  }
  const windowsEntries = readNightlyEntries().filter(entry => entry.platform === "win32");
  for (const module of ["admit", "install-host", "uninstall-services"]) {
    const source = `packages/cli/src/${module}.ts`;
    const testFile = `packages/cli/test/${module}.test.mts`;
    const selected = touchedNightlyFiles([source], windowsEntries, file => readFileSync(join(repositoryRoot, file), "utf8"), scan);
    assert.ok(selected.includes(testFile), `${source} selected ${JSON.stringify(selected)}`);
  }
});

void test("a diff touching neither a nightly-only test nor its directly covered source selects nothing extra", () => {
  for (const paths of [["packages/cli/test/support/fixture.mts"], ["packages/contract/src/config.ts"], ["packages/connector/src/helper.ts"],
    ["packages/cli/src/unrelated.ts"], ["docs/setup.md"], []]) {
    assert.deepEqual(touched(paths), [], JSON.stringify(paths));
  }
  assert.deepEqual(selectTestFiles(files, entries, "pr", "win32", touched(["packages/cli/src/unrelated.ts"])), ["packages/cli/test/kept.test.mts"]);
});

// The list may only shrink: to remove an entry, delete it from ci/nightly-only.json and from here.
const recordedNightlyFiles = [
  ...["admit", "backup-run", "host-admission-completion", "install-bypass", "install-host", "lane-start", "managed-lane-start", "member-revoke",
    "setup-cloudflare-tunnel", "setup-parts", "setup-questions", "uninstall-services"].map(name => `packages/cli/test/${name}.test.mts`),
  "packages/connector/test/corpus-publication-collector.test.mts",
  "packages/connector/test/gateway-key-retention.test.mts",
  "packages/sidecar/test/self-revoke.test.mts",
];

const assertRecorded = (files: readonly string[]) => assert.deepEqual([...files].sort(), [...recordedNightlyFiles].sort());

void test("ci/nightly-only.json lists exactly the recorded files, so no entry is added or swapped", () => {
  assertRecorded(readNightlyEntries().map(({ file }) => file));
  assert.doesNotThrow(() => assertRecorded(recordedNightlyFiles.toReversed()));
  assert.throws(() => assertRecorded([...recordedNightlyFiles, "packages/cli/test/extra.test.mts"]), assert.AssertionError);
});

void test("an unreadable PR diff touches every nightly-only test", () => {
  assert.deepEqual(touched(null), ["packages/cli/test/setup.test.mts", "packages/cli/test/other.test.mts"]);
});

void test("the touched list reads from its environment value and refuses anything but an array of paths", () => {
  assert.deepEqual(readTouchedNightlyFiles(undefined), []);
  assert.deepEqual(readTouchedNightlyFiles(""), []);
  assert.deepEqual(readTouchedNightlyFiles(`["packages/cli/test/setup.test.mts"]`), ["packages/cli/test/setup.test.mts"]);
  for (const value of ["{}", "[1]", "not json"]) assert.throws(() => readTouchedNightlyFiles(value), value);
});
