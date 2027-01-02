import { randomUUID } from "node:crypto";
import { lstat, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse as parseToml } from "smol-toml";
import { DEFAULT_CLAUDE_HOME_RELATIVE_PATH } from "@cairn/contract/config";
import { CLAUDE_BYPASS_ACCEPTANCE_FIELD, type ReceiptEntry } from "@cairn/contract/install-receipt";
import type { RetainedOwnership } from "./uninstall-state.ts";
import { contains, entryAt } from "./uninstall-files.ts";
import { readOptionalText } from "./optional-text.ts";

/**
 * Undoes the agent trust the connector recorded (CAI-3250). These files sit under protected agent-config roots, so this
 * structured edit preserves other settings and removes an empty settings file only when Cairn created it.
 */
type TrustEntry = Extract<ReceiptEntry, { kind: "agent-trust" }>;

/** A recorded change still in its file, with the identity its folder had when uninstall planned the edit. */
export type TrustUndo = Readonly<{ entry: TrustEntry; folder: Readonly<{ dev: bigint; ino: bigint }> }>;

type Edit = Readonly<{ text: string; done: string; remove?: true }> | Readonly<{ kept: string; problem: boolean }> | undefined;

const label = ({ key, field }: TrustEntry) => key === "" ? field : key;
const keptLine = (entry: TrustEntry, reason: string) => `Kept ${entry.path}: ${reason}; Cairn's trust for ${label(entry)} is still in it.`;
const changed = (entry: TrustEntry): Edit => ({ kept: `Kept ${entry.path} ${label(entry)}: changed after Cairn set it.`, problem: false });
const unreadable = (entry: TrustEntry, reason: string): Edit => ({ kept: keptLine(entry, reason), problem: true });

export function previewTrust({ entry }: TrustUndo): string {
  return `Would undo the trust Cairn added for ${label(entry)} in ${entry.path}.`;
}

/** Each recorded change that is still there; a file Cairn would not edit is named, and one it cannot read keeps the receipt. */
export async function planTrust(entries: readonly ReceiptEntry[], home: string | undefined, named: string[], failures: string[], retained?: RetainedOwnership, claudeConfigDir?: string): Promise<TrustUndo[]> {
  const undos: TrustUndo[] = [];
  for (const entry of entries.filter((item): item is TrustEntry => item.kind === "agent-trust" && item.ownership === "shared")) {
    if (await retained?.protects(entry.path)) continue;
    const problem = await pathProblem(entry, home, claudeConfigDir);
    if (problem !== undefined) { failures.push(keptLine(entry, problem)); continue; }
    let text: string | undefined;
    try { text = await readOptionalText(entry.path); }
    catch { failures.push(keptLine(entry, "it could not be read")); continue; }
    const edit = text === undefined ? undefined : editFor(entry, text);
    if (edit === undefined) continue;
    if ("kept" in edit) { (edit.problem ? failures : named).push(edit.kept); continue; }
    const folder = await lstat(dirname(entry.path), { bigint: true });
    undos.push({ entry, folder: { dev: folder.dev, ino: folder.ino } });
  }
  return undos;
}

/** Checks every guard again at edit time, and renames only when the file still holds what the edit was made from. */
export async function undoTrust(undos: readonly TrustUndo[], home: string | undefined, print: (line: string) => void, left: (line: string) => void, retained?: RetainedOwnership, claudeConfigDir?: string): Promise<void> {
  for (const { entry, folder } of undos) {
    const keep = (reason: string) => { left(keptLine(entry, reason)); };
    if (await retained?.protects(entry.path)) continue;
    const problem = await pathProblem(entry, home, claudeConfigDir);
    if (problem !== undefined) { keep(problem); continue; }
    const result = await readUndoSource(entry, folder);
    if ("reason" in result) { keep(result.reason); continue; }
    const { text } = result;
    const edit = text === undefined ? undefined : editFor(entry, text);
    if (edit === undefined) continue;
    if ("kept" in edit) { (edit.problem ? left : print)(edit.kept); continue; }
    const refused = await replaceText(entry.path, text!, edit.text, edit.remove === true);
    if (refused === undefined) print(edit.done);
    else keep(refused);
  }
}

