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

void test("a photo for an untouched box says Photo not added when A exits and a new agent takes its pane", async () => {
  await withComposer(async (page, box) => {
    const picker = await openPicker(page);
    await box.press("A exits and a new agent starts in its pane");
    await picker.setFiles(PHOTO);
    const words = page.getByText("Photo not added");
    await words.or(page.getByRole("img", { name: "photo.png" })).waitFor();
    assert.equal(await words.count(), 1);
  });
});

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

void test("a late answer to Clear line leaves a newer notice as it is", async () => {
  await withComposer(async (page, box) => {
    await box.send("Look.");
    await box.holds("");
    await box.press("Hold back A's send over line text");
    const notice = page.locator("[data-input-line]");
    await box.press("Hold the next clear reply");
    await box.press("Clear line");
    await box.send("Again.");
    await box.press("Hold back A's send over line text");
    await box.press("Answer the held clear");
    await page.locator("[data-story-answered]").waitFor({ state: "attached" });
    assert.equal(await notice.locator("pre").textContent(), "half a draft");
  });
});

void test("the terminal view keeps Clear line under the terminal and shows no message box", async () => {
  await withComposer(async (page, box) => {
    // The box is taken out of sight by styles alone.
    await page.evaluate(async (origin) => { await import(`${origin}/src/styles.css`); }, sharedWebTestServerUrl());
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addStyleTag({ content: '[data-agent-surface-layout="phone"] { height: 600px; }' });
    const region = () => page.locator("[data-terminal-region]").evaluate((element) => element.getBoundingClientRect().height);
    await page.getByRole("tab", { name: "Terminal" }).click();
    const measured = await region();
    await page.getByRole("tab", { name: "Chat" }).click();
    await box.send("Look.");
    await box.holds("");
    await box.press("Hold back A's send over line text");
    await page.locator("[data-input-line]").waitFor();
    await page.getByRole("tab", { name: "Terminal" }).click();
    assert.equal(await region(), measured, "the strip takes no rows from the terminal");
    const strip = page.locator("[data-terminal-region] [data-input-line]");
    await strip.waitFor();
    assert.equal(await page.getByRole("combobox", { name: "Message to the agent" }).count(), 0);
    assert.equal(await page.getByRole("button", { name: "Send", exact: true }).count(), 0);
    assert.equal(await page.getByRole("button", { name: "Clear line" }).isVisible(), true);
    await box.press("Go home");
    await strip.waitFor({ state: "detached" });
    await box.press("Open draft-agent-a");
    await strip.waitFor();
    assert.equal(await region(), measured, "reopening with a saved line keeps the measured height");
    await box.press("Ask A a question");
    await page.locator('[data-walk="agent-answer-composer"]').fill("Use this answer");
    await page.locator('[data-walk="agent-answer-send"]').click();
    await page.waitForFunction(() => document.querySelector("[data-story-sends]")?.textContent?.includes("answer:Use this answer"));
  });
});

void test("an empty answer to Clear line takes the notice away though the line was reported again", async () => {
  await withComposer(async (page, box) => {
    await box.send("Look.");
    await box.holds("");
    await box.press("Hold back A's send over line text");
    await box.press("Hold the next clear reply");
    await box.press("Clear line");
    await box.send("Again.");
    await box.press("Hold back A's send over line text");
    await box.press("Answer the held clear empty");
    await page.locator("[data-story-answered]").waitFor({ state: "attached" });
    assert.equal(await page.locator("[data-input-line]").count(), 0);
  });
});

type Listed = "A" | "B";
type LiveHarness = ReturnType<typeof import("./agent-composer-draft-strict-harness.mts").mountLiveComposer>;
type LiveWindow = Window & { live: LiveHarness; finishRead?: () => void };

async function mountLive(page: Page): Promise<void> {
  await page.evaluate(async (origin) => {
    const harness = await import(`${origin}/test/agent-composer-draft-strict-harness.mts`) as typeof import("./agent-composer-draft-strict-harness.mts");
    await import(`${origin}/src/styles.css`);
    const host = document.createElement("div");
    host.style.height = "100vh";
    document.body.replaceChildren(host);
    const live = harness.mountLiveComposer(host);
    await live.ready;
    (window as unknown as LiveWindow).live = live;
  }, sharedWebTestServerUrl());
}

