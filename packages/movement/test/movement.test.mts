import { paidConversationsPath } from "@cairn/connector/paid-conversations";
import { refusePaidMove } from "../src/paid-refusal.ts";
import { resolveConfigFilePath } from "@cairn/contract/config";
import { serializeConfig } from "@cairn/contract/config-writer";
import { buildInstallConfig } from "@cairn/contract/install-config";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fsPromises, {
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { dirname, join, posix, relative, resolve } from "node:path";
import {
  BUNDLE_RECEIPT_FILE_NAME,
  BUNDLE_MANIFEST_FILE_NAME,
  HISTORY_INDEX_FILE_NAME,
  PORTABLE_PROJECT_SLUG,
  TOMBSTONE_MARKER_KIND,
  TOMBSTONE_MARKER_FILE_SUFFIX,
  TOMBSTONE_JOURNAL_DIRECTORY_NAME,
  TOMBSTONE_JOURNAL_FILE_SUFFIX,
  TOMBSTONE_SUFFIX,
  BundleManifestMalformedError,
  BundleManifestMissingError,
  BundleVerificationError,
  CommitCleanupContentionError,
  CommitInProgressError,
  CommitInterruptedError,
  CommitRecoveryError,
  HEADLESS_RESUME_MAX_BYTES,
  MovementError,
  SessionAlreadyExistsError,
  SessionAlreadyTombstonedError,
  SourceRegistryError,
  TargetProjectCwdMissingError,
  TransferReceiptMismatchError,
  TransferReceiptMissingError,
  commitSession,
  createPathRewritePlan,
  createPortableImportPlan,
  exportSession,
  hashManifest,
  importSession,
  inverseRewrite,
  rewrite,
  rewriteBytes,
  slug,
  verify,
  type CommitOptions,
  type HashableFile,
} from "../src/index.ts";
import { acquireClaimMutex } from "../src/claim-mutex.ts";
import { waitForPromiseWithTimeout } from "./support/test-helpers.mts";

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function jsonStringValues(value: unknown): string[] {
  if (typeof value === "string") {
    return [value];
  }
  if (Array.isArray(value)) {
    return value.flatMap(jsonStringValues);
  }
  if (value !== null && typeof value === "object") {
    return Object.values(value).flatMap(jsonStringValues);
  }
  return [];
}

const executeFile = promisify(execFile);
const MODEL_NAME = "claude-sonnet-4-20250514";
const publishCrashHelperPath = fileURLToPath(new URL("./publish-crash-helper.mts", import.meta.url));

type ImportSessionResult = Awaited<ReturnType<typeof importSession>>;
type ImportSessionOutcome = PromiseSettledResult<ImportSessionResult>;

type ImportHoldOrSettlement =
  | { readonly kind: "held" }
  | { readonly kind: "settled"; readonly outcome: ImportSessionOutcome };

interface SessionFixture {
  readonly root: string;
  readonly sourceHome: string;
  readonly sourceProject: string;
  readonly targetHome: string;
  readonly targetProject: string;
  readonly sessionId: string;
}

async function pathExists(pathValue: string): Promise<boolean> {
  try {
    await readFile(pathValue);
    return true;
  } catch (error: unknown) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
      return false;
    }
    try {
      await readdir(pathValue);
      return true;
    } catch (directoryError: unknown) {
      if (
        typeof directoryError === "object" &&
        directoryError !== null &&
        "code" in directoryError &&
        directoryError.code === "ENOENT"
      ) {
        return false;
      }
      throw directoryError;
    }
  }
}

async function waitForImportHoldOrSettlement(
  holdSignal: Promise<void>,
  outcomePromise: Promise<ImportSessionOutcome>,
): Promise<ImportHoldOrSettlement> {
  return waitForPromiseWithTimeout(
    "first import hold or settlement",
    Promise.race([
      holdSignal.then(() => ({ kind: "held" } as const)),
      outcomePromise.then((outcome) => ({ kind: "settled", outcome } as const)),
    ]),
  );
}

async function writeFixtureSession(fixture: SessionFixture): Promise<void> {
  const sourceSlug = slug(fixture.sourceProject);
  const sourceProjectRoot = join(fixture.sourceHome, "projects", sourceSlug);
  const sourceSessionRoot = join(sourceProjectRoot, fixture.sessionId);
  const sourceHistoryRoot = join(fixture.sourceHome, "file-history", fixture.sessionId);
  await mkdir(join(sourceProjectRoot), { recursive: true });
  await mkdir(join(sourceSessionRoot, "subagents"), { recursive: true });
  await mkdir(join(sourceSessionRoot, "tool-results"), { recursive: true });
  await mkdir(join(sourceSessionRoot, "shell-snapshots"), { recursive: true });
  await mkdir(sourceHistoryRoot, { recursive: true });

  const transcriptLines: string[] = [];
  for (let referenceIndex = 0; referenceIndex < 60; referenceIndex += 1) {
    transcriptLines.push(
      JSON.stringify({
        type: "assistant",
        message: {
          model: MODEL_NAME,
          content: [
            {
              type: "text",
              text: [
                `reference ${referenceIndex}`,
                join(fixture.sourceHome, "file-history", fixture.sessionId, `entry-${referenceIndex}.json`),
                join(fixture.sourceProject, "src", `file-${referenceIndex}.ts`),
                join(sourceSessionRoot, "tool-results", `result-${referenceIndex}.txt`),
              ].join(" "),
            },
          ],
        },
      }),
    );
  }
  transcriptLines.push(JSON.stringify({ type: "tool_result", content: { model: "decoy-model" } }));
  await writeFile(
    join(sourceProjectRoot, `${fixture.sessionId}.jsonl`),
    `${transcriptLines.join("\n")}\n`,
    "utf8",
  );
  await writeFile(
    join(sourceSessionRoot, "subagents", "agent-one.jsonl"),
    JSON.stringify({ model: MODEL_NAME, path: join(fixture.sourceHome, "projects", sourceSlug) }),
    "utf8",
  );
  await writeFile(
    join(sourceSessionRoot, "subagents", "agent-two.jsonl"),
    JSON.stringify({ path: join(fixture.sourceProject, "README.md") }),
    "utf8",
  );
  await writeFile(
    join(sourceSessionRoot, "tool-results", "result.json"),
    JSON.stringify({ path: join(fixture.sourceHome, "file-history", fixture.sessionId) }),
    "utf8",
  );
  await writeFile(join(sourceSessionRoot, "shell-snapshots", "mac-only.json"), "do not copy", "utf8");
  await writeFile(join(sourceSessionRoot, "session-env.json"), "do not copy", "utf8");
  await writeFile(
    join(sourceHistoryRoot, "entry.json"),
    JSON.stringify({ path: join(fixture.sourceProject, "src", "entry.ts") }),
    "utf8",
  );
  await writeFile(
    join(fixture.sourceHome, HISTORY_INDEX_FILE_NAME),
    `${JSON.stringify({
      sessionId: fixture.sessionId,
      transcript: join(sourceProjectRoot, `${fixture.sessionId}.jsonl`),
      project: fixture.sourceProject,
      history: sourceHistoryRoot,
    })}\n`,
    "utf8",
  );
}

async function makeFixture(sessionId = "session-1391"): Promise<SessionFixture> {
  const root = await mkdtemp(join(tmpdir(), "cairn-movement-test-"));
  const fixture: SessionFixture = {
    root,
    sourceHome: join(root, "source-home", ".claude"),
    sourceProject: join(root, "source-project"),
    targetHome: join(root, "target-home", ".claude"),
    targetProject: join(root, "target-project"),
    sessionId,
  };
  await mkdir(fixture.sourceHome, { recursive: true });
  await mkdir(fixture.sourceProject, { recursive: true });
  await mkdir(fixture.targetHome, { recursive: true });
  await mkdir(fixture.targetProject, { recursive: true });
  await writeFixtureSession(fixture);
  return fixture;
}

async function withFixture(callback: (fixture: SessionFixture) => Promise<void>, sessionId?: string): Promise<void> {
  const fixture = await makeFixture(sessionId);
  try {
    await callback(fixture);
  } finally {
    await rm(fixture.root, { force: true, recursive: true });
  }
}

async function prepareImportedBundle(
  fixture: SessionFixture,
  bundleName: string,
): Promise<string> {
  const bundlePath = join(fixture.root, bundleName);
  await exportSession({
    sessionId: fixture.sessionId,
    claudeHome: fixture.sourceHome,
    projectCwd: fixture.sourceProject,
    out: bundlePath,
  });
  await importSession({
    bundle: bundlePath,
    claudeHome: fixture.targetHome,
    projectCwd: fixture.targetProject,
  });
  return bundlePath;
}

async function prepareImportedCommit(fixture: SessionFixture): Promise<CommitOptions> {
  return { bundle: await prepareImportedBundle(fixture, "commit-bundle"), claudeHome: fixture.sourceHome };
}

