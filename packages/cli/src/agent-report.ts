import { once } from "node:events";
import { agentReportFits, agentReportFrameSchema } from "@cairn/contract/agent-report";
import { withSpawnRelayConnection } from "@cairn/connector/spawn-relay-client";

const MAX_INPUT_BYTES = 64 * 1024;
type ReportRoute = { socketPath: string; loadKey(): Promise<Buffer> };
type ReadReportBytes = (target: Buffer) => Promise<number>;

async function readReport(read: ReadReportBytes): Promise<string> {
  const buffer = Buffer.allocUnsafe(MAX_INPUT_BYTES);
  let bytes = 0;
  while (bytes < buffer.length) {
    const count = await read(buffer.subarray(bytes));
    if (count === 0) {
      const report = agentReportFrameSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, bytes))));
      const normalized = JSON.stringify(report);
      if (!agentReportFits(normalized)) throw new Error("Report frame too large");
      return normalized;
    }
    bytes += count;
  }
  throw new Error("Report input limit reached before EOF");
}

export async function runAgentReport(
  read: ReadReportBytes, loadRoute: () => Promise<ReportRoute>,
): Promise<0> {
  const { signal } = new AbortController();
  try {
    const route = await loadRoute();
    const report = await readReport(read);
    const key = await route.loadKey();
    await withSpawnRelayConnection(route.socketPath, key, signal, async socket => {
      const flushed = once(socket, "finish", { signal });
      socket.end(`${report}\n`);
      await flushed;
    });
  } catch {
    return 0;
  }
  return 0;
}
