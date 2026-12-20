import type { ApiKeyPresenceCheck } from "@cairn/agent-environment";
import { isAbsolute } from "node:path";

const ENV_PROBE_NONCE_PATTERN = /^[0-9a-f]{32}$/u;

export type PaneCodexContext = Readonly<{
  cwd: string; executable: string; codexHome: string; home: string; path: string; shell: string;
  claudeExecutable?: string; claudeHome?: string; codexKeyAbsent?: boolean; claudeTokenAbsent?: boolean;
}>;

export function envProbeCodexFrame(nonce: string, context: PaneCodexContext): string | undefined {
  if (!ENV_PROBE_NONCE_PATTERN.test(nonce)) return undefined;
  const value = Buffer.from(JSON.stringify(context)).toString("base64url");
  return value.length <= 4096 ? `${nonce}:codex:${value}:${nonce}` : undefined;
}

export function readPaneCodexContext(text: string, nonce: string): PaneCodexContext | undefined {
  if (!ENV_PROBE_NONCE_PATTERN.test(nonce)) return undefined;
  const value = new RegExp(`${nonce}:codex:([A-Za-z0-9_-]{1,4096}):${nonce}`, "u").exec(text.replace(/\s/gu, ""))?.[1];
  if (value === undefined) return undefined;
  try {
    const context = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Partial<PaneCodexContext> | null;
    if (context === null) return undefined;
    const { cwd, executable, codexHome, home, path, shell } = context;
    if (typeof cwd !== "string" || !isAbsolute(cwd) || typeof executable !== "string" || !isAbsolute(executable)
      || typeof codexHome !== "string" || !isAbsolute(codexHome) || typeof home !== "string" || !isAbsolute(home)
      || typeof path !== "string" || path.length === 0 || typeof shell !== "string" || !isAbsolute(shell)) return undefined;
    return { cwd, executable, codexHome, home, path, shell,
      ...(typeof context.claudeExecutable === "string" && isAbsolute(context.claudeExecutable) ? { claudeExecutable: context.claudeExecutable } : {}),
      ...(typeof context.claudeHome === "string" && isAbsolute(context.claudeHome) ? { claudeHome: context.claudeHome } : {}),
      ...(typeof context.codexKeyAbsent === "boolean" ? { codexKeyAbsent: context.codexKeyAbsent } : {}),
      ...(typeof context.claudeTokenAbsent === "boolean" ? { claudeTokenAbsent: context.claudeTokenAbsent } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * The helper's one line of output: `<N>:<present|absent>:<N>`. The key is never assigned in the
 * shell, and a check that could not run prints nothing, so it never reads as `absent`.
 */
export function envProbeFrame(nonce: string, check: ApiKeyPresenceCheck): string | undefined {
  if (!ENV_PROBE_NONCE_PATTERN.test(nonce) || check.status === "could-not-check") {
    return undefined;
  }
  return `${nonce}:${check.status}:${nonce}`;
}

/** Finds the frame for this nonce in pane text; the typed command line itself never matches. */
export function readEnvProbeFrame(text: string, nonce: string): "present" | "absent" | undefined {
  const framed = new RegExp(`(?:^|[^0-9a-f])${nonce}:(present|absent):${nonce}(?![0-9a-f])`, "u").exec(text);
  const status = framed?.[1];
  return status === "present" || status === "absent" ? status : undefined;
}
