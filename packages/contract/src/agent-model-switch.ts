import { CLAUDE_MODEL_ALIASES, type SupportedAgentKind } from "./agent-kinds.ts";

/** How each kind takes another model for one session; a kind that is absent has no verified way. */
export const MODEL_SWITCH_WAYS: Readonly<Partial<Record<SupportedAgentKind, "menu" | "restart">>> = {
  claude: "menu", codex: "menu", gemini: "restart",
};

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

const CLAUDE_MENU_NAMES: ReadonlyMap<string, string> = new Map(CLAUDE_MODEL_ALIASES.map(alias => [alias, alias.charAt(0).toUpperCase() + alias.slice(1)]));

/** Longer than a key or a prompt takes, and shorter than the page waits for the answer. */
export const MODEL_SWITCH_DEADLINE_MILLISECONDS = 20_000;

/** The receipts of a switch that a person needs in these words; they pass to the page unchanged. */
export const MODEL_SWITCH_NOTICES = {
  "default-changed": "Default model changed",
  "default-unchecked": "Default model not checked",
  "not-in-menu": "Not in the model menu",
} as const;

export type ModelSwitchNotice = keyof typeof MODEL_SWITCH_NOTICES;

/** The menu row that stands for a model of the machine's start list, or undefined where none can. */
export function modelMenuName(kind: SupportedAgentKind, model: string): ModelMenuName | undefined {
  if (kind === "codex") return { name: model };
  if (kind !== "claude") return undefined;
  const parts = /^(?:claude-)?([a-z]+)(?:-(\d+)(?:-(\d+))?)?$/u.exec(model);
  const name = parts === null ? undefined : CLAUDE_MENU_NAMES.get(parts[1]!);
  if (name === undefined) return undefined;
  const version = [parts![2], parts![3]].filter((part) => part !== undefined).join(".");
  return version === "" ? { name } : { name, version };
}
