import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

import {
  parseGeminiModelAndEffort,
  readGeminiSessionLaunch,
  readGeminiSessionVersion,
  readGeminiSettingsLaunch,
} from "../src/gemini-session-launch.ts";

const SESSION_ID = "02c4728f-ed12-48d3-a594-12a7e4beaf48";

void test("gemini session and settings readers parse display labels, transcript slugs, and effort suffixes", async () => {
  assert.deepEqual(parseGeminiModelAndEffort("Gemini 4 Neon (XHigh)"), { model: "gemini-4-neon", effort: "xhigh" });
  assert.deepEqual(parseGeminiModelAndEffort("gemini-4-neon-high"), { model: "gemini-4-neon", effort: "high" });
  assert.deepEqual(parseGeminiModelAndEffort("Gemini 4 Neon (None)"), { model: "gemini-4-neon" });
  assert.deepEqual(parseGeminiModelAndEffort("neon"), { model: "neon" });
  assert.deepEqual(parseGeminiModelAndEffort("--not-a-model"), {});

  const geminiHome = await mkdtemp(join(tmpdir(), "gemini-launch-"));
  try {
    assert.equal(await readGeminiSessionVersion({ sessionId: "not-a-uuid" }, { geminiHome }), "no-session-file");
    assert.equal(await readGeminiSessionVersion({ sessionId: SESSION_ID }, { geminiHome }), "absent");
    assert.deepEqual(await readGeminiSessionLaunch({ sessionId: SESSION_ID }, { geminiHome }), {});

    const logsDir = join(geminiHome, "brain", SESSION_ID, ".system_generated", "logs");
    await mkdir(logsDir, { recursive: true });
    await writeFile(join(logsDir, "transcript.jsonl"), [
      JSON.stringify({ type: "USER_INPUT", content: "hello" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", model: "gemini-4-neon-xhigh" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", model: "gemini-4-neon-medium" }),
      "not-json-tail",
    ].join("\n"));

    const version = await readGeminiSessionVersion({ sessionId: SESSION_ID }, { geminiHome });
    assert.ok(version !== undefined && version.includes(":"));
    assert.deepEqual(
      await readGeminiSessionLaunch({ sessionId: SESSION_ID }, { geminiHome }),
      { model: "gemini-4-neon", effort: "medium" },
    );

    await writeFile(join(geminiHome, "settings.json"), JSON.stringify({ model: "Gemini 4 Neon (XHigh)" }));
    assert.deepEqual(
      await readGeminiSettingsLaunch({ cwd: undefined, settingsFile: undefined }, { geminiHome }),
      { model: "gemini-4-neon", effort: "xhigh" },
    );
  } finally {
    await rm(geminiHome, { recursive: true, force: true });
  }
});
