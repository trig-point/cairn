import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  open as openFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import fc from "fast-check";
import {
  ClaudeFileReaderError,
  readClaudeSessionAfter,
  readClaudeSessionBackwards,
  type ClaudeFileSystem,
  type ClaudeRawRecord,
} from "../src/transcript/claude/file-reader.ts";

const SESSION_ID = "00000000-0000-4000-8000-000000000001";

type SessionFixture = Readonly<{
  claudeHome: string;
  sessionPath: string;
}>;

async function withClaudeHome(
  contents: string | undefined,
  run: (fixture: SessionFixture) => Promise<void>,
): Promise<void> {
  const claudeHome = await mkdtemp(join(tmpdir(), "cairn-claude-reader-"));
  const projectDirectory = join(claudeHome, "projects", "test-project");
  const sessionPath = join(projectDirectory, `${SESSION_ID}.jsonl`);
  await mkdir(projectDirectory, { recursive: true });
  if (contents !== undefined) {
    await writeFile(sessionPath, contents);
  }
  try {
    await run({ claudeHome, sessionPath });
  } finally {
    await rm(claudeHome, { recursive: true, force: true });
  }
}

function trackFileReads(beforeOpen?: (filePath: string) => Promise<void>): Readonly<{
  fileSystem: ClaudeFileSystem;
  openCount: () => number;
  readCount: () => number;
}> {
  let openedFiles = 0;
  let readCalls = 0;
  const fileSystem = {
    readdir,
    lstat,
    stat,
    open: async (filePath: string) => {
      openedFiles += 1;
      await beforeOpen?.(filePath);
      const fileHandle = await openFile(filePath, "r");
      return {
        stat: () => fileHandle.stat({ bigint: true }),
        read: (buffer: Buffer, offset: number, length: number, position: number | null) => {
          readCalls += 1;
          return fileHandle.read(buffer, offset, length, position);
        },
        close: () => fileHandle.close(),
      };
    },
  } as unknown as ClaudeFileSystem;
  return {
    fileSystem,
    openCount: () => openedFiles,
    readCount: () => readCalls,
  };
}

void test("invalid session ids are refused before any filesystem call", async () => {
  let filesystemCalls = 0;
  const fileSystem = {
    readdir: (): Promise<never> => {
      filesystemCalls += 1;
      return Promise.reject(new Error("filesystem call"));
    },
    open: (): Promise<never> => {
      filesystemCalls += 1;
      return Promise.reject(new Error("filesystem call"));
    },
    stat: (): Promise<never> => {
      filesystemCalls += 1;
      return Promise.reject(new Error("filesystem call"));
    },
    lstat: (): Promise<never> => {
      filesystemCalls += 1;
      return Promise.reject(new Error("filesystem call"));
    },
  } as ClaudeFileSystem;

  for (const sessionId of [`${SESSION_ID}/extra`, "..", `${SESSION_ID}*`]) {
    await assert.rejects(
      readClaudeSessionBackwards({ claudeHome: "/unused", sessionId, fileSystem }),
      (error: unknown) => error instanceof ClaudeFileReaderError && error.code === "invalid-payload",
    );
  }
  assert.equal(filesystemCalls, 0);
});

void test("backward paging reaches a first record larger than the starting block", async () => {
  const largeRecord = `record:${"x".repeat(1_300_000)}`;
  await withClaudeHome(`${largeRecord}\nlatest\n`, async ({ claudeHome }) => {
    const newestPage = await readClaudeSessionBackwards({
      claudeHome,
      sessionId: SESSION_ID,
      limit: 1,
      blockSize: 32,
    });
    const fileBytes = Buffer.from(`${largeRecord}\nlatest\n`, "utf8");
    const expectedAnchorBytes = fileBytes.subarray(Math.max(0, fileBytes.length - 4096));
    assert.equal(newestPage.followCursor.anchor, createHash("sha256").update(expectedAnchorBytes).digest("hex"));
    assert.deepEqual(newestPage.records.map((record) => record.raw), ["latest"]);
    assert.equal(newestPage.reachedStart, false);

    const firstPage = await readClaudeSessionBackwards({
      claudeHome,
      sessionId: SESSION_ID,
      cursor: newestPage.beforeCursor,
      limit: 1,
      blockSize: 32,
    });
    assert.deepEqual(firstPage.records.map((record) => record.raw), [largeRecord]);
    assert.equal(firstPage.reachedStart, true);
  });
});

