#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { parse } from "yaml";
import { emitHelperRun } from "../../packages/cli/src/command-telemetry.ts";
import { isMainModule } from "../main-module.mts";

export const MERGIFY_CONFIG_PATH = ".mergify.yml";

export function checkMergifyConfig(source: string): void {
  const config = parse(source) as {
    merge_queue?: unknown;
    queue_rules?: { name?: unknown; queue_conditions?: unknown; merge_conditions?: unknown; merge_method?: unknown }[];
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
  if (main?.name !== "main" || main.merge_method !== "squash" || !isDeepStrictEqual(Object.keys(main).sort(),
    ["batch_max_wait_time", "batch_size", "checks_timeout", "merge_conditions", "merge_method", "name", "queue_conditions"])) {
    throw new Error("Mergify must squash from the main queue without automatic queueing");
  }
  const required = ["check-success = ci-result", "check-success = guardrails"];
  if (!Array.isArray(main.queue_conditions) || !isDeepStrictEqual(main.queue_conditions.toSorted(), ["base = main", ...required]) ||
    !Array.isArray(main.merge_conditions) || !isDeepStrictEqual(main.merge_conditions.toSorted(), [...required, "check-success = queue-result"])) {
    throw new Error("Mergify must require ci-result and guardrails in both lists, and queue-result only on the bundle");
  }
}

if (isMainModule(process.argv[1], import.meta.url)) {
  const started = process.hrtime.bigint();
  try {
    if (existsSync(MERGIFY_CONFIG_PATH) || existsSync(new URL(`../../${MERGIFY_CONFIG_PATH}`, import.meta.url))) {
      checkMergifyConfig(readFileSync(MERGIFY_CONFIG_PATH, "utf8"));
      process.stdout.write("Mergify queue configuration passed\n");
    } else process.stdout.write("Mergify queue configuration skipped: no configuration on either checkout\n");
  } catch (error) { process.stderr.write(`${String(error)}\n`); process.exitCode = 1; }
  await emitHelperRun("mergify-config.mts", started, Number(process.exitCode ?? 0), process.env);
}
