import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

import {
  geminiModelMismatch,
  hasGeminiStartupFooter,
  parseGeminiModelAndEffort,
  readGeminiNewestAnswer,
  readGeminiSubstitutedModel,
  sameGeminiPair,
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

void test("a model and an effort are compared as one pair, however agy spells it", () => {
  for (const [one, other, same] of [
    [{ model: "gemini-4-neon-high", effort: null }, { model: "gemini-4-neon", effort: "high" }, true],
    [{ model: "gemini-4-neon", effort: "high" }, { model: "gemini-4-neon", effort: "low" }, false],
    [{ model: "gemini-4-neon", effort: null }, { model: "gemini-4-neon", effort: "high" }, false],
    [{ model: "gemini-3.8-flash", effort: null }, { model: "gemini-3.8-flash", effort: null }, true],
    [{ model: "gemini-3.8-flash", effort: null }, { model: "gemini-4-neon", effort: null }, false],
  ] as const) assert.equal(sameGeminiPair(one, other), same, JSON.stringify([one, other]));
});

void test("the newest answer's model is read with its time, and without a time there is none", async (context) => {
  const geminiHome = await mkdtemp(join(tmpdir(), "cairn-gemini-answer-"));
  context.after(async () => await rm(geminiHome, { recursive: true, force: true }));
  const sessionId = "c0d0a14e-6c83-4ecd-9135-10f472c5874d";
  const logs = join(geminiHome, "brain", sessionId, ".system_generated", "logs");
  await mkdir(logs, { recursive: true });
  const write = async (...records: readonly object[]) => await writeFile(join(logs, "transcript.jsonl"),
    records.map((record) => JSON.stringify({ type: "PLANNER_RESPONSE", ...record })).join("\n"));
  const read = async () => await readGeminiNewestAnswer({ sessionId }, { geminiHome });
  assert.equal(await read(), undefined);
  await write({ model: "gemini-4-neon-low", created_at: "2026-12-01T10:00:00Z" },
    { model: "gemini-4-neon-high", created_at: "2026-12-01T11:00:00Z" });
  assert.deepEqual(await read(), { pair: { model: "gemini-4-neon", effort: "high" }, atMs: Date.parse("2026-12-01T11:00:00Z") });
  await write({ model: "gemini-4-neon-high" });
  assert.equal(await read(), undefined);
});

void test("gemini model mismatch flags the captured wrapped warning, ignores harmless not-recognized text, and passes clean starts", () => {
  const capturedMismatch = [
    "      ▄▀▀▄        Antigravity CLI 1.6.4",
    "     ▀▀▀▀▀▀       Gemini API key",
    "    ▀▀▀▀▀▀▀▀      Gemini 4 Neon (High)",
    "   ▄▀▀    ▀▀▄     /private/tmp/work",
    "  ▄▀▀      ▀▀▄",
    "⚠ Warning",
    '  ⎿  model gemini-3.1-flash-lite-preview is not recognized as a known model or custom model in settings. Using "Gemini',
    '     4 Neon (High)" instead.',
    "───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────",
    ">",
    "───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────",
    "? for shortcuts                                                                                    Gemini 4 Neon · high",
  ].join("\n");
  assert.equal(readGeminiSubstitutedModel(capturedMismatch), "Gemini 4 Neon (High)");
  assert.deepEqual(geminiModelMismatch(capturedMismatch, { model: "gemini-3.1-flash-lite-preview" }), {
    requestedModel: "gemini-3.1-flash-lite-preview",
    actualModel: "Gemini 4 Neon (High)",
  });
  assert.deepEqual(geminiModelMismatch(capturedMismatch, { model: "gemini-4-neon", effort: "medium" }), {
    requestedModel: "gemini-4-neon (medium)",
    actualModel: "Gemini 4 Neon (High)",
  });

  // Harmless "not recognized" text when the right model runs must not fail the start.
  const harmlessWithoutSubstitute = [
    "      ▄▀▀▄        Antigravity CLI 1.6.4",
    "⚠ Warning",
    "  ⎿  failed to resolve model: model gemini-4-hydrogen-high is not recognized",
    "────────────────────────────────────────────────────────────────────────────────",
    ">",
  ].join("\n");
  assert.equal(readGeminiSubstitutedModel(harmlessWithoutSubstitute), undefined);
  assert.equal(geminiModelMismatch(harmlessWithoutSubstitute, { model: "gemini-4-hydrogen", effort: "high" }), undefined);

  const harmlessSameModel = [
    "      ▄▀▀▄        Antigravity CLI 1.6.4",
    "⚠ Warning",
    '  ⎿  model gemini-4-neon-high is not recognized as a known model. Using "Gemini 4 Neon (High)" instead.',
    "────────────────────────────────────────────────────────────────────────────────",
    ">",
  ].join("\n");
  assert.equal(geminiModelMismatch(harmlessSameModel, { model: "gemini-4-neon", effort: "high" }), undefined);
  assert.equal(geminiModelMismatch(harmlessSameModel, { model: "gemini-4-neon-high" }), undefined);

  const cleanNeonMedium = [
    "      ▄▀▀▄        Antigravity CLI 1.6.4",
    "     ▀▀▀▀▀▀       Gemini API key",
    "    ▀▀▀▀▀▀▀▀      Gemini 4 Neon (Medium)",
    "────────────────────────────────────────────────────────────────────────────────",
    ">",
    "────────────────────────────────────────────────────────────────────────────────",
    "? for shortcuts                                           Gemini 4 Neon · medium",
  ].join("\n");
  const cleanHeliumLow = [
    "      ▄▀▀▄        Antigravity CLI 1.6.4",
    "     ▀▀▀▀▀▀       Gemini API key",
    "    ▀▀▀▀▀▀▀▀      gemini-helium-low",
    "────────────────────────────────────────────────────────────────────────────────",
    ">",
    "────────────────────────────────────────────────────────────────────────────────",
    "? for shortcuts                                                gemini-helium-low",
  ].join("\n");
  assert.equal(geminiModelMismatch(cleanNeonMedium, { model: "gemini-4-neon", effort: "medium" }), undefined);
  assert.equal(geminiModelMismatch(cleanHeliumLow, { model: "gemini-helium", effort: "low" }), undefined);
  assert.equal(geminiModelMismatch(capturedMismatch, {}), undefined);
  assert.equal(hasGeminiStartupFooter(cleanNeonMedium), true);
  assert.equal(hasGeminiStartupFooter("      ▄▀▀▄        Antigravity CLI 1.6.4\nesc to cancel   Gemini 4 Neon · high"), true);
  assert.equal(hasGeminiStartupFooter(harmlessWithoutSubstitute), false);

  // Only agy's warning decides: a footer showing another model without a warning is a good start.
  const footerOnlyOtherModel = [
    "      ▄▀▀▄        Antigravity CLI 1.6.4",
    "────────────────────────────────────────────────────────────────────────────────",
    ">",
    "────────────────────────────────────────────────────────────────────────────────",
    "? for shortcuts                                             Gemini 4 Neon · high",
  ].join("\n");
  assert.equal(geminiModelMismatch(footerOnlyOtherModel, { model: "gemini-3.1-flash-lite-preview" }), undefined);
  assert.equal(geminiModelMismatch(footerOnlyOtherModel, { model: "gemini-4-neon-medium" }), undefined);

  // A warning that appears after the first prompt does not count as a startup mismatch.
  const warningAfterPrompt = [
    "      ▄▀▀▄        Antigravity CLI 1.6.4",
    "> hello",
    "⚠ Warning",
    '  ⎿  model gemini-3.1-flash-lite-preview is not recognized. Using "Gemini 4 Neon (High)" instead.',
    "────────────────────────────────────────────────────────────────────────────────",
    ">",
    "────────────────────────────────────────────────────────────────────────────────",
    "? for shortcuts                                             Gemini 4 Neon · high",
  ].join("\n");
  assert.equal(readGeminiSubstitutedModel(warningAfterPrompt), undefined);
  assert.equal(geminiModelMismatch(warningAfterPrompt, { model: "gemini-3.1-flash-lite-preview" }), undefined);

  // Effort asked, but agy shows no level in its warning: a level that is not shown is no refusal.
  const noLevelWarning = [
    "      ▄▀▀▄        Antigravity CLI 1.6.4",
    "⚠ Warning",
    '  ⎿  model gemini-4-neon-medium is not recognized. Using "Gemini 4 Neon" instead.',
    "────────────────────────────────────────────────────────────────────────────────",
    ">",
  ].join("\n");
  assert.equal(geminiModelMismatch(noLevelWarning, { model: "gemini-4-neon", effort: "medium" }), undefined);

  // An earlier launch's warning above a clean restart in the same pane must not fail the new launch.
  const oldWarningThenCleanStart = `${capturedMismatch}\n${cleanNeonMedium}`;
  assert.equal(readGeminiSubstitutedModel(oldWarningThenCleanStart), undefined);
  assert.equal(geminiModelMismatch(oldWarningThenCleanStart, { model: "gemini-4-neon", effort: "medium" }), undefined);

  // A corner glyph line without agy's Warning header is not a startup warning.
  const cornerWithoutHeader = [
    "      ▄▀▀▄        Antigravity CLI 1.6.4",
    '  ⎿  model gemini-3.1-flash-lite-preview is not recognized. Using "Gemini 4 Neon (High)" instead.',
    "────────────────────────────────────────────────────────────────────────────────",
    ">",
  ].join("\n");
  assert.equal(readGeminiSubstitutedModel(cornerWithoutHeader), undefined);
});
