import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { darwinRows } from "./darwin-processes.ts";
import { inspectProcessOwnership, learnProcessDescendants, type ProcessCensus, type ProcessRow } from "./process-ownership.ts";

export type CalibrationLaunch = Readonly<{ id: number; run: string; pid: number | null; birth: string | null;
  role: "seat" | "preparation"; seat: string | null; stamp: number | null }>;
export type ProcessBaseline = { identities: Set<string>; groups: Set<number> };
export type ReviewProcessRows = (phase: "launch" | "drain") => (ProcessRow | undefined)[];

export class IncompleteReviewProcessCensus extends Error {
  constructor() {
    super("Review process census incomplete");
  }
}

export function retryIncompleteCensus<TResult>(sample: () => TResult, deadline: number, now: () => number = () => performance.now()): TResult {
  for (let attempt = 1; ; attempt++) {
    try { return sample(); }
    catch (error) {
      if (!(error instanceof IncompleteReviewProcessCensus) || attempt >= 3 || now() >= deadline) throw error;
    }
  }
}

export function parseLinuxProcessStat(pid: number, stat: string, foreign: boolean): ProcessRow {
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const [state, parent, group, session] = fields;
  const birth = fields[19];
  const exiting = (state === "X" || state === "Z") && parent === "0" && group === "-1" && session === "-1";
  if (!stat.startsWith(`${pid} (`) || !/^\d+$/u.test(birth ?? "") || !/^\d+$/u.test(parent ?? "") ||
    !exiting && (!/^\d+$/u.test(group ?? "") || !/^\d+$/u.test(session ?? ""))) throw new Error("Review process identity unavailable");
  return { pid, birth: `linux:${pid}:${birth}`, parent: parent!, parentPid: Number(parent), group: Number(group),
    session: Number(session), live: state !== "X" && state !== "Z", foreign };
}

function linuxRow(pid: number, strict = false): ProcessRow | undefined {
  try {
    const path = join("/proc", String(pid));
    const foreign = lstatSync(path).uid !== process.getuid?.();
    if (foreign && !strict) return undefined;
    return parseLinuxProcessStat(pid, readFileSync(join(path, "stat"), "utf8"), foreign);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ESRCH") return undefined;
    throw error;
  }
}

function processRows(): ProcessRow[] {
  if (process.platform === "darwin") {
    const rows = darwinRows();
    if (rows.includes(undefined)) throw new Error("Review process census incomplete");
    return rows.filter(row => row !== undefined).filter(row => !row.foreign);
  }
  if (process.platform === "linux") return readdirSync("/proc").filter(name => /^[1-9]\d*$/u.test(name))
    .flatMap(name => linuxRow(Number(name)) ?? []);
  throw new Error("Review calibration requires macOS or Linux");
}

export function inspectReviewProcess(pid: number, remainingMs?: number): ProcessRow | undefined {
  return process.platform === "darwin" ? darwinRows(pid, remainingMs)[0] : linuxRow(pid);
}

function birthOrder(birth: string): bigint | undefined {
  const value = /^(?:darwin:|linux:\d+:)(\d+)$/u.exec(birth)?.[1];
  return value === undefined ? undefined : BigInt(value);
}

export function reviewProcessRows(remainingMs?: number): (ProcessRow | undefined)[] {
  if (process.platform === "darwin") return darwinRows(undefined, remainingMs);
  if (process.platform !== "linux") throw new Error("Review calibration requires macOS or Linux");
  const rows = readdirSync("/proc").filter(name => /^[1-9]\d*$/u.test(name))
    .map(name => linuxRow(Number(name), true));
  const births = new Map(rows.filter(row => row !== undefined).map(row => [row.pid, row.birth]));
  return rows.map(row => {
    if (!row) return undefined;
    const parent = births.get(row.parentPid!);
    return { ...row, parent: parent && birthOrder(parent)! <= birthOrder(row.birth)! ? parent : "" };
  });
}

export function reviewProcessCensus(phase: "launch" | "drain",
  readRows?: ReviewProcessRows, remainingMs?: () => number): ProcessCensus {
  const sample = () => {
    const remaining = remainingMs?.();
    if (remaining !== undefined && remaining < 1) throw new IncompleteReviewProcessCensus();
    return readRows?.(phase) ?? reviewProcessRows(remaining);
  };
  const first = sample();
  const second = sample();
  // A listed process can fork and exit before its identity is read.
  if (phase === "drain" && (first.includes(undefined) || second.includes(undefined))) throw new IncompleteReviewProcessCensus();
  const before = first.filter(row => row !== undefined);
  const after = second.filter(row => row !== undefined);
  const afterByPid = new Map(after.map(row => [row.pid, row]));
  if (new Set(before.map(row => row.pid)).size !== before.length || afterByPid.size !== after.length)
    throw new Error("Review process census changed");
  const stable = before.filter(row => !row.vanished && JSON.stringify(row) === JSON.stringify(afterByPid.get(row.pid)));
  if (!stable.some(row => row.pid === process.pid)) throw new Error("Review process census unavailable");
  const verified = new Set(stable.map(row => row.birth));
  const previous = new Set(before.map(row => row.birth));
  const changed = [
    ...before.filter(row => (row.live || row.vanished === true) && !verified.has(row.birth)),
    ...after.filter(row => !verified.has(row.birth) && (row.live || row.vanished === true || !previous.has(row.birth))),
  ];
  return { before, after, stable, changed };
}

