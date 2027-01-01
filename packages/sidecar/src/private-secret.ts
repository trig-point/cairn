import { open } from "node:fs/promises";
import { inspectNativeFile, isPrivateNativeReading, nativeHandleIdentity } from "@cairn/host-service";

/** The secret, read through the handle the private-file check inspected; a refusal never carries the file's contents. */
export async function readPrivateSecret(path: string, inspect = inspectNativeFile, platform = process.platform): Promise<string | { refused: string; cause?: unknown }> {
  const unverified = { refused: `the secret file ${path} could not be verified as private to this user` };
  let handle: Awaited<ReturnType<typeof open>>;
  try { handle = await open(path, "r"); }
  catch (error) { return { ...unverified, cause: error }; }
  try {
    const stats = await handle.stat({ bigint: true });
    const identity = platform === "win32" ? nativeHandleIdentity(stats) : { volume: stats.dev.toString(), fileId: stats.ino.toString() };
    // The native check allows group and other read on POSIX; a signing secret must not be readable by anyone else.
    if (platform !== "win32" && (stats.mode & 0o077n) !== 0n) return { refused: `the secret file ${path} is open to other users` };
    if (!isPrivateNativeReading(await inspect(path, "file"), path, identity)) return unverified;
    const secret = (await handle.readFile("utf8")).trim();
    return secret === "" || /\s/u.test(secret) ? { refused: `the secret file ${path} is empty or holds more than one line` } : secret;
  } catch (error) {
    return { ...unverified, cause: error };
  } finally {
    await handle.close();
  }
}
