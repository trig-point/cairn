#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { emitHelperRun } from "../../packages/cli/src/command-telemetry.ts";
import { checkKeelLog, keelLogRefusal } from "../../packages/contract/src/keel-log.ts";
import { isMainModule } from "../main-module.mts";

const KEEL_PATH = /^openspec\/changes\/(?!archive\/)[^/]+\/tasks\.md$/u;

type Reader = (path: string) => string | null;

export function checkKeelLogs(input: { changed: string[]; before: Reader; after: Reader; date: string }): string[] {
  return input.changed.filter((path) => KEEL_PATH.test(path)).flatMap((path) => {
    const document = input.after(path);
    if (document === null) throw new Error(`Missing keel at the PR head: ${path}`);
    const log = posix.join(posix.dirname(path), "keel-log.md");
    const result = checkKeelLog({ before: input.before(path), after: document, oldLog: input.before(log), newLog: input.after(log) });
    return result.status === "passed" ? [] : [`${path}:`, ...keelLogRefusal(result, input.date)];
  });
}

export function runKeelLogGuard(options: {
  eventPath?: string | undefined; eventName?: string | undefined;
  read: (path: string) => string; git: (args: string[]) => string; date: string;
}): string[] | null {
  if (!options.eventPath) return null;
  const event: unknown = JSON.parse(options.read(options.eventPath));
  if (!event || typeof event !== "object" || Array.isArray(event)) throw new Error("Invalid GitHub event");
  if (!("pull_request" in event)) {
    if (options.eventName?.startsWith("pull_request")) throw new Error("PR event has no pull_request");
    return null;
  }
  const request = event.pull_request as { base?: { sha?: unknown }; head?: { sha?: unknown } };
  const base = request?.base?.sha;
  const head = request?.head?.sha;
  if (typeof base !== "string" || typeof head !== "string" || !/^(?!0{40}$)[a-f0-9]{40}$/u.test(base) || !/^(?!0{40}$)[a-f0-9]{40}$/u.test(head)) throw new Error("PR event needs base and head SHAs");
  const ancestor = options.git(["merge-base", base, head]).trim();
  if (!/^[a-f0-9]{40}$/u.test(ancestor)) throw new Error("Cannot resolve PR merge base");
  // A deleted keel is not listed: archiving a change moves its folder.
  const changed = options.git(["diff", "--name-only", "--no-renames", "--diff-filter=AMT", "-z", `${ancestor}..${head}`]).split("\0").filter(Boolean);
  const reader = (revision: string): Reader => (path) =>
    options.git(["ls-tree", "--name-only", "-z", revision, "--", path]) === "" ? null : options.git(["show", `${revision}:${path}`]);
  return checkKeelLogs({ changed, before: reader(ancestor), after: reader(head), date: options.date });
}

if (isMainModule(process.argv[1], import.meta.url)) {
  const startedAt = process.hrtime.bigint();
  try {
    const errors = runKeelLogGuard({ eventPath: process.env.GITHUB_EVENT_PATH, eventName: process.env.GITHUB_EVENT_NAME,
      read: (path) => readFileSync(path, "utf8"), date: new Date().toLocaleDateString("sv-SE"),
      git: (args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, windowsHide: true }) });
    if (errors?.length) throw new Error(errors.join("\n"));
    process.stdout.write(errors === null ? "Keel log guard skipped: no PR event\n" : "Keel log guard passed\n");
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  } finally {
    await emitHelperRun("keel-log.mts", startedAt, Number(process.exitCode ?? 0), process.env);
  }
}
