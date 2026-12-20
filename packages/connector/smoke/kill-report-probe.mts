#!/usr/bin/env node
/**
 * Real-machine evidence for the kill report (CAI-2039), run against a throwaway herdr workspace.
 * It crosses the two boundaries the report depends on (the machine's process table and the herdr
 * daemon) with the connector's own reader and capture code, so it runs from source with no build:
 *
 *   node --experimental-strip-types smoke/kill-report-probe.mts <mode> --out <file.json>
 *     [--herdr-session <name>] [--runs 20] [--table-out <file>]
 *
 * Modes:
 *   timing    capture time over --runs captures of a pane running a foreground command, and one raw
 *             table written to --table-out (the committed per-platform fixture).
 *   survivor  a Node agent with one detached child, and one with none; each is captured, its pane
 *             closed, and the table re-read, keeping every captured pid's start time from both reads.
 *   codex     a Codex agent's foreground list and tree, showing whether a native child runs under
 *             its Node launcher.
 *   worktree  a pane closed on an idle agent in a git worktree with uncommitted changes, compared
 *             with a control pane whose agent exits by itself.
 *
 * Point it at a session no operator is attached to. On the Mac, use --herdr-session with a
 * throwaway name whose server you started; on Windows, keep herdr's default session.
 */
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
  POSIX_PROCESS_TABLE_COMMAND,
  processTablePlatformFor,
  START_TIME_RESOLUTION_MS,
  readProcessTable,
  WINDOWS_PROCESS_TABLE_COMMAND,
  type ProcessTableRow,
} from "../src/process-table.ts";
import {
  captureProcessTree,
  identityPlatformFor,
  paneProcessInfoFrom,
  type CaptureAgentKind,
  type ProcessCapture,
} from "../src/process-capture.ts";

const TABLE_TIMEOUT_MS = 10_000;
const TABLE_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const MAX_PROCESSES = 256;

type TableCommand = typeof POSIX_PROCESS_TABLE_COMMAND;

function tableCommandFor(platform: "posix" | "windows"): TableCommand {
  return platform === "windows" ? WINDOWS_PROCESS_TABLE_COMMAND : POSIX_PROCESS_TABLE_COMMAND;
}

/** The exact command the connector runs, kept as raw text so the fixture is what the parser meets. */
function rawTableText(command: TableCommand): Promise<string> {
  return new Promise((resolveText, rejectText) => {
    execFile(command.executable, [...command.args], {
      encoding: "utf8",
      windowsHide: true,
      timeout: TABLE_TIMEOUT_MS,
      maxBuffer: TABLE_MAX_BUFFER_BYTES,
      env: { ...process.env, ...command.env },
    }, (error, stdout) => {
      if (error !== null) {
        rejectText(new Error(`raw table read failed: ${error.message}`));
        return;
      }
      resolveText(stdout);
    });
  });
}

const POLL_INTERVAL_MS = 250;
const POLL_LIMIT_MS = 20_000;

type Arguments = Readonly<{
  mode: string;
  out: string;
  session: string | undefined;
  runs: number;
  tableOut: string | undefined;
}>;

function parseArguments(argv: readonly string[]): Arguments {
  const [mode, ...rest] = argv;
  const flags = new Map<string, string>();
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index];
    const value = rest[index + 1];
    if (flag === undefined || !flag.startsWith("--") || value === undefined) {
      throw new Error(`expected --flag value pairs, got ${String(flag)}`);
    }
    flags.set(flag.slice(2), value);
  }
  const out = flags.get("out");
  if (mode === undefined || out === undefined) {
    throw new Error("usage: kill-report-probe.mts <timing|survivor|codex|worktree> --out <file.json>");
  }
  return {
    mode,
    out,
    session: flags.get("herdr-session"),
    runs: Number(flags.get("runs") ?? "20"),
    tableOut: flags.get("table-out"),
  };
}

