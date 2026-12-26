import assert from "node:assert/strict";
import { corpusDocumentHref, promptAttachmentProblemText, SENT_IMAGE_PATH_PREFIX, type LinearTeamKeysResponse, type SentImage } from "@cairn/contract";
import test, { after, before, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ReactNode } from "react";
import { chromium, type Browser, type Page, type Route } from "playwright";
import rehypeSanitize from "rehype-sanitize";

import { CHAT_SANITIZE_SCHEMA, rehypeLocalLinksAsText } from "@cairn/chat-view/localLinks";
import type { ReferenceFacts } from "@cairn/chat-view/references";
import { applyTextRules, type TextRule, type TreeNode } from "@cairn/chat-view/textRules";
import { TRANSCRIPT_READ_FLOOR_MS } from "../src/features/chat/controller.ts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";

/**
 * How the chat shows agent text: which links, paths and terms its rules find, the glossary popover through the real
 * renderer and client, and the reader's place and the sent images in the whole chat with its real controller. What the client or the
 * controller sends is recorded, the test hands in the replies and steps the clocks, so no test waits on time.
 */
interface HarnessModules {
  readonly act: (callback: () => void | Promise<void>) => Promise<void>;
  readonly createElement: (type: unknown, props?: unknown, ...children: unknown[]) => ReactNode;
  readonly createRoot: (container: HTMLElement) => { render: (children: ReactNode) => void };
}

interface Shown {
  readonly open: boolean;
  readonly state: string | null;
  readonly definition: string | null;
  readonly definitionHasMarkup: boolean;
  readonly link: { href: string; label: string; rel: string; target: string } | null;
}

interface GlossaryHarness {
  readonly sent: Array<{ requestId: string; term: string; context: string }>;
  sendWorks: boolean;
  advance(milliseconds: number): Promise<void>;
  reply(frame: Record<string, unknown>): Promise<void>;
  disconnect(): Promise<void>;
  shown(): Shown;
}

interface ChatProps {
  readonly active: boolean;
  /** Each pane is a separate agent, mounted fresh. */
  readonly paneId: string;
  readonly sessionId: string;
  readonly toolCalls: boolean;
  readonly sentPrompts?: readonly Readonly<{ sendId: string; text: string; sentAt: string; images: readonly string[] }>[];
}

/** Prompts with images, keyed by the number of the message they replace. */
type SentImagePrompts = Readonly<Record<number, { readonly text: string; readonly images: readonly SentImage[] }>>;

interface ChatHarness {
  /** The direction and cursor of every read sent, oldest first. */
  readonly sent: string[];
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
    glossaryHarness: GlossaryHarness;
    chatHarness: ChatHarness;
  }
}

const SEARCH = (term: string): string => `https://www.google.com/search?q=${encodeURIComponent(term)}`;
const LONG_TERM = "x".repeat(90);
const FILLER = "word ".repeat(80);
const MESSAGE = [
  "The rename failed with `EBUSY` because   the file",
  "was still open.",
  "",
  "- Retry after `npm ci` finishes.",
  "",
  `${FILLER}then \`${LONG_TERM}\` ends ${FILLER}`,
  "",
  "See [`ripgrep`](https://localhost/docs/gh) for details.",
  "",
  "```sh",
  "echo",
  "```",
].join("\n");

const ASTRAL_TERM = `${"y".repeat(79)}\u{1D400}z`;
const REPEATED = `First \`dup\` here. ${FILLER}${FILLER}Second \`dup\` near the END.`;

const DOCS = "https://localhost/docs";
const LOCAL = "http://localhost:4000/status";
const ADDRESSES = [
  `Open \`${DOCS}\` for the steps.`,
  "",
  `\`${LOCAL}\``,
  "",
  "The `owner/repo` checkout shows `38 agents across 5 machines` and `14 active · 24 waiting` on `\\\\.\\pipe\\example-ipc-0` and `$TMPDIR/example-ipc-0`.",
  "",
  "Read [`https://localhost/shown`](https://localhost/target) first.",
  "",
  "Sign in at `https://someone:secret@localhost/` if asked.",
].join("\n");

let browser: Browser;

before(async () => {
  browser = await chromium.launch({ headless: true });
}, { timeout: WEB_TEST_HANG_CEILING_MS });

after(async () => {
  await browser.close();
});

// The URLs the dev server gives the chat's own imports of these modules, so the test shares their contexts.
const chatViewModule = (name: string): string => `/@fs${pathToFileURL(fileURLToPath(import.meta.resolve(`@cairn/chat-view/${name}`))).pathname}`;
const POPOVER_MODULE = chatViewModule("GlossaryPopover");

