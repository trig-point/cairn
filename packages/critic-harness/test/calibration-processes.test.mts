import assert from "node:assert/strict";
import test from "node:test";
import { inspectReviewProcess, observeCalibrationProcesses, paidLaunchRetainReason, parseLinuxProcessStat, retryIncompleteCensus,
  reviewProcessCensus, type CalibrationLaunch } from "../src/review-admission/calibration-processes.ts";
import type { ProcessRow } from "../src/review-admission/process-ownership.ts";
import { reviewProcessBaseline } from "../src/seat-process-ownership.ts";

const SEAT_PID = 2_000_000;
const launcher: ProcessRow = { pid: process.pid, birth: "owner", parent: "init", parentPid: 1, group: 1, session: 1, live: true };
const leader: ProcessRow = { pid: SEAT_PID, birth: "seat", parent: launcher.birth, parentPid: process.pid,
  group: SEAT_PID, session: SEAT_PID, live: true };
const stranger: ProcessRow = { pid: SEAT_PID + 1, birth: "stranger", parent: "", parentPid: 1, group: SEAT_PID + 1,
  session: SEAT_PID + 1, live: true };

/** A seat whose every look reads the next pair of samples, each given without the launcher. */
function seatLooks(...looks: [ProcessRow[], ProcessRow[]][]) {
  const scans = [[], [], ...looks.flat()].map(rows => [launcher, ...rows]);
  return reviewProcessBaseline(phase => reviewProcessCensus(phase, () => scans.shift()!), () => leader)(SEAT_PID).inspect;
}

void test("a group member that appears or vanishes between the samples leaves the look incomplete", () => {
  const member = { ...stranger, group: SEAT_PID };
  const look = seatLooks([[], [member]], [[member], []], [[], []]);
  assert.equal(look().complete, false);
  assert.equal(look().complete, false);
  assert.equal(look().complete, true);
});

void test("a session member seen once still owns the own-session child found on the next look", () => {
  const member = { ...stranger, session: SEAT_PID };
  const child = { ...stranger, pid: SEAT_PID + 2, birth: "child", parent: member.birth };
  const look = seatLooks([[member], []], [[child], [child]]);
  assert.equal(look().complete, false);
  assert.deepEqual(look().live, [child]);
});

void test("an adopted Linux process in the seat's session with another group holds the proof", () => {
  const adopted = { ...stranger, parent: "init", session: SEAT_PID };
  assert.deepEqual(seatLooks([[adopted], [adopted]])().live, [adopted]);
});

void test("a reused seat PID is not counted, and nor is its new group", () => {
  const reused = { ...leader, birth: "reused", parent: "" };
  const newcomer = { ...stranger, group: SEAT_PID, session: SEAT_PID };
  const look = seatLooks([[reused, newcomer], [reused]]);
  assert.deepEqual(look(), { complete: true, live: [] });
  // The newcomer can end between the two samples, leaving its helper in the number it held.
  for (const [before, after] of [[[reused, newcomer], [newcomer]], [[newcomer], [reused, newcomer]]] as const) {
    assert.deepEqual(seatLooks([[...before], [...after]])(), { complete: true, live: [] });
  }
});

void test("an unrelated tree with its own session and a dead starter does not hold either proof", () => {
  const child = { ...stranger, pid: SEAT_PID + 2, birth: "child", parent: stranger.birth };
  assert.deepEqual(seatLooks([[stranger], [stranger, child]])(), { complete: true, live: [] });
});

void test("paid recovery is not held by an unrelated tree with its own session and a dead starter",
  { skip: process.platform !== "darwin" && process.platform !== "linux" }, () => {
    const successor = inspectReviewProcess(process.pid)!;
    const pid = 2 ** 31 - 2;
    const birth = process.platform === "darwin" ? "darwin:18446744073709551615" : `linux:${pid}:18446744073709551615`;
    const scans = [[successor, stranger], [successor, stranger, { ...stranger, pid: SEAT_PID + 2, birth: "child", parent: stranger.birth }]];
    let read = 0;
    assert.equal(paidLaunchRetainReason([{ pid, birth }], () => 1_000, () => scans[read++ % 2]!), undefined);
    const taken = { ...stranger, pid, birth: "taken", group: pid, session: pid };
    const helper = { ...stranger, group: pid, session: pid };
    for (const [before, after] of [[[taken, helper], [helper]], [[helper], [taken, helper]]] as const) {
      let sample = 0;
      assert.equal(paidLaunchRetainReason([{ pid, birth }], () => 1_000, () => [successor, ...sample++ % 2 ? after : before]), undefined);
    }
  });

