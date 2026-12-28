import type { SupportedAgentKind } from "./agent-kinds.ts";

/** How each kind takes another model for one session; a kind that is absent has no verified way. */
export const MODEL_SWITCH_WAYS: Readonly<Partial<Record<SupportedAgentKind, "menu">>> = { claude: "menu", codex: "menu" };

// Not `/model`, which saves a default: a connector that does not know this text types a command no agent has.
const COMMAND = "/session-model ";

export function modelSwitchCommand(model: string): `/session-model ${string}` {
  return `${COMMAND}${model}`;
}

export function modelSwitchTarget(text: string): string | undefined {
  if (!text.startsWith(COMMAND)) return undefined;
  const model = text.slice(COMMAND.length);
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(model) ? model : undefined;
}

/** A row of an agent's own model menu: its name, and the version its description must start with. */
export type ModelMenuName = Readonly<{ name: string; version?: string }>;

const CLAUDE_MENU_NAMES: Readonly<Record<string, string>> = { opus: "Opus", fable: "Fable", sonnet: "Sonnet", haiku: "Haiku" };

/** Said when the switch happened and the computer's default model moved with it. */
export const MODEL_DEFAULT_CHANGED = "Default model changed";

/** Whether an answer's model is the one that was picked. */
export function modelReadMatches(kind: SupportedAgentKind, read: string, target: string): boolean {
  const menu = modelMenuName(kind, target);
  if (menu === undefined) return false;
  if (kind !== "claude") return read.toLowerCase() === target.toLowerCase();
  const got = modelMenuName(kind, read.replace(/(?:-\d{8})?(?:\[[^\]]*\])?$/u, ""));
  return got?.name === menu.name && (menu.version === undefined || got.version === menu.version);
}

/** The menu row that stands for a model of the machine's start list, or undefined where none can. */
export function modelMenuName(kind: SupportedAgentKind, model: string): ModelMenuName | undefined {
  if (kind === "codex") return { name: model };
  if (kind !== "claude") return undefined;
  const parts = /^(?:claude-)?([a-z]+)(?:-(\d+)(?:-(\d+))?)?$/u.exec(model);
  const name = parts === null ? undefined : CLAUDE_MENU_NAMES[parts[1]!];
  if (name === undefined) return undefined;
  const version = [parts![2], parts![3]].filter((part) => part !== undefined).join(".");
  return version === "" ? { name } : { name, version };
}
