import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { after, before, describe, it } from "node:test";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileSymlinkSkip } from "../../../test-support/symlink.mts";
import { createBootstrapTemplate } from "@cairn/corpus-core";
import {
  corpusGitEnvironment,
  corpusGitRunner,
  corpusSshCommand,
  createCorpusCommit,
  parseCorpusAdvertisement,
  pushCorpusCreateOnly,
  verifyGitTemplate,
} from "../src/corpus-git.ts";
import { authoringFiles, exclusiveCorpusMove, writeTemplate } from "../src/corpus-files.ts";

const runFile = promisify(execFile);
const oid40 = "0123456789abcdef0123456789abcdef01234567";
const oid64 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const nativeDarwin = process.platform === "darwin";
let scratch: string;
let environment: NodeJS.ProcessEnv;

async function git(argumentsList: readonly string[], env: NodeJS.ProcessEnv = environment): Promise<string> {
  const result = await runFile("git", [...argumentsList], { env, windowsHide: true });
  return result.stdout;
}

async function expectFailure(action: () => Promise<unknown>, pattern: RegExp): Promise<void> {
  await assert.rejects(action, pattern);
}

async function makeLocalRepository(path: string, text: string): Promise<void> {
  await git(["init", "--initial-branch=main", path]);
  await writeFile(join(path, "competitor.txt"), text);
  await git(["-C", path, "add", "competitor.txt"]);
  await git(["-C", path, "commit", "-m", "competing main"]);
}

before(async () => {
  scratch = await mkdtemp(join(tmpdir(), "cairn-corpus-git-"));
  const home = join(scratch, "isolated home");
  await mkdir(home);
  environment = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "cairn-corpus-bootstrap",
    GIT_AUTHOR_EMAIL: "cairn-corpus-bootstrap@localhost",
    GIT_COMMITTER_NAME: "cairn-corpus-bootstrap",
    GIT_COMMITTER_EMAIL: "cairn-corpus-bootstrap@localhost",
  };
});

after(async () => {
  await rm(scratch, { recursive: true, force: true });
});