async function writeTwoRecordHistoryIndex(
  fixture: SessionFixture,
): Promise<{ readonly historyIndexPath: string; readonly unrelatedRecord: string }> {
  const sourceProjectRoot = join(fixture.sourceHome, "projects", slug(fixture.sourceProject));
  const sessionRecord = JSON.stringify({
    sessionId: fixture.sessionId,
    transcript: join(sourceProjectRoot, `${fixture.sessionId}.jsonl`),
    project: fixture.sourceProject,
    history: join(fixture.sourceHome, "file-history", fixture.sessionId),
  });
  const unrelatedRecord = JSON.stringify({
    sessionId: "unrelated-session",
    transcript: join(sourceProjectRoot, "unrelated-session.jsonl"),
    project: fixture.sourceProject,
    history: join(fixture.sourceHome, "file-history", "unrelated-session"),
  });
  const historyIndexPath = join(fixture.sourceHome, HISTORY_INDEX_FILE_NAME);
  await writeFile(historyIndexPath, `${sessionRecord}\n${unrelatedRecord}\n`, "utf8");
  return { historyIndexPath, unrelatedRecord };
}

function fixtureJournalPath(fixture: SessionFixture): string {
  return join(fixture.sourceHome, TOMBSTONE_JOURNAL_DIRECTORY_NAME, `${fixture.sessionId}${TOMBSTONE_JOURNAL_FILE_SUFFIX}`);
}

async function createInterruptedJournal(
  fixture: SessionFixture,
  bundlePath: string,
  interruptionPoint: number,
): Promise<string> {
  let completedStepCount = 0;
  await assert.rejects(
    () =>
      commitSession({
        bundle: bundlePath,
        claudeHome: fixture.sourceHome,
        afterCommitStep: (step) => {
          completedStepCount += 1;
          if (completedStepCount === interruptionPoint) {
            throw new CommitInterruptedError(step.id);
          }
        },
      }),
    (error: unknown) => error instanceof CommitInterruptedError,
  );
  return join(
    fixture.sourceHome,
    TOMBSTONE_JOURNAL_DIRECTORY_NAME,
    `${fixture.sessionId}${TOMBSTONE_JOURNAL_FILE_SUFFIX}`,
  );
}

async function assertSourceTombstoned(paths: readonly string[]): Promise<void> {
  for (const pathname of paths) {
    assert.equal(await pathExists(pathname), false);
    assert.ok(await pathExists(`${pathname}${TOMBSTONE_SUFFIX}`));
  }
}

async function readTree(rootPath: string, ignoredDirectory?: string): Promise<ReadonlyMap<string, Buffer>> {
  const files = new Map<string, Buffer>();
  const visitDirectory = async (directoryPath: string): Promise<void> => {
    const directoryEntries = await readdir(directoryPath, { withFileTypes: true });
    for (const directoryEntry of directoryEntries) {
      const filePath = join(directoryPath, directoryEntry.name);
      if (filePath === ignoredDirectory) continue;
      if (directoryEntry.isDirectory()) {
        await visitDirectory(filePath);
        continue;
      }
      files.set(relative(rootPath, filePath), await readFile(filePath));
    }
  };
  await visitDirectory(rootPath);
  return files;
}

async function listFiles(rootPath: string): Promise<readonly string[]> {
  const files: string[] = [];
  const visitDirectory = async (directoryPath: string): Promise<void> => {
    const directoryEntries = await readdir(directoryPath, { withFileTypes: true });
    for (const directoryEntry of directoryEntries) {
      const filePath = join(directoryPath, directoryEntry.name);
      if (directoryEntry.isDirectory()) {
        await visitDirectory(filePath);
      } else {
        files.push(filePath);
      }
    }
  };
  await visitDirectory(rootPath);
  return files.sort((leftPath, rightPath) => leftPath.localeCompare(rightPath, "en"));
}

function expectedClaimMutexDatabasePath(claudeHome: string, claimedPath: string): string {
  const pathDigest = createHash("sha256").update(relative(claudeHome, claimedPath)).digest("hex");
  return join(claudeHome, ".cairn-claim-locks", `claim-mutex-${pathDigest}.sqlite`);
}

async function assertSourceTreeUnchangedExceptClaimMutexDatabase(
  fixture: SessionFixture,
  sourceBefore: ReadonlyMap<string, Buffer>,
): Promise<void> {
  const { sourceHome } = fixture;
  const journalPath = fixtureJournalPath(fixture);
  const databasePath = expectedClaimMutexDatabasePath(sourceHome, `${journalPath}.lock`);
  const sourceAfter = new Map(await readTree(sourceHome));
  assert.equal(await pathExists(databasePath), true);
  sourceAfter.delete(relative(sourceHome, databasePath));
  assert.deepEqual(sourceAfter, sourceBefore);
}

function sessionTargetPaths(fixture: SessionFixture): readonly string[] {
  const targetProjectRoot = join(fixture.targetHome, "projects", slug(fixture.targetProject));
  return [
    join(targetProjectRoot, `${fixture.sessionId}.jsonl`),
    join(targetProjectRoot, fixture.sessionId),
    join(fixture.targetHome, "file-history", fixture.sessionId),
  ];
}

async function assertTargetHasNoSession(fixture: SessionFixture): Promise<void> {
  for (const targetPath of sessionTargetPaths(fixture)) {
    assert.equal(await pathExists(targetPath), false, `target path remains: ${targetPath}`);
  }
}

void test("slug follows Claude project directory names and path rewriting is invertible", () => {
  const knownCairnProject = join("/", "fixture", "operator", "Developer", "cairn");
  const expectedCairnProjectSlug = process.platform === "win32"
    ? `${process.cwd().slice(0, 1)}--fixture-operator-Developer-cairn`
    : "-fixture-operator-Developer-cairn";
  assert.equal(slug(knownCairnProject), expectedCairnProjectSlug);
  const sourceClaudeHome = resolve("/source/.claude");
  const sourceProjectCwd = resolve("/source/project");
  const targetClaudeHome = resolve("/target/.claude");
  const targetProjectCwd = resolve("/target/project");
  const rewritePlan = createPathRewritePlan({
    sourceClaudeHome,
    sourceProjectCwd,
    targetClaudeHome,
    targetProjectCwd,
  });
  const sourceProjectPath = join(
    sourceClaudeHome,
    "projects",
    slug(sourceProjectCwd),
    "session-1391",
    "tool-results",
    "result.json",
  );
  const targetProjectPath = join(
    targetClaudeHome,
    "projects",
    slug(targetProjectCwd),
    "session-1391",
    "tool-results",
    "result.json",
  );
  const sourceFilePath = join(sourceProjectCwd, "src", "index.ts");
  const targetFilePath = join(targetProjectCwd, "src", "index.ts");
  const originalText = [
    "joined path:",
    sourceProjectPath,
    "project path:",
    sourceFilePath,
  ].join(" ");
  const rewrittenText = rewrite(originalText, rewritePlan);
  assert.match(rewrittenText, new RegExp(escapeRegExp(targetProjectPath), "u"));
  assert.match(rewrittenText, new RegExp(escapeRegExp(targetFilePath), "u"));
  assert.equal(inverseRewrite(rewrittenText, rewritePlan), originalText);
  assert.equal(
    rewrite(`${sourceProjectCwd}or stays unchanged`, rewritePlan),
    `${sourceProjectCwd}or stays unchanged`,
  );

  const sourceWirePath = posix.join("/source/.claude", "file-history", "session-1391", "entry.json");
  const targetWirePath = posix.join("/target/.claude", "file-history", "session-1391", "entry.json");
  const sourceWireText = `escaped path: ${sourceWirePath.replaceAll("/", "\\/")}`;
  const targetWireText = `escaped path: ${targetWirePath.replaceAll("/", "\\/")}`;
  const wireRewritePlan = [{from: "/source/.claude", to: "/target/.claude"}];
  const rewrittenWireText = rewrite(sourceWireText, wireRewritePlan);
  assert.match(rewrittenWireText, new RegExp(escapeRegExp(targetWireText), "u"));
  assert.equal(inverseRewrite(rewrittenWireText, wireRewritePlan), sourceWireText);
});

void test("hashManifest hashes rewritten bytes and verify reports clean and corrupt states", () => {
  const rewritePlan = [{ from: "/source", to: "/target" }] as const;
  const files: readonly HashableFile[] = [
    { path: "projects/session.jsonl", content: "/source/project\n" },
    { path: "file-history/entry.json", content: "unchanged" },
  ];
  const manifest = hashManifest(files, rewritePlan);
  assert.equal(manifest.length, 2);
  const projectManifestFile = manifest.find((manifestFile) => manifestFile.path === "projects/session.jsonl");
  assert.ok(projectManifestFile !== undefined);
  assert.equal(projectManifestFile.bytes, Buffer.byteLength("/target/project\n"));
  assert.equal(verify(files, manifest, rewritePlan).ok, true);
  const firstFile = files[0];
  const secondFile = files[1];
  assert.ok(firstFile !== undefined);
  assert.ok(secondFile !== undefined);
  const corruptFiles: readonly HashableFile[] = [
    { path: firstFile.path, content: "/source/projecT\n" },
    secondFile,
  ];
  const verification = verify(corruptFiles, manifest, rewritePlan);
  assert.equal(verification.ok, false);
  assert.equal(verification.mismatches.find((mismatch) => mismatch.path === "projects/session.jsonl")?.kind, "hash");
});

