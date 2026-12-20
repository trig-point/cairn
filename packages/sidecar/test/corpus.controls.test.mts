import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileSymlinkSkip } from "../../../test-support/symlink.mts";
import { HostFolderCorpusReader } from "../src/corpus/index.ts";

// Test contract corrected because: documents are read from the host's folder (CAI-3913); a real
// link out of that folder is still refused.
void test("resolved document outside the corpus folder is refused", { skip: fileSymlinkSkip }, async () => {
  const root = await mkdtemp(join(tmpdir(), "cairn-corpus-controls-"));
  try {
    const folder = join(root, "corpus");
    await mkdir(join(folder, "docs"), { recursive: true });
    await writeFile(join(root, "outside.md"), "outside", "utf8");
    await symlink(join(root, "outside.md"), join(folder, "docs", "link.md"));
    const response = await new HostFolderCorpusReader({
      nodeId: "local",
      folder: { kind: "configured", path: folder },
      diagnostics: () => undefined,
    }).read({ type: "corpus.read", requestId: "control", nodeId: "local", relativePath: "docs/link.md" });
    assert.equal(response.type, "error");
    if (response.type === "error") assert.equal(response.code, "path-outside-root");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
