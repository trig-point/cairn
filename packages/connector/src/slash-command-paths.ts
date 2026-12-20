import { lstat, readlink, realpath } from "node:fs/promises";
import path from "node:path";

export type PathPlatform = "win32" | "posix";
export type PathClass = "local" | "network" | "device";
export type Refusal = "outside its root" | "network path" | "device path" | "link loop" | "broken link" | "link in plugin path";
export type Resolution =
  | Readonly<{ kind: "resolved"; path: string; linked: boolean }>
  | Readonly<{ kind: "refused"; reason: Refusal }>
  | Readonly<{ kind: "missing" }>;

const MAX_LINK_HOPS = 40;
const LOCAL_NAMESPACE = /^(?:\\\\\?\\|\\\?\?\\)([a-z]:(?:\\.*)?)$/isu;
const HOST_PLATFORM: PathPlatform = process.platform === "win32" ? "win32" : "posix";

function api(platform: PathPlatform): path.PlatformPath {
  return platform === "win32" ? path.win32 : path.posix;
}

function code(error: unknown): unknown {
  return typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
}

export function refused(reason: Refusal): Resolution {
  return { kind: "refused", reason };
}

function refusalFor(kind: PathClass): Refusal | undefined {
  return kind === "network" ? "network path" : kind === "device" ? "device path" : undefined;
}

function absent(error: unknown): undefined {
  if (code(error) === "ENOENT") return undefined;
  throw error;
}

type Walk = { current: string; pending: string[]; hops: number; linked: boolean };

function gone(walk: Walk): Resolution {
  return walk.linked ? refused("broken link") : { kind: "missing" };
}

/** Drops a local `\\?\` or `\??\` prefix, which junction and final-path targets carry. */
function localForm(value: string, platform: PathPlatform = HOST_PLATFORM): string {
  if (platform !== "win32") return value;
  return LOCAL_NAMESPACE.exec(value.replaceAll("/", "\\"))?.[1] ?? value;
}

export function pathKey(value: string, platform: PathPlatform = HOST_PLATFORM): string {
  return platform === "win32" ? localForm(value, platform).toLowerCase() : value;
}

export function classifyPath(value: string, platform: PathPlatform = HOST_PLATFORM): PathClass {
  if (platform !== "win32") return "local";
  const text = value.replaceAll("/", "\\");
  if (LOCAL_NAMESPACE.test(text)) return "local";
  if (/^(?:\\\\[?.]\\|\\\?\?\\)unc(?:\\|$)/iu.test(text)) return "network";
  if (/^(?:\\\\[?.]\\|\\\?\?\\)/u.test(text)) return "device";
  return text.startsWith("\\\\") ? "network" : "local";
}

export function containsPath(root: string, candidate: string, platform: PathPlatform = HOST_PLATFORM): boolean {
  const paths = api(platform);
  const rel = paths.relative(pathKey(root, platform), pathKey(candidate, platform));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${paths.sep}`) && !paths.isAbsolute(rel));
}

/** Resolves links one path component at a time so no link target is touched before it is classified. */
export class LinkResolver {
  readonly #platform: PathPlatform;
  readonly #realDirectories = new Set<string>();
  readonly #drives = new Map<string, PathClass>();

  public constructor(platform: PathPlatform = HOST_PLATFORM) { this.#platform = platform; }

  public async resolve(start: string, exempt: string): Promise<Resolution> {
    const { root, names } = this.#split(api(this.#platform).resolve(localForm(start, this.#platform)));
    const walk: Walk = { current: root, pending: names, hops: 0, linked: false };
    while (walk.pending.length > 0) {
      const stopped = await this.#step(walk, exempt);
      if (stopped !== undefined) return stopped;
    }
    const real = await realpath(walk.current).catch(absent);
    if (real === undefined) return gone(walk);
    const path = localForm(real, this.#platform);
    // A reparse point that lstat does not report as a link still moves the real path.
    const linked = walk.linked || path !== walk.current;
    const refusal = linked ? await this.#refusal(path, exempt) : undefined;
    return refusal === undefined ? { kind: "resolved", path, linked } : refused(refusal);
  }

  async #step(walk: Walk, exempt: string): Promise<Resolution | undefined> {
    const next = api(this.#platform).join(walk.current, walk.pending.shift() ?? "");
    if (this.#realDirectories.has(next)) { walk.current = next; return undefined; }
    const details = await lstat(next).catch(absent);
    if (details === undefined) return gone(walk);
    if (!details.isSymbolicLink()) {
      if (details.isDirectory()) this.#realDirectories.add(next);
      walk.current = next;
      return undefined;
    }
    if (++walk.hops > MAX_LINK_HOPS) return refused("link loop");
    const text = await readlink(next);
    // Resolving first would turn a rooted `\??\pipe\name` into a drive path.
    const written = refusalFor(classifyPath(text, this.#platform));
    if (written !== undefined) return refused(written);
    const target = api(this.#platform).resolve(walk.current, localForm(text, this.#platform));
    const refusal = await this.#refusal(target, exempt);
    if (refusal !== undefined) return refused(refusal);
    const split = this.#split(target);
    walk.current = split.root;
    walk.pending.unshift(...split.names);
    walk.linked = true;
    return undefined;
  }

  #split(absolute: string): { root: string; names: string[] } {
    const paths = api(this.#platform);
    const root = paths.parse(absolute).root;
    return { root, names: absolute.slice(root.length).split(paths.sep).filter((name) => name !== "") };
  }

  async #refusal(target: string, exempt: string): Promise<Refusal | undefined> {
    if (containsPath(exempt, target, this.#platform)) return undefined;
    const written = refusalFor(classifyPath(target, this.#platform));
    if (written !== undefined || this.#platform !== "win32") return written;
    const drive = pathKey(api(this.#platform).parse(target).root, this.#platform);
    let driveKind = this.#drives.get(drive);
    if (driveKind === undefined) {
      // A mapped network drive resolves to its UNC share.
      try { driveKind = classifyPath(await realpath(drive), this.#platform); }
      catch (error) { if (code(error) === "ENOENT") return "broken link"; throw error; }
      this.#drives.set(drive, driveKind);
    }
    return refusalFor(driveKind);
  }
}

/** Resolves a plugin path below home, refusing a link on any component under the canonical home. */
export async function unlinkedPath(candidate: string, home: Readonly<{ logical: string; real: string }>, platform: PathPlatform = HOST_PLATFORM): Promise<Resolution> {
  const paths = api(platform);
  const base = [home.real, home.logical].find((root) => containsPath(root, candidate, platform));
  if (base === undefined) return refused("outside its root");
  let current = home.real;
  for (const name of paths.relative(base, localForm(candidate, platform)).split(paths.sep).filter((part) => part !== "")) {
    current = paths.join(current, name);
    try { if ((await lstat(current)).isSymbolicLink()) return refused("link in plugin path"); }
    catch (error) { if (code(error) === "ENOENT") return { kind: "missing" }; throw error; }
  }
  return { kind: "resolved", path: current, linked: false };
}
