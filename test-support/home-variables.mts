/** Every variable that can lead code to a real home, state, release or sign-in folder. */
export const HOME_VARIABLES = ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_STATE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME",
  "GH_CONFIG_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME"] as const;

/** Names the scratch root that isolated-home.mts created, so a later import can check every variable sits inside it. */
export const ISOLATED_ROOT_VARIABLE = "CAIRN_TEST_ISOLATED_HOME";

/** The folder-name prefix of that scratch root under the system temp folder. */
export const ISOLATED_ROOT_PREFIX = "cairn-isolated-home-";
