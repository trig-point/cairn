import assert from "node:assert/strict";
import { promptAttachmentProblemText, SENT_IMAGE_PATH_PREFIX, type SentImage } from "@cairn/contract";
import test, { after, before } from "node:test";
import { chromium, type Browser, type Page, type Route } from "playwright";

import { TRANSCRIPT_READ_FLOOR_MS } from "../src/features/chat/controller.ts";
import { chatViewModule, type HarnessModules } from "./support/chat-view-page.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";

/**
 * The reader's place and the sent images in the whole chat with its real controller, and the images added to a prompt.
 * What the controller sends is recorded, the test hands in the replies and steps the clock, so no test waits on time.
 */
interface ChatProps {
  readonly active: boolean;
  /** Each pane is a separate agent, mounted fresh. */
  readonly paneId: string;
  readonly sessionId: string;
  readonly toolCalls: boolean;
  readonly sentPrompts?: readonly Readonly<{ sendId: string; text: string; sentAt: string; images: readonly string[] }>[];
  /** What the next pages say waits at the agent. */
  readonly waiting?: readonly string[];
}

/** Prompts with images, keyed by the number of the message they replace. */
type SentImagePrompts = Readonly<Record<number, { readonly text: string; readonly images: readonly SentImage[]; readonly canceled?: true; readonly sends?: string[]; readonly clip?: { readonly clipped: true; readonly shownBytes: number; readonly totalBytes: number } }>>;

interface ChatHarness {
  /** The direction and cursor of every read sent, oldest first. */
  readonly sent: string[];
  /** The send IDs each press of Cancel handed over. */
  readonly canceled: string[];
  /** The object URLs the page made and has not released. */
  readonly liveUrls: Set<string>;
  /** Whether something is scheduled for exactly this long from now. */
  timerDue(milliseconds: number): boolean;
  advance(milliseconds: number): Promise<void>;
  /** Answers the read in flight, after the agent wrote this many more messages. */
  /** `next` arrives with the page, as a receipt does. */
  answer(newMessages?: number, next?: Partial<ChatProps>): Promise<void>;
  /** Changes what the agent page passes; an inactive chat is hidden. Returns once the browser has painted it. */
  change(next: Partial<ChatProps>): Promise<void>;
  /** Sets the height of the chat's own scroll area. */
  resize(height: number): void;
  /** Runs a change that scrolls the chat, and returns once the chat has handled that scroll. */
  scrolledBy(change: () => void): Promise<void>;
}

declare global {
  interface Window {
    chatHarness: ChatHarness;
  }
}

let browser: Browser;

before(async () => {
  browser = await chromium.launch({ headless: true });
}, { timeout: WEB_TEST_HANG_CEILING_MS });

after(async () => {
  await browser.close();
});

