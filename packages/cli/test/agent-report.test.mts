import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import test from "node:test";
import { socketFixtureAddress } from "../../../test-support/socket-address.mts";
import { authenticateLocalClient } from "@cairn/connector";
import { CAIRN_COMMANDS } from "@cairn/contract/command-help";
import { runAgentReport } from "../src/agent-report.ts";
import { armReportWatchdog } from "../src/agent-report-budget.ts";

const report = JSON.stringify({ type: "connector.agent.report", report: "diagnostic", agentKind: "claude", bucket: "receipt-failure" });
const input = (text: string) => {
  const source = Buffer.from(text);
  let offset = 0;
  return (target: Buffer) => {
    const count = source.copy(target, 0, offset);
    offset += count;
    return Promise.resolve(count);
  };
};
const route = () => ({ ...socketFixtureAddress(process.platform), loadKey: () => Promise.resolve(Buffer.alloc(32)) });

void test("agent report sends exactly one frame to the local relay", async context => {
  const target = route();
  const server = createServer();
  server.listen(target.socketPath);
  await once(server, "listening");
  context.after(() => { server.close(); });
  const received = (async () => {
    const [socket] = await once(server, "connection") as [Socket];
    await authenticateLocalClient(socket, await target.loadKey());
    const chunks: Buffer[] = [];
    for await (const chunk of socket as AsyncIterable<Buffer>) chunks.push(chunk);
    return Buffer.concat(chunks).toString();
  })();
  assert.deepEqual(await Promise.all([runAgentReport(input(report), () => Promise.resolve(target)), received]), [0, `${report}\n`]);
  assert.equal(CAIRN_COMMANDS.get("agent report")?.[0], "Agent hooks attempt to pass a status report to the local relay.");
});

void test("invalid agent report input exits zero without loading the relay key", async () => {
  let keys = 0;
  let bytes = 0;
  const oversized = input(report.padEnd(65_537));
  for (const read of [input(""), input("{"), async (target: Buffer) => { const count = await oversized(target); bytes += count; return count; }, input(report.replace("receipt-failure", "x".repeat(4_096)))]) {
    assert.equal(await runAgentReport(read, () => Promise.resolve({ ...route(), loadKey: () => { keys++; return Promise.resolve(Buffer.alloc(32)); } })), 0);
  }
  assert.equal(bytes, 65_536);
  assert.equal(keys, 0);
});

void test("an unreachable report relay exits zero", async () => {
  assert.equal(await runAgentReport(input(report), () => Promise.resolve(route())), 0);
});

void test("a stalled report uses the remaining command budget", context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  for (const [timeout, remaining] of [[undefined, 468], [10, 3], [5, 0]] as const) {
    let exits = 0;
    const shortenDeadline = armReportWatchdog(0, () => { exits++; }, () => 7);
    shortenDeadline(timeout);
    if (remaining > 0) {
      context.mock.timers.tick(remaining - 1);
      assert.equal(exits, 0);
      context.mock.timers.tick(1);
    }
    assert.equal(exits, 1);
  }
});