void test("ignores unrelated census churn and refuses a changing seat descendant", () => {
  const init = { pid: 1, birth: "init", parent: "", parentPid: 0, group: 1, session: 1, live: true };
  const owner = { ...init, pid: process.pid, birth: "owner", parent: init.birth, parentPid: init.pid };
  const seatPid = owner.pid + 1;
  const seat = { ...owner, pid: seatPid, birth: "seat", parent: owner.birth, parentPid: owner.pid, group: seatPid, session: seatPid };
  const unrelated = { ...init, pid: seatPid + 1, birth: "unrelated", foreign: true };
  const worker = { ...unrelated, pid: seatPid + 2, birth: "worker", parent: seat.birth, parentPid: seat.pid };
  const rows = [init, owner];
  const flood = Array.from({ length: 256 }, (_, index) => ({ ...unrelated, pid: seatPid + 3 + index, birth: `unrelated:${index}` }));
  const incomplete = [...rows, ...flood, undefined];
  const scans = [rows, rows, incomplete, rows, [...rows, ...flood], rows, [...rows, worker], rows,
    incomplete, rows, incomplete, rows, incomplete, rows, incomplete, rows, rows, rows];
  const ownership = reviewProcessBaseline(phase => reviewProcessCensus(phase, () => scans.shift()!), () => seat)(seat.pid);
  assert.equal(retryIncompleteCensus(ownership.inspect, Infinity).complete, true);
  assert.equal(ownership.inspect().complete, false);
  assert.throws(() => retryIncompleteCensus(ownership.inspect, Infinity), /census incomplete/);
  assert.throws(() => retryIncompleteCensus(ownership.inspect, 0), /census incomplete/);
  assert.equal(scans.length, 2);
});

void test("uses Mac snapshot ancestry to exclude unrelated churn", { skip: process.platform !== "darwin" }, () => {
  const owner = { pid: process.pid, birth: "darwin:10", parent: "darwin:1", group: 10, session: 10, live: true };
  const seat = { ...owner, pid: 11, birth: "darwin:11", parent: owner.birth, parentPid: owner.pid, group: 11, session: 11 };
  const unrelated = { ...owner, pid: 12, birth: "darwin:12", parent: owner.birth };
  const changing = { ...unrelated, pid: 13, birth: "darwin:13", parent: unrelated.birth };
  const transient = { ...changing, pid: 14, birth: "table:14", parent: changing.birth, group: 14, session: 14, vanished: true };
  const worker = { ...changing, parent: seat.birth, group: seat.group };
  const rows = [owner, unrelated];
  const afterParentExit = [owner, { ...changing, group: 13, session: 13 }];
  const scans = [rows, rows, [...rows, changing, transient], rows,
    [...rows, worker, transient], rows, rows, [...rows, { ...worker, live: false }], [...rows, undefined], rows,
    afterParentExit, afterParentExit];
  const ownership = reviewProcessBaseline(phase => reviewProcessCensus(phase, () => scans.shift()!), () => seat)(seat.pid);
  assert.equal(ownership.inspect().complete, true);
  assert.equal(ownership.inspect().complete, false);
  assert.equal(ownership.inspect().complete, false);
  assert.throws(() => ownership.inspect(), /census incomplete/);
  assert.equal(ownership.inspect().complete, true);
});

void test("reads a Linux exiting task before its PID disappears", () => {
  const fields = "(early exit) X 0 -1 -1 0 -1 4227084 86 0 0 0 0 0 0 0 20 0 0 0 40764";
  const row = parseLinuxProcessStat(787, `787 ${fields}`, false);
  assert.equal(row.birth, "linux:787:40764");
  assert.equal(row.live, false);
  assert.throws(() => parseLinuxProcessStat(787, `787 ${fields.replace(" X ", " S ")}`, false), /identity unavailable/);
});

void test("stopped recovery holds a recorded group member and unreadable evidence, not a detached stranger", { skip: process.platform !== "darwin" }, () => {
  const owner = { pid: process.pid, birth: "darwin:100", parent: "darwin:1", group: 100, session: 100, live: true };
  const launch: CalibrationLaunch = { id: 1, run: "fixture", pid: 101, birth: "darwin:101", role: "seat", seat: "fixture", stamp: 50 };
  const worker = { ...owner, pid: 120, birth: "darwin:120", parent: "darwin:119", group: 120, session: 120 };
  const observe = (rows: (typeof owner | undefined)[]) =>
    observeCalibrationProcesses([launch], new Map(), undefined, new Set(), undefined,
      phase => reviewProcessCensus(phase, () => [owner, ...rows]));
  assert.equal(observe([]).complete, true);
  assert.deepEqual([observe([worker]).complete, observe([worker]).live], [true, []]);
  const member = { ...worker, group: 101 };
  assert.deepEqual(observe([member]).live, [member]);
  assert.throws(() => observe([undefined]), /census incomplete/);
});

void test("distinguishes launchd children from unaccounted calibration descendants", { skip: process.platform !== "darwin" }, () => {
  const owner = { pid: process.pid, birth: "darwin:100", parent: "darwin:50", group: 100, live: true };
  const service = { pid: 110, birth: "darwin:110", parent: "darwin:1", group: 110, live: true };
  const detached = { pid: 120, birth: "darwin:120", parent: "darwin:101", group: 120, live: true };
  const baseline = { identities: new Set([owner.birth]), groups: new Set([owner.group]) };
  const launch: CalibrationLaunch = { id: 1, run: "calibration", pid: 101, birth: detached.parent, role: "seat", seat: "fixture", stamp: 50 };
  const observe = (launches: CalibrationLaunch[], rows: typeof owner[]) =>
    observeCalibrationProcesses(launches, new Map(), baseline, new Set(), [owner, ...rows]);
  assert.equal(observe([], [service]).complete, true);
  assert.equal(observe([], [detached]).complete, false);
  assert.deepEqual(observe([launch], [service, detached]).live, [detached]);
});