/** Mounts the real chat and its controller over a session of 400 messages, read through a transport the test answers. */
async function mountChat(prompts: SentImagePrompts = {}, pageSize = 50): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 800, height: 800 } });
  context.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  const page = await context.newPage();
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
  // Chromium's own scroll anchoring would hide a missing correction, and Safari has none.
  await page.addStyleTag({ content: "[data-chat-log] { overflow-anchor: none; }" });
  await page.evaluate(async ({ origin, prompts, sentImagesModule, pageSize }) => {
    const { act, createElement, createRoot } = await import(`${origin}/sign-out-shell-browser-harness.js`) as unknown as HarnessModules;
    const sentImages = await import(`${origin}${sentImagesModule}`) as typeof import("@cairn/chat-view/sentImages");
    const imageSource = await import(`${origin}/src/features/transport/sent-images.ts`) as typeof import("../src/features/transport/sent-images.ts");
    const { SentImageDialog } = await import(`${origin}/src/features/chat/SentImageDialog.tsx`) as typeof import("../src/features/chat/SentImageDialog.tsx");
    const chat = await import(`${origin}/src/features/chat/AgentChat.tsx`) as typeof import("../src/features/chat/AgentChat.tsx");
    const transport = await import(`${origin}/src/features/chat/transport.ts`) as typeof import("../src/features/chat/transport.ts");
    const { CancelWaitingContext } = await import(`${origin}/src/features/send/cancelWaiting.ts`) as typeof import("../src/features/send/cancelWaiting.ts");
    const canceled: string[] = [];
    const cancelRef = { current: (sends: readonly Readonly<{ sendId: string }>[]) => { canceled.push(sends.map((send) => send.sendId).join("+")); } };
    await import(`${origin}/src/styles.css`);
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    let now = 0;
    let timers: Array<{ at: number; run: () => void }> = [];
    const clock = {
      now: () => now,
      schedule: (run: () => void, delay: number) => {
        const timer = { at: now + delay, run };
        timers.push(timer);
        return () => { timers = timers.filter((other) => other !== timer); };
      },
    };
    // Two of every five messages are tool calls; every session holds the same IDs.
    const message = (index: number) => prompts[index] !== undefined ? {
      ...prompts[index], images: [...prompts[index].images], kind: "you" as const,
      // A send belongs to the one session it was typed into.
      ...(prompts[index].sends && { sends: prompts[index].sends.map((id) => `${id} in ${props.sessionId}`) }), sender: { kind: "operator" as const },
      itemId: `message-${String(index)}`, revision: 1, recordedAt: null, clip: prompts[index].clip ?? { clipped: false as const }, abandoned: false,
    } : ({
      ...(index % 5 < 2 ? { kind: "tool" as const, toolName: "Bash", inputSummary: "ls" } : { kind: "agent" as const }),
      itemId: `message-${String(index)}`, revision: 1, recordedAt: null,
      text: `Message ${String(index)} ${"word ".repeat((index * 37) % 200)}`, clip: { clipped: false as const }, abandoned: false,
    });
    const messages = (from: number, to: number) => Array.from({ length: to - from }, (_, position) => message(from + position));
    let newest = 400;
    let inFlight: { cursor: string | undefined; before: boolean; settle: Parameters<import("../src/features/chat/transport.ts").ChatTranscriptTransport["readTranscript"]>[1] } | null = null;
    const host = document.createElement("div");
    host.style.cssText = "display: flex; flex-direction: column; height: 100000px";
    document.body.replaceChildren(host);
    const root = createRoot(host);
    const settled = async (change: () => void): Promise<void> => act(async () => {
      change();
      await Promise.resolve();
    });
    const painted = () => new Promise<void>((resolve) => { requestAnimationFrame(() => requestAnimationFrame(() => resolve())); });
    const log = () => document.querySelector("[data-chat-log]") as HTMLElement;
    const liveUrls = new Set<string>();
    const createUrl = URL.createObjectURL.bind(URL);
    const revokeUrl = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = (blob) => {
      const url = createUrl(blob);
      liveUrls.add(url);
      return url;
    };
    URL.revokeObjectURL = (url) => {
      liveUrls.delete(url);
      revokeUrl(url);
    };
    const harness: ChatHarness = {
      sent: [],
      canceled,
      liveUrls,
      timerDue: (milliseconds) => timers.some((timer) => timer.at === now + milliseconds),
      advance: (milliseconds) => settled(() => {
        const end = now + milliseconds;
        for (;;) {
          const due = timers.filter((timer) => timer.at <= end).toSorted((first, second) => first.at - second.at)[0];
          if (due === undefined) break;
          timers = timers.filter((timer) => timer !== due);
          now = due.at;
          due.run();
        }
        now = end;
      }),
      answer: (newMessages = 0, next = {}) => settled(() => {
        if (inFlight === null) throw new Error("no read is in flight");
        const { cursor, before, settle } = inFlight;
        inFlight = null;
        newest += newMessages;
        const waiting = next.waiting === undefined ? {} : { waiting: next.waiting };
        const at = cursor === undefined ? newest : Number(cursor);
        if (before) {
          settle({ kind: "page", items: messages(at - pageSize, at).toReversed(), cursor: String(at - pageSize), reachedEnd: false, ...waiting });
        } else {
          settle({ kind: "page", items: messages(cursor === undefined ? newest - pageSize : at - 1, newest), cursor: String(newest), reachedEnd: false, ...waiting });
        }
        render(next);
      }),
      change: async (next) => {
        await settled(() => render(next));
        await painted();
      },
      resize: (height) => {
        host.style.height = `${String(host.clientHeight - log().clientHeight + height)}px`;
      },
      scrolledBy: async (change) => {
        const scrolled = new Promise((resolve) => { log().addEventListener("scroll", resolve, { once: true }); });
        change();
        await scrolled;
      },
    };
    const value = {
      store: new transport.ChatTranscriptStore(),
      readTranscript: (request, settle) => {
        const before = request.direction === "before";
        inFlight = { cursor: request.cursor, before, settle };
        harness.sent.push(`${request.direction} ${request.cursor ?? "newest"}`);
        return `read-${String(harness.sent.length)}`;
      },
    } satisfies import("../src/features/chat/transport.ts").ChatTranscriptTransport;
    const images = imageSource.createSentImageSource("example-token", { now: clock.now, schedule: (delay, run) => clock.schedule(run, delay) });
    let props: ChatProps = { active: true, paneId: "pane", sessionId: "session-a", toolCalls: true };
    const render = (next: Partial<ChatProps>) => {
      props = { ...props, ...next };
      host.style.display = props.active ? "flex" : "none";
      root.render(createElement(CancelWaitingContext, { value: cancelRef }, createElement(transport.ChatTranscriptProvider, { value }, createElement(sentImages.SentImagesProvider, { source: images, viewer: SentImageDialog },
        createElement(chat.AgentChat, {
          ...props, key: props.paneId, agentName: "agent", bare: true, clock, nodeId: "orbit", vendor: "claude",
          onShowToolCalls: () => render({ toolCalls: true }),
        })))));
    };
    await settled(() => render({}));
    window.chatHarness = harness;
  }, { origin: sharedWebTestServerUrl(), prompts, sentImagesModule: chatViewModule("sentImages"), pageSize });
  return page;
}

const chat = {
  advance: (page: Page, milliseconds: number) => page.evaluate((step) => window.chatHarness.advance(step), milliseconds),
  /** Waits until something is scheduled for exactly this long from now. */
  timerDue: (page: Page, milliseconds: number) => page.waitForFunction((wait) => window.chatHarness.timerDue(wait), milliseconds),
  answer: (page: Page, newMessages = 0, next: Partial<ChatProps> = {}) => page.evaluate(([count, props]) => window.chatHarness.answer(count, props), [newMessages, next] as const),
  change: (page: Page, next: Partial<ChatProps>) => page.evaluate((props) => window.chatHarness.change(props), next),
  olderReads: (page: Page) => page.evaluate(() => window.chatHarness.sent.filter((read) => /^before \d/u.test(read))),
  scrollTo: (page: Page, top: number) => page.evaluate((to) => window.chatHarness.scrolledBy(() => {
    (document.querySelector("[data-chat-log]") as HTMLElement).scrollTop = to;
  }), top),
  /** Scrolls the newest session's message to just above the top edge. */
  scrollToMessage: (page: Page, itemId: string) => page.locator(`[data-chat-item="${itemId}"]`).last().evaluate((row) => (
    window.chatHarness.scrolledBy(() => {
      const log = row.closest("[data-chat-log]") as HTMLElement;
      log.scrollTop += row.getBoundingClientRect().top - log.getBoundingClientRect().top + 5;
    }))),
  /** Scrolls until this share of the message is above the top edge, and returns where it is then. */
  scrollInto: async (page: Page, itemId: string, share: number) => {
    await page.locator(`[data-chat-item="${itemId}"]`).last().evaluate((row, above) => window.chatHarness.scrolledBy(() => {
      const log = row.closest("[data-chat-log]") as HTMLElement;
      const box = row.getBoundingClientRect();
      log.scrollTop += box.top - log.getBoundingClientRect().top + above * box.height;
    }), share);
    return chat.reading(page, itemId);
  },
  /** Sets the width of the chat, and returns once the browser has painted it. */
  width: (page: Page, pixels: number) => page.evaluate(async (width) => {
    (document.body.firstElementChild as HTMLElement).style.width = `${String(width)}px`;
    await new Promise((resolve) => { requestAnimationFrame(() => requestAnimationFrame(resolve)); });
  }, pixels),
  /** The message at the top edge, or the newest session's named one, with its distance from that edge once the page has painted. */
  reading: (page: Page, itemId?: string) => page.evaluate(async (wanted) => {
    await new Promise((resolve) => { requestAnimationFrame(() => requestAnimationFrame(resolve)); });
    const top = (document.querySelector("[data-chat-log]") as HTMLElement).getBoundingClientRect().top;
    const rows = Array.from(document.querySelectorAll<HTMLElement>("[data-chat-item]"));
    const row = wanted === undefined
      ? rows.find((element) => element.getBoundingClientRect().bottom > top)
      : rows.findLast((element) => element.dataset["chatItem"] === wanted);
    const box = row?.getBoundingClientRect();
    return { itemId: row?.dataset["chatItem"] ?? "none", offset: (box?.top ?? Number.NaN) - top, height: box?.height ?? Number.NaN };
  }, itemId),
};

