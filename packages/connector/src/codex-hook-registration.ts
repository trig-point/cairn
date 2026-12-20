import { createHash } from "node:crypto";
import { type BigIntStats, closeSync, constants, fstatSync, linkSync, lstatSync, mkdtempSync, openSync, readSync, renameSync, rmSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { SYSTEM_DURABLE_WRITE_OPERATIONS, writeFileDurably, writeFileDurablyExclusive, type DurableWriteOperations } from "./durable-write.ts";
import { isRecord } from "./transcript/codex/app-server.ts";

export const CODEX_HOOK_PREFIX = "CAIRN_PROFILE_REQUIRED_HOOK";
const HOOK_FILE_LIMIT = 2_097_152;
const HOOK_WRITE_ATTEMPTS = 3;

type HookGroup = { matcher: string; hooks: { type: string; command: string; timeout: number }[] };

type ReadHookBytes = (descriptor: number, buffer: Buffer, offset: number, length: number, position: null) => number;
type HookRegistrationOperations = DurableWriteOperations & { readHookBytes?: ReadHookBytes };
type HookSnapshot = { info: BigIntStats; bytes: Buffer };

function readHookFile(path: string, readHookBytes: ReadHookBytes = readSync): HookSnapshot | "changed" | undefined {
  let descriptor: number;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return undefined;
    throw new Error(`Cannot open Codex hook file ${path}.`, { cause: error });
  }
  try {
    const info = fstatSync(descriptor, { bigint: true });
    if (!info.isFile() || (info.mode & 0o444n) === 0n || info.size > BigInt(HOOK_FILE_LIMIT)) {
      throw new Error(`Invalid Codex hook file ${path}.`);
    }
    const buffer = Buffer.allocUnsafe(Number(info.size) + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = readHookBytes(descriptor, buffer, length, buffer.length - length, null);
      if (count === 0) break;
      length += count;
    }
    const after = fstatSync(descriptor, { bigint: true });
    if (BigInt(length) !== info.size || !sameHookFile(info, after)) return "changed";
    return { info, bytes: buffer.subarray(0, length) };
  } finally {
    closeSync(descriptor);
  }
}

function hookConfiguration(contents: string | undefined, path: string) {
  const invalid = `Invalid Codex hook configuration: ${path}.`;
  let parsed: unknown;
  try { parsed = JSON.parse(contents ?? "{}"); }
  catch (error) { throw new Error(invalid, { cause: error }); }
  if (!isRecord(parsed) || (parsed.hooks !== undefined && !isRecord(parsed.hooks))) throw new Error(invalid);
  const events = parsed.hooks ?? {};
  const groups = events.PreToolUse === undefined ? [] : events.PreToolUse;
  if (!Array.isArray(groups) || !groups.every(isRecord)) throw new Error(invalid);
  const claimsOwnership = (entry: unknown) => JSON.stringify(entry).includes(CODEX_HOOK_PREFIX);
  const index = groups.findIndex(claimsOwnership);
  const reserved = Object.values(events).reduce<number>((count, entries) => count
    + (Array.isArray(entries) ? entries.filter(claimsOwnership).length : 0), 0);
  if (reserved !== Number(index >= 0)) throw new Error("Managed Codex hook registration changed.");
  return { parsed, events, groups, index };
}

export function readManagedCodexHook(path: string): unknown {
  const file = readHookFile(path);
  if (file === "changed") throw hookConflict(path);
  const { groups, index } = hookConfiguration(hookContents(file, path), path);
  return groups[index];
}

function replaceHookCommand(contents: string, index: number, previous: HookGroup, next: HookGroup, path: string): string {
  const tokens = contents.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}[\],:]|[^\s{}[\],:"]+/gu);
  let token = tokens.next().value;
  const take = () => {
    if (token === undefined) throw new Error(`Invalid Codex hook configuration: ${path}.`);
    const consumed = token;
    token = tokens.next().value;
    return consumed;
  };
  const skip = () => {
    const first = take()[0];
    let depth = Number(first === "{" || first === "[");
    while (depth > 0) {
      const value = take()[0];
      if (value === "{" || value === "[") depth++;
      if (value === "}" || value === "]") depth--;
    }
  };
  const keys = ["hooks", "PreToolUse", index, "hooks", 0, "command"];
  let command: RegExpMatchArray | undefined;
  function find(depth: number): void {
    if (depth === keys.length) {
      if (command !== undefined) throw new Error("Managed Codex hook registration changed.");
      command = take();
      return;
    }
    const array = typeof keys[depth] === "number";
    const close = array ? "]" : "}";
    if (take()[0] !== (array ? "[" : "{")) throw new Error("Managed Codex hook registration changed.");
    let found = false;
    for (let offset = 0; token?.[0] !== close; offset++) {
      const key: unknown = array ? offset : JSON.parse(take()[0]);
      if (!array) take();
      if (key === keys[depth]) {
        if (found) throw new Error("Managed Codex hook registration changed.");
        found = true;
        find(depth + 1);
      } else skip();
      if (token?.[0] !== close) take();
    }
    take();
  }
  find(0);
  if (command?.index === undefined || JSON.parse(command[0]) !== previous.hooks[0]?.command) {
    throw new Error("Managed Codex hook registration changed.");
  }
  const merged = contents.slice(0, command.index) + JSON.stringify(next.hooks[0]?.command)
    + contents.slice(command.index + command[0].length);
  const updated = hookConfiguration(merged, path);
  if (updated.index !== index || !isDeepStrictEqual(updated.groups[index], next)) throw new Error("Managed Codex hook registration changed.");
  return merged;
}

