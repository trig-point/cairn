import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { RetryClock } from "@cairn/contract/connect-retry";
import type { RoleFaultReport } from "@cairn/contract/fleet";
import { recordFirstHost, resolveHostRecordPaths, writeHostFault } from "@cairn/contract/host-record";
import { reportHostFaults } from "../src/role-fault-reporter.ts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";

const TEST = { timeout: CONNECTOR_TEST_HANG_CEILING_MS };
const HOST_ENTRY = { role: "host", number: 1, machine: "old", previousMachine: null, at: "2027-01-15T18:30:00.000Z", by: "operator", how: "terminal", outcome: "done" };

async function stoppedMachine(context: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-role-fault-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  await recordFirstHost("old", environment);
  const { recordPath } = resolveHostRecordPaths(environment);
  const sent: RoleFaultReport[] = [];
  const lines: string[] = [];
  /** Runs one connector; `turns` names each pause it reaches and what happens then. The last one stops it. */
  async function run(answers: (string | undefined)[], turns: readonly (() => unknown)[]): Promise<number[]> {
    const stop = new AbortController();
    const pauses: number[] = [];
    const clock: RetryClock = { now: () => 0, wait: async (milliseconds) => {
      pauses.push(milliseconds);
      await turns[pauses.length - 1]?.();
      if (pauses.length >= turns.length) stop.abort();
    } };
    await reportHostFaults({ environment, nodeId: "old", signal: stop.signal, clock, log: (line) => lines.push(line),
      send: (report) => { sent.push(report); return Promise.resolve(answers.length === 0 ? assert.fail("sent after the last answer") : answers.shift()); } });
    return pauses;
  }
  const newYes = () => writeFile(recordPath, JSON.stringify({ version: 1, entries: [HOST_ENTRY, { ...HOST_ENTRY, number: 4 }] }), { mode: 0o600 });
  return { environment, run, sent, lines, newYes };
}

const nothing = () => undefined;

void test("a stopped host reports until the host takes it, stays silent after a restart, and later reports the end once", TEST, async (context) => {
  const { environment, run, sent, lines, newYes } = await stoppedMachine(context);
  // The fault appears while the connector runs.
  const pauses = await run(["not-host", "not-host", undefined], [() => writeHostFault("new", 3, environment), nothing, nothing, nothing, nothing]);
  assert.deepEqual(pauses, [30_000, 5_000, 10_000, 30_000, 30_000]);
  const [first] = sent;
  const { at } = JSON.parse(await readFile(resolveHostRecordPaths(environment).faultPath, "utf8")) as { at: string };
  assert.deepEqual(first, { state: "stopped", role: "host", machine: "new", number: 3, at });
  assert.deepEqual(sent, [first, first, first]);
  assert.deepEqual(lines, ["new hasn't taken the report that this machine stopped as host: not-host", "told new that this machine stopped as host"]);

  await run([], [nothing, nothing]);
  assert.equal(sent.length, 3);

  await newYes();
  await run([undefined], [nothing, nothing]);
  assert.deepEqual(sent.slice(3), [{ ...first, state: "ended" }]);
});

void test("a second stop after the first one is a new report", TEST, async (context) => {
  const { environment, run, sent, newYes } = await stoppedMachine(context);
  await writeHostFault("new", 3, environment);
  await run([undefined], [nothing]);
  await newYes();
  await writeHostFault("new", 5, environment);
  await run([undefined], [nothing]);
  assert.deepEqual(sent.map(({ state, number }) => [state, number]), [["stopped", 3], ["stopped", 5]]);
});

void test("a healthy host and a damaged record report nothing", TEST, async (context) => {
  const { environment, run, sent } = await stoppedMachine(context);
  await run([], [nothing, () => writeFile(resolveHostRecordPaths(environment).faultPath, "{", { mode: 0o600 }), nothing]);
  assert.deepEqual(sent, []);
});
