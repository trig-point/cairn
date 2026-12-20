import assert from "node:assert/strict";
import { setImmediate as nextTurn } from "node:timers/promises";
import test from "node:test";
import type { RunJobAnswer, RunJobScript } from "@cairn/host-service";
import type { LockAttempt } from "../src/backup/run-lock.ts";
import { runWindowsSupervisor, type PipeMessage, type WindowsSupervisorPorts } from "../src/backup/windows-supervisor.ts";

const DEADLINE = 900_000;
const GRACE = 10_000;
const STARTUP = 60_000;
const POLL = 1_000;

type Timer = { delay: number; callback: () => void; cancelled: boolean; fired: boolean };

/** One run lock shared by every supervisor in a test, as `run-lock.db` is shared by every run of a role. */
function sharedLock(events: string[]) {
  let holder: string | undefined;
  return {
    holder: () => holder,
    take(owner: string): Promise<LockAttempt> {
      if (holder !== undefined) {
        events.push(`${owner} lock busy`);
        return Promise.resolve({ kind: "busy" });
      }
      holder = owner;
      events.push(`${owner} take lock`);
      return Promise.resolve({
        kind: "held",
        lock: {
          release: () => {
            events.push(`${owner} release lock`);
            holder = undefined;
          },
        },
      });
    },
  };
}

type FakeScript = { kind: RunJobScript; number: number; answer: (answer: RunJobAnswer) => void; settled: boolean };

/** Drains promise callbacks; the supervisor under test never reads the clock. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 10; turn += 1) await nextTurn();
}

function fakeRun(lock: ReturnType<typeof sharedLock>, events: string[], owner = "run", channelFailure?: string) {
  const timers: Timer[] = [];
  const scripts: FakeScript[] = [];
  let messageListener: (message: PipeMessage) => void = () => undefined;
  let exitLauncher: (code: number | null) => void = () => undefined;
  let closeChannel: () => void = () => undefined;
  let launcherStarted = false;
  const ports: WindowsSupervisorPorts = {
    takeRunLock: () => lock.take(owner),
    startScript: (kind) => {
      const number = scripts.filter((script) => script.kind === kind).length + 1;
      events.push(`${owner} start ${kind} ${String(number)}`);
      let resolve: (answer: RunJobAnswer) => void = () => undefined;
      const finished = new Promise<RunJobAnswer>((settleAnswer) => {
        resolve = settleAnswer;
      });
      const script: FakeScript = {
        kind,
        number,
        settled: false,
        answer: (answer) => {
          if (script.settled) return;
          script.settled = true;
          events.push(`${owner} ${kind} ${String(number)} answers ${answer.kind === "counted" ? `counted ${String(answer.active)}` : answer.kind}`);
          resolve(answer);
        },
      };
      scripts.push(script);
      return {
        finished,
        kill: () => {
          events.push(`${owner} kill ${kind} ${String(number)}`);
          if (!script.settled) {
            script.settled = true;
            resolve({ kind: "failed", failure: { step: kind, message: "killed" } });
          }
        },
      };
    },
    openChannel: () => {
      events.push(`${owner} open channel`);
      let closed = false;
      if (channelFailure !== undefined) return Promise.resolve({ failure: channelFailure });
      return Promise.resolve({
        onMessage: (listener) => {
          messageListener = listener;
        },
        closed: new Promise<void>((settleClosed) => {
          closeChannel = () => {
            if (closed) return;
            closed = true;
            events.push(`${owner} channel closed`);
            settleClosed();
          };
        }),
        close: () => {
          events.push(`${owner} close channel`);
        },
      });
    },
    startLauncher: () => {
      launcherStarted = true;
      events.push(`${owner} start launcher`);
      return {
        exited: new Promise<number | null>((settleExit) => {
          exitLauncher = (code) => {
            events.push(`${owner} launcher exited ${String(code)}`);
            settleExit(code);
          };
        }),
        kill: () => events.push(`${owner} kill launcher`),
      };
    },
    recordTimedOut: (miss) => {
      events.push(`${owner} record ${miss}`);
      return Promise.resolve();
    },
    scheduleAfter: (delay, callback) => {
      const timer: Timer = { delay, callback, cancelled: false, fired: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    deadlineMilliseconds: DEADLINE,
    graceMilliseconds: GRACE,
    startupCeilingMilliseconds: STARTUP,
    pollMilliseconds: POLL,
    print: (line) => events.push(`${owner} print ${line}`),
  };
  let exitCode: number | undefined;
  const done = runWindowsSupervisor(ports).then((code) => {
    exitCode = code;
    events.push(`${owner} exit ${String(code)}`);
    return code;
  });
  const script = (kind: RunJobScript, number: number): FakeScript =>
    scripts.find((candidate) => candidate.kind === kind && candidate.number === number) ?? assert.fail(`no ${kind} script ${String(number)}; events: ${events.join(" | ")}`);
  return {
    done,
    exitCode: () => exitCode,
    timers,
    launcherStarted: () => launcherStarted,
    script,
    scriptCount: (kind: RunJobScript) => scripts.filter((candidate) => candidate.kind === kind).length,
    fire: async (delay: number) => {
      for (const timer of timers.filter((candidate) => candidate.delay === delay && !candidate.cancelled && !candidate.fired)) {
        timer.fired = true;
        timer.callback();
      }
      await settle();
    },
    send: async (message: PipeMessage) => {
      messageListener(message);
      await settle();
    },
    launcherExits: async (code: number | null) => {
      exitLauncher(code);
      await settle();
    },
    channelCloses: async () => {
      closeChannel();
      await settle();
    },
    answer: async (kind: RunJobScript, number: number, answer: RunJobAnswer) => {
      script(kind, number).answer(answer);
      await settle();
    },
  };
}

/** Starts a run up to a launched worker that has said hello. */
async function startedRun(events: string[], lock = sharedLock(events), owner = "run") {
  const run = fakeRun(lock, events, owner);
  await settle();
  await run.answer("create", 1, { kind: "created" });
  await run.send({ kind: "hello" });
  return run;
}

