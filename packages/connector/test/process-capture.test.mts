import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { posix } from "node:path";
import test from "node:test";
import {
  captureProcessTree,
  paneProcessInfoFrom,
  switchWindowsBranch,
  type CaptureAgentKind,
  type IdentityPlatform,
  type PaneProcessInfo,
  type ProcessCapture,
} from "../src/process-capture.ts";
import type { ProcessTableRow } from "../src/process-table.ts";

function fixtureInfo(name: string): PaneProcessInfo {
  const text = readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8");
  const parsed = JSON.parse(text) as { result: { process_info: Record<string, unknown> } };
  return paneProcessInfoFrom(parsed.result.process_info);
}

/** A captured foreground process, so install paths come from the committed captures. */
function fixtureForeground(name: string, pid: number): PaneProcessInfo["foreground"][number] {
  const process = fixtureInfo(name).foreground.find((candidate) => candidate.pid === pid);
  assert.ok(process !== undefined, `${name} has no foreground pid ${String(pid)}`);
  return process;
}

function valid(pid: number, parentPid: number, basename: string, state = "S+"): ProcessTableRow {
  return { kind: "valid", pid, parentPid, startedAtMs: 1_790_000_000_000 + pid * 1_000, state, basename };
}

/** A machine table: unrelated processes around the pane's tree, which the capture must leave out. */
function table(...treeRows: readonly ProcessTableRow[]): ProcessTableRow[] {
  return [valid(1, 1, "init"), valid(500, 1, "herdr"), valid(900, 1, "unrelated"), valid(901, 900, "unrelated-child"), ...treeRows];
}

/** Later than every start time in the rows and fixtures here. */
const CAPTURED_AT_MS = Date.UTC(2026, 9, 1);

void test("Windows Muse identifies the root Muse under a shell-only foreground", () => {
  const shellPid = 100;
  const info = { shellPid, foreground: [{ pid: shellPid, name: "pwsh.exe", argv: ["pwsh.exe"] }] };
  const binary = "MUSE-BIN-1.5.5-R11585.1.EXE";
  const tree = table(valid(shellPid, 500, "pwsh.exe"), valid(101, shellPid, "cmd.exe"),
    valid(102, 101, binary), valid(103, 102, binary));
  const rooted = capture(info, tree, "muse", "windows");
  assert.deepEqual(rooted.status === "observed" ? rooted.agent : undefined, { kind: "identified", pid: 102 });
  const ambiguous = capture(info, [...tree, valid(104, shellPid, binary)], "muse", "windows");
  assert.deepEqual(ambiguous.status === "observed" ? ambiguous.agent : undefined, { kind: "unknown", reason: "several-matches" });
  const reversed = capture(info, [...tree, valid(99, shellPid, binary)], "muse", "windows");
  assert.deepEqual(reversed.status === "observed" ? reversed.agent.kind : undefined, "unknown");
});

function capture(processInfo: PaneProcessInfo, rows: readonly ProcessTableRow[], agentKind: CaptureAgentKind, platform: IdentityPlatform, maxProcesses = 64): ProcessCapture {
  return captureProcessTree({ processInfo, rows, agentKind, platform, maxProcesses, capturedAtMs: CAPTURED_AT_MS, startResolutionMs: 1_000 });
}

function labels(result: ProcessCapture): Array<[number, string]> {
  assert.equal(result.status, "observed", JSON.stringify(result));
  return result.status === "observed"
    ? result.processes.map((member) => [member.pid, member.label])
    : [];
}

void test("Mac Claude: the versioned install path identifies pid 45428 as the agent", () => {
  const info = fixtureInfo("process-info-mac-claude-cli");
  const shell = info.shellPid as number;
  const result = capture(info, table(valid(shell, 500, "zsh"), valid(45428, shell, "2.1.282")), "claude", "mac");
  assert.deepEqual(result.status === "observed" ? result.agent : undefined, { kind: "identified", pid: 45428 });
  assert.deepEqual(labels(result), [[shell, "other-process-in-pane"], [45428, "agent"]]);
});

