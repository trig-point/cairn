import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import fc from "fast-check";
import { directoryAliases } from "../src/sessions/aliases.ts";
import { listClaudeSessions } from "../src/sessions/claude.ts";
import { listCodexSessions } from "../src/sessions/codex.ts";
import type { CodexAppServerCall } from "../src/transcript/codex/app-server.ts";

const CHOSEN = "/srv/work/project";
// Written by hand, not derived: the folder Claude Code keeps CHOSEN's conversations in.
const CHOSEN_FOLDER = "-srv-work-project";
const CHOSEN_WORKTREE_FOLDER = "-srv-work-project--claude-worktrees-mods";
const FOLDERS = [CHOSEN_FOLDER, CHOSEN_WORKTREE_FOLDER, "-srv-work-other"] as const;
const DIRECTORIES = [CHOSEN, "/srv/work/other"] as const;
const BASE_SECONDS = 1_790_000_000;

const sessionFile = fc.record({
  folder: fc.constantFrom(...FOLDERS),
  cwd: fc.constantFrom(...DIRECTORIES),
  hasPrompt: fc.boolean(),
});

/** The oracle: every fixture file read whole, straight from disk, with no lister code involved. */
async function newestFromStore(claudeHome: string): Promise<string[]> {
  const sessions: Array<{ id: string; modifiedAtMs: number }> = [];
  for (const folderName of [CHOSEN_FOLDER, CHOSEN_WORKTREE_FOLDER]) {
    const folder = join(claudeHome, "projects", folderName);
    const names = await readdir(folder).catch(() => []);
    for (const name of names) {
      const path = join(folder, name);
      const records = (await readFile(path, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
      const cwd = records.find((record) => typeof record.cwd === "string")?.cwd;
      const hasPrompt = records.some((record) => record.type === "user");
      if (cwd === CHOSEN && hasPrompt) {
        sessions.push({ id: name.replace(/\.jsonl$/u, ""), modifiedAtMs: (await stat(path)).mtimeMs });
      }
    }
  }
  return sessions.sort((left, right) => right.modifiedAtMs - left.modifiedAtMs).slice(0, 20).map((session) => session.id);
}

void test("the Claude list is the newest-first prefix of the store's conversations for the chosen directory", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.uniqueArray(fc.integer({ min: 0, max: 100_000 }), { minLength: 0, maxLength: 30 }),
      fc.array(sessionFile, { minLength: 30, maxLength: 30 }),
      async (offsets, shapes) => {
        const claudeHome = await mkdtemp(join(tmpdir(), "cairn-session-property-"));
        try {
          await mkdir(join(claudeHome, "projects"), { recursive: true });
          for (const [index, offset] of offsets.entries()) {
            const shape = shapes[index]!;
            const folder = join(claudeHome, "projects", shape.folder);
            await mkdir(folder, { recursive: true });
            const path = join(folder, `00000000-0000-4000-8000-${index.toString().padStart(12, "0")}.jsonl`);
            const records = shape.hasPrompt
              ? [{ type: "user", cwd: shape.cwd, message: { content: `prompt ${index}` } }]
              : [{ type: "attachment", cwd: shape.cwd }];
            await writeFile(path, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
            await utimes(path, BASE_SECONDS + offset, BASE_SECONDS + offset);
          }
          const listed = await listClaudeSessions({
            claudeHome,
            aliases: directoryAliases(CHOSEN, CHOSEN, "darwin"),
            resolvedDirectory: CHOSEN,
            platform: "darwin",
            signal: new AbortController().signal,
          });
          assert.deepEqual(listed.entries.map((entry) => entry.sessionId), await newestFromStore(claudeHome));
          assert.equal(listed.complete, true);
        } finally {
          await rm(claudeHome, { recursive: true, force: true });
        }
      },
    ),
    { numRuns: 25 },
  );
});

type Thread = Readonly<{ id: string; updatedAt: number; cwd: string; preview: string }>;

void test("the Codex list is the most recently updated prefix of the index's threads for the chosen directory", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.uniqueArray(fc.integer({ min: 1, max: 1_000_000 }), { maxLength: 260 }),
      fc.array(fc.constantFrom(...DIRECTORIES), { minLength: 260, maxLength: 260 }),
      async (updatedTimes, directories) => {
        const threads: Thread[] = updatedTimes.map((updatedAt, index) => ({
          id: `thread-${index}`, updatedAt, cwd: directories[index]!, preview: `prompt ${index}`,
        }));
        const server = {
          call: (request: CodexAppServerCall): Promise<unknown> => {
            const params = request.params as { cwd: string[]; limit: number; cursor?: string };
            const matching = threads.filter((thread) => params.cwd.includes(thread.cwd))
              .sort((left, right) => right.updatedAt - left.updatedAt);
            const start = params.cursor === undefined ? 0 : Number(params.cursor);
            const next = start + params.limit;
            return Promise.resolve({ data: matching.slice(start, next), nextCursor: next < matching.length ? String(next) : null });
          },
        };
        const listed = await listCodexSessions({
          server, aliases: [CHOSEN], signal: new AbortController().signal, remainingMs: () => 10_000,
        });
        const expected = threads.filter((thread) => thread.cwd === CHOSEN)
          .sort((left, right) => right.updatedAt - left.updatedAt);
        assert.deepEqual(listed.entries.map((entry) => entry.sessionId), expected.slice(0, 20).map((thread) => thread.id));
        assert.equal(listed.olderCount, Math.max(0, expected.length - 20));
        assert.equal(listed.complete, true);
      },
    ),
    { numRuns: 100 },
  );
});
