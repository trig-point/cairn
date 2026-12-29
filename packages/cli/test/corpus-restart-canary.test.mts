import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pollAgain } from "node:timers/promises";
import test from "node:test";
import type { OwnedCorpusDefinition } from "../src/corpus-launch.ts";
import { corpusRestartReport, runCorpusCanary, type CanaryRun } from "../src/corpus-restart-canary.ts";
import type { CorpusCensus, CorpusOwner } from "../src/corpus-restart-census.ts";
import type { RestartClock } from "../src/corpus-restart-clock.ts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";
import { installCorpusMcpPeer } from "./support/corpus-mcp-peer.mts";
import { LAUNCH, PUBLICATION, SteppedClock } from "./support/corpus-restart-fakes.mts";

const options = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS };
const STAMP = "build: abc1234 @ 2026-10-20T10:00:00.000Z";
const BASELINE: CorpusOwner = { server_id: "isolated-1111111111111111", owner_generation: "owner_1", command: LAUNCH.command, args: LAUNCH.args, cwd: "/work/1",
  upstream_live: true, upstream_pid: 100, materialization_state: "READY", finalization_error: "" };

type Behavior = { stubborn?: boolean; invisible?: boolean; bystander?: boolean; unreadable?: boolean; twin?: boolean; dropsBaseline?: boolean; isError?: boolean };
type Context = { after(callback: () => Promise<void>): void };

/** Holds every wait until the test opens it, then lets every later wait pass at once. */
function gatedClock(): RestartClock & { open(): void } {
  const waiting: (() => void)[] = [];
  let open = false;
  return { now: () => 0, after: () => (open ? Promise.resolve() : new Promise<void>(resolve => { waiting.push(resolve); })), open: () => { open = true; for (const wake of waiting.splice(0)) wake(); } };
}

const until = async (condition: () => boolean): Promise<void> => { while (!condition()) await pollAgain(5); };
// mkdtemp's six random characters tell the canary's private directories from the tests' own roots.


