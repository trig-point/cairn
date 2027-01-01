import assert from "node:assert/strict";
import "../../../test-support/isolated-home.mts";
import "../../../test-support/require-isolated-home.mts";
import filesystem from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import type { RetryClock } from "@cairn/contract/connect-retry";
import { nodeConfigWriteOperations } from "@cairn/contract/config-writer";
import { openProgramRun, PROGRAM_RUN_SEEN_EVERY_MILLISECONDS, programRunSeenAt, readProgramRun, resolveProgramRunPath, saveProgramRun, type ProgramRun } from "@cairn/contract/program-run";
import { continueProgramRun, whileShowingAlive, type ProgramStep } from "../src/program-run.ts";
import { HOST_SERVICE_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { moveTestClock } from "./support/move-test-clock.mts";

const RUN = "role-move";
/** Gives no second sign of life, and holds no timer for a program that a test cuts. */
const quietClock: RetryClock = { now: () => 0, wait: (_, signal) => new Promise((resolve) => { if (signal.aborted) resolve(); else signal.addEventListener("abort", () => { resolve(); }, { once: true }); }) };
/** A cut that no run reaches. */
const NEVER = -1;
const STEPS = ["let-old-start", "open", "stop-old", "copy", "started", "start-new"] as const;
type Name = typeof STEPS[number];
/** How a step misbehaves, each time or only the first time. */
type Fault = Readonly<{ step: Name; at: "before" | "after" | "undo"; once?: true }>;

async function home(context: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-program-run-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  return { HOME: root };
}

/** Two made-up machines and who may start; the host's record is `allowed`. It outlives every cut, as a disk does. */
class Fleet {
  allowed: "old" | "none" | "new" = "old";
  readonly running = new Set<"old" | "new">(["old"]);
  copied = false;
  /** Checked after the run: the engine catches whatever a step throws. */
  readonly violations: string[] = [];
  wasCut = false;
  #cut: number;
  readonly #fault: Fault | undefined;
  #failed = false;
  #reached: () => void = () => undefined;
  reached = new Promise<void>((resolve) => { this.#reached = resolve; });
  points = 0;

  /** The program stops for good at its cut-th point. */
  constructor(cut: number, fault?: Fault) {
    this.#cut = cut;
    this.#fault = fault;
  }

  async point(): Promise<void> {
    if (this.points++ !== this.#cut) return;
    this.wasCut = true;
    this.#reached();
    await new Promise<never>(() => undefined);
  }
  #start(machine: "old" | "new"): void {
    if (this.allowed !== machine) this.violations.push(`${machine} started without permission`);
    this.running.add(machine);
    if (this.running.size > 1) this.violations.push("both machines run");
  }
  #fails(step: Name, at: Fault["at"]): void {
    if (this.#fault?.step !== step || this.#fault.at !== at || (this.#fault.once === true && this.#failed)) return;
    this.#failed = true;
    throw new Error(`${step} failed`);
  }
  steps(): ProgramStep[] {
    const effects: Record<Name, Readonly<{ isDone: () => boolean; run: () => void; undo: () => void; noWayBack?: true }>> = {
      "let-old-start": { isDone: () => true, run: () => undefined, undo: () => { this.#start("old"); } },
      open: { isDone: () => this.allowed !== "old", run: () => { this.allowed = "none"; }, undo: () => { this.allowed = "old"; } },
      "stop-old": { isDone: () => !this.running.has("old"), run: () => { this.running.delete("old"); }, undo: () => undefined },
      copy: { isDone: () => this.copied, run: () => { this.copied = true; }, undo: () => { this.copied = false; } },
      started: { isDone: () => this.allowed === "new", run: () => { this.allowed = "new"; }, undo: () => { if (this.allowed === "new") this.violations.push("started was undone"); }, noWayBack: true },
      "start-new": { isDone: () => this.running.has("new"), run: () => { this.#start("new"); }, undo: () => { this.violations.push("start-new was undone"); } },
    };
    return STEPS.map((name) => {
      const { isDone, run, undo, noWayBack } = effects[name];
      return { name, ...(noWayBack === undefined ? {} : { noWayBack }),
        isDone: async () => { await this.point(); return isDone(); },
        run: async () => { await this.point(); this.#fails(name, "before"); run(); await this.point(); this.#fails(name, "after"); },
        undo: async () => { await this.point(); this.#fails(name, "undo"); undo(); await this.point(); } };
    });
  }
  /** The journal's writes, with a cut before and after each. */
  operations() {
    return { ...nodeConfigWriteOperations, commitReplacing: async (from: string, to: string) => {
      await this.point();
      await nodeConfigWriteOperations.commitReplacing(from, to);
      await this.point();
    } };
  }
}

const journal = async (environment: { HOME: string }): Promise<ProgramRun> => {
  const reading = await readProgramRun(RUN, environment);
  assert.equal(reading.kind, "run");
  return (reading as { run: ProgramRun }).run;
};

/** Starts the program again after a cut or an "again", as its service does. */
async function toTheEnd(fleet: Fleet, environment: { HOME: string }): Promise<string> {
  for (let start = 0; start < 5; start += 1) {
    const program = continueProgramRun({ run: RUN, steps: fleet.steps(), environment, operations: fleet.operations(), clock: quietClock });
    const result = await Promise.race([program, fleet.reached.then(() => "cut")]);
    if (result === "cut") fleet.reached = new Promise(() => undefined);
    if (result === "completed" || result === "went-back") return result;
  }
  return "never ended";
}

const cases: ReadonlyArray<Readonly<{ name: string; fault?: Fault; end: "completed" | "went-back"; reason?: string }>> = [
  { name: "nothing fails", end: "completed" },
  { name: "open fails after it worked", fault: { step: "open", at: "after" }, end: "went-back", reason: "open failed" },
  { name: "copy fails", fault: { step: "copy", at: "before" }, end: "went-back", reason: "copy failed" },
  { name: "started fails before it worked", fault: { step: "started", at: "before" }, end: "went-back", reason: "started failed" },
  { name: "started fails after it worked", fault: { step: "started", at: "after" }, end: "completed" },
  { name: "the new machine fails once", fault: { step: "start-new", at: "before", once: true }, end: "completed" },
];

for (const { name, fault, end, reason } of cases) {
  void test(`cut at any point, a run ends moved or back, and one machine runs: ${name}`, async (context) => {
    const runWithCut = async (cut: number): Promise<number> => {
      const environment = await home(context);
      await openProgramRun({ run: RUN, id: "host-2", steps: STEPS }, environment);
      const fleet = new Fleet(cut, fault);
      const result = await toTheEnd(fleet, environment);
      const at = `cut ${String(cut)}`;
      assert.deepEqual(fleet.violations, [], at);
      assert.equal(fleet.wasCut, cut !== NEVER, at);
      // A cut can fall between a step that worked and its failure; the next start then finds the step done and goes on.
      if (cut === NEVER || fault?.at !== "after") assert.equal(result, end, at);
      const moved = result === "completed";
      assert.ok(moved || result === "went-back", `${at}: ${result}`);
      assert.deepEqual({ running: [...fleet.running], allowed: fleet.allowed, copied: fleet.copied },
        moved ? { running: ["new"], allowed: "new", copied: true } : { running: ["old"], allowed: "old", copied: false }, at);
      const saved = await journal(environment);
      assert.equal(saved.end, result, at);
      if (cut === NEVER) assert.equal(saved.reason, reason ?? null);
      // Once the journal says why the run turned back, it must not end moved.
      if (moved) assert.equal(saved.reason, null, at);
      return fleet.points;
    };
    const points = await runWithCut(NEVER);
    assert.ok(points > 20, `only ${String(points)} points`);
    await Promise.all(Array.from({ length: points }, (_, cut) => runWithCut(cut)));
  });
}

void test("a failed undo and a failure after the point of no return keep the run open with its reason until a later start works", async (context) => {
  for (const [fault, direction] of [[{ step: "stop-old", at: "undo", once: true }, "back"], [{ step: "start-new", at: "before", once: true }, "forward"]] as const) {
    const environment = await home(context);
    await openProgramRun({ run: RUN, id: "host-2", steps: STEPS }, environment);
    const fleet = new Fleet(NEVER, fault);
    const steps = fleet.steps().map((step) => direction === "back" && step.name === "copy" ? { ...step, run: () => Promise.reject(new Error("disk full")) } : step);
    const start = () => continueProgramRun({ run: RUN, steps, environment });
    assert.equal(await start(), "again");
    const open = await journal(environment);
    assert.partialDeepStrictEqual(open, { direction, end: null, reason: direction === "back" ? "disk full" : null });
    assert.equal(open.steps.find(({ name }) => name === fault.step)?.reason, `${fault.step} failed`);
    assert.equal(await start(), direction === "back" ? "went-back" : "completed");
    assert.equal((await journal(environment)).steps.find(({ name }) => name === fault.step)?.reason, null);
  }
});

void test("when it can't tell whether the point of no return was passed, the run neither goes back nor on", async (context) => {
  const environment = await home(context);
  await openProgramRun({ run: RUN, id: "host-2", steps: ["copy", "started"] }, environment);
  let readable = false;
  let allowed = false;
  let runs = 0;
  const unread = () => readable ? Promise.resolve(allowed) : Promise.reject(new Error("host not reached"));
  const steps: ProgramStep[] = [
    { name: "copy", isDone: () => Promise.resolve(true), run: () => assert.fail("copied twice"), undo: () => assert.fail("went back") },
    { name: "started", noWayBack: true, isDone: unread, run: () => { runs += 1; allowed = true; return Promise.resolve(); }, undo: () => assert.fail("went back") },
  ];
  assert.equal(await continueProgramRun({ run: RUN, steps, environment }), "again");
  assert.partialDeepStrictEqual(await journal(environment), { direction: "forward", end: null });
  assert.partialDeepStrictEqual((await journal(environment)).steps[1], { state: "begun", reason: "host not reached" });
  assert.equal(runs, 0);
  readable = true;
  assert.equal(await continueProgramRun({ run: RUN, steps, environment }), "completed");
});

void test("before the point of no return, a step without effect or a failed question goes back, and an undo comes without its run", async (context) => {
  for (const [isDone, runs, reason] of [
    [() => Promise.resolve(false), 1, "copy had no effect."],
    [() => Promise.reject(new Error("disk not reached")), 0, "disk not reached"],
  ] as const) {
    const environment = await home(context);
    await openProgramRun({ run: RUN, id: "host-2", steps: ["copy"] }, environment);
    const called = { run: 0, undo: 0 };
    const steps: ProgramStep[] = [{ name: "copy", isDone, run: () => { called.run += 1; return Promise.resolve(); }, undo: () => { called.undo += 1; return Promise.resolve(); } }];
    assert.equal(await continueProgramRun({ run: RUN, steps, environment }), "went-back");
    assert.deepEqual({ called, reason: (await journal(environment)).reason }, { called: { run: runs, undo: 1 }, reason });
  }
});

void test("a short move writes only its initial signs of life", async (context) => {
  const environment = await home(context);
  await openProgramRun({ run: RUN, id: "host-2", steps: ["copy"] }, environment);
  const path = resolveProgramRunPath(RUN, environment);
  const original = filesystem.promises.utimes;
  let signs = 0;
  Object.assign(filesystem.promises, { utimes: async (...args: Parameters<typeof original>) => {
    if (args[0] === path) signs += 1;
    return original(...args);
  } });
  syncBuiltinESMExports();
  try {
    await whileShowingAlive({ run: RUN, environment, clock: moveTestClock }, async () => {
      for (let attempt = 0; attempt < 20; attempt += 1) await readFile(path);
    });
    assert.equal(signs, 2);
    await moveTestClock.wait(PROGRAM_RUN_SEEN_EVERY_MILLISECONDS - 1, new AbortController().signal);
    await moveTestClock.wait(PROGRAM_RUN_SEEN_EVERY_MILLISECONDS, AbortSignal.abort());
  } finally {
    Object.assign(filesystem.promises, { utimes: original });
    syncBuiltinESMExports();
  }
});

void test("a program shows that it is alive at its start and every 10 seconds, in a step and on the way back, and stops with its work",
  { timeout: HOST_SERVICE_TEST_HANG_CEILING_MS }, async (context) => {
  const environment = await home(context);
  const opened = await openProgramRun({ run: RUN, id: "host-2", steps: ["copy"] }, environment);
  // Already begun, so the start itself writes no journal and only the sign can renew the time stamp.
  await saveProgramRun({ ...opened, steps: [{ ...opened.steps[0]!, state: "begun", at: opened.startedAt }] }, environment);
  const path = resolveProgramRunPath(RUN, environment);
  const old = new Date("2020-01-01T00:00:00.000Z");
  const waits: Array<Readonly<{ milliseconds: number; signal: AbortSignal; end: () => void }>> = [];
  let waited: () => void = () => undefined;
  const clock: RetryClock = { now: () => 0, wait: (milliseconds, signal) => new Promise((resolve) => {
    waits.push({ milliseconds, signal, end: resolve });
    signal.addEventListener("abort", () => { resolve(); }, { once: true });
    waited();
  }) };
  const nextWait = async (count: number) => { while (waits.length < count) await new Promise<void>((resolve) => { waited = resolve; }); };
  const signs: boolean[] = [];
  /** The work goes on only after the program's next sign, which must have renewed an old time stamp. */
  const work = async () => {
    const count = waits.length;
    await utimes(path, old, old);
    waits.at(-1)!.end();
    await nextWait(count + 1);
    signs.push(await programRunSeenAt(RUN, environment) !== old.getTime());
  };
  await utimes(path, old, old);
  const steps: ProgramStep[] = [{ name: "copy", isDone: async () => { await nextWait(1); signs.push(await programRunSeenAt(RUN, environment) !== old.getTime()); return false; }, run: async () => { await work(); throw new Error("disk full"); }, undo: work }];
  const reports: AbortSignal[] = [];
  const reportAlive = (signal: AbortSignal) => new Promise<void>(resolve => {
    reports.push(signal);
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
  assert.equal(await continueProgramRun({ run: RUN, steps, environment, clock, reportAlive }), "went-back");
  assert.equal(reports.length, 1);
  assert.equal(reports[0]?.aborted, true);
  assert.deepEqual(signs, [true, true, true]);
  assert.ok(waits.every(({ milliseconds, signal }) => milliseconds === PROGRAM_RUN_SEEN_EVERY_MILLISECONDS && signal.aborted));
});

void test("no step runs on a journal that a power cut could take away, not even at the next start", async (context) => {
  const environment = await home(context);
  await openProgramRun({ run: RUN, id: "host-2", steps: ["copy"] }, environment);
  let copies = 0;
  const steps: ProgramStep[] = [{ name: "copy", isDone: () => Promise.resolve(copies > 0), run: () => { copies += 1; return Promise.resolve(); }, undo: () => assert.fail("went back") }];
  const failing = { ...nodeConfigWriteOperations, flushFolder: () => Promise.reject(new Error("input/output error")) };
  await assert.rejects(continueProgramRun({ run: RUN, steps, environment, operations: failing }), { outcome: "unconfirmed" });
  await assert.rejects(continueProgramRun({ run: RUN, steps, environment, operations: failing }), { outcome: "unconfirmed" });
  assert.equal(copies, 0);
  assert.equal(await continueProgramRun({ run: RUN, steps, environment }), "completed");
});

void test("without a journal it can read, save or recognise, the program touches no step", async (context) => {
  const untouched: ProgramStep = { name: "copy", isDone: () => assert.fail("asked"), run: () => assert.fail("ran"), undo: () => assert.fail("undone") };
  const environment = await home(context);
  const start = (steps = [untouched], operations = nodeConfigWriteOperations) => continueProgramRun({ run: RUN, steps, environment, operations });
  await assert.rejects(start(), { message: "No role-move run was started." });
  await openProgramRun({ run: RUN, id: "host-2", steps: ["copy"] }, environment);
  await assert.rejects(start([{ ...untouched, name: "copy-all" }]), { message: "host-2 was started with other steps: copy." });
  await assert.rejects(start([untouched], { ...nodeConfigWriteOperations, writeNewFile: () => Promise.reject(new Error("no space left on device")) }), { message: "no space left on device" });
  const path = resolveProgramRunPath(RUN, environment);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, "{", { mode: 0o600 });
  await assert.rejects(start(), (error: Error) => error.message.startsWith(`Can't read ${path}: `));
});

void test("each step and each undo stands in the journal before it starts and after it ended", async (context) => {
  const environment = await home(context);
  await openProgramRun({ run: RUN, id: "host-2", steps: ["stop-old", "copy"] }, environment);
  const seen: string[] = [];
  const look = async (doing: string) => { seen.push(`${doing}: ${(await journal(environment)).steps.map(({ state }) => state).join(", ")}`); };
  const step = (name: string, run: () => Promise<void>): ProgramStep => {
    let done = false;
    return { name, isDone: () => Promise.resolve(done), run: async () => { await look(`run ${name}`); await run(); done = true; }, undo: () => look(`undo ${name}`) };
  };
  const steps = [step("stop-old", () => Promise.resolve()), step("copy", () => Promise.reject(new Error("disk full")))];
  assert.equal(await continueProgramRun({ run: RUN, steps, environment }), "went-back");
  await look("end");
  assert.deepEqual(seen, ["run stop-old: begun, waiting", "run copy: finished, begun", "undo copy: finished, undoing", "undo stop-old: undoing, undone", "end: undone, undone"]);
});
