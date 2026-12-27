import assert from "node:assert/strict";
import test, { after, before } from "node:test";

import { chromium, type Browser, type FileChooser, type Page } from "playwright";

import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";

import { namedSend } from "../src/app/pages/agentSend.ts";
import { heldSendOutcome, type RecentSend } from "../src/features/agent/surfaceState.ts";
import { SendStateStore } from "../src/features/send/state.ts";
import { FRAME_TOO_LARGE_TEXT } from "../src/features/send/attachments.ts";
import { WRITES_LANDED_PHRASE } from "@cairn/contract";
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
  assert.deepEqual(
    heldSendOutcome(recentSend({ status: "unconfirmed", deliveryNote: "Still in the agent's input box" })),
    { kind: "settled", notice: "Still in the agent's input box" },
  );
  assert.deepEqual(heldSendOutcome(recentSend({ status: "pending", deliveryNote: "start not observed" })), { kind: "settled" });
});

void test("a refusal after part of a long message reached the pane never brings the message back", () => {
  const errorMessage = `Failed to deliver session keys to pane p1: refused; 1 of 3 key writes ${WRITES_LANDED_PHRASE} before the refusal`;
  assert.deepEqual(heldSendOutcome(recentSend({ status: "failed", errorMessage })), { kind: "settled" });
});

void test("a send is named by the record it began, though an earlier one has the same text", () => {
  const store = new SendStateStore({ now: () => "2026-10-06T10:00:00Z" });
  const key = { nodeId: "machine-a", sessionId: "session-a" };
  const begin = (requestId: string): true => {
    store.begin({ requestId, kind: "prompt", ...key, text: "same" });
    return true;
  };
  begin("first");
  assert.deepEqual(namedSend(store, key, () => begin("second")), { requestId: "second" });
  assert.equal(namedSend(store, key, () => false), false);
});

let browser: Browser;

before(async () => {
  browser = await chromium.launch({ headless: true });
});

after(async () => {
  await browser.close();
});

/** The composer of agent A, with agent B beside it and buttons for what the machine replies. */
async function withComposer(run: (page: Page, box: Composer) => Promise<void>): Promise<void> {
  const page = await browser.newPage();
  try {
    page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
    await page.evaluate(async (origin) => {
      const harness = await import(`${origin}/test/agent-composer-draft-strict-harness.mts`) as typeof import("./agent-composer-draft-strict-harness.mts");
      const host = document.createElement("div");
      document.body.replaceChildren(host);
      harness.mountComposerDraftsFixture(host);
    }, sharedWebTestServerUrl());
    const input = page.getByRole("combobox", { name: "Message to the agent" });
    await input.waitFor();
    await run(page, {
      input,
      send: async (text) => {
        await input.fill(text);
        await input.press("Enter");
      },
      press: (name) => page.getByRole("button", { name, exact: true }).click(),
      holds: async (text) => {
        await page.waitForFunction((expected) => document.querySelector<HTMLTextAreaElement>("#agent-send-prompt")?.value === expected, text);
      },
    });
  } finally {
    await page.close();
  }
}

type Composer = Readonly<{
  input: ReturnType<Page["getByRole"]>;
  send: (text: string) => Promise<void>;
  press: (name: string) => Promise<void>;
  holds: (text: string) => Promise<void>;
}>;

void test("a refused text comes back into an empty box with its short reason", async () => {
  await withComposer(async (page, box) => {
    await box.send("Look.");
    await box.holds("");
    await box.press("Refuse A's send");
    await box.holds("Look.");
    assert.equal(await box.input.inputValue(), "Look.");
    await page.getByText("a menu or question is open", { exact: true }).waitFor();
  });
});

void test("a refused text leaves newer text alone, stays named, and comes back once the box is empty", async () => {
  await withComposer(async (page, box) => {
    await box.send("First.");
    await box.input.fill("Newer text.");
    await box.press("Refuse A's send");
    await page.getByText("Not sent: First.", { exact: true }).waitFor();
    // A full header keeps only the lines marked as the result of an action.
    assert.equal(await page.getByText("Not sent: First.", { exact: true }).getAttribute("data-outcome"), "");
    assert.equal(await box.input.inputValue(), "Newer text.");
    await box.input.fill("");
    await box.holds("First.");
    assert.equal(await page.getByText("Not sent: First.", { exact: true }).count(), 0);
  });
});

