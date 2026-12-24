import { posix, win32 } from "node:path";

const MACOS_PRIVATE_ROOTS = ["/tmp", "/var", "/etc"] as const;

export function withoutTrailingSeparator(path: string, platform: NodeJS.Platform): string {
  const pathImplementation = platform === "win32" ? win32 : posix;
  const root = pathImplementation.parse(path).root;
  // A backslash is part of a name outside Windows.
  const separator = platform === "win32" ? /[\\/]$/u : /\/$/u;
  let trimmed = path;
  while (trimmed.length > root.length && separator.test(trimmed)) {
    trimmed = trimmed.slice(0, -1);
  }
  return trimmed;
}

function underRoot(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

/** macOS links /tmp, /var and /etc to /private, so a conversation may have recorded either form. */
function macosPrivateForm(path: string): string | undefined {
  for (const root of MACOS_PRIVATE_ROOTS) {
    if (underRoot(path, `/private${root}`)) {
      return path.slice("/private".length);
    }
    if (underRoot(path, root)) {
      return `/private${path}`;
    }
  }
  return undefined;
}

/**
 * The spellings of one directory a session store may hold: the realpath, the path as the form gave
 * it, and on macOS the /private form of each. A symlink spelling the form did not pick is not included.
 */
export function directoryAliases(
  givenDirectory: string,
  resolvedDirectory: string,
  platform: NodeJS.Platform,
): readonly string[] {
  const aliases = new Set<string>();
  for (const path of [resolvedDirectory, givenDirectory]) {
    const trimmed = withoutTrailingSeparator(path, platform);
    aliases.add(trimmed);
    if (platform === "darwin") {
      const privateForm = macosPrivateForm(trimmed);
      if (privateForm !== undefined) aliases.add(privateForm);
    }
  }
  return [...aliases];
}

/** Path equality under the platform rule: case and separator blind on Windows, exact elsewhere. */
export function samePath(left: string, right: string, platform: NodeJS.Platform): boolean {
  const leftTrimmed = withoutTrailingSeparator(left, platform);
  const rightTrimmed = withoutTrailingSeparator(right, platform);
  if (platform !== "win32") {
    return leftTrimmed === rightTrimmed;
  }
  const folded = (path: string): string => path.replaceAll("\\", "/").toLowerCase();
  return folded(leftTrimmed) === folded(rightTrimmed);
}

export function matchesAnyAlias(path: string, aliases: readonly string[], platform: NodeJS.Platform): boolean {
  return aliases.some((alias) => samePath(path, alias, platform));
}
