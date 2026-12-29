import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { directoryAliases } from "../src/sessions/aliases.ts";
import { claudeProjectKey, findClaudeSession, listClaudeSessions } from "../src/sessions/claude.ts";
import { listCodexSessions } from "../src/sessions/codex.ts";
import type { CodexAppServerCall } from "../src/transcript/codex/app-server.ts";

const CHOSEN = "/srv/work/project";
const BASE_TIME_MS = Date.UTC(2026, 9, 1);

function sessionId(index: number): string {
  return `00000000-0000-4000-8000-${index.toString().padStart(12, "0")}`;
}

function userRecord(cwd: string, text: string): string {
  return JSON.stringify({ type: "user", cwd, message: { role: "user", content: text } });
}

type SessionFile = Readonly<{
  folder: string;
  index: number;
  modifiedAtMs: number;
  lines: readonly string[];
}>;

async function withClaudeHome(files: readonly SessionFile[], run: (claudeHome: string) => Promise<void>): Promise<void> {
  const claudeHome = await mkdtemp(join(tmpdir(), "cairn-session-list-"));
  try {
    for (const file of files) {
      const folder = join(claudeHome, "projects", file.folder);
      await mkdir(folder, { recursive: true });
      const path = join(folder, `${sessionId(file.index)}.jsonl`);
      await writeFile(path, `${file.lines.join("\n")}\n`);
      await utimes(path, file.modifiedAtMs / 1_000, file.modifiedAtMs / 1_000);
    }
    await mkdir(join(claudeHome, "projects"), { recursive: true });
    await run(claudeHome);
  } finally {
    await rm(claudeHome, { recursive: true, force: true });
  }
}

function listChosen(claudeHome: string, overrides: Partial<Parameters<typeof listClaudeSessions>[0]> = {}) {
  return listClaudeSessions({
    claudeHome,
    aliases: directoryAliases(CHOSEN, CHOSEN, "darwin"),
    resolvedDirectory: CHOSEN,
    platform: "darwin",
    signal: new AbortController().signal,
    ...overrides,
  });
}

void test("the project key matches the folder Claude Code 2.1.292 made for a path with a dot, an underscore and a space", () => {
  // Recorded on the Mac: cwd "/private/tmp/cai-2459 key.dot_under" was stored in this folder.
  assert.equal(claudeProjectKey("/private/tmp/cai-2459 key.dot_under"), "-private-tmp-cai-2459-key-dot-under");
  assert.equal(
    claudeProjectKey("D:\\work\\cai-2434-claude"),
    "D--work-cai-2434-claude",
  );
});

void test("Claude conversations come newest write first, each with a short title and its write time", async () => {
  const key = claudeProjectKey(CHOSEN);
  await withClaudeHome([
    { folder: key, index: 1, modifiedAtMs: BASE_TIME_MS + 1_000, lines: [userRecord(CHOSEN, "oldest prompt")] },
    { folder: key, index: 2, modifiedAtMs: BASE_TIME_MS + 3_000, lines: [userRecord(CHOSEN, "newest prompt")] },
    { folder: key, index: 3, modifiedAtMs: BASE_TIME_MS + 2_000, lines: [userRecord(CHOSEN, "middle prompt")] },
  ], async (claudeHome) => {
    const result = await listChosen(claudeHome);
    assert.deepEqual(result, {
      entries: [
        { sessionId: sessionId(2), title: "newest prompt", lastActiveAt: new Date(BASE_TIME_MS + 3_000).toISOString() },
        { sessionId: sessionId(3), title: "middle prompt", lastActiveAt: new Date(BASE_TIME_MS + 2_000).toISOString() },
        { sessionId: sessionId(1), title: "oldest prompt", lastActiveAt: new Date(BASE_TIME_MS + 1_000).toISOString() },
      ],
      olderCount: 0,
      complete: true,
      unreadable: 0,
    });
  });
});

