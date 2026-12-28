import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Import it first in a test of code that deletes, moves or overwrites: a fallback to this process's environment then never reaches a person's folder. */
const root = mkdtempSync(join(tmpdir(), "cairn-own-home-"));
process.on("exit", () => { rmSync(root, { recursive: true, force: true }); });
for (const [name, folder] of Object.entries({
  HOME: "home", USERPROFILE: "home", APPDATA: "home/AppData/Roaming", LOCALAPPDATA: "home/AppData/Local",
  XDG_CONFIG_HOME: "home/.config", XDG_STATE_HOME: "home/.local/state", XDG_DATA_HOME: "home/.local/share",
  GH_CONFIG_DIR: "home/.config/gh", CLAUDE_CONFIG_DIR: "home/.claude", CODEX_HOME: "home/.codex",
})) {
  const path = join(root, folder);
  mkdirSync(path, { recursive: true });
  process.env[name] = path;
}