void test("verify reports missing, byte-length, unexpected, and invalid-input mismatches", () => {
  const rewritePlan = [{ from: "/source", to: "/target" }] as const;
  const expectedFiles: readonly HashableFile[] = [
    { path: "projects/session.jsonl", content: "/source/project\n" },
    { path: "file-history/entry.json", content: "unchanged" },
  ];
  const expectedManifest = hashManifest(expectedFiles, rewritePlan);
  const firstFile = expectedFiles[0];
  const secondFile = expectedFiles[1];
  assert.ok(firstFile !== undefined);
  assert.ok(secondFile !== undefined);

  const missingFileVerification = verify([firstFile], expectedManifest, rewritePlan);
  assert.equal(missingFileVerification.ok, false);
  assert.equal(missingFileVerification.mismatches[0]?.kind, "missing");
  assert.equal(missingFileVerification.mismatches[0]?.path, secondFile.path);

  const byteLengthVerification = verify(
    [
      firstFile,
      { path: secondFile.path, content: "changed length" },
    ],
    expectedManifest,
    rewritePlan,
  );
  assert.equal(byteLengthVerification.ok, false);
  assert.equal(
    byteLengthVerification.mismatches.find((mismatch) => mismatch.kind === "bytes")?.path,
    secondFile.path,
  );

  const unexpectedFileVerification = verify(
    [...expectedFiles, { path: "extra.json", content: "extra" }],
    expectedManifest,
    rewritePlan,
  );
  assert.equal(unexpectedFileVerification.ok, false);
  assert.equal(unexpectedFileVerification.mismatches.at(-1)?.kind, "unexpected");
  assert.equal(unexpectedFileVerification.mismatches.at(-1)?.path, "extra.json");

  const invalidInputVerification = verify(
    [
      { path: "duplicate.json", content: "first" },
      { path: "duplicate.json", content: "second" },
    ],
    expectedManifest,
    rewritePlan,
  );
  assert.equal(invalidInputVerification.ok, false);
  assert.equal(invalidInputVerification.filesChecked, 0);
  assert.equal(invalidInputVerification.mismatches[0]?.path, "<manifest>");
  assert.equal(invalidInputVerification.mismatches[0]?.kind, "hash");
  assert.match(invalidInputVerification.mismatches[0]?.actual ?? "", /duplicate bundle file path/u);
});

void test("exports and imports a clean session with assistant model stamp and excluded machine state", async () => {
  await withFixture(async (fixture) => {
    const bundlePath = join(fixture.root, "bundle");
    const sourceBefore = await readTree(fixture.sourceHome);
    const exportResult = await exportSession({
      sessionId: fixture.sessionId,
      claudeHome: fixture.sourceHome,
      projectCwd: fixture.sourceProject,
      out: bundlePath,
    });
    assert.ok(exportResult.rewriteCount >= 180);
    assert.equal(exportResult.manifest.model, MODEL_NAME);
    assert.deepEqual(exportResult.manifest.excludedPaths, [
      `projects/${slug(fixture.sourceProject)}/${fixture.sessionId}/session-env.json`,
      `projects/${slug(fixture.sourceProject)}/${fixture.sessionId}/shell-snapshots`,
    ]);
    const importResult = await importSession({
      bundle: bundlePath,
      claudeHome: fixture.targetHome,
      projectCwd: fixture.targetProject,
    });
    assert.equal(importResult.manifest.sessionId, fixture.sessionId);
    assert.equal(importResult.manifest.model, MODEL_NAME);
    assert.equal(importResult.headlessResumeExpected, true);
    assert.equal(importResult.resumeCommand, `claude --resume ${fixture.sessionId} --model ${MODEL_NAME}`);
    assert.equal(importResult.rewriteCount, exportResult.rewriteCount);
    assert.equal(importResult.filesChecked, exportResult.manifest.files.length);
    const targetTranscriptPath = join(
      fixture.targetHome,
      "projects",
      slug(fixture.targetProject),
      `${fixture.sessionId}.jsonl`,
    );
    const targetTranscript = await readFile(targetTranscriptPath, "utf8");
    const targetTranscriptStringValues = targetTranscript
      .split(/\r?\n/u)
      .filter((line) => line.length > 0)
      .flatMap((line) => jsonStringValues(JSON.parse(line) as unknown));
    assert.equal(
      targetTranscriptStringValues.some((value) => value.includes(fixture.sourceHome)),
      false,
    );
    assert.equal(
      targetTranscriptStringValues.some((value) => value.includes(fixture.sourceProject)),
      false,
    );
    assert.equal(
      targetTranscriptStringValues.some((value) => value.includes(fixture.targetHome)),
      true,
    );
    assert.equal(
      targetTranscriptStringValues.some((value) => value.includes(fixture.targetProject)),
      true,
    );
    assert.deepEqual(await readTree(fixture.sourceHome), sourceBefore);
  });
});

void test("commit refuses without a transfer receipt and leaves the source untouched", async () => {
  await withFixture(async (fixture) => {
    const bundlePath = join(fixture.root, "missing-receipt-bundle");
    await exportSession({
      sessionId: fixture.sessionId,
      claudeHome: fixture.sourceHome,
      projectCwd: fixture.sourceProject,
      out: bundlePath,
    });
    const sourceBefore = await readTree(fixture.sourceHome);

    await assert.rejects(
      () => commitSession({ bundle: bundlePath, claudeHome: fixture.sourceHome }),
      (error: unknown) => error instanceof TransferReceiptMissingError,
    );
    assert.deepEqual(await readTree(fixture.sourceHome), sourceBefore);
    assert.equal(
      await pathExists(
        join(
          fixture.sourceHome,
          "projects",
          slug(fixture.sourceProject),
          `${fixture.sessionId}.jsonl${TOMBSTONE_SUFFIX}`,
        ),
      ),
      false,
    );
  });
});

void test("commit refuses a receipt whose verification digest differs from the manifest", async () => {
  await withFixture(async (fixture) => {
    const bundlePath = await prepareImportedBundle(fixture, "mismatched-receipt-bundle");
    const receiptPath = join(bundlePath, BUNDLE_RECEIPT_FILE_NAME);
    const receipt = JSON.parse(await readFile(receiptPath, "utf8")) as Record<string, unknown>;
    receipt.verificationDigest = "f".repeat(64);
    await writeFile(receiptPath, `${JSON.stringify(receipt)}\n`, "utf8");
    const sourceBefore = await readTree(fixture.sourceHome);

    await assert.rejects(
      () => commitSession({ bundle: bundlePath, claudeHome: fixture.sourceHome }),
      (error: unknown) => error instanceof TransferReceiptMismatchError,
    );
    assert.deepEqual(await readTree(fixture.sourceHome), sourceBefore);
  });
});

void test("commit renames every source location, writes one marker, and repoints history", async () => {
  await withFixture(async (fixture) => {
    const bundlePath = join(fixture.root, "commit-bundle");
    await exportSession({
      sessionId: fixture.sessionId,
      claudeHome: fixture.sourceHome,
      projectCwd: fixture.sourceProject,
      out: bundlePath,
    });
    const importResult = await importSession({
      bundle: bundlePath,
      claudeHome: fixture.targetHome,
      projectCwd: fixture.targetProject,
    });
    const sourceProjectRoot = join(fixture.sourceHome, "projects", slug(fixture.sourceProject));
    const sourceTranscriptPath = join(sourceProjectRoot, `${fixture.sessionId}.jsonl`);
    const sourceSessionPath = join(sourceProjectRoot, fixture.sessionId);
    const sourceHistoryPath = join(fixture.sourceHome, "file-history", fixture.sessionId);
    const historyIndexPath = join(fixture.sourceHome, HISTORY_INDEX_FILE_NAME);
    const originalTranscript = await readFile(sourceTranscriptPath);

    const commitResult = await commitSession({
      bundle: bundlePath,
      claudeHome: fixture.sourceHome,
    });
    assert.deepEqual(commitResult.tombstonedPaths, [
      sourceTranscriptPath,
      sourceSessionPath,
      sourceHistoryPath,
    ]);
    assert.deepEqual(commitResult.repointedRegistryPaths, [historyIndexPath]);
    await assertSourceTombstoned(commitResult.tombstonedPaths);
    assert.deepEqual(
      await readFile(`${sourceTranscriptPath}${TOMBSTONE_SUFFIX}`),
      originalTranscript,
    );
    const markerPath = join(
      sourceProjectRoot,
      `${fixture.sessionId}${TOMBSTONE_MARKER_FILE_SUFFIX}`,
    );
    assert.equal(await pathExists(markerPath), true);
    const marker = JSON.parse(await readFile(markerPath, "utf8")) as Record<string, unknown>;
    assert.equal(marker.kind, TOMBSTONE_MARKER_KIND);
    assert.equal(marker.sessionId, fixture.sessionId);
    assert.equal(marker.targetClaudeHome, fixture.targetHome);
    assert.equal(marker.targetProjectCwd, fixture.targetProject);
    assert.equal(marker.resumeCommand, importResult.receipt.resumeCommand);
    assert.equal(marker.verificationDigest, importResult.receipt.verificationDigest);
    assert.equal(marker.timestamp, importResult.receipt.timestamp);
    const repointedHistory = await readFile(historyIndexPath, "utf8");
    const repointedHistoryStringValues = jsonStringValues(JSON.parse(repointedHistory) as unknown);
    assert.equal(
      repointedHistoryStringValues.some((value) => value.includes(fixture.targetHome)),
      true,
    );
    assert.equal(
      repointedHistoryStringValues.some((value) => value.includes(fixture.targetProject)),
      true,
    );
    assert.equal(
      repointedHistoryStringValues.some((value) => value.includes(fixture.sourceHome)),
      false,
    );
    assert.equal(
      repointedHistoryStringValues.some((value) => value.includes(fixture.sourceProject)),
      false,
    );
  });
});