async function assertStillReading(page: Page, place: { itemId: string; offset: number }, when: string): Promise<void> {
  const moved = (await chat.reading(page, place.itemId)).offset - place.offset;
  assert.ok(Math.abs(moved) <= 1, `${when}, ${place.itemId} moved ${String(moved)} px`);
}

void test("the message being read stays in place when older pages load", async () => {
  const page = await mountChat();
  try {
    await chat.answer(page);
    await chat.advance(page, 500);
    await chat.answer(page);
    // The box becomes just shorter than its content, so pinning to the bottom scrolls to within the top edge's reach.
    await page.evaluate(() => window.chatHarness.scrolledBy(() => {
      const log = document.querySelector("[data-chat-log]") as HTMLElement;
      const end = (log.lastElementChild as HTMLElement).getBoundingClientRect().bottom - log.getBoundingClientRect().top;
      window.chatHarness.resize(Math.floor(end));
    }));
    await chat.advance(page, 500);
    assert.deepEqual(await chat.olderReads(page), [], "the chat's own scroll asks for no older page");
    await page.evaluate(() => window.chatHarness.scrolledBy(() => window.chatHarness.resize(600)));

    // The reader asks while that poll is running, and it brings a message before the older read may go out.
    await chat.scrollTo(page, 0);
    await chat.answer(page, 1);
    assert.equal(await page.locator("[data-chat-jump]").count(), 1, "Jump to latest is offered for the new message");
    assert.deepEqual(await chat.olderReads(page), []);
    await chat.advance(page, 500);
    assert.deepEqual(await chat.olderReads(page), ["before 350"]);
    // A long message, read well past its start: its share above the edge stays, not the pixels.
    const long = await chat.scrollInto(page, "message-362", 0.75);
    await chat.width(page, 500);
    const narrow = await chat.reading(page, "message-362");
    assert.ok(narrow.height > long.height + 20, "the message is higher in a narrow log");
    assert.ok(Math.abs(narrow.offset + 0.75 * narrow.height) <= 1, `in a narrow log ${String(-narrow.offset / narrow.height)} of the message is above the edge`);
    await chat.answer(page);
    await assertStillReading(page, narrow, "after the first page");
    await chat.width(page, 800);
    await assertStillReading(page, long, "after the log got its first width back");
    await chat.width(page, 500);

    // A new height moves no text, so a smooth scroll that is under way goes on to its end.
    const missed = await page.evaluate(async () => {
      const log = document.querySelector("[data-chat-log]") as HTMLElement;
      const target = log.scrollTop - 900;
      const ended = new Promise((resolve) => { log.addEventListener("scrollend", resolve, { once: true }); });
      const moving = new Promise((resolve) => { log.addEventListener("scroll", resolve, { once: true }); });
      log.scrollTo({ top: target, behavior: "smooth" });
      await moving;
      window.chatHarness.resize(560);
      await ended;
      window.chatHarness.resize(600);
      return log.scrollTop - target;
    });
    assert.ok(Math.abs(missed) <= 1, `the smooth scroll ended ${String(missed)} px from its end`);
    for (let poll = 0; poll < 4; poll += 1) {
      await chat.advance(page, 1_000);
      await chat.answer(page);
    }
    assert.deepEqual(await chat.olderReads(page), ["before 350"], "one request loads one page");

    await chat.advance(page, 500);
    await chat.scrollTo(page, 0);
    const second = await chat.reading(page);
    await chat.answer(page);
    await assertStillReading(page, second, "after the second page");

    // The third page lands while the Terminal side hides the log.
    await chat.advance(page, 1_000);
    await chat.answer(page);
    await chat.advance(page, 500);
    await chat.scrollTo(page, 0);
    const third = await chat.reading(page);
    await chat.change(page, { active: false });
    await chat.answer(page);
    await chat.change(page, { active: true });
    await assertStillReading(page, third, "after a page landed while the log was hidden");
    assert.deepEqual(await chat.olderReads(page), ["before 350", "before 300", "before 250"]);

    // A new session starts below. Fifty messages arrive between its two opening reads, which leaves a gap marker
    // with nothing missing: the older page that closes the gap only removes the marker.
    await chat.change(page, { sessionId: "session-b" });
    await chat.answer(page);
    await chat.advance(page, 500);
    await chat.answer(page, 50);
    await chat.advance(page, 500);
    await chat.scrollToMessage(page, "message-423");
    const belowGap = await chat.reading(page);
    // The older page gets no answer in time, so the marker offers its button, which makes it higher.
    await chat.advance(page, 10_000);
    const loadMissing = page.locator("[data-chat-missing] button");
    assert.equal(await loadMissing.count(), 1);
    await assertStillReading(page, belowGap, "after filling the gap above stopped");
    await loadMissing.evaluate((button: HTMLElement) => button.click());
    await assertStillReading(page, belowGap, "after Load them");
    await chat.advance(page, 1_000);
    await chat.answer(page);
    assert.equal(await page.locator("[data-chat-missing]").count(), 0);
    await assertStillReading(page, belowGap, "after the gap marker above went away");

    // The first session's older page lands while the reader is at a message whose ID is in both sessions.
    await chat.scrollTo(page, 0);
    await chat.scrollToMessage(page, "message-383");
    const inBoth = await chat.reading(page);
    await chat.answer(page);
    assert.equal((await chat.olderReads(page)).at(-1), "before 200");
    await assertStillReading(page, inBoth, "after an older page of the session above");

    await chat.change(page, { toolCalls: false });
    await chat.scrollToMessage(page, "message-384");
    const showCalls = page.locator("[data-chat-item=message-384] + [data-chat-hidden-calls] button").last();
    const clickedAt = await showCalls.evaluate((element) => (
      element.getBoundingClientRect().top - (element.closest("[data-chat-log]") as HTMLElement).getBoundingClientRect().top));
    await showCalls.click();
    await assertStillReading(page, { itemId: "message-385", offset: clickedAt }, "after Show calls");
  } finally {
    await page.context().close();
  }
});

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

