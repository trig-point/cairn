import { loadConfig, resolveSpawnRelaySocketPath } from "@cairn/contract/config";
import { settleWindowsHome } from "@cairn/contract/corpus-home-policy";
import { loadSpawnRelayKey } from "@cairn/connector/spawn-relay-client";
import { withSharedPowerShell } from "@cairn/host-service/windows-powershell";
import { runAgentReport } from "./agent-report.ts";

async function reportRoute(shortenDeadline: (timeout: number) => void) {
  await settleWindowsHome(process.env, process.platform);
  const config = await loadConfig({ onWarning: () => undefined });
  shortenDeadline(config.spawn.daemonCallTimeoutMilliseconds);
  const { connector } = config;
  if (connector === undefined) throw new Error("Connector not configured");
  const { stateRoot } = connector.paths;
  return {
    socketPath: resolveSpawnRelaySocketPath(stateRoot),
    loadKey: () => withSharedPowerShell(() => loadSpawnRelayKey(connector.uplink.credentialPath, stateRoot)),
  };
}

export async function reportFromStdin(shortenDeadline: (timeout: number) => void): Promise<void> {
  const chunks: AsyncIterator<Buffer> = process.stdin[Symbol.asyncIterator]();
  await runAgentReport(
    async buffer => {
      const chunk = await chunks.next();
      return chunk.done ? 0 : chunk.value.copy(buffer);
    },
    () => reportRoute(shortenDeadline),
  );
}
