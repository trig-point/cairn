import { existsSync } from "node:fs";
import { chmod, readdir, realpath, rm, rmdir, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathIdentity, pathRulesFor } from "./path-identity.ts";
import type { AfterExitRemoval } from "./uninstall-after-exit.ts";
import { CheckoutRetained, contains, entryAt, entryPlace, isGitCheckout, isSyncRunScratch, overlaps, pathErrorReason, plainRealpath, qualifyPath, resolvedPath, SYNC_RUN_REPOSITORIES } from "./uninstall-files.ts";

/** A path setup or install writes; a tree is removed whole except for any Git checkout inside it. */
export type StateEntry = Readonly<{ path: string; kind: "file" | "tree" }>;
/** A folder whose own name says it is Cairn's: removed once the named entries in it are gone and it is empty. */
type StateFolder = Readonly<{ path: string }>;
/**
 * `afterExit` is set when this uninstall runs from the bootstrap's Windows tools folder, which goes once it exits. `removedLater`
 * are files uninstall removes after this plan, such as the install receipt; a folder holding one is left for that step.
 */
export type StateLayout = Readonly<{ entries: readonly StateEntry[]; folders: readonly StateFolder[]; protectedRoots: readonly string[]; kept: readonly KeptPath[]; removedLater?: readonly string[];
  platform?: NodeJS.Platform; afterExit?: AfterExitRemoval | undefined; retained?: RetainedOwnership | undefined; releasedWithLock?: readonly string[]; removedEarlier?: readonly string[];
  personal?: PersonalPaths | undefined }>;
/** What a person entered and no removal may reach: the files, and the links on the way to them by where each link lies. */
export type PersonalPaths = Readonly<{ guarded: readonly string[]; links: readonly string[] }>;
/** `removable` paths get a removal command in the output; a folder that also holds other files never does. */
export type KeptPath = Readonly<{ path: string; reason: string; removable?: boolean; /** Kept only until this Docker volume is gone. */ volume?: string; /** Named in the "Kept:" list, not on a line of its own. */ listed?: true;
  /** Not there yet: this run writes it, so its folder stays. */ arriving?: true }>;
/** `folders` are the planned paths that were empty Cairn folders; they are only ever removed with rmdir. */
export type StatePlan = Readonly<{ remove: string[]; kept: KeptPath[]; folders: string[]; afterExit?: AfterExitRemoval | undefined }>;

/** One argument of a command a person pastes into this system's shell. */
export const quoted = (value: string, platform: NodeJS.Platform): string =>
  platform === "win32" ? `'${value.replaceAll("'", "''")}'` : `'${value.replaceAll("'", "'\\''")}'`;

export function removalCommand(paths: readonly string[], platform: NodeJS.Platform): string {
  const list = paths.map((path) => quoted(path, platform));
  return platform === "win32" ? `Remove-Item -LiteralPath ${list.join(", ")} -Recurse -Force` : `rm -rf ${list.join(" ")}`;
}

/** A path uninstall may not or cannot reach. Behind a link it may not be Cairn's, so only one in a checkout gets a removal command. */
export async function refusedPath(path: string, error: unknown): Promise<KeptPath> {
  return { path, reason: pathErrorReason(error), removable: error instanceof CheckoutRetained && await resolvedPath(path, plainRealpath) === path };
}

export function keptLine(kept: KeptPath, platform: NodeJS.Platform): string {
  return `Kept ${kept.path}: ${kept.reason}.${kept.removable === true ? ` Remove it with: ${removalCommand([kept.path], platform)}` : ""}`;
}

/**
 * Protected roots by identity (device and inode), so a login reached through a symlink or another spelling of the
 * same folder is still recognised. `above` holds every real folder that contains a root.
 */
type Guard = Readonly<{ roots: ReadonlySet<string>; above: ReadonlySet<string>; paths: readonly string[]; resolved: readonly string[] }>;