const sentImage = (id: string, state: SentImage["state"] = "kept"): SentImage => ({ id, type: "png", sizeBytes: PNG.byteLength, state });

/** Runs the chat over these prompts, with each image request held until the test answers it. */
async function withSentImages(prompts: SentImagePrompts, body: (page: Page, host: {
  /** The next image request, oldest first. */
  readonly request: () => Promise<Route>;
  /** Every image asked for so far. */
  readonly asked: readonly string[];
}) => Promise<void>, pageSize?: number): Promise<void> {
  const page = await mountChat(prompts, pageSize);
  const asked: string[] = [];
  const held: Route[] = [];
  const waiting: ((route: Route) => void)[] = [];
  try {
    await page.route(`**${SENT_IMAGE_PATH_PREFIX}*`, (route) => {
      asked.push(new URL(route.request().url()).pathname.slice(SENT_IMAGE_PATH_PREFIX.length));
      const next = waiting.shift();
      if (next === undefined) held.push(route);
      else next(route);
    });
    await page.evaluate(() => { (document.body.firstElementChild as HTMLElement).style.height = "600px"; });
    await chat.answer(page);
    await body(page, { asked, request: () => {
      const route = held.shift();
      return route === undefined ? new Promise((resolve) => { waiting.push(resolve); }) : Promise.resolve(route);
    } });
  } finally {
    await page.context().close();
  }
}

const box = (page: Page, id: string) => page.locator(`[data-chat-sent-image="${id}"]`);
const picture = (page: Page, id: string) => box(page, id).getByRole("button");
const liveUrls = (page: Page) => page.evaluate(() => [...window.chatHarness.liveUrls]);

void test("a sent image's words stay until its picture is drawn, and an image that cannot show says why", () => withSentImages({
  399: {
    text: `Look.\n\n${["one", "gone", "lost", "refused", "text", "torn", "late"].map((name) => `Attached image: /tmp/${name}.png`).join("\n")}`,
    images: [sentImage("one"), sentImage("gone", "gone"), sentImage("lost", "not-kept"), sentImage("refused"), sentImage("text"), sentImage("torn"), sentImage("late")],
  },
}, async (page, { request }) => {
  assert.equal(await box(page, "one").innerText(), "Attached image: /tmp/one.png");
  const first = await request();
  assert.equal(first.request().headers()["authorization"], "Bearer example-token");
  await first.fulfill({ body: PNG });
  await picture(page, "one").waitFor();
  assert.equal(await box(page, "one").innerText(), "");
  await (await request()).fulfill({ status: 403 });
  await (await request()).fulfill({ body: "<svg/>", contentType: "image/png" });
  await (await request()).fulfill({ body: PNG.subarray(0, 20) });
  await (await request()).fulfill({ status: 503 });
  const says = (id: string, words: string) => box(page, id).getByRole("status").getByText(words, { exact: true }).waitFor();
  await says("late", "Trying again");
  await says("gone", "Image not available");
  await says("lost", "Image not kept");
  await says("refused", "Image not available");
  await says("text", "Image not available");
  await says("torn", "Image not available");
  assert.equal(await box(page, "torn").innerText(), "Image not available\nAttached image: /tmp/torn.png");
  assert.equal(await page.locator("[data-chat-item=message-399] p").innerText(), "Look.");

  await chat.advance(page, 5_000);
  await (await request()).abort("connectionfailed");
  await chat.timerDue(page, 10_000);
  await page.evaluate(() => Object.defineProperty(document, "hidden", { configurable: true, value: true }));
  await chat.advance(page, 10_000);
  assert.equal(await page.evaluate(() => window.chatHarness.timerDue(10_000)), true, "a hidden tab waits again and asks for nothing");
  await page.evaluate(() => Reflect.deleteProperty(document, "hidden"));
  await chat.advance(page, 10_000);
  await request();
  await chat.advance(page, 120_000);
  await chat.timerDue(page, 20_000);
  await chat.advance(page, 20_000);
  await (await request()).fulfill({ body: PNG });
  await picture(page, "late").waitFor();
  assert.deepEqual(await page.locator("[data-chat-sent-image]").evaluateAll((boxes) => boxes.map((node) => node.getAttribute("data-chat-sent-image"))),
    ["one", "gone", "lost", "refused", "text", "torn", "late"]);
}));

