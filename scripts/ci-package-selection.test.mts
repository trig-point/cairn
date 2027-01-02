import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { assertQueueDiff, changedPaths, ciBase, loadValueImportScanner, parseMergeQueueSettings, selectCiForm, selectQuickFiles, touchedQuickFiles, packageJob, readPackages, selectNightlyTouched, selectPackages, selectPlatforms, selectionOutputs, type WorkspacePackage } from "./ci-package-selection.mts";

const packages: WorkspacePackage[] = [
  { name: "@cairn/contract", directory: "packages/contract", dependencies: [] },
  { name: "@cairn/connector", directory: "packages/connector", dependencies: ["@cairn/contract"] },
  { name: "@cairn/web", directory: "apps/web", dependencies: ["@cairn/contract"] },
  { name: "@cairn/journeys", directory: "packages/journeys", dependencies: ["@cairn/connector", "@cairn/web"] },
];
const all = ["@cairn/connector", "@cairn/contract", "@cairn/journeys", "@cairn/web"];
void test("root data diff selects no package tests", () => { for (const [paths, reason] of [[["scripts/lane-allowlist.json"], ""], [["docs/setup.md", "openspec/change.md", "README.md"], "docs-only"]] as [string[], string][]) assert.deepEqual(selectPackages(paths, packages), { mode: "affected", packages: [], reason }); });
void test("package test and root data select the package and its dependents", () => assert.deepEqual(selectPackages(["packages/connector/test/client.test.mts", "scripts/lane-allowlist.json"], packages).packages, ["@cairn/connector", "@cairn/journeys"]));
for (const [name, paths] of [
  ["config", ["apps/web/tsconfig.json"]], ["fixtures", ["packages/connector/test/fixtures/data.json"]],
  ["toolchain", [".nvmrc"]], ["lockfile", ["pnpm-lock.yaml"]], ["workflow", [".github/workflows/ci.yml"]],
  ["nightly", ["ci/nightly-only.json"]], ["boundary", ["scripts/web-boundary-inventory.json"]], ["launcher", ["scripts/command-launch.mts"]], ["lint runner", ["scripts/ci-lint.mts"]], ["unknown", ["unclassified/file.ts"]], ["unresolved base", null], ["empty diff", []],
] as [string, string[] | null][]) {
  void test(`${name} selects everything`, () => assert.deepEqual(selectPackages(paths, packages).packages, all));
}
void test("real manifests select journeys for every driven package", () => {
  const real = readPackages(process.cwd());
  for (const name of ["cli", "connector", "contract", "corpus-core", "host-service", "mcp", "sidecar", "web"]) {
    const entry = real.find((candidate) => candidate.name === `@cairn/${name}`)!;
    assert.ok(selectPackages([`${entry.directory}/src/index.ts`], real).packages.includes("@cairn/journeys"), name);
  }
});
void test("each package belongs to exactly one build-test job", () => {
  const docs = selectionOutputs(["docs/setup.md"], selectPackages(["docs/setup.md"], packages));
  assert.equal(docs.cli_reason, "docs-only");
  assert.equal(docs.sidecar_reason, "docs-only");
  const owners = { cli: ["cli"], sidecar: ["sidecar"], rest: ["agent-environment", "chat-view", "connector", "contract", "core", "corpus-core", "critic-harness", "fleet-settings", "herdr-client", "host-service", "journeys", "knowledge-model", "mcp", "model-relay", "movement", "notify", "readiness", "review-store", "web"] };
  const real = readPackages(process.cwd()).map((entry) => entry.name).sort();
  assert.deepEqual(Object.values(owners).flat().map((name) => `@cairn/${name}`).sort(), real);
  for (const [job, names] of Object.entries(owners)) {
    for (const name of names) assert.equal(packageJob(`@cairn/${name}`), job, name);
    for (const selected of [[], real, ["@cairn/cli"], ["@cairn/sidecar"], ["@cairn/notify"]]) {
      const outputs = selectionOutputs(null, { mode: "full", packages: selected, reason: "" });
      if (job !== "rest") {
        assert.equal(outputs[`${job}_test`], String(names.some((name) => selected.includes(`@cairn/${name}`))));
        assert.equal(outputs[`${job}_reason`], names.some((name) => selected.includes(`@cairn/${name}`)) ? "" : "not-affected");
      }
      assert.equal(Object.hasOwn(outputs, "selection"), false);
      assert.deepEqual((JSON.parse(outputs[`selection_${job}`]!) as { packages: string[] }).packages, names.map((name) => `@cairn/${name}`).filter((name) => selected.includes(name)).sort());
    }
  }
});
void test("Windows CI selects changes to its workflow or router and skips unrelated scripts", () => {
  const selected = [".github/workflows/ci.yml", "scripts/ci-runner.mts", "scripts/run-package-tests.mts", "scripts/ci-timing-report.mts"].map(path => {
    const paths = [path];
    return selectionOutputs(paths, selectPackages(paths, packages)).windows;
  });
  assert.deepEqual(selected, ["true", "true", "true", "false"]);
  // The Windows job picks packages with turbo --affected, which sees a root script only through this list.
  const { globalDependencies } = JSON.parse(readFileSync("turbo.json", "utf8")) as { globalDependencies: string[] };
  for (const path of ["scripts/run-package-tests.mts", "scripts/test-process-guard.mts"]) assert.ok(globalDependencies.includes(path), path);
});