void test("Mac Antigravity below the shell's child requires the installed executable, not a similar name", () => {
  const installed = posix.join(userInfo().homedir, ".local", "bin", "agy");
  for (const [name, executable] of [["agy", installed], ["antigravity-agy", installed], ["agy", "/tmp/agy"], ["agy", "agy"], ["agy", "/tmp/lookalike/.local/bin/agy"]] as const) {
    const info = { shellPid: 100, foreground: [{ pid: 102, name, argv: [executable] }] };
    const result = capture(info, table(valid(100, 500, "zsh"), valid(101, 100, "node"), valid(102, 101, name)), "gemini", "mac");
    assert.deepEqual(result.status === "observed" ? result.agent : undefined, name === "agy" && executable === installed && posix.isAbsolute(installed)
      ? { kind: "identified", pid: 102, provider: "antigravity" }
      : { kind: "unknown", reason: "no-match" }, `${name}: ${executable === installed ? "default install" : executable}`);
  }
});

void test("Mac Antigravity that is the shell's child is the agent, started by its name or its path", () => {
  const installed = posix.join(userInfo().homedir, ".local", "bin", "agy");
  for (const executable of ["agy", installed]) {
    const info = { shellPid: 100, foreground: [{ pid: 101, name: "agy", argv: [executable, "--dangerously-skip-permissions"] }] };
    const result = capture(info, table(valid(100, 500, "zsh"), valid(101, 100, "agy")), "gemini", "mac");
    assert.deepEqual(result.status === "observed" ? result.agent : undefined,
      { kind: "identified", pid: 101, provider: "antigravity" }, executable === "agy" ? "by name" : "by path");
  }
});

void test("a Mac Antigravity name outside the pane or beside another is not the agent", () => {
  const info = { shellPid: 100, foreground: [101, 102].map((pid) => ({ pid, name: "agy", argv: ["agy"] })) };
  const outside = capture(info, table(valid(100, 500, "zsh"), valid(101, 900, "agy")), "gemini", "mac");
  assert.deepEqual(outside.status === "observed" ? outside.agent : undefined, { kind: "unknown", reason: "no-match" });
  const twice = capture(info, table(valid(100, 500, "zsh"), valid(101, 100, "agy"), valid(102, 100, "agy")), "gemini", "mac");
  assert.deepEqual(twice.status === "observed" ? twice.agent : undefined, { kind: "unknown", reason: "several-matches" });
});

void test("a Mac Antigravity shell child with no foreground entry stays unknown", () => {
  // A suspended gateway agy leaves the shell in front, so nothing shows how it was started.
  const info = { shellPid: 100, foreground: [{ pid: 100, name: "zsh", argv: ["-zsh"] }] };
  const result = capture(info, table(valid(100, 500, "zsh"), valid(101, 100, "agy", "T")), "gemini", "mac");
  assert.deepEqual(result.status === "observed" ? result.agent : undefined, { kind: "unknown", reason: "no-match" });
});

void test("Windows Antigravity requires the installed agy.exe path", () => {
  const installed = "C:\\fixture\\profile\\AppData\\Local\\agy\\bin\\agy.exe";
  for (const [name, executable] of [["agy.exe", installed], ["agy.exe", "C:\\Temp\\agy\\bin\\agy.exe"], ["other.exe", installed]] as const) {
    const info = { shellPid: 100, foreground: [{ pid: 101, name, argv: [executable] }] };
    const result = capture(info, table(valid(100, 500, "pwsh.exe"), valid(101, 100, name)), "gemini", "windows");
    assert.deepEqual(
      result.status === "observed" ? result.agent : undefined,
      name === "agy.exe" && executable === installed
        ? { kind: "identified", pid: 101, provider: "antigravity" }
        : { kind: "unknown", reason: "no-match" },
      `${name}: ${executable}`,
    );
  }
});

