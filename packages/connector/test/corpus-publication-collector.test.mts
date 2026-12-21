import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { secureWindowsDirectories } from "@cairn/host-service";
import {
  collectPublication,
  parseStatusEntries,
  systemCollectorTimers,
  systemCollectorDependencies,
  systemGitRunner,
  type CollectorDependencies,
  type CollectorTimers,
  type GitRunner,
} from "../src/corpus/publication-collector.ts";

const NOW = Date.parse("2026-09-28T12:00:00.000Z");
const HOST = "canonical-host";

void test("the publication runner disables updates to the person's known_hosts", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "cairn-publication-ssh-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  for (const environment of [{}, { GIT_SSH_COMMAND: "ssh -F none" }]) {
    const result = await systemGitRunner(environment, process.execPath)(root, ["-p", "process.env.GIT_SSH_COMMAND"], context.signal);
    assert.equal(result.ok, true);
    if (result.ok) assert.match(result.stdout.toString("utf8").trim(), /(?:^| )-o UpdateHostKeys=no(?: |$)/u);
  }
});

type Scratch = Readonly<{ root: string; remote: string; authoring: string; peer: string; configPath: string }>;

function git(cwd: string, args: readonly string[], committedAtSeconds?: number): string {
  const date = committedAtSeconds === undefined ? undefined : `@${String(committedAtSeconds)} +0000`;
  return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      ...(date === undefined ? {} : { GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date }),
    },
    windowsHide: true,
  });
}

async function writeAt(path: string, content: string, modifiedAtMilliseconds: number): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, content);
  await utimes(path, modifiedAtMilliseconds / 1_000, modifiedAtMilliseconds / 1_000);
}

const secondsAgo = (seconds: number): number => Math.floor(NOW / 1_000) - seconds;

async function scratch(context: test.TestContext): Promise<Scratch> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-publication-git-")));
  context.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const remote = join(root, "remote.git");
  const authoring = join(root, "authoring");
  const peer = join(root, "peer");
  git(root, ["init", "--bare", "--initial-branch=main", remote]);
  git(root, ["init", "--initial-branch=main", authoring]);
  git(authoring, ["remote", "add", "origin", remote]);
  await writeAt(join(authoring, "docs", "readme.md"), "# Readme\n", NOW - 86_400_000);
  git(authoring, ["add", "."]);
  git(authoring, ["commit", "-m", "base"], secondsAgo(86_400));
  git(authoring, ["push", "-q", "origin", "main"]);
  git(root, ["clone", "-q", remote, peer]);
  const configPath = join(root, "corpus.json");
  await writeCorpusConfig(configPath, { authoringRoot: authoring, remoteUrl: remote });
  return { root, remote, authoring, peer, configPath };
}

async function writeCorpusConfig(path: string, values: { authoringRoot: string; remoteUrl: string; host?: string }): Promise<void> {
  await writeFile(path, JSON.stringify({
    corpusHome: join(path, "..", "home"),
    remoteUrl: values.remoteUrl,
    fetchIntervalMinutes: 5,
    freshnessWindowMinutes: 15,
    canonical: { host: values.host ?? HOST, authoringRoot: values.authoringRoot },
  }));
}

function dependencies(space: Scratch, overrides: Partial<CollectorDependencies> = {}): CollectorDependencies {
  return {
    git: systemGitRunner({ ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }),
    readCorpusConfig: async () => await readFile(space.configPath, "utf8"),
    hostname: () => HOST,
    realpath: async (path) => await realpath(path),
    fileTimes: { lstat: async (path) => await lstat(path), stat: async (path) => await stat(path) },
    wallNowMilliseconds: () => NOW,
    monotonicNowMilliseconds: () => 0,
    timers: systemCollectorTimers,
    ...overrides,
  };
}

/** A peer pushes a commit, and the authoring checkout fetches it so the tip is local. */
async function remoteCommit(space: Scratch, path: string, content: string, fetch = true): Promise<void> {
  git(space.peer, ["pull", "-q", "--ff-only", "origin", "main"]);
  await writeAt(join(space.peer, path), content, NOW - 1_000);
  git(space.peer, ["add", "-A"]);
  git(space.peer, ["commit", "-q", "-m", `remote ${path}`], secondsAgo(500));
  git(space.peer, ["push", "-q", "origin", "main"]);
  if (fetch) git(space.authoring, ["fetch", "-q", "origin"]);
}

