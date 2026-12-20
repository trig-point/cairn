#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { emitHelperRun } from "../../packages/cli/src/command-telemetry.ts";
import { findTestCases, isTestFile, normalizeCaseName, parseNameStatus } from "./lib/test-cases.mts";
import { isMainModule } from "../main-module.mts";

type Snapshot = { paths: string[]; read: (path: string) => string | undefined };
type Change = ReturnType<typeof parseNameStatus>[number];
type Evidence = { identity: string; replacement: string; flip: string };
type Input = { before: Snapshot; after: Snapshot; changes: Change[]; body: string; note?: (text: string) => void };

function moduleKey(path: string): string | undefined {
  if (!isTestFile(path) || !/\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(path)) return undefined;
  const packageRoot = /^(?:packages|apps)\/[^/]+\//u.exec(path)?.[0] ?? `${path.split("/")[0]}/`;
  const stem = posix.basename(path).replace(/\.(?:test|spec)\.[cm]?[jt]sx?$/u, "").replace(/\.property$/u, "").replace(/-(?:controls|recovery|guard|proof)$/u, "");
  return `${packageRoot}${stem}`;
}

function collisionKey(path: string): string | undefined {
  const key = moduleKey(path);
  return key === undefined ? undefined : `${key}:${/\.property\.(?:test|spec)\./u.test(path) ? "property" : "unit"}`;
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith('"')) {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== "string") throw new Error("Evidence field must be text");
    return normalizeCaseName(parsed);
  }
  if ((trimmed.startsWith("`") && trimmed.endsWith("`")) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) return normalizeCaseName(trimmed.slice(1, -1));
  return normalizeCaseName(trimmed);
}

function fields(text: string): string[] {
  const result: string[] = [];
  let current = "";
  let quote = "";
  let escaped = false;
  for (const character of text) {
    if (escaped) escaped = false;
    else if (quote && character === "\\") escaped = true;
    else if (quote && character === quote) quote = "";
    else if (!quote && ['"', "'", "`"].includes(character) && (!current.trim() || /^(?:replacement|flip):\s*$/u.test(current.trimStart()))) quote = character;
    else if (!quote && character === ";") { result.push(current.trim()); current = ""; continue; }
    current += character;
  }
  if (quote) throw new Error("Unclosed evidence quote");
  return [...result, current.trim()];
}

function parseRow(text: string): Evidence | undefined {
  const entries = fields(text.replace(/^[-*]\s+/u, ""));
  const title = /^(.*)\s+deleted$/u.exec(entries[0] ?? "");
  if (entries.length !== 3 || !title) return undefined;
  const values = new Map<string, string>();
  for (const entry of entries.slice(1)) {
    const field = /^(replacement|flip):\s*(.*)$/u.exec(entry);
    if (!field || values.has(field[1]!)) throw new Error("Unknown or repeated evidence field");
    values.set(field[1]!, unquote(field[2]!));
  }
  const identity = unquote(title[1]!);
  const replacement = values.get("replacement");
  const flip = values.get("flip");
  if (!identity || !replacement || !flip || !/[a-z]/iu.test(flip) || /^(?:x$|none\b|n\W*a\b|tbd\b|todo\b|see above\b|same as above\b|not applicable\b|no flip\b|\(n\W*a\))/iu.test(flip)) return undefined;
  return { identity, replacement, flip };
}