export type RetainedOwnership = Readonly<{
  paths: readonly string[];
  labels: readonly string[];
  service(label: string): boolean;
  inside(path: string): Promise<boolean>;
  holds(path: string): Promise<boolean>;
  protects(path: string): Promise<boolean>;
}>;

async function identity(path: string): Promise<string | undefined> {
  try {
    const entry = await stat(path, { bigint: true });
    return `${entry.dev}:${entry.ino}`;
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
    throw error;
  }
}

async function protectionGuard(protectedRoots: readonly string[], retainMissing = false): Promise<Guard> {
  const roots = new Set<string>();
  const above = new Set<string>();
  const resolved: string[] = [];
  for (const root of protectedRoots) {
    const rootIdentity = await identity(root);
    if (rootIdentity === undefined && !retainMissing) continue;
    if (rootIdentity !== undefined) roots.add(rootIdentity);
    const canonical = await resolvedPath(root, realpath);
    resolved.push(canonical);
    for (let current = dirname(canonical); ; current = dirname(current)) {
      const folder = await identity(current);
      if (folder !== undefined) above.add(folder);
      if (current === dirname(current)) break;
    }
  }
  return { roots, above, paths: protectedRoots, resolved };
}

export async function retainedOwnership(paths: readonly string[], labels: readonly string[]): Promise<RetainedOwnership> {
  const guard = await protectionGuard(paths, true);
  const inside = (path: string) => insideProtected(path, guard, false);
  const holds = (path: string) => holdsRetainedPath(path, guard);
  return { paths, labels, service: label => labels.includes(label), inside, holds,
    protects: async path => await inside(path) || await holds(path) };
}

async function holdsRetainedPath(path: string, guard: Guard): Promise<boolean> {
  if (guard.resolved.length === 0) return false;
  if (await holdsProtected(path, guard, false)) return true;
  const entry = await entryAt(path);
  if (!entry?.isDirectory()) return false;
  for (const name of await readdir(path)) {
    const child = join(path, name);
    if (await insideProtected(child, guard, false) || await holdsRetainedPath(child, guard)) return true;
  }
  return false;
}

/** The logins that are, or sit inside, one of `folders`, compared by identity. */
export async function loginsInside(logins: readonly string[], folders: readonly string[]): Promise<string[]> {
  const cairn = new Set((await Promise.all(folders.map(identity))).filter((folder) => folder !== undefined));
  const inside: string[] = [];
  for (const login of logins) {
    if (await identity(login) === undefined) continue;
    for (let current = await realpath(login); ; current = dirname(current)) {
      if (cairn.has(await identity(current) ?? "")) { inside.push(login); break; }
      if (current === dirname(current)) break;
    }
  }
  return inside;
}

async function insideProtected(path: string, guard: Guard, lexical = true): Promise<boolean> {
  if (lexical && guard.paths.some(root => contains(root, path))) return true;
  if (guard.resolved.length === 0) return false;
  if (!lexical && await insideResolved(path, guard.resolved)) return true;
  for (let current = path; ; current = dirname(current)) {
    const folder = await identity(current);
    if (folder !== undefined && guard.roots.has(folder)) return true;
    if (current === dirname(current)) return false;
  }
}

async function insideResolved(path: string, roots: readonly string[]): Promise<boolean> {
  const canonical = await resolvedPath(path, realpath);
  return roots.some(root => contains(root, canonical));
}

async function holdsProtected(path: string, guard: Guard, lexical = true): Promise<boolean> {
  const entry = await entryAt(path);
  if (entry === undefined || entry.isSymbolicLink() || !entry.isDirectory()) return false;
  for (const root of lexical ? guard.paths : []) if (root !== path && contains(path, root) && await entryAt(root) !== undefined) return true;
  const folder = await identity(path);
  return folder !== undefined && guard.above.has(folder);
}