async function localCommit(space: Scratch, path: string, content: string, secondsBefore: number): Promise<void> {
  await writeAt(join(space.authoring, path), content, NOW - secondsBefore * 1_000);
  git(space.authoring, ["add", "-A"]);
  git(space.authoring, ["commit", "-q", "-m", `local ${path}`], secondsAgo(secondsBefore));
}

void test("a checkout equal to the remote reads clean", async (context) => {
  const space = await scratch(context);
  const collection = await collectPublication(dependencies(space));
  assert.deepEqual(collection.result, { kind: "clean", commitCheck: "equal", unpublishedCommits: 0, remoteOnlyCommits: 0 });
  assert.deepEqual(collection.identity, { host: HOST, workTreeRoot: space.authoring, remoteUrl: space.remote });
  assert.equal(collection.sampledAtMilliseconds, NOW);
});

void test("publication excludes committed and uncommitted knowledge logs", async (context) => {
  const space = await scratch(context);
  await writeAt(join(space.authoring, "docs", "published.md"), "# Published\n", NOW - 2_000);
  await localCommit(space, "_Knowledge/identity.jsonl", "{}\n", 2);
  await writeAt(join(space.authoring, "_Knowledge", "observations.jsonl"), "{}\n", NOW - 1_000);
  await writeAt(join(space.authoring, "docs", "pending.md"), "# Pending\n", NOW - 1_000);
  const collection = await collectPublication(dependencies(space));
  assert.deepEqual({ committed: collection.committedPaths, uncommitted: collection.uncommittedPaths }, {
    committed: ["docs/published.md"], uncommitted: ["docs/pending.md"],
  });
});

/** A directory only its owner can use: the Windows ACL the production check reads, a plain mkdir elsewhere. */
async function privateDirectory(path: string): Promise<void> {
  if (process.platform === "win32") await secureWindowsDirectories([path]);
  else await mkdir(path, { mode: 0o700 });
}

async function publicationSshJob(space: Scratch) {
  const home = join(space.root, "empty-home");
  await mkdir(home);
  const sshProgram = fileURLToPath(new URL("./support/publication-ssh.mts", import.meta.url));
  const remoteUrl = `git@localhost:${space.remote.replaceAll("\\", "/")}`;
  git(space.authoring, ["remote", "set-url", "origin", remoteUrl]);
  await writeCorpusConfig(space.configPath, { authoringRoot: space.authoring, remoteUrl });
  const secrets = join(space.root, "secrets");
  await privateDirectory(secrets);
  const knownHostsPath = join(secrets, "known-hosts");
  await writeFile(knownHostsPath, "admitted\n", { mode: 0o600 });
  await writeFile(join(secrets, "selected-key"), "accepted-key\n", { mode: 0o600 });
  await writeFile(join(secrets, "unadmitted-key"), "denied-key\n", { mode: 0o600 });
  const job = {
    identity: { root: space.authoring, remote: remoteUrl },
    keyPath: join(secrets, "selected-key"), knownHostsPath, sshProgram,
    gitProgram: "git",
    home, pathEnvironment: process.env.PATH!, scratch: null,
  };
  return job;
}