void test("refused messages come back in the order they were sent, though a later one followed", async () => {
  await withComposer(async (page, box) => {
    await box.send("First.");
    await box.send("Second.");
    await box.press("Refuse A's oldest send");
    await box.holds("First.");
    await box.input.fill("");
    await box.press("Refuse A's send");
    await box.holds("Second.");
    assert.equal(await page.getByText("Not sent: Second.", { exact: true }).count(), 0);
  });
});

void test("two refused messages both come back, the first one first", async () => {
  await withComposer(async (_page, box) => {
    await box.send("First.");
    await box.send("Second.");
    await box.press("Refuse A's send");
    await box.holds("First.");
    await box.input.press("Enter");
    await box.holds("Second.");
    assert.equal(await box.input.inputValue(), "Second.");
  });
});

void test("of two messages with the same text only the refused one comes back", async () => {
  await withComposer(async (page, box) => {
    await box.send("Same.");
    await box.send("Same.");
    await box.press("Refuse A's oldest send");
    await box.holds("Same.");
    await box.input.fill("");
    await box.press("Lose A's sends");
    await box.press("Open draft-agent-b");
    await box.press("Open draft-agent-a");
    await box.holds("");
    assert.equal(await page.getByText("Not sent: Same.", { exact: true }).count(), 0);
  });
});

void test("a message whose delivery is unknown never comes back", async () => {
  await withComposer(async (page, box) => {
    await box.send("Maybe.");
    await box.press("Lose A's sends");
    await page.getByText("Send outcome unknown", { exact: true }).waitFor();
    assert.equal(await box.input.inputValue(), "");
    await box.press("Refuse A's send");
    await box.send("Next.");
    await box.press("Refuse A's send");
    await box.holds("Next.");
    await box.input.fill("");
    await box.holds("");
    assert.equal(await page.getByText("Not sent: Maybe.", { exact: true }).count(), 0);
  });
});

void test("a refused prompt that returns under a question is not sent as its answer", async () => {
  await withComposer(async (page, box) => {
    await box.send("A prompt.");
    await box.press("Ask A a question");
    await box.press("Refuse A's send");
    await box.holds("A prompt.");
    await box.input.press("Enter");
    await page.getByText("Question changed.", { exact: true }).waitFor();
    assert.equal(await page.locator("[data-story-sends]").textContent(), "draft-agent-a:A prompt.:0 images");
  });
});

void test("a refusal that arrives under another agent waits for its own", async () => {
  await withComposer(async (page, box) => {
    await box.send("For A.");
    await box.press("Open draft-agent-b");
    await box.press("Refuse A's send");
    await box.holds("");
    await box.press("Open draft-agent-a");
    await page.setViewportSize({ width: 390, height: 844 });
    await box.holds("For A.");
    assert.equal(await box.input.inputValue(), "For A.");
  });
});

void test("a refused slash command stays gone", async () => {
  await withComposer(async (page, box) => {
    await box.send("/model opus");
    await box.holds("");
    await box.press("Refuse A's send");
    await page.getByText("Send failed", { exact: true }).waitFor();
    assert.equal(await box.input.inputValue(), "");
    await box.send("Next.");
    await box.press("Refuse A's send");
    await box.holds("Next.");
    await box.input.fill("");
    await box.holds("");
  });
});

void test("a message too large to send keeps the page's own line as its reason", () => {
  assert.deepEqual(heldSendOutcome(recentSend({ status: "failed", errorMessage: FRAME_TOO_LARGE_TEXT })), { kind: "refused", notice: FRAME_TOO_LARGE_TEXT });
});

void test("a message refused after /clear still comes back", async () => {
  await withComposer(async (_page, box) => {
    await box.send("Before the clear.");
    await box.press("Run /clear in A");
    await box.press("Refuse A's send");
    await box.holds("Before the clear.");
    assert.equal(await box.input.inputValue(), "Before the clear.");
  });
});

