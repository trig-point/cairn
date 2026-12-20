import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const CODEX_PROFILE_HANDLER_ARGUMENT = "cairn-codex-profile-handler";
export const CODEX_PROFILE_HANDLER_PATH = fileURLToPath(import.meta.url);

if (process.argv[1] === CODEX_PROFILE_HANDLER_ARGUMENT) {
  const input = JSON.parse(readFileSync(0, "utf8")) as { tool_input?: { command?: unknown } };
  if (typeof input.tool_input?.command === "string" && !input.tool_input.command.includes("CAIRN_PROFILE_PROHIBITED")) {
    process.stdout.write("allow\n");
  }
}