/** A second run started now reads `already-running` and starts nothing; the lock's own line goes to the shared log. */
async function competingRunIsRefused(lock: ReturnType<typeof sharedLock>): Promise<void> {
  const own: string[] = [];
  const competitor = fakeRun(lock, own, "second");
  await settle();
  assert.equal(await competitor.done, 1);
  assert.deepEqual(own, ["second print already-running", "second exit 1"]);
}

const EMPTY: RunJobAnswer = { kind: "empty" };
const counted = (active: number): RunJobAnswer => ({ kind: "counted", active });

void test("normal completion: the lock is released only after a count started after the launcher's exit reads the job empty and the channel has closed", async () => {
  const events: string[] = [];
  const run = await startedRun(events);
  await run.send({ kind: "step", step: "push" });
  await run.send({ kind: "completed", code: 0 });
  await run.launcherExits(0);
  await run.answer("count", 1, counted(0));
  assert.equal(run.exitCode(), undefined, "no exit before the channel has closed");
  await run.channelCloses();

  assert.equal(await run.done, 0);
  assert.deepEqual(events, [
    "run take lock",
    "run start create 1",
    "run create 1 answers created",
    "run open channel",
    "run start launcher",
    "run launcher exited 0",
    "run start count 1",
    "run count 1 answers counted 0",
    "run close channel",
    "run channel closed",
    "run release lock",
    "run exit 0",
  ]);
  assert.ok(run.timers.every((timer) => timer.cancelled || timer.fired), "no timer is left armed");
});

void test("exit 0 without the worker's completed message is a failure: kill-on-close also exits 0", async () => {
  const events: string[] = [];
  const run = await startedRun(events);
  await run.launcherExits(0);
  await run.answer("count", 1, counted(0));
  await run.channelCloses();

  assert.equal(await run.done, 1);
  assert.ok(events.includes("run print worker-unconfirmed the worker exited 0 without reporting completion, so the run is not counted as done"));
});

void test("a worker that fails returns its own code once the job is empty", async () => {
  const events: string[] = [];
  const run = await startedRun(events);
  await run.send({ kind: "completed", code: 1 });
  await run.launcherExits(1);
  await run.answer("count", 1, counted(0));
  await run.channelCloses();

  assert.equal(await run.done, 1);
  assert.ok(!events.some((event) => event.includes("record")), "a failed run is not a timeout");
});