void test("CAI-2785: publication uses the sync identity when HOME has no default SSH identity", async (context) => {
  const space = await scratch(context);
  const job = await publicationSshJob(space);
  const { home, sshProgram } = job;
  const environment = {
    ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_SSH_COMMAND: `'${sshProgram}'`, GIT_SSH_VARIANT: "ssh",
  };
  let selectedJob = job;
  let invalidJob = false;
  const collector = dependencies(space, { git: systemCollectorDependencies(environment, () => {
    if (invalidJob) return Promise.reject(new Error("job-invalid"));
    return Promise.resolve(selectedJob);
  }).git });
  assert.deepEqual((await collectPublication(collector)).result,
    { kind: "clean", commitCheck: "equal", unpublishedCommits: 0, remoteOnlyCommits: 0 });
  await remoteCommit(space, "docs/latest.md", "latest\n", false);
  git(space.authoring, ["fetch", "-q", space.remote, "main"]);
  assert.deepEqual((await collectPublication(collector)).result,
    { kind: "clean", commitCheck: "behind", unpublishedCommits: 0, remoteOnlyCommits: 1 });

  selectedJob = { ...job, keyPath: join(dirname(job.keyPath), "unadmitted-key") };
  assert.deepEqual((await collectPublication(collector)).result, { kind: "failed", reason: "remote-unreachable" });
  selectedJob = job;
  assert.equal((await collectPublication(collector)).result.kind, "clean");
  invalidJob = true;
  assert.deepEqual((await collectPublication(collector)).result, { kind: "failed", reason: "remote-unreachable" });
  assert.deepEqual((await collectPublication(dependencies(space, { git: systemCollectorDependencies(environment).git }))).result,
    { kind: "failed", reason: "remote-unreachable" });
  invalidJob = false;
  selectedJob = { ...job, identity: { ...job.identity, root: space.peer } };
  assert.deepEqual((await collectPublication(collector)).result, { kind: "failed", reason: "remote-unreachable" });
});

void test("a missing sync key refuses even when HOME has an accepted default identity", async (context) => {
  const space = await scratch(context);
  const job = await publicationSshJob(space);
  await mkdir(join(job.home, ".ssh"));
  await writeFile(join(job.home, ".ssh", "id_ed25519"), "accepted-key\n", { mode: 0o600 });
  await rm(job.keyPath);
  const collector = dependencies(space, { git: systemCollectorDependencies(process.env, () => Promise.resolve(job)).git });
  assert.deepEqual((await collectPublication(collector)).result, { kind: "failed", reason: "remote-unreachable" });
});

void test("job read diagnostics keep error codes without exposing arbitrary messages", async (context) => {
  const space = await scratch(context);
  for (const [error, reason] of [
    [Object.assign(new Error("PRIVATE_JOB_CONTENT"), { code: "EACCES" }), "EACCES"],
    [Object.assign(new Error("PRIVATE_JOB_CONTENT"), { code: "PRIVATE_JOB_CONTENT\n" }), "unreadable"],
    [new Error("PRIVATE_JOB_CONTENT"), "unreadable"],
  ] as const) {
    const details: string[] = [];
    const runner = systemCollectorDependencies(process.env, () => Promise.reject(error), {
      onDiagnostic: (detail) => details.push(detail),
    }).git;
    assert.deepEqual(await runner(space.authoring, ["ls-remote", "origin", "refs/heads/main"], new AbortController().signal),
      { ok: false, detail: `sync-job-unreadable: ${reason}` });
    assert.deepEqual(details, [`sync-job-unreadable: ${reason}`]);
  }
});

void test("a new file reads lag from its modification time", async (context) => {
  const space = await scratch(context);
  await writeAt(join(space.authoring, "docs", "new.md"), "new\n", NOW - 600_000);
  const collection = await collectPublication(dependencies(space));
  assert.deepEqual(collection.result, {
    kind: "lag",
    lagMilliseconds: 600_000,
    basis: "file-time",
    clockSkew: false,
    pendingPaths: 1,
    uncommittedPaths: 1,
    committedPaths: 0,
    unpublishedCommits: 0,
    remoteOnlyCommits: 0,
    commitCheck: "equal",
  });
  assert.deepEqual(collection.uncommittedPaths, ["docs/new.md"]);
});

void test("an unpushed commit reads lag from its committer time", async (context) => {
  const space = await scratch(context);
  await localCommit(space, "docs/ahead.md", "ahead\n", 3_600);
  const collection = await collectPublication(dependencies(space));
  assert.deepEqual(collection.result, {
    kind: "lag",
    lagMilliseconds: 3_600_000,
    basis: "commit-time",
    clockSkew: false,
    pendingPaths: 1,
    uncommittedPaths: 0,
    committedPaths: 1,
    unpublishedCommits: 1,
    remoteOnlyCommits: 0,
    commitCheck: "ahead",
  });
  assert.deepEqual(collection.committedPaths, ["docs/ahead.md"]);
});

