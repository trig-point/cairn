#!/usr/bin/env node
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { hostedSummary, platformStages, readHostedResult, reduceHosted, TUNNEL_HEALTH, type HostedStage } from "../support/install-hosted-result.mts";
import type { InstallMachine } from "../support/install-stage-receipts.mts";

const machine: InstallMachine = { platform: "macos", run: "41", attempt: "1", image: "github-hosted:macos15-20261207.1", instance: "github-hosted:run-41-1-macos", build: "a".repeat(40) };
const passedAll = () => Object.fromEntries(platformStages("macos").map(stage => [stage, { ...machine, stage, outcome: "passed" }])) as Partial<Record<HostedStage, unknown>>;
const row = (result: ReturnType<typeof reduceHosted>, stage: HostedStage) => result.rows.find(entry => entry.stage === stage);

void test("a failed stage fails the platform and is named, over any not-tested stage", () => {
  const receipts = { ...passedAll(), setup: { ...machine, stage: "setup", outcome: "failed", reason: "cairn setup install exited 1" }, install: { ...machine, stage: "install", outcome: "not tested", reason: "fetch did not pass" } };
  const result = reduceHosted("macos", machine, receipts);
  assert.deepEqual([result.outcome, result.stages], ["failed", ["setup"]]);
  assert.match(hostedSummary(result), /^### macOS: failed \(setup\)$/mu);
  assert.deepEqual(row(result, "setup"), { stage: "setup", outcome: "failed", reason: "cairn setup install exited 1" });
});

void test("a planned stage with a missing, unreadable or foreign receipt fails the run with the stage named", () => {
  const receipts = { ...passedAll(), fetch: undefined, install: { ...machine, stage: "install", outcome: "skipped" },
    setup: { ...machine, stage: "setup", outcome: "passed", extra: true }, "product-uninstall": { ...machine, instance: "github-hosted:run-40-1-macos", stage: "product-uninstall", outcome: "passed" } };
  const result = reduceHosted("macos", machine, receipts);
  assert.deepEqual([result.outcome, result.stages], ["failed", ["fetch", "install", "setup", "product-uninstall"]]);
  assert.deepEqual(["fetch", "install", "setup", "product-uninstall"].map(stage => row(result, stage as HostedStage)?.reason),
    ["receipt missing", "receipt unreadable", "receipt unreadable", "receipt from another machine"]);
  assert.ok(reduceHosted("macos", undefined, passedAll()).rows.every(entry => entry.outcome === (entry.stage === "health" ? "not tested" : "failed")));
  assert.match(hostedSummary(result), /^### macOS: failed \(fetch, install, setup, product-uninstall\)$/mu);
});

void test("a receipt naming another stage, a reason that breaks the table, or another platform's identity is refused", async context => {
  const reasons = [["another stage", { ...machine, stage: "install", outcome: "passed" }], ["newline", { ...machine, stage: "setup", outcome: "passed", reason: "one\ntwo" }],
    ["pipe", { ...machine, stage: "setup", outcome: "passed", reason: "one | two" }], ["too long", { ...machine, stage: "setup", outcome: "passed", reason: "x".repeat(301) }]] as const;
  for (const [label, receipt] of reasons) assert.equal(row(reduceHosted("macos", machine, { ...passedAll(), setup: receipt }), "setup")?.reason, "receipt unreadable", label);
  const directory = await mkdtemp(join(tmpdir(), "install-hosted-result-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, "windows"));
  await writeFile(join(directory, "windows", "machine.json"), JSON.stringify(machine));
  assert.equal(row(await readHostedResult(directory, "windows", JSON.stringify(machine)), "fetch")?.reason, "machine identity missing");
});

void test("a platform with only passed and not-tested stages never reads passed, and tunnel health is never tested", () => {
  const result = reduceHosted("macos", machine, { ...passedAll(), health: { ...machine, stage: "health", outcome: "passed" } });
  assert.deepEqual([result.outcome, result.stages], ["not tested", ["health"]]);
  assert.deepEqual(row(result, "health"), { stage: "health", outcome: "not tested", reason: TUNNEL_HEALTH });
  assert.equal(row(result, "health-local")?.outcome, "passed");
  assert.doesNotMatch(hostedSummary(result), /: passed/u);
  assert.match(hostedSummary(result), /\| health-local \(loopback only\) \| passed \|/u);
});

void test("a machine.json that differs from the job's reported identity voids every stage", async context => {
  const directory = await mkdtemp(join(tmpdir(), "install-hosted-result-")), folder = join(directory, "macos");
  context.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(folder);
  await writeFile(join(folder, "setup.json"), JSON.stringify({ ...machine, stage: "setup", outcome: "passed" }));
  await writeFile(join(folder, "machine.json"), JSON.stringify(machine));
  assert.equal(row(await readHostedResult(directory, "macos", JSON.stringify(machine)), "setup")?.outcome, "passed");
  await writeFile(join(folder, "machine.json"), JSON.stringify({ ...machine, attempt: "2" }));
  assert.equal(row(await readHostedResult(directory, "macos", JSON.stringify(machine)), "setup")?.reason, "machine identity missing");
});
