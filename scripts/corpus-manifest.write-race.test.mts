import assert from "node:assert/strict";

import { constants as fsConstants } from "node:fs";
import {

  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { fileSymlinkSkip } from "../test-support/symlink.mts";



/**
 * The filesystem boundary is intercepted here, which is why this suite is a separate file: the
 * patch must land before the module under test binds its own `open` and `lstat`. Write cases plant
 * an alias or swap a parent at the moment the implementation attempts to create the destination.
 * Stability cases mutate the tree while the walk holds a handle, or between the walk and its
 * recheck, which is the race the pass is designed to detect.
 */
type PathHook = (targetPath: string) => void | Promise<void>;
type StatHook = (targetPath: string, seenCount: number) => void | Promise<void>;
type WriteHandle = Readonly<{
  writeFile: (...callArguments: readonly unknown[]) => Promise<void>;
  close: () => Promise<void>;
}>;

const moduleRequire = createRequire(import.meta.url);
const filesystemPromises = moduleRequire("node:fs/promises") as Record<
  string,
  (...callArguments: readonly unknown[]) => Promise<unknown>
>;
const realOpen = filesystemPromises.open;
const realLstat = filesystemPromises.lstat;
if (realOpen === undefined || realLstat === undefined) {
  throw new Error("the harness cannot intercept node:fs/promises: open or lstat is missing");
}

// Armed only where a control asserts that the code made no filesystem calls.
let filesystemCallLog: string[] | undefined;

function recordFilesystemCall(callName: string, target: unknown): void {
  filesystemCallLog?.push(`${callName}(${typeof target === "string" ? target : "?"})`);
}

for (const loggedCall of ["readFile", "readdir", "stat", "realpath", "readlink"]) {
  const realCall = filesystemPromises[loggedCall];
  if (realCall === undefined) {
    throw new Error(`the harness cannot log ${loggedCall}: it is not on node:fs/promises`);
  }
  filesystemPromises[loggedCall] = async (...callArguments: readonly unknown[]): Promise<unknown> => {
    recordFilesystemCall(loggedCall, callArguments[0]);
    return realCall(...callArguments);
  };
}

type HandleActivity = { reads: number; closes: number };
type ReadHandle = Readonly<{
  stat: (options: unknown) => Promise<unknown>;
  readFile: (...callArguments: readonly unknown[]) => Promise<unknown>;
  close: () => Promise<void>;
}>;

let beforeCreateOpen: PathHook | undefined;
let beforeReadOpen: PathHook | undefined;
let afterReadOpen: PathHook | undefined;
let observedHandleName: string | undefined;
let handleActivity: HandleActivity | undefined;
let beforeStabilityPass: StatHook | undefined;
const bigIntStatCounts = new Map<string, number>();
let injectedCreateFailure: NodeJS.ErrnoException | undefined;
let injectedWriteFailure: NodeJS.ErrnoException | undefined;

function failureWithCode(message: string, code: string): NodeJS.ErrnoException {
  const failure: NodeJS.ErrnoException = new Error(message);
  failure.code = code;
  return failure;
}

// The injected failure must reach the handle rather than fs.open: the manifest is written through
// the handle the module already holds, so an open-boundary failure exercises a different branch.
function handleWithFailingWrite(realHandle: WriteHandle, failure: Error): WriteHandle {
  return {
    writeFile: (): Promise<void> => Promise.reject(failure),
    close: (): Promise<void> => realHandle.close(),
  };
}

filesystemPromises.open = async (...callArguments: readonly unknown[]): Promise<unknown> => {
  const targetPath = callArguments[0];
  const openFlags = callArguments[1];
  recordFilesystemCall("open", targetPath);
  const createsFile =
    typeof openFlags === "number" && (openFlags & fsConstants.O_CREAT) !== 0;
  if (!createsFile) {
    if (typeof targetPath === "string") {
      await beforeReadOpen?.(targetPath);
    }
    const readHandle = await realOpen(...callArguments);
    if (typeof targetPath === "string") {
      await afterReadOpen?.(targetPath);
    }
    const activity = handleActivity;
    if (
      activity === undefined ||
      typeof targetPath !== "string" ||
      basename(targetPath) !== observedHandleName
    ) {
      return readHandle;
    }
    return observingHandle(readHandle as ReadHandle, activity);
  }
  if (beforeCreateOpen !== undefined && typeof targetPath === "string") {
    const plant = beforeCreateOpen;
    beforeCreateOpen = undefined;
    await plant(targetPath);
  }
  if (injectedCreateFailure !== undefined) {
    const failure = injectedCreateFailure;
    injectedCreateFailure = undefined;
    throw failure;
  }
  const createdHandle = (await realOpen(...callArguments)) as WriteHandle;
  if (injectedWriteFailure !== undefined) {
    const failure = injectedWriteFailure;
    injectedWriteFailure = undefined;
    return handleWithFailingWrite(createdHandle, failure);
  }
  return createdHandle;
};

// Every bigint lstat is counted per path, because both the walk and the recheck take one each.
filesystemPromises.lstat = async (...callArguments: readonly unknown[]): Promise<unknown> => {
  const statOptions = callArguments[1];
  const targetPath = callArguments[0];
  recordFilesystemCall("lstat", targetPath);
  const isBigIntStat =
    typeof statOptions === "object" && statOptions !== null && "bigint" in statOptions;
  if (isBigIntStat && typeof targetPath === "string") {
    const seenCount = (bigIntStatCounts.get(targetPath) ?? 0) + 1;
    bigIntStatCounts.set(targetPath, seenCount);
    await beforeStabilityPass?.(targetPath, seenCount);
  }
  return realLstat(...callArguments);
};
syncBuiltinESMExports();

const { EXIT_UNREACHABLE, EXIT_VERIFIED, runCorpusManifest } = await import("./corpus-manifest.mts");

const VICTIM_CONTENTS = "IRREPLACEABLE CORPUS DOCUMENT\n";

// The walk now observes EVERY enumerated entry with a bigint lstat, so the second bigint lstat of a
// hashed file is its recheck: the walk has finished and nothing has been rechecked yet.
const STABILITY_RECHECK_OCCURRENCE = 2;

function onStabilityPass(triggerPath: string, plant: () => void | Promise<void>): void {
  beforeStabilityPass = async (lstatPath: string, seenCount: number): Promise<void> => {
    if (basename(lstatPath) !== basename(triggerPath) || seenCount !== STABILITY_RECHECK_OCCURRENCE) {
      return;
    }
    beforeStabilityPass = undefined;
    await plant();
  };
}

type CapturedRun = Readonly<{ exitCode: number; out: string; error: string }>;

async function runCommand(commandArguments: readonly string[]): Promise<CapturedRun> {
  const outChunks: string[] = [];
  const errorChunks: string[] = [];
  const exitCode = await runCorpusManifest(commandArguments, {
    writeOut: (text: string) => void outChunks.push(text),
    writeError: (text: string) => void errorChunks.push(text),
  });
  return { exitCode, out: outChunks.join(""), error: errorChunks.join("") };
}

async function runGenerate(
  corpusRoot: string,
  manifestPath: string,
  extraArguments: readonly string[] = [],
): Promise<CapturedRun> {
  return runCommand(["generate", corpusRoot, manifestPath, ...extraArguments]);
}

// Tracks what the hash path did with the acquired handle. The guard asserts refusal BEFORE reading,
// and only the handle itself can verify whether a read occurred.
function observingHandle(realHandle: ReadHandle, activity: HandleActivity): ReadHandle {
  return {
    stat: (options: unknown): Promise<unknown> => realHandle.stat(options),
    readFile: (...callArguments: readonly unknown[]): Promise<unknown> => {
      activity.reads += 1;
      return realHandle.readFile(...callArguments);
    },
    close: (): Promise<void> => {
      activity.closes += 1;
      return realHandle.close();
    },
  };
}

function resetInterception(): void {
  beforeCreateOpen = undefined;
  beforeReadOpen = undefined;
  afterReadOpen = undefined;
  observedHandleName = undefined;
  handleActivity = undefined;
  filesystemCallLog = undefined;
  bigIntStatCounts.clear();
  beforeStabilityPass = undefined;
  injectedCreateFailure = undefined;
  injectedWriteFailure = undefined;
}

async function withCorpus(
  useFixture: (fixture: Readonly<{ root: string; victim: string; outside: string }>) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "cairn-write-race-"));
  try {
    const root = join(directory, "corpus");
    const victim = join(root, "note.md");
    await mkdir(root, { recursive: true });
    await writeFile(victim, VICTIM_CONTENTS, "utf8");
    await useFixture({ root, victim, outside: join(directory, "manifest.json") });
  } finally {
    resetInterception();
    await rm(directory, { recursive: true, force: true });
  }
}