void test("a checkout behind the remote reads clean, behind", async (context) => {
  const space = await scratch(context);
  await remoteCommit(space, "docs/remote.md", "remote\n");
  const collection = await collectPublication(dependencies(space));
  assert.deepEqual(collection.result, { kind: "clean", commitCheck: "behind", unpublishedCommits: 0, remoteOnlyCommits: 1 });
});

void test("a diverged history lists only the local side's paths, and reads current when those are all in _inbox", async (context) => {
  const space = await scratch(context);
  await remoteCommit(space, "docs/remote.md", "remote\n");
  await localCommit(space, "docs/local.md", "local\n", 1_200);
  const collection = await collectPublication(dependencies(space));
  assert.equal(collection.result.kind, "lag");
  if (collection.result.kind === "lag") {
    assert.equal(collection.result.commitCheck, "diverged");
    assert.equal(collection.result.unpublishedCommits, 1);
    assert.equal(collection.result.remoteOnlyCommits, 1);
  }
  assert.deepEqual(collection.committedPaths, ["docs/local.md"]);

  const inboxOnly = await scratch(context);
  await remoteCommit(inboxOnly, "docs/remote.md", "remote\n");
  await localCommit(inboxOnly, "_inbox/staged.md", "staged\n", 1_200);
  const inboxCollection = await collectPublication(dependencies(inboxOnly));
  assert.deepEqual(inboxCollection.result, { kind: "clean", commitCheck: "diverged", unpublishedCommits: 1, remoteOnlyCommits: 1 });
});

void test("a treesame local merge of the remote reads current, ahead by one", async (context) => {
  const space = await scratch(context);
  await remoteCommit(space, "docs/readme.md", "# Changed\n");
  await remoteCommit(space, "docs/readme.md", "# Readme\n");
  git(space.authoring, ["merge", "-q", "--no-ff", "-m", "merge remote", "origin/main"], secondsAgo(60));
  const collection = await collectPublication(dependencies(space));
  assert.deepEqual(collection.result, { kind: "clean", commitCheck: "ahead", unpublishedCommits: 1, remoteOnlyCommits: 0 });
});

void test("a local merge that brings a new file reads lag and lists it", async (context) => {
  const space = await scratch(context);
  git(space.authoring, ["checkout", "-q", "-b", "side"]);
  await localCommit(space, "docs/new.md", "new\n", 7_200);
  git(space.authoring, ["checkout", "-q", "main"]);
  git(space.authoring, ["merge", "-q", "--no-ff", "-m", "merge side", "side"], secondsAgo(60));
  const collection = await collectPublication(dependencies(space));
  assert.equal(collection.result.kind, "lag");
  if (collection.result.kind === "lag") {
    assert.equal(collection.result.committedPaths, 1);
    assert.equal(collection.result.basis, "commit-time");
    assert.equal(collection.result.lagMilliseconds, 7_200_000);
  }
  assert.deepEqual(collection.committedPaths, ["docs/new.md"]);
});

void test("an _inbox-only local commit reads current, ahead", async (context) => {
  const space = await scratch(context);
  await localCommit(space, "_inbox/staged.md", "staged\n", 60);
  await writeAt(join(space.authoring, "_inbox", "draft.md"), "draft\n", NOW - 60_000);
  const collection = await collectPublication(dependencies(space));
  assert.deepEqual(collection.result, { kind: "clean", commitCheck: "ahead", unpublishedCommits: 1, remoteOnlyCommits: 0 });
});

void test("a local change and its revert read current with two unpublished commits", async (context) => {
  const space = await scratch(context);
  await localCommit(space, "docs/readme.md", "# Changed\n", 120);
  await localCommit(space, "docs/readme.md", "# Readme\n", 60);
  const collection = await collectPublication(dependencies(space));
  assert.deepEqual(collection.result, { kind: "clean", commitCheck: "ahead", unpublishedCommits: 2, remoteOnlyCommits: 0 });
});