type Row = Readonly<{
  photo: "before" | "after";
  then: "A there" | "pane empty" | "B in the pane";
  reload: boolean;
  photoIn: Listed | null;
  textIn: Listed | null;
  said: 0 | 1;
}>;

/** For a reload, "before" and "after" say when B's or A's box is opened: before the machine's status, or after. */
const ROWS: readonly Row[] = [
  { photo: "before", then: "A there", reload: false, photoIn: "A", textIn: "A", said: 0 },
  { photo: "after", then: "A there", reload: false, photoIn: "A", textIn: "A", said: 0 },
  { photo: "before", then: "pane empty", reload: false, photoIn: null, textIn: null, said: 1 },
  { photo: "after", then: "pane empty", reload: false, photoIn: null, textIn: null, said: 1 },
  { photo: "before", then: "B in the pane", reload: false, photoIn: null, textIn: null, said: 1 },
  { photo: "after", then: "B in the pane", reload: false, photoIn: null, textIn: null, said: 1 },
  { photo: "before", then: "A there", reload: true, photoIn: null, textIn: "A", said: 1 },
  { photo: "after", then: "A there", reload: true, photoIn: null, textIn: "A", said: 1 },
  { photo: "before", then: "B in the pane", reload: true, photoIn: null, textIn: null, said: 1 },
  { photo: "after", then: "B in the pane", reload: true, photoIn: null, textIn: null, said: 1 },
];

async function withLive(run: (page: Page, picker: FileChooser) => Promise<void>): Promise<void> {
  const page = await browser.newPage();
  try {
    page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
    await mountLive(page);
    await page.evaluate(() => {
      const { live } = window as unknown as LiveWindow;
      live.list(["A"]);
      live.open("A");
    });
    await page.getByRole("combobox", { name: "Message to the agent" }).fill("Look.");
    await run(page, await openPicker(page));
  } finally {
    await page.close();
  }
}

/** Opens each listed box in turn and reads where the photo and the text ended up. */
async function boxes(page: Page, listed: readonly Listed[]): Promise<{ photoIn: Listed | null; textIn: Listed | null }> {
  let photoIn: Listed | null = null;
  let textIn: Listed | null = null;
  for (const agent of listed) {
    await page.evaluate((name) => (window as unknown as LiveWindow).live.open(name), agent);
    const box = page.getByRole("combobox", { name: "Message to the agent" });
    await box.waitFor();
    if (await page.getByRole("img", { name: "photo.png" }).count() > 0) photoIn = agent;
    if (await box.inputValue() === "Look.") textIn = agent;
  }
  return { photoIn, textIn };
}

const listedAfter = (then: Row["then"]): Listed[] => then === "A there" ? ["A"] : then === "B in the pane" ? ["B"] : [];

for (const row of ROWS) {
  const event = row.reload ? `reloaded, box opened ${row.photo} the status` : `photo ${row.photo} the reconnect`;
  void test(`${event}, ${row.then}: photo in ${String(row.photoIn)}, text in ${String(row.textIn)}, said ${String(row.said)}`, async () => {
    await withLive(async (page, picker) => {
      const listed = listedAfter(row.then);
      const words = page.getByText("Photo not added");
      if (row.reload) {
        await page.reload({ waitUntil: "load" });
        await mountLive(page);
        await page.evaluate(({ agents, early }) => {
          const { live } = window as unknown as LiveWindow;
          if (early) {
            live.list(agents, false);
            live.open(agents[0]!);
          }
          live.list(agents);
          live.open(agents[0]!);
        }, { agents: listed, early: row.photo === "before" });
      } else {
        await page.evaluate(() => (window as unknown as LiveWindow).live.cut());
        if (row.photo === "before") await picker.setFiles(PHOTO);
        if (row.photo === "before") await page.getByRole("img", { name: "photo.png" }).waitFor();
        await page.evaluate((agents) => (window as unknown as LiveWindow).live.reconnect(agents), listed);
        if (row.photo === "after") await picker.setFiles(PHOTO);
      }
      const shown = row.said === 1 ? words : page.getByRole("img", { name: "photo.png" });
      await shown.first().waitFor();
      assert.equal(await words.count(), row.said);
      assert.deepEqual(await boxes(page, listed), { photoIn: row.photoIn, textIn: row.textIn });
    });
  });
}

