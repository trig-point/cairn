import { posix, win32 } from "node:path";

export type PathRules = typeof posix;
export function pathRulesFor(platform: string): PathRules { return platform === "win32" ? win32 : posix; }

export function pathIdentity(value: string, rules: PathRules): string {
  if (rules === win32) return win32.resolve(value).toLowerCase();
  const normalized = rules.normalize(value);
  return normalized.length > 1 && normalized.endsWith(rules.sep) ? normalized.slice(0, -1) : normalized;
}

export function samePath(first: string, second: string, rules: PathRules): boolean {
  return pathIdentity(first, rules) === pathIdentity(second, rules);
}
