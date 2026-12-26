import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, open as openFile, opendir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { configSchema } from "@cairn/contract/config";
import { prepareMemberClaudeResume } from "../src/claude-profile-launch.ts";
import { fleetModeRecordPath, writeFleetModeRecord } from "../src/fleet-mode-record.ts";
import { directoryAliases } from "../src/sessions/aliases.ts";
import { claudeProjectKey, findClaudeSession, listClaudeSessions, type ClaudeSessionFileSystem } from "../src/sessions/claude.ts";
import { findCodexSession } from "../src/sessions/codex.ts";
import { createSessionLister } from "../src/sessions/index.ts";
import { CodexSessionElsewhere, SessionListRefusal, SessionSavedTwice } from "../src/sessions/types.ts";
import { CodexAppServerError, type CodexAppServerCall } from "../src/transcript/codex/app-server.ts";

const CHOSEN = "/srv/work/project";
const SESSION = "2186538d-088b-422f-986e-e12c20b01aaf";
const THREAD = "01a0edd0-1c70-7811-96b6-2015f4e5bb85";

function userRecord(cwd: string, text: string): string {
  return JSON.stringify({ type: "user", cwd, message: { role: "user", content: text } });
}

async function withClaudeHome(
  files: readonly Readonly<{ folder: string; sessionId: string; lines: readonly string[] }>[],
  run: (claudeHome: string) => Promise<void>,
): Promise<void> {
  const claudeHome = await mkdtemp(join(tmpdir(), "cairn-session-find-"));
  try {
    await mkdir(join(claudeHome, "projects"), { recursive: true });
    for (const file of files) {
      const folder = join(claudeHome, "projects", file.folder);
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, `${file.sessionId}.jsonl`), `${file.lines.join("\n")}\n`);
    }
    await run(claudeHome);
  } finally {
    await rm(claudeHome, { recursive: true, force: true });
  }
}

function findChosen(claudeHome: string, sessionId: string, overrides: Partial<Parameters<typeof findClaudeSession>[0]> = {}) {
  return findClaudeSession({
    claudeHome,
    sessionId,
    aliases: directoryAliases(CHOSEN, CHOSEN, "darwin"),
    resolvedDirectory: CHOSEN,
    platform: "darwin",
    signal: new AbortController().signal,
    ...overrides,
  });
}

void test("a Claude conversation is found when its file is in the folder's project and recorded that folder", async () => {
  await withClaudeHome([
    { folder: claudeProjectKey(CHOSEN), sessionId: SESSION, lines: [userRecord(CHOSEN, "hello")] },
  ], async (claudeHome) => {
    assert.equal(await findChosen(claudeHome, SESSION), true);
    assert.equal(await findChosen(claudeHome, "9d07e4dd-747e-45a5-bb6d-b001bb335e7c"), false, "another id");
  });
});

void test("a conversation moved into a Claude worktree remains listed and resumable from its recorded directory", async () => {
  await withClaudeHome([
    { folder: "-srv-work-project--claude-worktrees-mods", sessionId: SESSION, lines: [userRecord(CHOSEN, "keep this conversation")] },
    { folder: "-srv-work-project--claude-worktrees-other", sessionId: THREAD, lines: [userRecord("/srv/work/other", "foreign conversation")] },
    { folder: "-srv-work-project--claude-worktrees-empty", sessionId: "9d07e4dd-747e-45a5-bb6d-b001bb335e7c", lines: [] },
    { folder: "-srv-work-project--claude-worktrees-malformed", sessionId: "0f8f5d9e-3c2b-4a1d-9e8f-7a6b5c4d3e2f", lines: ["{broken"] },
  ], async (claudeHome) => {
    const result = await listClaudeSessions({
      claudeHome,
      aliases: [CHOSEN],
      resolvedDirectory: CHOSEN,
      platform: "darwin",
      signal: new AbortController().signal,
    });
    assert.deepEqual(result.entries.map((entry) => entry.sessionId), [SESSION]);
    assert.equal(result.unreadable, 2);
    assert.equal(await findChosen(claudeHome, SESSION), true);
    assert.equal(await findChosen(claudeHome, THREAD), false);
    assert.equal(await findChosen(claudeHome, "9d07e4dd-747e-45a5-bb6d-b001bb335e7c"), false);
    assert.equal(await findChosen(claudeHome, "0f8f5d9e-3c2b-4a1d-9e8f-7a6b5c4d3e2f"), false);
    assert.equal(await findChosen(claudeHome, "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"), false);
  });
});

void test("a Claude conversation recorded in another folder, or stored under another project, is not found", async () => {
  await withClaudeHome([
    { folder: claudeProjectKey(CHOSEN), sessionId: SESSION, lines: [userRecord("/srv/work/other", "moved here by hand")] },
    { folder: claudeProjectKey("/srv/work/other"), sessionId: THREAD, lines: [userRecord(CHOSEN, "wrong project")] },
  ], async (claudeHome) => {
    assert.equal(await findChosen(claudeHome, SESSION), false);
    assert.equal(await findChosen(claudeHome, THREAD), false);
  });
});