async function fixture(context: Context, text: string, behavior: Behavior = {}) {
  const root = await mkdtemp(join(tmpdir(), "cairn-canary-test-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const cwdFile = join(root, "cwd");
  const peer = join(root, "canary-peer.mjs");
  await installCorpusMcpPeer(peer, "canary-fixture", [], { indexStatus: text, indexStatusError: behavior.isError === true, cwdFile });
  let stopped = false; const stops: string[] = [];
  let reads = 0;
  const census = async (): Promise<CorpusCensus | null> => {
    if (behavior.unreadable === true && reads++ === 0) return null;
    const cwd = existsSync(cwdFile) ? await readFile(cwdFile, "utf8") : undefined;
    const visible = cwd !== undefined && behavior.invisible !== true && (!stopped || behavior.stubborn === true);
    const bystander = behavior.bystander === true && cwd !== undefined ? [{ ...BASELINE, server_id: "isolated-3333333333333333", cwd: "/work/other" }] : [];
    const canary = { ...BASELINE, server_id: "isolated-2222222222222222", cwd: cwd ?? "" };
    const twin = behavior.twin === true ? [{ ...canary, server_id: "isolated-4444444444444444" }] : [];
    const baseline = behavior.dropsBaseline === true && stopped ? [] : [BASELINE];
    return { pid: 1, daemonGeneration: "daemon", owners: [...baseline, ...bystander, ...visible ? [canary, ...twin] : []] };
  };
  const definition = { registration: { command: process.execPath, args: [peer], env: {} } } as unknown as OwnedCorpusDefinition;
  const run = (overrides: Partial<CanaryRun> = {}): CanaryRun => ({ definition, clock: new SteppedClock(), expectedBundle: PUBLICATION.bundleName, census,
    stop: id => { stops.push(id); stopped = true; return Promise.resolve(); }, allowance: behavior.stubborn === true || behavior.dropsBaseline === true ? 0 : 240_000,
    milliseconds: 90_000, mayStart: () => true, ...overrides });
  const readCwd = async (): Promise<string | undefined> => (existsSync(cwdFile) ? await readFile(cwdFile, "utf8") : undefined);
  return { run, stops, cwdFile, peer, census, readCwd };
}

async function attempt(context: Context, text: string, behavior: Behavior = {}) {
  const { run, stops, readCwd } = await fixture(context, text, behavior);
  const result = await runCorpusCanary(run());
  return { result, stops, cwd: await readCwd() };
}

void test("R7 a canary that reads the expected build and removes only its own owner passes (red: each way it can lie fails)", options, async context => {
  const passed = await attempt(context, STAMP);
  assert.equal(passed.result.passed, true); assert.equal(passed.result.cleanup, "absent"); assert.deepEqual(passed.stops, ["isolated-2222222222222222"]);
  assert.equal(existsSync(passed.cwd!), false);
  const crowded = await attempt(context, STAMP, { bystander: true });
  assert.equal(crowded.result.passed, true); assert.deepEqual(crowded.stops, ["isolated-2222222222222222"]);
  const wrong = await attempt(context, "build: other @ 2026-10-20T10:00:00.000Z");
  assert.equal(wrong.result.passed, false); assert.equal(wrong.result.outcome, "identity");
  // Test contract corrected because: the check judges the started server's build, not the corpus.
  const noBuildLine = await attempt(context, "[host-corpus-restarting] Corpus reader on host is restarting", { isError: true });
  assert.equal(noBuildLine.result.passed, false); assert.equal(noBuildLine.result.outcome, "unavailable"); assert.equal(noBuildLine.result.bundle, null);
  const unverified = { message: "Corpus recovery is unverified", canary: noBuildLine.result };
  assert.equal(corpusRestartReport(unverified, noBuildLine.result.refusal), "Corpus recovery is unverified. The check got: [host-corpus-restarting] Corpus reader on host is restarting");
  const connectorDown = await attempt(context, `${STAMP}\n[connector-relay-down] The connector on host is not running. Nothing was sent.`, { isError: true });
  assert.equal(connectorDown.result.passed, true); assert.equal(connectorDown.result.outcome, "passed"); assert.equal(connectorDown.result.bundle, PUBLICATION.bundleName);
  assert.equal(connectorDown.result.refusal, "[connector-relay-down] The connector on host is not running. Nothing was sent.");
  assert.equal(corpusRestartReport({ message: "Corpus server restarted", canary: connectorDown.result }, connectorDown.result.refusal),
    "Corpus server restarted. The check found server-abc1234-20261020T100000000Z.mjs. The check got: [connector-relay-down] The connector on host is not running. Nothing was sent.");
  const listing = await attempt(context, `${STAMP}\n[CORPUS_INCOMPLETE] read refused: _global/private/plan.md`, { isError: true });
  assert.equal(listing.result.passed, true); assert.equal(listing.result.refusal, "[CORPUS_INCOMPLETE]");
  assert.equal(corpusRestartReport({ ...unverified, canary: passed.result }, passed.result.refusal),
    "Corpus recovery is unverified. The check found server-abc1234-20261020T100000000Z.mjs.");
});

void test("R7 a canary compares the started server's build line against the expected bundle even when the reader has another build", options, async context => {
  const newServerOldReader = await attempt(context, `${STAMP}\nreader build: old9999 @ 2026-10-19T10:00:00.000Z\nengine: hybrid`);
  assert.equal(newServerOldReader.result.passed, true);
  assert.equal(newServerOldReader.result.outcome, "passed");
  assert.equal(newServerOldReader.result.bundle, PUBLICATION.bundleName);
  const oldServerNewReader = await attempt(context, "build: old9999 @ 2026-10-19T10:00:00.000Z\nreader build: abc1234 @ 2026-10-20T10:00:00.000Z\nengine: hybrid");
  assert.equal(oldServerNewReader.result.passed, false);
  assert.equal(oldServerNewReader.result.outcome, "identity");
  assert.equal(oldServerNewReader.result.bundle, "server-old9999-20261019T100000000Z.mjs");
});

void test("R8 a child stalled in initialize is cut off at the canary's budget, closed, and its owner stopped before the hook returns (red: the hook never settled)", options, async context => {
  const { run, stops, peer, cwdFile } = await fixture(context, STAMP);
  await writeFile(`${peer}.stall`, "*");
  const clock = gatedClock();
  const running = runCorpusCanary(run({ clock }));
  await until(() => existsSync(cwdFile) && readFileSync(cwdFile, "utf8") !== "");
  const canaryCwd = readFileSync(cwdFile, "utf8");
  clock.open();
  const result = await running;
  assert.equal(result.outcome, "unavailable"); assert.equal(result.passed, false); assert.equal(result.cleanup, "absent");
  assert.deepEqual(stops, ["isolated-2222222222222222"]); assert.equal(existsSync(canaryCwd), false);
});

void test("R8 a first census that never answers refuses at the budget without starting a child (red: the hook waited for ever)", options, async context => {
  const { run, stops, cwdFile } = await fixture(context, STAMP);
  const clock = gatedClock();
  clock.open();
  const result = await runCorpusCanary(run({ clock, census: () => new Promise(() => undefined) }));
  assert.equal(result.outcome, "refused"); assert.deepEqual(stops, []); assert.equal(existsSync(cwdFile), false);
});
