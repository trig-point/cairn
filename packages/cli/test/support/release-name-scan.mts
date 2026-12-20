import { basename, dirname, sep } from "node:path";
import { treeBytes } from "../host-install-fixture.mts";

const RELEASE_NAME = /cairn-[0-9a-f]{40}(?![0-9a-f])/giu;

/** A Codex hook dispatcher, which the connector writes into the profile's `.cairn-profile` folder per release. */
const DISPATCHER = /^dispatch(?:-[0-9a-f]+)?\.mjs$/u;

/** JSON keys whose values name real releases on purpose: started releases, the release link record, and corpus release slots. */
const EXEMPT_KEYS = new Set(["startedRelease", "releaseLink", "releaseSlot"]);

type Leak = Readonly<{ path: string; names: readonly string[] }>;
type ScanOptions = Readonly<{
  /** Folders that are not persisted output, such as the release tree itself; matched on a separator boundary. */
  skip?: readonly string[];
  /** Exact files that keep a real release path on purpose, such as the host launcher, which pins a bin.js hash. */
  exemptFiles?: readonly string[];
  /** Folders inside a release that only the test fixture creates, such as its fake tools; removed from text before the scan. */
  fixtureFolders?: readonly string[];
}>;

function withoutExemptKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutExemptKeys);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !EXEMPT_KEYS.has(key)).map(([key, child]) => [key, withoutExemptKeys(child)]));
}

function scannedText(path: string, text: string): string {
  if (!path.endsWith(".json")) return text;
  try { return JSON.stringify(withoutExemptKeys(JSON.parse(text))); }
  catch { return text; }
}

/** The folder as a whole path component: `agents` never matches the start of `agents-backup`. */
const wholeFolder = (folder: string) => new RegExp(`${folder.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?=[\\\\/"'\\s,;)\\]}]|$)`, "gmu");

const within = (path: string, folder: string) => path === folder || path.startsWith(`${folder}${sep}`);

/**
 * Every file under `root` that names a `cairn-<40hex>` release folder outside the stated exemptions. `scanned` lists
 * every file read, so a caller can prove the outputs it cares about were looked at.
 */
export async function releaseNameLeaks(root: string, options: ScanOptions = {}): Promise<Readonly<{ scanned: readonly string[]; leaks: readonly Leak[] }>> {
  const relative = (path: string) => path.slice(root.length);
  const skip = (options.skip ?? []).map(relative);
  const exempt = new Set((options.exemptFiles ?? []).map(relative));
  const fixtureSpellings = (options.fixtureFolders ?? []).flatMap((folder) => [folder, JSON.stringify(folder).slice(1, -1), JSON.stringify(JSON.stringify(folder).slice(1, -1)).slice(1, -1)]);
  const files = Object.entries(await treeBytes(root)).filter(([path]) => !skip.some((folder) => within(path, folder)));
  const leaks: Leak[] = [];
  for (const [path, bytes] of files) {
    if (exempt.has(path) || (DISPATCHER.test(basename(path)) && basename(dirname(path)) === ".cairn-profile")) continue;
    const text = fixtureSpellings.reduce((current, folder) => current.replace(wholeFolder(folder), ""), Buffer.from(bytes, "base64").toString("utf8"));
    const names = scannedText(path, text).match(RELEASE_NAME);
    if (names !== null) leaks.push({ path, names: [...new Set(names.map((name) => name.toLowerCase()))] });
  }
  return { scanned: files.map(([path]) => path), leaks };
}

/** Text the scan treats like a persisted file, for outputs that are rendered but not written, such as admit's re-render. */
export function textNamesRelease(text: string): readonly string[] {
  return [...new Set((text.match(RELEASE_NAME) ?? []).map((name) => name.toLowerCase()))];
}
