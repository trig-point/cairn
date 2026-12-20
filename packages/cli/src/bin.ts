#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { armReportWatchdog } from "./agent-report-budget.ts";

const started = performance.now();
const isEntryPoint =
  process.argv[1] !== undefined && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);

async function startAgentReport(): Promise<never> {
  const shortenDeadline = armReportWatchdog(started, () => process.exit(0));
  try {
    const { reportFromStdin } = await import("./agent-report-command.ts");
    await reportFromStdin(shortenDeadline);
  } finally {
    process.exit(0);
  }
}

if (isEntryPoint) {
  if (process.argv[2] === "agent" && process.argv[3] === "report") await startAgentReport();
  else {
    const { runCliEntry } = await import("./cli-main.ts");
    await runCliEntry();
  }
}