void test("before the roster is complete nothing is released and nothing is said", async () => {
  await withLive(async (page, picker) => {
    await page.evaluate(() => {
      const { live } = window as unknown as LiveWindow;
      live.cut();
      live.reconnect([], false);
    });
    await picker.setFiles(PHOTO);
    await page.evaluate(() => (window as unknown as LiveWindow).live.list(["A"]));
    await page.getByRole("img", { name: "photo.png" }).waitFor();
    assert.equal(await page.getByText("Photo not added").count(), 0);
    assert.deepEqual(await boxes(page, ["A"]), { photoIn: "A", textIn: "A" });
  });
});

void test("a photo still being read when A turns out to be gone says Photo not added once", async () => {
  await withLive(async (page, picker) => {
    await page.evaluate(() => {
      const held = window as unknown as LiveWindow;
      const gate = new Promise<void>((resolve) => { held.finishRead = resolve; });
      const read = Object.getOwnPropertyDescriptor(Blob.prototype, "arrayBuffer")!.value as (this: Blob) => Promise<ArrayBuffer>;
      Blob.prototype.arrayBuffer = async function (this: Blob) {
        await gate;
        return read.call(this);
      };
      held.live.cut();
    });
    await picker.setFiles(PHOTO);
    await page.evaluate(() => (window as unknown as LiveWindow).live.reconnect([]));
    const words = page.getByText("Photo not added");
    await words.waitFor();
    await page.evaluate(() => (window as unknown as LiveWindow).finishRead!());
    assert.equal(await words.count(), 1);
  });
});

void test("over the live source, a draft keeps its photo through the moment /clear leaves the pane unlisted", async () => {
  await withLive(async (page, picker) => {
    await page.evaluate(() => (window as unknown as LiveWindow).live.clearA());
    await picker.setFiles(PHOTO);
    const photo = page.getByRole("img", { name: "photo.png" });
    await photo.or(page.getByText("Photo not added")).waitFor();
    assert.equal(await photo.count(), 1);
  });
});

/** The picker's photo is refused aloud, and the box of the agent then opened holds nothing of it. */
async function refused(page: Page, picker: FileChooser, opened: Listed): Promise<void> {
  await picker.setFiles(PHOTO);
  const words = page.getByText("Photo not added");
  await words.or(page.getByRole("img", { name: "photo.png" })).first().waitFor();
  assert.equal(await words.count(), 1);
  await page.evaluate((name) => (window as unknown as LiveWindow).live.open(name), opened);
  await page.getByRole("combobox", { name: "Message to the agent" }).waitFor();
  assert.equal(await page.getByRole("img", { name: "photo.png" }).count(), 0);
}

void test("a terminal that moves to another pane after /clear leaves its draft to nobody", async () => {
  await withLive(async (page, picker) => {
    await page.evaluate(() => {
      const { live } = window as unknown as LiveWindow;
      live.clearA("pane-2");
      live.list(["B"]);
      live.open("B");
    });
    await refused(page, picker, "B");
    assert.equal(await page.getByRole("combobox", { name: "Message to the agent" }).inputValue(), "");
  });
});

void test("a successor reported missing releases the draft", async () => {
  await withLive(async (page, picker) => {
    await page.evaluate(() => {
      const { live } = window as unknown as LiveWindow;
      live.clearA(null);
      live.list([]);
      live.list(["B"]);
      live.open("B");
    });
    await refused(page, picker, "B");
  });
});

void test("opening the picker under a second occupant leaves the owner's draft alone", async () => {
  await withLive(async (page) => {
    await page.evaluate(() => {
      const { live } = window as unknown as LiveWindow;
      live.list(["A", "B"]);
      live.open("B");
    });
    await page.getByRole("combobox", { name: "Message to the agent" }).waitFor();
    await refused(page, await openPicker(page), "A");
  });
});

void test("an agent that goes during the camera is still reported after a reload", async () => {
  await withLive(async (page) => {
    await page.evaluate(() => {
      const { live } = window as unknown as LiveWindow;
      live.cut();
      live.reconnect([]);
    });
    await page.getByRole("combobox", { name: "Message to the agent" }).waitFor({ state: "detached" });
    await page.reload({ waitUntil: "load" });
    await mountLive(page);
    await page.evaluate(() => (window as unknown as LiveWindow).live.list(["B"]));
    const words = page.getByText("Photo not added");
    await words.waitFor();
    assert.equal(await words.count(), 1);
  });
});

