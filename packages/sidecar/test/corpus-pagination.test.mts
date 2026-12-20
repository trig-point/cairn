import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { CorpusListMessage, ServerMessage } from "@cairn/contract";
import { LocalCorpusReader } from "../src/corpus/index.ts";
import { linkDirectory } from "../../../test-support/symlink.mts";

const LOCAL_NODE_ID = "node-local";

type PaginationFixture = Readonly<{
  root: string;
  folder: string;
}>;

async function createPaginationFixture(): Promise<PaginationFixture> {
  const root = await mkdtemp(join(tmpdir(), "cairn-corpus-pagination-"));
  const folder = join(root, "authoring");
  await mkdir(join(folder, "_inbox"), { recursive: true });
  return { root, folder };
}

function folderListings(folder: string): LocalCorpusReader {
  return new LocalCorpusReader({ nodeId: LOCAL_NODE_ID, folder: { kind: "configured", path: folder }, diagnostics: () => undefined });
}

function listRequest(requestId: string, cursor?: string, prefix = "", limit = 500): CorpusListMessage {
  return {
    type: "corpus.list",
    requestId,
    nodeId: LOCAL_NODE_ID,
    ...(prefix.length === 0 ? {} : { prefix }),
    limit,
    ...(cursor === undefined ? {} : { cursor }),
  } as unknown as CorpusListMessage;
}

function readNextCursor(message: unknown): string | null {
  assert.ok(typeof message === "object" && message !== null);
  assert.ok("nextCursor" in message, "every listing page must state its continuation");
  const nextCursor = message.nextCursor;
  assert.ok(nextCursor === null || typeof nextCursor === "string");
  return nextCursor;
}

async function readAllDocumentPaths(
  reader: LocalCorpusReader,
  prefix = "",
): Promise<string[]> {
  const observedPaths: string[] = [];
  let cursor: string | undefined;
  for (let pageIndex = 0; pageIndex < 100; pageIndex += 1) {
    const response = await reader.list(listRequest(
      `all-documents-${prefix}-${String(pageIndex)}`,
      cursor,
      prefix,
    ));
    assert.equal(response.type, "corpus.listing");
    if (response.type !== "corpus.listing") return observedPaths;
    assert.ok(response.documents.length <= 500);
    observedPaths.push(...response.documents.map((document) => document.relativePath));
    if (response.nextCursor === null) return observedPaths;
    cursor = response.nextCursor;
  }
  assert.fail("document cursor chain did not terminate");
}

void test("a directory with 501 documents is the disjoint union of cursor pages", async () => {
  const fixture = await createPaginationFixture();
  try {
    await Promise.all(Array.from({ length: 501 }, async (_unused, documentIndex) => {
      const fileName = `document-${String(documentIndex).padStart(4, "0")}.md`;
      await writeFile(join(fixture.folder, fileName), `# ${fileName}\n`);
    }));
    const expectedPaths = (await readdir(fixture.folder))
      .filter((entryName) => entryName.endsWith(".md"))
      .sort();
    const reader = folderListings(fixture.folder);
    const observedPaths: string[] = [];
    let cursor: string | undefined;
    for (let pageIndex = 0; pageIndex < 10; pageIndex += 1) {
      const response = await reader.list(listRequest(`page-${String(pageIndex)}`, cursor));
      assert.equal(response.type, "corpus.listing");
      if (response.type !== "corpus.listing") return;
      assert.ok(response.documents.length <= 500);
      assert.equal(response.source, "host-folder");
      observedPaths.push(...response.documents.map((document) => document.relativePath));
      const nextCursor = readNextCursor(response);
      if (nextCursor === null) break;
      cursor = nextCursor;
    }
    assert.equal(new Set(observedPaths).size, observedPaths.length, "cursor pages must not overlap");
    assert.deepEqual(observedPaths.toSorted(), expectedPaths);
  } finally {
    await rm(fixture.root, { force: true, recursive: true });
  }
});

