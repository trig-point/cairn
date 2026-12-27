import { MANAGED_CODEX_VERSION } from "@cairn/contract/fleet";

/** npm's arguments for the Codex version that Cairn starts agents with; `prefix` is the folder above its `bin`. */
export function managedCodexInstall(prefix?: string): string[] {
  return ["install", "--global", "--ignore-scripts", ...(prefix === undefined ? [] : ["--prefix", prefix]), `@openai/codex@${MANAGED_CODEX_VERSION}`];
}