void test("a restored Photo not added is said again when its agent leaves", async () => {
  await withLive(async (page) => {
    await page.reload({ waitUntil: "load" });
    await mountLive(page);
    await page.evaluate(() => {
      const { live } = window as unknown as LiveWindow;
      live.list(["A"]);
      live.open("A");
    });
    await page.locator("[data-composer-status]").filter({ hasText: "Photo not added" }).waitFor();
    await page.evaluate(() => {
      const { live } = window as unknown as LiveWindow;
      live.cut();
      live.reconnect([]);
    });
    const toast = page.locator("[data-sonner-toast]").filter({ hasText: "Photo not added" });
    await toast.waitFor();
    assert.equal(await toast.count(), 1);
  });
});

void test("working delivery buttons route Enter, secondary click, and slash commands to sendPrompt and wrap cleanly at 360px phone width", async () => {
  const page = await browser.newPage({ viewport: { width: 360, height: 800 } });
  try {
    page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
    const mounted = await page.evaluateHandle(async (origin) => {
      const harness = await import(`${origin}/test/working-delivery-harness.mts`) as typeof import("./working-delivery-harness.mts");
      const host = document.createElement("div");
      host.style.height = "800px";
      document.body.replaceChildren(host);
      return harness.mountWorkingDeliveryComposer(host);
    }, sharedWebTestServerUrl());

    const input = page.getByRole("combobox", { name: "Message to the agent" });
    const queueBtn = page.getByRole("button", { name: "Queue", exact: true });
    const nowBtn = page.getByRole("button", { name: "Send now", exact: true });
    await queueBtn.waitFor();
    await nowBtn.waitFor();

    // Finding 4: at 360px phone width, both buttons sit on their own wrapped line below a wide textarea, >= 44px touch targets, no horizontal scroll
    const metrics = await page.evaluate(() => {
      const box = document.querySelector("#agent-send-prompt")!.getBoundingClientRect();
      const q = document.querySelector('[data-delivery-way="queue"]')!.getBoundingClientRect();
      const n = document.querySelector('[data-delivery-way="now"]')!.getBoundingClientRect();
      return {
        boxWidth: box.width,
        boxBottom: box.bottom,
        qTop: q.top,
        qHeight: q.height,
        nTop: n.top,
        nHeight: n.height,
        scrollWidth: document.documentElement.scrollWidth,
      };
    });
    assert.ok(metrics.boxWidth >= 200, `textarea too narrow on 360px phone: ${metrics.boxWidth}`);
    assert.ok(metrics.qTop >= metrics.boxBottom - 1, `Queue button not on own row below textarea: qTop=${metrics.qTop}, boxBottom=${metrics.boxBottom}`);
    assert.ok(metrics.nTop >= metrics.boxBottom - 1, `Send now button not on own row below textarea: nTop=${metrics.nTop}, boxBottom=${metrics.boxBottom}`);
    assert.ok(metrics.qHeight >= 44 && metrics.nHeight >= 44, `Touch targets under 44px: ${metrics.qHeight}, ${metrics.nHeight}`);
    assert.ok(metrics.scrollWidth <= 360, `Horizontal overflow on 360px phone: ${metrics.scrollWidth}`);

    // Finding 6: Enter sends default way ("now" on codex), secondary click sends "queue", slash collapses to plain Send with no delivery
    await input.fill("steer immediately");
    await input.press("Enter");
    await input.fill("queue for turn end");
    await queueBtn.click();
    await input.fill("/compact");
    const plainSend = page.getByRole("button", { name: "Send", exact: true });
    await plainSend.waitFor();
    await plainSend.click();
    const sentRequests = await mounted.evaluate((handle) => handle.takeSent());
    assert.deepEqual(sentRequests, [
      { prompt: "steer immediately", attachments: undefined, delivery: "now" },
      { prompt: "queue for turn end", attachments: undefined, delivery: "queue" },
      { prompt: "/compact", attachments: undefined, delivery: undefined },
    ]);
    assert.equal(await page.getByText("Queued", { exact: true }).count(), 0);

    // Finding 7: refusal with clearable: false hides Clear line button
    await mounted.evaluate((handle) => handle.refuseWithDraft(["half typed"], false));
    await page.getByText("Input line has text", { exact: true }).waitFor();
    await page.getByText("half typed", { exact: true }).waitFor();
    assert.equal(await page.getByRole("button", { name: "Clear line", exact: true }).count(), 0);
  } finally {
    await page.close();
  }
});

