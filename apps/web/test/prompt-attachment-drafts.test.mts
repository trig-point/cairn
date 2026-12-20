import assert from "node:assert/strict";
import test from "node:test";

import { heldImageSendOutcome, type RecentSend } from "../src/features/agent/surfaceState.ts";
import type { DraftAttachment } from "../src/features/send/attachments.ts";
import { DraftImageList, type ImageFile } from "../src/features/send/draftImages.ts";

type PendingRead = Readonly<{
  file: ImageFile;
  existing: readonly DraftAttachment[];
  finish: () => void;
  refuse: (line: string) => void;
  fail: () => void;
}>;

/** A list whose reads finish only when the test says so, with every preview URL accounted for. */
function controlledList(): Readonly<{
  list: DraftImageList;
  reads: PendingRead[];
  liveUrls: Set<string>;
  nextRead: () => Promise<PendingRead>;
}> {
  const reads: PendingRead[] = [];
  const liveUrls = new Set<string>();
  const readWaiters: Array<() => void> = [];
  let urlNumber = 0;
  const list = new DraftImageList(
    {
      create: () => {
        urlNumber += 1;
        const url = `blob:preview-${String(urlNumber)}`;
        liveUrls.add(url);
        return url;
      },
      revoke: (url) => {
        assert.equal(liveUrls.delete(url), true, `revoked twice or never created: ${url}`);
      },
    },
    (file, existing, createPreviewUrl) => new Promise((resolve, reject) => {
      reads.push({
        file,
        existing,
        finish: () => resolve({
          id: `draft-${String(file.name)}`,
          name: String(file.name),
          byteLength: 8,
          imageType: "png",
          data: `data-${String(file.name)}`,
          previewUrl: createPreviewUrl(file),
        }),
        refuse: (line) => resolve(line),
        fail: () => reject(new Error("read failed")),
      });
      readWaiters.shift()?.();
    }),
  );
  const nextRead = async (): Promise<PendingRead> => {
    const index = reads.length;
    if (reads[index] === undefined) {
      await new Promise<void>((resolve) => {
        readWaiters.push(resolve);
      });
    }
    const read = reads[index];
    if (read === undefined) {
      throw new Error("no read started");
    }
    return read;
  };
  return { list, reads, liveUrls, nextRead };
}

function imageFile(name: string): ImageFile {
  return Object.assign(new Blob([name]), { name });
}

function names(list: DraftImageList): string[] {
  return list.snapshot.drafts.map((draft) => draft.name);
}

void test("the list says it is reading until every pending file has been read", async () => {
  const { list, nextRead } = controlledList();
  assert.equal(list.snapshot.reading, false);
  const adding = list.add([imageFile("a")]);
  assert.equal(list.snapshot.reading, true);
  (await nextRead()).finish();
  assert.equal(await adding, null);
  assert.equal(list.snapshot.reading, false);
  assert.deepEqual(names(list), ["a"]);
});

void test("overlapping adds both land, and each read sees the images already on the list", async () => {
  const { list, liveUrls, nextRead } = controlledList();
  const addingA = list.add([imageFile("a")]);
  const addingB = list.add([imageFile("b")]);
  const readA = await nextRead();
  readA.finish();
  const readB = await nextRead();
  assert.deepEqual(readB.existing.map((draft) => draft.name), ["a"]);
  readB.finish();
  assert.deepEqual(await Promise.all([addingA, addingB]), [null, null]);
  assert.deepEqual(names(list), ["a", "b"]);
  assert.equal(liveUrls.size, 2);
});

function recentSend(overrides: Partial<RecentSend>): RecentSend {
  return {
    id: "send-new",
    requestId: "send-new",
    kind: "prompt",
    nodeId: "machine-a",
    sessionId: "session-a",
    text: "look at this",
    attachmentCount: 1,
    sentAt: "2026-10-06T10:00:00Z",
    status: "sent",
    ...overrides,
  };
}

void test("an unconfirmed image send keeps its line for the composer and never restores the draft", () => {
  const held = { text: "look at this", imageCount: 1, earlierRequestIds: new Set<string>() };
  assert.deepEqual(
    heldImageSendOutcome(held, [recentSend({ status: "unconfirmed", deliveryNote: "Still in the agent's input box" })]),
    { kind: "settled", notice: "Still in the agent's input box" },
  );
  assert.deepEqual(heldImageSendOutcome(held, [recentSend({ status: "pending", deliveryNote: "start not observed" })]), { kind: "settled" });
});