/** Windows cannot hold a newline in a file name, so the path is committed through the index with no file behind it. */
function commitIndexOnly(space: Scratch, path: string, content: string, secondsBefore: number): void {
  const blob = gitBytes(space.authoring, ["hash-object", "-w", "--stdin"], Buffer.from(content)).toString("utf8").trim();
  gitBytes(space.authoring, ["-c", "core.protectNTFS=false", "update-index", "--add", "-z", "--index-info"], Buffer.from(`100644 ${blob}\t${path}\0`));
  gitBytes(space.authoring, ["-c", "core.protectNTFS=false", "update-index", "--skip-worktree", "-z", "--stdin"], Buffer.from(`${path}\0`));
  git(space.authoring, ["commit", "-q", "-m", "local awkward path"], secondsAgo(secondsBefore));
}

void test("a committed path with a space and a newline is listed once, byte for byte", async (context) => {
  const space = await scratch(context);
  const awkward = "docs/two words\nsecond line.md";
  if (process.platform === "win32") commitIndexOnly(space, awkward, "odd\n", 60);
  else await localCommit(space, awkward, "odd\n", 60);
  const collection = await collectPublication(dependencies(space));
  assert.deepEqual(collection.committedPaths, [awkward]);
  assert.equal(collection.result.kind === "lag" ? collection.result.pendingPaths : -1, 1);
});

/** Git with raw bytes on stdin and stdout, for paths no UTF-8 string can carry. */
function gitBytes(cwd: string, args: readonly string[], input?: Buffer): Buffer {
  return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    input,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    windowsHide: true,
  });
}

// Two valid Unix names that one lossy UTF-8 decode turns into the same string. They go into the
// index through plumbing, because the Mac filesystem refuses to create either as a file.

// U+FEFF encodes as EF BB BF; at the start of git's name list those bytes are a filename rather than a BOM.

void test("a held index lock does not stop the uncommitted half, and a collection never writes the index", async (context) => {
  const space = await scratch(context);
  await writeAt(join(space.authoring, "docs", "dirty.md"), "dirty\n", NOW - 30_000);
  const indexPath = join(space.authoring, ".git", "index");
  const before = { bytes: await readFile(indexPath), modified: (await stat(indexPath)).mtimeMs };
  await writeFile(join(space.authoring, ".git", "index.lock"), "");
  const collection = await collectPublication(dependencies(space));
  assert.equal(collection.result.kind, "lag");
  assert.deepEqual(await readFile(indexPath), before.bytes);
  assert.equal((await stat(indexPath)).mtimeMs, before.modified);
});

void test("a deletion is dated by its parent directory, and a future time clamps to zero with clock skew", async (context) => {
  const space = await scratch(context);
  await rm(join(space.authoring, "docs", "readme.md"));
  await utimes(join(space.authoring, "docs"), (NOW - 7_200_000) / 1_000, (NOW - 7_200_000) / 1_000);
  const deleted = await collectPublication(dependencies(space));
  assert.equal(deleted.result.kind === "lag" ? deleted.result.lagMilliseconds : -1, 7_200_000);
  assert.equal(deleted.result.kind === "lag" ? deleted.result.basis : "", "file-time");

  const future = await scratch(context);
  await writeAt(join(future.authoring, "docs", "future.md"), "future\n", NOW + 3_600_000);
  const skewed = await collectPublication(dependencies(future));
  assert.equal(skewed.result.kind, "lag");
  if (skewed.result.kind === "lag") {
    assert.equal(skewed.result.lagMilliseconds, 0);
    assert.equal(skewed.result.clockSkew, true);
  }
});