void test("A5.1: a detached descendant that outlives the worker keeps the lock and the deadline, and the run completes normally when it exits", async () => {
  const events: string[] = [];
  const lock = sharedLock(events);
  const run = await startedRun(events, lock);
  await run.send({ kind: "completed", code: 0 });
  await run.launcherExits(0);
  await run.answer("count", 1, counted(1));
  await competingRunIsRefused(lock);
  await run.fire(POLL);
  await run.answer("count", 2, counted(1));
  await competingRunIsRefused(lock);
  await run.fire(POLL);
  await run.answer("count", 3, counted(0));
  await run.channelCloses();

  assert.equal(await run.done, 0);
  const deadline = run.timers.find((timer) => timer.delay === DEADLINE);
  assert.equal(deadline?.fired, false);
  assert.equal(deadline?.cancelled, true, "the deadline stayed armed until the release");
  assert.ok(!events.some((event) => event.includes("terminate") || event.includes("record")));
});

void test("A2.3: the deadline fires, then the worker's exit from the termination arrives before empty: no release, no completion, timed-out", async () => {
  const events: string[] = [];
  const lock = sharedLock(events);
  const run = await startedRun(events, lock);
  await run.send({ kind: "step", step: "store corpus-write-lock.db" });
  await run.fire(DEADLINE);
  await run.launcherExits(0x4341);
  await run.answer("terminate", 1, EMPTY);
  assert.equal(lock.holder(), "run", "the early terminate's empty, started before the launcher's exit, releases nothing");
  await competingRunIsRefused(lock);
  await run.answer("terminate", 2, EMPTY);

  assert.equal(await run.done, 1);
  assert.equal(run.scriptCount("count"), 0, "the launcher's exit during termination starts no completion");
  assert.deepEqual(events.slice(events.indexOf("run launcher exited 17217")), [
    "run launcher exited 17217",
    "run start terminate 2",
    "run terminate 1 answers empty",
    "second lock busy",
    "run terminate 2 answers empty",
    "run close channel",
    "run record timed-out store corpus-write-lock.db",
    "run release lock",
    "run exit 1",
  ]);
  assert.deepEqual(events.slice(events.indexOf("run start launcher") + 1, events.indexOf("run start launcher") + 3), ["run start terminate 1", "run kill launcher"]);
});

void test("A2.3: the deadline fires while a count is pending, and that count's later 0 is ignored", async () => {
  const events: string[] = [];
  const run = await startedRun(events);
  await run.send({ kind: "completed", code: 0 });
  await run.launcherExits(0);
  await run.fire(DEADLINE);
  await run.answer("count", 1, counted(0));
  assert.equal(run.exitCode(), undefined, "a count answered after termination began releases nothing");
  await run.answer("terminate", 1, EMPTY);

  assert.equal(await run.done, 1);
  assert.ok(events.includes("run record timed-out before the first step"));
  assert.ok(!events.includes("run launcher kill"), "the launcher had already exited");
});

void test("A2.3: a git-budget escalate ends the run as timed-out at its step", async () => {
  const events: string[] = [];
  const run = await startedRun(events);
  await run.send({ kind: "step", step: "fetch" });
  await run.send({ kind: "escalate", step: "push" });
  await run.answer("terminate", 1, EMPTY);
  await run.launcherExits(0x4341);
  await run.answer("terminate", 2, EMPTY);

  assert.equal(await run.done, 1);
  assert.ok(events.includes("run record timed-out push"));
});

