import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { modelMenuName } from "@cairn/contract";

import { defaultModelReader, switchThroughMenu, type MenuKey, type MenuKind, type MenuPane } from "../src/model-switch.ts";

// Menus captured from Claude Code and Codex CLI 0.179.0.
const captured = (name: string): string => readFileSync(new URL(`fixtures/model-menu/${name}.txt`, import.meta.url), "utf8");
const CLAUDE = captured("claude-model-menu");
const CODEX = captured("codex-model-menu");
const LEVELS = captured("codex-effort-menu");
const CONFIRM = captured("claude-switch-confirm");
const PROMPT = "❯ \n";

/** The captured list with its cursor on the numbered row. */
const cursorOn = (screen: string, mark: "❯" | "›", row: number): string =>
  screen.replace(`${mark} `, "  ").replace(new RegExp(`^  (\\s*)${row}\\. `, "mu"), `${mark} $1${row}. `);

/** A pane that shows the screen `next` answers to each key, and records the keys. */
function pane(opened: string, next: (key: MenuKey, screen: string) => string): MenuPane & { keys: MenuKey[] } {
  let screen = PROMPT;
  const keys: MenuKey[] = [];
  return {
    keys,
    read: () => Promise.resolve(screen),
    open: () => { screen = opened; return Promise.resolve(); },
    press: (key) => { keys.push(key); screen = next(key, screen); return Promise.resolve(); },
    pause: () => Promise.resolve(false),
    inputEmpty: () => Promise.resolve(screen.startsWith(PROMPT)),
  };
}

const claudeRows = (from: number) => (key: MenuKey, screen: string): string => {
  const at = Number(/❯ +(\d)\./u.exec(screen)?.[1] ?? from);
  if (key === "s") return `${PROMPT}  ⎿  Set model to Opus 5.6 for this session only\n`;
  if (key === "escape") return PROMPT;
  return cursorOn(CLAUDE, "❯", Math.min(5, Math.max(1, at + (key === "down" ? 1 : -1))));
};

const typed = (): boolean => true;
const stopped = (): void => undefined;
const target = (kind: MenuKind, model: string) => modelMenuName(kind, model)!;

void test("Claude: walks to the named row and picks it for this session", async () => {
  const fake = pane(CLAUDE, claudeRows(4));
  assert.equal(await switchThroughMenu("claude", target("claude", "claude-opus-5-6"), fake, typed, stopped), "switched");
  assert.deepEqual(fake.keys, ["up", "up", "s"]);
});

void test("Claude: a version the menu does not have is refused with the menu closed", async () => {
  const fake = pane(CLAUDE, claudeRows(4));
  assert.equal(await switchThroughMenu("claude", target("claude", "claude-opus-5-5"), fake, typed, stopped), "refused");
  assert.equal(fake.keys.at(-1), "escape");
  assert.equal(fake.keys.includes("s"), false);
  assert.equal(fake.keys.includes("enter"), false);
});

void test("Claude: an unknown screen after a key gets no further key", async () => {
  const fake = pane(CLAUDE, () => "Switch model?\n❯ 1. Yes\n  2. No\n");
  assert.equal(await switchThroughMenu("claude", target("claude", "claude-haiku-5-5"), fake, typed, stopped), "open");
  assert.deepEqual(fake.keys, ["down"]);
});

const confirming = (asked: string) => (key: MenuKey, screen: string): string => {
  if (screen.includes("Switch model?")) return key === "1" ? `${PROMPT}  ⎿  Set model to Sonnet 5.6 for this session only\n` : PROMPT;
  return key === "s" ? asked : claudeRows(4)(key, screen);
};

void test("Claude: the question after s is answered by its number when it names the picked model", async () => {
  const fake = pane(CLAUDE, confirming(CONFIRM));
  assert.equal(await switchThroughMenu("claude", target("claude", "claude-sonnet-5-6"), fake, typed, stopped), "switched");
  assert.deepEqual(fake.keys, ["s", "1"]);
});

void test("Claude: a question that names another model is closed unanswered", async () => {
  const fake = pane(CLAUDE, confirming(CONFIRM.replaceAll("Sonnet 5.6", "Haiku 5.5")));
  assert.equal(await switchThroughMenu("claude", target("claude", "claude-sonnet-5-6"), fake, typed, stopped), "unknown");
  assert.deepEqual(fake.keys, ["s", "escape"]);
});

const codex = (levels: string) => (key: MenuKey, screen: string): string => {
  if (screen.includes("Select Model and Effort")) {
    if (key === "enter") return levels;
    if (key === "escape") return PROMPT;
    const at = Number(/› +(\d)\./u.exec(screen)![1]);
    return cursorOn(CODEX, "›", Math.max(1, at + (key === "down" ? 1 : -1)));
  }
  return key === "escape" ? PROMPT : `${PROMPT}• Model changed to gpt-6.1-terra medium for this session only\n`;
};