export function inspectCalibrationLaunch(pid: number, remainingMs?: number): string {
  try {
    const row = inspectReviewProcess(pid, remainingMs);
    return row?.birth ?? "unknown";
  } catch { return "unknown"; }
}

function recordedLaunch({ pid, birth }: Pick<CalibrationLaunch, "pid" | "birth">): boolean {
  if (pid === 0) return true;
  if (pid === null || !Number.isSafeInteger(pid) || pid < 1 || !birth) return false;
  if (process.platform === "darwin") return /^darwin:[1-9][0-9]*$/u.test(birth);
  return birth.startsWith(`linux:${pid}:`) && /^[0-9]+$/u.test(birth.slice(birth.lastIndexOf(":") + 1)) &&
    birth.split(":").length === 3;
}

export function validPaidLaunchIdentity(pid: number, birth: string | null | undefined): birth is string {
  if (pid <= 1 || pid > 2 ** 31 - 1 || typeof birth !== "string" || !birth) return false;
  return (process.platform === "darwin" || process.platform === "linux") &&
    recordedLaunch({ pid, birth });
}

export type BoundPaidLaunch = Readonly<{ pid: number; birth: string }>;
type PaidRetain = Readonly<{ reason: string; pid?: number | undefined }>;

function probePid(pid: number): "gone" | "present" | "unknown" {
  try { process.kill(pid, 0); return "present"; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH" ? "gone" : "unknown"; }
}

function checkPaidLaunchExit(launches: readonly BoundPaidLaunch[], remaining: () => number, readRows?: ReviewProcessRows): PaidRetain | undefined {
  const successor = inspectReviewProcess(process.pid, remaining());
  const census = reviewProcessCensus("drain", readRows, remaining);
  if (!successor?.live || !census.stable.some(row => row.pid === process.pid && row.birth === successor.birth)) {
    return { reason: "successor identity unverified" };
  }
  const byBirth = new Map(launches.map(launch => [launch.birth, launch.pid]));
  const groups = new Set(launches.map(launch => launch.pid));
  const samples = [...census.before, ...census.after];
  const live = samples.find(row => row.live && !row.vanished &&
    (byBirth.has(row.birth) || groups.has(row.group) || row.session !== undefined && groups.has(row.session)));
  if (live) return { pid: byBirth.get(live.birth) ?? (groups.has(live.group) ? live.group : live.session),
    reason: "seat process still running" };

  const orders = launches.map(launch => birthOrder(launch.birth)!);
  const successorOrder = birthOrder(successor.birth);
  if (successorOrder === undefined || orders.includes(successorOrder)) return { reason: "successor birth tied" };
  const outside = new Set(census.stable.filter(row => {
    const order = birthOrder(row.birth);
    return order !== undefined && orders.every(old => order < old);
  }).map(row => row.birth));
  const peers = new Set([successor.birth]);
  // An older successor could be an ancestor that adopted the old seat's children.
  if (orders.every(old => successorOrder > old)) {
    learnProcessDescendants(census.stable, peers);
  }
  const reapers = new Set(process.platform === "linux" ? census.stable.map(row => row.birth) : []);
  const ownership = inspectProcessOwnership(census, new Set(byBirth.keys()), groups, reapers, outside, peers);
  if (ownership.live.length) return { reason: "seat descendant still running" };
  if (!ownership.complete) {
    const stable = census.stable;
    if (inspectProcessOwnership({ before: stable, after: stable, stable, changed: [] },
      new Set(byBirth.keys()), groups, reapers, outside, peers).complete) throw new IncompleteReviewProcessCensus();
    return { reason: "possible seat descendant" };
  }

  return confirmPaidProcessAbsence(launches, census, remaining);
}

function confirmPaidProcessAbsence(launches: readonly BoundPaidLaunch[], census: ProcessCensus,
  remaining: () => number): PaidRetain | undefined {
  const stable = new Map(census.stable.map(row => [row.pid, row]));
  for (const { pid, birth } of launches) {
    remaining();
    const group = probePid(-pid);
    if (group !== "gone") return { pid, reason: group === "present" ? "old process group remains" : "process group probe failed" };
    const direct = probePid(pid);
    if (direct === "gone") continue;
    if (direct === "unknown") return { pid, reason: "PID probe failed" };
    const candidate = stable.get(pid);
    const budget = remaining();
    const current = process.platform === "linux" ? linuxRow(pid, true) : inspectReviewProcess(pid, budget);
    if (!candidate?.live || !current?.live || candidate.birth === birth || !validPaidLaunchIdentity(pid, candidate.birth) ||
      birthOrder(candidate.birth) === birthOrder(birth) || !current.session || !current.group ||
      current.birth !== candidate.birth || current.parentPid !== candidate.parentPid || current.group !== candidate.group ||
      current.session !== candidate.session) return { pid, reason: "PID reuse unverified" };
  }
  remaining();
  return undefined;
}

export function paidLaunchRetainReason(launches: readonly BoundPaidLaunch[], remaining: () => number, readRows?: ReviewProcessRows): PaidRetain | undefined {
  try {
    return retryIncompleteCensus(() => checkPaidLaunchExit(launches, remaining, readRows), performance.now() + remaining());
  } catch (error) {
    if (error instanceof IncompleteReviewProcessCensus) return { reason: "process census incomplete" };
    if (error instanceof DOMException && error.name === "TimeoutError") return { reason: "proof deadline expired" };
    if (error instanceof DOMException && error.name === "AbortError") return { reason: "proof cancelled" };
    return { reason: "native process evidence unavailable" };
  }
}

export function observeCalibrationProcesses(launches: readonly CalibrationLaunch[], known: Map<string, number>, baseline?: ProcessBaseline,
  regular = new Set<string>(), all?: ProcessRow[], readCensus = reviewProcessCensus) {
  const owned = new Map(launches.flatMap(launch => launch.pid && launch.birth && launch.birth !== "unknown"
    ? [[launch.birth, launch.pid] as const] : []));
  for (const member of known) owned.set(...member);
  if (!all && !baseline && launches.some(launch => launch.pid !== 0)) {
    return observeRecordedLaunches(launches, owned, known, readCensus("drain"), regular);
  }
  all ??= processRows();
  if (!all.some(row => row.pid === process.pid)) throw new Error("Review process census unavailable");
  const byPid = new Map(all.map(row => [row.pid, row]));
  const rows = all.map(row => process.platform === "linux" ? { ...row, parent: byPid.get(Number(row.parent))?.birth ?? "" } : row);
  const children = new Map<string, ProcessRow[]>();
  for (const row of rows) {
    const siblings = children.get(row.parent) ?? [];
    siblings.push(row);
    children.set(row.parent, siblings);
  }
  for (const birth of owned.keys()) {
    for (const child of children.get(birth) ?? []) owned.set(child.birth, child.pid);
  }
  for (const member of owned) known.set(...member);
  const current = { identities: new Set(rows.map(row => row.birth)), groups: new Set(rows.map(row => row.group)) };
  const groups = new Set<number>();
  const missingParents = new Set<string>();
  for (const launch of launches) {
    if (!launch.pid || !launch.birth) continue;
    const leader = byPid.get(launch.pid);
    if (leader && leader.birth !== launch.birth) continue;
    groups.add(launch.pid);
    if (!leader && process.platform === "linux") missingParents.add(String(launch.pid));
  }
  // Darwin records launchd as the original parent only for processes it created.
  const uncertain = rows.some(row => row.live && !owned.has(row.birth) && !regular.has(row.birth) &&
    (groups.has(row.group) || baseline && !baseline.identities.has(row.birth) && ((!current.identities.has(row.parent) && row.parent !== "darwin:1") ||
      process.platform === "linux" && !baseline.groups.has(row.group))));
  const detachedDuringCensus = all.some(row => row.live && missingParents.has(row.parent));
  return { complete: !uncertain && !detachedDuringCensus && launches.every(recordedLaunch),
    baseline: current,
    live: rows.filter(row => row.live && owned.get(row.birth) === row.pid) };
}

function observeRecordedLaunches(launches: readonly CalibrationLaunch[], owned: Map<string, number>,
  known: Map<string, number>, census: ProcessCensus, regular: Set<string>) {
  const seats = new Set(owned.keys());
  const groups = new Set(launches.flatMap(launch => launch.pid ? [launch.pid] : []));
  const earliest = [...seats].map(birthOrder).reduce<bigint | undefined>((min, birth) =>
    birth !== undefined && (min === undefined || birth < min) ? birth : min, undefined);
  const outside = new Set(census.stable.filter(row => {
    const birth = birthOrder(row.birth);
    return earliest !== undefined && birth !== undefined && birth < earliest;
  }).map(row => row.birth));
  // A recovered Linux launch has no record of which ancestors could adopt its descendants.
  const reapers = new Set(process.platform === "linux" ? census.stable.map(row => row.birth) : []);
  const observation = inspectProcessOwnership(census, seats, groups, reapers, outside, regular);
  for (const row of census.stable) if (seats.has(row.birth)) known.set(row.birth, row.pid);
  return { ...observation, complete: observation.complete && launches.every(recordedLaunch),
    baseline: { identities: new Set(census.after.map(row => row.birth)), groups: new Set(census.after.map(row => row.group)) } };
}

export function signalCalibrationProcess(row: ProcessRow, remainingMs?: () => number): void {
  if (inspectCalibrationLaunch(row.pid, remainingMs?.()) !== row.birth || (remainingMs?.() ?? 1) <= 0) return;
  try { process.kill(row.pid, "SIGKILL"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
}
