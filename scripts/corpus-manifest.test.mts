import assert from "node:assert/strict";

import { createHash } from "node:crypto";

import {   mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";

import { tmpdir } from "node:os";
import { join } from "node:path";

import test from "node:test";
import { fileSymlinkSkip } from "../test-support/symlink.mts";


import {
  CorpusManifestMalformedError,
  EXIT_DIFFERENCES,
  EXIT_UNREACHABLE,
  EXIT_VERIFIED,
  MANIFEST_VERSION,
  parseCorpusManifest,
  runCorpusManifest,
  walkCorpus,
  type CorpusManifest,
  type CorpusManifestIo,
  type DifferenceKind,
  type ManifestEntry,
  type PlainNonRegularEntry,
  type SymlinkEntry,
} from "./corpus-manifest.mts";

type CapturedRun = Readonly<{
  exitCode: number;
  out: string;
  error: string;
}>;

const DIFFERENCE_HEADINGS: readonly DifferenceKind[] = [
  "MISSING",
  "CHANGED",
  "ORPHAN",
  "UNEXPECTED",
  "SKIPPED",
];

function capturingIo(): CorpusManifestIo & Readonly<{ out: () => string; error: () => string }> {
  const outChunks: string[] = [];
  const errorChunks: string[] = [];
  return {
    writeOut: (text: string) => void outChunks.push(text),
    writeError: (text: string) => void errorChunks.push(text),
    out: () => outChunks.join(""),
    error: () => errorChunks.join(""),
  };
}

async function runCommand(commandArguments: readonly string[]): Promise<CapturedRun> {
  const io = capturingIo();
  const exitCode = await runCorpusManifest(commandArguments, io);
  return { exitCode, out: io.out(), error: io.error() };
}

async function withTemporaryDirectory(
  useDirectory: (directory: string) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "cairn-corpus-manifest-"));
  try {
    await useDirectory(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}



async function writeTreeFile(root: string, relativePath: string, contents: string): Promise<void> {
  const filePath = join(root, ...relativePath.split("/"));
  await mkdir(join(filePath, ".."), { recursive: true });
  await writeFile(filePath, contents, "utf8");
}

async function fixtureCorpus(root: string): Promise<void> {
  await writeTreeFile(root, "zeta.md", "zeta body\n");
  await writeTreeFile(root, "alpha.md", "alpha body\n");
  await writeTreeFile(root, "nested/inner.md", "inner body\n");
  await writeTreeFile(root, "nested/.hidden", "hidden body\n");
  await writeTreeFile(root, ".git/objects/pack", "git internals\n");
}

// sha256 of the RAW readlink bytes, which the manifest attests for a symlink.
function targetDigest(rawTarget: string): string {
  return createHash("sha256").update(rawTarget, "utf8").digest("hex");
}

function plainNonRegularEntry(
  entryPath: string,
  kind: PlainNonRegularEntry["kind"],
): PlainNonRegularEntry {
  return { path: entryPath, kind };
}

function symlinkEntry(
  entryPath: string,
  rawTarget: string,
  targetOutsideRoot: boolean,
): SymlinkEntry {
  return {
    path: entryPath,
    kind: "symlink",
    targetSha256: targetDigest(rawTarget),
    targetOutsideRoot,
  };
}

function manifestPaths(manifest: CorpusManifest): readonly string[] {
  return manifest.files.map((manifestEntry) => manifestEntry.path);
}

function headingLines(capturedRun: CapturedRun, kind: DifferenceKind): readonly string[] {
  return capturedRun.out.split("\n").filter((outputLine) => outputLine.startsWith(`${kind} `));
}

function assertOnlyHeading(
  capturedRun: CapturedRun,
  expected: ReadonlyMap<DifferenceKind, readonly string[]>,
): void {
  for (const heading of DIFFERENCE_HEADINGS) {
    assert.deepEqual(headingLines(capturedRun, heading), expected.get(heading) ?? []);
  }
}

async function generatedManifest(root: string, manifestPath: string): Promise<CorpusManifest> {
  const generateRun = await runCommand(["generate", root, manifestPath]);
  assert.equal(generateRun.exitCode, EXIT_VERIFIED, generateRun.error);
  return parseCorpusManifest(await readFile(manifestPath, "utf8"));
}

void test("generate records every regular file sorted, skipping only .git", async () => {
  await withTemporaryDirectory(async (directory) => {
    const root = join(directory, "corpus");
    await fixtureCorpus(root);
    const manifest = await generatedManifest(root, join(directory, "manifest.json"));
    assert.deepEqual(manifestPaths(manifest), [
      "alpha.md",
      "nested/.hidden",
      "nested/inner.md",
      "zeta.md",
    ]);
    assert.equal(manifest.version, MANIFEST_VERSION);
    assert.equal(manifest.fileCount, 4);
    assert.equal(manifest.root, root);
    assert.deepEqual(manifest.skipped, []);
    assert.equal(new Date(manifest.generatedAt).toISOString(), manifest.generatedAt);
    const alphaEntry = manifest.files.find((manifestEntry) => manifestEntry.path === "alpha.md");
    assert.equal(alphaEntry?.bytes, "alpha body\n".length);
    assert.match(alphaEntry?.sha256 ?? "", /^[0-9a-f]{64}$/u);
    const walkedPaths = manifestPaths(manifest);
    assert.deepEqual(walkedPaths, [...walkedPaths].toSorted());
  });
});

function entryForPath(entryPath: string): ManifestEntry {
  return { path: entryPath, bytes: 1, sha256: "0".repeat(64) };
}





void test("a deleted file is reported as MISSING", async () => {
  await withTemporaryDirectory(async (directory) => {
    const root = join(directory, "corpus");
    const manifestPath = join(directory, "manifest.json");
    await fixtureCorpus(root);
    await generatedManifest(root, manifestPath);
    await rm(join(root, "alpha.md"));
    const verifyRun = await runCommand(["verify", manifestPath, root]);
    assert.equal(verifyRun.exitCode, EXIT_DIFFERENCES);
    assertOnlyHeading(verifyRun, new Map([["MISSING", ["MISSING alpha.md"]]]));
  });
});

void test("a symlink is recorded as skipped and reported as SKIPPED on a clean verify", { skip: fileSymlinkSkip }, async () => {
  await withTemporaryDirectory(async (directory) => {
    const root = join(directory, "corpus");
    const manifestPath = join(directory, "manifest.json");
    await fixtureCorpus(root);
    await symlink(join(root, "alpha.md"), join(root, "link.md"));
    const walk = await walkCorpus(root);
    assert.deepEqual(walk.skipped, [
      symlinkEntry("link.md", join(root, "alpha.md"), false),
    ]);
    assert.ok(!walk.entries.some((manifestEntry) => manifestEntry.path === "link.md"));

    const manifest = await generatedManifest(root, manifestPath);
    assert.deepEqual(manifest.skipped, [
      symlinkEntry("link.md", join(root, "alpha.md"), false),
    ]);
    const verifyRun = await runCommand(["verify", manifestPath, root]);
    assert.equal(verifyRun.exitCode, EXIT_VERIFIED, verifyRun.error);
    assertOnlyHeading(verifyRun, new Map([["SKIPPED", ["SKIPPED link.md symlink"]]]));
    assert.match(verifyRun.out, /skipped=1 /u);
  });
});

// Test contract corrected because: generate no longer has a replacing form, so an existing
// destination is refused by every route and a second run writes a fresh path instead.
void test("generate refuses an existing destination and writes a fresh one instead", async () => {
  await withTemporaryDirectory(async (directory) => {
    const root = join(directory, "corpus");
    const manifestPath = join(directory, "manifest.json");
    await fixtureCorpus(root);
    await writeFile(manifestPath, "PRECIOUS EXISTING CONTENT\n", "utf8");

    const refusedRun = await runCommand(["generate", root, manifestPath]);
    assert.equal(refusedRun.exitCode, EXIT_UNREACHABLE);
    assert.match(
      refusedRun.error,
      /^UNREACHABLE manifest path already exists and generate never replaces one/mu,
    );
    assert.equal(await readFile(manifestPath, "utf8"), "PRECIOUS EXISTING CONTENT\n");

    const freshRun = await runCommand(["generate", root, join(directory, "second.json")]);
    assert.equal(freshRun.exitCode, EXIT_VERIFIED, freshRun.error);
    assert.equal(parseCorpusManifest(await readFile(join(directory, "second.json"), "utf8")).fileCount, 4);
    assert.equal(await readFile(manifestPath, "utf8"), "PRECIOUS EXISTING CONTENT\n");
  });
});

void test("generate refuses a manifest path inside the corpus root", async () => {
  await withTemporaryDirectory(async (directory) => {
    const root = join(directory, "corpus");
    await fixtureCorpus(root);
    const documentPath = join(root, "alpha.md");

    const run = await runCommand(["generate", root, documentPath]);
    assert.equal(run.exitCode, EXIT_UNREACHABLE);
    assert.match(run.error, /^UNREACHABLE manifest path resolves inside the corpus root/mu);
    assert.equal(await readFile(documentPath, "utf8"), "alpha body\n");

    const nestedRun = await runCommand(["generate", root, join(root, "nested", "m.json")]);
    assert.equal(nestedRun.exitCode, EXIT_UNREACHABLE);
    assert.match(nestedRun.error, /resolves inside the corpus root/u);

    const rootItselfRun = await runCommand(["generate", root, root]);
    assert.equal(rootItselfRun.exitCode, EXIT_UNREACHABLE);
    assert.match(rootItselfRun.error, /resolves inside the corpus root/u);
  });
});



void test("structural manifest faults are MALFORMED with the offending index", () => {
  const entry = entryForPath("a.md");
  const base = {
    version: MANIFEST_VERSION,
    generatedAt: "2026-09-12T00:00:00.000Z",
    root: "/root",
    fileCount: 2,
    skipped: [],
  };
  const faults: readonly Readonly<{ manifest: unknown; reason: RegExp }>[] = [
    { manifest: [], reason: /does not hold a JSON object/u },
    { manifest: { ...base, version: 7, files: [entry] }, reason: new RegExp(`declares version 7 and this verifier requires version ${MANIFEST_VERSION}`, "u") },
    { manifest: { ...base, files: [entry, entry] }, reason: /files entry 2 repeats a path/u },
    { manifest: { ...base, files: [] }, reason: /can verify nothing/u },
    { manifest: { ...base, files: [entry, { ...entry, sha256: "zz" }] }, reason: /files entry 2 has an invalid sha256/u },
    { manifest: { ...base, files: [{ ...entry, bytes: -1 }] }, reason: /files entry 1 has an invalid byte length/u },
    { manifest: { ...base, files: [{ bytes: 1, sha256: entry.sha256 }] }, reason: /files entry 1 has no string path/u },
    { manifest: { ...base, files: [7] }, reason: /files entry 1 is not an object/u },
    { manifest: { version: MANIFEST_VERSION, generatedAt: "x", root: "/r", fileCount: 1, files: [entry] }, reason: /missing a skipped array/u },
    { manifest: { ...base, files: [entry], skipped: [{ path: "l", kind: "wormhole" }] }, reason: /skipped entry 1 has an unrecognized kind/u },
    { manifest: { ...base, files: [entry], skipped: [symlinkEntry("../l", "/t", true)] }, reason: /skipped entry 1 has a relative path segment/u },
    { manifest: { ...base, files: [entry], skipped: [{ kind: "symlink" }] }, reason: /skipped entry 1 has no string path/u },
    { manifest: { ...base, files: [entry], skipped: [{ path: "l", kind: "symlink" }] }, reason: /skipped entry 1 has an invalid targetSha256/u },
    { manifest: { ...base, files: [entry], skipped: [{ path: "l", kind: "symlink", targetSha256: "zz", targetOutsideRoot: true }] }, reason: /skipped entry 1 has an invalid targetSha256/u },
    { manifest: { ...base, files: [entry], skipped: [{ path: "l", kind: "symlink", targetSha256: "A".repeat(64), targetOutsideRoot: true }] }, reason: /skipped entry 1 has an invalid targetSha256/u },
    { manifest: { ...base, files: [entry], skipped: [{ path: "l", kind: "symlink", targetSha256: "0".repeat(64), targetOutsideRoot: "yes" }] }, reason: /skipped entry 1 has a non-boolean targetOutsideRoot/u },
    { manifest: { ...base, files: [entry], skipped: [{ path: "s", kind: "socket", targetSha256: "0".repeat(64) }] }, reason: /carries symlink target fields on an entry that is not a symlink/u },
    { manifest: { ...base, files: [entry], skipped: [{ path: "s", kind: "socket", targetOutsideRoot: true }] }, reason: /carries symlink target fields on an entry that is not a symlink/u },
    { manifest: { ...base, files: [{ ...entry, targetSha256: "0".repeat(64) }] }, reason: /files entry 1 carries symlink target fields on an entry that is not a symlink/u },
    { manifest: { ...base, files: [{ ...entry, targetOutsideRoot: false }] }, reason: /files entry 1 carries symlink target fields on an entry that is not a symlink/u },
    { manifest: { ...base, files: [entry], skipped: [plainNonRegularEntry("a.md", "socket")] }, reason: /skipped entry 1 repeats a path/u },
    { manifest: { ...base, files: [entry], skipped: [symlinkEntry("l", "/t", true), symlinkEntry("l", "/t", true)] }, reason: /skipped entry 2 repeats a path/u },
  ];
  for (const fault of faults) {
    assert.throws(
      () => parseCorpusManifest(JSON.stringify(fault.manifest)),
      (thrown: unknown) =>
        thrown instanceof CorpusManifestMalformedError && fault.reason.test(thrown.message),
      `expected ${fault.reason.source}`,
    );
  }
});


void test("an unreadable root prints UNREACHABLE and exits 2, never 0", async () => {
  await withTemporaryDirectory(async (directory) => {
    const manifestPath = join(directory, "manifest.json");
    const generateRun = await runCommand(["generate", join(directory, "absent"), manifestPath]);
    assert.equal(generateRun.exitCode, EXIT_UNREACHABLE);
    assert.match(generateRun.error, /^UNREACHABLE corpus root is not readable/mu);

    const root = join(directory, "corpus");
    await fixtureCorpus(root);
    await generatedManifest(root, manifestPath);
    const verifyRun = await runCommand(["verify", manifestPath, join(directory, "absent")]);
    assert.equal(verifyRun.exitCode, EXIT_UNREACHABLE);
    assert.match(verifyRun.error, /^UNREACHABLE corpus root is not readable/mu);
  });
});

void test("a root that is a file, an empty root, and an unreadable manifest all exit 2", async () => {
  await withTemporaryDirectory(async (directory) => {
    const manifestPath = join(directory, "manifest.json");
    await writeFile(join(directory, "plain.md"), "body\n", "utf8");
    const fileRootRun = await runCommand(["generate", join(directory, "plain.md"), manifestPath]);
    assert.equal(fileRootRun.exitCode, EXIT_UNREACHABLE);
    assert.match(fileRootRun.error, /is not a directory/u);

    await mkdir(join(directory, "empty"), { recursive: true });
    const emptyRootRun = await runCommand(["generate", join(directory, "empty"), manifestPath]);
    assert.equal(emptyRootRun.exitCode, EXIT_UNREACHABLE);
    assert.match(emptyRootRun.error, /holds no regular files/u);

    const absentManifestRun = await runCommand(["verify", manifestPath, directory]);
    assert.equal(absentManifestRun.exitCode, EXIT_UNREACHABLE);
    assert.match(absentManifestRun.error, /manifest is not readable/u);
  });
});


// Test contract corrected because: recording the on-disk bytes verbatim would make a correct Linux
// checkout report a MISSING and ORPHAN pair for every accented name, since APFS returns the
// decomposed form it was given. NFC on record is the contract; the earlier test asserted a refusal.
void test("a decomposed on-disk name is recorded NFC and verifies clean", async () => {
  await withTemporaryDirectory(async (directory) => {
    const root = join(directory, "corpus");
    const manifestPath = join(directory, "manifest.json");
    await fixtureCorpus(root);
    await writeTreeFile(root, "cafe\u0301.md", "decomposed name\n");

    const walk = await walkCorpus(root);
    assert.ok(
      walk.entries.some((walkedEntry) => walkedEntry.path === "caf\u00e9.md"),
      `walk recorded ${JSON.stringify(walk.entries.map((walkedEntry) => walkedEntry.path))}`,
    );
    assert.ok(!walk.entries.some((walkedEntry) => walkedEntry.path === "cafe\u0301.md"));

    await generatedManifest(root, manifestPath);
    const verifyRun = await runCommand(["verify", manifestPath, root]);
    assert.equal(verifyRun.exitCode, EXIT_VERIFIED, verifyRun.out + verifyRun.error);
  });
});
