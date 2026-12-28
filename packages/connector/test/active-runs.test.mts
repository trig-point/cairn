import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, normalize } from "node:path";
import test, { type TestContext } from "node:test";
import type { RawAgentSnapshot, RawFeedEvent } from "@cairn/contract/fleet";
import { ActiveRunReader, activeRunDirectory } from "../src/active-runs.ts";

const PANE = "wSB:p1";
const STARTED_AT = "2026-12-17T12:10:04.512Z";
const RUNNER_PID = 41236;
const CEILING_MS = 5_400_000;
const SESSION = "default";

type Setup = Readonly<{
  alivePids?: readonly number[];
  nowMs?: number;
  record?: string;
  /** Records by the herdr session named in their filename; `record` is the reader's own session. */
  records?: Readonly<Record<string, string>>;
  readerSession?: string;
  /** Puts a directory where the reader's record would be. */
  directoryAtRecord?: boolean;
}>;

function recordFileName(session: string): string {
  return `${Buffer.from(session, "utf8").toString("hex")}-${Buffer.from(PANE, "utf8").toString("hex")}.json`;
}

// The record exactly as run-and-notify writes it for a pane (agent-config claude/bin/run-and-notify.mts).
function runnerRecord(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    pid: RUNNER_PID, runId: "3f9a0c1d2e4b5a67", session: SESSION, pane: PANE, label: "web tests", ceilingMs: CEILING_MS,
    startedAt: STARTED_AT, logPath: "web-tests.log", ...overrides,
  });
}

async function listedPane(context: TestContext, setup: Setup): Promise<{ snapshot: RawAgentSnapshot; diagnostics: unknown[] }> {
  const home = await mkdtemp(join(tmpdir(), "cairn-active-runs-"));
  context.after(async () => { await rm(home, { recursive: true, force: true }); });
  const directory = activeRunDirectory({}, home);
  await mkdir(directory, { recursive: true });
  const readerSession = setup.readerSession ?? SESSION;
  const records = { ...setup.records, ...(setup.record === undefined ? {} : { [readerSession]: setup.record }) };
  for (const [session, record] of Object.entries(records)) {
    await writeFile(join(directory, recordFileName(session)), record);
  }
  if (setup.directoryAtRecord === true) await mkdir(join(directory, recordFileName(readerSession)));
  const diagnostics: unknown[] = [];
  const alive = new Set(setup.alivePids ?? [RUNNER_PID]);
  const reader = new ActiveRunReader({
    directory,
    session: readerSession,
    onDiagnostic: (message, error) => diagnostics.push(error ?? message),
    isAlive: (pid) => alive.has(pid),
    now: () => setup.nowMs ?? Date.parse(STARTED_AT) + 60_000,
  });
  const event: RawFeedEvent = { event: "agent.list", agents: [{ terminal_id: "term-a", agent_status: "idle", pane_id: PANE, workspace_id: "wSB" }] };
  const stamped = reader.apply(event);
  assert.equal(stamped.event, "agent.list");
  return { snapshot: stamped.agents[0]!, diagnostics };
}

void test("the run directory on each system, with and without XDG_STATE_HOME", () => {
  for (const home of ["/fixture/mac", "/fixture/linux", "/fixture/windows"]) {
    assert.equal(activeRunDirectory({}, home), normalize(`${home}/.local/state/cairn/run-and-notify`));
    assert.equal(activeRunDirectory({ XDG_STATE_HOME: "/moved/state" }, home), normalize("/moved/state/cairn/run-and-notify"));
  }
});

void test("a live run within its ceiling stamps the pane with its label and start", async (context) => {
  const { snapshot } = await listedPane(context, { record: runnerRecord() });
  assert.deepEqual(snapshot.active_run, { label: "web tests", started_at: STARTED_AT });
});

void test("a run whose runner has died leaves the pane unstamped", async (context) => {
  const { snapshot } = await listedPane(context, { record: runnerRecord(), alivePids: [] });
  assert.equal(snapshot.active_run, undefined);
});

void test("a run past its ceiling leaves the pane unstamped though its runner lives", async (context) => {
  const { snapshot } = await listedPane(context, { record: runnerRecord(), nowMs: Date.parse(STARTED_AT) + CEILING_MS });
  assert.equal(snapshot.active_run, undefined);
});

void test("a pane with no run record is left unstamped without a diagnostic", async (context) => {
  const { snapshot, diagnostics } = await listedPane(context, {});
  assert.equal(snapshot.active_run, undefined);
  assert.deepEqual(diagnostics, []);
});

// The record is another tool's file; treat a bad one as no run and never throw out of the feed.
void test("a malformed, incomplete or mistyped record leaves the pane unstamped", async (context) => {
  for (const record of ["{\"pid\":", runnerRecord({ ceilingMs: undefined }), runnerRecord({ pid: "41236" }), runnerRecord({ pane: "wSB:p2" })]) {
    const { snapshot } = await listedPane(context, { record });
    assert.equal(snapshot.active_run, undefined, record);
  }
});

// Pane ids are per herdr session, so two sessions on one machine can both have a `wSB:p1`.
void test("a reader stamps only the run recorded for its own herdr session", async (context) => {
  const records = {
    default: runnerRecord({ label: "default tests" }),
    ops: runnerRecord({ session: "ops", label: "ops tests" }),
  };
  const defaultReading = await listedPane(context, { records, readerSession: "default" });
  assert.deepEqual(defaultReading.snapshot.active_run, { label: "default tests", started_at: STARTED_AT });
  const opsReading = await listedPane(context, { records, readerSession: "ops" });
  assert.deepEqual(opsReading.snapshot.active_run, { label: "ops tests", started_at: STARTED_AT });
});

void test("a record whose session field disagrees with its filename leaves the pane unstamped", async (context) => {
  const { snapshot } = await listedPane(context, { record: runnerRecord({ session: "ops" }) });
  assert.equal(snapshot.active_run, undefined);
});

void test("a record whose ceiling is outside the runner's own range leaves the pane unstamped", async (context) => {
  for (const ceilingMs of [2_147_483_648, Number.MAX_SAFE_INTEGER]) {
    const { snapshot } = await listedPane(context, { record: runnerRecord({ ceilingMs }) });
    assert.equal(snapshot.active_run, undefined, String(ceilingMs));
  }
});

void test("a record over 16 KiB leaves the pane unstamped without a diagnostic", async (context) => {
  const { snapshot, diagnostics } = await listedPane(context, { record: `${runnerRecord()}${" ".repeat(16 * 1024)}` });
  assert.equal(snapshot.active_run, undefined);
  assert.deepEqual(diagnostics, []);
});

void test("an unreadable record leaves the pane unstamped and reports one diagnostic", async (context) => {
  const { snapshot, diagnostics } = await listedPane(context, { directoryAtRecord: true });
  assert.equal(snapshot.active_run, undefined);
  assert.equal(diagnostics.length, 1);
});
