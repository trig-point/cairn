import assert from "node:assert/strict";
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix, relative } from "node:path";
import test from "node:test";
import fc from "fast-check";
import { claimMutexDatabasePath } from "../src/claim-mutex.ts";
import {
  BundleManifestMalformedError,
  BundleVerificationError,
  HISTORY_INDEX_FILE_NAME,
  PORTABLE_CLAUDE_HOME,
  PORTABLE_PROJECT_CWD,
  PORTABLE_PROJECT_SLUG,
  TOMBSTONE_MARKER_FILE_SUFFIX,
  TOMBSTONE_JOURNAL_DIRECTORY_NAME,
  TOMBSTONE_JOURNAL_FILE_SUFFIX,
  TOMBSTONE_SUFFIX,
  createPathRewritePlan,
  createPortableExportPlan,
  createPortableImportPlan,
  commitSession,
  exportSession,
  importSession,
  inverseRewrite,
  rewrite,
  rewriteBytes,
  slug,
  type PathReplacement,
} from "../src/index.ts";

const MODEL_NAME = "claude-sonnet-4-20250514";

async function readTree(rootPath: string): Promise<ReadonlyMap<string, Buffer>> {
  const files = new Map<string, Buffer>();
  const visitDirectory = async (directoryPath: string): Promise<void> => {
    const directoryEntries = await readdir(directoryPath, { withFileTypes: true });
    for (const directoryEntry of directoryEntries) {
      const filePath = join(directoryPath, directoryEntry.name);
      if (directoryEntry.isDirectory()) {
        await visitDirectory(filePath);
        continue;
      }
      files.set(filePath.slice(rootPath.length + 1), await readFile(filePath));
    }
  };
  await visitDirectory(rootPath);
  return files;
}

void test("property: rewrite followed by inverse rewrite preserves arbitrary path-bearing text", () => {
  const rewritePlan: readonly PathReplacement[] = [
    { from: "/machine-a/.claude", to: "/machine-b/.claude" },
    { from: "/machine-a/project", to: "/machine-b/project" },
  ];
  const pathTextArbitrary = fc.array(
    fc.oneof(
      fc.string({ maxLength: 30 }),
      fc.constantFrom(
        "/machine-a/.claude/projects/-machine-a-project/session/tool-results/result.json",
        "/machine-a/project/src/index.ts",
        "joined:/machine-a/.claude/file-history/session/entry.json",
      ),
    ),
    { maxLength: 12 },
  );
  fc.assert(
    fc.property(pathTextArbitrary, (textParts) => {
      const originalText = textParts.join(" ");
      assert.equal(inverseRewrite(rewrite(originalText, rewritePlan), rewritePlan), originalText);
    }),
    { numRuns: 100 },
  );
});

void test("property: forward rewriting preserves destination paths in arbitrary text", () => {
  const rewritePlan: readonly PathReplacement[] = [
    { from: "/machine-a/.claude", to: "/machine-b/.claude" },
    { from: "/machine-a/project", to: "/machine-b/project" },
  ];
  const pathTextArbitrary = fc.array(
    fc.oneof(
      fc.string({ maxLength: 30 }),
      fc.constantFrom(
        "/machine-a/.claude/projects/-machine-a-project/session/tool-results/result.json",
        "/machine-a/project/src/index.ts",
        "/machine-b/.claude/projects/-machine-b-project/session/tool-results/result.json",
        "/machine-b/project/src/index.ts",
      ),
    ),
    { maxLength: 12 },
  );
  fc.assert(
    fc.property(pathTextArbitrary, (textParts) => {
      const originalText = textParts.join(" ");
      const rewrittenText = rewrite(originalText, rewritePlan);
      for (const destinationPath of ["/machine-b/.claude", "/machine-b/project"]) {
        if (originalText.includes(destinationPath)) {
          assert.equal(rewrittenText.includes(destinationPath), true);
        }
      }
    }),
    { numRuns: 100 },
  );
});

