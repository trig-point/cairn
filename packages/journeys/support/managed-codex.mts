import { MANAGED_CODEX_VERSION } from "@cairn/contract/fleet";

/** npm's arguments for the Codex version that Cairn starts agents with; `prefix` is the folder above its `bin`. */
export function managedCodexInstall(prefix?: string): string[] {
  return ["install", "--global", "--ignore-scripts", ...(prefix === undefined ? [] : ["--prefix", prefix]), `@openai/codex@${MANAGED_CODEX_VERSION}`];
}

/** The same version for a Windows guest, in PowerShell. npm's codex needs Node in every new shell, and a guest has Node only inside the workflow's steps. */
export function managedCodexWindowsInstall(): string {
  return `$env:CODEX_RELEASE='${MANAGED_CODEX_VERSION}'; $env:CODEX_NON_INTERACTIVE='1'; irm https://chatgpt.com/codex/install.ps1 | iex`;
}
