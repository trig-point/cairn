import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CLAUDE_HOME_DIRECTORY, SHARED_RULES_INSTALLED } from "../profile-inventory.ts";

export const SHARED_RULES_CAP = 64 * 1024;

export interface SharedRules {
  readonly text?: string;
  /** Lines for the round record: the file's digest when read, otherwise why it was left out. */
  readonly notes: readonly string[];
}

/** Reads the installed shared agent rules once for the round and records the file's digest without fingerprinting it. A calibration round skips them. */
export function readSharedRules(enabled: boolean, home = homedir()): SharedRules {
  if (!enabled) return { notes: [] };
  const file = join(home, CLAUDE_HOME_DIRECTORY, SHARED_RULES_INSTALLED);
  try {
    const info = statSync(file);
    if (!info.isFile() || info.size > SHARED_RULES_CAP) throw new Error("Unusable shared rules");
    const text = readFileSync(file, "utf8");
    if (!text.trim() || Buffer.byteLength(text) > SHARED_RULES_CAP) throw new Error("Unusable shared rules");
    return { text, notes: [`Shared agent rules read, sha256 ${createHash("sha256").update(text).digest("hex")}`] };
  } catch {
    return { notes: [`Shared agent rules not offered: ${file} is missing, empty, too large or unreadable`] };
  }
}
