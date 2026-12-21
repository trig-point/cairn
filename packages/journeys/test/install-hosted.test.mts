#!/usr/bin/env node
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fetchPublished } from "../support/install-download.mts";
import { ELEVATED_REFUSAL, STAGE_MINUTES, checkResult, followRedirects, hostAnswers, hostedMachine, refusedElevated, runStage, stageDecision, type DriverStage, type PlanState } from "../support/install-hosted.mts";
import type { HostedOutcome, HostedStage } from "../support/install-hosted-result.mts";
import { isInstallMachine } from "../support/install-stage-receipts.mts";

const build = "b".repeat(40);
const decisions = (platform: "macos" | "windows", state: PlanState, stages: DriverStage[]) =>
  Object.fromEntries(stages.map(stage => { const decision = stageDecision(platform, stage, state); return [stage, decision.run ? "run" : decision.reason]; }));

void test("each stage limit is the reviewed number of minutes, and the table holds no other stage", () => {
  const expected = new Map<string, number>([["plant", 2], ["gui-probe", 1], ["fetch", 8], ["installer-refusal", 5], ["install", 12], ["setup", 12],
    ["health-local", 4], ["product-uninstall", 8], ["checks", 4]]);
  assert.deepEqual(Object.keys(STAGE_MINUTES).sort(), [...expected.keys()].sort());
  for (const [stage, minutes] of expected) assert.equal(STAGE_MINUTES[stage as keyof typeof STAGE_MINUTES], minutes, stage);
});

void test("hosted identities pass receipt validation and never carry RUNNER_NAME", () => {
  const environment = { GITHUB_RUN_ID: "9001", GITHUB_RUN_ATTEMPT: "2", ImageOS: "macos15", ImageVersion: "20261207.0585", RUNNER_NAME: "GitHub Actions 1000000123" };
  const machine = hostedMachine(environment, "macos", build);
  assert.deepEqual(machine, { platform: "macos", run: "9001", attempt: "2", image: "github-hosted:macos15-20261207.0585", instance: "github-hosted:run-9001-2-macos", build });
  assert.ok(isInstallMachine(machine));
  assert.ok(!JSON.stringify(machine).includes("GitHub Actions"));
  assert.throws(() => hostedMachine({ ...environment, ImageVersion: undefined }, "macos", build), /identity is incomplete/u);
});

void test("uninstall and the three checks run after a failed setup", () => {
  const state: PlanState = { installStarted: true, guiDomain: true, outcomes: { fetch: "passed", install: "passed", setup: "failed" } };
  assert.deepEqual(decisions("macos", state, ["health-local", "product-uninstall", "checks"]),
    { "health-local": "setup did not pass", "product-uninstall": "run", checks: "run" });
  assert.deepEqual(decisions("macos", { installStarted: true, outcomes: { fetch: "passed", install: "failed" } }, ["setup", "product-uninstall", "checks"]),
    { setup: "install did not pass", "product-uninstall": "run", checks: "run" });
  assert.deepEqual(decisions("macos", { installStarted: false, outcomes: { fetch: "failed" } }, ["install", "product-uninstall", "checks"]),
    { install: "fetch did not pass", "product-uninstall": "install never started", checks: "install never started" });
});

void test("setup and health-local are not tested without a gui domain", () => {
  const outcomes = { fetch: "passed", install: "passed" } as const;
  assert.deepEqual(decisions("macos", { installStarted: true, guiDomain: false, outcomes }, ["setup", "health-local", "product-uninstall"]),
    { setup: "no gui domain", "health-local": "no gui domain", "product-uninstall": "run" });
  assert.deepEqual(decisions("macos", { installStarted: true, guiDomain: true, outcomes }, ["setup"]), { setup: "run" });
});

void test("on Windows every stage after the installer refusal is not tested on the elevated runner", () => {
  const state: PlanState = { installStarted: false, outcomes: { fetch: "passed" } };
  assert.deepEqual(decisions("windows", state, ["fetch", "installer-refusal", "install", "setup", "health-local", "product-uninstall", "checks"]), {
    fetch: "run", "installer-refusal": "run", install: "elevated runner", setup: "elevated runner", "health-local": "elevated runner", "product-uninstall": "elevated runner", checks: "elevated runner" });
  assert.deepEqual(decisions("windows", { installStarted: false, outcomes: { fetch: "failed" } }, ["installer-refusal"]), { "installer-refusal": "fetch did not pass" });
});

