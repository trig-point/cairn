import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";

export async function resolveDarwinExecutable(path: string | undefined): Promise<string | undefined> {
  if (path === undefined || !isAbsolute(path)) return undefined;
  try {
    const resolved = await realpath(path);
    return (await stat(resolved)).isFile() ? resolved : undefined;
  } catch { return undefined; }
}