void test("a same-inode rewrite before the cursor is reported as stale", async () => {
  await withClaudeHome("before\n", async ({ claudeHome, sessionPath }) => {
    const initialPage = await readClaudeSessionBackwards({ claudeHome, sessionId: SESSION_ID });
    const originalIdentity = await stat(sessionPath, { bigint: true });
    assert.equal(initialPage.followCursor.offset, 7);
    await writeFile(sessionPath, "replacement line\n");
    const rewrittenIdentity = await stat(sessionPath, { bigint: true });
    assert.deepEqual([rewrittenIdentity.dev, rewrittenIdentity.ino], [originalIdentity.dev, originalIdentity.ino]);
    assert.ok(rewrittenIdentity.size >= initialPage.followCursor.offset);

    await assert.rejects(
      readClaudeSessionAfter({ claudeHome, sessionId: SESSION_ID, cursor: initialPage.followCursor }),
      (error: unknown) => error instanceof ClaudeFileReaderError && error.code === "cursor-stale",
    );
  });
});

void test("a same-length rewrite before the cursor is reported as stale", async () => {
  const originalContents = "first\nsecond\n";
  await withClaudeHome(originalContents, async ({ claudeHome, sessionPath }) => {
    const initialPage = await readClaudeSessionBackwards({ claudeHome, sessionId: SESSION_ID });
    const originalIdentity = await stat(sessionPath, { bigint: true });
    await writeFile(sessionPath, "other\nsecond\n");
    const rewrittenPrefixIdentity = await stat(sessionPath, { bigint: true });
    assert.equal(Number(rewrittenPrefixIdentity.size), initialPage.followCursor.offset);
    assert.deepEqual([rewrittenPrefixIdentity.dev, rewrittenPrefixIdentity.ino], [originalIdentity.dev, originalIdentity.ino]);
    await writeFile(sessionPath, "third\n", { flag: "a" });
    const rewrittenIdentity = await stat(sessionPath, { bigint: true });
    assert.deepEqual([rewrittenIdentity.dev, rewrittenIdentity.ino], [originalIdentity.dev, originalIdentity.ino]);
    assert.equal(initialPage.followCursor.offset, Number(originalIdentity.size));

    await assert.rejects(
      readClaudeSessionAfter({ claudeHome, sessionId: SESSION_ID, cursor: initialPage.followCursor }),
      (error: unknown) => error instanceof ClaudeFileReaderError && error.code === "cursor-stale",
    );
  });
});

void test("following holds a half-written final line until its newline arrives", async () => {
  await withClaudeHome("complete\n", async ({ claudeHome, sessionPath }) => {
    const initialPage = await readClaudeSessionBackwards({ claudeHome, sessionId: SESSION_ID });
    await writeFile(sessionPath, "half-written", { flag: "a" });

    const partial = await readClaudeSessionAfter({
      claudeHome,
      sessionId: SESSION_ID,
      cursor: initialPage.followCursor,
    });
    assert.deepEqual(partial.records, []);
    assert.equal(partial.cursor.offset, initialPage.followCursor.offset);

    await writeFile(sessionPath, " line\n", { flag: "a" });
    const completed = await readClaudeSessionAfter({
      claudeHome,
      sessionId: SESSION_ID,
      cursor: partial.cursor,
    });
    assert.deepEqual(completed.records.map((record) => record.raw), ["half-written line"]);
  });
});

void test("a file shorter than the cursor is reported as replaced", async () => {
  await withClaudeHome("first\nsecond\n", async ({ claudeHome, sessionPath }) => {
    const initialPage = await readClaudeSessionBackwards({ claudeHome, sessionId: SESSION_ID });
    await writeFile(sessionPath, "x\n");

    await assert.rejects(
      readClaudeSessionAfter({ claudeHome, sessionId: SESSION_ID, cursor: initialPage.followCursor }),
      (error: unknown) => error instanceof ClaudeFileReaderError && error.code === "cursor-stale",
    );
  });
});

void test("CONTROL: a new identity with a matching prefix is reported as replaced", async () => {
  const contents = "before\n";
  await withClaudeHome(contents, async ({ claudeHome, sessionPath }) => {
    const initialPage = await readClaudeSessionBackwards({ claudeHome, sessionId: SESSION_ID });
    const oldPath = `${sessionPath}.old`;
    await rename(sessionPath, oldPath);
    await writeFile(sessionPath, contents);
    const oldIdentity = await stat(oldPath, { bigint: true });
    const newIdentity = await stat(sessionPath, { bigint: true });
    assert.notDeepEqual([oldIdentity.dev, oldIdentity.ino], [newIdentity.dev, newIdentity.ino]);
    assert.equal(Number(newIdentity.size), initialPage.followCursor.offset);
    assert.equal(
      initialPage.followCursor.anchor,
      createHash("sha256").update(Buffer.from(contents)).digest("hex"),
    );

    await assert.rejects(
      readClaudeSessionAfter({ claudeHome, sessionId: SESSION_ID, cursor: initialPage.followCursor }),
      (error: unknown) => error instanceof ClaudeFileReaderError && error.code === "cursor-stale",
    );
  });
});