// The parent is replaced by its pathname after every check has run, which is the residual risk the
// contract reduction accepts rather than prevents.


type TreeFixture = Readonly<{
  directory: string;
  root: string;
  manifestPath: string;
  firstFile: string;
  lastFile: string;
  linkPath: string;
  emptyDirectory: string;
  gitDirectory: string;
}>;

// Generated before any plant is set, so every stability case verifies a manifest that was valid
// when it was written.
async function withVerifiableTree(useFixture: (fixture: TreeFixture) => Promise<void>, includeLink = fileSymlinkSkip === false): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "cairn-stability-"));
  try {
    const root = join(directory, "corpus");
    await mkdir(root, { recursive: true });
    const firstFile = join(root, "a-first.md");
    const lastFile = join(root, "z-last.md");
    const emptyDirectory = join(root, "m-empty");
    const gitDirectory = join(root, ".git");
    const linkPath = join(root, "b-link.md");
    await writeFile(firstFile, "first body\n", "utf8");
    await writeFile(lastFile, "last body\n", "utf8");
    await mkdir(emptyDirectory);
    await mkdir(gitDirectory);
    if (includeLink) await symlink("a-first.md", linkPath);
    const manifestPath = join(directory, "manifest.json");
    const generated = await runGenerate(root, manifestPath);
    assert.equal(generated.exitCode, EXIT_VERIFIED, generated.error);
    resetInterception();
    await useFixture({
      directory,
      root,
      manifestPath,
      firstFile,
      lastFile,
      linkPath,
      emptyDirectory,
      gitDirectory,
    });
  } finally {
    resetInterception();
    await rm(directory, { recursive: true, force: true });
  }
}