void test("Cancel leaves the box as it is until Edit puts each message back, pictures with it", async () => {
  await withComposer(async (page, box) => {
    await box.input.fill("typed since");
    await page.getByRole("tab", { name: "Chat" }).click();
    await box.press("Cancel two waiting");
    const editOne = page.locator('[data-canceled-edit="one"]');
    const editTwo = page.locator('[data-canceled-edit="two"]');
    await editOne.waitFor();
    await editTwo.waitFor();
    assert.equal(await box.input.inputValue(), "typed since");
    assert.equal(await page.getByRole("img", { name: "canceled-1.png" }).count(), 0);
    await editTwo.click();
    await box.holds("typed since\n\nsecond waiting");
    await page.getByRole("img", { name: "canceled-1.png" }).waitFor({ state: "attached" });
    assert.equal(await editTwo.count(), 0);
    assert.equal(await editOne.count(), 1);
    await editOne.click();
    await box.holds("typed since\n\nsecond waiting\n\nfirst waiting");
    assert.equal(await editOne.count(), 0);
    assert.equal(await page.locator("[data-canceled-drafts]").count(), 0);
  });
});

void test("one canceled message stays out of an empty box, returns once on Edit, and works by keyboard", async () => {
  await withComposer(async (page, box) => {
    await box.send("only one");
    await page.getByRole("tab", { name: "Chat" }).click();
    await box.press("Cancel A's sends");
    await box.press("Answer the Cancel");
    const edit = page.getByRole("button", { name: "Edit canceled message" });
    await edit.waitFor();
    assert.equal(await box.input.inputValue(), "");
    await edit.focus();
    await page.keyboard.press("Enter");
    await box.holds("only one");
    assert.equal(await page.locator("[data-canceled-drafts]").count(), 0);
  });
});

void test("a canceled message over 32 KiB keeps its whole text above the box until Edit restores it", async () => {
  await withComposer(async (page, box) => {
    const longText = `first line\n${"x".repeat(40_000)}`;
    await box.send(longText);
    await page.getByRole("tab", { name: "Chat" }).click();
    await box.press("Cancel A's sends");
    await box.press("Answer the Cancel");
    const row = page.locator("[data-canceled-draft]").first();
    await row.waitFor();
    assert.match(await row.innerText(), /Canceled[\s\S]*first line/u);
    assert.equal(await box.input.inputValue(), "");
    await row.getByRole("button", { name: "Edit canceled message" }).click();
    assert.equal((await box.input.inputValue()).length, longText.length);
    assert.equal(await box.input.inputValue(), longText);
    assert.equal(await page.locator("[data-canceled-drafts]").count(), 0);
  });
});

void test("discarding a canceled message removes it without filling the box or returning later", async () => {
  await withComposer(async (page, box) => {
    await box.send("drop me");
    await page.getByRole("tab", { name: "Chat" }).click();
    await box.press("Cancel A's sends");
    await box.press("Lose the Cancel answer");
    await box.press("The record shows A's sends taken back");
    const discard = page.getByRole("button", { name: "Discard canceled message" });
    await discard.waitFor();
    await discard.click();
    assert.equal(await page.locator("[data-canceled-drafts]").count(), 0);
    assert.equal(await box.input.inputValue(), "");
    await box.press("The record shows A's sends taken back");
    assert.equal(await page.locator("[data-canceled-drafts]").count(), 0);
  });
});

void test("a refused Cancel says why and leaves the box as it is", async () => {
  await withComposer(async (page, box) => {
    await box.input.fill("typed since");
    await page.getByRole("tab", { name: "Chat" }).click();
    await box.press("Cancel one waiting");
    await page.getByText("Other messages are waiting too").waitFor();
    assert.equal(await box.input.inputValue(), "typed since");
    assert.equal(await page.locator("[data-canceled-drafts]").count(), 0);
  });
});

void test("a Cancel whose answer is lost offers Edit once, when the record shows it", async () => {
  await withComposer(async (page, box) => {
    await box.send("lost answer");
    await page.getByRole("tab", { name: "Chat" }).click();
    await box.press("Cancel A's sends");
    await box.press("Lose the Cancel answer");
    await page.getByText("Cancel unconfirmed").waitFor();
    assert.equal(await box.input.inputValue(), "");
    assert.equal(await page.locator("[data-canceled-drafts]").count(), 0);
    await box.press("The record shows A's sends taken back");
    const edit = page.getByRole("button", { name: "Edit canceled message" });
    await edit.waitFor();
    assert.equal(await box.input.inputValue(), "");
    await edit.click();
    await box.holds("lost answer");
    await box.press("The record shows A's sends taken back");
    assert.equal(await box.input.inputValue(), "lost answer");
    assert.equal(await page.locator("[data-canceled-drafts]").count(), 0);
  });
});

