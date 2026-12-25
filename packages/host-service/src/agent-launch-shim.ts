import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";

// agent-config's installer writes these exact texts: two quoted absolute paths, or claude's copy without a gateway marker.
const QUOTED_PATH = String.raw`'/(?:[^'\n]|'"'"')*`;
const quotedShim = (kind: "claude" | "codex") =>
  new RegExp(String.raw`^#!/bin/sh\nexec ${QUOTED_PATH}' ${QUOTED_PATH}/${kind}-launch-shim\.mts' "\$@"\n$`, "u");
const UNQUOTED_CLAUDE_SHIM = '#!/bin/sh\nexec node "$(dirname "$0")/claude-launch-shim.mts" "$@"\n';

function isLaunchShim(kind: "claude" | "codex", path: string): boolean {
  // A native CLI is far larger than any shim, so it is not read.
  if (statSync(path).size > 4096) return false;
  const text = readFileSync(path, "utf8");
  return quotedShim(kind).test(text) || (kind === "claude" && text === UNQUOTED_CLAUDE_SHIM);
}

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  }
}

/** The program the same PATH would give without the shim's folder, or undefined when `path` is not a shim or nothing follows. */
export function programPastLaunchShim(kind: "claude" | "codex", path: string, shellPath: string): string | undefined {
  if (!isLaunchShim(kind, path)) return undefined;
  const folders = shellPath.split(delimiter).map(folder => isAbsolute(folder) ? resolve(folder) : "");
  const own = folders.indexOf(dirname(path));
  if (own < 0) return undefined;
  // A nested shell lists the shim's folder again.
  for (const folder of folders.slice(own + 1)) {
    if (folder === "" || folder === folders[own]) continue;
    const candidate = join(folder, kind);
    if (isExecutableFile(candidate)) return candidate;
  }
  return undefined;
}