// Walks without following links; a checkout or protected root anywhere below a tree keeps the folders above it.
async function planTree(path: string, guard: Guard, plan: StatePlan, retained: RetainedOwnership | undefined, personal: PersonalGuard): Promise<boolean> {
  const entry = await entryAt(path);
  if (entry === undefined) return false;
  // Before any check that follows links: this one may lead where nothing can be read.
  const links = await linksIn(path, personal);
  if (links === "itself") { plan.kept.push({ path, reason: "it leads to your data" }); return true; }
  if (await retained?.inside(path)) { plan.kept.push({ path, reason: "existing member data" }); return true; }
  if (await insideProtected(path, personal)) { plan.kept.push({ path, reason: "your data", listed: true }); return true; }
  if (await insideProtected(path, guard)) { plan.kept.push({ path, reason: "agent CLI login or authoring root", removable: false }); return true; }
  if (plan.kept.some((kept) => kept.path === path)) return true;
  if (entry.isDirectory() && await isGitCheckout(path)) { plan.kept.push({ path, reason: "Git checkout", removable: true }); return true; }
  const holdsKept = plan.kept.some((kept) => kept.path !== path && contains(path, kept.path)) || links === "below" || await holdsProtected(path, personal);
  if (!entry.isDirectory() || !holdsKept && !await retained?.holds(path) && !await holdsProtected(path, guard) && !await holdsCheckout(path)) { plan.remove.push(path); return false; }
  const names = await readdir(path);
  let keptBelow = plan.kept.some((kept) => kept.arriving === true && dirname(kept.path) === path);
  for (const name of names) if (await planTree(join(path, name), guard, plan, retained, personal)) keptBelow = true;
  if (!keptBelow) plan.remove.push(path);
  return keptBelow;
}

type PersonalGuard = Guard & Pick<PersonalPaths, "links">;

/** Whether `path` is a link on the way to the person's data, or holds one. Without it, a new install would not find what is behind. */
async function linksIn(path: string, { links }: PersonalGuard): Promise<"itself" | "below" | undefined> {
  if (links.length === 0) return undefined;
  const place = await entryPlace(path), inside = links.filter((link) => contains(place, link));
  if (inside.some((link) => contains(link, place))) return "itself";
  return inside.length > 0 ? "below" : undefined;
}

async function holdsCheckout(path: string): Promise<boolean> {
  const syncRun = await isSyncRunScratch(path);
  for (const name of await readdir(path)) {
    if (syncRun && SYNC_RUN_REPOSITORIES.includes(name)) continue;
    const child = join(path, name);
    const entry = await entryAt(child);
    if (entry?.isDirectory() && (await isGitCheckout(child) || await holdsCheckout(child))) return true;
  }
  return false;
}

/** Plans removal of every entry that exists, then of each Cairn folder those removals leave empty. */
export async function planState(layout: StateLayout): Promise<StatePlan> {
  const plan: StatePlan = { remove: [], kept: [...layout.kept], folders: [], afterExit: layout.afterExit };
  const { retained } = layout;
  const guard = await protectionGuard(layout.protectedRoots.filter(root => !retained?.paths.includes(root)));
  const personal: PersonalGuard = { ...await protectionGuard(layout.personal?.guarded ?? []), links: layout.personal?.links ?? [] };
  for (const { path, kind } of layout.entries) {
    // Ancestors only: no symlink and no checkout above an entry. Protected roots are checked per entry below.
    await qualifyPath(dirname(path), []);
    if (kind === "tree") await planTree(path, guard, plan, retained, personal);
    else if (await entryAt(path) !== undefined && await linksIn(path, personal) === undefined && !await retained?.protects(path) && !await insideProtected(path, guard) && !await insideProtected(path, personal)) plan.remove.push(path);
  }
  const rules = pathRulesFor(layout.platform ?? process.platform);
  const key = (path: string) => pathIdentity(path, rules);
  const removing = new Set([...plan.remove, ...(layout.releasedWithLock ?? []), ...(layout.removedEarlier ?? [])].map(key));
  for (const { path } of layout.folders) {
    const entry = await entryAt(path);
    if (!entry?.isDirectory() || entry.isSymbolicLink() || removing.has(key(path))) continue;
    if (layout.removedLater?.some((later) => key(dirname(later)) === key(path) && existsSync(later)) === true) continue;
    const remaining = (await readdir(path)).map((name) => join(path, name))
      .filter((child) => !removing.has(key(child)));
    if (remaining.length === 0 && !await retained?.protects(path) && !await insideProtected(path, guard) && !await holdsProtected(path, guard)) {
      plan.remove.push(path);
      removing.add(key(path));
      plan.folders.push(path);
    } else if (remaining.some((child) => !plan.kept.some((kept) => overlaps(kept.path, child)))) {
      plan.kept.push({ path, reason: "files remain there" });
    }
  }
  if (retained !== undefined) await protectKeptNotices(plan.kept, retained);
  return plan;
}

