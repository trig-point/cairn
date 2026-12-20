import { claudeRouteOf, codexRouteOf, type HarnessRouteParse } from "@cairn/contract/fleet";
import { parse as parseToml } from "smol-toml";

const UNREADABLE: HarnessRouteParse = { outcome: "unreadable" };

/** A Codex config.toml's route for the selected provider; a file that does not parse is unreadable. */
export function parseCodexRoute(configText: string, configuredProvider: string | undefined): HarnessRouteParse {
  let document: unknown;
  try {
    document = parseToml(configText);
  } catch {
    return UNREADABLE;
  }
  return codexRouteOf(document, configuredProvider);
}

/** A Claude settings file's route; a file that is not JSON is unreadable. */
export function parseClaudeRoute(settingsText: string): HarnessRouteParse {
  let document: unknown;
  try {
    document = JSON.parse(settingsText);
  } catch {
    return UNREADABLE;
  }
  return claudeRouteOf(document);
}
