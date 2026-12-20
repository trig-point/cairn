import { lstatSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";

export function sameWindowsPath(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

export function windowsDirectory(path: string): string {
  const absolute = resolve(path);
  for (let ancestor = absolute; ; ancestor = dirname(ancestor)) {
    if (!lstatSync(ancestor, { bigint: true }).isDirectory()) throw new Error("Review ownership unknown");
    if (ancestor === dirname(ancestor)) break;
  }
  const canonical = realpathSync.native(absolute);
  const parent = dirname(absolute);
  if (parent !== absolute && !sameWindowsPath(dirname(canonical), realpathSync.native(parent))) {
    throw new Error("Review ownership unknown");
  }
  return canonical;
}
