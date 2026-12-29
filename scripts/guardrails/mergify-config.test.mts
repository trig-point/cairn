import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse, stringify } from "yaml";
import { checkMergifyConfig, checkQueueJudgeImports } from "./mergify-config.mts";

void test("Mergify queues only by restricted command and requires the third result only on bundles", () => {
  const source = readFileSync(".mergify.yml", "utf8");
  assert.doesNotThrow(() => checkMergifyConfig(source));
  assert.throws(() => checkMergifyConfig(source.replace("^(?!(?:", "^(?:(?:")), /exclusions must match mergeTogether/u);
  const config = parse(source) as { queue_rules: Record<string, unknown>[]; merge_queue: { max_parallel_checks: number } };
  const queue = config.queue_rules[0]!;
  const withoutAccount = Object.fromEntries(Object.entries(queue).filter(([key]) => key !== "merge_bot_account"));
  for (const [changed, message] of [
    [{ ...config, pull_request_rules: [{ actions: { queue: {} } }] }, /restricted queue command/u],
    [{ ...config, queue_rules: [{ ...queue, auto_merge_conditions: ["base = main"] }] }, /without automatic queueing/u],
    [{ ...config, commands_restrictions: {} }, /Only mhaslinsky/u],
    [{ ...config, merge_queue: { max_parallel_checks: 2 } }, /one bundle at a time/u],
    [{ ...config, queue_rules: [{ ...queue, merge_conditions: queue.queue_conditions }] }, /require full CI on the bundle/u],
    [{ ...config, queue_rules: [{ ...queue, merge_conditions: ["check-success = ci-result", "check-success = guardrails"] }] }, /require full CI on the bundle/u],
    [{ ...config, queue_rules: [{ ...queue, merge_conditions: ["check-success = ci-result", "check-success = queue-result"] }] }, /guardrails/u],
    [{ ...config, queue_rules: [{ ...queue, queue_conditions: (queue.queue_conditions as unknown[]).slice(0, -1) }] }, /exclusions must match/u],
    [{ ...config, queue_rules: [{ ...withoutAccount, branch_protection_injection_mode: "merge" }] }, /squash from the main queue/u],
    [{ ...config, queue_rules: [{ ...queue, branch_protection_injection_mode: "merge" }] }, /squash from the main queue/u],
    [{ ...config, queue_rules: [{ ...withoutAccount, branch_protection_injection_mode: "queue" }] }, /squash from the main queue/u],
    [{ ...config, queue_rules: [withoutAccount] }, /squash from the main queue/u],
    [{ ...config, queue_rules: [{ ...queue, merge_bot_account: "other" }] }, /squash from the main queue/u],
    [{ ...config, queue_rules: [{ ...queue, draft_bot_account: "mhaslinsky" }] }, /squash from the main queue/u],
    [{ ...config, queue_rules: [{ ...queue, update_bot_account: "mhaslinsky" }] }, /squash from the main queue/u],
  ] as const) assert.throws(() => checkMergifyConfig(stringify(changed)), message);
});

void test("the merge queue policy excludes direct and transitive imports of its judges", () => {
  const settings = readFileSync("ci/merge-queue.json", "utf8");
  const read = (path: string) => readFileSync(path, "utf8");
  assert.doesNotThrow(() => checkQueueJudgeImports(settings, read));
  for (const input of ["packages/cli/src/command-telemetry.ts", "packages/contract/src/config-values.ts"]) {
    const policy = JSON.parse(settings) as { quickPullRequests: boolean; mergeTogether: string[] };
    policy.mergeTogether.push(input);
    assert.throws(() => checkQueueJudgeImports(JSON.stringify(policy), read), { message: /must merge alone/u }, input);
  }
  const transitive = "packages/cli/src/queue-fixture.ts";
  assert.throws(() => checkQueueJudgeImports(settings, path => {
    if (path === "packages/cli/src/command-telemetry.ts") return 'export { value } from "./queue-fixture.ts";';
    return path === transitive ? "export const value = 1;" : read(path);
  }), { message: "Queue judge inputs must merge alone: " + transitive });
});