async function mountMessages(extra = "", host: "body" | "page-element" = "body"): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1000, height: 800 }, hasTouch: true });
  context.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  const page = await context.newPage();
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
  await page.evaluate(async ({ origin, messageText, popoverModule, host }) => {
    const { act, createElement, createRoot } = await import(`${origin}/sign-out-shell-browser-harness.js`) as unknown as HarnessModules;
    const markdown = await import(`${origin}/@id/@cairn/chat-view/AgentMarkdown`) as typeof import("@cairn/chat-view/AgentMarkdown");
    const glossary = await import(`${origin}/src/features/transport/glossary.ts`) as typeof import("../src/features/transport/glossary.ts");
    const popover = await import(`${origin}${popoverModule}`) as typeof import("@cairn/chat-view/GlossaryPopover");
    await import(`${origin}/src/styles.css`);
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    let now = 0;
    const timers: Array<{ at: number; run: () => void; live: boolean }> = [];
    const clock = {
      now: () => now,
      schedule: (delay: number, run: () => void) => {
        const timer = { at: now + delay, run, live: true };
        timers.push(timer);
        return () => { timer.live = false; };
      },
    };
    const harness: GlossaryHarness = {
      sent: [],
      sendWorks: true,
      async advance(milliseconds) {
        await act(async () => {
          now += milliseconds;
          for (let due = timers.find((timer) => timer.live && timer.at <= now); due !== undefined; due = timers.find((timer) => timer.live && timer.at <= now)) {
            due.live = false;
            due.run();
          }
          await Promise.resolve();
        });
      },
      async reply(frame) {
        await act(async () => {
          client.receive(frame, JSON.stringify(frame));
          await Promise.resolve();
        });
      },
      async disconnect() {
        await act(async () => {
          client.disconnect();
          client.connect();
          await Promise.resolve();
        });
      },
      shown() {
        // A closing popover can stay in the page while it animates out, so only an open one counts.
        const popover = document.querySelector("[data-glossary-popover][data-state=open]");
        const state = popover?.querySelector("[data-glossary-state]");
        const definition = popover?.querySelector("[data-glossary-definition]");
        const link = popover?.querySelector<HTMLAnchorElement>("[data-glossary-link]");
        return {
          open: popover !== null && popover !== undefined,
          state: state?.getAttribute("data-glossary-state") ?? null,
          definition: definition?.textContent ?? null,
          definitionHasMarkup: (definition?.children.length ?? 0) > 0,
          link: link ? { href: link.getAttribute("href") ?? "", label: link.textContent ?? "", rel: link.rel, target: link.target } : null,
        };
      },
    };
    const client = glossary.createGlossaryClient((text) => {
      if (!harness.sendWorks) return false;
      harness.sent.push(JSON.parse(text) as GlossaryHarness["sent"][number]);
      return true;
    }, clock);
    client.connect();
    const chat = document.createElement("div");
    chat.dataset["testSurface"] = "chat";
    const plain = document.createElement("div");
    plain.dataset["testSurface"] = "plain";
    const control = document.createElement("button");
    control.dataset["testControl"] = "";
    control.textContent = "Another control";
    document.body.append(chat, plain, control);
    // React's StrictMode element type; the harness exports no StrictMode, and Chat View runs under it in development.
    const strictMode = Symbol.for("react.strict_mode");
    const message = createElement(markdown.AgentMarkdown, { text: messageText, glossary: client.source });
    let chatContent = message;
    if (host === "page-element") {
      const element = document.createElement("div");
      element.dataset["testPopoverHost"] = "";
      document.body.append(element);
      chatContent = createElement(popover.GlossaryProvider, { source: client.source, container: element }, message);
    }
    await act(() => createRoot(chat).render(createElement(strictMode, null, chatContent)));
    await act(() => createRoot(plain).render(createElement(markdown.AgentMarkdown, { text: "Run `pnpm test` now." })));
    window.glossaryHarness = harness;
  }, { origin: sharedWebTestServerUrl(), messageText: `${MESSAGE}${extra}`, popoverModule: POPOVER_MODULE, host });
  return page;
}

async function withPage(body: (page: Page) => Promise<void>, extra = ""): Promise<void> {
  const page = await mountMessages(extra);
  try {
    await body(page);
  } finally {
    await page.context().close();
  }
}

const harness = {
  advance: (page: Page, milliseconds: number) => page.evaluate((step) => window.glossaryHarness.advance(step), milliseconds),
  reply: (page: Page, frame: Record<string, unknown>) => page.evaluate((sent) => window.glossaryHarness.reply(sent), frame),
  sent: (page: Page) => page.evaluate(() => window.glossaryHarness.sent),
  shown: (page: Page) => page.evaluate(() => window.glossaryHarness.shown()),
};
/** A reply frame for the request, with its fields given separately. */
function definitionFrame(requestId: string, fields: Record<string, unknown>): Record<string, unknown> {
  return {
    type: "glossary.definition",
    requestId,
    ...fields,
  };
}
const term = (page: Page, index: number) => page.locator("[data-test-surface=chat] [data-glossary-term]").nth(index);
const away = async (page: Page) => page.mouse.move(5, 790);

/** Events the browser dispatches outside act render a moment later, so the test waits for the popover to reach the state. */
const until = (page: Page, open: boolean) => page.waitForFunction((want) => window.glossaryHarness.shown().open === want, open);
async function hoverOpen(page: Page, index = 0): Promise<void> {
  await away(page);
  await term(page, index).hover();
  await harness.advance(page, 250);
}

async function lastRequestId(page: Page): Promise<string> {
  const sent = await harness.sent(page);
  return sent.at(-1)?.requestId ?? "";
}

const text = (value: string): TreeNode => ({ type: "text", value });
const element = (tagName: string, children: TreeNode[], properties: Record<string, unknown> = {}): TreeNode => ({ type: "element", tagName, properties, children });
const paragraph = (...children: TreeNode[]): TreeNode => ({ type: "root", children: [element("p", children)] });
const sanitize = (tree: TreeNode): TreeNode => (rehypeSanitize as unknown as (schema: unknown) => (tree: TreeNode) => TreeNode)(CHAT_SANITIZE_SCHEMA)(tree);

/** What the chat's rules and then its sanitizer make of the tree: every link, path and term, in document order. */
function outcomes(tree: TreeNode, facts?: ReferenceFacts): string[] {
  rehypeLocalLinksAsText(facts)(tree);
  const found: string[] = [];
  const visit = (node: TreeNode): void => {
    const glossary = node.data?.["glossary"] as { term: string } | undefined;
    if (node.tagName === "a") found.push(`link ${String(node.properties?.["href"])}`);
    if (node.properties?.["dataChatPath"] !== undefined) found.push(`path ${node.properties["dataChatPath"] as string}`);
    if (glossary !== undefined) found.push(`term ${glossary.term}`);
    node.children?.forEach(visit);
  };
  visit(sanitize(tree));
  return found;
}

type Row = readonly [where: "code" | "text", text: string, outcome: string];
const definedRow = (value: string): Row => ["code", value, `term ${value}`];
const plain = (value: string, where: Row[0] = "code"): Row => [where, value, ""];
const address = (value: string): Row => ["code", value, `link ${value}`];
const CORPUS_NOTE = "_global/example/report.md";

