import assert from "node:assert/strict";
import { access, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { RetryClock } from "@cairn/contract/connect-retry";
import type { RoleFaultReport } from "@cairn/contract/fleet";
import { readFaultTaker, recordFirstHost, resolveHostRecordPaths, writeHostFault } from "@cairn/contract/host-record";
import { reportHostFaults, type SendRoleFault } from "../src/role-fault-reporter.ts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";

const TEST = { timeout: CONNECTOR_TEST_HANG_CEILING_MS };

type Answer = Awaited<ReturnType<SendRoleFault>>;

async function stoppedMachine(context: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-role-fault-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  await recordFirstHost("old", environment);
  const { faultPath, reportedPath } = resolveHostRecordPaths(environment);
  const sent: RoleFaultReport[] = [];
  const lines: string[] = [];
  const stop = new AbortController();
  /** Runs one connector; `turns` names each pause it reaches and what happens then. The last one stops it. */
  async function run(answers: Answer[], turns: readonly (() => unknown)[]): Promise<number[]> {
    const pauses: number[] = [];
    const clock: RetryClock = { now: () => 0, wait: async (milliseconds) => {
      pauses.push(milliseconds);
      await turns[pauses.length - 1]?.();
      if (pauses.length >= turns.length) stop.abort();
    } };
    await reportHostFaults({ environment, nodeId: "old", signal: stop.signal, clock, log: (line) => lines.push(line),
      send: (report) => { sent.push(report); return Promise.resolve(answers.shift() ?? assert.fail("sent after the last answer")); } });
    return pauses;
  }
  return { environment, faultPath, reportedPath, run, sent, lines, stop };
}

const nothing = () => undefined;

void test("a stopped host reports until the host takes it, and again later, so a host that follows hears it too", TEST, async (context) => {
  const { environment, run, sent, lines } = await stoppedMachine(context);
  const refused = { problem: "not-host" };
  const takers: (string | undefined)[] = [];
  let fault: Awaited<ReturnType<typeof writeHostFault>>;
  const noteTaker = async () => { takers.push(await readFaultTaker(fault, environment)); };
  // The fault appears while the connector runs, and the operator moves the host while this machine is still stopped.
  const pauses = await run([refused, refused, { takenBy: "new" }, { takenBy: "newer" }],
    [async () => { fault = await writeHostFault("new", 3, environment); }, nothing, noteTaker, noteTaker, noteTaker]);
  assert.deepEqual(pauses, [30_000, 5_000, 10_000, 300_000, 300_000]);
  const { at } = fault!;
  const report = { role: "host", machine: "new", number: 3, at };
  assert.deepEqual(sent, [report, report, report, report]);
  assert.deepEqual(takers, [undefined, "new", "newer"]);
  assert.deepEqual(lines, ["the host hasn't taken the report that this machine stopped as host: not-host",
    "told new that this machine stopped as host", "told newer that this machine stopped as host"]);
});

void test("a healthy host and a damaged fault file report nothing, and a damaged note of an earlier report keeps no stop silent", TEST, async (context) => {
  const { environment, faultPath, reportedPath, run, sent } = await stoppedMachine(context);
  const taken = { takenBy: "new" };
  await run([taken, taken], [
    () => { assert.deepEqual(sent, []); return writeHostFault("new", 3, environment); },
    async () => { assert.equal(sent.length, 1); await writeFile(faultPath, "{"); },
    async () => { assert.equal(sent.length, 1); await writeFile(reportedPath, "{"); await writeHostFault("new", 5, environment); },
    nothing,
  ]);
  assert.deepEqual(sent.map(({ number }) => number), [3, 5]);
});

void test("a connector that stops neither dials nor notes a report as taken", TEST, async (context) => {
  const { environment, run, sent, stop, reportedPath } = await stoppedMachine(context);
  await writeHostFault("new", 3, environment);
  const stopping = run([], [nothing]);
  stop.abort();
  await stopping;
  assert.deepEqual(sent, []);

  const later = new AbortController();
  await reportHostFaults({ environment, nodeId: "old", signal: later.signal, log: (line) => assert.fail(line),
    send: () => { later.abort(); return Promise.resolve({ takenBy: "new" }); } });
  await assert.rejects(access(reportedPath), { code: "ENOENT" });
});