void test("registry repointing changes only the matching session record", async () => {
  await withFixture(async (fixture) => {
    const bundlePath = join(fixture.root, "scoped-registry-bundle");
    await exportSession({
      sessionId: fixture.sessionId,
      claudeHome: fixture.sourceHome,
      projectCwd: fixture.sourceProject,
      out: bundlePath,
    });
    await importSession({
      bundle: bundlePath,
      claudeHome: fixture.targetHome,
      projectCwd: fixture.targetProject,
    });
    const sourceProjectRoot = join(fixture.sourceHome, "projects", slug(fixture.sourceProject));
    const unrelatedRecord = JSON.stringify({
      sessionId: "other-session",
      transcript: join(sourceProjectRoot, "other-session.jsonl"),
      project: fixture.sourceProject,
      history: join(fixture.sourceHome, "file-history", "other-session"),
    });
    const movedRecord = JSON.stringify({
      sessionId: fixture.sessionId,
      transcript: join(sourceProjectRoot, `${fixture.sessionId}.jsonl`),
      project: fixture.sourceProject,
      history: join(fixture.sourceHome, "file-history", fixture.sessionId),
    });
    const historyIndexPath = join(fixture.sourceHome, HISTORY_INDEX_FILE_NAME);
    await writeFile(historyIndexPath, `${unrelatedRecord}\n${movedRecord}\n`, "utf8");

    await commitSession({ bundle: bundlePath, claudeHome: fixture.sourceHome });

    const repointedLines = (await readFile(historyIndexPath, "utf8")).split("\n");
    assert.equal(repointedLines[0], unrelatedRecord);
    assert.ok(repointedLines[1] !== undefined);
    const repointedRecordStringValues = jsonStringValues(
      JSON.parse(repointedLines[1] ?? "{}") as unknown,
    );
    assert.equal(
      repointedRecordStringValues.some((value) => value.includes(fixture.targetHome)),
      true,
    );
    assert.equal(
      repointedRecordStringValues.some((value) => value.includes(fixture.targetProject)),
      true,
    );
    assert.equal(
      repointedRecordStringValues.some((value) => value.includes(fixture.sourceHome)),
      false,
    );
  });
});

void test("multi-session recovery inverts only the matching registry record", async () => {
  await withFixture(async (fixture) => {
    const bundlePath = await prepareImportedBundle(fixture, "multi-session-recovery-bundle");
    const { historyIndexPath, unrelatedRecord } = await writeTwoRecordHistoryIndex(fixture);
    await createInterruptedJournal(fixture, bundlePath, 5);

    await commitSession({ bundle: bundlePath, claudeHome: fixture.sourceHome });

    const registryLines = (await readFile(historyIndexPath, "utf8")).split("\n");
    assert.equal(registryLines[1], unrelatedRecord);
    assert.ok(registryLines[0] !== undefined);
    const recoveredRecordStringValues = jsonStringValues(
      JSON.parse(registryLines[0] ?? "{}") as unknown,
    );
    assert.equal(
      recoveredRecordStringValues.some((value) => value.includes(fixture.targetHome)),
      true,
    );
  });
});

void test("registry absence, malformed lines, zero matches, and missing locations are typed refusals", async () => {
  const scenarios = ["absent", "malformed", "zero-match", "missing-location"] as const;
  for (const scenario of scenarios) {
    await withFixture(async (fixture) => {
      const options = await prepareImportedCommit(fixture);
      const historyIndexPath = join(fixture.sourceHome, HISTORY_INDEX_FILE_NAME);
      if (scenario === "absent") {
        await rm(historyIndexPath, { force: true });
      } else if (scenario === "malformed") {
        await writeFile(historyIndexPath, "not-json\n", "utf8");
      } else if (scenario === "missing-location") {
        await writeFile(historyIndexPath, `${JSON.stringify({ sessionId: fixture.sessionId })}\n`, "utf8");
      } else {
        await writeFile(
          historyIndexPath,
          `${JSON.stringify({ sessionId: "other-session", path: "unrelated" })}\n`,
          "utf8",
        );
      }
      const sourceBefore = await readTree(fixture.sourceHome);
      await assert.rejects(
        () => commitSession(options),
        (error: unknown) => error instanceof SourceRegistryError,
      );
      await assertSourceTreeUnchangedExceptClaimMutexDatabase(fixture, sourceBefore);
    });
  }
});

void test("commit resumes from its journal after an interruption at every step", async (context) => {
  for (const [interruptionPoint, partial] of [[1], [2], [3], [4], [5], [4, true]] as const) {
    await withFixture(async (fixture) => {
      const options = await prepareImportedCommit(fixture);
      const journalPath = fixtureJournalPath(fixture);
      if (partial) {
        await rm(join(fixture.sourceHome, "file-history", fixture.sessionId), { recursive: true });
        const filesystemRename = rename;
        context.mock.method(fsPromises, "rename", async (source: string, destination: string) => {
          if (dirname(destination) === dirname(journalPath)) {
            throw Object.assign(new Error("Windows refuses to replace the open journal"), { code: "EPERM" });
          }
          await filesystemRename(source, destination);
        });
        syncBuiltinESMExports();
        context.after(() => { context.mock.restoreAll(); syncBuiltinESMExports(); });
      }
      if (interruptionPoint === 2) {
        await mkdir(dirname(journalPath), { recursive: true });
        const orphan = { state: "complete", completedStepIds: ["rename-0", "rename-1", "rename-2", "marker", "registry-0"] };
        await writeFile(join(dirname(journalPath), `.progress-${"a".repeat(32)}-99`), JSON.stringify(orphan));
      }
      await createInterruptedJournal(fixture, options.bundle, interruptionPoint);
      const plan = JSON.parse(await readFile(journalPath, "utf8")) as Record<string, unknown>;
      if (interruptionPoint === 4 && !partial) {
        assert.ok(typeof plan.markerPath === "string" && await pathExists(plan.markerPath));
        const [registry] = plan.registryRewrites as [{ originalContent: string }];
        assert.deepEqual(await readFile(join(fixture.sourceHome, HISTORY_INDEX_FILE_NAME)), Buffer.from(registry.originalContent, "base64"));
      }
      assert.ok(typeof plan.journalId === "string");
      const checkpointPath = join(dirname(journalPath), `.progress-${plan.journalId}-${interruptionPoint}`);
      const progress = JSON.parse(await readFile(checkpointPath, "utf8")) as { state: string; completedStepIds: string[] };
      assert.equal(progress.completedStepIds.length, interruptionPoint);
      if (interruptionPoint === 1) {
        const claimPath = `${journalPath}.lock`;
        const deadClaim = JSON.stringify({ pid: 999999, token: "stale-token" });
        await writeFile(claimPath, deadClaim);
        for (const [file, content, message] of [
          [journalPath, "", /invalid JSON/u],
          [journalPath, JSON.stringify({ ...plan, journalId: "invalid" }), /journal id is invalid/u],
          [checkpointPath, "{", /invalid JSON/u],
        ] as const) {
          const original = await readFile(file);
          await writeFile(file, content);
          await assert.rejects(commitSession(options), { name: "CommitRecoveryError", message });
          assert.equal(await readFile(file, "utf8"), content);
          await writeFile(file, original);
        }
        assert.equal(await readFile(claimPath, "utf8"), deadClaim);
      }
      if (interruptionPoint === 1 || interruptionPoint === 5) {
        delete plan.journalId;
        const legacy = JSON.stringify({ ...plan, ...progress, version: 1, state: interruptionPoint === 5 ? "complete" : "in-progress" });
        await writeFile(journalPath, legacy);
        await rm(checkpointPath);
        if (interruptionPoint === 5) {
          await writeFile(`${journalPath}.lock`, JSON.stringify({ pid: 999999, token: "completed" }));
          await assert.rejects(commitSession(options), SessionAlreadyTombstonedError);
          assert.equal(await pathExists(`${journalPath}.lock`), false);
          return;
        }
        await assert.rejects(commitSession({ ...options, afterCommitStep: () => { throw new Error("undo legacy"); } }), /undo legacy/u);
        const digest = createHash("sha256").update(legacy).digest("hex");
        assert.deepEqual(JSON.parse(await readFile(join(dirname(journalPath), `.progress-${digest}-1`), "utf8")),
          { state: "in-progress", completedStepIds: [] });
        assert.equal(await readFile(journalPath, "utf8"), legacy);
      }
      const resumedCommit = await commitSession(options);
      assert.equal(resumedCommit.tombstonedPaths.length, partial ? 2 : 3);
      assert.equal(await pathExists(resumedCommit.markerPath), true);
      await assertSourceTombstoned(resumedCommit.tombstonedPaths);
      await assert.rejects(commitSession(options), SessionAlreadyTombstonedError);
    }, interruptionPoint === 1 ? "a".repeat(160) : undefined);
  }
});