for (const path of [
  "packages/connector/src/index.ts",
  "packages/connector/test/uplink-socket.test.mts",
  "packages/herdr-client/src/index.ts",
  "packages/herdr-client/test/daemon-socket-client.test.mts",
  "packages/cli/src/release-link.ts",
  "packages/mcp/src/read-root.ts",
  "packages/movement/test/movement.test.mts",
]) {
  void test(`${path} alone selects Windows CI`, () => {
    const paths = [path];
    assert.equal(selectionOutputs(paths, selectPackages(paths, packages)).windows, "true");
  });
}

void test("a knowledge model source or test change alone selects Windows CI", () => {
  const selected = ["packages/knowledge-model/src/store.ts", "packages/knowledge-model/test/identity.test.mts"].map(path => {
    const paths = [path];
    return selectionOutputs(paths, selectPackages(paths, packages)).windows;
  });
  assert.deepEqual(selected, ["true", "true"]);
});

void test("an unrelated web diff skips Windows CI", () => {
  const paths = ["apps/web/src/features/fleet/dashboard/FleetDashboard.tsx"];
  assert.equal(selectionOutputs(paths, selectPackages(paths, packages)).windows, "false");
});

void test("a journeys-only change does not start macOS CI, while a macOS-named file in another package does", () => {
  const macos = ["packages/journeys/test/macos-adopt.test.mts", "packages/journeys/pages/install.plist", "packages/journeys/src/launchd.ts", "packages/cli/src/launchd.ts"]
    .map(path => selectPlatforms([path]).macos);
  assert.deepEqual(macos, [false, false, false, true]);
});

void test("host-service source and tests start macOS CI", () => {
  for (const path of ["packages/host-service/src/index.ts", "packages/host-service/test/service.test.mts"]) assert.equal(selectPlatforms([path]).macos, true, path);
});
void test("CLI host install source starts macOS CI", () => {
  for (const path of ["packages/cli/src/install-host.ts", "packages/cli/src/host-install-config.ts"]) assert.equal(selectPlatforms([path]).macos, true, path);
});
void test("CLI host install tests start macOS CI", () => {
  const paths = ["packages/cli/test/install-host.test.mts", "packages/cli/test/install-host-ports.test.mts", "packages/cli/test/host-install-config.test.mts", "packages/cli/test/host-install-fixture.mts", "packages/cli/test/host-release-application.test.mts", "packages/cli/test/host-admission-completion.test.mts"];
  assert.deepEqual(paths.map(path => [path, selectPlatforms([path]).macos]), paths.map(path => [path, true]));
});
void test("CLI host state snapshot files start macOS CI", () => {
  for (const path of ["packages/cli/src/host-state-snapshot.ts", "packages/cli/test/host-state-snapshot.test.mts"]) assert.equal(selectPlatforms([path]).macos, true, path);
});
void test("CLI host install helpers start macOS CI", () => {
  for (const path of ["packages/cli/src/host-gateway-add-check.ts", "packages/cli/src/install-release-link.ts"]) assert.equal(selectPlatforms([path]).macos, true, path);
});
void test("nearby unrelated files skip macOS CI", () => {
  const paths = ["packages/host-service/package.json", "packages/cli/src/install-member.ts", "packages/cli/test/install.test.mts", "packages/sidecar/src/index.ts", "packages/cli/test/install-host-admission-windows.test.mts", "packages/cli/test/install-host-windows.test.mts"];
  assert.deepEqual(paths.map(path => [path, selectPlatforms([path]).macos]), paths.map(path => [path, false]));
});

