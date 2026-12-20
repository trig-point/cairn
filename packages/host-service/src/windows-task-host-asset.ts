import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { TASK_HOST_SOURCE } from "./windows-task-host.ts";
import { WINDOWS_TASK_HOST_METADATA } from "./windows-task-host-metadata.ts";

export interface WindowsTaskHostAsset {
  url: URL;
  bytes: Buffer;
  sources: ReadonlyMap<string, string>;
  metadata: typeof WINDOWS_TASK_HOST_METADATA;
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const nested of Object.values(value)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}

/** The pin every call verifies against: a private frozen copy, never exposed, so callers cannot mutate what subsequent calls compare. */
const PINNED = deepFreeze(structuredClone(WINDOWS_TASK_HOST_METADATA));

/** Verifies packaged Windows bytes for the supplied target, including remote targets, without starting a process. */
export async function windowsTaskHostAsset(
  target: { platform: string; arch: string } = { platform: process.platform, arch: process.arch },
): Promise<WindowsTaskHostAsset> {
  if (target.platform !== "win32" || target.arch !== "x64") throw new Error("The Windows task host requires Windows x64");
  if (!isDeepStrictEqual(JSON.parse(await readFile(new URL("./windows-task-host/manifest.json", import.meta.url), "utf8")), PINNED)) throw new Error("Windows task host manifest mismatch");
  const url = new URL(`./windows-task-host/${PINNED.executable}`, import.meta.url);
  const bytes = await readFile(url);
  if (createHash("sha256").update(bytes).digest("hex") !== PINNED.sha256) throw new Error("Windows task host executable digest mismatch");
  const sources = new Map([["host", TASK_HOST_SOURCE]]);
  for (const [name, text] of sources) {
    if (createHash("sha256").update(text).digest("hex") !== Reflect.get(PINNED.sourceDigests, name)) throw new Error("Windows task host source digest mismatch");
  }
  return { url, bytes, sources, metadata: structuredClone(PINNED) };
}
