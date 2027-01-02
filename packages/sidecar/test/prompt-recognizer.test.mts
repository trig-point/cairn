import { strict as assert } from "node:assert";
import { readdirSync } from "node:fs";
import { test } from "node:test";
import type { SupportedAgentKind } from "@cairn/contract";
import { claudeFooterShowing, promptPermissionMode, recognizeClaudeDraft, recognizeEmptyPrompt, recognizeTurnInProgress } from "../src/answer/index.ts";
import * as answer from "../src/answer/index.ts";
import { readPromptFixture } from "./feed-question-harness.mts";

type FixtureReading = Readonly<{ fileName: string; agentKind: SupportedAgentKind; emptyPrompt: boolean; turnInProgress?: true; backgroundTask?: "running" | "unclear" | "passive" }>;

// Written out by hand from the captures' README, not derived from the recognizer.
const FIXTURE_READINGS: readonly FixtureReading[] = [
  { fileName: "agy-1.5.27-empty-plain.txt", agentKind: "gemini", emptyPrompt: true },
  { fileName: "agy-1.5.27-typed-plain.txt", agentKind: "gemini", emptyPrompt: false },
  { fileName: "agy-1.5.27-working-plain.txt", agentKind: "gemini", emptyPrompt: false, turnInProgress: true },
  { fileName: "agy-queued-turn-plain.txt", agentKind: "gemini", emptyPrompt: false, turnInProgress: true },
  { fileName: "agy-turn-ending-plain.txt", agentKind: "gemini", emptyPrompt: false },
  { fileName: "agy-mid-redraw-plain.txt", agentKind: "gemini", emptyPrompt: false },
  { fileName: "agy-1.5.27-done-plain.txt", agentKind: "gemini", emptyPrompt: true },
  { fileName: "agy-1.5.27-approval-plain.txt", agentKind: "gemini", emptyPrompt: false },
  { fileName: "agy-background-command-derived-plain.txt", agentKind: "gemini", emptyPrompt: true, backgroundTask: "running" },
  { fileName: "agy-background-subagent-derived-plain.txt", agentKind: "gemini", emptyPrompt: true, backgroundTask: "running" },
  { fileName: "agy-background-clipped-derived-plain.txt", agentKind: "gemini", emptyPrompt: true, backgroundTask: "unclear" },
  { fileName: "agy-background-failed-derived-plain.txt", agentKind: "gemini", emptyPrompt: true, backgroundTask: "unclear" },
  { fileName: "agy-background-draft-derived-plain.txt", agentKind: "gemini", emptyPrompt: false, backgroundTask: "running" },
  { fileName: "agy-background-hidden-derived-plain.txt", agentKind: "gemini", emptyPrompt: true, backgroundTask: "unclear" },
  { fileName: "agy-task-strip-plain.txt", agentKind: "gemini", emptyPrompt: true, backgroundTask: "passive" },
  { fileName: "agy-task-strip-queued-turn-plain.txt", agentKind: "gemini", emptyPrompt: false, turnInProgress: true },
  { fileName: "muse-1.4.25-empty-plain.txt", agentKind: "muse", emptyPrompt: true },
  { fileName: "muse-1.4.28-empty-plain.txt", agentKind: "muse", emptyPrompt: true },
  { fileName: "muse-1.5.5-ask-me-plain.txt", agentKind: "muse", emptyPrompt: true },
  { fileName: "muse-1.5.5-after-tool-idle-plain.txt", agentKind: "muse", emptyPrompt: true },
  { fileName: "muse-1.5.5-after-tool-working-plain.txt", agentKind: "muse", emptyPrompt: false },
  { fileName: "muse-1.5.5-mac-tip-ansi.txt", agentKind: "muse", emptyPrompt: true },
  { fileName: "muse-1.5.5-mac-draft-ansi.txt", agentKind: "muse", emptyPrompt: false },
  { fileName: "muse-1.5.5-mac-partial-ansi.txt", agentKind: "muse", emptyPrompt: false },
  { fileName: "muse-1.5.5-windows-empty-ansi.txt", agentKind: "muse", emptyPrompt: true },
  { fileName: "muse-1.5.5-windows-draft-ansi.txt", agentKind: "muse", emptyPrompt: false },
  { fileName: "muse-1.4.25-typed-plain.txt", agentKind: "muse", emptyPrompt: false },
  { fileName: "muse-1.4.25-working-plain.txt", agentKind: "muse", emptyPrompt: false },
  { fileName: "muse-1.4.25-done-plain.txt", agentKind: "muse", emptyPrompt: true },
  { fileName: "muse-1.4.25-approval-plain.txt", agentKind: "muse", emptyPrompt: false },
  { fileName: "claude-2.1.330-mac-exit-draft-plain.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-2.1.355-mac-exit-menu-ansi.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-2.1.357-windows-exit-menu-plain.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-2.1.358-windows-resume-picker-ansi.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-2.1.358-windows-named-idle-ansi.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-2.1.358-windows-named-draft-ansi.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-mac-idle.txt", agentKind: "claude", emptyPrompt: true },
  { fileName: "claude-mac-idle-pr-footer.txt", agentKind: "claude", emptyPrompt: true },
  { fileName: "claude-windows-idle.txt", agentKind: "claude", emptyPrompt: true },
  { fileName: "claude-2.1.355-mac-compact-next-idle-ansi.txt", agentKind: "claude", emptyPrompt: true },
  { fileName: "claude-2.1.355-mac-compact-percent-idle-ansi.txt", agentKind: "claude", emptyPrompt: true },
  { fileName: "claude-2.1.355-mac-compact-percent-turn-ansi.txt", agentKind: "claude", emptyPrompt: true },
  { fileName: "claude-2.1.319-mac-update-installed-plain.txt", agentKind: "claude", emptyPrompt: true },
  { fileName: "claude-2.1.319-windows-update-installed-plain.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-effort-label-idle-plain.txt", agentKind: "claude", emptyPrompt: true },
  { fileName: "claude-mac-fresh-suggestion-ansi.txt", agentKind: "claude", emptyPrompt: true },
  { fileName: "claude-mac-typed-suggestion-ansi.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-multi-question-menu-plain.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-single-question-plain.txt", agentKind: "claude", emptyPrompt: false },
  // Test contract corrected because: CAI-2416 adds open question menus, none of them an empty prompt.
  { fileName: "claude-free-text-menu-cursor-first-plain.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-free-text-menu-cursor-first-ansi.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-free-text-menu-cursor-free-text-plain.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-free-text-menu-cursor-free-text-ansi.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-free-text-menu-free-text-typed-plain.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-free-text-menu-free-text-typed-ansi.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-free-text-tabs-first-plain.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-free-text-tabs-first-ansi.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-free-text-tabs-typed-ansi.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-free-text-deploy-tabs-plain.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-free-text-deploy-tabs-ansi.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-free-text-tabs-field-selected-ansi.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-free-text-ordinary-label-plain.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-free-text-ordinary-label-ansi.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-free-text-ordinary-label-field-selected-plain.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-free-text-numbered-draft-plain.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-free-text-numbered-draft-ansi.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-free-text-slash-draft-plain.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-free-text-wrapped-draft-plain.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-free-text-full-width-question-first-plain.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-free-text-full-width-question-first-ansi.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-free-text-full-width-question-option-two-ansi.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-free-text-full-width-question-field-selected-plain.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-free-text-full-width-question-field-selected-ansi.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-free-text-full-width-question-draft-ansi.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-free-text-long-question-first-plain.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-free-text-long-question-field-selected-plain.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-2.1.294-free-text-first-plain.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-2.1.294-free-text-first-ansi.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-2.1.294-free-text-field-selected-plain.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-2.1.294-free-text-field-selected-ansi.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-2.1.294-free-text-three-lines-plain.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-2.1.294-free-text-three-lines-ansi.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-2.1.294-free-text-blank-line-plain.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-2.1.294-free-text-blank-line-ansi.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "codex-mac-idle-ansi.txt", agentKind: "codex", emptyPrompt: true },
  { fileName: "codex-mac-postturn-idle-ansi.txt", agentKind: "codex", emptyPrompt: true },
  { fileName: "codex-windows-idle-ansi.txt", agentKind: "codex", emptyPrompt: true },
  { fileName: "codex-mac-prose-question-0159-ansi.txt", agentKind: "codex", emptyPrompt: true },
  { fileName: "codex-mac-prose-question-0159-plain.txt", agentKind: "codex", emptyPrompt: false },
  { fileName: "codex-mac-prose-question-0159-no-tip-derived-ansi.txt", agentKind: "codex", emptyPrompt: true },
  { fileName: "codex-mac-prose-question-0159-no-tip-derived-plain.txt", agentKind: "codex", emptyPrompt: false },
  { fileName: "codex-mac-postanswer-0159-ansi.txt", agentKind: "codex", emptyPrompt: true },
  { fileName: "codex-mac-postanswer-0159-plain.txt", agentKind: "codex", emptyPrompt: false },
  { fileName: "codex-mac-idle-plain.txt", agentKind: "codex", emptyPrompt: false },
  { fileName: "codex-mac-approval-ansi.txt", agentKind: "codex", emptyPrompt: false },
  { fileName: "codex-windows-approval-ansi.txt", agentKind: "codex", emptyPrompt: false },
  { fileName: "codex-windows-approval-visible.txt", agentKind: "codex", emptyPrompt: false },
  { fileName: "codex-windows-queued-question-footer-plain.txt", agentKind: "codex", emptyPrompt: false },
  { fileName: "codex-windows-update-prompt-ansi.txt", agentKind: "codex", emptyPrompt: false },
  // CAI-2642: codex-cli 0.162.1 and Claude Code 2.1.296 idle screens read from live panes.
  { fileName: "codex-0.162.1-resumed-idle-ansi.txt", agentKind: "codex", emptyPrompt: true },
  { fileName: "codex-0.162.1-resumed-idle-plain.txt", agentKind: "codex", emptyPrompt: false },
  { fileName: "codex-0.172.0-resumed-inline-context-ansi.txt", agentKind: "codex", emptyPrompt: true },
  { fileName: "codex-0.171.0-inline-context-warning-ansi.txt", agentKind: "codex", emptyPrompt: true },
  { fileName: "codex-0.171.0-inline-context-warning-draft-ansi.txt", agentKind: "codex", emptyPrompt: false },
  { fileName: "codex-0.162.1-branch-status-idle-ansi.txt", agentKind: "codex", emptyPrompt: true },
  { fileName: "codex-0.162.1-branch-status-idle-plain.txt", agentKind: "codex", emptyPrompt: false },
  // CAI-2689: a question queued behind a working turn, collapsed to its footer and opened.
  { fileName: "codex-0.162.1-queued-question-collapsed-ansi.txt", agentKind: "codex", emptyPrompt: true },
  { fileName: "codex-0.162.1-queued-question-collapsed-plain.txt", agentKind: "codex", emptyPrompt: false },
  { fileName: "codex-0.162.1-queued-question-open-ansi.txt", agentKind: "codex", emptyPrompt: false },
  { fileName: "codex-0.162.1-queued-question-open-plain.txt", agentKind: "codex", emptyPrompt: false },
  { fileName: "codex-0.162.1-queued-question-long-collapsed-ansi.txt", agentKind: "codex", emptyPrompt: true },
  { fileName: "codex-0.162.1-queued-question-long-collapsed-plain.txt", agentKind: "codex", emptyPrompt: false },
  { fileName: "codex-0.162.1-queued-question-long-open-ansi.txt", agentKind: "codex", emptyPrompt: false },
  { fileName: "codex-0.162.1-queued-question-long-open-plain.txt", agentKind: "codex", emptyPrompt: false },
  { fileName: "codex-0.162.1-windows-queued-question-footer-only-ansi.txt", agentKind: "codex", emptyPrompt: true },
  { fileName: "codex-0.162.1-windows-queued-question-footer-only-plain.txt", agentKind: "codex", emptyPrompt: false },
  { fileName: "codex-0.162.1-windows-queued-question-open-ansi.txt", agentKind: "codex", emptyPrompt: false },
  { fileName: "codex-0.162.1-windows-queued-question-open-plain.txt", agentKind: "codex", emptyPrompt: false },
  { fileName: "codex-0.162.1-windows-queued-question-other-plain.txt", agentKind: "codex", emptyPrompt: false },
  // CAI-2955: codex-cli 0.162.1 scrolled away from the latest output, with new transcript activity.
  { fileName: "codex-0.162.1-new-activity-idle-ansi.txt", agentKind: "codex", emptyPrompt: true },
  { fileName: "codex-0.162.1-new-activity-idle-plain.txt", agentKind: "codex", emptyPrompt: false },
  // CAI-5499: codex-cli 0.174.0 on the M1 frames the composer in rules with no blank rows. A working turn
  // still shows an empty composer (it takes queued input), and a typed draft replaces the placeholder.
  { fileName: "codex-0.174.0-idle-ansi.txt", agentKind: "codex", emptyPrompt: true },
  { fileName: "codex-0.174.0-fresh-start-idle-ansi.txt", agentKind: "codex", emptyPrompt: true },
  { fileName: "codex-0.174.0-working-ansi.txt", agentKind: "codex", emptyPrompt: true },
  { fileName: "codex-0.174.0-draft-ansi.txt", agentKind: "codex", emptyPrompt: false },
  // The same completed question under each clock form, and the placeholder words typed as a draft.
  { fileName: "codex-0.174.0-question-12h-ansi.txt", agentKind: "codex", emptyPrompt: true },
  { fileName: "codex-0.174.0-question-24h-ansi.txt", agentKind: "codex", emptyPrompt: true },
  { fileName: "codex-0.174.0-question-placeholder-draft-ansi.txt", agentKind: "codex", emptyPrompt: false },
  { fileName: "codex-0.175.0-permissions-modal-ansi.txt", agentKind: "codex", emptyPrompt: false },
  { fileName: "codex-0.179.0-pasted-brief-ansi.txt", agentKind: "codex", emptyPrompt: false },
  // CAI-5499: codex-cli 0.169.1 on native Windows, the version Codex lanes run there today.
  { fileName: "codex-0.169.1-idle-ansi.txt", agentKind: "codex", emptyPrompt: true },
  { fileName: "codex-0.169.1-working-ansi.txt", agentKind: "codex", emptyPrompt: true },
  { fileName: "claude-2.1.296-auto-pr-idle-ansi.txt", agentKind: "claude", emptyPrompt: true },
  { fileName: "claude-2.1.296-auto-pr-idle-plain.txt", agentKind: "claude", emptyPrompt: true },
  { fileName: "claude-2.1.296-auto-shell-idle-ansi.txt", agentKind: "claude", emptyPrompt: true },
  { fileName: "claude-2.1.296-auto-shell-idle-plain.txt", agentKind: "claude", emptyPrompt: true },
  { fileName: "claude-2.1.354-windows-trust-ansi.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-2.1.354-windows-trust-plain.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-2.1.354-windows-worktree-exit-ansi.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-2.1.354-windows-worktree-exit-plain.txt", agentKind: "claude", emptyPrompt: false },
  { fileName: "claude-background-exit-plain.txt", agentKind: "claude", emptyPrompt: false },
];


void test("every captured prompt screen reads as the README says, and the table covers every capture", () => {
  const capturedFiles = readdirSync(new URL("./fixtures/prompt/", import.meta.url))
    .filter((fileName) => fileName.endsWith(".txt"))
    .sort();
  assert.deepEqual(capturedFiles, FIXTURE_READINGS.map((reading) => reading.fileName).sort());
  for (const reading of FIXTURE_READINGS) {
    assert.equal(
      recognizeEmptyPrompt(readPromptFixture(reading.fileName), reading.agentKind),
      reading.emptyPrompt,
      reading.fileName,
    );
    assert.equal(
      recognizeTurnInProgress(readPromptFixture(reading.fileName), reading.agentKind),
      reading.turnInProgress === true,
      `${reading.fileName} turn in progress`,
    );
    if (reading.backgroundTask !== undefined) {
      assert.equal(answer.classifyGeminiTaskStrip(readPromptFixture(reading.fileName)), reading.backgroundTask, reading.fileName);
    }
  }
  // The working footer is agy's own; another kind never reads it as a running turn.
  assert.equal(recognizeTurnInProgress(readPromptFixture("agy-1.5.27-working-plain.txt"), "muse"), false);
});

void test("the agent list keeps Muse working with a tip in its composer", () => {
  const tip = readPromptFixture("muse-1.5.5-mac-tip-ansi.txt");
  const working = readPromptFixture("muse-1.5.5-after-tool-working-plain.txt");
  const activity = working.split("\n").find(row => row.includes("esc to interrupt"));
  assert.ok(activity);
  assert.equal(answer.recognizeMuseWorkingEmptyPrompt(`${activity}\n${tip}`), true);
});

void test("a Gemini empty composer permits multiple styled background task rows", () => {
  const screen = readPromptFixture("agy-task-strip-plain.txt");
  const multipleTasks = screen
    .replace("  ● [01:16:54] 8m timer running", "  \u001b[32m●\u001b[0m [01:16:54] 8m timer running\n  ● [01:17:21] 5m timer running")
    .replace("1 task(s)", "2 task(s)");
  assert.notEqual(multipleTasks, screen);
  assert.equal(recognizeEmptyPrompt(multipleTasks, "gemini"), true);
});

void test("Gemini background recognition needs visible work in a complete bordered strip", () => {
  const passive = readPromptFixture("agy-task-strip-plain.txt");
  const [upper, composer, lower, timer, strip, footer] = passive.trimEnd().split("\n");
  assert.ok(upper && composer && lower && timer && strip && footer);
  const screen = (...rows: string[]) => rows.join("\n");
  const command = timer.replace("8m timer", "watch build");
  assert.equal(answer.classifyGeminiTaskStrip(passive.replace("8m", "1h 30m")), "passive");
  assert.equal(answer.classifyGeminiTaskStrip(passive.replace("8m timer", "cron (every 20 minutes)")), "passive");
  assert.equal(answer.classifyGeminiTaskStrip(screen(command, upper, composer, lower, timer, strip, footer)), "passive");
  assert.equal(answer.classifyGeminiTaskStrip(screen(upper, composer, lower, footer)), "unclear");
  assert.equal(answer.classifyGeminiTaskStrip(screen(upper, composer, lower, command, strip, footer.replace("1 task(s)", "2 tasks"))), "running");
  assert.equal(answer.classifyGeminiTaskStrip(screen(upper, composer, lower, command, timer, strip, footer.replace("1 task(s)", "2 task(s)"))), "running");
  assert.equal(answer.classifyGeminiTaskStrip(passive.replace("\n>\n", "\n> draft text\n")), "passive");
  assert.equal(answer.classifyGeminiTaskStrip(screen(upper, composer, lower, command, "+ 1 more", strip, footer)), undefined);
  assert.equal(answer.classifyGeminiTaskStrip(screen(upper, composer, lower, ...Array<string>(9).fill(command), strip, footer)), undefined);
  assert.equal(answer.classifyGeminiTaskStrip(screen(upper, composer, lower, "● missing timestamp running", strip, footer)), undefined);
});

void test("a clipped Gemini task footer cannot prove that every task is visible", () => {
  const strip = readPromptFixture("agy-task-strip-plain.txt");
  for (const suffix of ["2 task(s) · /tas…", "2 task(s) · /tas"]) {
    assert.equal(answer.classifyGeminiTaskStrip(strip.replace("1 task(s) · /tasks", suffix)), "unclear", suffix);
  }
});

void test("a clipped Gemini task label cannot prove that a task is active", () => {
  const strip = readPromptFixture("agy-task-strip-plain.txt");
  for (const label of ["tim… running", "tim... running"]) {
    assert.equal(answer.classifyGeminiTaskStrip(strip.replace("timer running", label)), "unclear", label);
  }
});

void test("a Gemini strip with a hard-clipped task count is unclear", () => {
  const passive = readPromptFixture("agy-task-strip-plain.txt");
  const clipped = passive.replace("1 task(s) · /tasks", "2 ta");
  assert.equal(answer.classifyGeminiTaskStrip(clipped), "unclear");
  assert.equal(answer.classifyGeminiTaskStrip(clipped.replace("8m timer", "watch build")), "unclear");
});

void test("Gemini keeps clipped passive prefixes unclear while recognizing a clipped shell command", () => {
  const strip = readPromptFixture("agy-task-strip-plain.txt");
  for (const label of ["...", "8m...", "8m tim...", "1h 30...", "cron...", "cron (..."]) {
    assert.equal(answer.classifyGeminiTaskStrip(strip.replace("8m timer", label)), "unclear", label);
  }
  assert.equal(answer.classifyGeminiTaskStrip(strip.replace("8m timer", "$cwd = ...")), "running");
});

void test("a Gemini footer can declare a task with no visible task rows", () => {
  const empty = readPromptFixture("agy-1.5.27-empty-plain.txt");
  const declared = empty.trimEnd() + " · 1 task · /tasks";
  assert.equal(answer.classifyGeminiTaskStrip(declared), "unclear");
  assert.equal(answer.geminiTaskStripShowing(declared), true);
  assert.equal(recognizeEmptyPrompt(declared, "gemini"), true);
});

void test("a clipped Gemini task declaration still counts as a task strip", () => {
  const empty = readPromptFixture("agy-1.5.27-empty-plain.txt").trimEnd();
  assert.equal(answer.geminiTaskStripShowing(empty), false);
  for (const suffix of [" · 1 ta", " · 1 ta..."]) {
    assert.equal(answer.geminiTaskStripShowing(empty + suffix), true, suffix);
  }
});

void test("a queued Gemini row under an idle footer rules out an empty prompt", () => {
  const empty = readPromptFixture("agy-1.5.27-empty-plain.txt");
  const queued = empty.replace(/^(─+)$/mu, "▸ queued message\n$1");
  assert.equal(recognizeEmptyPrompt(queued, "gemini"), false);
  assert.equal(recognizeTurnInProgress(queued, "gemini"), true);
});

void test("Gemini recognizes a running Go command with a package wildcard", () => {
  const strip = readPromptFixture("agy-task-strip-plain.txt");
  assert.equal(answer.classifyGeminiTaskStrip(strip.replace("8m timer", "go test ./...")), "running");
});

void test("Gemini task-strip recognition refuses screens without a proven empty composer", () => {
  const screen = readPromptFixture("agy-task-strip-plain.txt");
  const [upperRule, prompt, lowerRule, task, stripRule, footer] = screen.trimEnd().split(/\r?\n/u);
  assert.ok(upperRule && prompt && lowerRule && task && stripRule && footer);
  const controls = [
    ["typed input", [upperRule, "> hello", lowerRule, task, stripRule, footer]],
    ["active footer", [upperRule, prompt, lowerRule, task, stripRule, "esc to cancel    Gemini 4 Neon"]],
    ["active spinner", ["⣻  Generating...", "", upperRule, prompt, lowerRule, task, stripRule, footer]],
    ["mismatched task border", [upperRule, prompt, lowerRule, task, stripRule.slice(1), footer]],
    ["mismatched composer border", [upperRule.slice(1), prompt, lowerRule, task, stripRule, footer]],
    ["missing task border", [upperRule, prompt, lowerRule, task, footer]],
    ["empty strip", [upperRule, prompt, lowerRule, stripRule, footer]],
    ["oversized strip", [upperRule, prompt, lowerRule, ...Array<string>(9).fill(task), stripRule, footer]],
    ["prompt inside strip", [upperRule, prompt, lowerRule, task, "> hello", stripRule, footer]],
    ["spinner inside strip", [upperRule, prompt, lowerRule, task, "⣻  Generating...", stripRule, footer]],
    ["choice inside strip", [upperRule, prompt, lowerRule, "Run this command?", "> 1. Yes", stripRule, footer]],
    ["plain shell", ["PS C:\\project>"]],
    ["empty screen", []],
  ] as const;
  for (const [name, rows] of controls) {
    assert.equal(recognizeEmptyPrompt(rows.join("\n"), "gemini"), false, name);
  }
});

void test("a Gemini task strip of one or three rows reads as a turn under a turn footer and as idle under the idle footer", () => {
  const screen = readPromptFixture("agy-task-strip-queued-turn-plain.txt");
  const task = "  ● [11:10:22] cron (every 20 minutes) running";
  const queuedFooter = "  Press up to edit queued messages   ";
  assert.ok(screen.includes(task) && screen.includes(queuedFooter));
  const threeTasks = [task, "  ● [11:12:05] 8m timer running", "  ● [11:14:40] watch build running"].join("\n");
  const footers = [
    { footer: queuedFooter, turn: true },
    { footer: "esc to cancel   ", turn: true },
    { footer: "? for shortcuts   ", turn: false },
  ] as const;
  for (const { footer, turn } of footers) {
    for (const [strip, rows] of [[task, 1], [threeTasks, 3]] as const) {
      const variant = screen.replace(queuedFooter, footer).replace(task, strip);
      const name = `${footer.trim()} with ${rows} task row(s)`;
      assert.equal(recognizeTurnInProgress(variant, "gemini"), turn, `${name} turn`);
      assert.equal(recognizeEmptyPrompt(variant, "gemini"), !turn, `${name} empty prompt`);
    }
  }
});

void test("Gemini working evidence survives a task strip and a queued row above the composer", () => {
  const queued = readPromptFixture("agy-queued-turn-plain.txt");
  assert.equal(answer.recognizeGeminiWorkingEmptyPrompt(queued), true);
  const withIdleFooter = queued.replace("Press up to edit queued messages", "? for shortcuts");
  assert.equal(recognizeEmptyPrompt(withIdleFooter, "gemini"), false);
  assert.equal(recognizeTurnInProgress(withIdleFooter, "gemini"), true);
  assert.equal(recognizeTurnInProgress(withIdleFooter.replace(/^⣾.*\r?\n/mu, ""), "gemini"), true);
  const withStrip = readPromptFixture("agy-task-strip-plain.txt").replace("? for shortcuts", "esc to cancel  ");
  assert.equal(recognizeTurnInProgress(withStrip, "gemini"), true);
  assert.equal(answer.recognizeGeminiWorkingEmptyPrompt(withStrip), true);
});

void test("Gemini idle draft recognition requires a known idle footer without activity", () => {
  const typed = readPromptFixture("agy-1.5.27-typed-plain.txt");
  assert.equal(answer.recognizeGeminiIdleDraft(typed), true);
  const modelFooter = "Gemini 4 Neon · xhigh";
  assert.equal(answer.recognizeGeminiIdleDraft(typed.replace(modelFooter, `? for shortcuts  ${modelFooter}`)), true);
  for (const footer of ["Thread ready", "", `esc to cancel  ${modelFooter}`, `Press up to edit queued messages  ${modelFooter}`]) {
    assert.equal(answer.recognizeGeminiIdleDraft(typed.replace(modelFooter, footer)), false, footer);
  }
  for (const activity of ["⣾ Running command...", "▸ queued note..."]) {
    const active = typed.replace(/^(─+)\r?\n> draft text/mu, `${activity}\n$1\n> draft text`);
    assert.equal(answer.recognizeGeminiIdleDraft(active), false, activity);
  }
  const taskDraft = readPromptFixture("agy-task-strip-plain.txt")
    .replace(/\r?\n>\r?\n/u, "\n> hold this\n").replace(/^\? for shortcuts\s+/mu, "");
  assert.equal(answer.recognizeGeminiIdleDraft(taskDraft), true);
});

void test("Gemini exit confirmation recognizes the slash menu only without activity", () => {
  const exitDraft = (screen: string) => screen.replace(/\r?\n>\r?\n/u, "\n> /exit\n");
  const idle = exitDraft(readPromptFixture("agy-1.5.27-empty-plain.txt"));
  const menu = idle.replace(/^\? for shortcuts.*$/mu, [
    "> /exit              Exit the CLI", "  /explain-adjacent  Explain a new field to an expert", "",
    "  ↑/↓ Navigate · enter Select · tab Complete", "esc to cancel  Gemini 4 Neon",
  ].join("\n"));
  assert.equal(answer.recognizeGeminiDraft(idle, "/exit"), true);
  assert.equal(answer.recognizeGeminiDraft(menu, "/exit"), true);
  for (const activity of ["⣾ Running command...", "▸ queued note..."]) {
    const activeMenu = menu.replace(/^(─+)\r?\n> \/exit/mu, `${activity}\n$1\n> /exit`);
    assert.equal(answer.recognizeGeminiDraft(activeMenu, "/exit"), false, activity);
  }
  for (const fixture of ["agy-queued-turn-plain.txt", "agy-1.5.27-working-plain.txt", "agy-task-strip-plain.txt"]) {
    assert.equal(answer.recognizeGeminiDraft(exitDraft(readPromptFixture(fixture)), "/exit"), false, fixture);
  }
});

void test("a Codex composer reads empty by its dim paint, whatever the placeholder says", () => {
  const idleScreen = readPromptFixture("codex-0.174.0-question-12h-ansi.txt");
  const dimPlaceholder = "\u001b[2mAsk Codex to do anything";
  assert.ok(idleScreen.includes(dimPlaceholder));
  for (const [replacement, emptyPrompt] of [
    ["\u001b[2mTell Codex what to build", true],
    ["\u001b[2mAsk Codex\u001b[0m to do anything", false],
    ["\u001b[0mAsk Codex to do anything", false],
    ["", false],
    ["\u001b[2", false],
  ] as const) {
    assert.equal(recognizeEmptyPrompt(idleScreen.replace(dimPlaceholder, replacement), "codex"), emptyPrompt, replacement);
  }
});

void test("Claude's captured exit draft matches across the nonbreaking separator", () => {
  const screen = readPromptFixture("claude-2.1.330-mac-exit-draft-plain.txt");
  assert.equal(recognizeClaudeDraft(screen, "/exit"), true);
  assert.equal(recognizeClaudeDraft(screen, "/exit now"), false);
});

const CLAUDE_EXIT_MENU = readPromptFixture("claude-2.1.355-mac-exit-menu-ansi.txt");
const CLAUDE_WINDOWS_EXIT_MENU = readPromptFixture("claude-2.1.357-windows-exit-menu-plain.txt");

void test("Claude's exit draft is recognised while its command menu stands in place of the footer", () => {
  const aliased = CLAUDE_WINDOWS_EXIT_MENU.replace("/exit                    Exit", "/exit (quit)             Exit");
  assert.notEqual(aliased, CLAUDE_WINDOWS_EXIT_MENU);
  for (const screen of [CLAUDE_EXIT_MENU, CLAUDE_WINDOWS_EXIT_MENU, aliased]) {
    assert.equal(recognizeClaudeDraft(screen, "/exit"), true, screen);
    assert.equal(recognizeEmptyPrompt(screen, "claude"), false, screen);
  }
});

void test("a command menu that would run another command or does not end the screen is no draft", () => {
  const otherMarked = CLAUDE_WINDOWS_EXIT_MENU.replace("\u276f /exit ", "  /exit ").replace("  /context", "\u276f /context");
  const [upperRule = "", draftRow = ""] = CLAUDE_WINDOWS_EXIT_MENU.split("\n");
  const unmarked = CLAUDE_WINDOWS_EXIT_MENU.replace("\u276f /exit ", "  /exit ");
  for (const screen of [otherMarked, unmarked,
    CLAUDE_WINDOWS_EXIT_MENU.replace("\u276f\u00a0/exit", "\u276f\u00a0/exit now"),
    `${CLAUDE_WINDOWS_EXIT_MENU}${upperRule}\n`,
    `${CLAUDE_WINDOWS_EXIT_MENU}${upperRule}\n${draftRow}\n${upperRule}\n`,
    `${CLAUDE_WINDOWS_EXIT_MENU}Do you want to proceed?\n`]) {
    assert.equal(recognizeClaudeDraft(screen, "/exit"), false, screen);
  }
});

void test("any right-aligned notice may stand under the Claude mode footer, and nothing else may", () => {
  const rows = readPromptFixture("claude-2.1.355-mac-compact-next-idle-ansi.txt").trimEnd().split("\n");
  const highlighted = rows.join("\n").replace("❯\u00a0\n", "❯\u00a0\u001b[0m\u001b[7mS\u001b[0m\u001b[2mend a message to try again\u001b[0m\n");
  assert.notEqual(highlighted, rows.join("\n"));
  assert.equal(recognizeEmptyPrompt(highlighted, "claude"), true);
  const typedCompletion = rows.join("\n").replace("❯\u00a0\n", "❯\u00a0S\u001b[2mend a message\u001b[0m\n");
  assert.equal(recognizeEmptyPrompt(typedCompletion, "claude"), false);
  const under = (...below: string[]): string => [...rows.slice(0, -1), ...below].join("\n");
  const right = (notice: string, indent = 26): string => `${" ".repeat(indent)}${notice}`;
  // The first is written from a report of the screen, not captured.
  for (const notice of ["new task? /clear to save 183.3k tokens", "a notice nobody has written yet", "auto-compact next",
    "1% until auto-compact", "\u2714 Update installed \u00b7 /restart to apply", "\u2714 Update installed \u00b7 Restart to apply"]) {
    const screen = under(right(notice));
    assert.deepEqual([recognizeEmptyPrompt(screen, "claude"), promptPermissionMode(screen, "claude"), claudeFooterShowing(screen)],
      [true, "bypass", true], notice);
    const typed = screen.replace("\u276f\u00a0", "\u276f\u00a0draft");
    assert.deepEqual([recognizeEmptyPrompt(typed, "claude"), recognizeClaudeDraft(typed, "draft")], [false, true], notice);
  }
  const hint = right("new task? /clear to save 183.3k tokens");
  const halfDrawn = [...rows.slice(0, -2), "  \u23f5\u23f5 bypass permis", hint].join("\n");
  for (const [name, screen] of [["left-aligned text", under("new task? /clear to save 183.3k tokens")],
    ["two rows", under(hint, hint)], ["a question's indented description", under(right("Writes the file and continues", 5))],
    ["a half-drawn footer", halfDrawn]] as const) {
    assert.deepEqual([recognizeEmptyPrompt(screen, "claude"), claudeFooterShowing(screen)], [false, false], name);
  }
  const turn = readPromptFixture("claude-2.1.355-mac-compact-percent-turn-ansi.txt").trimEnd().split("\n");
  const running = [...turn.slice(0, -1), hint].join("\n");
  const reading = (screen: string) =>
    [recognizeTurnInProgress(screen, "claude"), recognizeEmptyPrompt(screen, "claude"), claudeFooterShowing(screen)];
  assert.deepEqual(reading(running), reading(turn.join("\n")));
  const permission = `${readPromptFixture("live-boxes/claude-2.1.289-permission-ls-ansi.txt").trimEnd()}\n${hint}`;
  assert.equal(recognizeEmptyPrompt(permission, "claude"), false);
});
