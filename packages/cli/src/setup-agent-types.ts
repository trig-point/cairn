import type { SetupAgentKind } from "@cairn/contract";

export type SetupAgent = SetupAgentKind;
/**
 * The name setup shows and the program it looks up. The bootstrap loads this file before any package is installed,
 * so the list cannot be imported from the contract; the type fails the build when they differ.
 */
export const SETUP_AGENTS = {
  claude: { name: "Claude Code", command: "claude" },
  codex: { name: "Codex", command: "codex" },
  gemini: { name: "Gemini", command: "agy" },
} as const satisfies Record<SetupAgentKind, Readonly<{ name: string; command: string }>>;
/** The agents not to offer as a yes, with the words the question adds. */
export type AbsentAgents = Readonly<Partial<Record<SetupAgent, "not found" | "couldn't check">>>;
export const isSetupAgent = (kind: unknown): kind is SetupAgent => typeof kind === "string" && Object.hasOwn(SETUP_AGENTS, kind);
export const setupAgents: readonly SetupAgent[] = Object.keys(SETUP_AGENTS).filter(isSetupAgent);

/** Gemini beside Claude Code or Codex is optional: only a machine without them needs it. */
export function requiredAgentKinds(kinds: readonly SetupAgent[]): readonly SetupAgent[] {
  const others = kinds.filter((kind) => kind !== "gemini");
  return others.length > 0 ? others : kinds;
}
