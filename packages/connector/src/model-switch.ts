import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import type { ModelMenuName } from "@cairn/contract";

import { codexSessionFile } from "./sessions/tokens.ts";
import { findClaudeSessionPath } from "./transcript/claude/file-reader.ts";
import { resolveClaudeHome } from "./transcript/claude/mapping.ts";
import { resolveCodexHome } from "./transcript/codex/app-server.ts";

export type MenuKind = "claude" | "codex";
export type MenuKey = "up" | "down" | "enter" | "escape" | "s" | "1";

/** The pane the menu stands in. `open` types `/model` behind the idle and empty line check. */
export interface MenuPane {
  readonly read: () => Promise<string>;
  readonly open: () => Promise<void>;
  readonly press: (key: MenuKey) => Promise<void>;
  /** The agent's own empty input line: the only proof that no menu or question is up. */
  readonly inputEmpty: () => Promise<boolean>;
  /** Waits one redraw; false once there is no time for another. Only closing may use the reserve. */
  readonly pause: (closing: boolean) => Promise<boolean>;
}

/** `refused` chose nothing and left no menu standing; `open` could not say that the menu is gone. */
export type MenuOutcome = "switched" | "refused" | "unknown" | "open";

/** `text` is the whole row with one space between words; `whole` is false where it cannot be read. */
type Row = Readonly<{ name: string; text: string; cursor: boolean; whole: boolean }>;
/** `choose` is the key the footer itself names for this session only. */
type Menu =
  | Readonly<{ screen: "models"; rows: readonly Row[] }>
  | Readonly<{ screen: "levels"; choose: "s" | "enter" }>
  // Claude asks this after `s` once the conversation is cached for another model.
  | Readonly<{ screen: "confirm"; rows: readonly Row[] }>;

const ROW = /^\s*([❯›])?\s*\d+\.\s+(.+)$/u;
const MAX_MOVES = 30;
const MAX_REREADS = 10;

const MARKS = /\s*(?:✔|\((?:current|recommended|default)\))/gu;
/** A row's name, then the model with its version; a narrow pane leaves out what would follow. */
const CLAUDE_ROW = /^(?:Default\b|([A-Z]\w*) \1 \d+(?:\.\d+)*(?: ·|$))/u;

function rowsOf(kind: MenuKind, screen: string): readonly Row[] {
  const rows: { cursor: boolean; lines: string[] }[] = [];
  let open = false;
  for (const line of screen.split("\n")) {
    const match = ROW.exec(line);
    if (match !== null) rows.push({ cursor: match[1] !== undefined, lines: [match[2]!] });
    // A wrapped row goes on, indented, until a blank line.
    else if (open && /^\s{4,}\S/u.test(line)) rows.at(-1)!.lines.push(line.trim());
    open = match !== null || (open && line.trim() !== "" && /^\s{4,}\S/u.test(line));
  }
  return rows.map(({ cursor, lines }) => {
    const columns = lines[0]!.split(/\s{2,}/u);
    const name = columns[0]!.replace(MARKS, "").trim();
    const text = lines.join(" ").replace(MARKS, "").replace(/\s+/gu, " ").trim();
    // A Codex name is a column of its own: without the gap after it, a longer name reads the same.
    const whole = kind === "claude" ? CLAUDE_ROW.test(text) : columns.length > 1 && !/[-…]$/u.test(name);
    return { name, text, cursor, whole };
  });
}

/** The menu on the screen, known by its title and footer together; undefined for anything else. */
function readModelMenu(kind: MenuKind, screen: string): Menu | undefined {
  // Only the newest title counts, so an older menu in the scrollback is not read.
  const title = kind === "claude" ? /^\s*(?:Select model|Switch model\?)\s*$/u : /^\s*Select (?:Model and Effort|Reasoning Level for .+)$/u;
  const lines = screen.trimEnd().split("\n");
  const from = lines.findLastIndex((line) => title.test(line));
  if (from === -1) return undefined;
  const body = lines.slice(from).join("\n");
  // A narrow pane wraps the footer.
  const tail = body.replace(/\s+/gu, " ");
  if (kind === "claude") {
    if (lines[from]!.trim() === "Switch model?") {
      return tail.endsWith("enter to confirm · esc to cancel") ? { screen: "confirm", rows: rowsOf(kind, body) } : undefined;
    }
    return tail.endsWith("s to use this session only · enter to save · esc to cancel") ? { screen: "models", rows: rowsOf(kind, body) } : undefined;
  }
  if (lines[from]!.includes("Reasoning Level")) {
    if (tail.endsWith("enter default · s session · esc back")) return { screen: "levels", choose: "s" };
    return tail.endsWith("enter session · esc back") ? { screen: "levels", choose: "enter" } : undefined;
  }
  return tail.endsWith("enter select · esc back") ? { screen: "models", rows: rowsOf(kind, body) } : undefined;
}