void test("a rename beats Claude Code's own title, which beats the first prompt; command records are not prompts", async () => {
  const key = claudeProjectKey(CHOSEN);
  const commandPrompt = userRecord(CHOSEN, "<command-name>/model</command-name>");
  const metaPrompt = JSON.stringify({ type: "user", isMeta: true, cwd: CHOSEN, message: { content: "meta" } });
  await withClaudeHome([
    {
      folder: key, index: 1, modifiedAtMs: BASE_TIME_MS + 3_000,
      lines: [userRecord(CHOSEN, "prompt one"), JSON.stringify({ type: "ai-title", aiTitle: "Model title" }),
        JSON.stringify({ type: "custom-title", customTitle: "Renamed" })],
    },
    {
      folder: key, index: 2, modifiedAtMs: BASE_TIME_MS + 2_000,
      lines: [userRecord(CHOSEN, "prompt two"), JSON.stringify({ type: "ai-title", aiTitle: "Model title two" })],
    },
    {
      folder: key, index: 3, modifiedAtMs: BASE_TIME_MS + 1_000,
      lines: [commandPrompt, metaPrompt, userRecord(CHOSEN, [
        "first", "real", "prompt", "x".repeat(100),
      ].join("\n"))],
    },
  ], async (claudeHome) => {
    const titles = (await listChosen(claudeHome)).entries.map((entry) => entry.title);
    assert.deepEqual(titles, ["Renamed", "Model title two", `first real prompt ${"x".repeat(61)}…`]);
    assert.ok([...titles[2]!].length <= 80);
  });
});

void test("a first prompt's sender line is no part of a Claude or Codex title", async () => {
  const line = "[cairn-sender: orchestrator name=review-orch id=0123456789abcdef]";
  await withClaudeHome([{ folder: claudeProjectKey(CHOSEN), index: 1, modifiedAtMs: BASE_TIME_MS, lines: [userRecord(CHOSEN, `${line}\nBuild the page`)] }],
    async (claudeHome) => { assert.equal((await listChosen(claudeHome)).entries[0]?.title, "Build the page"); });
  const server = fakeCodexServer([
    { id: "thread-brief", updatedAt: 2, cwd: CHOSEN, preview: `${line}\nBuild the page` },
    { id: "thread-quoting", updatedAt: 1, cwd: CHOSEN, preview: `Explain ${line}` },
  ], []);
  assert.deepEqual((await listCodex(server)).entries.map(entry => entry.title), ["Build the page", `Explain ${line}`]);
});

void test("more than the bound lists the newest 20 and counts the rest as older", async () => {
  const key = claudeProjectKey(CHOSEN);
  const files = Array.from({ length: 25 }, (_, index) => ({
    folder: key, index, modifiedAtMs: BASE_TIME_MS + index * 1_000, lines: [userRecord(CHOSEN, `prompt ${index}`)],
  }));
  await withClaudeHome(files, async (claudeHome) => {
    const result = await listChosen(claudeHome);
    assert.equal(result.entries.length, 20);
    assert.equal(result.entries[0]?.title, "prompt 24");
    assert.equal(result.entries[19]?.title, "prompt 5");
    assert.equal(result.olderCount, 5);
    assert.equal(result.complete, true);
  });
});

void test("the /tmp and /private/tmp folders give one list", async () => {
  const chosen = "/private/tmp/project";
  await withClaudeHome([
    { folder: "-tmp-project", index: 1, modifiedAtMs: BASE_TIME_MS + 2_000, lines: [userRecord("/tmp/project", "logical")] },
    { folder: "-private-tmp-project", index: 2, modifiedAtMs: BASE_TIME_MS + 1_000, lines: [userRecord(chosen, "real")] },
    { folder: "-private-tmp-other", index: 3, modifiedAtMs: BASE_TIME_MS + 3_000, lines: [userRecord("/private/tmp/other", "other")] },
  ], async (claudeHome) => {
    for (const given of ["/tmp/project", chosen]) {
      const result = await listClaudeSessions({
        claudeHome,
        aliases: directoryAliases(given, chosen, "darwin"),
        resolvedDirectory: chosen,
        platform: "darwin",
        signal: new AbortController().signal,
      });
      assert.deepEqual(result.entries.map((entry) => entry.title), ["logical", "real"], given);
    }
  });
});

