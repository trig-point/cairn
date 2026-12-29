#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { existsSync, readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { parse } from "yaml";
import { emitHelperRun } from "../../packages/cli/src/command-telemetry.ts";
import { isMainModule } from "../main-module.mts";
import { MERGE_QUEUE_SETTINGS_PATH, parseMergeQueueSettings } from "../ci-package-selection.mts";

import { checkQueueJudgeInputs, queueJudgeInputs } from "./lib/queue-inputs.mts";

export const MERGIFY_CONFIG_PATH = ".mergify.yml";

export function checkMergifyConfig(source: string, settingsSource = readFileSync(MERGE_QUEUE_SETTINGS_PATH, "utf8")): number {
  const settings = parseMergeQueueSettings(settingsSource);
  const config = parse(source) as {
    merge_queue?: unknown;
    queue_rules?: { name?: unknown; queue_conditions?: unknown; merge_conditions?: unknown; merge_method?: unknown; branch_protection_injection_mode?: unknown; checks_timeout?: unknown }[];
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
  if (main?.name !== "main" || main.merge_method !== "squash" || main.branch_protection_injection_mode !== "merge" || !isDeepStrictEqual(Object.keys(main).sort(),
    ["batch_max_wait_time", "batch_size", "branch_protection_injection_mode", "checks_timeout", "merge_conditions", "merge_method", "name", "queue_conditions"])) {
    throw new Error("Mergify must squash from the main queue without automatic queueing");
  }
  const required = ["check-success = ci-result", "check-success = guardrails"];
  const admission = ["base = main", "check-success = guardrails", { or: ["check-success = ci-result", "check-success = ci-result-quick"] }];
  if (!Array.isArray(main.queue_conditions) || !isDeepStrictEqual(main.queue_conditions.slice(0, admission.length), admission)
    || !Array.isArray(main.merge_conditions) || !isDeepStrictEqual(main.merge_conditions.toSorted(), [...required, "check-success = queue-result"])) {
    throw new Error("Mergify must require a full or quick result and guardrails to queue, then require full CI on the bundle");
  }
  const alternatives = settings.mergeAlone.map(prefix => prefix.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"));
  const exclusion = `-files ~= ^(?:${alternatives.join("|")})`;
  if (!isDeepStrictEqual(main.queue_conditions.slice(admission.length), [exclusion])) {
    throw new Error("Mergify queue exclusions must match mergeAlone in the merge queue settings");
  }
  const timeout = typeof main.checks_timeout === "string" ? /^([1-9]\d*) minutes$/u.exec(main.checks_timeout) : null;
  const minutes = Number(timeout?.[1]);
  if (!Number.isSafeInteger(minutes)) throw new Error("Mergify checks_timeout must be a positive number of minutes");
  return minutes;
}

function checkWorkingConfig(): void {
  if (existsSync(MERGIFY_CONFIG_PATH)) {
    const settings = readFileSync(MERGE_QUEUE_SETTINGS_PATH, "utf8");
    checkMergifyConfig(readFileSync(MERGIFY_CONFIG_PATH, "utf8"), settings);
    const trustedRoot = fileURLToPath(new URL("../../", import.meta.url));
    const paths = new Set([...queueJudgeInputs(trustedRoot), ...queueJudgeInputs(process.cwd())]);
    checkQueueJudgeInputs([...paths].sort(), settings);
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