function isFixtureCheckpoint(pathValue: string, journalPath: string): boolean {
  return pathValue.startsWith(join(dirname(journalPath), ".progress-"));
}

void test("concurrent commits claim one journal and preserve a whole source state", async (context) => {
  for (const release of ["settled", "permanent", "missing database"]) await withFixture(async (fixture) => {
    const options = await prepareImportedCommit(fixture);
    const journalPath = fixtureJournalPath(fixture);
    const database = expectedClaimMutexDatabasePath(fixture.sourceHome, `${journalPath}.lock`);
    const takeGuard = () => acquireClaimMutex(database, () => new Error("guard held"), undefined, "try");
    let retry: (() => Promise<void>) | undefined;
    const stepRetry = async () => {
      const pending = retry;
      assert.ok(pending);
      retry = undefined;
      await pending();
    };
    const busy = () => assert.rejects(waitForPromiseWithTimeout("contender", commitSession(options)), CommitInProgressError);
    const transcript = join(fixture.sourceHome, "projects", slug(fixture.sourceProject), `${fixture.sessionId}.jsonl`);
    const statPath = fsPromises.lstat;
    let inventoried = false;
    context.mock.method(fsPromises, "lstat", async (pathValue: string) => {
      if (pathValue === transcript && !inventoried) {
        inventoried = !(await pathExists(journalPath));
        await busy();
      }
      return statPath(pathValue);
    });
    syncBuiltinESMExports();
    context.after(() => { context.mock.restoreAll(); syncBuiltinESMExports(); });
    let held: Awaited<ReturnType<typeof acquireClaimMutex>> | undefined;
    try {
      const interrupted = commitSession({ ...options,
        scheduleClaimReleaseRetry: (run) => { retry = run; },
        renameSourcePath: async (source, target) => {
          if (source === transcript) {
            assert.ok(await pathExists(journalPath));
            await busy();
          }
          await rename(source, target);
        },
        afterCommitStep: async (step) => {
          await busy();
          if (step.kind !== "registry") return;
          held = await takeGuard();
          throw new CommitInterruptedError(step.id);
        },
      });
      await assert.rejects(waitForPromiseWithTimeout("relinquishing claim", interrupted),
        { name: "CommitInterruptedError", message: /journal cleanup deferred/u });
      await stepRetry();
    } finally {
      await held?.release();
    }
    if (release === "missing database") await rm(database);
    const refusal = release === "permanent" && context.mock.method(fsPromises, "unlink", () =>
      Promise.reject(Object.assign(new Error("unlink refused"), { code: "EPERM" })));
    syncBuiltinESMExports();
    await stepRetry();
    if (refusal) refusal.mock.restore();
    assert.equal(retry, undefined);
    assert.equal(await pathExists(release === "missing database" ? database : `${journalPath}.lock`), release === "permanent");
    const read = readFile;
    let observed = false;
    context.mock.method(fsPromises, "readFile", async (pathValue: string, encoding?: BufferEncoding) => {
      if (!observed && isFixtureCheckpoint(pathValue, journalPath)) {
        observed = true;
        await assert.rejects(takeGuard().then((lease) => lease.release()), /guard held/u);
        await busy();
      }
      return encoding === undefined ? read(pathValue) : read(pathValue, encoding);
    });
    syncBuiltinESMExports();
    await assertSourceTombstoned((await commitSession(options)).tombstonedPaths);
    assert.ok(inventoried && observed);
  });
});

void test("reclaims stale and malformed journal claims before committing", async () => {
  for (const [claimName, claimContent] of [
    ["dead owner", JSON.stringify({ pid: 999999, token: "stale-token", padding: "x".repeat(1_000_000) })],
    ["non-json", "not-json"],
  ] as const) {
    await withFixture(async (fixture) => {
      const bundlePath = await prepareImportedBundle(fixture, `${claimName}-claim-bundle`);
      const journalDirectory = join(fixture.sourceHome, TOMBSTONE_JOURNAL_DIRECTORY_NAME);
      const journalPath = join(journalDirectory, `${fixture.sessionId}${TOMBSTONE_JOURNAL_FILE_SUFFIX}`);
      const claimPath = `${journalPath}.lock`;
      await mkdir(journalDirectory, { recursive: true });
      await writeFile(claimPath, claimContent, "utf8");

      await commitSession({ bundle: bundlePath, claudeHome: fixture.sourceHome });

      assert.equal(await pathExists(claimPath), false);
      const sourceTranscriptPath = join(
        fixture.sourceHome, "projects", slug(fixture.sourceProject), `${fixture.sessionId}.jsonl`,
      );
      assert.equal(await pathExists(sourceTranscriptPath), false);
      assert.equal(await pathExists(`${sourceTranscriptPath}${TOMBSTONE_SUFFIX}`), true);
    });
  }
});

void test("commit recovery refuses inconsistent source rename state", async () => {
  for (const state of ["both present", "neither present", "completed rename missing"] as const) {
    await withFixture(async (fixture) => {
      const bundlePath = await prepareImportedBundle(fixture, `${state}-bundle`);
      const journalPath = await createInterruptedJournal(fixture, bundlePath, 1);
      const transcriptPath = join(
        fixture.sourceHome, "projects", slug(fixture.sourceProject), `${fixture.sessionId}.jsonl`,
      );
      if (state !== "both present") {
        await rm(`${transcriptPath}${TOMBSTONE_SUFFIX}`, { force: true });
      }
      if (state !== "neither present") {
        await writeFile(transcriptPath, "competing transcript", "utf8");
      }
      const sourceBefore = await readTree(fixture.sourceHome, dirname(journalPath));

      await assert.rejects(
        () => commitSession({ bundle: bundlePath, claudeHome: fixture.sourceHome }),
        (error: unknown) => error instanceof CommitRecoveryError,
      );
      const sourceAfter = await readTree(fixture.sourceHome, dirname(journalPath));
      assert.deepEqual(sourceAfter, sourceBefore);
      assert.equal(await pathExists(journalPath), state !== "completed rename missing");
    });
  }
});

void test("rollback restores the registry and retires superseded checkpoints", async (context) => {
  await withFixture(async (fixture) => {
    const options = await prepareImportedCommit(fixture);
    const registryPath = join(fixture.sourceHome, HISTORY_INDEX_FILE_NAME);
    const originalRegistryContent = await readFile(registryPath);
    const journalPath = fixtureJournalPath(fixture);
    const claimPath = `${journalPath}.lock`;
    const terminal = { name: "SessionAlreadyTombstonedError", claimReleaseDeferred: true };
    const cleanupRefusal = Object.assign(new Error("journal file is open"), { code: "EPERM" });
    const checkpointCount = async () => (await readdir(dirname(journalPath))).filter((name) => /^\.progress-[a-f0-9]+-\d+$/u.test(name)).length;
    const remove = rm;
    let held = 2;
    let deferRelease = false;
    context.mock.method(fsPromises, "rm", async (file: string, flags?: Parameters<typeof rm>[1]) => {
      if (deferRelease && file.startsWith(`${claimPath}.cairn-move-`)) throw cleanupRefusal;
      if (isFixtureCheckpoint(file, journalPath)) {
        if (Number(file.split("-").at(-1)) <= held) throw cleanupRefusal;
        if (deferRelease && file.includes(".cairn-move-") && (await readFile(file, "utf8")).includes('"state":"complete"')) {
          await assert.rejects(commitSession(options), terminal);
          throw cleanupRefusal;
        }
      }
      await remove(file, flags);
    });
    syncBuiltinESMExports();
    context.after(() => { context.mock.restoreAll(); syncBuiltinESMExports(); });
    await createInterruptedJournal(fixture, options.bundle, 3);
    const failAndUndo: CommitOptions = {
      ...options,
      renameSourcePath: async (source, target) => {
        if (source.endsWith(`.jsonl${TOMBSTONE_SUFFIX}`)) {
          await assert.rejects(commitSession(options), CommitInProgressError);
          throw new Error("rollback rename refused");
        }
        await rename(source, target);
      },
      afterCommitStep: (step) => {
        if (step.kind === "registry") throw new Error("injected post-registry failure");
      },
    };
    for (const [heldCount, attempts] of [[2, 1], [1, 5]] as const) {
      held = heldCount;
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        await assert.rejects(commitSession(failAndUndo), /injected post-registry failure; rollback failed: .*rollback rename refused.*journal cleanup deferred/u);
        assert.deepEqual(await readFile(registryPath), originalRegistryContent);
        assert.equal(await checkpointCount(), heldCount + 1);
      }
      if (heldCount === 2) {
        const before = await readTree(fixture.sourceHome);
        await assert.rejects(commitSession(options), (error: unknown) =>
          error instanceof CommitCleanupContentionError && /-1, .*?-2/u.test(error.message));
        assert.deepEqual(await readTree(fixture.sourceHome), before);
      }
    }
    deferRelease = true;
    let database: DatabaseSync | undefined;
    try {
      const result = await commitSession({ ...options, afterCommitStep: (step) => {
        if (step.kind !== "registry") return;
        database = new DatabaseSync(expectedClaimMutexDatabasePath(fixture.sourceHome, claimPath));
        database.exec("BEGIN IMMEDIATE");
      } });
      assert.ok(await pathExists(result.markerPath));
      assert.equal(result.claimReleaseDeferred, true);
      assert.equal(result.journalCleanupFailures.filter((message) => message.includes(".cairn-move-") && message.includes(cleanupRefusal.message)).length, 2);
      await writeFile(registryPath, `${JSON.stringify({ sessionId: "unrelated" })}\n`, { flag: "a" });
      assert.ok(await pathExists(claimPath));
      await assert.rejects(commitSession(options), terminal);
    } finally {
      database?.close();
    }
    await assert.rejects(commitSession(options), { ...terminal, claimReleaseDeferred: false });
    assert.equal(await pathExists(claimPath), false);
    await assert.rejects(commitSession(options), SessionAlreadyTombstonedError);
    assert.equal(await checkpointCount(), 2);
  });
});

