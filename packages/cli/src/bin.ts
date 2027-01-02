#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { GATEWAY_PREPARE_CANCEL, GATEWAY_PREPARE_COMMAND } from "@cairn/contract/protocol";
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
  else if (command === GATEWAY_PREPARE_COMMAND) {
    // Keep the IPC listener installed while the prepare dependencies load.
    const stop = new AbortController();
    const incoming = Promise.withResolvers<unknown>();
    process.on("message", message => {
      if (message === GATEWAY_PREPARE_CANCEL) stop.abort();
      else incoming.resolve(message);
    });
    process.once("disconnect", () => stop.abort());
    const { serveGatewayPrepare } = await import("./gateway-move-prepare.ts");
    await serveGatewayPrepare(incoming.promise, stop.signal);
  }
  else if (command === "codex-gateway-check") {
    const { checkCodexGateway } = await import("@cairn/connector/codex-gateway-check");
    process.exitCode = await checkCodexGateway(process.argv[3]);
  }
  else if (command === "agent" && process.argv[3] === "inbox") {
    const { runPlaneJsonCommand } = await import("./plane-json-command.ts");
    await runPlaneJsonCommand("agent inbox", process.argv.slice(4));
  }
  else if (command === "agent" && process.argv[3] === "list") {
    const { runPlaneJsonCommand } = await import("./plane-json-command.ts");
    await runPlaneJsonCommand("agent list", process.argv.slice(4));
  }
  else if (command === "agent" && process.argv[3] === "previous-conversation") {
    const { runPlaneJsonCommand } = await import("./plane-json-command.ts");
    await runPlaneJsonCommand("agent previous-conversation", process.argv.slice(4));
  }
  else if (command === "director" || command === "ruling") {
    const { runPlaneJsonCommand } = await import("./plane-json-command.ts");
    await runPlaneJsonCommand(command, process.argv.slice(3));
  }
  // Its --help is part of the lane usage, so that one call still goes through cli-main.
  else if (command === "lane" && process.argv[3] === "parent" && !(process.argv.length === 5 && process.argv[4] === "--help")) {
    const { runPlaneJsonCommand } = await import("./plane-json-command.ts");
    await runPlaneJsonCommand("lane parent", process.argv.slice(4));
  }
  else {
    const { runCliEntry } = await import("./cli-main.ts");
    await runCliEntry();
  }
}