const platform = processTablePlatformFor(process.platform);
if (platform === undefined) {
  throw new Error(`no process table reader for ${process.platform}`);
}
const tablePlatform = platform;
const identityPlatform = identityPlatformFor(process.platform);
const options = parseArguments(process.argv.slice(2));
const herdrExecutable = process.platform === "win32" ? "herdr.exe" : "herdr";

function run(
  executable: string,
  args: readonly string[],
  cwd?: string,
): Promise<Readonly<{ stdout: string; stderr: string; code: number }>> {
  return new Promise((resolveRun) => {
    execFile(executable, [...args], { encoding: "utf8",  maxBuffer: 16 * 1024 * 1024, ...(cwd === undefined ? {} : { cwd }), windowsHide: true },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
        resolveRun({ stdout: String(stdout), stderr: String(stderr), code });
      });
  });
}

async function herdr(args: readonly string[]): Promise<Record<string, unknown>> {
  const sessionArgs = options.session === undefined ? [] : ["--session", options.session];
  const result = await run(herdrExecutable, [...sessionArgs, ...args]);
  if (result.code !== 0) {
    throw new Error(`herdr ${args.join(" ")} exited ${String(result.code)}: ${result.stderr.trim() || result.stdout.trim()}`);
  }
  // pane run prints nothing on success.
  if (result.stdout.trim().length === 0) {
    return {};
  }
  const parsed = JSON.parse(result.stdout) as { result?: Record<string, unknown> };
  if (parsed.result === undefined) {
    throw new Error(`herdr ${args.join(" ")} printed no result: ${result.stdout}`);
  }
  return parsed.result;
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, milliseconds));
}

async function createWorkspace(cwd: string, label: string): Promise<{ workspaceId: string; paneId: string }> {
  const created = await herdr([
    "workspace", "create", "--cwd", cwd, "--label", label, "--no-focus", "--env", "PROCESS_LAUNCHED_BY_Q=1",
  ]);
  const workspace = created.workspace as { workspace_id: string };
  const pane = created.root_pane as { pane_id: string };
  return { workspaceId: workspace.workspace_id, paneId: pane.pane_id };
}

async function closeWorkspace(workspaceId: string): Promise<void> {
  try {
    await herdr(["workspace", "close", workspaceId]);
  } catch (error: unknown) {
    process.stderr.write(`workspace ${workspaceId} close: ${String(error)}\n`);
  }
}

async function processInfo(paneId: string): Promise<Record<string, unknown>> {
  const result = await herdr(["pane", "process-info", "--pane", paneId]);
  return result.process_info as Record<string, unknown>;
}

async function readTable(): Promise<readonly ProcessTableRow[]> {
  const read = await readProcessTable({
    platform: tablePlatform,
    timeoutMs: TABLE_TIMEOUT_MS,
    maxBufferBytes: TABLE_MAX_BUFFER_BYTES,
  });
  if (read.kind !== "ok") {
    throw new Error(`process table read failed: ${read.reason}: ${read.detail}`);
  }
  return read.rows;
}

type TimedCapture = Readonly<{
  capture: ProcessCapture;
  processInfo: Record<string, unknown>;
  processInfoMs: number;
  tableMs: number;
  captureMs: number;
  tableRows: number;
}>;