async function protectKeptNotices(paths: KeptPath[], retained: RetainedOwnership): Promise<void> {
  for (const [index, kept] of paths.entries()) {
    if (kept.removable && await retained.protects(kept.path)) paths[index] = { ...kept, removable: false };
  }
}

async function removeQuietly(path: string): Promise<void> {
  const entry = await entryAt(path);
  if (entry === undefined) return;
  if (entry.isSymbolicLink()) {
    // A Windows directory link refuses unlink; rmdir removes the link and never its target.
    try { await unlink(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === "EPERM" || (error as NodeJS.ErrnoException).code === "EISDIR") await rmdir(path); else throw error; }
  } else if (entry.isDirectory()) {
    await chmod(path, entry.mode | 0o700);
    for (const name of await readdir(path)) await removeQuietly(join(path, name));
    await rmdir(path);
  } else await rm(path);
}

/** Splits the plan at the install lock: the lock and the folders after it go once the lock is released. */
export function splitAtLock(plan: StatePlan, lockPath: string): [string[], string[]] {
  const index = plan.remove.findIndex((path) => path.startsWith(lockPath));
  return index === -1 ? [plan.remove, []] : [plan.remove.slice(0, index), plan.remove.slice(index)];
}

/**
 * The one check every uninstall removal passes at apply time: no folder above the path is a link or a checkout, checked again
 * right before the removal so one swapped after planning is refused; the path is not a protected login or checkout, is not
 * inside one, and holds none, by identity. A link is judged by the folder it sits in, never by its target.
 */
export async function removalGuard(protectedRoots: readonly string[], retained?: RetainedOwnership): Promise<(path: string) => Promise<void>> {
  const guard = await protectionGuard(protectedRoots.filter(root => !retained?.paths.includes(root)));
  return async (path) => {
    const entry = await entryAt(path);
    if (entry === undefined) return;
    if (await retained?.protects(path)) throw new Error(`Existing member data retained: ${path}`);
    await qualifyPath(dirname(path), []);
    if (guard.paths.some(root => contains(root, path)) || await insideProtected(entry.isSymbolicLink() ? dirname(path) : path, guard) || await holdsProtected(path, guard)
      || entry.isDirectory() && !entry.isSymbolicLink() && (await isGitCheckout(path) || await holdsCheckout(path))) throw new Error(`Git checkout or agent login retained: ${path}`);
  };
}

/** Removes the paths in order; a checkout or login that is inside one now, by path or by identity, stops the removal. */
export async function applyState(paths: readonly string[], protectedRoots: readonly string[], print: (line: string) => void,
  folders: readonly string[] = [], retained?: RetainedOwnership): Promise<void> {
  const check = await removalGuard(protectedRoots, retained);
  for (const path of paths) {
    if (await entryAt(path) === undefined) continue;
    await check(path);
    if (folders.includes(path)) {
      // A folder planned as empty is only ever removed empty.
      try { await rmdir(path); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOTEMPTY" && (error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        print(`Kept ${path}: it now holds files Cairn did not write.`);
        continue;
      }
    } else await removeQuietly(path);
    if (await entryAt(path) !== undefined) throw new Error(`removal unconfirmed ${path}`);
    print(`Removed ${path}.`);
  }
}