const spelled = (name: string): string => name.toLowerCase().replaceAll(" ", "-");

function matches(kind: MenuKind, row: Row, target: ModelMenuName): boolean {
  if (kind === "codex") return spelled(row.name) === spelled(target.name);
  const { name, version } = target;
  return version === undefined ? row.text.startsWith(`${name} `) : `${row.text} ·`.startsWith(`${name} ${name} ${version} ·`);
}

/** The cursor stands on the first answer, and it names the picked model. */
function confirms([yes]: readonly Row[], target: ModelMenuName): boolean {
  const named = `yes, switch to ${target.name} ${target.version ?? ""}`.trim().toLowerCase();
  return yes?.cursor === true && `${yes.text.toLowerCase()} `.startsWith(`${named} `);
}

/** The lines an agent prints for a switch of this session alone. */
function proofs(kind: MenuKind, screen: string, target: ModelMenuName): number {
  const flat = screen.replace(/\s+/gu, " ").toLowerCase();
  const said = kind === "claude" ? "set model to " : "model changed to ";
  return flat.split(said).slice(1)
    .filter((after) => spelled(after).startsWith(spelled(target.name)) && after.slice(0, 80).includes("for this session only"))
    .length;
}

async function readUntil(pane: MenuPane, done: (screen: string) => boolean, closing = false): Promise<string> {
  let screen = await pane.read();
  for (let reads = 1; reads < MAX_REREADS && !done(screen) && await pane.pause(closing); reads += 1) screen = await pane.read();
  return screen;
}

/**
 * Escape while a known menu stands, so no key lands on anything else. True once none does.
 * `late` waits for a menu that no read has shown yet, which may still be on its way.
 */
async function closeMenu(kind: MenuKind, pane: MenuPane, late: boolean): Promise<boolean> {
  let screen = late ? await readUntil(pane, (next) => readModelMenu(kind, next) !== undefined, true) : await pane.read();
  for (let presses = 0; ;) {
    if (readModelMenu(kind, screen) !== undefined) {
      if (presses === 3) return false;
      presses += 1;
      const before = screen;
      await pane.press("escape");
      screen = await readUntil(pane, (next) => next !== before, true);
      continue;
    }
    // A screen that is not known may hide the menu or a question.
    if (await pane.inputEmpty()) return true;
    if (!await pane.pause(true)) return false;
    screen = await pane.read();
  }
}

/**
 * Picks one model for this session through the agent's own menu, reading the screen before every key.
 * Once `/model` is typed, every way out closes the menu or says that it may still stand.
 */
export async function switchThroughMenu(kind: MenuKind, target: ModelMenuName, pane: MenuPane, typed: () => boolean,
  onStopped: (error: unknown) => void): Promise<MenuOutcome> {
  let seen = false;
  let outcome: MenuOutcome;
  try {
    outcome = await pickInMenu(kind, target, pane, () => { seen = true; });
  } catch (error: unknown) {
    // Nothing was typed before the menu opened, so only that failure may say so.
    if (!typed()) throw error;
    onStopped(error);
    outcome = "unknown";
  }
  if (outcome === "switched") return outcome;
  try {
    return await closeMenu(kind, pane, !seen) ? outcome : "open";
  } catch (error: unknown) {
    onStopped(error);
    return "open";
  }
}

/** How far a search of a list that scrolls has come: down to its end or back round, then up. */
type Search = { seeking: "down" | "up"; readonly visited: Set<string> };

/** The key that takes the cursor toward the row; undefined once the whole list was seen without it. */
function toward(search: Search, at: number, wanted: number, here: string, stuck: boolean): "up" | "down" | undefined {
  if (wanted === -1 && (stuck || search.visited.has(here))) {
    if (search.seeking === "up") return undefined;
    search.seeking = "up";
    search.visited.clear();
  }
  search.visited.add(here);
  if (wanted === -1) return search.seeking;
  return wanted < at ? "up" : "down";
}

