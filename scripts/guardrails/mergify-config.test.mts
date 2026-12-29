import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse, stringify } from "yaml";
import { checkMergifyConfig } from "./mergify-config.mts";
import { checkQueueJudgeInputs, queueJudgeInputs } from "./lib/queue-inputs.mts";

void test("Mergify queues only by restricted command and requires the third result only on bundles", () => {
  const source = readFileSync(".mergify.yml", "utf8");
  assert.doesNotThrow(() => checkMergifyConfig(source));
  const config = parse(source) as { queue_rules: Record<string, unknown>[]; merge_queue: { max_parallel_checks: number } };
  const queue = config.queue_rules[0]!;
  for (const [changed, message] of [
    [{ ...config, pull_request_rules: [{ actions: { queue: {} } }] }, /restricted queue command/u],
    [{ ...config, queue_rules: [{ ...queue, auto_merge_conditions: ["base = main"] }] }, /without automatic queueing/u],
    [{ ...config, commands_restrictions: {} }, /Only mhaslinsky/u],
    [{ ...config, merge_queue: { max_parallel_checks: 2 } }, /one bundle at a time/u],
    [{ ...config, queue_rules: [{ ...queue, merge_conditions: queue.queue_conditions }] }, /require full CI on the bundle/u],
    [{ ...config, queue_rules: [{ ...queue, merge_conditions: ["check-success = ci-result", "check-success = guardrails"] }] }, /require full CI on the bundle/u],
    [{ ...config, queue_rules: [{ ...queue, merge_conditions: ["check-success = ci-result", "check-success = queue-result"] }] }, /guardrails/u],
    [{ ...config, queue_rules: [{ ...queue, queue_conditions: (queue.queue_conditions as unknown[]).slice(0, -1) }] }, /exclusions must match/u],
    [{ ...config, queue_rules: [{ ...queue, branch_protection_injection_mode: "queue" }] }, /squash from the main queue/u],
  ] as const) assert.throws(() => checkMergifyConfig(stringify(changed)), message);
});


void test("mergeAlone covers the workflow judge scripts and their repository imports", () => {
  const settings = readFileSync("ci/merge-queue.json", "utf8");
  const list = JSON.parse(settings) as { quickPullRequests: boolean; mergeAlone: string[] };
  const discovered = queueJudgeInputs(process.cwd());
  assert.doesNotThrow(() => checkQueueJudgeInputs(discovered, settings));
  const fixes = [
    "scripts/story-test-selection.mts", "scripts/test-file-progress.mts", "scripts/run-script-tests.mts", "scripts/heavy.mts",
    "scripts/run-guardrails.mts", "test-support/test-run-temp.mts", "apps/web/test/support/run-web-test-suite.mts",
    "packages/movement/src/command-launch.mts", "packages/host-service/src/windows-child-environment.ts",
    "packages/cli/src/command-telemetry.ts", "packages/contract/src/config-values.ts",
  ];
  for (const path of fixes) {
    assert.ok(discovered.includes(path), `did not discover ${path}`);
    const reduced = JSON.stringify({ ...list, mergeAlone: list.mergeAlone.filter(prefix => !path.startsWith(prefix)) });
    assert.throws(() => checkQueueJudgeInputs(discovered, reduced), error => error instanceof Error && error.message.split("\n").includes(path), path);
  }
});