/** The connector runs the daemon read and the table read side by side; so does this. */
async function captureOnce(paneId: string, agentKind: CaptureAgentKind): Promise<TimedCapture> {
  const startedAt = performance.now();
  const capturedAtMs = Date.now();
  const [info, table] = await Promise.all([
    (async () => {
      const began = performance.now();
      const value = await processInfo(paneId);
      return { value, durationMs: performance.now() - began };
    })(),
    (async () => {
      const began = performance.now();
      const rows = await readTable();
      return { rows, durationMs: performance.now() - began };
    })(),
  ]);
  const capture = captureProcessTree({
    processInfo: paneProcessInfoFrom(info.value),
    rows: table.rows,
    agentKind,
    platform: identityPlatform,
    maxProcesses: MAX_PROCESSES,
    capturedAtMs,
    startResolutionMs: START_TIME_RESOLUTION_MS[tablePlatform],
  });
  return {
    capture,
    processInfo: info.value,
    processInfoMs: round(info.durationMs),
    tableMs: round(table.durationMs),
    captureMs: round(performance.now() - startedAt),
    tableRows: table.rows.length,
  };
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * The fixture agent is the one Node process whose parent is the pane's shell. It is found in the
 * process tree rather than the daemon's foreground list, which on Windows need not carry its argv.
 */
function agentIn(capture: ProcessCapture): number | undefined {
  if (capture.status !== "observed") {
    return undefined;
  }
  const agents = capture.processes.filter((member) => member.parentPid === capture.shellPid
    && /^node(\.exe)?$/i.test(member.identity.basename ?? ""));
  return agents.length === 1 ? agents[0]?.pid : undefined;
}

async function waitForAgent(paneId: string, withChild: boolean): Promise<number> {
  const deadline = performance.now() + POLL_LIMIT_MS;
  while (performance.now() < deadline) {
    const { capture } = await captureOnce(paneId, "unknown");
    const agentPid = agentIn(capture);
    const childSeen = capture.status === "observed"
      && capture.processes.some((member) => member.parentPid === agentPid);
    if (agentPid !== undefined && (!withChild || childSeen)) {
      return agentPid;
    }
    await sleep(POLL_INTERVAL_MS);
  }
  throw new Error(`no Node agent under the shell of pane ${paneId} appeared`);
}

/** Windows refuses to remove a directory a just-exited shell still held; rmSync retries that. */
function removeDirectory(directory: string): void {
  rmSync(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
}

async function waitForAbsent(pid: number): Promise<number> {
  const startedAt = performance.now();
  while (performance.now() - startedAt < POLL_LIMIT_MS) {
    const rows = await readTable();
    if (!rows.some((row) => row.pid === pid)) {
      return round(performance.now() - startedAt);
    }
    await sleep(POLL_INTERVAL_MS);
  }
  return -1;
}

function writeFixtureScripts(directory: string): { survivor: string; idle: string; quick: string } {
  const survivor = join(directory, "survivor-agent.mjs");
  writeFileSync(survivor, [
    "import { spawn } from 'node:child_process';",
    "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore', windowsHide: true });",
    "child.unref();",
    "console.log(`survivor-agent ${process.pid} started detached child ${child.pid}`);",
    "setInterval(() => {}, 1000);",
    "",
  ].join("\n"));
  const idle = join(directory, "idle-agent.mjs");
  writeFileSync(idle, "console.log(`idle-agent ${process.pid}`);\nsetInterval(() => {}, 1000);\n");
  const quick = join(directory, "quick-agent.mjs");
  writeFileSync(quick, "console.log(`quick-agent ${process.pid}`);\nsetTimeout(() => {}, 4000);\n");
  return { survivor, idle, quick };
}

function nodeCommand(script: string): string {
  return `node "${script}"`;
}

type PidReading = Readonly<{
  pid: number;
  basename: string | undefined;
  label: string;
  captured: Readonly<{ kind: string; startedAtMs?: number; state?: string }>;
  reread: Readonly<{ kind: string; startedAtMs?: number; state?: string }>;
  reading: "gone" | "gone-reused" | "zombie" | "running" | "unobserved";
}>;

/** The probe's own reading of both reads per pid, recorded beside the raw start times. */
function readPids(capture: ProcessCapture, rows: readonly ProcessTableRow[]): PidReading[] {
  if (capture.status !== "observed") {
    return [];
  }
  const rereadByPid = new Map(rows.filter((row) => row.pid !== undefined).map((row) => [row.pid as number, row]));
  return capture.processes.map((member) => {
    const row = rereadByPid.get(member.pid);
    const captured = member.identity.kind === "valid"
      ? { kind: "valid", startedAtMs: member.identity.startedAtMs, ...(member.identity.state === undefined ? {} : { state: member.identity.state }) }
      : { kind: "unread" };
    const reread = row === undefined
      ? { kind: "absent" }
      : row.kind === "valid"
        ? { kind: "valid", startedAtMs: row.startedAtMs, ...(row.state === undefined ? {} : { state: row.state }) }
        : { kind: "unread" };
    let reading: PidReading["reading"];
    if (member.identity.kind !== "valid" || (row !== undefined && row.kind !== "valid")) {
      reading = "unobserved";
    } else if (row === undefined) {
      reading = "gone";
    } else if (row.startedAtMs !== member.identity.startedAtMs) {
      reading = "gone-reused";
    } else if ((row.state ?? "").startsWith("Z")) {
      reading = "zombie";
    } else {
      reading = "running";
    }
    return {
      pid: member.pid,
      basename: member.identity.basename,
      label: member.label,
      captured,
      reread,
      reading,
    };
  });
}

async function timingMode(): Promise<Record<string, unknown>> {
  const directory = mkdtempSync(join(tmpdir(), "cai2039-timing-"));
  const scripts = writeFixtureScripts(directory);
  const { workspaceId, paneId } = await createWorkspace(homedir(), "cai2039-timing");
  try {
    await herdr(["pane", "run", paneId, nodeCommand(scripts.idle)]);
    await waitForAgent(paneId, false);
    const runs: Array<Record<string, unknown>> = [];
    for (let index = 0; index < options.runs; index += 1) {
      const timed = await captureOnce(paneId, "unknown");
      runs.push({
        run: index + 1,
        captureMs: timed.captureMs,
        processInfoMs: timed.processInfoMs,
        tableMs: timed.tableMs,
        tableRows: timed.tableRows,
        captureStatus: timed.capture.status,
        members: timed.capture.status === "observed" ? timed.capture.processes.length : 0,
      });
    }
    const sorted = runs.map((entry) => entry.captureMs as number).sort((left, right) => left - right);
    const percentile = (fraction: number): number =>
      sorted[Math.min(sorted.length - 1, Math.ceil(fraction * sorted.length) - 1)] as number;
    let rawTable: string | undefined;
    if (options.tableOut !== undefined) {
      writeFileSync(options.tableOut, await rawTableText(tableCommandFor(tablePlatform)));
      rawTable = options.tableOut;
    }
    return {
      mode: "timing",
      note: "processInfoMs goes through the herdr CLI, which adds a process start the connector's socket call does not pay",
      runs,
      summary: { count: sorted.length, p50: percentile(0.5), p95: percentile(0.95), max: sorted.at(-1) },
      command: tableCommandFor(tablePlatform),
      ...(rawTable === undefined ? {} : { rawTable }),
    };
  } finally {
    await closeWorkspace(workspaceId);
    removeDirectory(directory);
  }
}

async function killCase(script: string, marker: string, withChild: boolean): Promise<Record<string, unknown>> {
  const { workspaceId, paneId } = await createWorkspace(homedir(), `cai2039-${marker}`);
  let capture: TimedCapture | undefined;
  try {
    await herdr(["pane", "run", paneId, nodeCommand(script)]);
    const agentPid = await waitForAgent(paneId, withChild);
    capture = await captureOnce(paneId, "unknown");
    const closedAt = new Date().toISOString();
    await herdr(["pane", "close", paneId]);
    const agentGoneAfterMs = await waitForAbsent(agentPid);
    const rows = await readTable();
    const readings = readPids(capture.capture, rows);
    return {
      marker,
      paneId,
      processInfo: capture.processInfo,
      capture: capture.capture,
      captureMs: capture.captureMs,
      closedAt,
      agentPid,
      agentGoneAfterMs,
      readings,
      survivors: readings.filter((reading) => reading.reading === "running" || reading.reading === "zombie"),
    };
  } finally {
    await closeWorkspace(workspaceId).catch(() => undefined);
    if (capture?.capture.status === "observed") {
      // Only processes this probe's own throwaway pane started, still carrying their captured start.
      const rows = await readTable();
      for (const member of capture.capture.processes) {
        const row = rows.find((candidate) => candidate.pid === member.pid);
        if (member.identity.kind === "valid" && row?.kind === "valid"
          && row.startedAtMs === member.identity.startedAtMs && /^node(\.exe)?$/.test(row.basename)) {
          try {
            process.kill(member.pid);
          } catch {
            // Already gone.
          }
        }
      }
    }
  }
}

async function survivorMode(): Promise<Record<string, unknown>> {
  const directory = mkdtempSync(join(tmpdir(), "cai2039-survivor-"));
  const scripts = writeFixtureScripts(directory);
  try {
    const survivorCase = await killCase(scripts.survivor, "survivor-agent.mjs", true);
    const allGoneCase = await killCase(scripts.idle, "idle-agent.mjs", false);
    return { mode: "survivor", survivorCase, allGoneCase };
  } finally {
    removeDirectory(directory);
  }
}

async function codexMode(): Promise<Record<string, unknown>> {
  const { workspaceId, paneId } = await createWorkspace(homedir(), "cai2039-codex");
  try {
    const started = await herdr(["agent", "start", "cai2039-u2", "--kind", "codex", "--pane", paneId, "--timeout", "60000"]);
    await sleep(2_000);
    const timed = await captureOnce(paneId, "codex");
    const rows = await readTable();
    const members = timed.capture.status === "observed" ? timed.capture.processes : [];
    const tree = members.map((member) => ({
      pid: member.pid,
      parentPid: member.parentPid,
      basename: member.identity.basename,
      label: member.label,
    }));
    const nativeCodex = tree.filter((member) => /^codex(\.exe)?$/i.test(member.basename ?? ""));
    return {
      mode: "codex",
      started,
      processInfo: timed.processInfo,
      capture: timed.capture,
      tree,
      nativeCodexChildren: nativeCodex,
      tableRows: rows.length,
    };
  } finally {
    await closeWorkspace(workspaceId);
  }
}

async function git(args: readonly string[], cwd: string): Promise<string> {
  const result = await run("git", args, cwd);
  if (result.code !== 0) {
    throw new Error(`git ${args.join(" ")} exited ${String(result.code)}: ${result.stderr.trim()}`);
  }
  return result.stdout;
}

function contentHashes(root: string): Record<string, string> {
  const hashes = Object.create(null) as Record<string, string>;
  const visit = (directory: string): void => {
    for (const name of readdirSync(directory)) {
      const path = join(directory, name);
      if (name === ".git") {
        continue;
      }
      if (statSync(path).isDirectory()) {
        visit(path);
      } else {
        hashes[relative(root, path).replaceAll("\\", "/")] = createHash("sha256").update(readFileSync(path)).digest("hex");
      }
    }
  };
  visit(root);
  return hashes;
}

async function worktreeSnapshot(repository: string, worktree: string): Promise<Record<string, string>> {
  const hash = (text: string): string => createHash("sha256").update(text).digest("hex");
  const snapshot = Object.assign(Object.create(null) as Record<string, string>, {
    status: await git(["status", "--porcelain=v2", "--branch", "--untracked-files=all"], worktree),
    head: (await git(["rev-parse", "HEAD"], worktree)).trim(),
    branch: (await git(["rev-parse", "--abbrev-ref", "HEAD"], worktree)).trim(),
    index: hash(await git(["ls-files", "--stage"], worktree)),
    unstagedDiff: hash(await git(["diff"], worktree)),
    stagedDiff: hash(await git(["diff", "--cached"], worktree)),
    worktreeList: (await git(["worktree", "list", "--porcelain"], repository)).replaceAll(repository, "<repo>"),
  });
  for (const [path, digest] of Object.entries(contentHashes(worktree))) {
    snapshot[`file:${path}`] = digest;
  }
  return snapshot;
}

function changedKeys(before: Record<string, string>, after: Record<string, string>): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys].filter((key) => before[key] !== after[key]).sort();
}

