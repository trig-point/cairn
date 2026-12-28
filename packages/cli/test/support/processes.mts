import { execFileSync, type ChildProcess } from "node:child_process";
import { setTimeout as pause } from "node:timers/promises";
import assert from "node:assert/strict";
import { runScript } from "@cairn/host-service";
import { realScheduler, liveGroupMembers, waitForProcessGroupToEnd } from "../../src/backup/processes.ts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./backup-hang-ceiling.mts";

const POLL_SPACING_MILLISECONDS = 20;

export type OwnedProcess = Readonly<{ pid: number; role: string; identity: string; group: number }>;

export function processRecord(pid: number, role: string): OwnedProcess {
  const identity = execFileSync("ps", ["-ww", "-o", "lstart=,args=", "-p", String(pid)], { encoding: "utf8" }).trim();
  const group = Number(execFileSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" }).trim());
  assert.ok(identity !== "" && group > 0);
  return { pid, role, identity, group };
}

export async function endOwnedGroups(owned: readonly OwnedProcess[]): Promise<void> {
  for (const controller of owned.filter(record => record.role === "controller")) {
    const members = liveGroupMembers(controller.pid, []);
    assert.ok(members, "owned process group must be inspectable");
    if (members.length > 0) {
      const verified = owned.some(record => {
        if (!members.includes(record.pid) || !isAlive(record.pid)) return false;
        const current = processRecord(record.pid, record.role);
        return current.identity === record.identity && current.group === controller.pid;
      });
      assert.ok(verified, "a live group member must match the recorded command and creation time");
      process.kill(-controller.pid, "SIGKILL");
    }
    assert.equal(await waitForProcessGroupToEnd(controller.pid, realScheduler, BACKUP_TEST_HANG_CEILING_MILLISECONDS), "ended");
  }
}

export async function stopOwnedChild(child: ChildProcess, closed: Promise<void>, endGroup: () => Promise<void>): Promise<void> {
  const failed: unknown[] = [];
  try { await endGroup(); } catch (error: unknown) { failed.push(error); }
  try {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
  } catch (error: unknown) { failed.push(error); }
  if (failed.length > 0) throw new AggregateError(failed, "fixture process cleanup failed");
}

/**
 * Polls a condition until it yields a value. The spacing only paces the polling; the test's hang
 * ceiling ends a condition that never holds, and the description names what was awaited.
 * A signal bounds EBUSY retries; abort reports EBUSY if the read remains busy.
 */
export async function waitFor<Value>(condition: () => Promise<Value | undefined>, description: string, signal?: AbortSignal): Promise<Value> {
  let busyError: Error | undefined;
  const failed = (error: unknown) => new Error(`while waiting for ${description}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  for (;;) {
    if (signal?.aborted) throw failed(busyError ?? signal.reason);
    const value = await condition().then(value => { busyError = undefined; return value; }, (error: unknown) => {
      if (signal !== undefined && !signal.aborted && error instanceof Error && "code" in error && error.code === "EBUSY") {
        busyError = error;
        return undefined;
      }
      throw failed(error);
    });
    if (value !== undefined) return value;
    await pause(POLL_SPACING_MILLISECONDS, undefined, { signal }).catch((error: unknown) => { throw failed(busyError ?? error); });
  }
}

/**
 * A zombie counts as gone only once it is the last of its threads. On Linux a Node process's main
 * thread reads `Zl` while its other threads are still exiting, and it holds its fcntl locks until the
 * last one ends; macOS never shows the `l` flag.
 */
export function isAlive(processId: number): boolean {
  try {
    process.kill(processId, 0);
  } catch (error: unknown) {
    // Only "no such process" is proof: access denied also answers for a living one.
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
  }
  if (process.platform === "win32") return true;
  try {
    const state = execFileSync("ps", ["-o", "stat=", "-p", String(processId)], { encoding: "utf8" }).trim();
    return state !== "" && !(state.startsWith("Z") && !state.includes("l"));
  } catch {
    return false;
  }
}

export type ProcessIdentity = Readonly<{ pid: number; createdAt: string }>;

/**
 * Windows hands a freed PID to a new process within seconds, so a process is its PID with its creation
 * time. CIM reads that time for any user's process; a PID with no row has gone. Undefined when unread.
 */
async function windowsCreationTimes(pids: readonly number[]): Promise<Map<number, string> | undefined> {
  if (pids.length === 0) return new Map();
  const filter = pids.map((pid) => `ProcessId=${String(pid)}`).join(" OR ");
  const outcome = await runScript(undefined, "test-process-creation-times", `$rows = @(Get-CimInstance Win32_Process -Filter '${filter}' -ErrorAction Stop | ForEach-Object { @{ pid = [int]$_.ProcessId; createdAt = $_.CreationDate.ToUniversalTime().ToString('o') } })
Emit @{ status = 'read'; rows = $rows }`);
  if ("failure" in outcome || outcome.answer.status !== "read" || !Array.isArray(outcome.answer.rows)) return undefined;
  const times = new Map<number, string>();
  for (const row of outcome.answer.rows as unknown[]) {
    const { pid, createdAt } = (row ?? {}) as { pid?: unknown; createdAt?: unknown };
    if (typeof pid !== "number" || typeof createdAt !== "string" || createdAt === "") return undefined;
    times.set(pid, createdAt);
  }
  return times;
}

/** Each PID's identity now; every one must name a live process. */
export async function windowsIdentities(pids: readonly number[]): Promise<ProcessIdentity[]> {
  const times = await windowsCreationTimes(pids);
  assert.ok(times !== undefined, "process creation times are readable");
  return pids.map((pid) => {
    const createdAt = times.get(pid);
    assert.ok(createdAt !== undefined, `process ${String(pid)} is alive`);
    return { pid, createdAt };
  });
}

/** The PIDs whose recorded process still runs; an unreadable read counts every one as alive. */
export async function aliveIdentities(identities: readonly ProcessIdentity[]): Promise<number[]> {
  const times = await windowsCreationTimes(identities.map(({ pid }) => pid));
  return identities.flatMap(({ pid, createdAt }) => times === undefined || times.get(pid) === createdAt ? [pid] : []);
}