void test("a Claude conversation saved under /tmp is found from /private/tmp, as the list shows it", async () => {
  const chosen = "/private/tmp/project";
  await withClaudeHome([
    { folder: "-tmp-project", sessionId: SESSION, lines: [userRecord("/tmp/project", "logical")] },
  ], async (claudeHome) => {
    assert.equal(await findClaudeSession({
      claudeHome,
      sessionId: SESSION,
      aliases: directoryAliases(chosen, chosen, "darwin"),
      resolvedDirectory: chosen,
      platform: "darwin",
      signal: new AbortController().signal,
    }), true);
  });
});

void test("a Claude resume finds the one file that holds the ID, under any project and whatever it records", async () => {
  const moved = { folder: claudeProjectKey("/srv/work/lane"), sessionId: SESSION, lines: ["{never read"] };
  const find = (claudeHome: string, sessionId = SESSION) => createSessionLister({
    claudeHome, platform: "darwin", codexServer: { call: () => Promise.reject(new Error("Expected a Claude lookup")) },
  }).find({ kind: "claude", sessionId, aliases: directoryAliases(CHOSEN, CHOSEN, "darwin"), resolvedDirectory: CHOSEN,
    signal: new AbortController().signal, remainingMs: () => 1_000, gatewayRoute: undefined });
  await withClaudeHome([moved], async (claudeHome) => {
    assert.equal(await find(claudeHome), true);
    assert.equal(await find(claudeHome, THREAD), false, "no file holds it");
  });
  await withClaudeHome([moved, { ...moved, folder: "-srv-work-copy" }], async (claudeHome) => {
    await assert.rejects(find(claudeHome), SessionSavedTwice, "saved more than once");
  });
});

void test("a Claude conversation whose file cannot be opened is refused, though it can be seen", async () => {
  await withClaudeHome([{ folder: "-srv-work-lane", sessionId: SESSION, lines: [userRecord(CHOSEN, "hello")] }], async (claudeHome) => {
    const lister = createSessionLister({ claudeHome, platform: "darwin",
      codexServer: { call: () => Promise.reject(new Error("Expected a Claude lookup")) },
      claudeFileSystem: { readdir, opendir, lstat, realpath, open: () => Promise.reject(Object.assign(new Error("denied"), { code: "EACCES" })) } });
    await assert.rejects(lister.find({ kind: "claude", sessionId: SESSION, aliases: [CHOSEN], resolvedDirectory: CHOSEN,
      signal: new AbortController().signal, remainingMs: () => 1_000, gatewayRoute: undefined }), SessionListRefusal);
  });
});

void test("an unpinned standalone Claude resume starts at the original cwd after worktree deletion", {
  skip: process.platform === "win32" ? "Uses a POSIX executable fixture" : false,
}, async context => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-standalone-resume-")));
  context.after(async () => await rm(root, { recursive: true, force: true }));
  const cwd = join(root, "start");
  const worktreePath = join(cwd, ".claude", "worktrees", "deleted");
  const claudeHome = join(root, "claude");
  const folder = join(claudeHome, "projects", claudeProjectKey(worktreePath));
  await mkdir(worktreePath, { recursive: true });
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, `${SESSION}.jsonl`), [
    userRecord(cwd, "original"),
    JSON.stringify({ type: "worktree-state", sessionId: SESSION, worktreeSession: { originalCwd: cwd, worktreePath } }),
  ].join("\n"));
  await rm(worktreePath, { recursive: true });
  const executable = join(root, "claude-fixture.mts");
  await writeFile(executable, '#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\n'
    + 'writeFileSync("resumed.json", JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }));\n', { mode: 0o700 });
  assert.equal(writeFleetModeRecord(fleetModeRecordPath(root), { mode: "own-logins" }).written, true);
  const connector = configSchema.shape.connector.parse({
    paths: { stateRoot: root },
    uplink: { url: "ws://127.0.0.1:1", bindHost: "127.0.0.1", port: 1, credentialPath: join(root, "credential"),
      helloTimeoutMilliseconds: 1, keepaliveIntervalMilliseconds: 2, keepaliveTimeoutMilliseconds: 1,
      reconnectInitialDelayMilliseconds: 1, reconnectMaxDelayMilliseconds: 1 },
    daemon: { clientSocketUrl: "unix:///fixture", protocolVersion: 20, forkCommit: "0123456", helloTimeoutMilliseconds: 1, maxFrameBytes: 1024 },
    session: { defaultGeometryWidth: 120, defaultGeometryHeight: 40, maxPendingFrames: 256,
      maxPendingBytes: 1_048_576, reobserveBudget: 8, reobserveWindowMilliseconds: 60_000, baselineTimeoutMilliseconds: 5_000 },
  });
  assert.ok(connector);
  const launch = await prepareMemberClaudeResume(connector, { nodeId: "fixture", secret: "fixture" }, {
    sessionId: SESSION, cwd, executable, permissionMode: "default", signal: context.signal,
    environment: { ...process.env, CLAUDE_CONFIG_DIR: claudeHome },
    readApproval: () => assert.fail("Standalone resume must use its own login"),
  });
  assert.equal(launch.profile, "unpinned");
  assert.equal(await launch.start(), 0);
  assert.deepEqual(JSON.parse(await readFile(join(cwd, "resumed.json"), "utf8")), { cwd, args: ["--resume", SESSION] });

  // Nobody names a key to this resume, so a paid conversation starts nothing.
  await rm(join(cwd, "resumed.json"));
  await mkdir(join(root, "paid-sessions"), { recursive: true });
  await writeFile(join(root, "paid-sessions", SESSION), "work");
  await assert.rejects(async () => await launch.start(), /runs on paid key work\./u);
  await assert.rejects(readFile(join(cwd, "resumed.json")), /ENOENT/u);
});

