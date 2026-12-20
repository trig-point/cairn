import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";

import {
  claudeProjectDirectoryName,
  newestAssistantLaunch,
  readClaudeSessionLaunch,
} from "../src/claude-session-launch.ts";

// Record shapes from claude-cairn-orch's session file on 2026-10-05, conversation text removed:
// a real assistant answer, then a newer `<synthetic>` one, then a user turn and an attachment.
const SESSION_ID = "9ef52fe5-10a3-4b13-8210-98d751d676fa";
const SESSION_CWD = "/srv/cairn";
const fixtureUrl = new URL("fixtures/claude-session-resumed-orchestrator.jsonl", import.meta.url);

let claudeHome = "";
let sessionText = "";

before(async () => {
  claudeHome = await mkdtemp(join(tmpdir(), "claude-session-launch-"));
  sessionText = await readFile(fixtureUrl, "utf8");
});

after(async () => {
  await rm(claudeHome, { recursive: true, force: true });
});

async function writeSession(sessionId: string, cwd: string, text: string): Promise<void> {
  const directory = join(claudeHome, "projects", claudeProjectDirectoryName(cwd));
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, `${sessionId}.jsonl`), text);
}

void test("the project directory name matches the one Claude Code made for this lane's worktree", () => {
  // The oracle is the directory Claude Code made for this lane's worktree, with the home prefix
  // swapped for /srv/work: the dot in `.herdr` became a hyphen beside the slash's.
  assert.equal(
    claudeProjectDirectoryName("/srv/work/.herdr/worktrees/cairn/agent-cai-2429"),
    "-srv-work--herdr-worktrees-cairn-agent-cai-2429",
  );
});

void test("a resumed session reads the model and effort of its newest real answer", async () => {
  await writeSession(SESSION_ID, SESSION_CWD, sessionText);
  assert.deepEqual(
    await readClaudeSessionLaunch({ sessionId: SESSION_ID, cwd: SESSION_CWD }, { claudeHome }),
    { model: "claude-opus-5-5", effort: "high" },
  );
});

void test("a tail that starts mid-record still finds the newest answer", async () => {
  await writeSession(SESSION_ID, SESSION_CWD, sessionText);
  const lines = sessionText.trimEnd().split("\n");
  const fromAnswerOn = lines.slice(1).join("\n").length + 1;
  const launch = await readClaudeSessionLaunch(
    { sessionId: SESSION_ID, cwd: SESSION_CWD },
    { claudeHome, tailBytes: fromAnswerOn - 20 },
  );
  assert.deepEqual(launch, {}, "the answer's own line was cut, so nothing whole is left to read");
  assert.deepEqual(
    await readClaudeSessionLaunch({ sessionId: SESSION_ID, cwd: SESSION_CWD }, { claudeHome, tailBytes: fromAnswerOn }),
    { model: "claude-opus-5-5", effort: "high" },
  );
});

void test("a session with no file, or no answer yet, reads nothing", async () => {
  const otherSession = "00000000-0000-4000-8000-000000000000";
  assert.deepEqual(await readClaudeSessionLaunch({ sessionId: otherSession, cwd: "/nowhere" }, { claudeHome }), {});
  const userOnly = sessionText.split("\n").filter((line) => !line.includes('"type":"assistant"')).join("\n");
  await writeSession(otherSession, SESSION_CWD, userOnly);
  assert.deepEqual(await readClaudeSessionLaunch({ sessionId: otherSession, cwd: SESSION_CWD }, { claudeHome }), {});
});

void test("a session id that is not a UUID never becomes a path", async () => {
  await writeSession(SESSION_ID, SESSION_CWD, sessionText);
  const escaping = `../${claudeProjectDirectoryName(SESSION_CWD)}/${SESSION_ID}`;
  assert.deepEqual(await readClaudeSessionLaunch({ sessionId: escaping, cwd: "/tmp" }, { claudeHome }), {});
  assert.deepEqual(await readClaudeSessionLaunch({ sessionId: SESSION_ID, cwd: "" }, { claudeHome }), {});
});

void test("a subagent's sidechain answer never stands in for the agent's own model", async () => {
  // The suppressed sidechain capture's records, moved after the main answer; the subagent's model
  // and effort are changed so they cannot match the main answer by accident.
  const sidechain = (await readFile(new URL("fixtures/transcript/claude/suppressed/sidechain.jsonl", import.meta.url), "utf8"))
    .trimEnd()
    .split("\n")
    .map((line) => {
      const record = JSON.parse(line) as Record<string, unknown> & { message?: Record<string, unknown> };
      return record.type === "assistant"
        ? JSON.stringify({ ...record, effort: "low", message: { ...record.message, model: "claude-haiku-5-5" } })
        : line;
    });
  const lines = [...sessionText.trimEnd().split("\n"), ...sidechain];
  assert.deepEqual(newestAssistantLaunch(lines), { model: "claude-opus-5-5", effort: "high" });
});
