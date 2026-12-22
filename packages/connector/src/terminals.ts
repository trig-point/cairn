import { existsSync } from "node:fs";
import { join } from "node:path";
import { TERMINAL_ID_PATTERN, type TerminalListActionResult, type TerminalPaneRef } from "@cairn/contract/fleet";
import { HerdrDaemonClientError } from "@cairn/herdr-client";

const TERMINAL_LABEL_PREFIX = "cairn-terminal-";

export function terminalLabel(id: string): string {
  return `${TERMINAL_LABEL_PREFIX}${id}`;
}

/**
 * gh prefers XDG_CONFIG_HOME, which Herdr sets, over the %APPDATA% folder where Windows gh keeps its login.
 * A lane's pane gets the same rule from its shell setup; a plain terminal runs no setup.
 */
export function terminalEnvironment(platform: NodeJS.Platform, environment: NodeJS.ProcessEnv): Readonly<{ GH_CONFIG_DIR: string }> | undefined {
  const { XDG_CONFIG_HOME: configHome, APPDATA: appData, GH_CONFIG_DIR: chosen } = environment;
  if (platform !== "win32" || chosen || !configHome || !appData || existsSync(join(configHome, "gh"))) return undefined;
  const login = join(appData, "GitHub CLI");
  return existsSync(login) ? { GH_CONFIG_DIR: login } : undefined;
}

function rows(value: unknown, method: string): readonly Readonly<Record<string, unknown>>[] {
  if (!Array.isArray(value)) throw new HerdrDaemonClientError("malformed-response", `${method} had no list`);
  return value as Record<string, unknown>[];
}

function text(row: Readonly<Record<string, unknown>>, field: string, method: string): string {
  const value = row[field];
  if (typeof value !== "string") throw new HerdrDaemonClientError("malformed-response", `${method} had no ${field}`);
  return value;
}

export function listTerminals(workspaces: unknown, panes: unknown, asked: readonly TerminalPaneRef[]): TerminalListActionResult {
  const marked = new Map<string, string>();
  for (const workspace of rows(workspaces, "workspace.list")) {
    const { label } = workspace;
    if (typeof label !== "string" || !label.startsWith(TERMINAL_LABEL_PREFIX)) continue;
    const id = label.slice(TERMINAL_LABEL_PREFIX.length);
    // An id the wire refuses would cost this machine its whole reply and control link.
    if (TERMINAL_ID_PATTERN.test(id)) marked.set(text(workspace, "workspace_id", "workspace.list"), id);
  }
  const live = rows(panes, "pane.list").map((pane) => ({
    workspaceId: text(pane, "workspace_id", "pane.list"),
    paneId: text(pane, "pane_id", "pane.list"),
    terminalId: text(pane, "terminal_id", "pane.list"),
  }));
  return {
    terminals: live.flatMap((pane) => {
      const id = marked.get(pane.workspaceId);
      return id === undefined ? [] : [{ id, ...pane }];
    }),
    panes: asked.map(({ paneId, terminalId }) => {
      const found = live.find((pane) => pane.paneId === paneId);
      return { paneId, state: found === undefined ? "gone" as const : found.terminalId === terminalId ? "live" as const : "replaced" as const };
    }),
  };
}
