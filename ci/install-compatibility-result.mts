import { appendFile } from "node:fs/promises";
import { emitHelperRun } from "../packages/cli/src/command-telemetry.ts";

export function compatibilitySummary(env: NodeJS.ProcessEnv) {
  if (env.GITHUB_RUN_ATTEMPT !== "1") return { passed: false, summary: "Partial rerun refused\n" };
  const stages: readonly [key: string, label: string][] = [
    ["MAC_REINSTALL", "Mac reinstall"],
    ["MAC_PREVIOUS", "Mac previous-release uninstall"],
    ["WINDOWS_REINSTALL", "Windows reinstall"],
    ["WINDOWS_PREVIOUS", "Windows previous-release uninstall"],
  ];
  const rows = stages.map(([key, label]) => {
    const result = env[key];
    const outcome = result === "failure" ? (env[`${key}_NOT_TESTED`] === "true" ? "not tested" : "failed")
      : result === "success" && env[`${key}_COMPLETE`] === "true" ? "passed" : "not tested";
    return { label, outcome };
  });
  return { passed: rows.every(row => row.outcome === "passed"),
    summary: rows.map(row => `${row.label}: ${row.outcome}\n`).join("") };
}

if (import.meta.main) {
  const started = process.hrtime.bigint(), env = process.env;
  process.exitCode = 1;
  try {
    const { passed, summary } = compatibilitySummary(env);
    await appendFile(env.GITHUB_STEP_SUMMARY!, summary);
    process.exitCode = passed ? 0 : 1;
  } finally {
    await emitHelperRun("install-compatibility-result", started, process.exitCode, env);
  }
}
