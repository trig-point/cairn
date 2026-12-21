import assert from "node:assert/strict";
import { cp, mkdtemp, mkdir, readdir, readFile, realpath, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { serverMessageSchema } from "@cairn/contract";
import type {
  CorpusListMessage,
  CorpusPrefixListingMessage,
  CorpusPrefixesMessage,
  CorpusReadMessage,
  CorpusStatusMessage,
  ServerMessage,
} from "@cairn/contract";
import type { CairnConfig } from "@cairn/contract/config";
import { AGENT_PROFILE_DIRECTORY } from "@cairn/corpus-core/aidb-root";
import { fileSymlinkSkip, linkDirectory } from "../../../test-support/symlink.mts";
import {
  authoringFolderFor,
  createConfiguredCorpusReader,
  HostFolderCorpusReader,
  nodeFolderFileSystem,
  LocalCorpusReader,
  type CorpusFileSystem,
} from "../src/corpus/index.ts";

const LOCAL_NODE_ID = "node-local";

type CorpusFixture = Readonly<{
  root: string;
  folder: string;
}>;

// A host authoring folder with one document and an inbox entry that must never be listed.
async function createFixture(): Promise<CorpusFixture> {
  const root = await mkdtemp(join(tmpdir(), "cairn-corpus-test-"));
  const folder = join(root, "authoring");
  await mkdir(join(folder, "docs"), { recursive: true });
  await mkdir(join(folder, "_inbox"), { recursive: true });
  await writeFile(join(folder, "docs", "readme.md"), "folder content", "utf8");
  await writeFile(join(folder, "_inbox", "anything.md"), "quarantined", "utf8");
  return { root, folder };
}

function folderListings(folder: string, fileSystem?: CorpusFileSystem): LocalCorpusReader {
  return new LocalCorpusReader({
    nodeId: LOCAL_NODE_ID,
    folder: { kind: "configured", path: folder },
    ...(fileSystem === undefined ? {} : { fileSystem }),
    diagnostics: () => undefined,
  });
}

// The node seams the listing reader uses, so a test overrides only the call it is about.
const nodeListingFileSystem: CorpusFileSystem = {
  realpath,
  isReadableDirectory: async (path) => await nodeFolderFileSystem.isReadableDirectory(path),
  fileIdentity: async (path) => await nodeFolderFileSystem.fileIdentity(path),
  readFile: (path, encoding) => readFile(path, encoding),
  readdir: async (path) => readdir(path),
  stat: async (path) => stat(path),
};

function corpusRead(
  relativePath: string,
  requestId = "read-request",
  nodeId = LOCAL_NODE_ID,
): CorpusReadMessage {
  return { type: "corpus.read", requestId, nodeId, relativePath };
}

function corpusStatus(requestId = "status-request", nodeId = LOCAL_NODE_ID): CorpusStatusMessage {
  return { type: "corpus.status", requestId, nodeId };
}

function corpusList(
  prefix?: string,
  requestId = "list-request",
  nodeId = LOCAL_NODE_ID,
): CorpusListMessage {
  return {
    type: "corpus.list",
    requestId,
    nodeId,
    limit: 500,
    ...(prefix === undefined ? {} : { prefix }),
  };
}

function corpusPrefixes(
  prefix?: string,
  requestId = "prefixes-request",
  nodeId = LOCAL_NODE_ID,
): CorpusPrefixesMessage {
  return {
    type: "corpus.prefixes",
    requestId,
    nodeId,
    limit: 500,
    ...(prefix === undefined ? {} : { prefix }),
  };
}

void test("lists orchestration reports separately from older files named report", async () => {
  const fixture = await createFixture();
  const reader = folderListings(fixture.folder);
  const prefix = "_global/trig-point/cairn";
  const relativePath = `${prefix}/reports/2026-05-23-fleet-rollout-report.md`;
  const legacyPath = `${prefix}/2026-05-22-fleet-rollout-report.md`;
  try {
    await mkdir(join(fixture.folder, prefix, "reports"), { recursive: true });
    await writeFile(join(fixture.folder, relativePath), "---\nDataClass: internal\n---\n# Fleet rollout\n");
    await writeFile(join(fixture.folder, legacyPath), "# Rollout notes\n");
    const message = serverMessageSchema.parse(await reader.list(corpusList(prefix)));
    assert.equal(message.type, "corpus.listing");
    const documents = message.documents.map(({ relativePath, title, kind }) => ({ relativePath, title, kind }));
    documents.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
    assert.deepEqual(documents, [
      { relativePath: legacyPath, title: "Rollout notes", kind: "none" },
      { relativePath, title: "Fleet rollout", kind: "orchestration-report" },
    ]);
  } finally {
    await reader.close();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

void test("host corpus get and listings hide the profile and its aliases", async () => {
  const fixture = await createFixture();
  const reader = createConfiguredCorpusReader({
    nodeId: LOCAL_NODE_ID, authoringFolder: { kind: "configured", path: fixture.folder },
  });
  try {
    const profile = join(fixture.folder, AGENT_PROFILE_DIRECTORY);
    await mkdir(profile);
    await writeFile(join(profile, "approved.json"), "private state");
    await writeFile(join(profile, "example.md"), "# Private profile");
    await linkDirectory(profile, join(fixture.folder, "profile-alias"));
    assert.equal((await reader.read(corpusRead("docs/readme.md"))).type, "corpus.document");
    for (const prefix of [AGENT_PROFILE_DIRECTORY, AGENT_PROFILE_DIRECTORY.toUpperCase(), "profile-alias"]) {
      const read = await reader.read(corpusRead(`${prefix}/approved.json`));
      assert.equal(read.type === "error" && read.code, "not-found");
      const listing = await reader.list(corpusList(prefix));
      assert.deepEqual(listing.type === "corpus.listing" && listing.documents, []);
    }
    const listing = await reader.list(corpusList());
    assert.deepEqual(listing.type === "corpus.listing" && listing.documents.map((entry) => entry.relativePath), ["docs/readme.md"]);
    const prefixes = await reader.prefixes(corpusPrefixes());
    assert.deepEqual(prefixes.type === "corpus.prefixListing" && prefixes.prefixes.map((entry) => entry.relativePath), ["docs"]);
  } finally {
    await reader.close?.();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

void test("host corpus readers hide the reserved knowledge folder and its aliases", async () => {
  const fixture = await createFixture();
  const reader = createConfiguredCorpusReader({
    nodeId: LOCAL_NODE_ID, authoringFolder: { kind: "configured", path: fixture.folder },
  });
  try {
    const knowledgeFolder = join(fixture.folder, "_Knowledge");
    await mkdir(knowledgeFolder);
    await writeFile(join(knowledgeFolder, "observations.jsonl"), '{"evidence":"private"}\n');
    await writeFile(join(knowledgeFolder, "record.md"), "# Private log\n");
    await linkDirectory(knowledgeFolder, join(fixture.folder, "knowledge-alias"));

    assert.equal((await reader.read(corpusRead("docs/readme.md"))).type, "corpus.document");
    for (const prefix of ["_knowledge", "_Knowledge", "_KNOWLEDGE", "knowledge-alias"]) {
      assert.equal(errorCode(await reader.read(corpusRead(`${prefix}/observations.jsonl`))), "not-found");
      const listing = await reader.list(corpusList(prefix));
      assert.deepEqual(listing.type === "corpus.listing" && listing.documents, []);
      const prefixes = await reader.prefixes(corpusPrefixes(prefix));
      assert.deepEqual(prefixes.type === "corpus.prefixListing" && prefixes.prefixes, []);
    }
    const listing = await reader.list(corpusList());
    assert.deepEqual(listing.type === "corpus.listing" &&
      listing.documents.map((document) => document.relativePath), ["docs/readme.md"]);
    const prefixes = await reader.prefixes(corpusPrefixes());
    assert.deepEqual(prefixes.type === "corpus.prefixListing" &&
      prefixes.prefixes.map((entry) => entry.relativePath), ["docs"]);
  } finally {
    await reader.close?.();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

// Test contract corrected because: pagination now exposes explicit continuation and provisional
// count state without scanning or buffering the complete corpus.
async function readAllPrefixPages(
  reader: LocalCorpusReader,
  prefix: string,
  requestId: string,
): Promise<readonly CorpusPrefixListingMessage[]> {
  const pages: CorpusPrefixListingMessage[] = [];
  let cursor: string | undefined;
  for (let pageIndex = 0; pageIndex < 100; pageIndex += 1) {
    const response = await reader.prefixes({
      ...corpusPrefixes(prefix, `${requestId}-${String(pageIndex)}`),
      ...(cursor === undefined ? {} : { cursor }),
    });
    assert.equal(response.type, "corpus.prefixListing");
    if (response.type !== "corpus.prefixListing") throw new Error("expected prefix listing");
    pages.push(response);
    if (response.nextCursor === null) return pages;
    cursor = response.nextCursor;
  }
  throw new Error("prefix pagination did not terminate");
}

function exactPrefixCounts(
  pages: readonly CorpusPrefixListingMessage[],
): ReadonlyArray<Readonly<{
  relativePath: string;
  documentCount: number;
}>> {
  const counts = new Map<string, number>();
  for (const page of pages) {
    for (const prefix of page.prefixes) {
      if (prefix.countComplete) counts.set(prefix.relativePath, prefix.documentCount);
    }
  }
  return [...counts]
    .map(([relativePath, documentCount]) => ({ relativePath, documentCount }))
    .toSorted((first, second) => first.relativePath.localeCompare(second.relativePath));
}

void test("corpus prefixes refuses an escaping symlink prefix", async () => {
  const fixture = await createFixture();
  const outsideDirectory = join(fixture.root, "outside-prefix");
  try {
    await mkdir(outsideDirectory);
    await linkDirectory(outsideDirectory, join(fixture.folder, "escape"));
    assert.deepEqual(await folderListings(fixture.folder).prefixes(corpusPrefixes("escape", "prefix-symlink")), {
      type: "error",
      requestId: "prefix-symlink",
      code: "path-outside-root",
      message: "The requested corpus path is outside the corpus folder",
    });
  } finally {
    await rm(fixture.root, { force: true, recursive: true });
  }
});

void test("corpus prefixes returns immediate child counts and omits _inbox", async () => {
  const fixture = await createFixture();
  try {
    await mkdir(join(fixture.folder, "guides", "nested"), { recursive: true });
    await mkdir(join(fixture.folder, "notes"), { recursive: true });
    await writeFile(join(fixture.folder, "guides", "one.md"), "# One\n", "utf8");
    await writeFile(join(fixture.folder, "guides", "nested", "two.md"), "# Two\n", "utf8");
    if (process.platform !== "win32") {
      await writeFile(join(fixture.folder, "guides", "invalid\\name.md"), "# Invalid\n", "utf8");
    }
    await writeFile(join(fixture.folder, "notes", "one.md"), "# One\n", "utf8");
    await writeFile(join(fixture.folder, "notes", "two.md"), "# Two\n", "utf8");
    await writeFile(join(fixture.folder, "notes", "three.md"), "# Three\n", "utf8");
    const reader = folderListings(fixture.folder);
    const pages = await readAllPrefixPages(reader, "", "prefix-counts");
    assert.equal(pages[0]?.directDocumentCount, 0);
    assert.deepEqual(exactPrefixCounts(pages), [
      { relativePath: "docs", documentCount: 1 },
      { relativePath: "guides", documentCount: 2 },
      { relativePath: "notes", documentCount: 3 },
    ]);
    assert.equal(pages.at(-1)?.countsComplete, true);
    assert.equal(pages.at(-1)?.truncated, false);
    const nestedPages = await readAllPrefixPages(reader, "guides", "nested-prefixes");
    assert.equal(nestedPages.at(-1)?.directDocumentCount, 1);
    assert.deepEqual(exactPrefixCounts(nestedPages), [
      { relativePath: "guides/nested", documentCount: 1 },
    ]);
  } finally {
    await rm(fixture.root, { force: true, recursive: true });
  }
});

function errorCode(response: ServerMessage): string {
  assert.equal(response.type, "error");
  if (response.type !== "error") {
    throw new Error("expected an error response");
  }
  return response.code;
}

function hostConfig(corpusRoot: string, authoringRoot: string | undefined, canonicalNodeId = LOCAL_NODE_ID): CairnConfig {
  return {
    daemon: { nodeId: LOCAL_NODE_ID },
    corpus: { canonicalNodeId, ...(authoringRoot === undefined ? {} : { authoringRoot }) },
    paths: { corpusRoot },
  } as unknown as CairnConfig;
}

void test("documents and listings come from the host's authoring folder, with their source and read time", async () => {
  const fixture = await createFixture();
  try {
    // A stale snapshot beside the folder, as an older install left it, must not be what is served.
    await mkdir(join(fixture.root, "snapshots", "a".repeat(40), "docs"), { recursive: true });
    await writeFile(join(fixture.root, "snapshots", "a".repeat(40), "docs", "stale-only.md"), "# Stale\n", "utf8");
    await writeFile(join(fixture.folder, "docs", "host-only.md"), "# Written on the host\n", "utf8");
    const reader = createConfiguredCorpusReader({
      nodeId: LOCAL_NODE_ID,
      authoringFolder: authoringFolderFor(hostConfig(fixture.root, fixture.folder)),
    });
    const readStartedAt = Date.now();
    const document = await reader.read(corpusRead("docs/readme.md"));
    const listing = await reader.list(corpusList());
    const prefixes = await reader.prefixes(corpusPrefixes());
    assert.equal(document.type, "corpus.document");
    assert.equal(listing.type, "corpus.listing");
    assert.equal(prefixes.type, "corpus.prefixListing");
    if (document.type !== "corpus.document" || listing.type !== "corpus.listing" || prefixes.type !== "corpus.prefixListing") return;
    assert.deepEqual(
      { content: document.content, source: document.source, keys: Object.keys(document).toSorted() },
      {
        content: "folder content",
        source: "host-folder",
        keys: ["content", "readAt", "relativePath", "requestId", "source", "type"],
      },
    );
    assert.deepEqual(listing.documents.map((entry) => entry.relativePath).toSorted(), ["docs/host-only.md", "docs/readme.md"]);
    assert.deepEqual([listing.source, prefixes.source, "snapshot" in listing, "freshness" in prefixes], ["host-folder", "host-folder", false, false]);
    for (const readAt of [document.readAt, listing.readAt, prefixes.readAt]) {
      assert.ok(Date.parse(readAt) >= readStartedAt && Date.parse(readAt) <= Date.now(), readAt);
    }
    await reader.close?.();
  } finally {
    await rm(fixture.root, { force: true, recursive: true });
  }
});

void test("a folder that cannot be served is corpus-unavailable with its reason", async () => {
  const root = await mkdtemp(join(tmpdir(), "cairn-corpus-unavailable-"));
  try {
    const rows = [
      ["unconfigured", hostConfig(root, undefined), "corpus.authoringRoot is not configured"],
      ["missing", hostConfig(root, join(root, "missing")), "corpus folder is missing"],
      ["elsewhere", hostConfig(root, root, "node-host"), "the corpus folder is on node-host"],
      ["not-a-directory", hostConfig(root, join(root, "folder-file")), "corpus folder is not a directory"],
      ["unreadable", hostConfig(root, root), "corpus folder is unreadable"],
    ] as const;
    await writeFile(join(root, "folder-file"), "not a folder", "utf8");
    const refuseFolder = () => Promise.reject(Object.assign(new Error("EACCES folder"), { code: "EACCES" }));
    const unreadableFolder = { ...nodeFolderFileSystem, isReadableDirectory: refuseFolder };
    const unreadableListing = { ...nodeListingFileSystem, isReadableDirectory: refuseFolder };
    for (const [name, config, reason] of rows) {
      const options = { nodeId: LOCAL_NODE_ID, folder: authoringFolderFor(config), diagnostics: () => undefined };
      const reader = new HostFolderCorpusReader({ ...options, ...(name === "unreadable" ? { fileSystem: unreadableFolder } : {}) });
      const listings = new LocalCorpusReader({ ...options, ...(name === "unreadable" ? { fileSystem: unreadableListing } : {}) });
      const expected = { type: "error", code: "corpus-unavailable", message: reason, requestId: name };
      assert.deepEqual(await reader.status(corpusStatus(name)), expected, name);
      assert.deepEqual(await reader.read(corpusRead("docs/readme.md", name)), expected, name);
      assert.deepEqual(await listings.list(corpusList(undefined, name)), expected, name);
      assert.deepEqual(await listings.prefixes(corpusPrefixes(undefined, name)), expected, name);
    }
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

void test("a rename replacement during a read returns the whole new document", async () => {
  const root = await mkdtemp(join(tmpdir(), "cairn-corpus-replace-"));
  const documentPath = join(root, "docs", "readme.md");
  const oldContent = "old ".repeat(50_000);
  const newContent = "new ".repeat(80_000);
  try {
    await mkdir(join(root, "docs"), { recursive: true });
    await writeFile(documentPath, oldContent, "utf8");
    const resolvedDocumentPath = await realpath(documentPath);
    let documentResolutions = 0;
    const reader = new HostFolderCorpusReader({
      nodeId: LOCAL_NODE_ID,
      folder: { kind: "configured", path: root },
      fileSystem: {
        ...nodeFolderFileSystem,
        realpath: async (path) => {
          const resolvedPath = await realpath(path);
          if (resolvedPath !== resolvedDocumentPath || (documentResolutions += 1) !== 2) return resolvedPath;
          // The writer's replacement lands after the old file was read and before the reader confirms it.
          const stagedPath = join(root, "docs", ".staged.tmp");
          await writeFile(stagedPath, newContent, "utf8");
          await rename(stagedPath, documentPath);
          return resolvedPath;
        },
      },
      diagnostics: () => undefined,
    });
    const response = await reader.read(corpusRead("docs/readme.md"));
    assert.equal(response.type, "corpus.document");
    if (response.type !== "corpus.document") return;
    assert.ok(response.content === newContent, `read ${String(response.content.length)} characters, not the whole new document`);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

void test("a link swapped in after the folder checks is not followed out of the folder", { skip: fileSymlinkSkip }, async () => {
  const root = await mkdtemp(join(tmpdir(), "cairn-corpus-swap-"));
  const folderPath = join(root, "authoring");
  const outsidePath = join(root, "outside");
  try {
    await mkdir(join(folderPath, "docs"), { recursive: true });
    await mkdir(outsidePath, { recursive: true });
    await writeFile(join(folderPath, "docs", "readme.md"), "inside", "utf8");
    await writeFile(join(outsidePath, "readme.md"), "outside secret", "utf8");
    const resolvedDocumentPath = await realpath(join(folderPath, "docs", "readme.md"));
    let swapped = false;
    const reader = new HostFolderCorpusReader({
      nodeId: LOCAL_NODE_ID,
      folder: { kind: "configured", path: folderPath },
      fileSystem: {
        ...nodeFolderFileSystem,
        realpath: async (path) => {
          const resolvedPath = await realpath(path);
          if (resolvedPath === resolvedDocumentPath && !swapped) {
            swapped = true;
            await rename(join(folderPath, "docs"), join(folderPath, "docs-real"));
            await symlink(outsidePath, join(folderPath, "docs"), "dir");
          }
          return resolvedPath;
        },
      },
      diagnostics: () => undefined,
    });
    const response = await reader.read(corpusRead("docs/readme.md"));
    assert.deepEqual(
      [response.type, response.type === "error" ? response.code : response.type === "corpus.document" ? response.content : ""],
      ["error", "path-outside-root"],
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

void test("lists titled documents in the folder and omits redacted aliases", { skip: fileSymlinkSkip }, async () => {
  const fixture = await createFixture();
  const modifiedAt = new Date("2026-09-15T12:34:56.000Z");
  try {
    const inboxTarget = join(fixture.folder, "inbox-target");
    await mkdir(inboxTarget, { recursive: true });
    await writeFile(join(inboxTarget, "anything.md"), "quarantined", "utf8");
    await writeFile(join(inboxTarget, "root-secret.md"), "quarantined", "utf8");
    await rm(join(fixture.folder, "_inbox"), { force: true, recursive: true });
    await symlink(inboxTarget, join(fixture.folder, "_inbox"), "dir");
    const nestedDirectory = join(fixture.folder, "nested", "deeper");
    await mkdir(nestedDirectory, { recursive: true });
    const guidePath = join(nestedDirectory, "child-guide.md");
    const notesPath = join(nestedDirectory, "heading-notes.md");
    await writeFile(
      guidePath,
      "---\ntitle: Frontmatter guide\n---\n# Heading that should not win\n",
      "utf8",
    );
    await writeFile(notesPath, "# Heading notes\n\nBody\n", "utf8");
    await utimes(guidePath, modifiedAt, modifiedAt);
    await utimes(notesPath, modifiedAt, modifiedAt);
    await symlink(
      join(fixture.folder, "_inbox", "anything.md"),
      join(nestedDirectory, "redacted-alias.md"),
    );
    if (process.platform !== "win32") {
      await writeFile(join(fixture.folder, "invalid\\name.md"), "invalid", "utf8");
      await writeFile(join(fixture.folder, "C:invalid.md"), "invalid", "utf8");
    }
    const readmePath = join(fixture.folder, "docs", "readme.md");
    const readmeFixtureTime = new Date("2026-09-14T12:34:56.000Z");
    await utimes(readmePath, readmeFixtureTime, readmeFixtureTime);
    const readmeModifiedAt = (await stat(readmePath)).mtime.toISOString();
    const resolvedFolder = await realpath(fixture.folder);
    const reader = folderListings(fixture.folder, {
      ...nodeListingFileSystem,
      openDirectory: async (path) => {
        const entryNames = [...await readdir(path)].sort((firstName, secondName) => {
          if (path === resolvedFolder && firstName === "nested") return -1;
          if (path === resolvedFolder && secondName === "nested") return 1;
          return firstName.localeCompare(secondName);
        });
        let entryIndex = 0;
        return {
          read: () => Promise.resolve(entryNames[entryIndex++] ?? null),
          close: () => Promise.resolve(),
        };
      },
    });
    const response = await reader.list(corpusList());
    assert.equal(response.type, "corpus.listing");
    if (response.type !== "corpus.listing") return;
    assert.equal(response.documents[0]?.relativePath, "nested/deeper/child-guide.md");
    assert.deepEqual(
      response.documents.toSorted((first, second) => first.relativePath.localeCompare(second.relativePath)),
      [
      {
        relativePath: "docs/readme.md",
        title: "readme.md",
        kind: "none",
        modifiedAt: readmeModifiedAt,
      },
      {
        relativePath: "nested/deeper/child-guide.md",
        title: "Frontmatter guide",
        kind: "guide",
        modifiedAt: modifiedAt.toISOString(),
      },
      {
        relativePath: "nested/deeper/heading-notes.md",
        title: "Heading notes",
        kind: "notes",
        modifiedAt: modifiedAt.toISOString(),
      },
      ],
    );
    assert.equal(response.truncated, false);
    assert.equal(response.documents.some((document) => document.relativePath.includes("inbox")), false);

    const nestedResponse = await reader.list(corpusList("nested"));
    assert.equal(nestedResponse.type, "corpus.listing");
    if (nestedResponse.type !== "corpus.listing") return;
    assert.deepEqual(
      nestedResponse.documents
        .map((document) => document.relativePath)
        .toSorted(),
      ["nested/deeper/child-guide.md", "nested/deeper/heading-notes.md"],
    );
  } finally {
    await rm(fixture.root, { force: true, recursive: true });
  }
});

void test("surfaces an _inbox realpath failure instead of weakening redaction", async () => {
  const fixture = await createFixture();
  try {
    const reader = folderListings(fixture.folder, {
      ...nodeListingFileSystem,
      realpath: async (path) => {
        if (basename(path) === "_inbox") {
          throw Object.assign(new Error("EACCES inbox realpath"), { code: "EACCES" });
        }
        return await realpath(path);
      },
    });
    const response = await reader.list(corpusList("", "inbox-realpath-failure"));
    assert.equal(errorCode(response), "corpus-unavailable");
  } finally {
    await rm(fixture.root, { force: true, recursive: true });
  }
});

void test("a folder replaced or removed while a page is read refuses that page", async () => {
  const rows = [
    ["replaced", true, "corpus folder changed during the listing"],
    ["removed", false, "corpus folder is missing"],
  ] as const;
  for (const [name, recreate, reason] of rows) {
    const fixture = await createFixture();
    try {
      let moved = false;
      // The swap lands after the folder checks and before the walk reads its first directory.
      const reader = folderListings(fixture.folder, {
        ...nodeListingFileSystem,
        readdir: async (path) => {
          if (!moved) {
            moved = true;
            await rename(fixture.folder, `${fixture.folder}-moved`);
            if (recreate) await cp(`${fixture.folder}-moved`, fixture.folder, { recursive: true });
          }
          return await readdir(path);
        },
      });
      const response = await reader.list(corpusList(undefined, name));
      assert.equal(response.type === "error" ? response.message : response.type, reason, name);
    } finally {
      await rm(fixture.root, { force: true, recursive: true });
    }
  }
});
