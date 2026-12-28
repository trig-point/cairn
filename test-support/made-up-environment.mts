import { join } from "node:path";

/** Points every variable that can name a person's real settings into `home` (CAI-7601). */
export function madeUpEnvironment(home: string) {
  return { HOME: home, USERPROFILE: home, APPDATA: join(home, "appdata"), LOCALAPPDATA: join(home, "data"),
    XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state"), XDG_DATA_HOME: join(home, "share"),
    GH_CONFIG_DIR: join(home, "gh"), CLAUDE_CONFIG_DIR: join(home, "claude"), CODEX_HOME: join(home, "codex") };
}