void test("Mac Codex: the native binary 19253 is the agent and its bun launcher 18289 is the launcher", () => {
  const info = fixtureInfo("process-info-mac-codex-cli");
  const shell = info.shellPid as number;
  const result = capture(
    info,
    table(valid(shell, 500, "zsh"), valid(18289, shell, "node"), valid(19253, 18289, "codex")),
    "codex",
    "mac",
  );
  assert.deepEqual(result.status === "observed" ? result.agent : undefined, { kind: "identified", pid: 19253 });
  assert.deepEqual(labels(result), [[shell, "other-process-in-pane"], [18289, "launcher"], [19253, "agent"]]);
});

void test("Windows Claude: claude.exe identifies pid 113248; a process well older than the shell holding its reused pid stays out, one a clock step could explain stays in", () => {
  const info = fixtureInfo("process-info-windows-claude-cli");
  const shell = info.shellPid as number;
  const result = capture(info, table({ kind: "valid", pid: shell, parentPid: 500, startedAtMs: 1_790_000_000_000, state: undefined, basename: "pwsh.exe" }, valid(113248, shell, "claude.exe"), ...[[7888, 3_600_000], [113300, 30_000]].map(([pid, ageMs]): ProcessTableRow => ({ kind: "valid", pid: pid!, parentPid: shell, startedAtMs: 1_790_000_000_000 - ageMs!, state: undefined, basename: "OneDrive.Sync.Service.exe" }))), "claude", "windows");
  assert.deepEqual(result.status === "observed" ? [result.agent, labels(result).map(([pid]) => pid)] : undefined, [{ kind: "identified", pid: 113248 }, [shell, 113248, 113300]]);
});

void test("Windows Codex has no agent entry, so its identity is unknown and every member's relationship is unknown", () => {
  const info = fixtureInfo("process-info-windows-codex-cli");
  const shell = info.shellPid as number;
  const result = capture(info, table(valid(shell, 500, "pwsh.exe"), valid(21908, shell, "node.exe")), "codex", "windows");
  assert.deepEqual(result.status === "observed" ? result.agent : undefined, { kind: "unknown", reason: "no-agent-entry" });
  assert.deepEqual(labels(result), [[shell, "relationship-unknown"], [21908, "relationship-unknown"]]);
});

void test("a nested foreground command under the agent is labelled as started by the agent", () => {
  const info: PaneProcessInfo = {
    shellPid: 28600,
    foreground: [
      { ...fixtureForeground("process-info-windows-claude-cli", 113248), pid: 45816 },
      { pid: 46000, name: "powershell.exe", argv: ["powershell", "-Command", "Start-Process timeout"] },
    ],
  };
  const result = capture(info, table(
    valid(28600, 500, "pwsh.exe"),
    valid(45816, 28600, "claude.exe"),
    valid(46000, 45816, "powershell.exe"),
    valid(46010, 46000, "timeout.exe"),
    valid(47000, 28600, "conhost.exe"),
  ), "claude", "windows");
  assert.deepEqual(labels(result), [
    [28600, "other-process-in-pane"],
    [45816, "agent"],
    [47000, "other-process-in-pane"],
    [46000, "started-by-agent"],
    [46010, "started-by-agent"],
  ]);
});

void test("a Windows switch keeps the shell and wrapper and refuses a second branch", () => {
  const shell = 2_000;
  const wrapper = 2_010;
  const claude = 2_020;
  const child = 2_030;
  const editor = 2_040;
  const info = { shellPid: shell, foreground: [] };
  const rows = table(valid(shell, 500, "pwsh"), valid(wrapper, shell, "wrapper"), valid(claude, wrapper, "claude"),
    valid(child, claude, "worker"));
  const check = (extra: readonly ProcessTableRow[] = []) => {
    const result = capture(info, [...rows, ...extra], "unknown", "windows");
    assert.equal(result.status, "observed");
    return switchWindowsBranch(result, claude);
  };
  assert.deepEqual(check(), [{ pid: child, startedAtMs: 1_790_000_000_000 + child * 1_000 }]);
  assert.equal(check([valid(editor, shell, "editor")]), "outside");
  assert.equal(check([valid(editor, wrapper, "editor")]), "outside");
});