void test("commit write and rename failures restore the source tree", async () => {
  for (const failure of ["marker write", "registry write", "source rename"] as const) {
    await withFixture(async (fixture) => {
      const options = await prepareImportedCommit(fixture);
      const sourceBefore = await readTree(fixture.sourceHome);
      const failureMessage = `injected ${failure} failure`;
      let renameAttemptCount = 0;
      await assert.rejects(
        () => commitSession({
          ...options,
          writeMarkerFile: async (pathValue, content) => {
            if (failure === "marker write") throw new Error(failureMessage);
            await writeFile(pathValue, content);
          },
          writeRegistryFile: async (pathValue, content) => {
            if (failure === "registry write") throw new Error(failureMessage);
            await writeFile(pathValue, content);
          },
          renameSourcePath: async (sourcePath, targetPath) => {
            renameAttemptCount += 1;
            if (failure === "source rename" && renameAttemptCount === 2) throw new Error(failureMessage);
            await rename(sourcePath, targetPath);
          },
        }),
        (error: unknown) => error instanceof Error && error.message.includes(failureMessage),
      );
      await assertSourceTreeUnchangedExceptClaimMutexDatabase(fixture, sourceBefore);
      if (failure === "source rename") assert.ok(await pathExists((await commitSession(options)).markerPath));
    });
  }
});

void test("a publish crash cannot expose an incomplete transcript", async () => {
  await withFixture(async (fixture) => {
    const bundlePath = join(fixture.root, "publish-crash-bundle");
    await exportSession({
      sessionId: fixture.sessionId,
      claudeHome: fixture.sourceHome,
      projectCwd: fixture.sourceProject,
      out: bundlePath,
    });
    const transcriptPath = join(
      fixture.targetHome,
      "projects",
      slug(fixture.targetProject),
      `${fixture.sessionId}.jsonl`,
    );
    let childError: unknown;
    try {
      await executeFile(process.execPath, [
        publishCrashHelperPath,
        bundlePath,
        fixture.targetHome,
        fixture.targetProject,
        transcriptPath,
      ], { encoding: "utf8", windowsHide: true });
    } catch (error: unknown) {
      childError = error;
    }
    assert.ok(typeof childError === "object" && childError !== null && "code" in childError);
    assert.equal(childError.code, 42);
    assert.equal(await pathExists(transcriptPath), false);
  });
});

void test("a stale staging root is replaced before import and removed afterward", async () => {
  await withFixture(async (fixture) => {
    const bundlePath = join(fixture.root, "stale-staging-bundle");
    await exportSession({
      sessionId: fixture.sessionId,
      claudeHome: fixture.sourceHome,
      projectCwd: fixture.sourceProject,
      out: bundlePath,
    });
    const stagingParent = join(fixture.targetHome, ".cairn-staging");
    const stagingRoot = join(stagingParent, fixture.sessionId);
    await mkdir(stagingRoot, { recursive: true });
    await writeFile(join(stagingRoot, "stale.bin"), "stale bytes", "utf8");
    await writeFile(
      join(stagingRoot, ".owner.json"),
      JSON.stringify({ pid: 999999999, startedAt: "2026-09-02T00:00:00.000Z" }),
      { flag: "wx" },
    );

    const importResult = await importSession({
      bundle: bundlePath,
      claudeHome: fixture.targetHome,
      projectCwd: fixture.targetProject,
    });
    assert.equal(importResult.manifest.sessionId, fixture.sessionId);
    assert.equal(await pathExists(stagingRoot), false);
    assert.deepEqual(await readdir(stagingParent), []);
  });
});

void test("round 6 staging claim interleaving permits exactly one import", async () => {
  await withFixture(async (fixture) => {
    let resolveReclaimObserved: (() => void) | undefined;
    const reclaimObserved = new Promise<void>((resolveObserved) => {
      resolveReclaimObserved = resolveObserved;
    });
    let resolveWinnerRelease: (() => void) | undefined;
    const winnerRelease = new Promise<void>((resolveRelease) => {
      resolveWinnerRelease = resolveRelease;
    });
    let resolveWinnerHolding: (() => void) | undefined;
    const winnerHolding = new Promise<void>((resolveHolding) => {
      resolveWinnerHolding = resolveHolding;
    });
    let contenderResultsPromise: Promise<PromiseSettledResult<unknown>[]> | undefined;
    let reclaimCallCount = 0;
    let winnerOutcomePromise: Promise<ImportSessionOutcome> | undefined;
    try {
      const bundlePath = join(fixture.root, "round6-three-import-bundle");
      await exportSession({
        sessionId: fixture.sessionId,
        claudeHome: fixture.sourceHome,
        projectCwd: fixture.sourceProject,
        out: bundlePath,
      });
      const stagingParent = join(fixture.targetHome, ".cairn-staging");
      const stagingRoot = join(stagingParent, fixture.sessionId);
      await mkdir(stagingRoot, { recursive: true });
      await writeFile(join(stagingRoot, "stale.bin"), "stale bytes", "utf8");
      await writeFile(
        join(stagingRoot, ".owner.json"),
        JSON.stringify({ pid: 999999999, startedAt: "2026-09-02T00:00:00.000Z" }),
        "utf8",
      );
      const beforeReclaimStaleStagingRoot = (): Promise<void> => {
        reclaimCallCount += 1;
        contenderResultsPromise = Promise.allSettled([
          importSession({
            bundle: bundlePath,
            claudeHome: fixture.targetHome,
            projectCwd: fixture.targetProject,
          }),
          importSession({
            bundle: bundlePath,
            claudeHome: fixture.targetHome,
            projectCwd: fixture.targetProject,
          }),
        ]);
        resolveReclaimObserved?.();
        return Promise.resolve();
      };
      winnerOutcomePromise = importSession({
        bundle: bundlePath,
        claudeHome: fixture.targetHome,
        projectCwd: fixture.targetProject,
        beforeReclaimStaleStagingRoot,
        beforePublishFile: async (targetPath, publishIndex) => {
          if (publishIndex === 0) {
            resolveWinnerHolding?.();
            await winnerRelease;
          }
          void targetPath;
        },
      }).then(
        (value) => ({ status: "fulfilled", value } as const),
        (reason: unknown) => ({ status: "rejected", reason } as const),
      );
      await waitForPromiseWithTimeout("stale staging reclaim observation", reclaimObserved);
      const firstImportEvent = await waitForImportHoldOrSettlement(
        winnerHolding,
        winnerOutcomePromise,
      );
      assert.ok(contenderResultsPromise !== undefined);
      const contenderResults = await waitForPromiseWithTimeout(
        "staging claim contender outcomes",
        contenderResultsPromise,
      );
      assert.equal(contenderResults.length, 2);
      let successfulImportCount = contenderResults.filter(
        (contenderResult) => contenderResult.status === "fulfilled",
      ).length;
      if (firstImportEvent.kind === "held") {
        assert.equal(
          successfulImportCount,
          0,
          "CAI-1584: no contender may fulfill while the first import holds the staging claim",
        );
        for (const contenderResult of contenderResults) {
          assert.ok(
            contenderResult.status === "rejected"
              && contenderResult.reason instanceof SessionAlreadyExistsError,
            "CAI-1584: both contenders reject with SessionAlreadyExistsError while the claim is held",
          );
        }
        resolveWinnerRelease?.();
        const winnerOutcome = await waitForPromiseWithTimeout(
          "winner import outcome after claim release",
          winnerOutcomePromise,
        );
        assert.equal(
          winnerOutcome.status,
          "fulfilled",
          "the first import fulfills after releasing its held staging claim",
        );
        if (winnerOutcome.status === "fulfilled") {
          assert.equal(winnerOutcome.value.manifest.sessionId, fixture.sessionId);
          successfulImportCount += 1;
        }
      } else {
        assert.ok(
          firstImportEvent.outcome.status === "rejected"
            && firstImportEvent.outcome.reason instanceof SessionAlreadyExistsError,
          "lost-retry: the first import rejects with SessionAlreadyExistsError before holding the claim",
        );
        assert.equal(
          successfulImportCount,
          1,
          "round 6: exactly one of the three imports fulfills",
        );
        const rejectedContenders = contenderResults.filter(
          (contenderResult) => contenderResult.status === "rejected",
        );
        assert.equal(rejectedContenders.length, 1);
        assert.ok(
          rejectedContenders[0]?.status === "rejected"
            && rejectedContenders[0].reason instanceof SessionAlreadyExistsError,
          "lost-retry: the losing contender rejects with SessionAlreadyExistsError",
        );
      }
      assert.equal(
        successfulImportCount,
        1,
        "round 6: exactly one of the three imports fulfills",
      );
      assert.equal(reclaimCallCount, 1);
      assert.equal(await pathExists(stagingRoot), false);
      if (process.env.CAI_2133_INTERLEAVING_LOG === "1") {
        const branchName = firstImportEvent.kind === "held" ? "hold" : "lost-retry";
        const winnerName = firstImportEvent.kind === "held"
          ? "first-import"
          : `contender-${contenderResults.findIndex(
            (contenderResult) => contenderResult.status === "fulfilled",
          ) + 1}`;
        process.stdout.write(`CAI-2133 branch=${branchName} winner=${winnerName} successes=1\n`);
      }
    } finally {
      resolveWinnerRelease?.();
      const cleanupPromises: Promise<unknown>[] = [];
      if (winnerOutcomePromise !== undefined) {
        cleanupPromises.push(winnerOutcomePromise);
      }
      if (contenderResultsPromise !== undefined) {
        cleanupPromises.push(contenderResultsPromise);
      }
      await waitForPromiseWithTimeout(
        "import claim cleanup",
        Promise.allSettled(cleanupPromises),
      );
    }
  });
});