async function worktreeCase(
  kind: "kill" | "control",
  scripts: { idle: string; quick: string },
  base: string,
): Promise<Record<string, unknown>> {
  const repository = join(base, `${kind}-repo`);
  const worktree = join(base, `${kind}-worktree`);
  await git(["init", "--quiet", "--initial-branch", "main", repository], base);
  await git(["config", "user.email", "probe@example.invalid"], repository);
  await git(["config", "user.name", "kill report probe"], repository);
  writeFileSync(join(repository, "tracked.txt"), "tracked\n");
  writeFileSync(join(repository, "staged.txt"), "staged\n");
  await git(["add", "."], repository);
  await git(["commit", "--quiet", "-m", "base"], repository);
  await git(["worktree", "add", "--quiet", "-b", "probe-branch", worktree], repository);
  writeFileSync(join(worktree, "tracked.txt"), "tracked, edited and not staged\n");
  writeFileSync(join(worktree, "staged.txt"), "staged, edited and staged\n");
  await git(["add", "staged.txt"], worktree);
  writeFileSync(join(worktree, "untracked.txt"), "untracked\n");

  const { workspaceId, paneId } = await createWorkspace(worktree, `cai2039-worktree-${kind}`);
  try {
    const script = kind === "kill" ? scripts.idle : scripts.quick;
    await herdr(["pane", "run", paneId, nodeCommand(script)]);
    const agentPid = await waitForAgent(paneId, false);
    const before = await worktreeSnapshot(repository, worktree);
    if (kind === "kill") {
      await herdr(["pane", "close", paneId]);
    }
    const agentGoneAfterMs = await waitForAbsent(agentPid);
    const after = await worktreeSnapshot(repository, worktree);
    return { kind, paneId, agentPid, agentGoneAfterMs, before, after, changed: changedKeys(before, after) };
  } finally {
    await closeWorkspace(workspaceId);
  }
}