void test("an unreadable Claude store is refused as unreadable, never reported as not found", async () => {
  const denied = (): Promise<never> => Promise.reject(Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }));
  const deniedProjects: ClaudeSessionFileSystem = { readdir: denied, opendir, lstat, open: openFile, realpath };
  const deniedFile: ClaudeSessionFileSystem = { readdir, opendir, lstat, open: denied, realpath };
  await withClaudeHome([
    { folder: claudeProjectKey(CHOSEN), sessionId: SESSION, lines: [userRecord(CHOSEN, "hello")] },
  ], async (claudeHome) => {
    for (const fileSystem of [deniedProjects, deniedFile]) {
      await assert.rejects(
        findChosen(claudeHome, SESSION, { fileSystem }),
        (error: unknown) => error instanceof SessionListRefusal && error.code === "reader-unavailable",
      );
    }
  });
});

function codexServer(answer: (request: CodexAppServerCall) => Promise<unknown>, calls: CodexAppServerCall[] = []) {
  return {
    call: (request: CodexAppServerCall): Promise<unknown> => {
      calls.push(request);
      return answer(request);
    },
  };
}

function findCodex(server: ReturnType<typeof codexServer>, aliases: readonly string[] = [CHOSEN]) {
  return findCodexSession({
    server,
    sessionId: THREAD,
    aliases,
    resolvedDirectory: CHOSEN,
    platform: "darwin",
    signal: new AbortController().signal,
    remainingMs: () => 10_000,
  });
}

void test("a Codex conversation is found by thread/read, metadata only, when its cwd is the chosen folder", async () => {
  const calls: CodexAppServerCall[] = [];
  const server = codexServer(() => Promise.resolve({ thread: { id: THREAD, cwd: CHOSEN } }), calls);
  assert.equal(await findCodex(server), true);
  assert.equal(calls[0]?.method, "thread/read");
  assert.deepEqual(calls[0]?.params, { threadId: THREAD, includeTurns: false });
});

void test("a Codex conversation recorded in another folder names that folder, and an alias of the folder is found", async (t) => {
  const existing = await mkdtemp(join(tmpdir(), "cairn-find-elsewhere-"));
  t.after(() => rm(existing, { recursive: true, force: true }));
  for (const cwd of [existing, "/srv/work/removed/"]) {
    await assert.rejects(
      findCodex(codexServer(() => Promise.resolve({ thread: { id: THREAD, cwd } }))),
      (error: unknown) => error instanceof CodexSessionElsewhere && !(error instanceof SessionListRefusal) && error.recordedFolder === cwd,
      cwd,
    );
  }
  const aliases = directoryAliases("/private/tmp/project", "/private/tmp/project", "darwin");
  assert.equal(await findCodexSession({
    server: codexServer(() => Promise.resolve({ thread: { id: THREAD, cwd: "/tmp/project" } })),
    sessionId: THREAD,
    aliases,
    resolvedDirectory: "/private/tmp/project",
    platform: "darwin",
    signal: new AbortController().signal,
    remainingMs: () => 10_000,
  }), true);
});

void test("Codex's thread-not-loaded answer is not found; any other failure is unreadable", async () => {
  // Recorded on codex-cli 0.160.1: an unknown id answers -32600 "thread not loaded" (probe/thread-read.txt).
  const notLoaded = codexServer(() => Promise.reject(new CodexAppServerError("rpc-error", "codex app-server refused thread/read: -32600", -32600)));
  assert.equal(await findCodex(notLoaded), false);
  for (const failure of [
    new CodexAppServerError("spawn-failed", "codex app-server could not start"),
    new CodexAppServerError("rpc-error", "codex app-server refused thread/read: -32603", -32603),
    new Error("socket closed"),
  ]) {
    await assert.rejects(
      findCodex(codexServer(() => Promise.reject(failure))),
      (error: unknown) => error instanceof SessionListRefusal && error.code === "reader-unavailable",
      failure.message,
    );
  }
  await assert.rejects(
    findCodex(codexServer(() => Promise.resolve({ thread: { id: THREAD } }))),
    (error: unknown) => error instanceof SessionListRefusal,
    "a reply with no cwd",
  );
});