const OUTCOMES: readonly Row[] = [
  ...["EBUSY", "npm ci", "worktree", "git rebase", "useEffect", "windowsHide", "--strict", "idempotent", "ELK", "WebSocket"].map(definedRow),
  address("https://localhost/docs"), address("http://localhost:4000/status"),
  ...["\\\\.\\pipe\\example-ipc-0", "$TMPDIR/example-ipc-0", "src/index.ts", "index.ts", "owner/repo", "ABC-1234", "9dc8a0ee3",
    "v22.23.4", "42", "38 agents across 5 machines", "14 active · 24 waiting", "View on GitHub", "git worktree prune", "name@localhost", "afa4298",
    "javascript:alert(1)", "data:text/html,x", "ftp://localhost/x", "https://someone:secret@localhost/", "https://l\u043ecalhost/docs",
    " https://localhost/docs", "https://localhost/docs "].map((value) => plain(value)),
  ["code", "design.md", "path design.md"],
  ["code", "docs/plan.md", "path docs/plan.md"],
  ["code", CORPUS_NOTE, `path ${CORPUS_NOTE}`],
  ["text", "see docs/plan.md now", "path docs/plan.md"],
  ["text", CORPUS_NOTE, `link ${corpusDocumentHref(CORPUS_NOTE)}`],
  ...["EBUSY", "design.md", "https://localhost/docs"].map((value) => plain(value, "text")),
];

void test("each kind of agent text becomes what the ordered list says", () => {
  assert.deepEqual(OUTCOMES.map(([where, value]) => {
    const child = where === "code" ? element("code", [text(value)]) : text(value);
    return [where, value, outcomes(paragraph(child)).join(", ")];
  }), OUTCOMES);
});

const HASH = "0123456789abcdef0123456789abcdef01234567";
const TEAMS: LinearTeamKeysResponse = {
  incomplete: null,
  teams: [{ key: "CAI", workspace: "example", shared: false }, { key: "OPS2", workspace: "example", shared: false }, { key: "DUP", workspace: "example", shared: true }],
};
const FACTS: ReferenceFacts = { githubRepo: "trig-point/cairn", teamKeys: TEAMS };
const TICKET = "link https://linear.app/example/issue/CAI-6483";
const PULL = "link https://github.com/trig-point/cairn/pull/157";
const COMMIT = "link https://github.com/trig-point/cairn/commit/f373c26";

/** The expected link or plain text for each input, in running text and in a code span. */
function assertRows(rows: readonly Row[], facts: ReferenceFacts = FACTS): void {
  assert.deepEqual(rows.map(([where, value]) => {
    const child = where === "code" ? element("code", [text(value)]) : text(value);
    return [where, value, outcomes(paragraph(child), facts).join(", ")];
  }), rows);
}

const both = (value: string, outcome: string): Row[] => [["text", value, outcome], ["code", value, outcome]];

void test("each kind of reference links to its address in running text and code text", () => {
  assertRows([
    ...both("CAI-6483", TICKET),
    ...both("OPS2-7", "link https://linear.app/example/issue/OPS2-7"),
    ...both("#157", PULL),
    ...both("trig-point/agent-config#629", "link https://github.com/trig-point/agent-config/pull/629"),
    ...both("f373c26", COMMIT),
    ...both(HASH, `link https://github.com/trig-point/cairn/commit/${HASH}`),
    ["text", "finding #3", "link https://github.com/trig-point/cairn/pull/3"],
    ["text", "CAI-6483's gate (#157) landed in f373c26.", [TICKET, PULL, COMMIT].join(", ")],
    ["text", "[CAI-6483] a1b2c3d..f373c26", [TICKET, "link https://github.com/trig-point/cairn/commit/a1b2c3d", COMMIT].join(", ")],
    ["code", "git show f373c26", COMMIT],
  ]);
});

void test("a reference joined to a longer name or an address stays plain", () => {
  assertRows([
    "agent/CAI-6493-lookup", "index.7c91b46b.js", "C:\\repos\\CAI-6483\\src", "123e4567-e89b-12d3-a456-426614174000",
    `${HASH}a`, `${HASH}${HASH.slice(0, 24)}`, "agent-config#629", "foo/trig-point/cairn#157", "example.com/foo#157", "#000", "@CAI-6483",
    "ftp://localhost/a#157", "ssh://host/CAI-6483", "defaced", "1234567", "F373C26", "f373c2", "cai-6483", "CAI-007", "_#157", "#157_",
    "trig-point/cairn.git#157", "localhost:3000/foo#157", "git@example.com:org/repo#157", "f373c26.patch", "ftp://localhost/a?pr=#157",
  ].flatMap((value) => both(value, "")));
  assertRows(both("PR:#157", PULL));
  // A path keeps its own rule.
  assertRows([["code", "CAI-6493.md", "path CAI-6493.md"]]);
  // The element a reference follows or precedes counts as part of the text beside it.
  const beside = (before: TreeNode[]): string[] => outcomes(paragraph(...before), FACTS);
  assert.deepEqual(beside([element("em", [text("agent-")]), text("#157")]), []);
  assert.deepEqual(beside([text("agent/"), element("strong", [text("CAI-6483")])]), []);
  assert.deepEqual(beside([text("#157"), element("em", [text("th")])]), []);
  assert.deepEqual(beside([element("em", [text("see ")]), text("#157")]), [PULL]);
  // Text reads on through every inline neighbour up to whitespace, not only the nearest one.
  const links = (nodes: TreeNode[]): string[] => beside(nodes).filter((found) => found.startsWith("link "));
  assert.deepEqual(links([element("code", [text("index")]), text("."), element("code", [text("7c91b46b")]), text("."), element("code", [text("js")])]), []);
  assert.deepEqual(links([text("ssh://"), element("strong", [text("host")]), text("?issue=CAI-6483")]), []);
});