function hookContents(file: HookSnapshot | undefined, path: string): string | undefined {
  if (file === undefined) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(file.bytes);
  } catch (error) {
    throw new Error(`Invalid UTF-8 in Codex hook file ${path}.`, { cause: error });
  }
}

function hookConflict(path: string): Error {
  return new Error(`Retry the install after edits to ${path} stop.`);
}

function sameHookFile(before: BigIntStats, after: BigIntStats): boolean {
  return before.dev === after.dev && before.ino === after.ino && before.size === after.size
    && before.ctimeNs === after.ctimeNs && before.mtimeNs === after.mtimeNs;
}

function backupHooks(owner: string, bytes: Buffer): void {
  const path = join(owner, `hooks-${createHash("sha256").update(bytes).digest("hex")}.backup`);
  const existing = readHookFile(path);
  if (existing === "changed") throw new Error(`Codex hook backup changed: ${path}.`);
  if (existing !== undefined) {
    if ((existing.info.mode & 0o077n) !== 0n || existing.info.uid !== BigInt(process.getuid?.() ?? -1)
      || existing.info.nlink !== 1n) throw new Error("Codex profile permissions changed.");
    if (!existing.bytes.equals(bytes)) throw new Error(`Codex hook backup changed: ${path}.`);
    return;
  }
  const result = writeFileDurablyExclusive(path, bytes, 0o600);
  if (!result.written) throw new Error(`Could not save Codex hook backup ${path}: ${result.error}`);
}

function publishHooks(candidate: string, path: string, previous: HookSnapshot | undefined, readHookBytes?: ReadHookBytes): boolean {
  if (previous === undefined) {
    try {
      linkSync(candidate, path);
    } catch (error) {
      if (isRecord(error) && error.code === "EEXIST") throw hookConflict(path);
      throw error;
    }
    unlinkSync(candidate);
  } else {
    const observed = readHookFile(path, readHookBytes);
    if (observed === "changed") return false;
    const named = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (observed === undefined || named === undefined) throw hookConflict(path);
    if (!sameHookFile(previous.info, observed.info) || !observed.bytes.equals(previous.bytes)
      || !sameHookFile(observed.info, named)) return false;
    // An editor outside the install lock can still save between this comparison and rename.
    renameSync(candidate, path);
  }
  try {
    SYSTEM_DURABLE_WRITE_OPERATIONS.syncDirectory(dirname(path));
    SYSTEM_DURABLE_WRITE_OPERATIONS.syncDirectory(dirname(candidate));
  } catch (error) {
    throw new Error(`Could not sync Codex hook publication for ${path}.`, { cause: error });
  }
  return true;
}

function makeHookStage(path: string, owner: string): string {
  if (lstatSync(owner).dev !== lstatSync(dirname(path)).dev) throw new Error(`Codex hook staging must be on the same volume as ${path}.`);
  return mkdtempSync(join(owner, "hook-registration-"));
}

function prepareHookWrite(path: string, contents: string | undefined, group: HookGroup, install: boolean, replace: HookGroup | undefined) {
  const { parsed, events, groups, index } = hookConfiguration(contents, path);
  const registered = isDeepStrictEqual(groups[index], group);
  const replacing = replace !== undefined && isDeepStrictEqual(groups[index], replace) && contents !== undefined;
  if ((index >= 0 && !registered && !replacing) || (replace !== undefined && index < 0)) {
    throw new Error("Managed Codex hook registration changed.");
  }
  if (registered || !install) return { registered, contents, merged: undefined };
  const merged = replacing ? replaceHookCommand(contents, index, replace, group, path)
    : JSON.stringify({ ...parsed, hooks: { ...events, PreToolUse: [...groups, group] } }, null, 2) + "\n";
  return { registered, contents, merged };
}

export function registerCodexHook(path: string, owner: string, group: HookGroup, install: boolean,
  stagingOperations: HookRegistrationOperations = SYSTEM_DURABLE_WRITE_OPERATIONS, replace?: HookGroup) {
  let staging: string | undefined;
  let sawExisting = false;
  try {
    for (let attempt = 0; attempt < HOOK_WRITE_ATTEMPTS; attempt++) {
      const previous = readHookFile(path, stagingOperations.readHookBytes);
      if (previous === "changed") {
        if (!install) throw hookConflict(path);
        sawExisting = true;
        continue;
      }
      if (previous === undefined && sawExisting) throw hookConflict(path);
      sawExisting ||= previous !== undefined;
      const { registered, contents, merged } = prepareHookWrite(path, hookContents(previous, path), group, install, replace);
      if (merged === undefined) return { registered, contents };
      if (Buffer.byteLength(merged) > HOOK_FILE_LIMIT) throw new Error(`Codex hook file exceeds the size limit: ${path}.`);
      staging ??= makeHookStage(path, owner);
      const candidate = join(staging, "hooks.json");
      const staged = writeFileDurably(candidate, merged, 0o600, stagingOperations);
      if (!staged.written) throw new Error(`Could not stage Codex hook file ${path}: ${staged.error}`);
      if (previous !== undefined) backupHooks(owner, previous.bytes);
      if (publishHooks(candidate, path, previous, stagingOperations.readHookBytes)) return { registered: true, contents: merged };
    }
    throw hookConflict(path);
  } finally {
    if (staging !== undefined) rmSync(staging, { recursive: true, force: true });
  }
}
