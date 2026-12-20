import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { ATOMIC_JOB_SOURCE } from "./windows-atomic-job.ts";
import { ATOMIC_GUARDIAN_SOURCE } from "./windows-atomic-guardian.ts";
import { ATOMIC_LAUNCHER_SOURCE } from "./windows-atomic-launcher.ts";
import { ATOMIC_SESSION_SOURCE } from "./windows-atomic-session.ts";
import { WINDOWS_ATOMIC_METADATA } from "./windows-atomic-metadata.ts";

export interface WindowsAtomicAsset {
  url: URL;
  bytes: Buffer;
  sources: ReadonlyMap<string, string>;
  metadata: typeof WINDOWS_ATOMIC_METADATA;
}

/** Verifies packaged Windows bytes for the supplied target, including remote targets, without starting a process. */
export async function windowsAtomicAsset(
  target: { platform: string; arch: string } = { platform: process.platform, arch: process.arch },
): Promise<WindowsAtomicAsset> {
  if (target.platform !== "win32" || target.arch !== "x64") throw new Error("Windows atomic sessions require Windows x64");
  const metadata = WINDOWS_ATOMIC_METADATA;
  const manifest = new URL("./windows-atomic/manifest.json", import.meta.url);
  if (!isDeepStrictEqual(JSON.parse(await readFile(manifest, "utf8")), metadata)) throw new Error("Windows atomic manifest mismatch");
  const url = new URL(`./windows-atomic/${metadata.executable}`, import.meta.url);
  const bytes = await readFile(url);
  if (createHash("sha256").update(bytes).digest("hex") !== metadata.sha256) throw new Error("Windows atomic executable digest mismatch");
  const sources = new Map([
    ["native.cs", ATOMIC_JOB_SOURCE],
    ["guardian.cs", `using System;\nusing System.ComponentModel;\nusing System.Runtime.InteropServices;\nusing System.Text;\n${ATOMIC_GUARDIAN_SOURCE}`],
    ["session.cs", ATOMIC_SESSION_SOURCE],
    ["launcher.cs", ATOMIC_LAUNCHER_SOURCE],
  ]);
  if (!isDeepStrictEqual([...sources.keys()].sort(), Object.keys(metadata.sourceDigests).sort())) throw new Error("Windows atomic source set mismatch");
  for (const [name, source] of sources) {
    if (createHash("sha256").update(source).digest("hex") !== Reflect.get(metadata.sourceDigests, name)) throw new Error("Windows atomic source digest mismatch");
  }
  return { url, bytes, sources, metadata };
}
