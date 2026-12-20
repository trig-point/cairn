import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { AgentProcessReader } from "../src/agent-process-reader.ts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { waitUntil } from "./support/settle.mts";
import { agentList, agentSnapshot, bypassRecord, bypassStore, paneProcessInfo } from "./support/agent-process-fixture.mts";

const STARTED = Date.UTC(2026, 9, 7, 6, 30, 1);

async function until(condition: () => boolean, what: string): Promise<void> {
  assert.equal(await waitUntil(condition, CONNECTOR_TEST_HANG_CEILING_MS), true, `waited for ${what}`);
}

void test("a failed start-time read is retried on the next list", async () => {
  let startReads = 0;
  let startReadsFinished = 0;
  const reader = new AgentProcessReader({
    readProcessInfo: () => Promise.resolve(paneProcessInfo(4242)),
    readStartedAtMs: (pid) => {
      startReads += 1;
      const startedAtMs = startReads === 1 || pid !== 4242 ? undefined : STARTED;
      startReadsFinished += 1;
      return Promise.resolve(startedAtMs);
    },
  });
  const store = bypassStore([bypassRecord({ cairnAgentId: "term-1", launchTerminalId: "term-1" })]);
  const list = () => reader.observe(agentList(agentSnapshot("term-1", "term-1", "session")), store, "default");
  list();
  await until(() => startReadsFinished === 1, "failed start-time read to finish");
  await setImmediate();
  assert.equal(reader.readingFor("term-1"), undefined);
  list();
  await until(() => reader.readingFor("term-1") !== undefined, "retried start-time reading");
  assert.equal(startReads, 2);
});