// Measured on macOS: O_CREAT with O_EXCL on a symlink yields EEXIST rather than the ELOOP that
// O_NOFOLLOW alone would produce, because POSIX requires exclusive creation to fail on the link.
void test("a symlink planted at the write target is not followed, and the victim survives", { skip: fileSymlinkSkip }, async () => {
  await withCorpus(async ({ root, victim, outside }) => {
    let plantedPath: string | undefined;
    beforeCreateOpen = async (targetPath: string): Promise<void> => {
      plantedPath = targetPath;
      await symlink(victim, targetPath);
    };
    const run = await runGenerate(root, outside);
    assert.ok(plantedPath !== undefined, "the create boundary was never intercepted");
    assert.equal(run.exitCode, EXIT_UNREACHABLE, "the planted symlink was followed");
    assert.match(run.error, /already exists and generate never replaces one/u);
    assert.equal(await readFile(victim, "utf8"), VICTIM_CONTENTS);
  });
});

void test("a regular file planted at the write target is refused, not clobbered", async () => {
  await withCorpus(async ({ root, outside }) => {
    let plantedPath: string | undefined;
    beforeCreateOpen = async (targetPath: string): Promise<void> => {
      plantedPath = targetPath;
      await writeFile(targetPath, "PLANTED BETWEEN CHECK AND WRITE\n", "utf8");
    };
    const run = await runGenerate(root, outside);
    assert.ok(plantedPath !== undefined, "the create boundary was never intercepted");
    assert.equal(run.exitCode, EXIT_UNREACHABLE, "the planted file was clobbered");
    assert.match(run.error, /already exists and generate never replaces one/u);
    assert.match(run.error, /\(EEXIST\)$/mu);
    assert.equal(await readFile(outside, "utf8"), "PLANTED BETWEEN CHECK AND WRITE\n");
  });
});