void test("images load one at a time and only while they are on the screen", () => withSentImages({
  380: { text: "Older.", images: [sentImage("older")] },
  399: { text: "Newest.", images: [sentImage("one"), sentImage("two")] },
}, async (page, { asked, request }) => {
  const first = await request();
  await chat.reading(page);
  assert.deepEqual(asked, ["one"], "the second waits for the first");
  await page.evaluate(() => Object.defineProperty(document, "hidden", { configurable: true, value: true }));
  await first.fulfill({ body: PNG });
  await picture(page, "one").waitFor();
  assert.equal(await page.evaluate(() => window.chatHarness.timerDue(5_000)), true, "a tab hidden meanwhile asks for no image that was waiting");
  await page.evaluate(() => Reflect.deleteProperty(document, "hidden"));
  await chat.advance(page, 5_000);
  const second = await request();
  assert.deepEqual(asked, ["one", "two"]);
  // Leaving the screen ends the read in flight, so it cannot hold back what the reader is looking at.
  const ended = page.waitForEvent("requestfailed");
  await chat.scrollToMessage(page, "message-380");
  assert.equal((await ended).url(), second.request().url());
  await (await request()).fulfill({ body: PNG });
  await picture(page, "older").waitFor();
  assert.deepEqual(asked, ["one", "two", "older"]);
  await page.locator("[data-chat-jump]").or(page.locator("[data-chat-item=message-399]")).last().scrollIntoViewIfNeeded();
  await (await request()).fulfill({ body: PNG });
  await picture(page, "two").waitFor();
  assert.deepEqual(asked, ["one", "two", "older", "two"], "a picture already shown is not loaded again");
}));

void test("the text under a sent image stays in place while its picture loads", () => withSentImages({
  380: { text: "Older.\n\nAttached image: /tmp/one.png\nAttached image: /tmp/two.png", images: [sentImage("one"), sentImage("two")] },
}, async (page, { request }) => {
  await chat.scrollInto(page, "message-380", 0.3);
  const below = await chat.reading(page, "message-381");
  for (const id of ["one", "two"]) {
    await (await request()).fulfill({ body: PNG });
    await picture(page, id).waitFor();
    await assertStillReading(page, below, `after picture ${id}`);
  }
}));

void test("a picture opens full size and its address is released only when its agent leaves the page", () => withSentImages({
  399: { text: "Look.", images: [sentImage("one")] },
}, async (page, { request }) => {
  await (await request()).fulfill({ body: await page.screenshot() });
  await picture(page, "one").focus();
  await page.keyboard.press("Enter");
  const full = page.getByRole("dialog", { name: "Sent image" }).getByRole("img");
  await full.waitFor();
  assert.ok(await full.evaluate((image: HTMLImageElement) => image.width) > 600, "an image as wide as the page fills most of it");
  assert.deepEqual(await liveUrls(page), [await full.getAttribute("src")], "the dialog shows the bytes already loaded");
  await page.keyboard.press("Escape");
  await full.waitFor({ state: "detached" });
  // The dialog hands the focus back one timer after it is gone.
  const small = await picture(page, "one").elementHandle();
  await page.waitForFunction((button) => button === document.activeElement, small);
  await chat.change(page, { active: false });
  await chat.change(page, { active: true });
  assert.equal((await liveUrls(page)).length, 1, "hiding the chat keeps it");
  await chat.change(page, { paneId: "other" });
  assert.deepEqual(await liveUrls(page), []);
}));

const SENT = { sendId: "send-1", text: "Look.", sentAt: "2026-01-01T00:00:00.000Z", images: [`data:image/png;base64,${PNG.toString("base64")}`, `data:image/png;base64,${PNG.toString("base64")}`.replace(";base64", ";copy=2;base64")] };
const RECORD = { 400: { text: "Look.", images: [sentImage("send-1-1"), sentImage("send-1-2")] } };
const copiesDrawn = (page: Page) => page.locator("img[src^='data:']").count();

/** Sends the prompt, then brings its record and its receipt with the next read. */
async function echoed(page: Page, between: () => Promise<void> = () => Promise.resolve(), sent = SENT): Promise<void> {
  await chat.change(page, { sentPrompts: [sent] });
  await between();
  await chat.advance(page, 60_000);
  await chat.answer(page, 1, { sentPrompts: [] });
}

/** Where the message's picture boxes are, and a check that they are still there. */
function boxPlaces(page: Page) {
  const places = () => page.locator("[data-chat-echo-image], [data-chat-sent-image]").evaluateAll((boxes) => boxes.map((node) => {
    const { x, y, width, height } = node.getBoundingClientRect();
    return { x, y, width, height };
  }));
  // Within a pixel: a log held at its end rounds its scroll position.
  const unmoved = async (before: Awaited<ReturnType<typeof places>>): Promise<void> => {
    const now = await places();
    assert.equal(now.length, before.length);
    now.forEach((place, index) => {
      for (const side of ["x", "y", "width", "height"] as const) assert.ok(Math.abs(place[side] - (before[index]?.[side] ?? Number.NaN)) <= 1, `box ${String(index)} moved in ${side}`);
    });
  };
  return { places, unmoved };
}

