import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GITHUB_HOST } from "@cairn/contract/config";
import type { MergedPullRequest } from "@cairn/contract/fleet";
import type { FetchBase } from "../../src/lane-copies/fetch-base.ts";
import { copyGit } from "../../src/lane-copies/git.ts";
import { LaneCopies } from "../../src/lane-copies/lane-copies.ts";
import type { Merges } from "../../src/lane-copies/list.ts";
import { LaneCopyStore, type LaneCopy } from "../../src/lane-copies/store.ts";

export const environment = { ...process.env, GIT_CONFIG_GLOBAL: join(tmpdir(), "cairn-no-such-gitconfig"), GIT_CONFIG_NOSYSTEM: "1" };
export const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, env: environment, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true }).trim();

export async function fixture(context: { after(run: () => Promise<void>): void }) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "cairn-copies-test-")));
  const main = join(base, "main");
  const spawnRoot = join(base, "spawn");
  await mkdir(join(main, "sub"), { recursive: true });
  await mkdir(spawnRoot);
  git(base, "init", "-q", "-b", "trunk", main);
  for (const [key, value] of [["user.name", "t"], ["user.email", "t@example.invalid"], ["core.longpaths", "true"]]) git(main, "config", key!, value!);
  await writeFile(join(main, ".gitignore"), "*.env\n");
  await writeFile(join(main, "sub", "file.txt"), "one\n");
  git(main, "add", ".");
  git(main, "commit", "-qm", "one");
  git(main, "remote", "add", "origin", `https://${GITHUB_HOST}/Owner/Repo.git`);
  const commit = git(main, "rev-parse", "HEAD");
  const store = new LaneCopyStore(join(base, "copies.sqlite"));
  context.after(async () => { store.close(); await rm(base, { recursive: true, force: true }); });
  const copies = (fetch: FetchBase = () => Promise.resolve({ base: "trunk", commit }), root = spawnRoot, merges: Merges = unread) =>
    new LaneCopies({ git: copyGit("git", environment), store, spawnRoot: root, windows: process.platform === "win32", fetchBase: fetch, merges });
  return { base, main, commit, store, copies };
}

export const unread: Merges = { pulls: () => Promise.resolve({ kind: "unread" }), fetchPull: () => Promise.reject(new Error("no remote here")) };

export const unreported = (line: string) => assert.fail(line);

export const request1 = (folder: string, attemptId = "attempt-1") => ({ attemptId, lane: "lane-abc-12", ticket: "ABC-12", folder });
export const running = () => new AbortController().signal;
export const free = () => Promise.resolve(undefined);

export async function made(copies: LaneCopies, folder: string, attemptId?: string) {
  const result = await copies.make(request1(folder, attemptId), running(), free);
  assert.equal(result.kind, "copy");
  return (result as { copy: LaneCopy }).copy;
}

/** A copy whose agent committed one file, and the pull requests GitHub would name for it. */
export async function worked(context: { after(run: () => Promise<void>): void }) {
  const made1 = await fixture(context);
  const { main } = made1;
  await appendFile(join(main, ".git", "info", "exclude"), "node_modules/\ndist\n.DS_Store\n");
  const copies = made1.copies();
  const copy = await made(copies, main);
  copies.markUsed(copy.startFolder);
  const commit = async (name: string) => {
    await writeFile(join(copy.root, name), name);
    git(copy.root, "add", name);
    git(copy.root, "commit", "-qm", name);
    return git(copy.root, "rev-parse", "HEAD");
  };
  const tip = await commit("work.txt");
  const pull = (more: Partial<MergedPullRequest> = {}): MergedPullRequest =>
    ({ number: 7, head: tip, base: "trunk", branch: copy.branch, createdAt: new Date(Date.parse(copy.createdAt) + 1000).toISOString(), ...more });
  const asked: string[][] = [];
  const why = async (pulls: readonly MergedPullRequest[] | null = [pull()], fetchPull: Merges["fetchPull"] = unread.fetchPull) => {
    const merges: Merges = { fetchPull, pulls: (_repository, branches) => {
      asked.push([...branches]);
      return Promise.resolve(pulls === null ? { kind: "unread" } : { kind: "read", pulls: [...pulls], truncatedBranches: [] });
    } };
    const [line] = await made1.copies(undefined, undefined, merges).list([], running());
    return line!.why.replace("No agent runs there. ", "");
  };
  return { ...made1, copy, tip, commit, pull, why, asked };
}