void test("Codex: the footer decides which key picks for this session only", async () => {
  for (const [footer, choose] of [["enter default · s session · esc back", "s"], ["enter session · esc back", "enter"]] as const) {
    const fake = pane(CODEX, codex(LEVELS.replace("enter session · esc back", footer)));
    assert.equal(await switchThroughMenu("codex", target("codex", "gpt-6.1-terra"), fake, typed, stopped), "switched", footer);
    assert.deepEqual(fake.keys, ["up", "up", "up", "enter", choose], footer);
  }
});

void test("Codex: a footer it does not know gets no choosing key", async () => {
  const fake = pane(CODEX, codex(LEVELS.replace("enter session · esc back", "enter save · esc back")));
  assert.equal(await switchThroughMenu("codex", target("codex", "gpt-6.1-terra"), fake, typed, stopped), "open");
  assert.deepEqual(fake.keys, ["up", "up", "up", "enter"]);
});

void test("Claude: on a narrow pane one space parts the columns, and an unreadable row is not called missing", async () => {
  const narrow = CLAUDE.replace("2. Opus                   Opus 5.6 ·", "2. Opus Opus\n       5.6 ·");
  const found = pane(narrow, (key) => key === "s" ? `${PROMPT}  ⎿  Set model to Opus 5.6 for this session only\n`
    : cursorOn(narrow, "❯", key === "up" ? 2 : 4));
  assert.equal(await switchThroughMenu("claude", target("claude", "claude-opus-5-6"), found, typed, stopped), "switched");
  const captured50 = captured("claude-model-menu-narrow");
  const small = pane(captured50, (key) => key === "s" ? `${PROMPT}  ⎿  Set model to Opus 5.6 for this session only\n`
    : cursorOn(captured50, "❯", key === "up" && !small.keys.slice(0, -1).includes("up") ? 4 : Math.max(2, 5 - small.keys.length)));
  assert.equal(await switchThroughMenu("claude", target("claude", "claude-opus-5-6"), small, typed, stopped), "switched");
  const twice = captured50.replace("3. Fable                  Fable 5.2", "3. Opus                   Opus 5");
  const both = (cursor: number) => pane(cursorOn(twice, "❯", cursor), (key) =>
    key === "s" ? `${PROMPT}  ⎿  Set model to Opus 5 for this session only\n` : PROMPT);
  assert.equal(await switchThroughMenu("claude", target("claude", "claude-opus-5"), both(3), typed, stopped), "switched");
  assert.equal(await switchThroughMenu("claude", target("claude", "opus"), both(2), typed, stopped), "unknown");
  const cut = CLAUDE.replace(/Fable 5\.2 ·.*$/mu, "Fabl…");
  const unread = pane(cut, (key, screen) => key === "escape" ? PROMPT : claudeRows(4)(key, screen).replace(/Fable 5\.2 ·.*$/mu, "Fabl…"));
  assert.equal(await switchThroughMenu("claude", target("claude", "claude-fable-5-1"), unread, typed, stopped), "unknown");
});

void test("the default model is read in the configured home, and unknown for a session kept elsewhere", async (context) => {
  const home = await mkdtemp(join(tmpdir(), "model-switch-"));
  context.after(async () => await rm(home, { recursive: true, force: true }));
  const session = "01a0b1c2-1111-7222-8333-444455556666";
  const read = defaultModelReader({ claudeHome: home, codexHome: home }, {});
  assert.equal(await read("claude", session), undefined);
  await mkdir(join(home, "projects", "work"), { recursive: true });
  await writeFile(join(home, "projects", "work", `${session}.jsonl`), "");
  // Codex files a session under the day its ID names.
  const started = new Date(Number.parseInt(session.replace("-", "").slice(0, 12), 16));
  const day = join(home, "sessions", String(started.getFullYear()), String(started.getMonth() + 1).padStart(2, "0"), String(started.getDate()).padStart(2, "0"));
  await mkdir(day, { recursive: true });
  await writeFile(join(day, `rollout-${session}.jsonl`), "");
  assert.equal(await read("claude", session), null);
  await writeFile(join(home, "settings.json"), JSON.stringify({ model: "sonnet" }));
  await writeFile(join(home, "config.toml"), 'model = "gpt-6-sol"\n[profiles.other]\nmodel = "gpt-6-luna"\n');
  assert.equal(await read("claude", session), "sonnet");
  assert.equal(await read("codex", session), "gpt-6-sol");
});
