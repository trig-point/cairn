import assert from "node:assert/strict";
import test from "node:test";
import { parseAgyScreen } from "../src/actions/agy-screen.ts";

const RULE = "─".repeat(100);
const FOOTER = "  " + "\x1b[0m\x1b[2mGemini 4 Neon · high\x1b[0m";
const task = (label: string) =>
  "  \x1b[0m\x1b[38;5;3m●\x1b[0m [18:24:45] \x1b[0m\x1b[38;5;12m" + label + "\x1b[0m \x1b[38;5;3mrunning\x1b[0m";
const strip = (rows: readonly string[], footer = FOOTER, stripRule = RULE) =>
  [RULE, ">", RULE, ...rows, stripRule, footer].join("\n");

void test("agy distinguishes clipped passive prefixes from clipped running commands", () => {
  const command = '$env:PATH = "C:\\Program Files\\Git\\bin;$env:PATH"...';
  const piped = "$cwd = 'C:\\workspace\\example-task'; New-Item -ItemType Directory -Force -Path $cwd | Out-N...";
  const screen = parseAgyScreen(strip([
    "20m timer", command, piped, "go test ./...", "8m tim...", "8m tim…", "1h 30...", "cron (every 20...",
  ].map(task)));
  assert.equal(screen.kind, "empty");
  assert.equal(screen.taskStrip.status, "unclear");
  assert.deepEqual(screen.taskStrip.rows, [
    { kind: "passive", label: "20m timer" },
    { kind: "running", label: command, commandClipped: true },
    { kind: "running", label: piped, commandClipped: true },
    { kind: "running", label: "go test ./...", commandClipped: false },
    ...Array.from({ length: 4 }, () => ({ kind: "unclear", reason: "clipped-passive-prefix" })),
  ]);
});

void test("agy preserves composer readability when a task strip is uncertain or invalid", () => {
  const running = task("sleep 30");
  for (const [input, status] of [
    [strip([running], FOOTER + " · 1 ta... · /tasks"), "unclear"],
    [strip([task("20m timer")], FOOTER + " · 2 task(s) · /tasks"), "unclear"],
    [strip([running], FOOTER + " · 2 tasks · /tasks"), "running"],
    [strip([running], FOOTER + " · 2 ta"), "unclear"],
    [strip(["  ● sleep 30 running"]), "invalid"],
    [strip([running], FOOTER, RULE.slice(1)), "invalid"],
  ] as const) {
    const screen = parseAgyScreen(input);
    assert.equal(screen.kind, "empty");
    assert.equal(screen.taskStrip.status, status);
  }
  assert.deepEqual(parseAgyScreen(strip([])), { kind: "unclear", reason: "empty-task-strip" });
});

void test("agy validates the task footer and timestamps before reporting running work", () => {
  const running = task("sleep 30");
  const cases = [
    [strip([running], FOOTER + " · 1 task · /tas"), "model-only", "unclear"],
    [strip([running], "Gemini 4 Neon · turbo · 1 task · /tasks"), "other", "unclear"],
    [strip([running], FOOTER), "model-only", "unclear"],
    [strip(["  ● sleep 30 running"], FOOTER + " · 1 ta..."), "other", "invalid"],
  ] as const;
  for (const [input, footer, status] of cases) {
    const screen = parseAgyScreen(input);
    assert.equal(screen.kind, "empty");
    assert.equal(screen.taskStrip.status, status, input);
    assert.equal(screen.footer.kind, footer, input);
  }
});

void test("agy reports a running task alongside an unclear sibling when the footer is complete", () => {
  const rows = [task("sleep 30"), task("8m tim...")];
  for (const [suffix, status] of [
    [" · 2 tasks · /tasks", "running"],
    [" · 2 ta...", "unclear"],
    [" · 2 tasks · /tas", "unclear"],
  ] as const) {
    const screen = parseAgyScreen(strip(rows, FOOTER + suffix));
    assert.equal(screen.kind, "empty");
    assert.equal(screen.taskStrip.status, status, suffix);
  }
});

void test("agy rejects task rows with out-of-range timestamps", () => {
  for (const [timestamp, status] of [
    ["00:00:00", "running"], ["23:59:59", "running"], ["24:00:00", "invalid"],
    ["16:99:05", "invalid"], ["16:42:60", "invalid"],
  ] as const) {
    const row = task("sleep 30").replace("18:24:45", timestamp);
    const screen = parseAgyScreen(strip([row], FOOTER + " · 1 task · /tasks"));
    assert.equal(screen.kind, "empty");
    assert.equal(screen.taskStrip.status, status, timestamp);
  }
});

void test("agy separates queued turns and slash menus from task activity", () => {
  const queued = parseAgyScreen(["⣾ Generating...", "▸ queued note... (alt+m to send immediately)",
    strip([task("cron (45 */2 * * *)")], "  Press up to edit queued messages   Gemini 4 Neon · high · 1 task(s) · /tasks"),
  ].join("\n"));
  assert.equal(queued.kind, "empty");
  assert.deepEqual(queued.footer, { kind: "turn-queued" });
  assert.deepEqual(queued.activity, { status: "clear", hasSpinner: true, hasQueuedRow: true, hasTaskRow: false });
  assert.equal(queued.taskStrip.status, "passive");
  assert.equal(queued.taskStrip.declaredCount, 1);
  const menu = parseAgyScreen([RULE, "> /exit", RULE, "> /exit   Exit the CLI",
    "  ↑/↓ Navigate · enter Select · tab Complete", "esc to cancel   Gemini 4 Neon · high"].join("\n"));
  assert.equal(menu.kind, "draft");
  assert.deepEqual(menu.footer, { kind: "slash-menu", selectedRow: "> /exit   Exit the CLI" });
});
