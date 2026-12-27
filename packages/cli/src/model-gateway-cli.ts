import { runModelGatewayLoginCommand } from "./commands.ts";
import { createDashboardBrowser } from "./dashboard-browser.ts";
import { createConfiguredGatewayDockerAdapter } from "./gateway-docker-endpoint.ts";
import { bindInstallProgress } from "./install-progress.ts";
import { runModelGatewayStopCommand } from "./model-gateway-stop.ts";
import { runModelGatewayUpdateCommand } from "./model-gateway-update.ts";

async function runModelGatewayUsageCli(argumentList: readonly string[], adapter: ReturnType<typeof createConfiguredGatewayDockerAdapter>, signal: AbortSignal): Promise<number> {
  if (argumentList.length !== 2 || argumentList[1] !== "gemini") {
    process.stderr.write("Usage: cairn model-gateway usage gemini\n");
    return 2;
  }
  const { runGeminiUsageCommand } = await import("./cliproxy-usage-command.ts");
  return runGeminiUsageCommand({
    environment: process.env, signal, progress: bindInstallProgress(),
    adapter,
    print: line => { process.stdout.write(`${line}\n`); },
    warn: line => { process.stderr.write(`${line}\n`); },
  });
}

async function runModelGatewayEndpointCli(argumentList: readonly string[], adapter: ReturnType<typeof createConfiguredGatewayDockerAdapter>, signal: AbortSignal): Promise<number> {
  const { runEndpointCommand } = await import("./cliproxy-endpoint-command.ts");
  return runEndpointCommand(argumentList, { environment: process.env, adapter, signal, print: line => { process.stdout.write(`${line}\n`); } });
}

export async function runModelGatewayCli(argumentList: readonly string[], signal: AbortSignal): Promise<number> {
  const adapter = createConfiguredGatewayDockerAdapter(process.platform, process.env);
  if (argumentList[1] === "endpoint") return runModelGatewayEndpointCli(argumentList.slice(2), adapter, signal);
  if (argumentList[1] === "usage") return runModelGatewayUsageCli(argumentList.slice(1), adapter, signal);
  const print = (line: string) => { process.stdout.write(`${line}\n`); };
  if (argumentList[1] === "open" || argumentList[1] === "close") {
    const { runGeminiPageCommand } = await import("./cliproxy-open-command.ts");
    return runGeminiPageCommand(argumentList.slice(1), { environment: process.env, platform: process.platform, adapter, signal, print });
  }
  if (argumentList[1] === "update") return runModelGatewayUpdateCommand(argumentList.slice(1), { environment: process.env, platform: process.platform, adapter, print });
  if (argumentList[1] === "stop" || argumentList[1] === "start") return runModelGatewayStopCommand(argumentList.slice(1), { environment: process.env, adapter, print });
  return runModelGatewayLoginCommand(argumentList.slice(1), {
    environment: process.env, platform: process.platform, adapter, print,
    dashboardBrowser: createDashboardBrowser({ platform: process.platform, environment: process.env, isTerminal: process.stdout.isTTY === true }),
    warn: (line) => { process.stderr.write(`${line}\n`); },
  });
}