void test("an echo shows the browser's pictures, and its record takes the boxes over without a move or a blank", () => withSentImages(RECORD, async (page, { asked, request }) => {
  const { places, unmoved } = boxPlaces(page);
  let before: Awaited<ReturnType<typeof places>> = [];
  await echoed(page, async () => {
    before = await places();
    assert.deepEqual(await page.locator("[data-chat-echo-image] img").evaluateAll((images) => images.map((image) => image.getAttribute("src"))), SENT.images);
    // Every change to the page from here on notes, before it is painted, whether each box has a picture drawn in it.
    await page.evaluate(() => {
      const root = document.documentElement;
      root.dataset["blankBoxes"] = "0";
      const look = (): void => {
        const boxes = Array.from(document.querySelectorAll("[data-chat-echo-image], [data-chat-sent-image]"));
        const drawn = boxes.filter((node) => Array.from(node.querySelectorAll("img")).some((image) =>
          image.complete && image.naturalWidth > 0 && image.checkVisibility({ visibilityProperty: true })));
        if (boxes.length !== 2 || drawn.length !== 2) root.dataset["blankBoxes"] = String(Number(root.dataset["blankBoxes"]) + 1);
      };
      look();
      new MutationObserver(look).observe(document.body, { attributes: true, childList: true, subtree: true });
    });
  });
  assert.equal(await page.locator("[data-chat-echo]").count(), 0);
  await unmoved(before);
  for (const id of ["send-1-1", "send-1-2"]) {
    await (await request()).fulfill({ body: PNG });
    await picture(page, id).waitFor();
  }
  await chat.reading(page);
  assert.deepEqual(asked, ["send-1-1", "send-1-2"]);
  await unmoved(before);
  assert.equal(await page.evaluate(() => document.documentElement.dataset["blankBoxes"]), "0");
  assert.equal(await copiesDrawn(page), 0);
  // Released, not merely hidden: a chat mounted again has only the host's pictures.
  await chat.change(page, { paneId: "other" });
  await chat.change(page, { paneId: "pane" });
  assert.equal(await copiesDrawn(page), 0);
}));

// One picture and no words: the narrowest message, in a chat that does not scroll.
void test("in a chat of one message, the picture does not move when the record takes over", () => withSentImages(
  { 400: { text: "", images: [sentImage("send-1-1")] } },
  async (page) => {
    // The largest chat text, so the echo's header is wider than the picture, in a log tall enough to hold it all.
    await page.evaluate(() => {
      (document.body.firstElementChild as HTMLElement).style.height = "1400px";
      localStorage.setItem("cairn.chat.text-size", "20");
      window.dispatchEvent(new StorageEvent("storage", { key: "cairn.chat.text-size" }));
    });
    // Loads the older history first, so that the next answer is the poll that brings the record.
    await chat.advance(page, TRANSCRIPT_READ_FLOOR_MS);
    await chat.answer(page);
    const { places, unmoved } = boxPlaces(page);
    let before: Awaited<ReturnType<typeof places>> = [];
    await echoed(page, async () => {
      before = await places();
      assert.equal(before.length, 1);
      assert.ok(await page.locator("[data-chat-log]").evaluate((log) => log.scrollHeight <= log.clientHeight), "the chat is too short to scroll");
      assert.ok(await page.locator("[data-chat-echo-status]").isVisible());
    }, { ...SENT, text: "", images: SENT.images.slice(0, 1) });
    assert.equal(await page.locator("[data-chat-echo]").count(), 0);
    await unmoved(before);
  }, 1));

void test("a record's copies outlast an agent switch and go when the pane has another session", () => withSentImages(RECORD, async (page) => {
  await echoed(page);
  assert.equal(await copiesDrawn(page), 2);
  await chat.change(page, { paneId: "other", sentPrompts: [] });
  await chat.change(page, { paneId: "pane", sentPrompts: [] });
  assert.equal(await copiesDrawn(page), 2, "back on the agent, its boxes still have them");
  // A new session repeats the item IDs, so a copy that was kept would show in its boxes.
  await chat.change(page, { sessionId: "session-b" });
  await chat.answer(page);
  await chat.change(page, { paneId: "other", sentPrompts: [] });
  await chat.change(page, { paneId: "pane", sentPrompts: [] });
  assert.equal(await copiesDrawn(page), 0);
}));

void test("a refused prompt has its images back in the composer, with previews that draw", async () => {
  const context = await browser.newContext({ viewport: { width: 800, height: 800 } });
  context.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  try {
    const page = await context.newPage();
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
    await page.evaluate(async (origin) => {
      const harness = await import(`${origin}/test/agent-composer-draft-strict-harness.mts`) as typeof import("./agent-composer-draft-strict-harness.mts");
      const host = document.createElement("div");
      document.body.replaceChildren(host);
      harness.mountComposerDraftsFixture(host);
    }, sharedWebTestServerUrl());
    await page.locator("[data-prompt-attachment-input]").setInputFiles({ name: "one.png", mimeType: "image/png", buffer: PNG });
    const preview = page.getByRole("list", { name: "Attached images" }).getByRole("img");
    await preview.waitFor();
    await page.locator("textarea").fill("Look.");
    await page.locator("textarea").press("Enter");
    await preview.waitFor({ state: "detached" });
    await page.getByRole("button", { name: "Refuse A's send" }).click();
    // The notice shows once the refusal is handled, whether or not the images came back.
    await page.getByText("Images could not be saved on the machine.").first().waitFor();
    assert.equal(await preview.count(), 1, "the refused image is back in the composer");
    assert.ok(await preview.evaluate(async (image: HTMLImageElement) => {
      await image.decode();
      return image.naturalWidth > 0;
    }));
    assert.equal(await page.locator("textarea").inputValue(), "Look.");
  } finally {
    await context.close();
  }
});

void test("a refused terminal drop stays in Terminal when a canceled message's image returns", async () => {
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
    const preview = page.locator("[data-prompt-attachments] img");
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
    await page.getByRole("button", { name: "Cancel two waiting" }).click();
    await page.locator('[data-fixture-edit="two"]').click();
    await page.locator("[data-image-read-started]").waitFor({ state: "attached" });
    await page.getByRole("tab", { name: "Terminal" }).click();
    assert.equal(await preview.count(), 0);
    await page.locator("[data-terminal-view]").evaluate((target) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(["wrong"], "wrong.png", { type: "image/png" }));
      target.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }));
    });
    await page.evaluate(() => (window as unknown as { finishRead: () => void }).finishRead());
    await page.getByText(promptAttachmentProblemText("type"), { exact: true }).first().waitFor();
    assert.equal(await preview.count(), 1);
    assert.equal(await page.getByRole("tab", { name: "Terminal" }).getAttribute("aria-selected"), "true");
  } finally {
    await page.close();
  }
});