void test("property: portable byte plans match direct rewriting with destination paths", () => {
  const sourceClaudeHome = process.platform === "win32" ? String.raw`C:\source\.claude` : "/source/.claude";
  const sourceProjectCwd = process.platform === "win32" ? String.raw`C:\source\project` : "/source/project";
  const targetClaudeHome = process.platform === "win32" ? String.raw`D:\target\.claude` : "/target/.claude";
  const targetProjectCwd = process.platform === "win32" ? String.raw`D:\target\project` : "/target/project";
  const portableExportPlan = createPortableExportPlan(sourceClaudeHome, sourceProjectCwd);
  const portableImportPlan = createPortableImportPlan(targetClaudeHome, targetProjectCwd);
  const directPlan = createPathRewritePlan({
    sourceClaudeHome,
    sourceProjectCwd,
    targetClaudeHome,
    targetProjectCwd,
  });
  const bytePartArbitrary = fc.oneof(
    fc.uint8Array({ maxLength: 128 }),
    fc.constantFrom(
      new TextEncoder().encode(`${sourceProjectCwd} ${targetProjectCwd}`),
      new TextEncoder().encode(`${join(sourceClaudeHome, "file")} ${join(targetClaudeHome, "file")}`),
      new TextEncoder().encode(
        `joined:${join(sourceClaudeHome, "projects", slug(sourceProjectCwd), "session.jsonl")}`,
      ),
    ),
  );
  fc.assert(
    fc.property(fc.array(bytePartArbitrary, { maxLength: 8 }), (byteParts) => {
      const originalBytes = Buffer.concat(byteParts.map((bytePart) => Buffer.from(bytePart)));
      const portableBytes = rewriteBytes(originalBytes, portableExportPlan);
      const importedBytes = rewriteBytes(portableBytes, portableImportPlan);
      const directBytes = rewriteBytes(originalBytes, directPlan);
      assert.deepEqual(importedBytes, directBytes);
    }),
    { numRuns: 100 },
  );
});

void test("example: Mac portable bytes import into Windows native roots", () => {
  const macExportPlan = [
    {
      from: "/source/.claude/projects/-source-project",
      to: posix.join(PORTABLE_CLAUDE_HOME, "projects", PORTABLE_PROJECT_SLUG),
    },
    { from: "/source/project", to: PORTABLE_PROJECT_CWD },
    { from: "/source/.claude", to: PORTABLE_CLAUDE_HOME },
  ];
  const sourceBytes = Buffer.from(
    "/source/.claude/projects/-source-project/session.jsonl /source/project",
    "utf8",
  );
  const portableBytes = rewriteBytes(sourceBytes, macExportPlan);
  const expectedPortableBytes = Buffer.from(
    "/__cairn_bundle__/claude-home/projects/__PROJECT_SLUG__/session.jsonl /__cairn_bundle__/project-cwd",
    "utf8",
  );
  assert.deepEqual(portableBytes, expectedPortableBytes);

  const targetClaudeHome = String.raw`D:\target\.claude`;
  const targetProjectCwd = String.raw`D:\target\project`;
  const windowsImportPlan = process.platform === "win32"
    ? createPortableImportPlan(targetClaudeHome, targetProjectCwd)
    : [
        {
          from: posix.join(PORTABLE_CLAUDE_HOME, "projects", PORTABLE_PROJECT_SLUG),
          to: String.raw`D:\target\.claude\projects\D--target-project`,
        },
        { from: PORTABLE_PROJECT_CWD, to: targetProjectCwd },
        { from: PORTABLE_CLAUDE_HOME, to: targetClaudeHome },
      ];
  const importedBytes = rewriteBytes(portableBytes, windowsImportPlan);
  const expectedTargetBytes = Buffer.from(
    String.raw`D:\target\.claude\projects\D--target-project/session.jsonl D:\target\project`,
    "utf8",
  );
  assert.deepEqual(importedBytes, expectedTargetBytes);
});