void test("the commit half names each way the remote cannot be read, and a dirty tree still reads lag", async (context) => {
  const notLocal = await scratch(context);
  await remoteCommit(notLocal, "docs/unfetched.md", "x\n", false);
  assert.deepEqual((await collectPublication(dependencies(notLocal))).result, { kind: "failed", reason: "remote-tip-not-local" });
  await writeAt(join(notLocal.authoring, "docs", "dirty.md"), "dirty\n", NOW - 45_000);
  assert.deepEqual((await collectPublication(dependencies(notLocal))).result, {
    kind: "lag",
    lagMilliseconds: 45_000,
    basis: "file-time",
    clockSkew: false,
    pendingPaths: 1,
    uncommittedPaths: 1,
    committedPaths: null,
    unpublishedCommits: null,
    remoteOnlyCommits: null,
    commitCheck: "remote-tip-not-local",
  });

  const missingMain = await scratch(context);
  git(missingMain.remote, ["symbolic-ref", "HEAD", "refs/heads/other"]);
  git(missingMain.remote, ["branch", "-m", "main", "other"]);
  assert.deepEqual((await collectPublication(dependencies(missingMain))).result, { kind: "failed", reason: "remote-main-missing" });

  const unreachable = await scratch(context);
  const gone = join(unreachable.root, "gone.git");
  git(unreachable.authoring, ["remote", "set-url", "origin", gone]);
  await writeCorpusConfig(unreachable.configPath, { authoringRoot: unreachable.authoring, remoteUrl: gone });
  assert.deepEqual((await collectPublication(dependencies(unreachable))).result, { kind: "failed", reason: "remote-unreachable" });
  await writeAt(join(unreachable.authoring, "docs", "dirty.md"), "dirty\n", NOW - 10_000);
  const dirty = (await collectPublication(dependencies(unreachable))).result;
  assert.equal(dirty.kind === "lag" ? dirty.commitCheck : "", "remote-unreachable");
  assert.equal(dirty.kind === "lag" ? dirty.unpublishedCommits : 0, null);
});

void test("each precondition fails by its own name before any git read of the tree", async (context) => {
  const space = await scratch(context);
  const cases: Array<readonly [string, () => Promise<void>, Partial<CollectorDependencies>]> = [
    ["corpus-config-missing", async () => await rm(space.configPath), {}],
    ["corpus-config-invalid", async () => await writeFile(space.configPath, "{}"), {}],
    ["not-canonical-host", async () => await writeCorpusConfig(space.configPath, { authoringRoot: space.authoring, remoteUrl: space.remote }), { hostname: () => "another-host" }],
    ["authoring-root-missing", async () => await writeCorpusConfig(space.configPath, { authoringRoot: join(space.root, "absent"), remoteUrl: space.remote }), {}],
    ["authoring-root-not-git", async () => {
      await mkdir(join(space.root, "plain"), { recursive: true });
      await writeCorpusConfig(space.configPath, { authoringRoot: join(space.root, "plain"), remoteUrl: space.remote });
    }, {}],
    ["authoring-root-not-git", async () => await writeCorpusConfig(space.configPath, { authoringRoot: join(space.authoring, "docs"), remoteUrl: space.remote }), {}],
    ["checkout-remote-mismatch", async () => await writeCorpusConfig(space.configPath, { authoringRoot: space.authoring, remoteUrl: "/srv/git/other.git" }), {}],
    ["unexpected-branch", async () => {
      await writeCorpusConfig(space.configPath, { authoringRoot: space.authoring, remoteUrl: space.remote });
      git(space.authoring, ["checkout", "-q", "-b", "feature"]);
    }, {}],
  ];
  for (const [reason, arrange, overrides] of cases) {
    await arrange();
    const collection = await collectPublication(dependencies(space, overrides));
    assert.deepEqual(collection.result, { kind: "failed", reason }, reason);
  }

  const unborn = await scratch(context);
  const fresh = join(unborn.root, "fresh");
  git(unborn.root, ["init", "-q", "--initial-branch=main", fresh]);
  git(fresh, ["remote", "add", "origin", unborn.remote]);
  await writeCorpusConfig(unborn.configPath, { authoringRoot: fresh, remoteUrl: unborn.remote });
  const collection = await collectPublication(dependencies(unborn));
  assert.deepEqual(collection.result, { kind: "failed", reason: "head-unborn" });
  assert.deepEqual(collection.identity, { host: HOST, workTreeRoot: fresh, remoteUrl: null });
});

void test("status entries count a rename's new path once", () => {
  const entries = parseStatusEntries(Buffer.from("R  new name.md\0old name.md\0 M changed.md\0?? added.md\0 D gone.md\0", "utf8"));
  assert.deepEqual(entries, [
    { path: "new name.md", deleted: false },
    { path: "changed.md", deleted: false },
    { path: "added.md", deleted: false },
    { path: "gone.md", deleted: true },
  ]);
});