void test("a Cancel answered after another agent is opened keeps Edit for the first agent's box", async () => {
  await withComposer(async (page, box) => {
    await box.send("for A only");
    await page.getByRole("tab", { name: "Chat" }).click();
    await box.press("Cancel A's sends");
    await box.press("Open draft-agent-b");
    await box.holds("");
    await box.press("Answer the Cancel");
    assert.equal(await box.input.inputValue(), "");
    assert.equal(await page.locator("[data-canceled-drafts]").count(), 0);
    await box.press("Open draft-agent-a");
    await box.holds("");
    const edit = page.getByRole("button", { name: "Edit canceled message" });
    await edit.waitFor();
    await edit.click();
    await box.holds("for A only");
  });
});

void test("canceled messages are released when their agent exits", async () => {
  await withComposer(async (page, box) => {
    await box.send("gone soon");
    await page.getByRole("tab", { name: "Chat" }).click();
    await box.press("Cancel A's sends");
    await box.press("Answer the Cancel");
    await page.locator("[data-canceled-draft]").waitFor();
    await box.press("A exits and a new agent starts in its pane");
    await page.locator("[data-canceled-drafts]").waitFor({ state: "detached" });
    assert.equal(await box.input.inputValue(), "");
  });
});

for (const [title, answer, notice] of [
  ["a Cancel refused over text in the input line says so", "Refuse the Cancel over line text", "Input line has text"],
  ["a Cancel that took back more than asked says where it went", "Answer the Cancel partly", "Taken back into the input line"],
  ["a Cancel refused over a line that could not be read says that", "Refuse the Cancel over an unread line", "Not canceled. Input line not read"],
  ["an unconfirmed Cancel with an unread line says both", "Lose the record, line unread", "Cancel unconfirmed. Input line not read"],
] as const) {
  void test(title, async () => {
    await withComposer(async (page, box) => {
      await box.send("still waiting");
      await page.getByRole("tab", { name: "Chat" }).click();
      await box.press("Cancel A's sends");
      await box.press(answer);
      await page.getByText(notice, { exact: true }).first().waitFor();
      assert.equal(await page.getByText("Other messages are waiting too").count(), 0);
      assert.equal(await box.input.inputValue(), "");
    });
  });
}

void test("Edit keeps a canceled message and its pictures until the box has room", async () => {
  await withComposer(async (page, box) => {
    for (let index = 0; index < 4; index += 1) {
      await (await openPicker(page)).setFiles(PHOTO);
    }
    await page.waitForFunction(() => document.querySelectorAll("[data-prompt-attachments] img").length === 4);
    await page.getByRole("tab", { name: "Chat" }).click();
    await box.press("Cancel two waiting");
    const editTwo = page.locator('[data-canceled-edit="two"]');
    await editTwo.waitFor();
    await editTwo.click();
    await page.getByText("Remove a picture first").waitFor();
    assert.equal(await box.input.inputValue(), "");
    assert.equal(await editTwo.count(), 1);
    assert.equal(await page.locator("[data-prompt-attachments] img").count(), 4);
    await page.getByRole("button", { name: "Remove photo.png" }).first().click();
    await editTwo.click();
    await box.holds("second waiting");
    await page.getByRole("img", { name: "canceled-1.png" }).waitFor({ state: "attached" });
    assert.equal(await editTwo.count(), 0);
  });
});

/** A real send with a Cancel out for it, which the fixture answers by hand. */
async function cancelSent(page: Page, box: Composer): Promise<void> {
  await box.send("still out");
  await page.getByRole("tab", { name: "Chat" }).click();
  await box.press("Cancel A's sends");
}

void test("a second press while a Cancel is out asks the machine nothing", async () => {
  await withComposer(async (page, box) => {
    await cancelSent(page, box);
    await box.press("Cancel A's sends");
    await box.press("Answer the Cancel");
    await page.locator("[data-canceled-draft]").waitFor();
    assert.equal(await box.input.inputValue(), "");
    assert.equal(await page.locator("[data-story-cancel-requests]").textContent(), "1");
  });
});

