#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { preProcessFile } from "typescript";
import { parse } from "yaml";
import { emitHelperRun } from "../../packages/cli/src/command-telemetry.ts";
import { isMainModule } from "../main-module.mts";
import { canShareBundle, MERGE_QUEUE_SETTINGS_PATH, parseMergeQueueSettings } from "../ci-package-selection.mts";
import { QUICK_RESULT_JOB } from "../ci-result.mts";

export const MERGIFY_CONFIG_PATH = ".mergify.yml";
const QUEUE_JUDGES = [
  "scripts/ci-package-selection.mts", "scripts/ci-result.mts", "scripts/queue-result.mts",
  "scripts/guardrails/ci-layout.mts", "scripts/guardrails/mergify-config.mts",
];

export function checkMergifyConfig(source: string, settingsSource = readFileSync(MERGE_QUEUE_SETTINGS_PATH, "utf8")): number {
  const settings = parseMergeQueueSettings(settingsSource);
  const config = parse(source) as {
    merge_queue?: unknown;
    queue_rules?: { name?: unknown; queue_conditions?: unknown; merge_conditions?: unknown; merge_method?: unknown; branch_protection_injection_mode?: unknown; merge_bot_account?: unknown; checks_timeout?: unknown }[];
    commands_restrictions?: unknown;
  };
  if (!config || !isDeepStrictEqual(Object.keys(config).sort(), ["commands_restrictions", "merge_queue", "queue_rules"])) {
    throw new Error("Mergify must queue only via the restricted queue command");
  }
  if (!isDeepStrictEqual(config.merge_queue, { max_parallel_checks: 1 })) throw new Error("Mergify must check one bundle at a time");
  if (!isDeepStrictEqual(config.commands_restrictions, { queue: { conditions: ["sender = mhaslinsky"] } })) {
    throw new Error("Only mhaslinsky can issue the Mergify queue command");
  }
  const rules = config.queue_rules;
  if (!Array.isArray(rules) || rules.length !== 1) throw new Error("Mergify must have one main queue");
  const main = rules[0]!;
  const baseRuleKeys = [
    "batch_max_wait_time", "batch_size", "branch_protection_injection_mode", "checks_timeout",
    "merge_conditions", "merge_method", "name", "queue_conditions",
  ];
  // Mergify refuses "merge" beside a required_status_checks rule; allow "none" with mhaslinsky alongside "merge" during the switch.
  const hasLegacyMode = main?.branch_protection_injection_mode === "merge"
    && isDeepStrictEqual(Object.keys(main).sort(), baseRuleKeys);
  const hasNoneMode = main?.branch_protection_injection_mode === "none"
    && main.merge_bot_account === "mhaslinsky"
    && isDeepStrictEqual(Object.keys(main).sort(), [...baseRuleKeys, "merge_bot_account"].sort());
  if (main?.name !== "main" || main.merge_method !== "squash" || (!hasLegacyMode && !hasNoneMode)) {
    throw new Error("Mergify must squash from the main queue without automatic queueing");
  }
  const required = ["check-success = ci-result", "check-success = guardrails"];
  const admission = ["base = main", "check-success = guardrails", { or: ["check-success = ci-result", "check-success = " + QUICK_RESULT_JOB] }];
  if (!Array.isArray(main.queue_conditions) || !isDeepStrictEqual(main.queue_conditions.slice(0, admission.length), admission)
    || !Array.isArray(main.merge_conditions) || !isDeepStrictEqual(main.merge_conditions.toSorted(), [...required, "check-success = queue-result"])) {
    throw new Error("Mergify must require a full or quick result and guardrails to queue, then require full CI on the bundle");
  }
  const exclusion = `-files ~= ^(?!(?:${settings.mergeTogether.join("|")}))`;
  if (!isDeepStrictEqual(main.queue_conditions.slice(admission.length), [exclusion])) {
    throw new Error("Mergify queue exclusions must match mergeTogether in the merge queue settings");
  }
  const timeout = typeof main.checks_timeout === "string" ? /^([1-9]\d*) minutes$/u.exec(main.checks_timeout) : null;
  const minutes = Number(timeout?.[1]);
  if (!Number.isSafeInteger(minutes)) throw new Error("Mergify checks_timeout must be a positive number of minutes");
  return minutes;
}

export function checkQueueJudgeImports(settingsSource: string, read: (path: string) => string): void {
  const settings = parseMergeQueueSettings(settingsSource);
  const inputs = new Set(QUEUE_JUDGES);
  for (const path of inputs) {
    for (const { fileName } of preProcessFile(read(path), true, true).importedFiles) {
      if (!fileName.startsWith("./") && !fileName.startsWith("../")) continue;
      const target = posix.join(posix.dirname(path), fileName);
      if (target === ".." || target.startsWith("../")) throw new Error("A queue judge imports outside the repository: " + target);
      inputs.add(target);
    }
  }
  const allowed = [...inputs].filter(path => canShareBundle([path], settings));
  if (allowed.length) throw new Error("Queue judge inputs must merge alone: " + allowed.sort().join(", "));
}

function checkWorkingConfig(): void {
  if (existsSync(MERGIFY_CONFIG_PATH)) {
    const settings = readFileSync(MERGE_QUEUE_SETTINGS_PATH, "utf8");
    checkMergifyConfig(readFileSync(MERGIFY_CONFIG_PATH, "utf8"), settings);
    // Check main's imports as well as the proposed ones, so an edit cannot hide a judge dependency.
    const trusted = fileURLToPath(new URL("../../", import.meta.url));
    for (const root of new Set([trusted, process.cwd()])) {
      checkQueueJudgeImports(settings, path => readFileSync(resolve(root, path), "utf8"));
    }
    process.stdout.write("Mergify queue configuration passed\n");
    return;
  }
  if (process.env.GITHUB_EVENT_NAME === "pull_request") {
    const removed = execFileSync("git", ["diff", "--name-only", "--diff-filter=D", "HEAD^1", "HEAD", "--", MERGIFY_CONFIG_PATH],
      { encoding: "utf8", windowsHide: true }).trim();
    if (removed) throw new Error("The PR deletes the Mergify queue configuration");
  }
  process.stdout.write("Mergify queue configuration skipped: not in this checkout\n");
}

if (isMainModule(process.argv[1], import.meta.url)) {
  const started = process.hrtime.bigint();
  try { checkWorkingConfig(); } catch (error) { process.stderr.write(`${String(error)}\n`); process.exitCode = 1; }
  await emitHelperRun("mergify-config.mts", started, Number(process.exitCode ?? 0), process.env);
}