async function readUndoSource(entry: TrustEntry, expected: TrustUndo["folder"]): Promise<{ text: string | undefined } | { reason: string }> {
  let current;
  try { current = await lstat(dirname(entry.path), { bigint: true }); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
  }
  if (current?.dev !== expected.dev || current.ino !== expected.ino) return { reason: "its folder was replaced after uninstall checked it" };
  try { return { text: await readOptionalText(entry.path) }; }
  catch { return { reason: "it could not be read" }; }
}

/** Replaces or removes only a regular file whose contents still match the source of the edit. */
async function replaceText(path: string, expected: string, replacement: string, remove: boolean): Promise<string | undefined> {
  const staging = `${path}.cairn-uninstall-${randomUUID()}.tmp`;
  try {
    const target = await lstat(path);
    if (!target.isFile()) return "it is no longer a regular file";
    if (!remove) await writeFile(staging, replacement, { flag: "wx", mode: target.mode & 0o777 });
    if (await readFile(path, "utf8") !== expected) return "it changed while uninstall was editing it";
    if (remove) await rm(path);
    else await rename(staging, path);
    return undefined;
  } catch { return "it could not be rewritten"; }
  finally { await rm(staging, { force: true }); }
}

/** The file the CLI reads trust from, under home or an absolute CLAUDE_CONFIG_DIR, reached through no link: anything else is never edited. */
async function pathProblem(entry: TrustEntry, home: string | undefined, claudeConfigDir: string | undefined): Promise<string | undefined> {
  const roots = home === undefined ? [] : entry.cli === "claude" && claudeConfigDir !== undefined && isAbsolute(claudeConfigDir) ? [home, claudeConfigDir] : [home];
  const bypass = entry.field === CLAUDE_BYPASS_ACCEPTANCE_FIELD;
  const matches = (root: string) => {
    if (bypass) {
      return (root === home && relative(join(root, DEFAULT_CLAUDE_HOME_RELATIVE_PATH, "settings.json"), entry.path) === "") ||
        (root === claudeConfigDir && relative(join(root, "settings.json"), entry.path) === "");
    }
    const expected = entry.cli === "claude" ? join(root, ".claude.json") : join(root, ".codex", "config.toml");
    return relative(expected, entry.path) === "";
  };
  const root = roots.find((candidate) => matches(candidate) && contains(candidate, entry.path));
  if (root === undefined || resolve(entry.path) !== entry.path) {
    return `it is not the file ${entry.cli} reads trust from`;
  }
  try {
    for (let current = entry.path; relative(root, current) !== ""; current = dirname(current)) {
      if ((await entryAt(current))?.isSymbolicLink() === true) return current === entry.path ? "it is a link" : `${current} is a link`;
    }
  } catch { return "it could not be checked"; }
  return undefined;
}