void test("a recorded cwd that resolves to the chosen directory through a link matches", async () => {
  await withClaudeHome([], async (claudeHome) => {
    const real = await realpath(claudeHome);
    const target = join(real, "target");
    await mkdir(target);
    const folder = join(claudeHome, "projects", claudeProjectKey(target));
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, `${sessionId(1)}.jsonl`), `${userRecord(join(real, "target", "."), "dotted spelling")}\n`);
    const result = await listClaudeSessions({
      claudeHome,
      aliases: directoryAliases(target, target, process.platform),
      resolvedDirectory: target,
      platform: process.platform,
      signal: new AbortController().signal,
    });
    assert.deepEqual(result.entries.map((entry) => entry.title), ["dotted spelling"]);
  });
});

void test("an empty directory, a missing folder and a missing store all give an empty, complete list", async () => {
  await withClaudeHome([], async (claudeHome) => {
    assert.deepEqual(await listChosen(claudeHome), { entries: [], olderCount: 0, complete: true, unreadable: 0 });
    assert.deepEqual(await listChosen(join(claudeHome, "absent")), { entries: [], olderCount: 0, complete: true, unreadable: 0 });
  });
  await withClaudeHome([{
    folder: claudeProjectKey(CHOSEN), index: 1, modifiedAtMs: BASE_TIME_MS,
    lines: [JSON.stringify({ type: "permission-mode", permissionMode: "default" }), JSON.stringify({ type: "attachment", cwd: CHOSEN })],
  }], async (claudeHome) => {
    assert.deepEqual(await listChosen(claudeHome), { entries: [], olderCount: 0, complete: true, unreadable: 0 });
  });
});

void test("malformed files are counted as unreadable and never stop the list", async () => {
  const key = claudeProjectKey(CHOSEN);
  await withClaudeHome([
    { folder: key, index: 1, modifiedAtMs: BASE_TIME_MS + 2_000, lines: ["not json", "{also not"] },
    { folder: key, index: 2, modifiedAtMs: BASE_TIME_MS + 1_000, lines: [userRecord(CHOSEN, "good")] },
  ], async (claudeHome) => {
    const result = await listChosen(claudeHome);
    assert.deepEqual(result.entries.map((entry) => entry.title), ["good"]);
    assert.equal(result.unreadable, 1);
  });
});

void test("pinned Claude lookup refuses a saved worktree outside the verified folder", async () => {
  const moved = (index: number) => JSON.stringify({
    type: "worktree-state", sessionId: sessionId(index), worktreeSession: { worktreePath: join(CHOSEN, "different") },
  });
  const reset = (index: number) => JSON.stringify({ type: "worktree-state", sessionId: sessionId(index), worktreeSession: null });
  await withClaudeHome([
    { folder: claudeProjectKey(CHOSEN), index: 1, modifiedAtMs: BASE_TIME_MS, lines: [userRecord(CHOSEN, "saved"), moved(1), reset(2)] },
    { folder: claudeProjectKey(CHOSEN), index: 2, modifiedAtMs: BASE_TIME_MS, lines: [userRecord(CHOSEN, "saved"), moved(2), reset(2)] },
  ], async (claudeHome) => {
    const lookup = (index: number, verifyResumeDirectory: boolean) => findClaudeSession({
      claudeHome, sessionId: sessionId(index), resolvedDirectory: CHOSEN, aliases: [CHOSEN],
      platform: process.platform, signal: new AbortController().signal, verifyResumeDirectory,
    });
    assert.equal(await lookup(1, false), true);
    await assert.rejects(lookup(1, true), /different worktree/u);
    assert.equal(await lookup(2, true), true, "the same-session reset reopens at the legacy start cwd");
  });
});

type ThreadFixture = Readonly<{ id: string; updatedAt: number; cwd: string; name?: string | null; preview?: string }>;

