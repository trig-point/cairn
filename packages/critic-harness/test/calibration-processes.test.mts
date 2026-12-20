import assert from "node:assert/strict";
import test from "node:test";
import { observeCalibrationProcesses, parseLinuxProcessStat, retryIncompleteCensus, reviewProcessCensus,
  type CalibrationLaunch } from "../src/review-admission/calibration-processes.ts";
import { reviewProcessBaseline } from "../src/seat-process-ownership.ts";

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
  try {
    assert.equal(retryIncompleteCensus(ownership.inspect, Infinity).complete, true);
    assert.equal(ownership.inspect().complete, false);
    assert.throws(() => retryIncompleteCensus(ownership.inspect, Infinity), /census incomplete/);
    assert.throws(() => retryIncompleteCensus(ownership.inspect, 0), /census incomplete/);
    assert.equal(scans.length, 2);
  } finally { ownership.finish(); }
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
  try {
    assert.equal(ownership.inspect().complete, true);
    assert.equal(ownership.inspect().complete, false);
    assert.equal(ownership.inspect().complete, false);
    assert.throws(() => ownership.inspect(), /census incomplete/);
    assert.equal(ownership.inspect().complete, true);
  } finally { ownership.finish(); }
});

void test("reads a Linux exiting task before its PID disappears", () => {
  const fields = "(early exit) X 0 -1 -1 0 -1 4227084 86 0 0 0 0 0 0 0 20 0 0 0 40764";
  const row = parseLinuxProcessStat(787, `787 ${fields}`, false);
  assert.equal(row.birth, "linux:787:40764");
  assert.equal(row.live, false);
  assert.throws(() => parseLinuxProcessStat(787, `787 ${fields.replace(" X ", " S ")}`, false), /identity unavailable/);
});

void test("stopped recovery refuses detached or unreadable launch evidence", { skip: process.platform !== "darwin" }, () => {
  const owner = { pid: process.pid, birth: "darwin:100", parent: "darwin:1", group: 100, session: 100, live: true };
  const launch: CalibrationLaunch = { id: 1, run: "fixture", pid: 101, birth: "darwin:101", role: "seat", seat: "fixture", stamp: 50 };
  const worker = { ...owner, pid: 120, birth: "darwin:120", parent: "darwin:119", group: 120, session: 120 };
  const observe = (rows: (typeof owner | undefined)[], regular = new Set<string>()) =>
    observeCalibrationProcesses([launch], new Map(), undefined, regular, undefined,
      phase => reviewProcessCensus(phase, () => [owner, ...rows]));
  assert.equal(observe([]).complete, true);
  assert.equal(observe([worker]).complete, false);
  assert.equal(observe([worker], new Set([worker.birth])).complete, true);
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