void test("a reference whose repository or team the page cannot vouch for stays plain", () => {
  assertRows(["CAI-6483", "#157", "f373c26"].flatMap((value) => both(value, "")), {});
  assertRows([...both("trig-point/agent-config#629", "link https://github.com/trig-point/agent-config/pull/629")], {});
  assertRows(both("-owner-/repo#1", ""), {});
  assertRows([...both("NOPE-1", ""), ...both("DUP-1", "")]);
  for (const incomplete of ["loading", "unread", "unavailable"] as const) {
    assertRows(both("CAI-6483", ""), { teamKeys: { ...TEAMS, incomplete } });
  }
});

void test("only the current session's messages link bare numbers and hashes", () => withPage(async (page) => {
  const hrefs = await page.evaluate(async ({ origin, teamKeys }) => {
    const { act, createElement, createRoot } = await import(`${origin}/sign-out-shell-browser-harness.js`) as unknown as HarnessModules;
    const chat = await import(`${origin}/src/features/chat/AgentChat.tsx`) as typeof import("../src/features/chat/AgentChat.tsx");
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    // The first and the last segment are the same session, returned to after another.
    const segments = ["one", "two", "one"].map((sessionId, index) => ({
      segmentKey: String(index),
      sessionId,
      state: {
        sessionId, status: "ready" as const, gapsAfter: [], unlinkedAfter: [], fillingGaps: false, reachedStart: true,
        loadingOlder: false, failure: null, connectionNote: null, newestRecordedAt: null,
        items: [{ kind: "agent" as const, itemId: `item-${String(index)}`, revision: 1, recordedAt: null, text: "See #157 and CAI-6483.", clip: { clipped: false as const }, abandoned: false }],
      },
    }));
    const links = async (sessionChanging: boolean): Promise<string[][]> => {
      await act(() => root.render(createElement(chat.ChatPanel, {
        machine: "m", agentName: "a", sessionId: "one", segments, intervalMs: 1000, nowMs: 0, sessionChanging, githubRepo: "trig-point/cairn", teamKeys,
      })));
      return Array.from(host.querySelectorAll("[data-chat-markdown]"), (message) => Array.from(message.querySelectorAll("a"), (link) => link.textContent ?? ""));
    };
    return { current: await links(false), changing: await links(true) };
  }, { origin: sharedWebTestServerUrl(), teamKeys: TEAMS });
  assert.deepEqual(hrefs, {
    current: [["CAI-6483"], ["CAI-6483"], ["#157", "CAI-6483"]],
    changing: [["CAI-6483"], ["CAI-6483"], ["CAI-6483"]],
  });
}));

void test("a link beside text keeps the line's height, also in code or emphasis, and one alone takes the touch target", () => withPage(async (page) => {
  const links = await page.locator("[data-test-surface=chat] a[href*='localhost/target-'], [data-test-surface=chat] code a[href$='/pull/9']").evaluateAll((anchors) => anchors.map((anchor) => (
    [anchor.getAttribute("href")?.split("-").at(-1), anchor.getAttribute("data-touch-exempt"), getComputedStyle(anchor).alignContent])));
  assert.deepEqual(links, [
    ["code", "inline-link", "normal"],
    ["emphasis", "inline-link", "normal"],
    ["alone", null, "center"],
    ["point/cairn/pull/9", "inline-link", "normal"],
  ]);
}, "\n\nRun [`x`](https://localhost/target-code)\n\nSee *[that](https://localhost/target-emphasis)* now.\n\n*[only](https://localhost/target-alone)*\n\nRun `trig-point/cairn#9` now."));

void test("text that two rules match goes to the first", () => {
  const marking = (tagName: string, pattern = /#\d+/gu): TextRule => ({
    kind: "parts",
    in: "both",
    find: (run) => Array.from(run.matchAll(pattern), (match) => ({ start: match.index, end: match.index + match[0].length, node: element(tagName, [text(match[0])]) })),
  });
  const whole: TextRule = { kind: "span", wrap: (code) => element("kbd", [code]) };
  const tree = paragraph(text("see #157 @2 now"), element("code", [text("#158 @3")]), element("code", [text("other")]));
  applyTextRules(tree, [marking("abbr"), marking("cite"), marking("var", /@\d+/gu), whole]);
  assert.deepEqual(tree, paragraph(text("see "), element("abbr", [text("#157")]), text(" "), element("var", [text("@2")]), text(" now"),
    element("code", [element("abbr", [text("#158")]), text(" "), element("var", [text("@3")])]), element("kbd", [element("code", [text("other")])])));
  // A whole-span rule still comes before a parts rule listed after it.
  const ordered = paragraph(element("code", [text("@4")]));
  applyTextRules(ordered, [marking("abbr"), whole, marking("var", /@\d+/gu)]);
  assert.deepEqual(ordered, paragraph(element("kbd", [element("code", [text("@4")])])));
});

void test("text inside a link or a fenced block is left alone", () => {
  const inside = (): TreeNode[] => [text("docs/plan.md "), element("code", [text("EBUSY")]), element("code", [text("https://localhost/docs")])];
  const tree = paragraph(element("a", inside(), { href: "https://localhost/shown" }), element("pre", [element("code", [text("npm ci")])]));
  assert.deepEqual(outcomes(tree), ["link https://localhost/shown"]);
  // Between raw tags and in a demoted link's label the text is not split.
  const raw = (value: string): TreeNode => ({ type: "raw", value });
  const asWritten = (): TreeNode[] => [text("docs/plan.md "), element("code", [text("design.md")])];
  assert.deepEqual(outcomes(paragraph(raw("<a>"), ...asWritten(), raw("</a>"))), []);
  assert.deepEqual(outcomes(paragraph(element("a", asWritten(), { href: "docs/x.md" }))), ["path docs/x.md"]);
});