function fakeCodexServer(threads: readonly ThreadFixture[], calls: CodexAppServerCall[] = []) {
  return {
    call: (request: CodexAppServerCall): Promise<unknown> => {
      calls.push(request);
      const params = request.params as { cwd: string[]; limit: number; cursor?: string };
      const matching = threads
        .filter((thread) => params.cwd.includes(thread.cwd))
        .sort((left, right) => right.updatedAt - left.updatedAt);
      const start = params.cursor === undefined ? 0 : Number(params.cursor);
      const page = matching.slice(start, start + params.limit);
      const next = start + params.limit;
      return Promise.resolve({
        data: page.map((thread) => ({ name: null, preview: "", ...thread })),
        nextCursor: next < matching.length ? String(next) : null,
        backwardsCursor: null,
      });
    },
  };
}

function listCodex(server: ReturnType<typeof fakeCodexServer>, aliases: readonly string[] = [CHOSEN], codexSkills?: (cwd: string | undefined) => readonly string[]) {
  return listCodexSessions({ server, aliases, codexSkills, signal: new AbortController().signal, remainingMs: () => 10_000 });
}

void test("Codex conversations come from Codex's own index by last update, state database only", async () => {
  const calls: CodexAppServerCall[] = [];
  const server = fakeCodexServer([
    { id: "thread-old", updatedAt: 1_000, cwd: CHOSEN, preview: "old prompt" },
    { id: "thread-new", updatedAt: 3_000, cwd: CHOSEN, name: "Named thread", preview: "ignored" },
    { id: "thread-mid", updatedAt: 2_000, cwd: CHOSEN, preview: "z".repeat(120) },
    { id: "thread-blank", updatedAt: 500, cwd: CHOSEN, preview: "" },
    { id: "thread-other", updatedAt: 9_000, cwd: "/elsewhere", preview: "other" },
  ], calls);
  const result = await listCodex(server);
  assert.deepEqual(result, {
    entries: [
      { sessionId: "thread-new", title: "Named thread", lastActiveAt: new Date(3_000_000).toISOString() },
      { sessionId: "thread-mid", title: `${"z".repeat(79)}…`, lastActiveAt: new Date(2_000_000).toISOString() },
      { sessionId: "thread-old", title: "old prompt", lastActiveAt: new Date(1_000_000).toISOString() },
      { sessionId: "thread-blank", title: "Codex conversation", lastActiveAt: new Date(500_000).toISOString() },
    ],
    olderCount: 0,
    complete: true,
    unreadable: 0,
  });
  assert.deepEqual(calls[0]?.params, {
    cwd: [CHOSEN], sortKey: "updated_at", sortDirection: "desc", limit: 20, useStateDbOnly: true, modelProviders: [],
  });
});

void test("Codex aliases go to the index as one cwd filter, giving one list", async () => {
  const aliases = directoryAliases("/tmp/project", "/private/tmp/project", "darwin");
  const result = await listCodex(fakeCodexServer([
    { id: "thread-logical", updatedAt: 2, cwd: "/tmp/project", preview: "logical" },
    { id: "thread-real", updatedAt: 1, cwd: "/private/tmp/project", preview: "real" },
  ]), aliases);
  assert.deepEqual(result.entries.map((entry) => entry.sessionId), ["thread-logical", "thread-real"]);
});

void test("Codex history titles rewrite only known single-line dollar skills", async () => {
  const result = await listCodex(fakeCodexServer([
    { id: "skill", updatedAt: 6, cwd: CHOSEN, preview: "$Watch_1.0:beta" },
    { id: "image", updatedAt: 5, cwd: CHOSEN, preview: "$watch\n\nAttached image: /tmp/shot.png" },
    { id: "multiline", updatedAt: 4, cwd: CHOSEN, preview: "$watch\nsecond line" },
    { id: "envpath", updatedAt: 3, cwd: CHOSEN, preview: "$path is set" },
    { id: "native", updatedAt: 2, cwd: CHOSEN, preview: "$status" },
  ]), [CHOSEN], () => ["/watch", "/Watch_1.0:beta", "/status"]);
  assert.deepEqual(result.entries.map((entry) => entry.title), [
    "/Watch_1.0:beta", "/watch Attached image: /tmp/shot.png", "$watch second line", "$path is set", "$status",
  ]);
});