class SteppedTimers implements CollectorTimers {
  public now = 0;
  readonly #pending = new Map<number, { at: number; callback: () => void }>();
  #nextHandle = 1;

  public setTimeout(callback: () => void, delayMilliseconds: number): unknown {
    const handle = this.#nextHandle;
    this.#nextHandle += 1;
    this.#pending.set(handle, { at: this.now + delayMilliseconds, callback });
    return handle;
  }

  public clearTimeout(handle: unknown): void {
    this.#pending.delete(handle as number);
  }

  /** Moves the clock, firing each due timer in order and letting its continuations run. */
  public async advance(milliseconds: number): Promise<void> {
    const target = this.now + milliseconds;
    for (;;) {
      await settle();
      const due = [...this.#pending.entries()].filter(([, timer]) => timer.at <= target).sort((left, right) => left[1].at - right[1].at)[0];
      if (due === undefined) break;
      this.#pending.delete(due[0]);
      this.now = due[1].at;
      due[1].callback();
    }
    this.now = target;
    await settle();
  }
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

/** `respond` answers each call; undefined leaves the call hanging until it is aborted. */
function scriptedGit(respond: (args: readonly string[]) => string | undefined, onHang: () => void): GitRunner {
  return (_cwd, args, signal) => {
    const answer = respond(args);
    if (answer !== undefined) return Promise.resolve({ ok: true, stdout: Buffer.from(answer) });
    onHang();
    return new Promise((resolve) => {
      signal.addEventListener("abort", () => resolve({ ok: false, detail: "aborted" }), { once: true });
    });
  };
}

function preconditionAnswer(args: readonly string[], root: string, remote: string): string | undefined {
  if (args[0] === "rev-parse" && args[1] === "--show-toplevel") return `${root}\n`;
  if (args[0] === "rev-parse") return "a".repeat(40);
  if (args[0] === "symbolic-ref") return "main\n";
  if (args[0] === "remote") return `${remote}\n`;
  return undefined;
}

void test("a git call that never returns is named status-timeout or remote-timeout on a stepped clock", async (context) => {
  const space = await scratch(context);
  for (const [hangOn, reason] of [["status", "status-timeout"], ["ls-remote", "remote-timeout"]] as const) {
    const timers = new SteppedTimers();
    const hanging = Promise.withResolvers<void>();
    const collecting = collectPublication(dependencies(space, {
      timers,
      realpath: (path) => Promise.resolve(path),
      git: scriptedGit(
        (args) => preconditionAnswer(args, space.authoring, space.remote) ?? (args[0] === hangOn ? undefined : ""),
        () => hanging.resolve(),
      ),
    }));
    // The collector does real filesystem reads first; the clock moves only once the hung call has its timer.
    await hanging.promise;
    await timers.advance(19_999);
    let settled = false;
    void collecting.then(() => {
      settled = true;
    });
    await settle();
    assert.equal(settled, false, `${reason}: nothing may settle before the 20 s bound`);
    await timers.advance(1);
    assert.deepEqual((await collecting).result, { kind: "failed", reason });
  }
});

void test("a collection whose calls together pass 45 s is named collection-timeout", async (context) => {
  const space = await scratch(context);
  const timers = new SteppedTimers();
  const firstCall = Promise.withResolvers<void>();
  const slowGit: GitRunner = (_cwd, args, signal) =>
    new Promise((resolve) => {
      firstCall.resolve();
      const handle = timers.setTimeout(() => {
        resolve({ ok: true, stdout: Buffer.from(preconditionAnswer(args, space.authoring, space.remote) ?? "") });
      }, 15_000);
      signal.addEventListener("abort", () => {
        timers.clearTimeout(handle);
        resolve({ ok: false, detail: "aborted" });
      }, { once: true });
    });
  const collecting = collectPublication(dependencies(space, { timers, realpath: (path) => Promise.resolve(path), git: slowGit }));
  await firstCall.promise;
  await timers.advance(45_000);
  assert.deepEqual((await collecting).result, { kind: "failed", reason: "collection-timeout" });
});
