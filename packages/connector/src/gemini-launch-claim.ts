/** What the connector and the starter share of a Windows launch's arguments file; the starter itself is only ever run. */
import { link } from "node:fs/promises";

/** What the connector leaves for the starter in `<id>.args.json`. It holds values, so no error may quote it. */
export type GeminiStarterArguments = Readonly<{
  executable: string;
  args: readonly string[];
  set: Readonly<Record<string, string>>;
  unset: readonly string[];
}>;

export const GEMINI_ARGUMENTS_SUFFIX = ".args.json";

/**
 * Whoever links the arguments file to its one `.taken` name owns it: the starter or a cancel. A rename
 * can't decide this, because Windows lets two renames of one file to two names both succeed.
 */
export async function takeGeminiArguments(argumentsFile: string): Promise<boolean> {
  try {
    await link(argumentsFile, `${argumentsFile.slice(0, -GEMINI_ARGUMENTS_SUFFIX.length)}.taken`);
    return true;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "EEXIST" || code === "ENOENT") return false;
    throw error;
  }
}