async function worktreeMode(): Promise<Record<string, unknown>> {
  const base = mkdtempSync(join(tmpdir(), "cai2039-worktree-"));
  const scripts = writeFixtureScripts(base);
  try {
    const killed = await worktreeCase("kill", scripts, base);
    const control = await worktreeCase("control", scripts, base);
    const excluded = new Set(control.changed as string[]);
    const unexplained = (killed.changed as string[]).filter((key) => !excluded.has(key));
    return { mode: "worktree", killed, control, unexplained, verdict: unexplained.length === 0 ? "unchanged" : "changed" };
  } finally {
    removeDirectory(base);
  }
}

const modes = new Map<string, () => Promise<Record<string, unknown>>>([
  ["timing", timingMode],
  ["survivor", survivorMode],
  ["codex", codexMode],
  ["worktree", worktreeMode],
]);

const selected = modes.get(options.mode);
if (selected === undefined) {
  throw new Error(`unknown mode ${options.mode}`);
}
const report = {
  probe: "cai-2039 kill report",
  platform: process.platform,
  node: process.version,
  herdrSession: options.session ?? "default",
  startedAt: new Date().toISOString(),
  ...(await selected()),
  finishedAt: new Date().toISOString(),
};
writeFileSync(options.out, `${JSON.stringify(report, null, 2)}\n`);
process.stdout.write(`${JSON.stringify({ mode: options.mode, out: options.out, summary: (report as Record<string, unknown>).summary ?? null })}\n`);