void test("a change to the CI workflow starts macOS CI", () => {
  assert.equal(selectPlatforms([".github/workflows/ci.yml"]).macos, true);
  assert.equal(selectPlatforms([".github/workflows/nightly.yml"]).macos, false);
});

void test("a touched nightly-only test turns the Windows job on and names the file for it", () => {
  const paths = ["packages/notify/src/index.ts"];
  const touched = selectionOutputs(paths, selectPackages(paths, packages), ["packages/connector/test/client.test.mts"]);
  assert.equal(touched.windows, "true");
  assert.equal(touched.nightly_touched, `["packages/connector/test/client.test.mts"]`);
  const untouched = selectionOutputs(paths, selectPackages(paths, packages));
  assert.equal(untouched.windows, "false");
  assert.equal(untouched.nightly_touched, "[]");
});
void test("the route job's import scanner is the TypeScript version package.json pins", () => {
  const pinned = (JSON.parse(readFileSync("package.json", "utf8")) as { devDependencies: Record<string, string> }).devDependencies.typescript;
  assert.match(readFileSync(".github/workflows/ci.yml", "utf8"), new RegExp(`--prefix "\\$RUNNER_TEMP/selector" typescript@${pinned!.replaceAll(".", "\\.")}\\n`, "u"));
});
void test("Fast CI skips the nightly scan by name, and a push, an empty diff and an unreadable diff stay distinct", async () => {
  const entries = [{ file: "packages/cli/test/setup.test.mts", prCheck: "build-test-cli", platform: "win32" as const }];
  const read = () => `import { setup } from "../src/setup.ts";`;
  const noScanner = () => Promise.reject(new Error("scanner loaded")), setupScanner = () => Promise.resolve(() => ["../src/setup.ts"]);
  assert.equal(await selectNightlyTouched("pull_request", ["packages/cli/src/setup.ts"], entries, read, { CAIRN_NIGHTLY_SCAN: "skip" }, noScanner), "skipped");
  assert.deepEqual(await selectNightlyTouched("push", null, entries, read, {}, noScanner), []);
  assert.deepEqual(await selectNightlyTouched("pull_request", [], entries, read, {}, noScanner), []);
  await assert.rejects(selectNightlyTouched("pull_request", null, entries, read, {}, noScanner), /Cannot read the PR's Git diff/u);
  assert.equal(await selectNightlyTouched("pull_request", null, entries, read, { CAIRN_NIGHTLY_SCAN: "skip" }, noScanner), "skipped");
  assert.deepEqual(selectPackages(null, packages).mode, "full");
  assert.deepEqual(await selectNightlyTouched("pull_request", ["packages/cli/src/setup.ts"], entries, read, {}, setupScanner),["packages/cli/test/setup.test.mts"]);
  const paths = ["packages/notify/src/index.ts"];
  const skipped = selectionOutputs(paths, selectPackages(paths, packages), "skipped");
  assert.equal(skipped.nightly_touched, "skipped");
  assert.equal(skipped.windows, "false");
});
void test("a change in the Chat View package alone starts the web tests", () => {
  const paths = ["packages/chat-view/src/CodeBlockCopy.tsx"];
  const selection = selectPackages(paths, readPackages(process.cwd()));
  assert.ok(selection.packages.includes("@cairn/web"));
  assert.equal(selectionOutputs(paths, selection).web_tests, "true");
});
void test("a dispatched run on main selects every package", () => {
  const paths = changedPaths(process.cwd(), "workflow_dispatch");
  assert.equal(paths, null);
  assert.deepEqual(selectPackages(paths, packages), { mode: "full", packages: all, reason: "" });
});

void test("quick routing requires both switches and keeps control changes on full CI", () => {
  const pull = { eventName: "pull_request" };
  const paths = ["packages/cli/test/bin.test.mts"];
  const settings = JSON.parse(readFileSync("ci/merge-queue.json", "utf8")) as object;
  const current = JSON.stringify({ ...settings, quickPullRequests: false });
  const on = () => JSON.stringify({ ...settings, quickPullRequests: true });
  assert.equal(selectCiForm(pull, "on", paths, on), "quick");
  for (const variable of [undefined, "", "off", "ON", "true"]) assert.equal(selectCiForm(pull, variable, paths, on), "full", variable);
  for (const source of [current, '{"quickPullRequests":"true"}', "{}", "null", "{"]) {
    assert.equal(selectCiForm(pull, "on", paths, () => source), "full", source);
  }
  assert.equal(selectCiForm(pull, "on", paths, () => { throw new Error("ENOENT"); }), "full");
  for (const diff of [null, [], ...[".github/workflows/ci.yml", "ci/merge-queue.json", "scripts/ci-package-selection.mts"].map(file => [...paths, file])]) {
    assert.equal(selectCiForm(pull, "on", diff, on), "full");
  }
  assert.equal(selectCiForm({ eventName: "workflow_dispatch" }, "on", paths, on), "full");
  assert.equal(selectCiForm({ eventName: "push", ref: "refs/heads/mergify/merge-queue/bundle" }, "off", paths, on), "queue");
});

void test("a bundle uses the merge base of main, before any of its pull requests", () => {
  const main = "1".repeat(40);
  const previousMerge = "2".repeat(40);
  const lookup = (ref: string, head: string) => {
    assert.equal(head, "HEAD");
    return ref === "origin/main" ? main : previousMerge;
  };
  assert.equal(ciBase(process.cwd(), { eventName: "push", ref: "refs/heads/mergify/merge-queue/bundle" }, lookup), main);
  assert.equal(ciBase(process.cwd(), { eventName: "pull_request" }, lookup), previousMerge);
  assert.equal(ciBase(process.cwd(), { eventName: "push", ref: "refs/heads/mergify/merge-queue/bundle" }, () => ""), undefined);
});

void test("quick tests select only existing touched tests and keep nightly-only files for the queue", () => {
  const normal = "packages/connector/test/client.test.mts", nightly = "packages/connector/test/nightly.test.mts";
  const removed = "packages/connector/test/removed.test.mts", unrelated = "packages/connector/src/client.ts";
  const entries = [{ file: nightly, prCheck: "check", platform: "win32" as const }];
  assert.deepEqual(touchedQuickFiles([normal, nightly, removed, unrelated], entries, packages, path => path !== removed), [normal]);
  assert.deepEqual(touchedQuickFiles([nightly], entries, packages, () => true), []);
  assert.deepEqual(touchedQuickFiles(["packages/core/test/unit.test.ts"], entries, readPackages(process.cwd()), () => true), ["packages/core/test/unit.test.ts"]);
});

void test("queue routing refuses missing comparisons and changes that must merge alone", () => {
  const base = "1".repeat(40);
  const policy = (sha: string) => {
    assert.equal(sha, base);
    return readFileSync("ci/merge-queue.json", "utf8");
  };
  assert.doesNotThrow(() => assertQueueDiff(process.cwd(), base, ["packages/cli/test/bin.test.mts"], policy));
  for (const paths of [null, []]) assert.throws(() => assertQueueDiff(process.cwd(), base, paths, policy), /nonempty diff/u);
  assert.throws(() => assertQueueDiff(process.cwd(), undefined, ["packages/cli/test/bin.test.mts"], policy), /nonempty diff/u);
  for (const path of [".github/workflows/ci.yml", ".mergify.yml", "ci/merge-queue.json", "scripts/guardrails/ci-layout.mts", "scripts/ci-result.mts", "scripts/run-package-tests.mts", "scripts/package-task-report.mts", "scripts/macos-test-packages.mts"]) {
    assert.throws(() => assertQueueDiff(process.cwd(), base, [path], policy), /direct merge/u, path);
  }
});

void test("only sets of explicitly eligible paths may share a merge bundle", () => {
  const base = "1".repeat(40);
  const pull = { eventName: "pull_request" };
  const settings = JSON.parse(readFileSync("ci/merge-queue.json", "utf8")) as object;
  const policy = () => JSON.stringify({ ...settings, quickPullRequests: true });
  const eligible = [
    "apps/web/vite.config.ts", "packages/cli/tsconfig.build.json", "packages/journeys/support/pr-fixtures.mts",
    "packages/cli/src/main.ts", "README.md", "docs/guide.txt", "openspec/proposal.txt", "site/index.html",
    "scripts/lane-allowlist.json", "scripts/powershell-choke-point-allowances.json",
    "scripts/no-swallowed-error-allowances.json", "scripts/test-shape-allowances.json", "scripts/windows-hide-allowances.json",
  ];
  assert.equal(selectCiForm(pull, "on", eligible, policy), "quick");
  assert.doesNotThrow(() => assertQueueDiff(process.cwd(), base, eligible, policy));
  for (const path of [
    ".github/workflows/ci.yml",
    ".mergify.yml",
    "ci/merge-queue.json",
    "scripts/queue-result.mts",
    "scripts/setup-command-allowances.json",
    "scripts/powershell-start-allowances.json",
    "scripts/check-eslint-baseline.mts",
    ".gitleaksignore",
    "package.json",
    "pnpm-lock.yaml",
    "new-root-file.json",
    "notes/packages/cli/src/main.ts",
    "README.md.json",
    "README.md\n",
    "scripts/lane-allowlist.json\n",
    "packages/cli/src/command-telemetry.ts",
    "packages/contract/src/config-values.ts",
  ]) {
    assert.equal(selectCiForm(pull, "on", [path], policy), "full", path);
    assert.throws(() => assertQueueDiff(process.cwd(), base, [path], policy), /direct merge/u, path);
  }
  const mixed = ["packages/cli/src/main.ts", "new-root-file.json"];
  assert.equal(selectCiForm(pull, "on", mixed, policy), "full");
  assert.throws(() => assertQueueDiff(process.cwd(), base, mixed, policy), /direct merge/u);
});

void test("a merge bundle rejects missing, invalid or overbroad path policies", () => {
  const paths = ["packages/cli/src/main.ts"];
  const base = "1".repeat(40);
  const pull = { eventName: "pull_request" };
  const missing = () => { throw new Error("policy missing"); };
  assert.equal(selectCiForm(pull, "on", paths, missing), "full");
  assert.throws(() => assertQueueDiff(process.cwd(), base, paths, missing), /policy missing/u);
  for (const mergeTogether of [undefined, [], [""], ["("], ["(", ")"], ["packages/", 1]]) {
    const policy = () => JSON.stringify({ quickPullRequests: true, mergeTogether });
    assert.equal(selectCiForm(pull, "on", paths, policy), "full");
    assert.throws(() => assertQueueDiff(process.cwd(), base, paths, policy), /mergeTogether|regular expression/iu);
  }
  for (const path of [".github/workflows/ci.yml", ".mergify.yml", "ci/merge-queue.json", "package.json"]) {
    const policy = () => JSON.stringify({ quickPullRequests: true, mergeTogether: [path] });
    assert.equal(selectCiForm(pull, "on", paths, policy), "full");
    assert.throws(() => assertQueueDiff(process.cwd(), base, paths, policy), /mergeTogether.*protected/u, path);
  }
});

void test("changing the JUnit reporter selects Windows", () => {
  assert.equal(selectPlatforms(["scripts/test-file-junit.mts"]).windows, true);
});

void test("imported quick tests follow same-package value imports and skip type-only, cross-package and nightly files", async () => {
  const scanner = await loadValueImportScanner();
  const filesByPackage = new Map<string, Map<string, string>>([
    ["packages/connector", new Map([
      ["packages/connector/src/core.ts", "export const run = () => 1; export type Core = number;"],
      ["packages/connector/src/barrel.ts", 'export { run, type Core } from "./core.ts";'],
      ["packages/connector/src/type-barrel.ts", 'export type { Core } from "./core.ts"; export const other = 2;'],
      ["packages/connector/test/direct.test.mts", 'import { run } from "../src/core.ts"; void run;'],
      ["packages/connector/test/transitive.test.mts", 'import { run } from "../src/barrel.ts"; void run;'],
      ["packages/connector/test/dynamic.test.mts", 'export async function load() { return import("../src/core.js"); }'],
      ["packages/connector/test/type-only.test.mts", 'import type { Core } from "../src/core.ts"; import { type Core as Alias } from "../src/core.ts"; export type Both = Core | Alias;'],
      ["packages/connector/test/via-type-barrel.test.mts", 'import { other } from "../src/type-barrel.ts"; void other;'],
      ["packages/connector/test/nightly.test.mts", 'import { run } from "../src/core.ts"; void run;'],
      ["packages/connector/test/touched.test.mts", 'import { run } from "../src/core.ts"; void run;'],
    ])],
    ["packages/contract", new Map([
      ["packages/contract/test/cross.test.mts", 'import { run } from "@cairn/connector"; void run;'],
    ])],
  ]);
  const scanned: string[] = [];
  const entries = [{ file: "packages/connector/test/nightly.test.mts", prCheck: "build-test-rest", platform: "win32" as const }];
  const paths = ["packages/connector/src/core.ts", "packages/connector/test/touched.test.mts"];
  const allFiles = new Map([...filesByPackage.values()].flatMap(entriesMap => [...entriesMap]));
  const exists = (path: string) => allFiles.has(path);

  const whenOff = selectQuickFiles(paths, entries, packages, exists);
  assert.deepEqual(whenOff, { touched: ["packages/connector/test/touched.test.mts"], added: [], scannedPackages: 0 });

  const whenOn = selectQuickFiles(paths, entries, packages, exists, {
    listFiles: directory => {
      scanned.push(directory);
      return [...(filesByPackage.get(directory)?.keys() ?? [])];
    },
    readText: path => allFiles.get(path)!,
    scanValueImports: scanner,
  });
  assert.deepEqual(scanned, ["packages/connector"]);
  assert.deepEqual(whenOn, {
    touched: ["packages/connector/test/touched.test.mts"],
    added: [
      "packages/connector/test/direct.test.mts",
      "packages/connector/test/dynamic.test.mts",
      "packages/connector/test/transitive.test.mts",
    ],
    scannedPackages: 1,
  });
});

void test("quickImportedTests is optional, defaults to off, commits off and falls back to full CI when invalid", () => {
  const pull = { eventName: "pull_request" };
  const paths = ["packages/cli/src/main.ts"];
  const raw = readFileSync("ci/merge-queue.json", "utf8");
  const committed = parseMergeQueueSettings(raw);
  assert.equal(committed.quickImportedTests, false);

  const baseCopy = JSON.parse(raw) as Record<string, unknown>;
  delete baseCopy.quickImportedTests;
  assert.equal(parseMergeQueueSettings(JSON.stringify(baseCopy)).quickImportedTests, false);
  assert.equal(selectCiForm(pull, "on", paths, () => JSON.stringify({ ...baseCopy, quickPullRequests: true })), "quick");
  assert.equal(parseMergeQueueSettings(JSON.stringify({ ...baseCopy, quickImportedTests: false })).quickImportedTests, false);
  assert.equal(selectCiForm(pull, "on", paths, () => JSON.stringify({ ...baseCopy, quickPullRequests: true, quickImportedTests: false })), "quick");
  assert.equal(parseMergeQueueSettings(JSON.stringify({ ...baseCopy, quickImportedTests: true })).quickImportedTests, true);
  assert.equal(selectCiForm(pull, "on", paths, () => JSON.stringify({ ...baseCopy, quickPullRequests: true, quickImportedTests: true })), "quick");

  for (const invalid of ["true", 1, null, {}]) {
    const broken = () => JSON.stringify({ ...baseCopy, quickPullRequests: true, quickImportedTests: invalid });
    assert.throws(() => parseMergeQueueSettings(broken()), /quickImportedTests/u);
    assert.equal(selectCiForm(pull, "on", paths, broken), "full");
  }
});