void test("a member started within two start-time units of the capture is unread; one started earlier keeps its identity", () => {
  const capturedAtMs = Date.UTC(2026, 8, 27, 21, 0, 0, 400);
  const cases = [
    { platform: "windows" as const, startResolutionMs: 0.001, recentStartMs: capturedAtMs - 0.001, olderStartMs: capturedAtMs - 1 },
    { platform: "mac" as const, startResolutionMs: 1_000, recentStartMs: capturedAtMs - 1_400, olderStartMs: capturedAtMs - 2_400 },
  ];
  for (const { platform, startResolutionMs, recentStartMs, olderStartMs } of cases) {
    const result = captureProcessTree({
      processInfo: { shellPid: 10, foreground: [] },
      rows: [
        { kind: "valid", pid: 10, parentPid: 1, startedAtMs: olderStartMs, state: undefined, basename: "shell" },
        { kind: "valid", pid: 11, parentPid: 10, startedAtMs: recentStartMs, state: undefined, basename: "node" },
      ],
      agentKind: "unknown",
      platform,
      maxProcesses: 64,
      capturedAtMs,
      startResolutionMs,
    });
    assert.ok(result.status === "observed", JSON.stringify(result));
    assert.deepEqual(result.processes.map((member) => [member.pid, member.identity]), [
      [10, { kind: "valid", startedAtMs: olderStartMs, state: undefined, basename: "shell" }],
      [11, { kind: "unread", reason: "started-within-resolution-of-capture", basename: "node" }],
    ], platform);
  }
});

void test("Mac Claude: the running command name identifies the symlink-launched agent", () => {
  const result = capture({
    shellPid: 72375,
    foreground: [
      { pid: 72380, name: "2.1.310", argv: ["2.1.310"] },
      { pid: 72412, name: "caffeinate", argv: ["caffeinate", "-i"] },
    ],
  }, table(valid(72375, 500, "-zsh"), valid(72380, 72375, "claude"), valid(72412, 72380, "caffeinate")), "claude", "mac");
  assert.deepEqual(result.status === "observed" ? result.agent : undefined, { kind: "identified", pid: 72380 });
  assert.deepEqual(labels(result), [[72375, "other-process-in-pane"], [72380, "agent"], [72412, "started-by-agent"]]);
});

void test("Mac Claude: process-table identification refuses nested and ambiguous candidates", () => {
  const info: PaneProcessInfo = { shellPid: 72375, foreground: [] };
  for (const rows of [
    table(valid(72375, 500, "-zsh"), valid(72380, 72375, "wrapper"), valid(72412, 72380, "claude")),
    table(valid(72375, 500, "-zsh"), valid(72380, 72375, "claude"), valid(72412, 72375, "claude")),
  ]) {
    const result = capture(info, rows, "claude", "mac");
    assert.equal(result.status === "observed" ? result.agent.kind : undefined, "unknown");
  }
});

void test("a marked agy is a captured agent only with a verified foreground pid", () => {
  const info = { shellPid: 100, foreground: [{ pid: 101, name: "agy", argv: ["/tmp/cairn-agent-0f1e-a1B2c3/agy"] }] };
  const rows = table(valid(100, 500, "zsh"), valid(101, 100, "agy"));
  for (const platform of ["mac", "other"] as const) {
    const options = { processInfo: info, rows, agentKind: "gemini" as const, platform,
      maxProcesses: 64, capturedAtMs: CAPTURED_AT_MS, startResolutionMs: 1_000 };
    const verified = captureProcessTree({ ...options, verifiedGeminiPid: 101 });
    const unverified = captureProcessTree({ ...options });
    assert.deepEqual(verified.status === "observed" && verified.agent, { kind: "identified", pid: 101, provider: "antigravity" });
    assert.equal(unverified.status === "observed" && unverified.agent.kind, "unknown");
  }
});
