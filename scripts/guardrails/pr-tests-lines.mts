#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { findTestCases, isTestFile, normalizeCaseName, parseNameStatus } from "./lib/test-cases.mts";
import { isMainModule } from "../main-module.mts";

type ChangedTestFile = { path: string; beforePath?: string; before: string; after: string };
type Readers = { before?: (path: string) => string | undefined; after?: (path: string) => string | undefined; note?: (text: string) => void };

function evidenceLines(body: string): string[] {
  const allLines = body.split(/\r?\n/u);
  const start = allLines.findIndex((line) => /^(?:#{1,6}\s+)?Tests:\s*$/iu.test(line.trim()));
  const lines: string[] = [];
  if (start < 0) return lines;
  let fenced = false;
  for (const line of allLines.slice(start + 1)) {
    if (/^\s*```/u.test(line)) { fenced = !fenced; continue; }
    if (fenced) continue;
    if (/^(?:#{1,6}\s+|(?:Properties|Validity outcomes|Source-growth|Not run|Verification|Operator check):(?:\s|$))/iu.test(line.trim())) break;
    if (/^\s*[-*]\s/u.test(line)) lines.push(normalizeCaseName(line.replace(/^\s*[-*]\s*/u, "")));
  }
  return lines;
}

function addedTestCases(files: ChangedTestFile[], readers: Readers): { path: string; name: string; line: number }[] {
  const added: { path: string; name: string; line: number }[] = [];
  for (const file of files) {
    let before: ReturnType<typeof findTestCases> = { cases: [], notes: [] };
    try { before = findTestCases({ path: file.beforePath ?? file.path, source: file.before, readFile: readers.before ?? (() => undefined) }); }
    catch { /* Head evidence is required when the base cannot be parsed. */ }
    const after = findTestCases({ path: file.path, source: file.after, readFile: readers.after ?? (() => undefined) });
    const previous = before.cases.map((entry) => entry.identity);
    for (const entry of after.cases) {
      const index = previous.indexOf(entry.identity);
      if (index >= 0) previous.splice(index, 1);
      else added.push({ path: file.path, name: entry.identity, line: entry.line });
    }
    const oldNotes = before.notes.map((entry) => entry.text);
    for (const entry of after.notes) {
      const index = oldNotes.indexOf(entry.text);
      if (index >= 0) oldNotes.splice(index, 1);
      else readers.note?.(`${file.path}:${entry.line}: ${entry.text}`);
    }
  }
  return added;
}

export function checkPrTests(files: ChangedTestFile[], body: string, pathExists: (path: string) => boolean, readers: Readers = {}): string[] {
  const errors: string[] = [];
  const added = addedTestCases(files, readers);
  const lines = evidenceLines(body);
  for (const entry of added) {
    const sameTitleFiles = new Set(added.filter((other) => other.name === entry.name).map((other) => other.path));
    const identities = sameTitleFiles.size > 1 ? [`${entry.path}: ${entry.name}`] : [entry.name, `${entry.path}: ${entry.name}`];
    const matchingIndex = lines.findIndex((line) => identities.some((identity) => {
      if (!line.startsWith(identity)) return false;
      const remainder = line.slice(identity.length).trimStart();
      if (!remainder.startsWith(";")) return false;
      const fields = remainder.slice(1).split(";").map((field) => field.trim());
      if (fields.length < 5 || fields.some((field) => field.length === 0)) return false;
      const closest = fields[2]!;
      return /^none(?:\s+(?:because|as|since)\s+|[:,]\s*)\S.+/iu.test(closest) || pathExists(posix.normalize(closest));
    }));
    if (matchingIndex >= 0) lines.splice(matchingIndex, 1);
    else errors.push(`${entry.path}:${entry.line}: ${entry.name}: missing complete Tests: line or closest test path does not exist (case; behaviour; defect class; closest path or none with reason; why it falls short; red flip)`);
  }
  return errors;
}

function runPrTests(options: {
  eventPath?: string | undefined; eventName?: string | undefined;
  read: (path: string) => string; git: (args: string[]) => string;
  note?: (text: string) => void;
}): string[] | null {
  if (!options.eventPath) return null;
  const event: unknown = JSON.parse(options.read(options.eventPath));
  if (!event || typeof event !== "object") throw new Error("Invalid GitHub event");
  if (!("pull_request" in event)) {
    if (options.eventName?.startsWith("pull_request")) throw new Error("PR event has no pull_request");
    return null;
  }
  const request = event.pull_request as { body?: unknown; base?: { sha?: unknown }; head?: { sha?: unknown } };
  const base = request?.base?.sha;
  const head = request?.head?.sha;
  if (typeof base !== "string" || typeof head !== "string" || !/^[a-f0-9]{40}$/u.test(base) || !/^[a-f0-9]{40}$/u.test(head)) throw new Error("PR event needs base and head SHAs");
  if (request.body !== null && typeof request.body !== "string") throw new Error("Invalid PR body");
  const git = (args: string[]): string => {
    try { return options.git(args); }
    catch (error) {
      const stderr = error && typeof error === "object" && "stderr" in error ? String(error.stderr) : "";
      throw new Error(`git ${args.join(" ")}: ${error instanceof Error ? error.message : String(error)} ${stderr}`);
    }
  };
  const ancestor = git(["merge-base", base, head]).trim();
  if (!/^[a-f0-9]{40}$/u.test(ancestor)) throw new Error("Cannot resolve PR merge base");
  const changes = parseNameStatus(git(["diff", "--name-status", "--find-renames", "--find-copies", "-z", `${ancestor}..${head}`]));
  const files = changes.filter((change) => change.status !== "D" && isTestFile(change.path)).map((change) => ({
    path: change.path,
    ...(change.beforePath ? { beforePath: change.beforePath } : {}),
    before: change.beforePath ? git(["show", `${ancestor}:${change.beforePath}`]) : "",
    after: git(["show", `${head}:${change.path}`]),
  }));
  const headPaths = new Set(git(["ls-tree", "-r", "--name-only", "-z", head]).split("\0").filter(Boolean));
  const basePaths = new Set(git(["ls-tree", "-r", "--name-only", "-z", ancestor]).split("\0").filter(Boolean));
  return checkPrTests(files, request.body ?? "", (path) => basePaths.has(path), {
    before: (path) => basePaths.has(path) ? git(["show", `${ancestor}:${path}`]) : undefined,
    after: (path) => headPaths.has(path) ? git(["show", `${head}:${path}`]) : undefined,
    ...(options.note ? { note: options.note } : {}),
  });
}

if (isMainModule(process.argv[1], import.meta.url)) {
  try {
    const errors = runPrTests({ eventPath: process.env.GITHUB_EVENT_PATH, eventName: process.env.GITHUB_EVENT_NAME,
      read: (path) => readFileSync(path, "utf8"),
      note: (text) => process.stdout.write(`Advisory: ${text}\n`),
      git: (args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, windowsHide: true }) });
    if (errors?.length) throw new Error(errors.join("\n"));
    process.stdout.write(errors === null ? "PR test evidence skipped: no PR event\n" : "PR test evidence checked\n");
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