void test("a definition mark written as an element attribute does not survive", () => {
  const forged = element("code", [text("not a term at all")], { dataGlossaryTerm: "forged", dataGlossaryContext: "forged" });
  const tree = paragraph(forged);
  rehypeLocalLinksAsText()(tree);
  const code = sanitize(tree).children?.[0]?.children?.[0];
  assert.deepEqual([code?.properties, code?.data], [{}, undefined]);
});

void test("hover opens the popover after 250 ms of continuous hover; leaving sooner opens nothing", () => withPage(async (page) => {
  await term(page, 0).hover();
  await harness.advance(page, 249);
  await away(page);
  await harness.advance(page, 10);
  assert.equal((await harness.shown(page)).open, false);
  assert.deepEqual(await harness.sent(page), []);
  await hoverOpen(page);
  assert.equal((await harness.shown(page)).state, "pending");
  const [request] = await harness.sent(page);
  assert.equal(request?.term, "EBUSY");
  assert.equal(request?.context, "The rename failed with EBUSY because the file was still open.");
}));

/** Runs the change and waits for the first term to get the pointer enter event it causes. */
async function entered(page: Page, change: () => Promise<unknown>): Promise<void> {
  await term(page, 0).evaluate((element: HTMLElement) => {
    delete element.dataset["testEntered"];
    element.addEventListener("pointerenter", () => { element.dataset["testEntered"] = ""; }, { once: true });
  });
  await change();
  await page.locator("[data-test-entered]").waitFor();
}

const middle = async (page: Page): Promise<{ x: number; y: number }> => {
  const box = await term(page, 0).boundingBox();
  assert.ok(box !== null);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
};

/** Puts the mouse where the first term will be, then renders the term there without moving the mouse. */
async function renderUnderStillMouse(page: Page): Promise<{ x: number; y: number }> {
  const at = await middle(page);
  const chat = page.locator("[data-test-surface=chat]");
  await chat.evaluate((element: HTMLElement) => { element.style.display = "none"; });
  await page.mouse.move(at.x, at.y);
  // Chromium sends no enter event for a change no press preceded, so a press comes first, as opening an ask does.
  await page.mouse.down();
  await page.mouse.up();
  await entered(page, () => chat.evaluate((element: HTMLElement) => { element.style.display = ""; }));
  return at;
}

const openAndSent = async (page: Page) => [(await harness.shown(page)).open, (await harness.sent(page)).length];

void test("a term that renders or scrolls under a still mouse opens nothing and sends no lookup", () => withPage(async (page) => {
  await renderUnderStillMouse(page);
  await harness.advance(page, 60_000);
  assert.deepEqual(await openAndSent(page), [false, 0]);
  await away(page);
  const chat = page.locator("[data-test-surface=chat]");
  const at = await middle(page);
  // The mouse waits where the term will be once its container has scrolled by the added space.
  await chat.evaluate((element: HTMLElement) => {
    Object.assign(element.style, { height: "300px", overflow: "auto" });
    Object.assign((element.firstElementChild as HTMLElement).style, { paddingTop: "150px", paddingBottom: "1000px" });
  });
  await page.mouse.move(at.x, at.y);
  await entered(page, () => chat.evaluate((element) => { element.scrollTop = 150; }));
  await harness.advance(page, 60_000);
  assert.deepEqual(await openAndSent(page), [false, 0]);
}));

void test("moving the mouse on a term that rendered under it opens the box once", () => withPage(async (page) => {
  const at = await renderUnderStillMouse(page);
  await page.mouse.move(at.x + 1, at.y);
  await harness.advance(page, 250);
  assert.deepEqual(await openAndSent(page), [true, 1]);
  await page.keyboard.press("Escape");
  await until(page, false);
  await page.mouse.move(at.x - 1, at.y);
  await harness.advance(page, 60_000);
  assert.deepEqual(await openAndSent(page), [false, 1]);
}));

void test("a tap opens the popover at once, and the term is cut to 80 characters with a 500 character context around it", () => withPage(async (page) => {
  await term(page, 2).tap();
  await until(page, true);
  assert.equal((await harness.shown(page)).state, "pending");
  const [request] = await harness.sent(page);
  assert.equal(request?.term, LONG_TERM.slice(0, 80));
  assert.equal(request?.context.length, 500);
  assert.ok(request?.context.includes(LONG_TERM), "the context keeps the term");
  await page.keyboard.press("Escape");
  await until(page, false);
  await term(page, 3).tap();
  await until(page, true);
  assert.equal((await harness.sent(page)).at(-1)?.term, "y".repeat(79), "the cut never splits a character");
  await page.keyboard.press("Escape");
  await until(page, false);
  await term(page, 5).tap();
  await until(page, true);
  assert.ok((await harness.sent(page)).at(-1)?.context.endsWith("Second dup near the END."), "the context is centred on the marked span");
}, `\n\nAstral \`${ASTRAL_TERM}\` cut.\n\n${REPEATED}`));

type Step = (page: Page) => Promise<unknown>;
type Focused = "term" | "next" | "control" | "link" | "popover" | "body";
/** One row of the popover's focus contract: how it opened, what closed it, where focus ends and whether it is open. */
type FocusRow = readonly [name: string, steps: readonly Step[], focused: Focused, open: boolean];

const popoverSelector = "[data-glossary-popover]";
const focusedSelector: Readonly<Record<Focused, string>> = {
  term: '[aria-label="Define EBUSY"]',
  next: '[aria-label="Define npm ci"]',
  control: "[data-test-control]",
  link: "[data-glossary-link]",
  popover: popoverSelector,
  body: "body",
};

async function waitForFocusState(page: Page, focus: string, open: boolean): Promise<void> {
  await page.evaluate(({ focus, open, popoverSelector }) => new Promise<void>((resolve) => {
    const check = () => {
      const popover = document.querySelector(popoverSelector);
      const ready = open ? popover?.getAttribute("data-state") === "open" : popover === null;
      if (!ready || document.activeElement?.matches(focus) !== true) return;
      observer.disconnect();
      document.removeEventListener("focusin", check);
      resolve();
    };
    const observer = new MutationObserver(check);
    // Opening changes data-state and closing can remove the popover, so observe attributes and children.
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-state"] });
    document.addEventListener("focusin", check);
    check();
  }), { focus, open, popoverSelector });
}

