import assert from "node:assert/strict";
import { once } from "node:events";
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { RetryClock } from "@cairn/contract/connect-retry";
import type { RoleFaultReport } from "@cairn/contract/fleet";
import { readFaultTaker, recordFirstHost, resolveHostRecordPaths, writeHostFault } from "@cairn/contract/host-record";
import { reportHostFaults, roleFaultSender, type SendRoleFault } from "../src/role-fault-reporter.ts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";

const TEST = { timeout: CONNECTOR_TEST_HANG_CEILING_MS };

type Answer = Awaited<ReturnType<SendRoleFault>>;

async function stoppedMachine(context: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-role-fault-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  await recordFirstHost("old", environment);
  const { faultPath, recordPath, reportedPath } = resolveHostRecordPaths(environment);
  const sent: RoleFaultReport[] = [];
  const lines: string[] = [];
  let stop = new AbortController();
  /** Runs one connector; `turns` names each pause it reaches and what happens then. The last one stops it. */
  async function run(answers: Answer[], turns: readonly (() => unknown)[]): Promise<number[]> {
    stop = new AbortController();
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
  return { environment, faultPath, recordPath, reportedPath, run, sent, lines, stop: () => { stop.abort(); } };
}

const nothing = () => undefined;

void test("a stopped host reports until the host takes it, and again later, so a host that follows hears it too", TEST, async (context) => {
  const { environment, run, sent, lines, reportedPath } = await stoppedMachine(context);
  const refused = { problem: "not-host" };
  const takers: (string | undefined)[] = [];
  let fault: Awaited<ReturnType<typeof writeHostFault>>;
  const noteTaker = async () => { takers.push(await readFaultTaker(fault, environment)); };
  // The fault appears while the connector runs, and the operator moves the host while this machine is still stopped.
  const pauses = await run([refused, refused, { takenBy: "new" }, { takenBy: "newer" }, { takenBy: "new" }, { takenBy: "last" }],
    [async () => { fault = await writeHostFault("new", 3, environment); }, nothing, noteTaker, noteTaker, noteTaker,
      async () => { await noteTaker(); await rm(reportedPath); await mkdir(reportedPath); }, nothing]);
  assert.deepEqual(pauses, [30_000, 5_000, 10_000, 300_000, 300_000, 300_000, 300_000]);
  const { at } = fault!;
  const report = { role: "host", machine: "new", number: 3, at };
  assert.deepEqual(sent, Array.from({ length: 6 }, () => report));
  assert.deepEqual(takers, [undefined, "new", "newer", "new"]);
  const told = (host: string) => `told ${host} that this machine stopped as host`;
  assert.deepEqual(lines.slice(0, 4), ["the host hasn't taken the report that this machine stopped as host: not-host", told("new"), told("newer"), told("new")]);
  assert.equal(lines.length, 5);
  assert.ok(lines[4]!.startsWith(`${told("last")}, but couldn't note it: `), "the host has the report although the note failed");
});

void test("a healthy host and a damaged fault file report nothing, and a damaged note of an earlier report keeps no stop silent", TEST, async (context) => {
  const { environment, faultPath, recordPath, reportedPath, run, sent, lines } = await stoppedMachine(context);
  const taken = { takenBy: "new" };
  await run([taken, taken], [
    () => { assert.deepEqual(sent, []); return writeHostFault("new", 3, environment); },
    async () => { assert.equal(sent.length, 1); await writeFile(faultPath, "{"); },
    async () => { assert.equal(sent.length, 1); await writeFile(reportedPath, "{"); await writeHostFault("new", 5, environment); },
    nothing,
  ]);
  assert.deepEqual(sent.map(({ number }) => number), [3, 5]);
  assert.equal(lines.filter((line) => line.startsWith(`can't tell whether this machine stopped as host: Can't read ${faultPath}`)).length, 1);

  lines.length = 0;
  await writeFile(recordPath, "{");
  await run([], [nothing, nothing]);
  assert.equal(lines.length, 1, "said once");
  assert.ok(lines[0]!.includes(`Can't read ${recordPath}`));
});

void test("a connector that stops neither dials nor notes a report as taken", TEST, async (context) => {
  const { environment, run, sent, stop, reportedPath } = await stoppedMachine(context);
  await writeHostFault("new", 3, environment);
  const stopping = run([], [nothing]);
  stop();
  await stopping;
  assert.deepEqual(sent, []);

  const later = new AbortController();
  await reportHostFaults({ environment, nodeId: "old", signal: later.signal, log: (line) => assert.fail(line),
    send: () => { later.abort(); return Promise.resolve({ takenBy: "new" }); } });
  await assert.rejects(access(reportedPath), { code: "ENOENT" });
});

void test("a stop ends a dial that a server never answers", TEST, async (context) => {
  const server = createServer().listen(0, "127.0.0.1");
  context.after(() => server.close());
  await once(server, "listening");
  // Its answer time never runs out, so only the stop can end the dial.
  const clock: RetryClock = { now: () => 0, wait: (_milliseconds, signal) => new Promise((resolve) => { signal.addEventListener("abort", () => { resolve(); }, { once: true }); }) };
  const stop = new AbortController();
  const connected = once(server, "connection");
  const answer = roleFaultSender(`ws://127.0.0.1:${String((server.address() as AddressInfo).port)}`, { nodeId: "old", secret: "old-machine-secret-value" }, clock)(
    { role: "host", machine: "new", number: 3, at: "2027-01-16T09:00:00.000Z" }, stop.signal);
  const [dialed] = await connected as [Socket];
  dialed.on("error", () => undefined);
  const closed = once(dialed.resume(), "close");
  stop.abort();
  assert.deepEqual(await answer, { problem: "no answer" });
  await closed;
});