// The accepted residual, asserted as what it is: pathname creation cannot bind the parent
// directory, so the new file lands in whichever directory holds that name at open time.


void test("a write failure after creation leaves a partial file that verify refuses", async () => {
  await withCorpus(async ({ root, victim, outside }) => {
    let acquiredPath: string | undefined;
    beforeCreateOpen = (targetPath: string): void => {
      acquiredPath = targetPath;
    };
    injectedWriteFailure = failureWithCode("injected write failure", "EIO");

    const run = await runGenerate(root, outside);
    assert.equal(run.exitCode, EXIT_UNREACHABLE, "a post-creation write failure was not reported");
    assert.ok(acquiredPath !== undefined, "the create boundary was never intercepted");
    assert.match(run.error, /^UNREACHABLE manifest write failed and left a partial file in place/mu);
    assert.match(run.error, /\(EIO\)$/mu);
    assert.ok(!run.error.includes(VICTIM_CONTENTS), "the diagnostic quoted file contents");
    assert.equal((await lstat(outside)).size, 0, "the partial artifact was cleaned up by pathname");
    assert.equal(await readFile(victim, "utf8"), VICTIM_CONTENTS);

    const verifyRun = await runCommand(["verify", outside, root]);
    assert.notEqual(verifyRun.exitCode, EXIT_VERIFIED, "a partial artifact verified as a manifest");
  });
});

void test("a same-size rewrite of an already hashed file is UNSTABLE", async () => {
  await withVerifiableTree(async ({ root, manifestPath, firstFile }) => {
    let rewritten = false;
    onStabilityPass(firstFile, async (): Promise<void> => {
      rewritten = true;
      // Same length, same inode: dev, ino and size are identical, leaving the timestamps as the
      // only observable difference.
      await writeFile(firstFile, "FIRST BODY\n", "utf8");
    });
    const run = await runCommand(["verify", manifestPath, root]);
    assert.equal(rewritten, true, "the stability pass was never intercepted");
    assert.equal((await lstat(firstFile)).size, "first body\n".length, "the rewrite changed the size");
    assert.equal(run.exitCode, EXIT_UNREACHABLE, "a same-size rewrite verified clean");
    assert.match(run.error, /^UNSTABLE "a-first\.md"$/mu);
  });
});

void test("an entry added to a visited directory is UNSTABLE", async () => {
  await withVerifiableTree(async ({ root, manifestPath, firstFile }) => {
    let added = false;
    onStabilityPass(firstFile, async (): Promise<void> => {
      added = true;
      await writeFile(join(root, "n-appeared.md"), "appeared body\n", "utf8");
    });
    const run = await runCommand(["verify", manifestPath, root]);
    assert.equal(added, true, "the stability pass was never intercepted");
    assert.equal(run.exitCode, EXIT_UNREACHABLE, "an added entry verified clean");
    assert.match(run.error, /^UNSTABLE "\."$/mu);
  });
});











// A same-name kind change leaves the parent's entry names identical and produces no hash of its
// own, so only the entry's own recorded kind and inode can report it.

// The guard asserts that a non-regular acquisition is refused BEFORE any bytes are read, so the
// acquired handle itself is observed; rejecting the result later would test a different claim.

// A blocked open outlives the test that started it, so the acquisition runs in a child process the
// parent can kill and reap. A node:test timeout alone reports failure and leaves the open alive.








// The skip branch previously escaped observation entirely: .git was read into the parent's name
// list and then skipped, so a same-name kind change kept that list identical and nothing else saw it.



// One separator per case, showing that each escape carries its own weight.


// Exit 2 alone proves nothing here: before the guard moved to dispatch, `verify --force` also
// exited 2, having read a file named "--force" first.
