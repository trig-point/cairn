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
  const command = process.argv[2];
  if (command === "agent" && process.argv[3] === "report") await startAgentReport();
  else if (command === "codex-gateway-check") {
    const { checkCodexGateway } = await import("@cairn/connector/codex-gateway-check");
    process.exitCode = await checkCodexGateway(process.argv[3]);
  }
  else if (command === "director" || command === "ruling") {
    const { runPlaneJsonCommand } = await import("./plane-json-command.ts");
    await runPlaneJsonCommand(command, process.argv.slice(3));
  }
  else {
    const { runCliEntry } = await import("./cli-main.ts");
    await runCliEntry();
  }
}