void describe("corpus Git protocol", () => {
  void it("quotes the known-hosts option value", () => {
    const knownHosts = "C:/scratch/profile space/café/known-hosts";
    assert.ok(corpusSshCommand("key", knownHosts, "win32", "C:/Windows/System32/OpenSSH/ssh.exe").includes(`'UserKnownHostsFile="${knownHosts}"'`));
    assert.ok(corpusSshCommand("key", "/scratch/home space/known-hosts", "darwin").includes(`'UserKnownHostsFile="/scratch/home space/known-hosts"'`));
  });

  void it("passes one case-insensitive ProgramData key only when supplied", () => {
    const value = "C:\\ProgramData";
    for (const supplied of [{ ProgramData: value }, { PROGRAMDATA: value }, { programdata: value }, { ProgramData: value, PROGRAMDATA: value }]) {
      const actual = corpusGitEnvironment(supplied);
      assert.equal(actual.ProgramData, value);
      assert.deepEqual(Object.keys(actual).filter((name) => name.toLowerCase() === "programdata"), ["ProgramData"]);
    }
    assert.deepEqual(Object.keys(corpusGitEnvironment({})).filter((name) => name.toLowerCase() === "programdata"), []);
    assert.equal(corpusGitEnvironment({ ProgramData: "" }).ProgramData, "");
    assert.ok(!Object.hasOwn(corpusGitEnvironment({ ProgramFiles: "C:\\Program Files" }), "ProgramFiles"));
  });

  void it("distinguishes the exact empty advertisement from valid refs and malformed or failed reads", () => {
    assert.deepEqual(parseCorpusAdvertisement({ exitCode: 0, stdout: Buffer.alloc(0), stderr: "" }), []);
    assert.deepEqual(parseCorpusAdvertisement({ exitCode: 0, stdout: Buffer.from(`${oid40}\tHEAD\n${oid64}\trefs/heads/main\n`), stderr: "" }), [
      { oid: oid40, name: "HEAD" },
      { oid: oid64, name: "refs/heads/main" },
    ]);
    const peeled = parseCorpusAdvertisement({ exitCode: 0, stdout: Buffer.from(`${oid40}\trefs/tags/v1^{}\n`), stderr: "" });
    assert.equal(peeled.length, 1);
    assert.equal(peeled[0]?.name, "refs/tags/v1^{}");

    for (const stdout of [
      Buffer.from("\n"),
      Buffer.from(`${oid40}\trefs/heads/main`),
      Buffer.from(`ref: refs/heads/main\tHEAD\n${oid40}\tHEAD\n`),
      Buffer.from(`${oid40}\trefs/heads/main\n${oid64}\trefs/heads/main\n`),
      Buffer.from(`not-an-object\trefs/heads/main\n`),
      Buffer.from(`${oid40}\trefs/heads/main\n\xff`, "binary"),
    ]) {
      assert.throws(() => parseCorpusAdvertisement({ exitCode: 0, stdout, stderr: "" }), /CORPUS_REFS_MALFORMED/u);
    }
    assert.throws(() => parseCorpusAdvertisement({ exitCode: 2, stdout: Buffer.alloc(0), stderr: "" }), /CORPUS_REMOTE_UNREADABLE: git exited 2$/u);
  });

  void it("keeps ambient Git configuration and repository variables out of its child environment", async () => {
    const ambientHome = join(scratch, "ambient home");
    await mkdir(ambientHome);
    await writeFile(join(ambientHome, ".gitconfig"), "[user]\n\tname = Ambient User\n[core]\n\texcludesfile = /tmp/ambient-ignore\n");
    const supplied: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: ambientHome,
      PATH: process.env.PATH,
      GIT_CONFIG: "/tmp/ambient-config",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "user.name",
      GIT_CONFIG_VALUE_0: "Injected User",
      GIT_DIR: "/tmp/ambient-git-dir",
      GIT_WORK_TREE: "/tmp/ambient-work-tree",
      GIT_INDEX_FILE: "/tmp/ambient-index",
      GIT_SSH_COMMAND: "ambient-ssh",
      GIT_TRACE: "1",
    };
    const isolated = corpusGitEnvironment(supplied, "ssh -F none");
    assert.equal(isolated.GIT_CONFIG_GLOBAL, process.platform === "win32" ? "NUL" : "/dev/null");
    assert.equal(isolated.GIT_CONFIG_NOSYSTEM, "1");
    assert.equal(isolated.GIT_TERMINAL_PROMPT, "0");
    assert.equal(isolated.GIT_AUTHOR_NAME, "cairn-corpus-bootstrap");
    assert.equal(isolated.GIT_COMMITTER_NAME, "cairn-corpus-bootstrap");
    assert.equal(isolated.GIT_SSH_COMMAND, "ssh -F none");
    for (const name of ["GIT_CONFIG", "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0", "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_TRACE"]) {
      assert.equal(Object.hasOwn(isolated, name), false, `${name} leaked into the isolated environment`);
    }

    const runner = corpusGitRunner(supplied, "ssh -F none");
    const result = await runner({ step: "global-config-control", arguments: ["config", "--global", "--get", "user.name"] });
    assert.notEqual(result.exitCode, 0);
    assert.equal(result.stdout.length, 0);
  });

  void it("lists authoring files without root Git metadata and refuses symlinks", async (context) => {
    const root = join(scratch, "authoring walker 根");
    await mkdir(join(root, ".git"), { recursive: true });
    await mkdir(join(root, "_inbox"), { recursive: true });
    await mkdir(join(root, "_topics", ".git"), { recursive: true });
    await writeFile(join(root, ".git", "config"), "root metadata\n");
    await writeFile(join(root, "_inbox", "note.md"), "valid note\n");
    await writeFile(join(root, "_topics", ".git", "nested-marker"), "nested directory\n");
    assert.deepEqual(await authoringFiles(root), ["_inbox/note.md", "_topics/.git/nested-marker"]);

    await context.test("refuses a file symlink", { skip: fileSymlinkSkip }, async () => {
      await symlink(join(root, "_inbox", "note.md"), join(root, "linked.md"));
      await expectFailure(() => authoringFiles(root), /CORPUS_CHECKOUT_SYMLINK/u);
    });
  });

  void it("rejects extra paths, altered guide bytes, and executable tree modes", async () => {
    const template = createBootstrapTemplate();
    const root = join(scratch, "tree controls");
    const emptyConfig = join(scratch, "tree controls config");
    await mkdir(emptyConfig);
    const remote = join(scratch, "tree controls remote.git");
    await git(["init", "--bare", "--initial-branch=main", remote]);
    await mkdir(root);
    await writeTemplate(root, template);
    const created = await createCorpusCommit(corpusGitRunner(environment), root, remote, emptyConfig, template);

    await writeFile(join(root, "sample.md"), "extra file\n");
    await git(["-C", root, "add", "sample.md"]);
    await git(["-C", root, "commit", "-m", "extra file control"]);
    const extraCommit = (await git(["-C", root, "rev-parse", "HEAD"])).trim();
    await expectFailure(() => verifyGitTemplate(corpusGitRunner(environment), root, extraCommit, template), /CORPUS_TEMPLATE_MISMATCH: file count/u);

    await git(["-C", root, "reset", "--hard", created.commit]);
    await writeFile(join(root, "aidb-conventions.md"), `${template.files[0]!.text}altered\n`);
    await git(["-C", root, "add", "aidb-conventions.md"]);
    await git(["-C", root, "commit", "-m", "altered guide control"]);
    const changedCommit = (await git(["-C", root, "rev-parse", "HEAD"])).trim();
    await expectFailure(() => verifyGitTemplate(corpusGitRunner(environment), root, changedCommit, template), /CORPUS_TEMPLATE_MISMATCH: aidb-conventions\.md/u);

    await git(["-C", root, "reset", "--hard", created.commit]);
    await git(["-C", root, "update-index", "--chmod=+x", "_topics/.gitkeep"]);
    await git(["-C", root, "commit", "-m", "executable mode control"]);
    const executableCommit = (await git(["-C", root, "rev-parse", "HEAD"])).trim();
    await expectFailure(() => verifyGitTemplate(corpusGitRunner(environment), root, executableCommit, template), /CORPUS_TEMPLATE_MISMATCH: mode or object/u);
  });

  void it("preserves a competing main when the create-only lease loses the race", async () => {
    const template = createBootstrapTemplate();
    const localRoot = join(scratch, "race authoring");
    const emptyConfig = join(scratch, "race empty config");
    await mkdir(emptyConfig);
    const remote = join(scratch, "race remote.git");
    await git(["init", "--bare", "--initial-branch=main", remote]);
    await mkdir(localRoot);
    await writeTemplate(localRoot, template);
    const local = await createCorpusCommit(corpusGitRunner(environment), localRoot, remote, emptyConfig, template);

    const competitor = join(scratch, "race competitor");
    await makeLocalRepository(competitor, "competing main survives\n");
    await git(["-C", competitor, "remote", "add", "origin", remote]);
    await git(["-C", competitor, "push", "origin", "main"]);
    const competitorMain = (await git(["--git-dir", remote, "rev-parse", "refs/heads/main"])).trim();
    await expectFailure(() => pushCorpusCreateOnly(corpusGitRunner(environment), localRoot, local.commit), /CORPUS_GIT_FAILED: create-only-push/u);
    assert.equal((await git(["--git-dir", remote, "rev-parse", "refs/heads/main"])).trim(), competitorMain);
    assert.notEqual(competitorMain, local.commit);
  });
});