function editFor(entry: TrustEntry, text: string): Edit {
  return entry.cli === "claude" ? claudeEdit(entry, text) : codexEdit(entry, text);
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Restores the field only while it still holds what Cairn wrote, in the format the connector's own writer uses. */
function claudeEdit(entry: TrustEntry, text: string): Edit {
  let root: unknown;
  try { root = JSON.parse(text); } catch { return unreadable(entry, "it is not valid JSON"); }
  if (!isRecord(root)) return unreadable(entry, "it does not hold a JSON object");
  const projects = entry.key === "" ? undefined : root.projects ?? {};
  if (projects !== undefined && !isRecord(projects)) return unreadable(entry, "its projects value is not an object");
  const holder = projects === undefined ? root : projects[entry.key] ?? {};
  if (!isRecord(holder)) return changed(entry);
  const current = Object.hasOwn(holder, entry.field) ? { state: "value", value: holder[entry.field] } : { state: "absent" };
  if (!isDeepStrictEqual(current, { state: "value", value: entry.written })) return isDeepStrictEqual(current, entry.prior) ? undefined : changed(entry);
  if (entry.prior.state === "absent") Reflect.deleteProperty(holder, entry.field);
  else holder[entry.field] = entry.prior.value;
  if (projects !== undefined && entry.entryAdded === true && Object.keys(holder).length === 0) Reflect.deleteProperty(projects, entry.key);
  const done = entry.prior.state === "value" ? `Restored ${entry.field} for ${label(entry)} in ${entry.path}.` : `Removed the trust Cairn added for ${label(entry)} from ${entry.path}.`;
  return { text: `${JSON.stringify(root, null, 2)}\n`, done,
    ...(entry.field === CLAUDE_BYPASS_ACCEPTANCE_FIELD && entry.fileAdded === true && Object.keys(root).length === 0 ? { remove: true } : {}) };
}

const PROJECT_HEADER = /^\s*\[projects\.(?<key>"(?:[^"\\]|\\.)*"|'[^']*')\]\s*$/u;
const TRUST_LEVEL = /^\s*trust_level\s*=\s*(?<level>"[^"]*"|'[^']*')\s*$/u;

/** A text edit of the one table: its trust_level line goes, and so do its header and Cairn's blank line once nothing else is in it. */
function codexEdit(entry: TrustEntry, text: string): Edit {
  const lines = text.split("\n");
  const headers = lines.flatMap((line, index) => tomlKey(line) === entry.key ? [index] : []);
  if (headers.length === 0) return parsedTrust(entry, text);
  if (headers.length > 1) return unreadable(entry, `its table for ${entry.key} appears more than once`);
  const start = headers[0]!;
  const next = lines.findIndex((line, index) => index > start && /^\s*\[/u.test(line));
  const body = [...lines.keys()].slice(start + 1, next < 0 ? lines.length : next);
  const levels = body.filter((index) => /^\s*trust_level\s*=/u.test(lines[index]!));
  if (levels.length === 0) return parsedTrust(entry, text);
  const level = levels.length === 1 ? TRUST_LEVEL.exec(lines[levels[0]!]!)?.groups?.level : undefined;
  if (level === undefined) return unreadable(entry, `its table for ${entry.key} cannot be read`);
  if (level.slice(1, -1) !== entry.written) return changed(entry);
  const dropped = new Set([levels[0]!]);
  if (body.every((index) => dropped.has(index) || lines[index]!.trim() === "")) {
    dropped.add(start);
    if (start > 0 && lines[start - 1]!.trim() === "") dropped.add(start - 1);
  }
  const edited = lines.filter((_line, index) => !dropped.has(index)).join("\n");
  if (!removesOnlyTrust(text, edited, entry.key)) return unreadable(entry, `its table for ${entry.key} cannot be read as TOML`);
  return { text: edited, done: `Removed the trust Cairn added for ${entry.key} from ${entry.path}.` };
}

/** No line names Cairn's trust, so only the parsed file can say it is gone; a value the lines cannot reach is kept by name. */
function parsedTrust(entry: TrustEntry, text: string): Edit {
  let document: Record<string, unknown>;
  try { document = parseToml(text); } catch { return unreadable(entry, `its table for ${entry.key} cannot be read as TOML`); }
  const table = isRecord(document.projects) ? document.projects[entry.key] : undefined;
  const level = isRecord(table) ? table.trust_level : undefined;
  if (level === undefined) return undefined;
  return level === entry.written ? unreadable(entry, `its table for ${entry.key} cannot be read as TOML`) : changed(entry);
}

/** The line edit must parse to the same document minus that one trust_level, so a match inside a string or a malformed file is never edited. */
function removesOnlyTrust(before: string, after: string, key: string): boolean {
  let expected: Record<string, unknown>, edited: Record<string, unknown>;
  try { expected = parseToml(before); edited = parseToml(after); } catch { return false; }
  const projects = expected.projects;
  const table = isRecord(projects) ? projects[key] : undefined;
  if (!isRecord(projects) || !isRecord(table) || table.trust_level === undefined) return false;
  Reflect.deleteProperty(table, "trust_level");
  if (Object.keys(table).length === 0) Reflect.deleteProperty(projects, key);
  return isDeepStrictEqual(withoutEmptyProjects(edited), withoutEmptyProjects(expected));
}

/** Removing a project's last table can leave an empty projects table or none, and both mean the same. */
function withoutEmptyProjects(document: Record<string, unknown>): Record<string, unknown> {
  if (isRecord(document.projects) && Object.keys(document.projects).length === 0) Reflect.deleteProperty(document, "projects");
  return document;
}

function tomlKey(line: string): string | undefined {
  const token = PROJECT_HEADER.exec(line)?.groups?.key;
  if (token === undefined) return undefined;
  const body = token.slice(1, -1);
  return token.startsWith("'") ? body : body.replaceAll(/\\(?<escaped>.)/gu, (_match, escaped: string) => escaped);
}