const PHOTO = { name: "photo.png", mimeType: "image/png", buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAfbLI3wAAAABJRU5ErkJggg==", "base64") };

/** Opens the picker from a box nobody has typed in, and returns it with the photo still out. */
async function openPicker(page: Page): Promise<FileChooser> {
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Attach image" }).click();
  return chooser;
}

for (const leaving of ["A exits and a new agent starts in its pane", "The feed reconnects before A is listed"]) {
  void test(`${leaving}: a photo for an untouched box says Photo not added`, async () => {
    await withComposer(async (page, box) => {
      const picker = await openPicker(page);
      await box.press(leaving);
      await picker.setFiles(PHOTO);
      const words = page.getByText("Photo not added");
      await words.or(page.getByRole("img", { name: "photo.png" })).waitFor();
      assert.equal(await words.count(), 1);
    });
  });
}

void test("a photo survives /clear in the agent's terminal", async () => {
  await withComposer(async (page, box) => {
    const picker = await openPicker(page);
    await box.press("Run /clear in A");
    await picker.setFiles(PHOTO);
    const photo = page.getByRole("img", { name: "photo.png" });
    await photo.or(page.getByText("Photo not added")).waitFor();
    assert.equal(await photo.count(), 1);
  });
});

void test("a photo that had returned says Photo not added when its agent leaves", async () => {
  await withComposer(async (page, box) => {
    await (await openPicker(page)).setFiles(PHOTO);
    await page.getByRole("img", { name: "photo.png" }).waitFor();
    await box.press("Close A's pane");
    const words = page.getByText("Photo not added");
    await words.waitFor();
    assert.equal(await words.count(), 1);
  });
});

void test("a message to a starting agent comes back though its session arrived before the refusal", async () => {
  await withComposer(async (_page, box) => {
    await box.press("The feed reconnects and lists A without its session");
    await box.send("While starting.");
    await box.press("A's session comes back");
    await box.press("Refuse A's send");
    await box.holds("While starting.");
    assert.equal(await box.input.inputValue(), "While starting.");
  });
});

void test("two refusals waiting when the box is opened again come back one at a time", async () => {
  await withComposer(async (page, box) => {
    await box.send("First.");
    await box.send("Second.");
    await box.press("Open draft-agent-b");
    await box.press("Refuse A's send");
    await box.press("Open draft-agent-a");
    await page.getByText("Not sent: Second.", { exact: true }).waitFor();
    assert.equal(await box.input.inputValue(), "First.");
  });
});

void test("a later refused message does not pass an earlier one still on its way", async () => {
  await withComposer(async (page, box) => {
    await box.send("First.");
    await box.send("Second.");
    await box.press("Refuse A's newest send");
    await page.getByText("Not sent: Second.", { exact: true }).waitFor();
    assert.equal(await box.input.inputValue(), "");
    await box.press("Refuse A's send");
    await box.holds("First.");
  });
});

for (const text of ["Look.", "/model opus"]) {
  void test(`${text}: a send held back for text in the input line shows its rows and clears exactly them`, async () => {
    await withComposer(async (page, box) => {
      const clears = () => page.locator("[data-story-clears]").textContent();
      await box.send(text);
      await box.holds("");
      await box.press("Hold back A's send over line text");
      await box.holds(text);
      const notice = page.locator("[data-input-line]");
      await notice.getByText("Input line has text", { exact: true }).waitFor();
      assert.equal(await notice.locator("pre").textContent(), "half a draft");
      await box.press("Clear line");
      await notice.getByText("typed since", { exact: true }).waitFor();
      await box.press("Clear line");
      await notice.getByText("Clear unconfirmed", { exact: true }).waitFor();
      await box.press("Clear line");
      await notice.waitFor({ state: "detached" });
      assert.equal(await clears(), "half a draft|typed since|typed since");
      assert.equal(await box.input.inputValue(), text);
    });
  });
}

void test("a cleared notice stays gone while its message waits for an empty box", async () => {
  await withComposer(async (page, box) => {
    await box.send("Look.");
    await box.holds("");
    await box.input.fill("typed next");
    await box.press("Hold back A's send over line text");
    const notice = page.locator("[data-input-line]");
    await box.press("Clear line");
    await notice.getByText("typed since", { exact: true }).waitFor();
    await box.press("Clear line");
    await notice.getByText("Clear unconfirmed", { exact: true }).waitFor();
    await box.press("Clear line");
    await notice.waitFor({ state: "detached" });
    await box.input.fill("");
    await box.holds("Look.");
    assert.equal(await notice.count(), 0);
  });
});