void describe("native Darwin corpus move", { skip: nativeDarwin ? false : "requires Darwin renamex_np behavior" }, () => {
  void it("moves the same directory across a spaced and Unicode path without copying", async () => {
    const source = join(scratch, "move source 根 with spaces");
    const destination = join(scratch, "move destination 根 with spaces");
    await mkdir(source);
    await writeFile(join(source, "proof.txt"), "same directory inode\n");
    const beforeMove = await lstat(source);
    await exclusiveCorpusMove(source, destination);
    const afterMove = await lstat(destination);
    assert.equal(afterMove.dev, beforeMove.dev);
    assert.equal(afterMove.ino, beforeMove.ino);
    assert.equal(await readFile(join(destination, "proof.txt"), "utf8"), "same directory inode\n");
    await assert.rejects(lstat(source), { code: "ENOENT" });
  });

  void it("refuses existing empty, nonempty, file, and symlink destinations without altering either inode", async (context) => {
    const cases = ["empty directory", "nonempty directory", "regular file", "symlink"] as const;
    for (const [index, kind] of cases.entries()) {
      await context.test(kind, { skip: kind === "symlink" ? fileSymlinkSkip : false }, async () => {
        const source = join(scratch, `refused source ${index}`);
        const destination = join(scratch, `refused destination ${index}`);
        await mkdir(source);
        await writeFile(join(source, "source.txt"), "source remains\n");
        if (kind === "empty directory") await mkdir(destination);
        if (kind === "nonempty directory") { await mkdir(destination); await writeFile(join(destination, "competitor.txt"), "destination remains\n"); }
        if (kind === "regular file") await writeFile(destination, "destination file remains\n");
        if (kind === "symlink") await symlink(source, destination);
        const sourceBefore = await lstat(source);
        const destinationBefore = await lstat(destination);

        await expectFailure(() => exclusiveCorpusMove(source, destination), /CORPUS_PATH_EXISTS/u);
        const sourceAfter = await lstat(source);
        const destinationAfter = await lstat(destination);
        assert.equal(sourceAfter.ino, sourceBefore.ino);
        assert.equal(destinationAfter.ino, destinationBefore.ino);
        if (kind === "regular file") assert.equal(await readFile(destination, "utf8"), "destination file remains\n");
        if (kind === "nonempty directory") assert.equal(await readFile(join(destination, "competitor.txt"), "utf8"), "destination remains\n");
      });
    }
  });

  void it("preserves a destination created after preflight when the native exclusive rename loses the race", async () => {
    const source = join(scratch, "racing source 根");
    const destination = join(scratch, "racing destination 根");
    await mkdir(source);
    await writeFile(join(source, "source.txt"), "source stays\n");
    const sourceBefore = await lstat(source);
    let destinationBefore: Awaited<ReturnType<typeof lstat>> | undefined;

    const racingMove = (async (program: string, argumentsList: readonly string[]) => {
      await assert.rejects(lstat(destination), { code: "ENOENT" });
      await mkdir(destination);
      await writeFile(join(destination, "competitor.txt"), "racing destination stays\n");
      destinationBefore = await lstat(destination);
      return runFile(program, [...argumentsList], { windowsHide: true });
    }) as Parameters<typeof exclusiveCorpusMove>[3];
    await assert.rejects(exclusiveCorpusMove(source, destination, "darwin", racingMove));

    const sourceAfter = await lstat(source);
    const destinationAfter = await lstat(destination);
    assert.equal(sourceAfter.ino, sourceBefore.ino);
    assert.equal(destinationAfter.ino, destinationBefore?.ino);
    assert.equal(await readFile(join(destination, "competitor.txt"), "utf8"), "racing destination stays\n");
    assert.equal(await readFile(join(source, "source.txt"), "utf8"), "source stays\n");
  });
});
