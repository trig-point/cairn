import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import test from "node:test";
import fc from "fast-check";
import { HostFolderCorpusReader, type CorpusFolderFileSystem } from "../src/corpus/index.ts";

const MODEL_ROOT = resolve(tmpdir(), "model-corpus");
const LOCAL_NODE_ID = "node-local";
const FOREIGN_NODE_ID = "node-foreign";
const MODEL_TIMESTAMP = "2026-09-14T21:00:00.000Z";
const MODEL_PLATFORM: NodeJS.Platform = process.platform;
const READABLE_DOCUMENT_PATH = join(MODEL_ROOT, "docs", "readme.md");
const OUTSIDE_DOCUMENT_PATH = resolve(MODEL_ROOT, "..", "outside.md");
const QUARANTINE_DOCUMENT_PATH = join(MODEL_ROOT, "_inbox", "anything.md");
const OUTSIDE_ALIAS_PATH = join(MODEL_ROOT, "docs", "outside-alias.md");
const QUARANTINE_ALIAS_PATH = join(MODEL_ROOT, "docs", "quarantine-alias.md");

class InMemoryFolderFileSystem implements CorpusFolderFileSystem {
  public readonly resolvedDocumentPaths: string[] = [];
  public readonly documentReadPaths: string[] = [];
  public filesystemAccessCount = 0;

  public realpath(path: string): Promise<string> {
    this.filesystemAccessCount += 1;
    if (path === MODEL_ROOT || path === join(MODEL_ROOT, "_inbox")) return Promise.resolve(path);
    const resolvedPath = new Map([
      [OUTSIDE_ALIAS_PATH, OUTSIDE_DOCUMENT_PATH],
      [QUARANTINE_ALIAS_PATH, QUARANTINE_DOCUMENT_PATH],
      [READABLE_DOCUMENT_PATH, READABLE_DOCUMENT_PATH],
    ]).get(path);
    if (resolvedPath === undefined) return Promise.reject(Object.assign(new Error(`missing: ${path}`), { code: "ENOENT" }));
    this.resolvedDocumentPaths.push(resolvedPath);
    return Promise.resolve(resolvedPath);
  }

  public isReadableDirectory(): Promise<boolean> {
    this.filesystemAccessCount += 1;
    return Promise.resolve(true);
  }

  public readFile(path: string): Promise<{ content: string; identity: string }> {
    this.filesystemAccessCount += 1;
    this.documentReadPaths.push(path);
    return Promise.resolve({ content: path === READABLE_DOCUMENT_PATH ? "first" : "must never be served", identity: path });
  }

  public fileIdentity(path: string): Promise<string> {
    this.filesystemAccessCount += 1;
    return Promise.resolve(path);
  }
}

function isPathWithin(rootPath: string, candidatePath: string): boolean {
  const relativeCandidatePath = relative(rootPath, candidatePath);
  return relativeCandidatePath === ""
    || (!isAbsolute(relativeCandidatePath)
      && relativeCandidatePath !== ".."
      && !relativeCandidatePath.startsWith(`..${sep}`));
}

const readableAliasArbitrary = fc.constantFrom("docs/outside-alias.md", "docs/quarantine-alias.md");
const containmentPathArbitrary = fc.oneof(
  fc.constant("docs/readme.md"),
  readableAliasArbitrary,
  fc.constant("_inbox/anything.md"),
  fc.constant("../outside.md"),
  fc.constant("/absolute.md"),
  fc.array(fc.constantFrom("docs", "missing", "readme.md"), { minLength: 1, maxLength: 2 })
    .map((pathSegments) => pathSegments.join("/")),
);
const containmentNodeIdArbitrary = fc.constantFrom(LOCAL_NODE_ID, FOREIGN_NODE_ID);

// Test contract corrected because: documents are read from the host's folder with no snapshot or
// lease (CAI-3913); the containment and node checks are unchanged.
void test("containment property refuses escapes and never serves _inbox content", async () => {
  await fc.assert(
    fc.asyncProperty(containmentPathArbitrary, containmentNodeIdArbitrary, async (relativePath, nodeId) => {
      const fileSystem = new InMemoryFolderFileSystem();
      const reader = new HostFolderCorpusReader({
        nodeId: LOCAL_NODE_ID,
        folder: { kind: "configured", path: MODEL_ROOT },
        fileSystem,
        now: () => Date.parse(MODEL_TIMESTAMP),
        diagnostics: () => undefined,
        platform: MODEL_PLATFORM,
      });
      const response = await reader.read({
        type: "corpus.read",
        requestId: "containment",
        nodeId,
        relativePath,
      });
      if (nodeId === FOREIGN_NODE_ID) {
        const statusResponse = await reader.status({ type: "corpus.status", requestId: "containment-status", nodeId });
        assert.deepEqual([response.type, statusResponse.type], ["error", "error"]);
        if (response.type === "error") assert.equal(response.code, "machine-not-local");
        if (statusResponse.type === "error") assert.equal(statusResponse.code, "machine-not-local");
        assert.equal(fileSystem.filesystemAccessCount, 0);
        return;
      }
      if (response.type === "corpus.document") {
        assert.equal(response.content, "first");
        assert.equal(response.source, "host-folder");
        assert.deepEqual(fileSystem.documentReadPaths, [READABLE_DOCUMENT_PATH]);
        return;
      }
      assert.equal(response.type, "error");
      assert.ok(response.code === "path-outside-root" || response.code === "not-found");
      assert.equal(fileSystem.documentReadPaths.length, 0);
      const resolvedDocumentPath = fileSystem.resolvedDocumentPaths[0];
      if (resolvedDocumentPath !== undefined) {
        const resolvedPathIsSafe = isPathWithin(MODEL_ROOT, resolvedDocumentPath)
          && !isPathWithin(join(MODEL_ROOT, "_inbox"), resolvedDocumentPath);
        assert.equal(resolvedPathIsSafe, false);
      }
    }),
    { numRuns: 30 },
  );
});
