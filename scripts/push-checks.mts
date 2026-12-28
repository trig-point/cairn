#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { isMainModule } from "./main-module.mts";

/** The exit code of a check, and of this program, that found something; any other failure is "could not run". */
export const FINDINGS_EXIT = 3;
/** Starts the stdout line on which a check says how many of the listed files it read; exit 0 alone does not. */
export const READ_PREFIX = "files read: ";
const CEILING_MS = 120_000;

type Check = Readonly<{ name: string; script: string; args?: string[]; files: string[] }>;
type CheckResult = Readonly<{ name: string; findings: string[]; read?: number; notChecked?: string }>;

export function runCheck(root: string, check: Check, base: string, signal: AbortSignal, onOutput?: () => void): Promise<CheckResult> {
  return new Promise((done) => {
    const env: NodeJS.ProcessEnv = { ...process.env, CONFIG_GUARD_BASE_REF: base, LINT_BASELINE_BASE_REF: base };
    // Git hands hooks these, and they would point a check's own git calls somewhere else.
    for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete env[name];
    const child = spawn(process.execPath, [resolve(root, check.script), ...(check.args ?? [])], { cwd: root, env, windowsHide: true });
    let stdout = "";
    let stderr = "";
    const finish = (findings: string[], notChecked?: string, read?: number) => {
      signal.removeEventListener("abort", stop);
      done({ name: check.name, findings, ...(read === undefined ? {} : { read }), ...(notChecked === undefined ? {} : { notChecked }) });
    };
    const stop = () => {
      child.kill("SIGKILL");
      finish([], `${check.name} did not finish in time`);
    };
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; onOutput?.(); });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", (error) => finish([], `${check.name}: ${error.message}`));
    child.on("close", (status) => {
      const lines = stdout.split("\n").filter((line) => line.length > 0);
      const findings = lines.filter((line) => !line.startsWith(READ_PREFIX));
      const count = lines.find((line) => line.startsWith(READ_PREFIX))?.slice(READ_PREFIX.length);
      if (status === FINDINGS_EXIT && findings.length > 0) return finish(findings);
      if (status === 0 && count !== undefined && /^\d+$/u.test(count)) return finish([], undefined, Number(count));
      if (status === 0) return finish([], `${check.name} did not say how many files it read`);
      // Node prints the failing source line above the error itself, so only a line that starts as one counts.
      const errorLines = stderr.split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
      const reason = errorLines.find((line) => /^\w*(?:Error|fatal)\b/u.test(line)) ?? errorLines.at(-1) ?? `exit ${status ?? "by signal"}`;
      finish([], `${check.name}: ${reason}`);
    });
    // A check that dies before reading its input is reported by its exit, not by this pipe.
    child.stdin.on("error", (error) => { stderr += `${error.message}\n`; });
    child.stdin.end(check.files.join("\0"));
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });
}

const firstLine = (error: Error) => error.message.split("\n")[0];

function git(root: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true, timeout: 30_000, maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
}
const paths = (listing: string) => listing.split("\0").filter((path) => path.length > 0);

/** `updates` is what git writes to a pre-push hook: "<local ref> <local sha> <remote ref> <remote sha>" lines. */
function changedFiles(root: string, updates: string) {
  const changed = new Set<string>();
  const deleted = new Set<string>();
  let base: string | undefined;
  let head: string | undefined;
  for (const line of updates.split("\n")) {
    const sha = line.split(" ")[1];
    if (sha === undefined || /^0+$/u.test(sha)) continue;
    const mergeBase = git(root, "merge-base", "refs/remotes/origin/main", sha).trim();
    for (const path of paths(git(root, "diff", "--name-only", "-z", "--no-renames", "--diff-filter=d", mergeBase, sha))) changed.add(path);
    for (const path of paths(git(root, "diff", "--name-only", "-z", "--no-renames", "--diff-filter=D", mergeBase, sha))) deleted.add(path);
    base ??= mergeBase;
    head ??= sha;
  }
  return base === undefined || head === undefined ? undefined : { base, head, changed: [...changed], deleted: [...deleted] };
}

async function pushChecks(root: string, updates: string, signal: AbortSignal, report: (line: string) => void): Promise<number> {
  const started = Date.now();
  let change: ReturnType<typeof changedFiles>;
  try { change = changedFiles(root, updates); }
  catch (error) {
    report(`NOT CHECKED: the changed files could not be read against origin/main: ${firstLine(error as Error)}`);
    return 0;
  }
  if (change === undefined || change.changed.length + change.deleted.length === 0) return 0;
  // Both checks read the working folder, so a pushed file that is not there was never read.
  const missing = change.changed.filter((path) => !existsSync(resolve(root, path)));
  const present = change.changed.filter((path) => !missing.includes(path));
  const isCode = (path: string) => /\.[cm]?[jt]sx?$/u.test(path);
  const code = present.filter(isCode);
  const unread = [{ name: "ESLint", files: missing.filter(isCode) }, { name: "config guard", files: missing }].filter((entry) => entry.files.length > 0);
  const checks: Check[] = [
    ...(code.length > 0 ? [{ name: "ESLint", script: "scripts/push-lint.mts", files: code }] : []),
    { name: "config guard", script: "scripts/check-config-guard.mts", args: ["--files"], files: [...present, ...change.deleted] },
  ];
  const results = await Promise.all(checks.map((check) => runCheck(root, check, change.base, signal)));
  const findings = results.flatMap((result) => result.findings);
  for (const finding of findings) report(finding);
  for (const result of results) if (result.notChecked !== undefined) report(`NOT CHECKED: ${result.notChecked}`);
  for (const entry of unread) report(`NOT CHECKED: ${entry.name}: not in the working folder: ${entry.files.join(", ")}`);
  for (const result of results) if (result.read === 0) report(`${result.name} read none of the pushed files`);
  if (findings.length > 0) return FINDINGS_EXIT;
  const passed = results.filter((result) => result.notChecked === undefined && result.read !== 0 && unread.every((entry) => entry.name !== result.name))
    .map((result) => result.name);
  if (passed.length === 0) return 0;
  let edited: string[] = [];
  // No paths on the command line: Windows ends one at 32,767 characters.
  try { edited = paths(git(root, "diff", "--name-only", "-z", "--no-renames", change.head)).filter((path) => present.includes(path)); }
  catch (error) {
    report(`NOT CHECKED: uncommitted changes: ${firstLine(error as Error)}`);
  }
  const note = edited.length > 0 ? `; read from disk with uncommitted changes: ${edited.join(", ")}` : "";
  report(`push checks passed: ${passed.join(", ")} (${((Date.now() - started) / 1000).toFixed(1)}s)${note}`);
  return 0;
}

async function main(): Promise<void> {
  let updates = "";
  for await (const chunk of process.stdin.setEncoding("utf8")) updates += chunk as string;
  process.exitCode = await pushChecks(process.cwd(), updates, AbortSignal.timeout(CEILING_MS), (line) => process.stderr.write(`${line}\n`));
}

if (isMainModule(process.argv[1], import.meta.url)) await main();