void test("pasting and dropping on either agent view adds unsent images, and the terminal view's open in the chat", async () => {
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
    const dispatch = (selector: string, type: "paste" | "drop" | "dragover", name: string, bytes = PNG, text = ""): Promise<boolean> => (
      page.locator(selector).evaluate((target, { type, name, bytes, text }) => {
        const transfer = new DataTransfer();
        if (name !== "") transfer.items.add(new File([new Uint8Array(bytes)], name, { type: "image/png" }));
        if (text !== "") transfer.setData("text/plain", text);
        const event = type === "paste"
          ? new ClipboardEvent(type, { bubbles: true, cancelable: true, clipboardData: transfer })
          : new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: transfer });
        target.dispatchEvent(event);
        return event.defaultPrevented;
      }, { type, name, bytes: [...bytes], text })
    );
    await page.getByRole("button", { name: "kill", exact: true }).click();
    const confirmation = page.getByRole("alertdialog", { name: "Kill confirmation" });
    await confirmation.getByRole("heading").click();
    assert.equal(await dispatch("body", "paste", "behind-dialog.png"), false);
    assert.equal(await dispatch("[data-terminal-view]", "drop", "behind-dialog.png"), false);
    assert.equal(await page.locator("[data-prompt-attachments]").count(), 0);
    await confirmation.getByRole("button", { name: "Cancel" }).click();
    await confirmation.waitFor({ state: "detached" });
    assert.equal(await dispatch("[data-terminal-view]", "dragover", "drag.png"), true);
    assert.equal(await dispatch("[data-terminal-view]", "paste", "", PNG, "plain"), false);
    assert.equal(await dispatch("[data-terminal-view]", "paste", "mixed.png", PNG, "mixed"), false);
    assert.equal(await dispatch("[data-terminal-view]", "drop", "wrong.png", Buffer.from("wrong")), true);
    await page.getByText(promptAttachmentProblemText("type"), { exact: true }).first().waitFor();
    assert.equal(await page.getByRole("tab", { name: "Terminal" }).getAttribute("aria-selected"), "true", "an image that cannot be added leaves the view");
    const box = page.getByRole("combobox", { name: "Message to the agent" });
    const chatTookIt = async (label: string): Promise<void> => {
      await page.waitForFunction(() => document.activeElement?.id === "agent-send-prompt");
      assert.equal(await page.getByRole("tab", { name: "Chat" }).getAttribute("aria-selected"), "true", label);
      assert.equal(await box.count(), 1, label);
    };
    const onTerminal = async (view: string, step: () => Promise<unknown>): Promise<void> => {
      if (view === "terminal") await step();
    };
    for (const view of ["terminal", "chat"] as const) {
      const tab = page.getByRole("tab", { name: view === "terminal" ? "Terminal" : "Chat" });
      await tab.click();
      assert.equal(await dispatch(`[data-view-tab='${view}']`, "paste", "tab.png"), true);
      await onTerminal(view, () => chatTookIt("paste on the tab"));
      await page.getByRole("button", { name: "Remove tab.png" }).click();
      await onTerminal(view, () => tab.click());
      const pasteTarget = view === "terminal" ? "[data-terminal-view] [tabindex='0']" : "body";
      const focused = page.locator(pasteTarget);
      if (view === "terminal") await focused.focus();
      else await page.getByText("Fixture chat").click();
      for (const type of ["paste", "drop"] as const) {
        const name = `${view}-${type}.png`;
        await onTerminal(view, async () => {
          await tab.click();
          await focused.focus();
        });
        const target = type === "paste" ? pasteTarget : `[data-${view}-view]`;
        assert.equal(await dispatch(target, type, name), true, `${view} ${type} is handled`);
        await page.getByRole("img", { name, exact: true }).waitFor();
        await onTerminal(view, () => chatTookIt(`${view} ${type}`));
      }
      if (view === "chat") assert.equal(await focused.evaluate((element) => document.activeElement === element), true);
    }
    assert.equal(await dispatch("[data-chat-view]", "drop", "extra.png"), true);
    await page.getByText(promptAttachmentProblemText("count"), { exact: true }).first().waitFor();
    assert.equal(await page.getByRole("list", { name: "Attached images" }).getByRole("img").count(), 4);
    await page.getByRole("button", { name: "Disable the composer" }).click();
    await page.getByText("Open the queued question first", { exact: true }).first().waitFor();
    assert.equal(await dispatch("[data-chat-view]", "dragover", "blocked.png"), false);
    assert.equal(await dispatch("[data-chat-view]", "drop", "blocked.png"), false);
    assert.equal(await dispatch("textarea", "paste", "blocked.png"), false);
    assert.equal(await page.getByRole("list", { name: "Attached images" }).getByRole("img").count(), 4);
    assert.equal(await page.locator("[data-story-sends]").textContent(), "");
  } finally {
    await page.close();
  }
});

void test("a canceled message says Canceled, and only the one that arrived after all goes away", async () => {
  const page = await mountChat({
    395: { text: "Taken back twice.", images: [], canceled: true, sends: ["twice"] },
    396: { text: "Taken back twice.", images: [], canceled: true, sends: ["twice"] },
    397: { text: "Taken back for good.", images: [], canceled: true, sends: ["kept"] },
    398: { text: "Sent again later.", images: [], canceled: true, sends: ["resent"] },
    399: { text: "Sent again later.", images: [], sends: ["resent"] },
  });
  try {
    await chat.answer(page);
    const canceled = page.locator("[data-chat-item]", { has: page.locator("[data-chat-canceled]") });
    await canceled.first().waitFor();
    assert.equal(await page.locator("[data-chat-item=message-395]").count(), 0);
    assert.deepEqual(await canceled.evaluateAll((rows) => rows.map((row) => row.getAttribute("data-chat-item"))), ["message-396", "message-397"]);
    assert.match(await canceled.last().innerText(), /Taken back for good\.[\s\S]*Canceled/u);
    assert.equal(await page.locator("[data-chat-item=message-398]").count(), 0);
    assert.equal(await page.locator("[data-chat-item=message-399]").count(), 1);
  } finally {
    await page.close();
  }
});