void test("the installer red control passes only on the elevated refusal", () => {
  assert.equal(refusedElevated({ code: 1, output: `install.ps1 : ${ELEVATED_REFUSAL}\r\n` }), true);
  assert.equal(refusedElevated({ code: 0, output: ELEVATED_REFUSAL }), false);
  assert.equal(refusedElevated({ code: 1, output: "Extract the whole Cairn ZIP first." }), false);
});

void test("the refusal the control expects is the one install.ps1 throws", async () => {
  assert.ok((await readFile(new URL("../../../install.ps1", import.meta.url), "utf8")).includes(`throw '${ELEVATED_REFUSAL}'`));
});

// Journeys may not import CLI source, so the document is held to the keys selectAnswers accepts in packages/cli/src/setup-command.ts.
void test("the answers file is the document setup reads: answers plus confirmation", () => {
  const document = hostAnswers("hosted");
  assert.deepEqual(Object.keys(document).sort(), ["answers", "confirmed"]);
  assert.equal(document.confirmed, true);
  assert.deepEqual([document.answers.role, document.answers.nodeId, document.answers.destination.hostNodeId], ["host", "hosted", "hosted"]);
});

void test("a check without its pre-install baseline reads not tested, never passed or failed", () => {
  assert.deepEqual(checkResult("security exited 51", true, ""), { outcome: "not tested", reason: "baseline unavailable: security exited 51" });
  assert.deepEqual(checkResult("security exited 51", false, "left"), { outcome: "not tested", reason: "baseline unavailable: security exited 51" });
  assert.deepEqual(checkResult(undefined, false, "Cairn key left"), { outcome: "failed", reason: "Cairn key left" });
  assert.deepEqual(checkResult(undefined, true, ""), { outcome: "passed" });
});

void test("install is marked started and saved before the installer runs, so a killed install still leads to uninstall", async () => {
  const state = { installStarted: false, outcomes: { fetch: "passed" } } as PlanState & Record<string, unknown>;
  const saved: boolean[] = [], recorded: [HostedStage, HostedOutcome][] = [];
  const context = { state, selected: { build, downloads: "https://localhost" }, work: "", home: "", launcher: "", record: (stage: HostedStage, outcome: HostedOutcome) => { recorded.push([stage, outcome]); return Promise.resolve(); } };
  const killed = () => { throw new Error("killed"); };
  await assert.rejects(runStage("macos", "install", context as never, () => { saved.push(state.installStarted); return Promise.resolve(); }, { install: killed } as never), /killed/u);
  assert.deepEqual([saved, recorded], [[true], [["install", "failed"]]]);
  assert.deepEqual(decisions("macos", state, ["product-uninstall", "checks"]), { "product-uninstall": "run", checks: "run" });
});

void test("hosted downloads follow a release's https redirect", async context => {
  const directory = await mkdtemp(join(tmpdir(), "install-hosted-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const name = `cairn-bootstrap-${build}.tar.gz`, bytes = Buffer.from("bootstrap bytes");
  const files = new Map<string, string | Buffer>([[name, bytes], [`${name}.sha256`, `${createHash("sha256").update(bytes).digest("hex")}  ${name}\n`]]);
  const read = (url: URL) => Promise.resolve(url.hostname === "localhost"
    ? new Response(null, { status: 302, headers: { location: `https://127.0.0.1/${url.pathname.split("/").at(-1)}` } })
    : new Response(files.get(url.pathname.slice(1)) ?? null, { status: files.has(url.pathname.slice(1)) ? 200 : 404 }));
  const root = await fetchPublished("bootstrap", { build, downloads: "https://localhost/releases/download" }, directory, followRedirects(read),
    async (_archive, into) => { await mkdir(join(into, `cairn-bootstrap-${build}`)); });
  assert.equal(root, join(directory, `bootstrap-${build}`, `cairn-bootstrap-${build}`));
});