void test("a Cancel that was definitely not sent offers no Edit later", async () => {
  await withComposer(async (page, box) => {
    await cancelSent(page, box);
    await box.press("Answer the Cancel not sent");
    await page.getByText("Not canceled", { exact: true }).first().waitFor();
    assert.equal(await page.getByText("Not sent", { exact: true }).count(), 0);
    await box.press("The record shows A's sends taken back");
    assert.equal(await box.input.inputValue(), "");
    assert.equal(await page.locator("[data-canceled-drafts]").count(), 0);
  });
});

void test("a Cancel refused after a switch can be pressed again on the way back", async () => {
  await withComposer(async (page, box) => {
    await cancelSent(page, box);
    await box.press("Open draft-agent-b");
    await box.press("Answer the Cancel not sent");
    await box.press("Open draft-agent-a");
    await page.getByText("Not canceled", { exact: true }).first().waitFor();
    await box.press("Cancel A's sends");
    assert.equal(await page.locator("[data-story-cancel-requests]").textContent(), "2");
  });
});

void test("a lost reply to a Cancel says the line was not read and drops the one shown before", async () => {
  await withComposer(async (page, box) => {
    await cancelSent(page, box);
    await box.press("Refuse the Cancel over line text");
    await page.locator("[data-input-line]").waitFor();
    await box.press("Cancel A's sends");
    await box.press("Lose the Cancel answer");
    await page.getByText("Cancel unconfirmed. Input line not read", { exact: true }).first().waitFor();
    assert.equal(await page.locator("[data-input-line]").count(), 0);
  });
});

void test("two picture Edits pressed right after each other both return when they fit", async () => {
  await withComposer(async (page, box) => {
    await page.evaluate(() => {
      const read = Object.getOwnPropertyDescriptor(Blob.prototype, "arrayBuffer")!.value as (this: Blob) => Promise<ArrayBuffer>;
      const gate = new Promise<void>((resolve) => { (window as unknown as { finishRead: () => void }).finishRead = resolve; });
      Blob.prototype.arrayBuffer = async function (this: Blob) {
        document.body.dataset.imageReadStarted = "";
        await gate;
        return read.call(this);
      };
    });
    await page.getByRole("tab", { name: "Chat" }).click();
    await page.waitForFunction(() => typeof (window as unknown as { cancelTwoWithPictures?: () => void }).cancelTwoWithPictures === "function");
    await page.evaluate(() => (window as unknown as { cancelTwoWithPictures: () => void }).cancelTwoWithPictures());
    const editA = page.locator('[data-canceled-edit="pic-a"]');
    const editB = page.locator('[data-canceled-edit="pic-b"]');
    await editA.waitFor();
    await editB.waitFor();
    await editA.click();
    await page.locator("[data-image-read-started]").waitFor({ state: "attached" });
    await editB.click();
    await page.evaluate(() => (window as unknown as { finishRead: () => void }).finishRead());
    await box.holds("pic A\n\npic B");
    await page.waitForFunction(() => document.querySelectorAll("[data-prompt-attachments] img").length === 2);
    assert.equal(await page.locator("[data-canceled-drafts]").count(), 0);
  });
});

void test("when the second concurrent picture Edit does not fit it stays and keeps the first", async () => {
  await withComposer(async (page, box) => {
    for (let index = 0; index < 3; index += 1) {
      await (await openPicker(page)).setFiles(PHOTO);
    }
    await page.waitForFunction(() => document.querySelectorAll("[data-prompt-attachments] img").length === 3);
    await page.evaluate(() => {
      const read = Object.getOwnPropertyDescriptor(Blob.prototype, "arrayBuffer")!.value as (this: Blob) => Promise<ArrayBuffer>;
      const gate = new Promise<void>((resolve) => { (window as unknown as { finishRead: () => void }).finishRead = resolve; });
      Blob.prototype.arrayBuffer = async function (this: Blob) {
        document.body.dataset.imageReadStarted = "";
        await gate;
        return read.call(this);
      };
    });
    await page.getByRole("tab", { name: "Chat" }).click();
    await page.waitForFunction(() => typeof (window as unknown as { cancelTwoWithPictures?: () => void }).cancelTwoWithPictures === "function");
    await page.evaluate(() => (window as unknown as { cancelTwoWithPictures: () => void }).cancelTwoWithPictures());
    const editA = page.locator('[data-canceled-edit="pic-a"]');
    const editB = page.locator('[data-canceled-edit="pic-b"]');
    await editA.click();
    await page.locator("[data-image-read-started]").waitFor({ state: "attached" });
    await editB.click();
    await page.evaluate(() => (window as unknown as { finishRead: () => void }).finishRead());
    await box.holds("pic A");
    await page.getByText("Remove a picture first").waitFor();
    assert.equal(await page.locator("[data-prompt-attachments] img").count(), 4);
    assert.equal(await editA.count(), 0);
    assert.equal(await editB.count(), 1);
  });
});

