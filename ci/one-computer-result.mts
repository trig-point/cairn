import { appendFile } from "node:fs/promises";
import { emitHelperRun } from "../packages/cli/src/command-telemetry.ts";
import { parseReceiptJson } from "../packages/journeys/support/install-stage-receipts.mts";
import { accountHasSteps, dayParts, oneComputerAccount, otherAccount, parseSystem, requiredParts, type Part } from "../packages/journeys/support/one-computer.mts";

type Row = Omit<Part, "part"> & { part?: string; platform: string };

/** Judges a one-computer run from the record each system's job handed over and from how that job ended. */
export function oneComputerResults(env: NodeJS.ProcessEnv) {
  const account = oneComputerAccount(env);
  if (account === undefined) throw new Error("missing CAIRN_ONE_COMPUTER_ACCOUNT");
  const problems = env.GITHUB_RUN_ATTEMPT === "1" ? [] : ["Partial rerun refused"];
  const rows = (["macos", "windows"] as const).flatMap((platform): Row[] => {
    const key = platform.toUpperCase(), job = env[`${key}_JOB`] || "unknown", system = parseSystem(parseReceiptJson(env[`${key}_SYSTEM`] ?? ""), platform, env);
    if (system === undefined) {
      if (!accountHasSteps(account, platform)) return [{ platform, outcome: "not tested", detail: "no steps for this account yet" }];
      return [{ platform, outcome: ["failure", "cancelled"].includes(job) ? "failed" : "not tested", detail: `no result, job ${job}` },
        ...dayParts("no result").map(part => ({ platform, ...part }))];
    }
    problems.push(...[otherAccount(system.account, `The results job for ${platform}`, env)].filter(problem => problem !== undefined));
    problems.push(...system.parts.filter(({ part }) => !requiredParts.includes(part)).map(({ part }) => `Unknown step for ${platform}: ${part}`));
    const unexplained = job !== "success" && !system.parts.some(({ outcome }) => outcome === "failed");
    const missing = requiredParts.filter(name => !system.parts.some(({ part }) => part === name));
    return [...system.parts.map(part => ({ platform, ...part })), ...missing.map(part => ({ platform, part, outcome: "not tested", detail: "no result" } as const)), ...(unexplained ? [{ platform, part: "the whole job", outcome: "failed", detail: job } as const] : [])];
  });
  const outcome = problems.length > 0 || rows.some(row => row.outcome === "failed") ? "failed" : rows.every(row => row.outcome === "passed") ? "passed" : "not tested";
  // A system without a result is named once, not once for each step.
  const silent = new Set(rows.filter(row => !row.part).map(row => row.platform));
  const open = rows.filter(row => row.outcome !== "passed" && !(row.part && silent.has(row.platform))).map(({ platform, part }) => part ? `${platform} ${part}` : platform);
  const headline = `One computer, account ${account}: ${outcome}${open.length ? `. Not passed: ${open.join(", ")}` : ""}`;
  return { passed: outcome === "passed", summary: [headline, ...problems,
    ...rows.map(({ platform, part, outcome, detail }) => `${[account, platform, ...(part ? [part] : [])].join(", ")}: ${outcome}${detail ? ` (${detail})` : ""}`)].map(line => `${line}\n`).join("") };
}

if (import.meta.main) {
  const started = process.hrtime.bigint(), env = process.env;
  process.exitCode = 1;
  try {
    const { passed, summary } = oneComputerResults(env);
    console.log(summary);
    await appendFile(env.GITHUB_STEP_SUMMARY!, summary);
    process.exitCode = passed ? 0 : 1;
  } finally {
    await emitHelperRun("one-computer-result", started, process.exitCode, env);
  }
}
