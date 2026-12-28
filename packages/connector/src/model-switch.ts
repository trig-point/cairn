import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import type { ModelMenuName } from "@cairn/contract";

export type MenuKind = "claude" | "codex";
export type MenuKey = "up" | "down" | "enter" | "escape" | "s" | "1";

/** The pane the menu stands in. `open` types `/model` behind the idle and empty line check. */
export interface MenuPane {
  readonly read: () => Promise<string>;
  readonly open: () => Promise<void>;
  readonly press: (key: MenuKey) => Promise<void>;
  /** Waits one redraw; false once there is no time for another. */
  readonly pause: () => Promise<boolean>;
}

/** `refused` chose nothing and left no menu standing. */
export type MenuOutcome = "switched" | "refused" | "unknown";

type Row = Readonly<{ name: string; detail: string; cursor: boolean }>;
/** `choose` is the key the footer itself names for this session only. */
type Menu =
  | Readonly<{ screen: "models"; rows: readonly Row[] }>
  | Readonly<{ screen: "levels"; choose: "s" | "enter" }>
  // Claude asks this after `s` once the conversation is cached for another model.
  | Readonly<{ screen: "confirm"; rows: readonly Row[] }>;

const ROW = /^\s*([❯›])?\s*\d+\.\s+(.+)$/u;
const MAX_MOVES = 30;
const MAX_REREADS = 10;

function rowsOf(screen: string): readonly Row[] {
  return screen.split("\n").flatMap((line) => {
    const match = ROW.exec(line);
    if (match === null) return [];
    const [label = "", ...detail] = match[2]!.split(/\s{2,}/u);
    return [{ name: label.replace(/\s*(?:✔|\((?:current|recommended|default)\))/gu, "").trim(), detail: detail.join(" "), cursor: match[1] !== undefined }];
  });
}

/** The menu on the screen, known by its title and footer together; undefined for anything else. */
export function readModelMenu(kind: MenuKind, screen: string): Menu | undefined {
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
      return tail.endsWith("enter to confirm · esc to cancel") ? { screen: "confirm", rows: rowsOf(body) } : undefined;
    }
    return tail.endsWith("s to use this session only · enter to save · esc to cancel") ? { screen: "models", rows: rowsOf(body) } : undefined;
  }
  if (lines[from]!.includes("Reasoning Level")) {
    if (tail.endsWith("enter default · s session · esc back")) return { screen: "levels", choose: "s" };
    return tail.endsWith("enter session · esc back") ? { screen: "levels", choose: "enter" } : undefined;
  }
  return tail.endsWith("enter select · esc back") ? { screen: "models", rows: rowsOf(body) } : undefined;
}

const spelled = (name: string): string => name.toLowerCase().replaceAll(" ", "-");

function matches(row: Row, target: ModelMenuName): boolean {
  if (spelled(row.name) !== spelled(target.name)) return false;
  return target.version === undefined || row.detail.split(" · ")[0] === `${target.name} ${target.version}`;
}

/** The cursor stands on the first answer, and it names the picked model. */
function confirms([yes]: readonly Row[], target: ModelMenuName): boolean {
  const named = `yes, switch to ${target.name} ${target.version ?? ""}`.trim().toLowerCase();
  return yes?.cursor === true && `${yes.name.toLowerCase()} `.startsWith(`${named} `);
}

/** The lines an agent prints for a switch of this session alone. */
function proofs(kind: MenuKind, screen: string, target: ModelMenuName): number {
  const flat = screen.replace(/\s+/gu, " ").toLowerCase();
  const said = kind === "claude" ? "set model to " : "model changed to ";
  return flat.split(said).slice(1)
    .filter((after) => spelled(after).startsWith(spelled(target.name)) && after.slice(0, 80).includes("for this session only"))
    .length;
}

async function readUntil(pane: MenuPane, done: (screen: string) => boolean): Promise<string> {
  let screen = await pane.read();
  for (let reads = 1; reads < MAX_REREADS && !done(screen) && await pane.pause(); reads += 1) screen = await pane.read();
  return screen;
}

/** Escape while a known menu stands, so no key lands on anything else. True once none does. */
async function closeMenu(kind: MenuKind, pane: MenuPane): Promise<boolean> {
  let screen = await pane.read();
  for (let presses = 0; presses < 2 && readModelMenu(kind, screen) !== undefined; presses += 1) {
    const before = screen;
    await pane.press("escape");
    screen = await readUntil(pane, (next) => next !== before);
  }
  return readModelMenu(kind, screen) === undefined;
}

/** Picks one model for this session through the agent's own menu, reading the screen before every key. */
export async function switchThroughMenu(kind: MenuKind, target: ModelMenuName, pane: MenuPane): Promise<MenuOutcome> {
  const proofsBefore = proofs(kind, await pane.read(), target);
  await pane.open();
  const giveUp = async (outcome: MenuOutcome): Promise<MenuOutcome> => await closeMenu(kind, pane) ? outcome : "unknown";
  let screen = await readUntil(pane, (next) => readModelMenu(kind, next) !== undefined);
  let menu = readModelMenu(kind, screen);
  if (menu?.screen !== "models") return giveUp("unknown");
  // A list that scrolls hides rows: it is walked down to its end or back round, then up.
  let seeking: "down" | "up" = "down";
  const visited = new Set<string>();
  for (let moves = 0, stuck = false; ; moves += 1) {
    const at = menu.rows.findIndex((row) => row.cursor);
    if (at === -1) return giveUp("unknown");
    const wanted = menu.rows.findIndex((row) => matches(row, target));
    if (wanted === at) break;
    const here = menu.rows[at]!.name;
    if (wanted === -1 && (stuck || visited.has(here))) {
      if (seeking === "up") return giveUp("refused");
      seeking = "up";
      visited.clear();
    }
    if (moves >= MAX_MOVES) return giveUp("refused");
    visited.add(here);
    const before = screen;
    await pane.press(wanted === -1 ? seeking : wanted < at ? "up" : "down");
    screen = await readUntil(pane, (next) => next !== before);
    menu = readModelMenu(kind, screen);
    if (menu?.screen !== "models") return giveUp("unknown");
    stuck = screen === before;
    // A key that moved nothing toward a row in sight will not move on a repeat.
    if (stuck && wanted !== -1) return giveUp("unknown");
  }
  if (kind === "codex") {
    await pane.press("enter");
    screen = await readUntil(pane, (next) => readModelMenu(kind, next)?.screen === "levels");
    const levels = readModelMenu(kind, screen);
    if (levels?.screen !== "levels") return giveUp("unknown");
    await pane.press(levels.choose);
  } else {
    await pane.press("s");
    screen = await readUntil(pane, (next) => readModelMenu(kind, next)?.screen === "confirm" || proofs(kind, next, target) > proofsBefore);
    const asked = readModelMenu(kind, screen);
    if (asked?.screen === "confirm") {
      // The row's number answers it, so Enter, which saves a default in the menu, is never pressed.
      if (!confirms(asked.rows, target)) return giveUp("unknown");
      await pane.press("1");
    }
  }
  screen = await readUntil(pane, (next) => proofs(kind, next, target) > proofsBefore);
  return proofs(kind, screen, target) > proofsBefore ? "switched" : giveUp("unknown");
}

/** The model a new session starts with, as the computer's own settings name it; null for none. */
export async function readDefaultModel(kind: MenuKind, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const path = kind === "claude"
    ? join(env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "settings.json")
    : join(env.CODEX_HOME ?? join(homedir(), ".codex"), "config.toml");
  let text: string;
  try {
    text = await readFile(path, "utf8");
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
}