void test("a text-only Edit pressed during a picture Edit works at once", async () => {
  await withComposer(async (page, box) => {
    await page.evaluate(() => {
      const read = Object.getOwnPropertyDescriptor(Blob.prototype, "arrayBuffer")!.value as (this: Blob) => Promise<ArrayBuffer>;
      const gate = new Promise<void>((resolve) => { (window as unknown as { finishRead: () => void }).finishRead = resolve; });
      Blob.prototype.arrayBuffer = async function (this: Blob) {
        document.body.dataset.imageReadStarted = "";
        await gate;
        return read.call(this);
      };
    });
    await page.getByRole("tab", { name: "Chat" }).click();
    await box.press("Cancel two waiting");
    const editOne = page.locator('[data-canceled-edit="one"]');
    const editTwo = page.locator('[data-canceled-edit="two"]');
    await editTwo.click();
    await page.locator("[data-image-read-started]").waitFor({ state: "attached" });
    await editOne.click();
    await box.holds("first waiting");
    assert.equal(await editOne.count(), 0);
    assert.equal(await editTwo.count(), 1);
    await page.evaluate(() => (window as unknown as { finishRead: () => void }).finishRead());
    await box.holds("first waiting\n\nsecond waiting");
    await page.getByRole("img", { name: "canceled-1.png" }).waitFor({ state: "attached" });
    assert.equal(await editTwo.count(), 0);
  });
});

void test("an Edit pressed while a picked picture loads keeps the picked picture", async () => {
  await withComposer(async (page, box) => {
    await page.evaluate(() => {
      const read = Object.getOwnPropertyDescriptor(Blob.prototype, "arrayBuffer")!.value as (this: Blob) => Promise<ArrayBuffer>;
      const gate = new Promise<void>((resolve) => { (window as unknown as { finishRead: () => void }).finishRead = resolve; });
      Blob.prototype.arrayBuffer = async function (this: Blob) {
        document.body.dataset.imageReadStarted = "";
        await gate;
        return read.call(this);
      };
    });
    await (await openPicker(page)).setFiles(PHOTO);
    await page.locator("[data-image-read-started]").waitFor({ state: "attached" });
    await page.getByRole("tab", { name: "Chat" }).click();
    await box.press("Cancel two waiting");
    const editTwo = page.locator('[data-canceled-edit="two"]');
    await editTwo.click();
    await page.evaluate(() => (window as unknown as { finishRead: () => void }).finishRead());
    await box.holds("second waiting");
    await page.getByRole("img", { name: "photo.png" }).waitFor({ state: "attached" });
    await page.getByRole("img", { name: "canceled-1.png" }).waitFor({ state: "attached" });
    assert.equal(await editTwo.count(), 0);
  });
});

void test("a canceled message with pictures shows its picture count", async () => {
  await withComposer(async (page, box) => {
    await page.getByRole("tab", { name: "Chat" }).click();
    await box.press("Cancel two waiting");
    await box.press("Cancel five pictures");
    const rowTwo = page.locator('[data-canceled-draft="two"]');
    const rowFive = page.locator('[data-canceled-draft="five"]');
    await rowTwo.waitFor();
    await rowFive.waitFor();
    assert.match(await rowTwo.innerText(), /1 picture/u);
    assert.match(await rowFive.innerText(), /5 pictures/u);
  });
});

void test("a Cancel notice for an agent that is not open waits with its draft", async () => {
  await withComposer(async (page, box) => {
    await cancelSent(page, box);
    await box.press("Open draft-agent-b");
    await box.press("Answer the Cancel partly");
    await box.press("Open draft-agent-a");
    await page.getByText("Taken back into the input line").first().waitFor();
    assert.equal(await box.input.inputValue(), "");
  });
});