void test("a gap stays when the canceled message before it is hidden", async () => {
  const page = await mountChat({
    399: { text: "Sent again later.", images: [], canceled: true, sends: ["resent"] },
    405: { text: "Sent again later.", images: [], sends: ["resent"] },
  });
  try {
    await chat.answer(page);
    await chat.advance(page, 500);
    await chat.answer(page, 50);
    await page.locator("[data-chat-item=message-405]").waitFor();
    assert.equal(await page.locator("[data-chat-item=message-399]").count(), 0);
    assert.equal(await page.locator("[data-chat-missing]").count(), 1);
  } finally {
    await page.close();
  }
});

void test("a canceled message is drawn in both parts of a session that is shown twice", async () => {
  const page = await mountChat({ 399: { text: "Taken back once.", images: [], canceled: true, sends: ["once"] } });
  try {
    await chat.answer(page);
    for (const sessionId of ["session-b", "session-a"]) {
      await chat.change(page, { sessionId });
      await chat.advance(page, 500);
      await chat.answer(page);
    }
    assert.deepEqual(
      await page.locator("[data-chat-segment]").evaluateAll((parts) => parts.map((part) => [part.getAttribute("data-chat-session"), part.querySelectorAll("[data-chat-canceled]").length])),
      [["session-a", 1], ["session-b", 1], ["session-a", 1]],
    );
  } finally {
    await page.close();
  }
});

void test("the reader's place holds when the receipt hides the canceled message at the top edge", async () => {
  const page = await mountChat({
    382: { text: "Sent again later.", images: [], canceled: true, sends: ["resent"] },
    400: { text: "Sent again later.", images: [], sends: ["resent"] },
  });
  try {
    await chat.answer(page);
    await page.evaluate(() => window.chatHarness.scrolledBy(() => window.chatHarness.resize(600)));
    await chat.scrollToMessage(page, "message-382");
    const under = await chat.reading(page, "message-383");
    await chat.advance(page, 500);
    await chat.answer(page, 1);
    await page.locator("[data-chat-item=message-400]").waitFor({ state: "attached" });
    assert.equal(await page.locator("[data-chat-item=message-382]").count(), 0);
    await assertStillReading(page, under, "after the canceled message above went away");
  } finally {
    await page.close();
  }
});

void test("Cancel is offered only when every waiting message has the page's own row", async () => {
  const page = await mountChat();
  try {
    const sentPrompts = ["first", "second"].map((sendId) => ({ sendId, text: `Waiting ${sendId}`, sentAt: "2026-12-27T10:00:00.000Z", images: [] }));
    const buttons = page.locator("[data-chat-echo-cancel]");
    await chat.answer(page, 0, { sentPrompts, waiting: ["first", "elsewhere"] });
    await page.locator("[data-chat-echo=second]").waitFor();
    assert.equal(await buttons.count(), 0);
    await chat.advance(page, 500);
    await chat.answer(page, 0, { waiting: ["first", "second"] });
    await buttons.first().waitFor();
    assert.deepEqual(await buttons.allInnerTexts(), ["Cancel all", "Cancel all"]);
    await buttons.first().click();
    assert.deepEqual(await page.evaluate(() => window.chatHarness.canceled), ["first+second"]);
  } finally {
    await page.close();
  }
});

void test("a canceled message shows Edit only while editable, by keyboard and after switching back", async () => {
  const page = await mountChat({
    396: { text: "Clipped editable.", images: [], canceled: true, sends: ["clipped"], clip: { clipped: true, shownBytes: 17, totalBytes: 200 } },
    397: { text: "First editable.", images: [], canceled: true, sends: ["one"] },
    398: { text: "Second editable.", images: [], canceled: true, sends: ["two"] },
    399: { text: "Reloaded canceled.", images: [], canceled: true, sends: ["reloaded"] },
  });
  try {
    await page.evaluate(async (origin) => {
      const { canceledEdits } = await import(`${origin}/src/features/send/cancelWaiting.ts`) as typeof import("../src/features/send/cancelWaiting.ts");
      const edited: string[] = [];
      (window as unknown as { edited: string[] }).edited = edited;
      canceledEdits.offer("clipped in session-a", () => edited.push("clipped"));
      canceledEdits.offer("one in session-a", () => edited.push("one"));
      canceledEdits.offer("two in session-a", () => edited.push("two"));
    }, sharedWebTestServerUrl());
    await chat.answer(page);
    const editButtons = page.getByRole("button", { name: "Edit canceled message" });
    await editButtons.first().waitFor();
    assert.equal(await editButtons.count(), 2);
    assert.equal(await page.locator("[data-chat-item=message-396] [data-chat-canceled-edit]").count(), 0);
    assert.equal(await page.locator("[data-chat-item=message-399] [data-chat-canceled-edit]").count(), 0);
    await chat.change(page, { active: false });
    await chat.change(page, { active: true });
    assert.equal(await editButtons.count(), 2);
    const firstEdit = page.locator("[data-chat-item=message-397] [data-chat-canceled-edit]");
    await firstEdit.focus();
    await page.keyboard.press("Enter");
    assert.equal(await firstEdit.count(), 0);
    assert.equal(await editButtons.count(), 1);
    assert.deepEqual(await page.evaluate(() => (window as unknown as { edited: string[] }).edited), ["one"]);
    // Pressing Edit again for the same send does nothing.
    await page.evaluate(async (origin) => {
      const { canceledEdits } = await import(`${origin}/src/features/send/cancelWaiting.ts`) as typeof import("../src/features/send/cancelWaiting.ts");
      canceledEdits.edit("one in session-a");
    }, sharedWebTestServerUrl());
    assert.deepEqual(await page.evaluate(() => (window as unknown as { edited: string[] }).edited), ["one"]);
  } finally {
    await page.close();
  }
});