void test(
  "a session symlink outside projects is refused without opening its target",
  { skip: process.platform === "win32" ? "Creating symlinks on Windows requires privileges" : false },
  async () => {
    const outsideDirectory = await mkdtemp(join(tmpdir(), "cairn-claude-reader-outside-"));
    try {
      const outsidePath = join(outsideDirectory, "outside.jsonl");
      await writeFile(outsidePath, "outside record\n");
      await withClaudeHome(undefined, async ({ claudeHome, sessionPath }) => {
        await symlink(outsidePath, sessionPath);
        const tracked = trackFileReads();

        await assert.rejects(
          readClaudeSessionBackwards({ claudeHome, sessionId: SESSION_ID, fileSystem: tracked.fileSystem }),
          (error: unknown) => error instanceof ClaudeFileReaderError && error.code === "not-found",
        );
        assert.equal(tracked.openCount(), 0);
        assert.equal(tracked.readCount(), 0);
      });
    } finally {
      await rm(outsideDirectory, { recursive: true, force: true });
    }
  },
);

void test(
  "a symlinked project directory is refused without opening its session",
  { skip: process.platform === "win32" ? "Creating symlinks on Windows requires privileges" : false },
  async () => {
    const outsideDirectory = await mkdtemp(join(tmpdir(), "cairn-claude-reader-outside-"));
    try {
      const outsideSessionPath = join(outsideDirectory, `${SESSION_ID}.jsonl`);
      await writeFile(outsideSessionPath, "outside record\n");
      await withClaudeHome(undefined, async ({ claudeHome }) => {
        const projectPath = join(claudeHome, "projects", "test-project");
        await rm(projectPath, { recursive: true, force: true });
        await symlink(outsideDirectory, projectPath, "dir");
        assert.equal((await lstat(projectPath)).isSymbolicLink(), true);
        const tracked = trackFileReads();

        await assert.rejects(
          readClaudeSessionBackwards({ claudeHome, sessionId: SESSION_ID, fileSystem: tracked.fileSystem }),
          (error: unknown) => error instanceof ClaudeFileReaderError && error.code === "not-found",
        );
        assert.equal(tracked.openCount(), 0);
        assert.equal(tracked.readCount(), 0);
      });
    } finally {
      await rm(outsideDirectory, { recursive: true, force: true });
    }
  },
);

void test("a missing session file is reported as typed not-found", async () => {
  await withClaudeHome(undefined, async ({ claudeHome }) => {
    await assert.rejects(
      readClaudeSessionBackwards({ claudeHome, sessionId: SESSION_ID }),
      (error: unknown) => error instanceof ClaudeFileReaderError && error.code === "not-found",
    );
  });
});

void test("Property: repeated backward pages match one forward split and omit an unfinished tail", async () => {
  const lineLengths = fc.array(fc.integer({ min: 0, max: 200 }), { minLength: 1, maxLength: 12 });
  await fc.assert(
    fc.asyncProperty(
      lineLengths,
      fc.integer({ min: 1, max: 64 }),
      fc.integer({ min: 1, max: 5 }),
      fc.boolean(),
      fc.integer({ min: 0, max: 200 }),
      async (lengths, blockSize, pageLimit, appendPartial, partialLength) => {
        const completeRecords = lengths.map((length, index) => `${index}:${"x".repeat(length)}`);
        const partialRecord = `tail:${"z".repeat(partialLength)}`;
        const source = `${completeRecords.map((record) => `${record}\n`).join("")}${appendPartial ? partialRecord : ""}`;
        await withClaudeHome(source, async ({ claudeHome }) => {
          const newestFirst: ClaudeRawRecord[] = [];
          let page = await readClaudeSessionBackwards({
            claudeHome,
            sessionId: SESSION_ID,
            limit: pageLimit,
            blockSize,
          });
          newestFirst.push(...page.records);
          while (!page.reachedStart) {
            const previousOffset = page.beforeCursor.offset;
            page = await readClaudeSessionBackwards({
              claudeHome,
              sessionId: SESSION_ID,
              cursor: page.beforeCursor,
              limit: pageLimit,
              blockSize,
            });
            assert.ok(page.beforeCursor.offset < previousOffset);
            newestFirst.push(...page.records);
          }

          const actual = newestFirst.reverse();
          const expected = source.split("\n").slice(0, -1);
          const expectedPositions: Array<readonly [number, number]> = [];
          let nextStart = 0;
          for (const record of expected) {
            const recordEnd = nextStart + Buffer.byteLength(record, "utf8");
            expectedPositions.push([nextStart, recordEnd]);
            nextStart = recordEnd + 1;
          }

          assert.deepEqual(actual.map((record) => record.raw), expected);
          assert.deepEqual(
            actual.map((record) => [record.startOffset, record.endOffset]),
            expectedPositions,
          );
        });
      },
    ),
    { numRuns: 12 },
  );
});