void test("canonical traversal skips directory aliases while explicit safe aliases remain usable", async () => {
  const fixture = await createPaginationFixture();
  const outsideDirectory = await mkdtemp(join(tmpdir(), "cairn-corpus-outside-"));
  try {
    const canonicalDirectory = join(fixture.folder, "canonical");
    await mkdir(join(canonicalDirectory, "level-1", "level-2", "level-3", "level-4", "level-5"), {
      recursive: true,
    });
    await writeFile(
      join(canonicalDirectory, "level-1", "level-2", "level-3", "level-4", "level-5", "deep.md"),
      "# Deep\n",
    );
    await linkDirectory(canonicalDirectory, join(fixture.folder, "safe-alias"));
    await linkDirectory(fixture.folder, join(canonicalDirectory, "ancestor-cycle"));
    await writeFile(join(outsideDirectory, "outside.md"), "# Outside\n");
    await linkDirectory(outsideDirectory, join(fixture.folder, "escape-alias"));

    const reader = folderListings(fixture.folder);
    const canonicalPaths = await readAllDocumentPaths(reader);
    assert.deepEqual(canonicalPaths, ["canonical/level-1/level-2/level-3/level-4/level-5/deep.md"]);
    const aliasPaths = await readAllDocumentPaths(reader, "safe-alias");
    assert.deepEqual(aliasPaths, ["safe-alias/level-1/level-2/level-3/level-4/level-5/deep.md"]);
    const escapeResponse = await reader.list(listRequest("escape-prefix", undefined, "escape-alias"));
    assert.deepEqual(escapeResponse, {
      type: "error",
      requestId: "escape-prefix",
      code: "path-outside-root",
      message: "The requested corpus path is outside the corpus folder",
    });
    await reader.close();
  } finally {
    await rm(fixture.root, { force: true, recursive: true });
    await rm(outsideDirectory, { force: true, recursive: true });
  }
});

function errorOf(response: ServerMessage): Readonly<{ code: string; message: string }> | ServerMessage["type"] {
  return response.type === "error" ? { code: response.code, message: response.message } : response.type;
}

void test("a cursor page after the folder moves is refused and its traversal is released", async () => {
  const rows = [
    // Renamed away: nothing is at the configured path any more.
    ["moved away", "corpus folder is missing", async (folder: string) => {
      await rename(folder, `${folder}-moved`);
    }],
    // Renamed away and recreated: the same path now names another directory.
    ["recreated", "corpus folder changed during the listing", async (folder: string) => {
      await rename(folder, `${folder}-moved`);
      await mkdir(folder);
      await writeFile(join(folder, "document-9.md"), "# Elsewhere\n");
    }],
  ] as const;
  for (const [name, reason, moveFolder] of rows) {
    const fixture = await createPaginationFixture();
    try {
      await writeFile(join(fixture.folder, "document-1.md"), "# One\n");
      await writeFile(join(fixture.folder, "document-2.md"), "# Two\n");
      const reader = folderListings(fixture.folder);
      const firstPage = await reader.list(listRequest("first", undefined, "", 1));
      const cursor = readNextCursor(firstPage);
      assert.ok(cursor !== null, name);
      await moveFolder(fixture.folder);
      assert.deepEqual(errorOf(await reader.list(listRequest("after-move", cursor, "", 1))), { code: "corpus-unavailable", message: reason }, name);
      // With the original folder back, a cursor that was only refused would serve the next page.
      await rm(fixture.folder, { force: true, recursive: true });
      await rename(`${fixture.folder}-moved`, fixture.folder);
      assert.deepEqual(errorOf(await reader.list(listRequest("after-restore", cursor, "", 1))), {
        code: "corpus-unavailable",
        message: "corpus traversal unknown-cursor",
      }, name);
      await reader.close();
    } finally {
      await rm(fixture.root, { force: true, recursive: true });
    }
  }
});