void test("property: one-byte corruption always aborts with a clean target and untouched source", async () => {
  const temporaryRoot = await import("node:fs/promises").then(({ mkdtemp }) => mkdtemp(join(tmpdir(), "cairn-movement-property-")));
  const sourceHome = join(temporaryRoot, "source-home", ".claude");
  const sourceProject = join(temporaryRoot, "source-project");
  const targetHome = join(temporaryRoot, "target-home", ".claude");
  const targetProject = join(temporaryRoot, "target-project");
  const sessionId = "property-session";
  const sourceSlug = slug(sourceProject);
  const sourceProjectRoot = join(sourceHome, "projects", sourceSlug);
  const sourceSessionRoot = join(sourceProjectRoot, sessionId);
  const sourceHistoryRoot = join(sourceHome, "file-history", sessionId);
  const bundlePath = join(temporaryRoot, "bundle");
  await mkdir(sourceSessionRoot, { recursive: true });
  await mkdir(sourceHistoryRoot, { recursive: true });
  await mkdir(sourceProject, { recursive: true });
  await mkdir(targetHome, { recursive: true });
  await mkdir(targetProject, { recursive: true });
  await writeFile(
    join(sourceProjectRoot, `${sessionId}.jsonl`),
    `${JSON.stringify({
      type: "assistant",
      message: { model: MODEL_NAME, path: join(sourceHome, "projects", sourceSlug) },
    })}\n`,
    "utf8",
  );
  await writeFile(join(sourceSessionRoot, "subagent.jsonl"), join(sourceProject, "src", "file.ts"), "utf8");
  await writeFile(join(sourceHistoryRoot, "entry.json"), join(sourceHome, "file-history", sessionId), "utf8");
  try {
    await exportSession({ sessionId, claudeHome: sourceHome, projectCwd: sourceProject, out: bundlePath });
    const bundleFiles = await (async () => {
      const paths: string[] = [];
      const visitDirectory = async (directoryPath: string): Promise<void> => {
        for (const directoryEntry of await readdir(directoryPath, { withFileTypes: true })) {
          const filePath = join(directoryPath, directoryEntry.name);
          if (directoryEntry.isDirectory()) {
            await visitDirectory(filePath);
          } else {
            paths.push(filePath);
          }
        }
      };
      await visitDirectory(bundlePath);
      return paths;
    })();
    const originalBytes = new Map<string, Buffer>();
    for (const bundleFile of bundleFiles) {
      originalBytes.set(bundleFile, await readFile(bundleFile));
    }
    const sourceTranscriptPath = join(sourceProjectRoot, `${sessionId}.jsonl`);
    const sourceBefore = await readFile(sourceTranscriptPath);

    await fc.assert(
      fc.asyncProperty(fc.nat(), fc.nat(), async (fileSelector, byteSelector) => {
        const bundleFile = bundleFiles[fileSelector % bundleFiles.length];
        assert.ok(bundleFile !== undefined);
        const originalFileBytes = originalBytes.get(bundleFile);
        assert.ok(originalFileBytes !== undefined);
        const corruptedBytes = Buffer.from(originalFileBytes);
        const byteIndex = byteSelector % corruptedBytes.length;
        corruptedBytes[byteIndex] = (corruptedBytes[byteIndex] ?? 0) ^ 0xff;
        await writeFile(bundleFile, corruptedBytes);
        await rm(targetHome, { force: true, recursive: true });
        await mkdir(targetHome, { recursive: true });
        try {
          await assert.rejects(
            () => importSession({ bundle: bundlePath, claudeHome: targetHome, projectCwd: targetProject }),
            (error: unknown) =>
              error instanceof BundleVerificationError || error instanceof BundleManifestMalformedError,
          );
          const targetProjectRoot = join(targetHome, "projects", slug(targetProject));
          assert.equal(await fileExists(join(targetProjectRoot, `${sessionId}.jsonl`)), false);
          assert.equal(await fileExists(join(targetProjectRoot, sessionId)), false);
          assert.equal(await fileExists(join(targetHome, "file-history", sessionId)), false);
          assert.deepEqual(await readFile(sourceTranscriptPath), sourceBefore);
        } finally {
          await writeFile(bundleFile, originalFileBytes);
        }
      }),
      { numRuns: 40 },
    );
  } finally {
    await rm(temporaryRoot, { force: true, recursive: true });
  }
});