const waitForFocusInside = (page: Page) => waitForFocusState(page, `${popoverSelector}, ${focusedSelector.link}`, true);
const steps = {
  hover: (page: Page) => hoverOpen(page),
  focusTerm: (page: Page) => term(page, 0).focus(),
  enter: async (page: Page) => { await page.keyboard.press("Enter"); await waitForFocusInside(page); },
  space: async (page: Page) => { await page.keyboard.press(" "); await waitForFocusInside(page); },
  tap: async (page: Page) => { await term(page, 0).tap(); await waitForFocusInside(page); },
  click: async (page: Page) => { await term(page, 0).click(); await waitForFocusInside(page); },
  link: async (page: Page) => {
    await harness.reply(page, { type: "error", code: "not-implemented", requestId: await lastRequestId(page), message: "unsupported" });
    await page.locator("[data-glossary-link]").waitFor();
  },
  focusLink: (page: Page) => page.locator("[data-glossary-link]").focus(),
  escape: (page: Page) => page.keyboard.press("Escape"),
  tab: (page: Page) => page.keyboard.press("Tab"),
  shiftTab: (page: Page) => page.keyboard.press("Shift+Tab"),
  focusControl: (page: Page) => page.locator("[data-test-control]").focus(),
  clickControl: (page: Page) => page.locator("[data-test-control]").click(),
  pressElsewhere: (page: Page) => page.mouse.click(5, 790),
  pointerAway: async (page: Page) => { await away(page); await harness.advance(page, 150); },
  pointerOnPopover: async (page: Page) => { await page.locator("[data-glossary-popover]").hover(); await harness.advance(page, 200); },
  clickLink: async (page: Page) => { const opened = page.context().waitForEvent("page"); await page.locator("[data-glossary-link]").click(); await (await opened).close(); },
  enterOnLink: async (page: Page) => { const opened = page.context().waitForEvent("page"); await page.keyboard.press("Enter"); await (await opened).close(); },
  closedWithControlFocused: (page: Page) => waitForFocusState(page, focusedSelector.control, false),
  closedWithBodyFocused: (page: Page) => waitForFocusState(page, focusedSelector.body, false),
  returnedToTerm: (page: Page) => waitForFocusState(page, focusedSelector.term, false),
  hiddenAfterTerm: (page: Page) => page.evaluate(() => {
    const hidden = document.createElement("button");
    hidden.style.display = "none";
    document.querySelector("[data-glossary-term]")?.after(hidden);
  }),
  nothingAfterTerm: (page: Page) => page.evaluate(() => {
    const first = document.querySelector("[data-glossary-term]");
    for (const element of document.querySelectorAll("a[href], button, [tabindex]")) {
      if (first !== null && element !== first && (first.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0) element.remove();
    }
  }),
} satisfies Record<string, Step>;

const FOCUS_CONTRACT: readonly FocusRow[] = [
  ["hover, focus on the term, Escape", [steps.focusTerm, steps.hover, steps.escape], "term", false],
  ["hover, focus on the link, Escape", [steps.hover, steps.link, steps.focusLink, steps.escape], "term", false],
  ["Enter, Escape", [steps.focusTerm, steps.enter, steps.escape], "term", false],
  ["Space, Escape", [steps.focusTerm, steps.space, steps.escape], "term", false],
  ["tap, Escape", [steps.tap, steps.escape], "term", false],
  ["click, Escape", [steps.click, steps.escape], "term", false],
  ["Enter, Tab", [steps.focusTerm, steps.enter, steps.tab], "next", false],
  ["Enter, pending: focus on the popover", [steps.focusTerm, steps.enter], "popover", true],
  ["Enter, the reply arrives: focus moves to the link", [steps.focusTerm, steps.enter, steps.link], "link", true],
  ["Enter on a cached answer: focus on the link", [steps.focusTerm, steps.enter, steps.link, steps.escape, steps.returnedToTerm, steps.enter], "link", true],
  ["tap, the reply arrives: focus moves to the link", [steps.tap, steps.link], "link", true],
  ["Enter, the reply, Tab", [steps.focusTerm, steps.enter, steps.link, steps.tab], "next", false],
  ["Enter, the reply, Shift+Tab", [steps.focusTerm, steps.enter, steps.link, steps.shiftTab], "term", false],
  ["a hidden button after the term, Enter, Tab", [steps.hiddenAfterTerm, steps.focusTerm, steps.enter, steps.tab], "next", false],
  ["nothing focusable after the term, Enter, Tab", [steps.nothingAfterTerm, steps.focusTerm, steps.enter, steps.tab], "term", false],
  ["tap, Tab", [steps.tap, steps.tab], "next", false],
  ["hover, focus on the link, Tab", [steps.hover, steps.link, steps.focusLink, steps.tab], "next", false],
  ["Enter, Shift+Tab", [steps.focusTerm, steps.enter, steps.shiftTab], "term", false],
  ["hover, focus on the link, Shift+Tab", [steps.hover, steps.link, steps.focusLink, steps.shiftTab], "term", false],
  ["hover with focus on the term, focus another control", [steps.focusTerm, steps.hover, steps.focusControl], "control", false],
  ["Enter, focus another control", [steps.focusTerm, steps.enter, steps.focusControl], "control", false],
  ["hover, then Enter, focus another control", [steps.focusTerm, steps.hover, steps.enter, steps.focusControl], "control", false],
  ["hover, then a click on the term, focus another control", [steps.focusTerm, steps.hover, steps.click, steps.focusControl], "control", false],
  ["Enter, click another control", [steps.focusTerm, steps.enter, steps.clickControl], "control", false],
  ["Enter, press elsewhere on the page", [steps.focusTerm, steps.enter, steps.pressElsewhere], "body", false],
  ["tap, press elsewhere on the page", [steps.tap, steps.pressElsewhere], "body", false],
  ["hover with focus on another control, pointer leaves", [steps.focusControl, steps.hover, steps.pointerAway], "control", false],
  ["hover, pointer moves onto the popover", [steps.hover, steps.pointerOnPopover], "body", true],
  ["hover, click the link", [steps.hover, steps.link, steps.clickLink], "link", true],
  ["Enter, the reply, Enter on the link", [steps.focusTerm, steps.enter, steps.link, steps.enterOnLink], "link", true],
  ["hover, focus another control, Enter on the term, Escape", [steps.focusTerm, steps.hover, steps.focusControl, steps.closedWithControlFocused, steps.focusTerm, steps.enter, steps.escape], "term", false],
  ["Enter, press elsewhere, tap, Escape", [steps.focusTerm, steps.enter, steps.pressElsewhere, steps.closedWithBodyFocused, steps.tap, steps.escape], "term", false],
  ["Enter, focus the term again, Escape", [steps.focusTerm, steps.enter, steps.focusTerm, steps.escape], "term", false],
  ["Enter, Escape, Space reopen, press elsewhere", [steps.focusTerm, steps.enter, steps.escape, steps.returnedToTerm, steps.space, steps.pressElsewhere], "body", false],
  ["hover with focus elsewhere, Escape, hover reopen, press elsewhere", [steps.focusControl, steps.hover, steps.escape, steps.closedWithControlFocused, steps.hover, steps.pressElsewhere], "body", false],
];

function testFocusRow(context: TestContext, [name, rowSteps, focused, open]: FocusRow): Promise<void> {
  return context.test(name, { timeout: WEB_TEST_HANG_CEILING_MS }, async (row) => {
    const page = await mountMessages();
    row.after(() => page.context().close());
    for (const step of rowSteps) await step(page);
    await waitForFocusState(page, focusedSelector[focused], open);
    // Radix runs close autofocus after unmount, so let it finish before checking that focus stays put.
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    assert.equal((await harness.shown(page)).open, open);
    assert.equal(await page.evaluate((selector) => document.activeElement?.matches(selector), focusedSelector[focused]), true);
  });
}

void test("every way into and out of the popover leaves focus where its contract says", async (context) => {
  for (const row of FOCUS_CONTRACT) await testFocusRow(context, row);
});

void test("a definition opens in the element the page passes", async () => {
  const page = await mountMessages("", "page-element");
  try {
    await term(page, 0).click();
    await until(page, true);
    assert.equal(await page.locator("[data-test-popover-host] [data-glossary-popover]").count(), 1);
  } finally {
    await page.context().close();
  }
});

void test("a definition reply shows the definition as plain text and its https link in a new tab", () => withPage(async (page) => {
  await hoverOpen(page);
  await harness.reply(page, definitionFrame(await lastRequestId(page), { definition: "File busy. <b>locked</b> **x**",
    learnMoreUrl: "https://localhost/docs/errors", learnMoreLabel: "Node.js errors" }));
  assert.deepEqual(await harness.shown(page), { open: true, state: "definition", definition: "File busy. <b>locked</b> **x**", definitionHasMarkup: false,
    link: { href: "https://localhost/docs/errors", label: "Node.js errors", rel: "noopener noreferrer", target: "_blank" } });
}));

void test("unsupported, refused, undecodable, late, unsent and disconnected lookups show only the search link", () => withPage(async (page) => {
  const searchOnly = { open: true, state: "link-only", definition: null, definitionHasMarkup: false,
    link: { href: SEARCH("npm ci"), label: "Search the web", rel: "noopener noreferrer", target: "_blank" } };
  const endings: ReadonlyArray<readonly [string, (requestId: string) => Promise<void>]> = [
    ["unsupported", async (requestId) => harness.reply(page, { type: "error", code: "not-implemented", requestId, message: "unsupported" })],
    ["refused", async (requestId) => harness.reply(page, { type: "error", code: "validation-failed", requestId, message: "failed" })],
    ["undecodable", async (requestId) => harness.reply(page, definitionFrame(requestId, { definition: 7, learnMoreUrl: "https://localhost", learnMoreLabel: "A" }))],
    ["no definition", async (requestId) => harness.reply(page, definitionFrame(requestId, { learnMoreUrl: "https://localhost/host-link", learnMoreLabel: "Host link" }))],
    ["deadline, then a late reply", async (requestId) => {
      await harness.advance(page, 10_000);
      await harness.reply(page, definitionFrame(requestId, { definition: "late", learnMoreUrl: "https://localhost", learnMoreLabel: "A" }));
    }],
    ["disconnect", async () => page.evaluate(() => window.glossaryHarness.disconnect())],
  ];
  for (const [name, end] of endings) {
    await page.evaluate(() => window.glossaryHarness.disconnect());
    await hoverOpen(page, 1);
    await end(await lastRequestId(page));
    assert.deepEqual(await harness.shown(page), searchOnly, name);
    await page.keyboard.press("Escape");
    await until(page, false);
  }
  await page.evaluate(() => { window.glossaryHarness.sendWorks = false; });
  await page.evaluate(() => window.glossaryHarness.disconnect());
  await hoverOpen(page, 1);
  assert.deepEqual(await harness.shown(page), searchOnly, "send failed");
}));

void test("a link that is not https falls back to a web search for the term", () => withPage(async (page) => {
  for (const learnMoreUrl of ["http://localhost/docs", "javascript:alert(1)", "/docs/errors", "not a url"]) {
    await page.evaluate(() => window.glossaryHarness.disconnect());
    await hoverOpen(page);
    await harness.reply(page, definitionFrame(await lastRequestId(page), { definition: "File busy.", learnMoreUrl, learnMoreLabel: "Evil" }));
    assert.deepEqual((await harness.shown(page)).link, { href: SEARCH("EBUSY"), label: "Search the web", rel: "noopener noreferrer", target: "_blank" }, learnMoreUrl);
    await page.keyboard.press("Escape");
    await until(page, false);
  }
}));

void test("a repeated hover reuses a kept definition or unsupported answer, while a deadline is retried", () => withPage(async (page) => {
  await hoverOpen(page, 0);
  await harness.reply(page, definitionFrame(await lastRequestId(page), { definition: "File busy.", learnMoreUrl: "https://localhost", learnMoreLabel: "A" }));
  await page.keyboard.press("Escape");
  await until(page, false);
  await hoverOpen(page, 1);
  await harness.reply(page, { type: "error", code: "not-implemented", requestId: await lastRequestId(page), message: "unsupported" });
  await page.keyboard.press("Escape");
  await until(page, false);
  await hoverOpen(page, 2);
  await harness.advance(page, 10_000);
  await away(page);
  await harness.advance(page, 150);
  assert.equal((await harness.sent(page)).length, 3);
  await hoverOpen(page, 0);
  assert.equal((await harness.shown(page)).definition, "File busy.", "the kept definition shows with no loading line");
  await page.keyboard.press("Escape");
  await until(page, false);
  await hoverOpen(page, 1);
  assert.equal((await harness.shown(page)).state, "link-only");
  assert.equal((await harness.sent(page)).length, 3);
  await page.keyboard.press("Escape");
  await until(page, false);
  await hoverOpen(page, 2);
  assert.equal((await harness.shown(page)).state, "pending");
  assert.equal((await harness.sent(page)).length, 4, "a deadline is not kept, so the next hover asks again");
}));

void test("inline code inside a fenced block or a link, or in a message with no glossary source, is never a term", () => withPage(async (page) => {
  const marks = await page.evaluate(() => ({
    terms: Array.from(document.querySelectorAll("[data-test-surface=chat] [data-glossary-term]"), (node) => node.getAttribute("data-glossary-term")),
    blockCode: document.querySelector("[data-test-surface=chat] pre code")?.outerHTML,
    plain: document.querySelector("[data-test-surface=plain] [data-chat-markdown]")?.innerHTML,
  }));
  assert.deepEqual(marks.terms, ["EBUSY", "npm ci", LONG_TERM.slice(0, 80)], "addresses, paths, repository names and phrases are not terms");
  assert.equal(marks.blockCode, "<code class=\"language-sh\">echo\n</code>");
  assert.equal(marks.plain, "<p>Run <code>pnpm test</code> now.</p>");
  const opened = page.context().waitForEvent("page");
  await page.locator("[data-test-surface=chat] a code").first().click();
  await (await opened).close();
  assert.equal((await harness.shown(page)).open, false, "a linked code span opens only its link");

  const links = await page.locator("[data-test-surface=chat] a:has(> code)").evaluateAll((anchors) => anchors.slice(1).map((anchor) => (
    [anchor.textContent, anchor.getAttribute("href"), anchor.getAttribute("target"), anchor.getAttribute("rel"), anchor.getAttribute("data-touch-exempt")])));
  assert.deepEqual(links, [
    [DOCS, DOCS, "_blank", "noopener noreferrer", "inline-link"],
    [LOCAL, LOCAL, "_blank", "noopener noreferrer", null],
    ["https://localhost/shown", "https://localhost/target", "_blank", "noopener noreferrer", "inline-link"],
  ]);
  await page.context().route("https://localhost/**", (route) => route.fulfill({ status: 200, contentType: "text/plain", body: "docs" }));
  const address = page.locator(`[data-test-surface=chat] a[href="${DOCS}"] code`);
  await address.hover();
  await harness.advance(page, 250);
  assert.equal((await harness.shown(page)).open, false, "an address has no popover");
  const docs = page.context().waitForEvent("page");
  await address.click();
  const tab = await docs;
  await tab.waitForURL(DOCS);
  await tab.close();
}, `\n\n${ADDRESSES}`));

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
      ...prompts[index], images: [...prompts[index].images], kind: "you" as const, sender: { kind: "operator" as const },
      itemId: `message-${String(index)}`, revision: 1, recordedAt: null, clip: { clipped: false as const }, abandoned: false,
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
        const at = cursor === undefined ? newest : Number(cursor);
        if (before) {
          settle({ kind: "page", items: messages(at - pageSize, at).toReversed(), cursor: String(at - pageSize), reachedEnd: false });
        } else {
          settle({ kind: "page", items: messages(cursor === undefined ? newest - pageSize : at - 1, newest), cursor: String(newest), reachedEnd: false });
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
      root.render(createElement(transport.ChatTranscriptProvider, { value }, createElement(sentImages.SentImagesProvider, { source: images, viewer: SentImageDialog },
        createElement(chat.AgentChat, {
          ...props, key: props.paneId, agentName: "agent", bare: true, clock, nodeId: "orbit", vendor: "claude",
          onShowToolCalls: () => render({ toolCalls: true }),
        }))));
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

void test("pasting and dropping on either agent view adds unsent images without moving focus", async () => {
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
    for (const view of ["terminal", "chat"] as const) {
      const tab = page.getByRole("tab", { name: view === "terminal" ? "Terminal" : "Chat" });
      await tab.click();
      assert.equal(await dispatch(`[data-view-tab='${view}']`, "paste", "tab.png"), true);
      await page.getByRole("button", { name: "Remove tab.png" }).click();
      const pasteTarget = view === "terminal" ? "[data-terminal-view] [tabindex='0']" : "body";
      const focused = page.locator(pasteTarget);
      if (view === "terminal") await focused.focus();
      else await page.getByText("Fixture chat").click();
      for (const type of ["paste", "drop"] as const) {
        const name = `${view}-${type}.png`;
        const target = type === "paste" ? pasteTarget : `[data-${view}-view]`;
        assert.equal(await dispatch(target, type, name), true, `${view} ${type} is handled`);
        await page.getByRole("img", { name, exact: true }).waitFor();
      }
      assert.equal(await focused.evaluate((element) => document.activeElement === element), true);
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
