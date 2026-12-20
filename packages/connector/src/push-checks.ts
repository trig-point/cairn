import { execFile } from "node:child_process";
import type { Stats } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { resolveAgentConfigToolingDirectory, resolveTaskLedgerPath } from "@cairn/contract/config";
import type { PushCheckCount, PushCheckSample, PushCheckUnavailable } from "@cairn/contract/fleet";

const LEDGER_READ_TIMEOUT_MS = 4_000;
const LEDGER_OUTPUT_LIMIT = 256 * 1024;
const RUNNING_HEADER = /^RUNNING running=(\d+) waiting=(\d+) cap=(?:\d+|unset)$/u;
const TASK_ROW = /^TASK id=((?<kind>[a-z][a-z0-9-]*)-[a-f0-9]{8}) crew=.+ kind=\k<kind> started_at=\d+ cap_seen=\d+ gate_pid=\d+ workload_pid=(?:\d+|unset) heartbeat_at=(?:\d+|unset) heartbeat_ms=(?:\d+|unset) status=(?:running|stale)(?:,over-cap)?$/u;

const WAITER_ROW = /^waiting ((?<kind>[a-z][a-z0-9-]*)-[a-f0-9]{8}) crew=.+ kind=\k<kind> pid=\d+ since=\S+ kind_cap=(?:\d+|unset) position=\d+ ahead=\d+$/u;

function unknown(unavailable: PushCheckUnavailable): PushCheckCount {
  return { count: null, unavailable };
}

export function countRunningPushChecks(stdout: string): PushCheckCount {
  const lines = stdout.split(/\r?\n/u);
  if (lines.pop() !== "") return unknown("invalid-output");
  const header = RUNNING_HEADER.exec(lines.shift() ?? "");
  if (header === null) return unknown("invalid-output");
  const running = Number(header[1]);
  const waiting = Number(header[2]);
  if (!Number.isSafeInteger(running + waiting) || lines.length !== running + waiting) return unknown("invalid-output");

  let count = 0;
  const ids = new Set<string>();
  for (const line of lines.slice(0, running)) {
    const row = TASK_ROW.exec(line);
    const id = row?.[1];
    if (id === undefined || ids.has(id)) return unknown("invalid-output");
    ids.add(id);
    if (row?.groups?.["kind"] === "gate") count += 1;
  }
  for (const line of lines.slice(running)) {
    const id = WAITER_ROW.exec(line)?.[1];
    if (id === undefined || ids.has(id)) return unknown("invalid-output");
    ids.add(id);
  }
  return { count, unavailable: null };
}

export type ReadPushChecks = (signal: AbortSignal) => Promise<PushCheckCount>;

function toolingPresent(path: string): Promise<boolean> {
  return stat(path).then((file) => file.isFile(), () => false);
}

export async function readLocalPushChecks(
  releaseRoot: string,
  signal: AbortSignal,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<PushCheckCount> {
  let databasePath: string;
  let before: Stats;
  try {
    // The ledger initializes a missing database, which could hide a mismatched state root.
    databasePath = resolveTaskLedgerPath(environment);
    before = await stat(databasePath);
    if (!before.isFile()) return unknown("ledger-unreadable");
  } catch (error) {
    return unknown((error as NodeJS.ErrnoException).code === "ENOENT" ? "ledger-missing" : "ledger-unreadable");
  }

  let tooling: string;
  try {
    tooling = resolveAgentConfigToolingDirectory();
  } catch {
    return unknown("tooling-missing");
  }
  const loader = join(tooling, "register.mts");
  const executable = join(tooling, "task-ledger.mts");
  if (!(await Promise.all([toolingPresent(loader), toolingPresent(executable)])).every(Boolean)) return unknown("tooling-missing");
  if (signal.aborted) return unknown("launch-failed");

  const env: NodeJS.ProcessEnv = { CAIRN_CHECKOUT: releaseRoot };
  for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "USERPROFILE", "HOMEDRIVE",
    "HOMEPATH", "APPDATA", "LOCALAPPDATA", "SystemRoot", "TEMP", "TMP", "TMPDIR"]) {
    const value = environment[key];
    if (value !== undefined) env[key] = value;
  }
  const result = await new Promise<PushCheckCount>((resolve) => {
    let result = unknown("launch-failed");
    const child = execFile(process.execPath, ["--disable-warning=ExperimentalWarning", "--import", pathToFileURL(loader).href, executable, "list"], {
      env, signal, timeout: LEDGER_READ_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: LEDGER_OUTPUT_LIMIT, windowsHide: true,
    }, (error, stdout) => {
      result = error === null ? countRunningPushChecks(stdout)
        : unknown(error.code === 3 ? "ledger-unreadable" : "launch-failed");
      if (child.pid === undefined) resolve(result);
    });
    child.once("close", () => resolve(result));
  });
  if (result.unavailable !== null) return result;
  const after = await stat(databasePath).catch(() => undefined);
  return after?.dev === before.dev && after.ino === before.ino ? result : unknown("ledger-unreadable");
}

export function pushCheckSampler(read?: ReadPushChecks) {
  const abort = new AbortController();
  let reading: Readonly<{ sample: PushCheckSample; receivedAt: number }> | undefined;
  let pending = false;
  let sequence = 0;
  return {
    current: () => reading,
    refresh(): Promise<void> | undefined {
      if (read === undefined || pending || abort.signal.aborted) return;
      pending = true;
      return Promise.resolve().then(() => read(abort.signal)).catch(() => unknown("launch-failed")).then((result) => {
        if (!abort.signal.aborted) reading = { sample: { ...result, sequence: ++sequence }, receivedAt: performance.now() };
        pending = false;
      });
    },
    close: () => abort.abort(),
  };
}