void test("property: commit is all-or-nothing across arbitrary source layouts", async () => {
  const temporaryRoot = await import("node:fs/promises").then(({ mkdtemp }) => mkdtemp(join(tmpdir(), "cairn-tombstone-property-")));
  const sourceHome = join(temporaryRoot, "source-home", ".claude");
  const sourceProject = join(temporaryRoot, "source-project");
  const targetHome = join(temporaryRoot, "target-home", ".claude");
  const targetProject = join(temporaryRoot, "target-project");
  const sessionId = "property-tombstone";
  const sourceProjectRoot = join(sourceHome, "projects", slug(sourceProject));
  const sourceTranscriptPath = join(sourceProjectRoot, `${sessionId}.jsonl`);
  const sourceSessionPath = join(sourceProjectRoot, sessionId);
  const sourceHistoryPath = join(sourceHome, "file-history", sessionId);
  const registryPath = join(sourceHome, HISTORY_INDEX_FILE_NAME);
  const journalClaimPath = join(
    sourceHome,
    TOMBSTONE_JOURNAL_DIRECTORY_NAME,
    `${sessionId}${TOMBSTONE_JOURNAL_FILE_SUFFIX}.lock`,
  );
  const claimDatabasePath = claimMutexDatabasePath(journalClaimPath);
  const relativeClaimDatabasePath = relative(sourceHome, claimDatabasePath);
  const bundlePath = join(temporaryRoot, "bundle");
  await mkdir(sourceHome, { recursive: true });
  await mkdir(sourceProject, { recursive: true });
  await mkdir(targetHome, { recursive: true });
  await mkdir(targetProject, { recursive: true });
  await mkdir(sourceProjectRoot, { recursive: true });
  await mkdir(sourceSessionPath, { recursive: true });
  await mkdir(sourceHistoryPath, { recursive: true });
  await writeFile(
    sourceTranscriptPath,
    `${JSON.stringify({ type: "assistant", message: { model: MODEL_NAME } })}\n`,
    "utf8",
  );
  await writeFile(join(sourceSessionPath, "seed.json"), "seed", "utf8");
  await writeFile(join(sourceHistoryPath, "seed.json"), "seed", "utf8");
  await writeFile(
    registryPath,
    `${JSON.stringify({
      sessionId,
      transcript: sourceTranscriptPath,
      project: sourceProject,
      history: sourceHistoryPath,
    })}\n`,
    "utf8",
  );
  const originalRegistryContent = await readFile(registryPath);
  await exportSession({ sessionId, claudeHome: sourceHome, projectCwd: sourceProject, out: bundlePath });
  await importSession({ bundle: bundlePath, claudeHome: targetHome, projectCwd: targetProject });

  const layoutArbitrary = fc.record({
    transcriptExists: fc.boolean(),
    sessionDirectoryExists: fc.boolean(),
    historyDirectoryExists: fc.boolean(),
    transcriptContent: fc.string({ maxLength: 100 }),
    sessionFileContents: fc.array(fc.string({ maxLength: 60 }), { maxLength: 4 }),
    historyFileContents: fc.array(fc.string({ maxLength: 60 }), { maxLength: 4 }),
    failureAt: fc.oneof(fc.constant(undefined), fc.integer({ min: 1, max: 4 })),
  }).filter((layout) => {
    return layout.transcriptExists || layout.sessionDirectoryExists || layout.historyDirectoryExists;
  });

  try {
    await fc.assert(
      fc.asyncProperty(layoutArbitrary, async (layout) => {
        await rm(join(sourceHome, TOMBSTONE_JOURNAL_DIRECTORY_NAME), { force: true, recursive: true });
        await writeFile(registryPath, originalRegistryContent);
        await rm(sourceProjectRoot, { force: true, recursive: true });
        await rm(sourceHistoryPath, { force: true, recursive: true });
        await rm(`${sourceHistoryPath}${TOMBSTONE_SUFFIX}`, { force: true, recursive: true });
        await mkdir(join(sourceHome, "projects"), { recursive: true });
        await mkdir(join(sourceHome, "file-history"), { recursive: true });
        if (layout.transcriptExists) {
          await mkdir(sourceProjectRoot, { recursive: true });
          await writeFile(sourceTranscriptPath, layout.transcriptContent, "utf8");
        }
        if (layout.sessionDirectoryExists) {
          await mkdir(sourceSessionPath, { recursive: true });
          for (const [fileIndex, fileContent] of layout.sessionFileContents.entries()) {
            await writeFile(join(sourceSessionPath, `entry-${fileIndex}.txt`), fileContent, "utf8");
          }
        }
        if (layout.historyDirectoryExists) {
          await mkdir(sourceHistoryPath, { recursive: true });
          for (const [fileIndex, fileContent] of layout.historyFileContents.entries()) {
            await writeFile(join(sourceHistoryPath, `entry-${fileIndex}.txt`), fileContent, "utf8");
          }
        }

        const sourceBefore = new Map(await readTree(sourceHome));
        sourceBefore.delete(relativeClaimDatabasePath);
        const existingPaths = [
          layout.transcriptExists ? sourceTranscriptPath : undefined,
          layout.sessionDirectoryExists ? sourceSessionPath : undefined,
          layout.historyDirectoryExists ? sourceHistoryPath : undefined,
        ].filter((pathValue): pathValue is string => pathValue !== undefined);
        let renameAttemptCount = 0;
        const renameSourcePath = async (sourcePath: string, targetPath: string): Promise<void> => {
          renameAttemptCount += 1;
          if (layout.failureAt !== undefined && renameAttemptCount === layout.failureAt) {
            throw new Error(`injected rename failure ${layout.failureAt}`);
          }
          await rename(sourcePath, targetPath);
        };
        let commitError: unknown;
        let commitResult: Awaited<ReturnType<typeof commitSession>> | undefined;
        try {
          commitResult = await commitSession({
            bundle: bundlePath,
            claudeHome: sourceHome,
            renameSourcePath,
          });
        } catch (error: unknown) {
          commitError = error;
        }
        assert.equal(await fileExists(claimDatabasePath), true);
        const shouldFail = layout.failureAt !== undefined && layout.failureAt <= existingPaths.length;
        const markerPath = join(
          sourceProjectRoot,
          `${sessionId}${TOMBSTONE_MARKER_FILE_SUFFIX}`,
        );
        if (shouldFail) {
          assert.ok(commitError instanceof Error);
          const sourceAfter = new Map(await readTree(sourceHome));
          sourceAfter.delete(relativeClaimDatabasePath);
          assert.deepEqual(sourceAfter, sourceBefore);
          assert.equal(await fileExists(markerPath), false);
          for (const originalPath of existingPaths) {
            assert.equal(await fileExists(`${originalPath}${TOMBSTONE_SUFFIX}`), false);
          }
        } else {
          assert.equal(
            commitError,
            undefined,
            commitError instanceof Error ? commitError.stack : String(commitError),
          );
          assert.ok(commitResult !== undefined);
          assert.equal(commitResult.tombstonedPaths.length, existingPaths.length);
          assert.equal(await fileExists(markerPath), true);
          for (const originalPath of existingPaths) {
            assert.equal(await fileExists(originalPath), false);
            assert.equal(await fileExists(`${originalPath}${TOMBSTONE_SUFFIX}`), true);
          }
          assert.equal(renameAttemptCount, existingPaths.length);
        }
      }),
      { numRuns: 40 },
    );
  } finally {
    await rm(temporaryRoot, { force: true, recursive: true });
  }
});

async function fileExists(pathValue: string): Promise<boolean> {
  try {
    await lstat(pathValue);
    return true;
  } catch (error: unknown) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}