void test("concurrent imports claim one staging root and publish complete bytes", async () => {
  await withFixture(async (fixture) => {
    const bundlePath = join(fixture.root, "concurrent-import-bundle");
    const exportResult = await exportSession({
      sessionId: fixture.sessionId,
      claudeHome: fixture.sourceHome,
      projectCwd: fixture.sourceProject,
      out: bundlePath,
    });
    const sourceBefore = await readTree(fixture.sourceHome);
    const importPlan = createPortableImportPlan(fixture.targetHome, fixture.targetProject);
    let secondImportPromise: Promise<unknown> | undefined;
    let secondImportError: unknown;
    const firstImportPromise = importSession({
      bundle: bundlePath,
      claudeHome: fixture.targetHome,
      projectCwd: fixture.targetProject,
      beforePublishFile: async (targetPath, publishIndex) => {
        if (publishIndex !== 0 || secondImportPromise !== undefined) {
          return;
        }
        secondImportPromise = importSession({
          bundle: bundlePath,
          claudeHome: fixture.targetHome,
          projectCwd: fixture.targetProject,
        });
        try {
          await waitForPromiseWithTimeout("second import outcome", secondImportPromise);
        } catch (error: unknown) {
          secondImportError = error;
        }
        void targetPath;
      },
    });
    let firstImportError: unknown;
    try {
      await firstImportPromise;
    } catch (error: unknown) {
      firstImportError = error;
    }
    assert.ok(secondImportPromise !== undefined);
    const successfulImports = Number(firstImportError === undefined) + Number(secondImportError === undefined);
    assert.equal(successfulImports, 1);
    const refusalError = firstImportError ?? secondImportError;
    assert.ok(refusalError instanceof SessionAlreadyExistsError);
    assert.match(refusalError.message, /\.cairn-staging/u);

    for (const manifestFile of exportResult.manifest.files) {
      const portableFilePath = join(bundlePath, "payload", manifestFile.path);
      const expectedContent = rewriteBytes(await readFile(portableFilePath), importPlan);
      const targetRelativePath = manifestFile.path.replace(PORTABLE_PROJECT_SLUG, slug(fixture.targetProject));
      assert.deepEqual(
        await readFile(join(fixture.targetHome, targetRelativePath)),
        expectedContent,
        `published bytes differ for ${manifestFile.path}`,
      );
    }
    assert.equal(await pathExists(join(fixture.targetHome, ".cairn-staging")), false);
    assert.deepEqual(await readTree(fixture.sourceHome), sourceBefore);
  });
});

void test("unsupported atomic publish is named and cleans owned state", async () => {
  await withFixture(async (fixture) => {
    const bundlePath = join(fixture.root, "unsupported-publish-bundle");
    await exportSession({
      sessionId: fixture.sessionId,
      claudeHome: fixture.sourceHome,
      projectCwd: fixture.sourceProject,
      out: bundlePath,
    });
    const sourceBefore = await readTree(fixture.sourceHome);
    let failurePath: string | undefined;
    await assert.rejects(
      () => importSession({
        bundle: bundlePath,
        claudeHome: fixture.targetHome,
        projectCwd: fixture.targetProject,
        beforePublishFile: (targetPath, publishIndex) => {
          if (publishIndex === 1) {
            failurePath = targetPath;
            return Promise.reject(
              Object.assign(new Error("simulated cross-device publish"), { code: "EXDEV" }),
            );
          }
          return Promise.resolve();
        },
      }),
      (error: unknown) => {
        assert.ok(error instanceof MovementError);
        assert.match(error.message, /atomic publish is unsupported at target path/u);
        assert.ok(failurePath !== undefined);
        assert.match(error.message, new RegExp(escapeRegExp(failurePath), "u"));
        return true;
      },
    );
    await assertTargetHasNoSession(fixture);
    assert.equal(await pathExists(join(fixture.targetHome, ".cairn-staging")), false);
    assert.deepEqual(await readTree(fixture.sourceHome), sourceBefore);
  });
});

void test("a pre-existing target file is preserved when import refuses by name", async () => {
  await withFixture(async (fixture) => {
    const bundlePath = join(fixture.root, "duplicate-bundle");
    await exportSession({
      sessionId: fixture.sessionId,
      claudeHome: fixture.sourceHome,
      projectCwd: fixture.sourceProject,
      out: bundlePath,
    });
    const targetProjectRoot = join(fixture.targetHome, "projects", slug(fixture.targetProject));
    const existingTranscriptPath = join(targetProjectRoot, `${fixture.sessionId}.jsonl`);
    await mkdir(targetProjectRoot, { recursive: true });
    await writeFile(existingTranscriptPath, "competing writer", "utf8");

    await assert.rejects(
      () => importSession({ bundle: bundlePath, claudeHome: fixture.targetHome, projectCwd: fixture.targetProject }),
      (error: unknown) => error instanceof SessionAlreadyExistsError,
    );
    assert.equal(await readFile(existingTranscriptPath, "utf8"), "competing writer");
    assert.equal(await pathExists(join(fixture.targetHome, ".cairn-staging")), false);
  });
});

void test("a publish collision after one publication preserves its competitor", async () => {
  await withFixture(async (fixture) => {
    const bundlePath = join(fixture.root, "publish-collision-bundle");
    await exportSession({
      sessionId: fixture.sessionId,
      claudeHome: fixture.sourceHome,
      projectCwd: fixture.sourceProject,
      out: bundlePath,
    });
    const sourceBefore = await readTree(fixture.sourceHome);
    const transcriptPath = join(
      fixture.targetHome,
      "projects",
      slug(fixture.targetProject),
      `${fixture.sessionId}.jsonl`,
    );
    let competingPath: string | undefined;
    const beforePublishFile = async (targetPath: string, publishIndex: number): Promise<void> => {
      if (publishIndex !== 1) {
        return;
      }
      competingPath = targetPath;
      await mkdir(dirname(targetPath), { recursive: true });
      await writeFile(targetPath, "competing writer", "utf8");
    };

    await assert.rejects(
      () => importSession({
        bundle: bundlePath,
        claudeHome: fixture.targetHome,
        projectCwd: fixture.targetProject,
        beforePublishFile,
      }),
      (error: unknown) => error instanceof SessionAlreadyExistsError,
    );
    assert.ok(competingPath !== undefined);
    assert.equal(await readFile(competingPath, "utf8"), "competing writer");
    assert.equal(await pathExists(transcriptPath), false);
    assert.equal(await pathExists(join(fixture.targetHome, ".cairn-staging")), false);
    assert.deepEqual(await readTree(fixture.sourceHome), sourceBefore);
  });
});

void test("corrupting a payload byte aborts and removes all partial target state", async () => {
  await withFixture(async (fixture) => {
    const bundlePath = join(fixture.root, "bundle");
    await exportSession({
      sessionId: fixture.sessionId,
      claudeHome: fixture.sourceHome,
      projectCwd: fixture.sourceProject,
      out: bundlePath,
    });
    const sourceBefore = await readTree(fixture.sourceHome);
    const payloadFiles = await listFiles(join(bundlePath, "payload"));
    const payloadPath = payloadFiles.find((filePath) => filePath.endsWith(".jsonl"));
    assert.ok(payloadPath !== undefined);
    const payloadBytes = await readFile(payloadPath);
    payloadBytes[0] = (payloadBytes[0] ?? 0) ^ 0xff;
    await writeFile(payloadPath, payloadBytes);

    await assert.rejects(
      () => importSession({ bundle: bundlePath, claudeHome: fixture.targetHome, projectCwd: fixture.targetProject }),
      (error: unknown) => {
        assert.ok(error instanceof BundleVerificationError);
        assert.match(error.message, /Hash verification failed/u);
        return true;
      },
    );
    await assertTargetHasNoSession(fixture);
    assert.equal(await pathExists(join(bundlePath, BUNDLE_RECEIPT_FILE_NAME)), false);
    assert.deepEqual(await readTree(fixture.sourceHome), sourceBefore);
  });
});