for (const stall of ["the launcher stalls before joining"] as const) {
  void test(`A1.9: ${stall}: the startup ceiling ends it, and the lock is released only after the launcher's exit and a fresh empty`, async () => {
    const events: string[] = [];
    const lock = sharedLock(events);
    const run = fakeRun(lock, events);
    await settle();
    await run.answer("create", 1, { kind: "created" });
    await run.fire(STARTUP);
    assert.deepEqual(events.slice(-2), ["run start terminate 1", "run kill launcher"]);
    // Before joining, the early terminate finds the job empty; after, it ends the launcher and node.
    await run.answer("terminate", 1, EMPTY);
    await competingRunIsRefused(lock);
    await run.launcherExits(stall === "the launcher stalls before joining" ? 1 : 0x4341);
    await competingRunIsRefused(lock);
    await run.answer("terminate", 2, EMPTY);

    assert.equal(await run.done, 1);
    assert.ok(events.includes("run record startup-timed-out"));
    assert.equal(events.indexOf("run release lock"), events.length - 2);
    assert.equal(lock.holder(), undefined);
  });
}

void test("A6.4: an empty reported while the launcher is still outside the job, before its late join and exit, is never used to release", async () => {
  const events: string[] = [];
  const lock = sharedLock(events);
  const run = fakeRun(lock, events);
  await settle();
  await run.answer("create", 1, { kind: "created" });
  await run.fire(STARTUP);
  await run.answer("terminate", 1, EMPTY);
  // The launcher now joins late and starts node; nothing the supervisor sees changes until its exit.
  await run.send({ kind: "hello" });
  await competingRunIsRefused(lock);
  assert.equal(run.scriptCount("terminate"), 1, "no drain before the launcher's exit");
  await run.launcherExits(1);
  await competingRunIsRefused(lock);
  await run.answer("terminate", 2, EMPTY);

  assert.equal(await run.done, 1);
  assert.ok(events.indexOf("run release lock") > events.indexOf("run terminate 2 answers empty"));
});

void test("W14: a terminate script that fails is retried after the poll, and the lock stays held meanwhile", async () => {
  const events: string[] = [];
  const lock = sharedLock(events);
  const run = await startedRun(events, lock);
  await run.fire(DEADLINE);
  await run.answer("terminate", 1, EMPTY);
  await run.launcherExits(0x4341);
  await run.answer("terminate", 2, { kind: "failed", failure: { step: "terminate", message: "job does not exist" } });
  await competingRunIsRefused(lock);
  await run.fire(POLL);
  await run.answer("terminate", 3, EMPTY);

  assert.equal(await run.done, 1);
});

void test("W14: a count that stalls counts as members present, and the next count decides", async () => {
  const events: string[] = [];
  const lock = sharedLock(events);
  const run = await startedRun(events, lock);
  await run.send({ kind: "completed", code: 0 });
  await run.launcherExits(0);
  await run.fire(GRACE);
  assert.ok(events.includes("run kill count 1"));
  await competingRunIsRefused(lock);
  await run.fire(POLL);
  await run.answer("count", 2, counted(0));
  await run.channelCloses();

  assert.equal(await run.done, 0);
});

void test("W14: a create that fails starts nothing and releases the lock after the script's exit", async () => {
  const events: string[] = [];
  const run = fakeRun(sharedLock(events), events);
  await settle();
  await run.answer("create", 1, { kind: "failed", failure: { step: "create", message: "create job failed: Access is denied. (5)" } });

  assert.equal(await run.done, 1);
  assert.equal(run.launcherStarted(), false);
  assert.deepEqual(events, [
    "run take lock",
    "run start create 1",
    "run create 1 answers failed",
    "run print run-job-failed create create job failed: Access is denied. (5)",
    "run release lock",
    "run exit 1",
  ]);
});

void test("A3.3: a later run is refused only while the earlier run's supervisor holds the lock, whatever survives of the earlier run's job", async () => {
  const events: string[] = [];
  const lock = sharedLock(events);
  const first = await startedRun(events, lock, "first");
  await competingRunIsRefused(lock);
  await first.send({ kind: "completed", code: 0 });
  await first.launcherExits(0);
  await first.answer("count", 1, counted(0));
  await first.channelCloses();
  assert.equal(await first.done, 0);

  const next = await startedRun(events, lock, "next");
  assert.equal(lock.holder(), "next", "nothing of the first run's job delays the next run's admission");
  await next.send({ kind: "completed", code: 0 });
  await next.launcherExits(0);
  await next.answer("count", 1, counted(0));
  await next.channelCloses();
  assert.equal(await next.done, 0);
});