function deletionRows(body: string): Evidence[] {
  const rows: Evidence[] = [];
  let active = false;
  let fence = "";
  for (const line of body.split(/\r?\n/u)) {
    const text = line.trim();
    const marker = /^(?:`{3,}|~{3,})/u.exec(text)?.[0];
    if (marker) { fence = fence ? "" : marker; continue; }
    if (fence) continue;
    if (/^(?:#{1,6}\s+)?Validity outcomes:\s*$/iu.test(text)) { active = true; continue; }
    if (/^(?:#{1,6}\s+|(?:Properties|Tests|Source-growth|Verification|Operator check|Journey|Not run):(?:\s|$))/iu.test(text)) active = false;
    if (!active || !/^[-*]\s/u.test(text)) continue;
    try {
      const row = parseRow(text);
      if (row) rows.push(row);
    } catch { /* Malformed rows cannot authorize a deletion. */ }
  }
  return rows;
}

function caseReader(snapshot: Snapshot, note?: (text: string) => void): (path: string) => string[] {
  const cache = new Map<string, string[]>();
  return (path) => {
    const cached = cache.get(path);
    if (cached) return cached;
    const source = snapshot.read(path);
    if (source === undefined) throw new Error(`Missing test source: ${path}`);
    const result = findTestCases({ path, source, readFile: snapshot.read });
    for (const advisory of result.notes) note?.(`${path}:${advisory.line}: ${advisory.text}`);
    const identities = result.cases.map((entry) => entry.identity);
    cache.set(path, identities);
    return identities;
  };
}

function replacementExists(row: Evidence, kept: string[], after: Snapshot, readCases: (path: string) => string[]): boolean {
  if (kept.includes(row.replacement)) return true;
  const separator = row.replacement.indexOf("#");
  const path = separator < 0 ? row.replacement : row.replacement.slice(0, separator);
  if (!isTestFile(path) || !after.paths.includes(path)) return false;
  const cases = readCases(path);
  return separator < 0 ? cases.length > 0 : cases.includes(normalizeCaseName(row.replacement.slice(separator + 1))) && row.replacement.slice(separator + 1).trim() !== "";
}

function carryoverSources(change: Change, removed: string[]): Set<string> {
  const keys = new Set([moduleKey(change.path)]);
  const sources = new Set<string>();
  if (change.status.startsWith("R") && change.beforePath && isTestFile(change.beforePath)) {
    sources.add(change.beforePath);
    keys.add(moduleKey(change.beforePath));
  }
  for (const path of removed) if (keys.has(moduleKey(path))) sources.add(path);
  return sources;
}

type CarryoverGroup = { sources: Set<string>; targets: Set<string>; retained: Set<string> };

function carryoverGroups(changes: Change[]): CarryoverGroup[] {
  const removed = changes.filter((change) => change.status === "D" || change.status.startsWith("R")).map((change) => change.beforePath ?? change.path).filter((path) => moduleKey(path) !== undefined);
  const groups: CarryoverGroup[] = [];
  for (const change of changes) {
    if (!(change.status === "A" || /^[RC]/u.test(change.status)) || moduleKey(change.path) === undefined) continue;
    const group = { sources: carryoverSources(change, removed), targets: new Set([change.path]), retained: new Set<string>() };
    for (let index = groups.length - 1; index >= 0; index -= 1) {
      const other = groups[index]!;
      if (![...other.sources].some((path) => group.sources.has(path))) continue;
      for (const path of other.sources) group.sources.add(path);
      for (const path of other.targets) group.targets.add(path);
      groups.splice(index, 1);
    }
    groups.push(group);
  }
  for (const group of groups) {
    const keys = new Set([...group.sources, ...group.targets].map(moduleKey));
    for (const change of changes) {
      if (change.status !== "M" || moduleKey(change.path) === undefined || !keys.has(moduleKey(change.path))) continue;
      group.targets.add(change.path);
      group.retained.add(change.path);
    }
  }
  return groups;
}

function availableCases(group: CarryoverGroup, beforeCases: (path: string) => string[], afterCases: (path: string) => string[]): string[] {
  return [...group.targets].flatMap((path) => {
    const available = [...afterCases(path)];
    if (group.retained.has(path)) {
      for (const identity of beforeCases(path)) {
        const index = available.indexOf(identity);
        if (index >= 0) available.splice(index, 1);
      }
    }
    return available;
  });
}

function sourceOccurrences(group: CarryoverGroup, beforeCases: (path: string) => string[], errors: string[]): { path: string; identity: string }[] {
  return [...group.sources].flatMap((path) => {
    const cases = beforeCases(path);
    if (cases.length === 0) errors.push(`${path}: cannot identify any cases in carryover source`);
    return cases.map((identity) => ({ path, identity }));
  });
}

function checkCarryover(input: Input): string[] {
  const errors: string[] = [];
  const rows = deletionRows(input.body);
  const beforeCases = caseReader(input.before, input.note);
  const afterCases = caseReader(input.after, input.note);
  for (const group of carryoverGroups(input.changes)) {
    if (group.sources.size === 0) continue;
    const kept = [...group.targets].flatMap(afterCases);
    const remaining = availableCases(group, beforeCases, afterCases);
    const pending: { path: string; identity: string }[] = [];
    for (const { path, identity } of sourceOccurrences(group, beforeCases, errors)) {
      const evidence = rows.findIndex((row) => row.identity === `${path}: ${identity}` && replacementExists(row, kept, input.after, afterCases));
      if (evidence >= 0) rows.splice(evidence, 1);
      else pending.push({ path, identity });
    }
    for (const { path, identity } of pending) {
      const carried = remaining.indexOf(identity);
      if (carried >= 0) { remaining.splice(carried, 1); continue; }
      const evidence = rows.findIndex((row) => row.identity === identity && replacementExists(row, kept, input.after, afterCases));
      if (evidence >= 0) rows.splice(evidence, 1);
      else errors.push(`${path}: missing case ${JSON.stringify(identity)}; carry it over or add Validity outcomes: deletion evidence`);
    }
  }
  return errors;
}

export function checkSiblingTests(input: Input): string[] {
  const errors: string[] = [];
  const checked = new Set<string>();
  for (const change of input.changes) {
    if (!(change.status === "A" || /^[RC]/u.test(change.status))) continue;
    const key = collisionKey(change.path);
    if (key === undefined || checked.has(key)) continue;
    checked.add(key);
    const before = input.before.paths.filter((path) => collisionKey(path) === key);
    const after = input.after.paths.filter((path) => collisionKey(path) === key);
    if (after.length > Math.max(1, before.length)) errors.push(`${change.path}: new sibling test files: ${after.join(", ")}; consolidate the old files in this diff`);
  }
  return [...errors, ...checkCarryover(input)];
}

function runSiblingTests(options: {
  eventPath?: string | undefined; eventName?: string | undefined;
  read: (path: string) => string; git: (args: string[]) => string; note?: (text: string) => void;
}): string[] | null {
  if (!options.eventPath) return null;
  const event: unknown = JSON.parse(options.read(options.eventPath));
  if (!event || typeof event !== "object" || Array.isArray(event)) throw new Error("Invalid GitHub event");
  if (!("pull_request" in event)) {
    if (options.eventName?.startsWith("pull_request")) throw new Error("PR event has no pull_request");
    return null;
  }
  const request = event.pull_request as { body?: unknown; base?: { sha?: unknown }; head?: { sha?: unknown } };
  const base = request?.base?.sha;
  const head = request?.head?.sha;
  if (typeof base !== "string" || typeof head !== "string" || !/^(?!0{40}$)[a-f0-9]{40}$/u.test(base) || !/^(?!0{40}$)[a-f0-9]{40}$/u.test(head)) throw new Error("PR event needs base and head SHAs");
  if (request.body !== null && typeof request.body !== "string") throw new Error("Invalid PR body");
  const git = (args: string[]): string => {
    try { return options.git(args); }
    catch (error) { throw new Error(`git ${args.join(" ")}: ${error instanceof Error ? error.message : String(error)}`); }
  };
  const ancestor = git(["merge-base", base, head]).trim();
  if (!/^[a-f0-9]{40}$/u.test(ancestor)) throw new Error("Cannot resolve PR merge base");
  const changes = parseNameStatus(git(["diff", "--name-status", "--find-renames", "--find-copies", "-z", `${ancestor}..${head}`]));
  const snapshot = (revision: string): Snapshot => {
    const paths = git(["ls-tree", "-r", "--name-only", "-z", revision]).split("\0").filter(Boolean);
    return { paths, read: (path) => paths.includes(path) ? git(["show", `${revision}:${path}`]) : undefined };
  };
  return checkSiblingTests({ before: snapshot(ancestor), after: snapshot(head), changes, body: request.body ?? "", ...(options.note ? { note: options.note } : {}) });
}

if (isMainModule(process.argv[1], import.meta.url)) {
  const startedAt = process.hrtime.bigint();
  try {
    const errors = runSiblingTests({ eventPath: process.env.GITHUB_EVENT_PATH, eventName: process.env.GITHUB_EVENT_NAME,
      read: (path) => readFileSync(path, "utf8"), note: (text) => process.stdout.write(`Advisory: ${text}\n`),
      git: (args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, windowsHide: true }) });
    if (errors?.length) throw new Error(errors.join("\n"));
    process.stdout.write(errors === null ? "Sibling test guard skipped: no PR event\n" : "Sibling test guard passed\n");
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  } finally {
    await emitHelperRun("sibling-tests.mts", startedAt, Number(process.exitCode ?? 0), process.env);
  }
}