void test("refuses missing target cwd, duplicate target session, and missing or malformed manifests", async () => {
  await withFixture(async (fixture) => {
    const bundlePath = join(fixture.root, "bundle");
    await exportSession({
      sessionId: fixture.sessionId,
      claudeHome: fixture.sourceHome,
      projectCwd: fixture.sourceProject,
      out: bundlePath,
    });
    await assert.rejects(
      () =>
        importSession({
          bundle: bundlePath,
          claudeHome: fixture.targetHome,
          projectCwd: join(fixture.root, "missing-project"),
        }),
      (error: unknown) => error instanceof TargetProjectCwdMissingError,
    );
    await importSession({ bundle: bundlePath, claudeHome: fixture.targetHome, projectCwd: fixture.targetProject });
    await assert.rejects(
      () => importSession({ bundle: bundlePath, claudeHome: fixture.targetHome, projectCwd: fixture.targetProject }),
      (error: unknown) => error instanceof SessionAlreadyExistsError,
    );

    const missingManifestBundle = join(fixture.root, "missing-manifest");
    await mkdir(missingManifestBundle);
    await assert.rejects(
      () => importSession({ bundle: missingManifestBundle, claudeHome: join(fixture.root, "other-home"), projectCwd: fixture.targetProject }),
      (error: unknown) => error instanceof BundleManifestMissingError,
    );
    const malformedManifestBundle = join(fixture.root, "malformed-manifest");
    await mkdir(malformedManifestBundle);
    await writeFile(join(malformedManifestBundle, BUNDLE_MANIFEST_FILE_NAME), "not json", "utf8");
    await assert.rejects(
      () => importSession({ bundle: malformedManifestBundle, claudeHome: join(fixture.root, "other-home"), projectCwd: fixture.targetProject }),
      (error: unknown) => error instanceof BundleManifestMalformedError,
    );
  });
});

void test("reports that a bundle over the ceiling needs interactive resume", async () => {
  await withFixture(async (fixture) => {
    const sourceTranscriptPath = join(
      fixture.sourceHome,
      "projects",
      slug(fixture.sourceProject),
      `${fixture.sessionId}.jsonl`,
    );
    const largeLine = JSON.stringify({
      type: "assistant",
      message: { model: MODEL_NAME, content: "x".repeat(HEADLESS_RESUME_MAX_BYTES) },
    });
    await writeFile(sourceTranscriptPath, `${largeLine}\n`, "utf8");
    const bundlePath = join(fixture.root, "large-bundle");
    await exportSession({
      sessionId: fixture.sessionId,
      claudeHome: fixture.sourceHome,
      projectCwd: fixture.sourceProject,
      out: bundlePath,
    });
    const importResult = await importSession({
      bundle: bundlePath,
      claudeHome: fixture.targetHome,
      projectCwd: fixture.targetProject,
    });
    assert.equal(importResult.headlessResumeExpected, false);
    assert.ok(importResult.bundleBytes > HEADLESS_RESUME_MAX_BYTES);
  });
});

async function writeConnectorConfig(environment: NodeJS.ProcessEnv): Promise<string> {
  const configPath = resolveConfigFilePath(environment);
  const config = buildInstallConfig({ role: "member", nodeId: "node-alpha", uplinkUrl: "ws://127.0.0.1:1/uplink", environment });
  await mkdir(dirname(configPath), { recursive: true });
  await writeFile(configPath, serializeConfig(config, configPath), "utf8");
  const records = paidConversationsPath(config.connector?.paths.stateRoot ?? assert.fail("no connector"));
  await mkdir(records, { recursive: true });
  return records;
}

void test("CLI emits rewrite, hash, model, and resume output", async () => {
  await withFixture(async (fixture) => {
    const bundlePath = join(fixture.root, "cli-bundle");
    const cliPath = fileURLToPath(new URL("../src/cli.mts", import.meta.url));
    const home = join(fixture.root, "paid-home");
    const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state") };
    const records = await writeConnectorConfig(env);
    const cli = (...args: readonly string[]) => executeFile(process.execPath, [cliPath, ...args], { env, encoding: "utf8", windowsHide: true });
    const paidRecord = join(records, fixture.sessionId);
    const refused = async (...args: readonly string[]) => {
      await writeFile(paidRecord, "work", "utf8");
      await assert.rejects(cli(...args), (error: Error & { stdout: string; stderr: string }) => {
        assert.match(error.stderr, /Paid conversation: resume it in Cairn Web\./u, args[0]);
        assert.doesNotMatch(error.stdout, /Resume command:/u, args[0]);
        return true;
      });
      await rm(paidRecord);
    };
    await refused("export", fixture.sessionId, "--claude-home", fixture.sourceHome, "--project-cwd", fixture.sourceProject, "--out", bundlePath);
    const exportResult = await cli(
      "export",
      fixture.sessionId,
      "--claude-home",
      fixture.sourceHome,
      "--project-cwd",
      fixture.sourceProject,
      "--out",
      bundlePath,
    );
    assert.match(exportResult.stdout, /Rewrites: \d+ path references rewritten/u);
    await refused("import", bundlePath, "--claude-home", fixture.targetHome, "--project-cwd", fixture.targetProject);
    const importResult = await cli(
      "import",
      bundlePath,
      "--claude-home",
      fixture.targetHome,
      "--project-cwd",
      fixture.targetProject,
    );
    assert.match(importResult.stdout, /Hash verification: passed/u);
    assert.match(importResult.stdout, /Resume command: claude --resume 13910000-1391-4391-8391-000000001391 --model claude-sonnet-4-20250514/u);
    const statusBeforeCommit = await cli(
      "status",
      fixture.sessionId,
      "--claude-home",
      fixture.sourceHome,
    );
    assert.equal(statusBeforeCommit.stdout.trim(), "not moved");
    await refused("commit", bundlePath, "--claude-home", fixture.sourceHome);
    const commitResult = await cli(
      "commit",
      bundlePath,
      "--claude-home",
      fixture.sourceHome,
    );
    assert.match(commitResult.stdout, /Committed session 13910000-1391-4391-8391-000000001391/u);
    assert.match(commitResult.stdout, /Tombstoned: 3 source locations/u);
    assert.match(commitResult.stdout, /Marker: /u);
    const receipt = JSON.parse(
      await readFile(join(bundlePath, BUNDLE_RECEIPT_FILE_NAME), "utf8"),
    ) as Record<string, unknown>;
    assert.match(commitResult.stdout, new RegExp("Receipt target home: " + escapeRegExp(fixture.targetHome), "u"));
    assert.match(commitResult.stdout, new RegExp("Receipt target cwd: " + escapeRegExp(fixture.targetProject), "u"));
    assert.match(commitResult.stdout, new RegExp(`Receipt timestamp: ${String(receipt.timestamp)}`, "u"));
    const statusAfterCommit = await cli(
      "status",
      fixture.sessionId,
      "--claude-home",
      fixture.sourceHome,
    );
    assert.match(statusAfterCommit.stdout, new RegExp("Target home: " + escapeRegExp(fixture.targetHome), "u"));
    assert.match(statusAfterCommit.stdout, new RegExp("Target cwd: " + escapeRegExp(fixture.targetProject), "u"));
    assert.match(statusAfterCommit.stdout, new RegExp(`Resume command: ${String(receipt.resumeCommand).replaceAll(" ", "\\s+")}`, "u"));
    assert.match(statusAfterCommit.stdout, new RegExp(`Verification digest: ${String(receipt.verificationDigest)}`, "u"));
    assert.match(statusAfterCommit.stdout, new RegExp(`Timestamp: ${String(receipt.timestamp)}`, "u"));
    const statusArgs = ["status", fixture.sessionId, "--claude-home", fixture.sourceHome] as const;
    for (const [record, said] of [["work", /^Target home: /u], ["Not A Name", /Paid list cannot be read: /u]] as const) {
      await writeFile(paidRecord, record, "utf8");
      const { stdout } = await cli(...statusArgs);
      assert.match(stdout, said, record);
      assert.doesNotMatch(stdout, /Resume command:/u, record);
    }
  }, "13910000-1391-4391-8391-000000001391");
});

void test("cairn-move refuses a paid conversation, and one whose record cannot be read", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "paid-move-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "xdg-state") };
  await refusePaidMove("11111111-1111-4111-8111-111111111111", environment);
  const records = await writeConnectorConfig(environment);
  const [paid, other] = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"] as const;
  await writeFile(join(records, paid), "work", "utf8");
  await assert.rejects(refusePaidMove(paid, environment), /Paid conversation: resume it in Cairn Web/u);
  await refusePaidMove(other, environment);
  await writeFile(join(records, other), "Not A Name", "utf8");
  await assert.rejects(refusePaidMove(other, environment), /holds no paid key name/u);
});