/** Walks the cursor onto the picked model's row; `there` once it stands on it. */
async function moveToRow(kind: MenuKind, target: ModelMenuName, pane: MenuPane, first: readonly Row[],
  shown: string): Promise<"there" | "refused" | "unknown"> {
  const search: Search = { seeking: "down", visited: new Set() };
  // A row that could not be read may have been the picked one, so nothing is then called missing.
  let unread = false;
  const missing = () => unread ? "unknown" : "refused";
  let rows = first;
  let screen = shown;
  for (let moves = 0, stuck = false; ; moves += 1) {
    unread ||= rows.some((row) => !row.whole);
    const at = rows.findIndex((row) => row.cursor);
    if (at === -1) return "unknown";
    const wanted = rows.findIndex((row) => matches(kind, row, target));
    // Two versions under one name, and the pick names neither.
    if (wanted !== rows.findLastIndex((row) => matches(kind, row, target))) return "unknown";
    if (wanted === at) return "there";
    const key = toward(search, at, wanted, rows[at]!.name, stuck);
    if (key === undefined || moves >= MAX_MOVES) return missing();
    const before = screen;
    await pane.press(key);
    screen = await readUntil(pane, (next) => next !== before);
    const menu = readModelMenu(kind, screen);
    if (menu?.screen !== "models") return "unknown";
    rows = menu.rows;
    stuck = screen === before;
    // A key that moved nothing toward a row in sight will not move on a repeat.
    if (stuck && wanted !== -1) return "unknown";
  }
}

/** Chooses the row the cursor stands on for this session only; false where a screen was not the expected one. */
async function chooseRow(kind: MenuKind, target: ModelMenuName, pane: MenuPane, proofsBefore: number): Promise<boolean> {
  if (kind === "codex") {
    await pane.press("enter");
    const screen = await readUntil(pane, (next) => readModelMenu(kind, next)?.screen === "levels");
    const levels = readModelMenu(kind, screen);
    if (levels?.screen !== "levels") return false;
    await pane.press(levels.choose);
    return true;
  }
  await pane.press("s");
  const screen = await readUntil(pane,
    (next) => readModelMenu(kind, next)?.screen === "confirm" || proofs(kind, next, target) > proofsBefore);
  const asked = readModelMenu(kind, screen);
  if (asked?.screen !== "confirm") return true;
  // The row's number answers it, so Enter, which saves a default in the menu, is never pressed.
  if (!confirms(asked.rows, target)) return false;
  await pane.press("1");
  return true;
}

async function pickInMenu(kind: MenuKind, target: ModelMenuName, pane: MenuPane, sawMenu: () => void): Promise<MenuOutcome> {
  await pane.open();
  let screen = await readUntil(pane, (next) => readModelMenu(kind, next) !== undefined);
  const menu = readModelMenu(kind, screen);
  if (menu !== undefined) sawMenu();
  if (menu?.screen !== "models") return "unknown";
  // Counted with the menu up, since an earlier line can scroll off behind it.
  const proofsBefore = proofs(kind, screen, target);
  const found = await moveToRow(kind, target, pane, menu.rows, screen);
  if (found !== "there") return found;
  if (!await chooseRow(kind, target, pane, proofsBefore)) return "unknown";
  const switched = (next: string): boolean => proofs(kind, next, target) > proofsBefore && readModelMenu(kind, next) === undefined;
  screen = await readUntil(pane, switched);
  // An older line behind a menu that still stands must not count.
  return switched(screen) && await pane.inputEmpty() ? "switched" : "unknown";
}

type AgentHomes = Readonly<{ claudeHome?: string | undefined; codexHome?: string | undefined }>;

/**
 * Reads the model a new session starts with, as the settings of the agent's home name it; null for none,
 * undefined where the agent's session is not recorded there, so its home is another one.
 */
export function defaultModelReader(configured: AgentHomes, env: NodeJS.ProcessEnv = process.env) {
  return async (kind: MenuKind, sessionId: string): Promise<string | null | undefined> => {
    const home = kind === "claude" ? resolveClaudeHome(configured.claudeHome, env, homedir()).path
      : resolveCodexHome(configured.codexHome, env, homedir()).path;
    const recorded = kind === "claude" ? await findClaudeSessionPath(home, sessionId) : await codexSessionFile(home, sessionId);
    if (recorded === undefined) return undefined;
    let text: string;
    try {
      text = await readFile(join(home, kind === "claude" ? "settings.json" : "config.toml"), "utf8");
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    if (kind === "claude") {
      const { model } = JSON.parse(text) as { model?: unknown };
      return typeof model === "string" ? model : null;
    }
    // The key of the top table only: a profile's `model` is not the default.
    return /^\s*model\s*=\s*["']([^"']*)["']/mu.exec(text.split(/^\s*\[/mu)[0]!)?.[1] ?? null;
  };
}
