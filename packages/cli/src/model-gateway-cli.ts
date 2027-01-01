import { readGatewayMoveRefusal } from "@cairn/contract/host-record";
import { emitCommandRun } from "./command-telemetry.ts";
import { runModelGatewayLoginCommand } from "./commands.ts";
import { createDashboardBrowser } from "./dashboard-browser.ts";
import { createConfiguredGatewayDockerAdapter } from "./gateway-docker-endpoint.ts";
import { bindInstallProgress } from "./install-progress.ts";
import { runModelGatewayStopCommand } from "./model-gateway-stop.ts";
import { runModelGatewayUpdateCommand } from "./model-gateway-update.ts";

async function runModelGatewayUsageCli(argumentList: readonly string[], adapter: ReturnType<typeof createConfiguredGatewayDockerAdapter>, signal: AbortSignal, environment: NodeJS.ProcessEnv): Promise<number> {
  if (argumentList.length !== 2 || argumentList[1] !== "gemini") {
    process.stderr.write("Usage: cairn model-gateway usage gemini\n");
    return 2;
  }
  const { runGeminiUsageCommand } = await import("./cliproxy-usage-command.ts");
  return runGeminiUsageCommand({
    environment, signal, progress: bindInstallProgress(),
    adapter,
    print: line => { process.stdout.write(`${line}\n`); },
    warn: line => { process.stderr.write(`${line}\n`); },
  });
}

async function runModelGatewayEndpointCli(argumentList: readonly string[], adapter: ReturnType<typeof createConfiguredGatewayDockerAdapter>, signal: AbortSignal, environment: NodeJS.ProcessEnv): Promise<number> {
  const { runEndpointCommand } = await import("./cliproxy-endpoint-command.ts");
  return runEndpointCommand(argumentList, { environment, adapter, signal, print: line => { process.stdout.write(`${line}\n`); } });
}

/** Reading, and `stop`, which starts nothing during a move. Every other subcommand is refused, a new one included. */
function goesDuringMove([, command, action]: readonly string[]): boolean {
  return command === "stop" || command === "usage" || command === "endpoint" && action === "list";
}

export async function runModelGatewayCli(argumentList: readonly string[], signal: AbortSignal,
  { environment = process.env, createAdapter = createConfiguredGatewayDockerAdapter,
    warn = (line: string) => { process.stderr.write(`${line}\n`); } }: Readonly<{
    environment?: NodeJS.ProcessEnv;
    createAdapter?: typeof createConfiguredGatewayDockerAdapter;
    warn?: (line: string) => void;
  }> = {}): Promise<number> {
  const started = process.hrtime.bigint();
  const refusal = goesDuringMove(argumentList) ? undefined : await readGatewayMoveRefusal(environment);
  if (refusal !== undefined) {
    if (argumentList[1] === "grok") {
      const { grokGatewayRefusal } = await import("./cliproxy-endpoint-command.ts");
      warn(await grokGatewayRefusal(environment));
    } else warn(refusal);
    await emitCommandRun("model-gateway-cli.ts", started, 1, environment);
    return 1;
  }
  const adapter = createAdapter(process.platform, environment);
  if (argumentList[1] === "endpoint") return runModelGatewayEndpointCli(argumentList.slice(2), adapter, signal, environment);
  if (argumentList[1] === "grok") {
    const { runGrokClaimCommand } = await import("./cliproxy-endpoint-command.ts");
    return runGrokClaimCommand(argumentList.slice(2), { environment, adapter, signal, print: line => { process.stdout.write(`${line}\n`); } });
  }
  if (argumentList[1] === "usage") return runModelGatewayUsageCli(argumentList.slice(1), adapter, signal, environment);
  const print = (line: string) => { process.stdout.write(`${line}\n`); };
  if (argumentList[1] === "open" || argumentList[1] === "close") {
    const { runGeminiPageCommand } = await import("./cliproxy-open-command.ts");
    return runGeminiPageCommand(argumentList.slice(1), { environment, platform: process.platform, adapter, signal, print });
  }
  if (argumentList[1] === "update") return runModelGatewayUpdateCommand(argumentList.slice(1), { environment, platform: process.platform, adapter, print });
  if (argumentList[1] === "stop" || argumentList[1] === "start") return runModelGatewayStopCommand(argumentList.slice(1), { environment, adapter, print });
  return runModelGatewayLoginCommand(argumentList.slice(1), {
    environment, platform: process.platform, adapter, print,
    dashboardBrowser: createDashboardBrowser({ platform: process.platform, environment, isTerminal: process.stdout.isTTY === true }),
    warn: (line) => { process.stderr.write(`${line}\n`); },
  });
}
