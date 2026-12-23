import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { Children, isValidElement, type FormEvent, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { APPROVE_REVIEW_ROUND, DECLINE_REVIEW_ROUND, GITHUB_PULL_REQUEST_PATH, GITHUB_WEB_ORIGIN, LINEAR_TEAM_KEYS_PATH, LINEAR_TICKET_PATH, glossaryDefinitionSchema, type DirectorSnapshot, type OperatorAnswer, type OperatorAsk } from "@cairn/contract";
import { chromium, type Browser, type Page } from "playwright";
import type { AskReply, DirectorRow } from "../src/app/pages/OperatorAsksPage.tsx";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";
import { closeDashboardPage, openDashboardPage, storyFleet, workingLanesFleet, laneOrchestrator, type DashboardPageOptions } from "./support/fleet-dashboard-page.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";

let renderReply: typeof AskReply;
let renderDirector: typeof DirectorRow;
let pollMilliseconds: number;
before(async () => {
  const [page, asks] = await loadWebSsrModules(["/src/app/pages/OperatorAsksPage.tsx", "/src/app/operator-asks.tsx"]);
  pollMilliseconds = (asks as { ASK_POLL_MILLISECONDS: number }).ASK_POLL_MILLISECONDS;
  ({ AskReply: renderReply, DirectorRow: renderDirector } = page as { AskReply: typeof AskReply; DirectorRow: typeof DirectorRow });
});

function draft(reply = "", reviewRound?: OperatorAsk["reviewRound"]) {
  const submissions: Array<{ reply: string; option?: string | undefined }> = [];
  const options = reviewRound === undefined ? ["Proceed", "Hold"] : [APPROVE_REVIEW_ROUND, DECLINE_REVIEW_ROUND];
  let updatedAt = "2026-11-24T20:50:00.000Z";
  let selectedOption: Parameters<typeof AskReply>[0]["selectedOption"];
  function render() {
    const form = renderReply({
      ask: { options, updatedAt, reviewRound }, reply, setReply: () => undefined, disabled: false,
      selectedOption, setSelectedOption: value => { selectedOption = value; },
      submit: (reply, option) => { submissions.push({ reply, option }); },
    }) as ReactElement<{
      onSubmit: (event: Pick<FormEvent, "preventDefault">) => void;
      children: [
        ReactElement<{ children: ReactElement<{ onClick: () => void; "aria-pressed": boolean }>[] }>,
        ReactElement,
        ReactElement<{ disabled: boolean }>,
      ];
    }>;
    const [choices, , send] = form.props.children;
    return { form, choices: choices.props.children, send: send.props };
  }
  return {
    get answers() { return submissions.map(({ reply }) => reply); },
    submissions,
    updateAsk: () => { updatedAt = "2026-11-24T20:55:00.000Z"; },
    select: (index: number) => { render().choices[index]!.props.onClick(); },
    pressed: (index: number) => render().choices[index]!.props["aria-pressed"],
    disabled: () => render().send.disabled,
    send: () => { render().form.props.onSubmit({ preventDefault: () => undefined }); },
  };
}

void test("sends a selected option on Send", () => {
  const answer = draft();
  answer.select(0);
  assert.deepEqual(answer.answers, []);
  assert.equal(answer.pressed(0), true);
  assert.equal(answer.disabled(), false);
  answer.send();
  assert.deepEqual(answer.answers, ["Proceed"]);
});

void test("a review click sends the option and identical free text sends only the reply", () => {
  const answer = draft(APPROVE_REVIEW_ROUND, { repository: "example/repo", pr: 17, round: 4, checkpoint: 1234 });
  answer.send();
  answer.select(0);
  assert.deepEqual(answer.submissions, [
    { reply: APPROVE_REVIEW_ROUND, option: undefined },
    { reply: APPROVE_REVIEW_ROUND, option: APPROVE_REVIEW_ROUND },
  ]);
});

void test("sends only the note after clearing the option", () => {
  const answer = draft("  After lunch  ");
  answer.select(0);
  answer.select(0);
  assert.equal(answer.pressed(0), false);
  assert.equal(answer.disabled(), false);
  answer.send();
  assert.deepEqual(answer.answers, ["After lunch"]);
});

void test("sends the option and note as one answer", () => {
  const answer = draft("  After lunch  ");
  answer.select(0);
  answer.send();
  assert.deepEqual(answer.answers, ["Proceed: After lunch"]);
});

void test("sends the most recently selected option", () => {
  const answer = draft();
  answer.select(0);
  answer.select(1);
  assert.equal(answer.pressed(0), false);
  assert.equal(answer.pressed(1), true);
  answer.send();
  assert.deepEqual(answer.answers, ["Hold"]);
});

void test("disables Send when the draft has neither option nor note", () => {
  const answer = draft("  ");
  assert.equal(answer.disabled(), true);
  answer.select(0);
  assert.equal(answer.disabled(), false);
  answer.select(0);
  assert.equal(answer.disabled(), true);
  answer.send();
  assert.deepEqual(answer.answers, []);
});

void test("clears the selected option and keeps the note when an open ask changes", () => {
  const answer = draft("After lunch");
  answer.select(0);
  assert.equal(answer.pressed(0), true);

  answer.updateAsk();
  assert.equal(answer.pressed(0), false);
  answer.send();
  assert.deepEqual(answer.answers, ["After lunch"]);
});

void test("offers the one matching director launch and submits its displayed occurrence", () => {
  const candidate = { ref: { kind: "cairn" as const, node: "m5", value: "new" },
    name: "cairn-director", paneId: "wZ1:p1", occurrenceId: "new-launch" };
  const snapshot: DirectorSnapshot = { kind: "director", state: "Gone", canSet: true,
    designation: { ref: { ...candidate.ref, value: "old" }, label: candidate.name, updatedAt: "old-revision" },
    candidates: [candidate, { ...candidate, ref: { ...candidate.ref, node: "m1" } }] };
  const sent: unknown[] = [];
  const render = (director: DirectorSnapshot, changing = false) => renderDirector({
    director, changingFrom: changing ? director.designation?.updatedAt ?? null : undefined, change: () => undefined, submit: operation => sent.push(operation), pending: false,
  });
  const row = render(snapshot);
  const markup = renderToStaticMarkup(row);
  assert.match(markup, /cairn-director.*m5.*Gone/);
  assert.match(markup, /Use cairn-director.*wZ1:p1.*new session/);
  function clickReplacement(node: ReactNode): void {
    if (!isValidElement<{ children?: ReactNode; onClick?: () => void }>(node)) return;
    if (typeof node.props.children === "string" && node.props.children.startsWith("Use ")) node.props.onClick?.();
    else Children.forEach(node.props.children, clickReplacement);
  }
  clickReplacement(row);
  assert.deepEqual(sent, [{ action: "set-director", ref: candidate.ref, occurrenceId: "new-launch", expected: "old-revision" }]);
  assert.doesNotMatch(renderToStaticMarkup(render({ ...snapshot, state: "Machine unavailable" })), /new session/);
  const unavailable = renderToStaticMarkup(render({ ...snapshot, state: "Pane unavailable" }));
  assert.match(unavailable, /cairn-director.*m5.*Pane unavailable/);
  assert.doesNotMatch(unavailable, /Live|new session/);
  assert.match(renderToStaticMarkup(render({ ...snapshot, state: "Not set", designation: null })), /wZ1:p1/);
  assert.match(renderToStaticMarkup(render({ ...snapshot, canSet: false })), /Operator sign-in \(Access\) required to set the director/);
});

void test("a new designation closes the picker for the superseded revision", () => {
  const ref = { kind: "cairn" as const, node: "m5", value: "current" };
  const director: DirectorSnapshot = { kind: "director", state: "Live", canSet: true,
    designation: { ref, label: "Director", updatedAt: "old-revision" },
    candidates: [{ ref, name: "Candidate", paneId: "pane", occurrenceId: "launch" }] };
  const render = (snapshot: DirectorSnapshot, changingFrom: string) => renderToStaticMarkup(renderDirector({
    director: snapshot, changingFrom, change: () => undefined, submit: () => undefined, pending: false,
  }));
  assert.match(render(director, "old-revision"), /Choose director/);
  const refreshed = { ...director, designation: { ref, label: "New director", updatedAt: "new-revision" } };
  const updated = render(refreshed, "old-revision");
  assert.match(updated, /New director/);
  assert.doesNotMatch(updated, /Choose director/);
  assert.match(render(refreshed, "new-revision"), /Choose director/);
});

/**
 * The cases below open the real Asks and Answers pages with the app's definition and ticket sources, both on a
 * stepped clock. Ticket replies are intercepted at the network and definition requests are recorded.
 */
let browser: Browser;
before(async () => {
  browser = await chromium.launch({ headless: true });
}, { timeout: WEB_TEST_HANG_CEILING_MS });
after(async () => {
  await browser.close();
});

const TEXT = "The rename failed with `EBUSY`, tracked in CAI-6476.";
const TITLE = "Show the hovers on every page";
const DEFINITION = "The file is still open.";
const WHEN = "2026-12-22T12:00:00.000Z";
const storedAsk: OperatorAsk = {
  id: "ask_HOVER", machine: "mac", crew: "web", title: "Rename failed", body: TEXT, options: ["Retry"],
  createdAt: WHEN, updatedAt: WHEN, status: "open", answer: null,
};
const answeredAsk: OperatorAsk = { ...storedAsk, status: "answered", answer: "Retry", delivery: "sending" };
const storedAnswer: OperatorAnswer = {
  id: "answer_HOVER", machine: "mac", crew: "web", title: "Why the rename failed", question: "Why?", body: TEXT,
  createdAt: WHEN, readAt: null,
};

async function withPage(options: DashboardPageOptions, body: (page: Page) => Promise<void>, viewport = { width: 1280, height: 800 }): Promise<void> {
  const page = await openDashboardPage(browser, viewport, {
    asks: 0, hovers: true, ...options,
    prepare: async (context) => {
      await context.route(`**${LINEAR_TEAM_KEYS_PATH}`, (route) => route.fulfill({
        json: { teams: [{ key: "CAI", workspace: "example", shared: false }], incomplete: null },
      }));
      await context.route(`**${LINEAR_TICKET_PATH}`, (route) => route.fulfill({
        json: {
          outcome: "read", readAt: WHEN,
          ticket: { key: "CAI-6476", title: TITLE, status: { name: "In Review", category: "started" }, project: "Chat View", updatedAt: WHEN },
        },
      }));
    },
  });
  try {
    await body(page);
  } finally {
    await closeDashboardPage(page);
  }
}

const advance = (page: Page, milliseconds: number) => page.evaluate((step) => window.storyHovers!.advance(step), milliseconds);
const lookups = (page: Page) => page.evaluate(() => [window.storyHovers!.definitions.map(({ term }) => term), [...window.storyHovers!.tickets]]);
const ticketLink = (page: Page) => page.locator('a[data-ticket-link="CAI-6476"]');
const ticketBox = (page: Page) => page.locator("[data-ticket-popover][data-state=open]");

async function assertNoLookupOnShow(page: Page): Promise<void> {
  await ticketLink(page).waitFor();
  await advance(page, 60_000);
  assert.deepEqual(await lookups(page), [[], []]);
}

async function assertHovers(page: Page): Promise<void> {
  await page.locator('[data-glossary-term="EBUSY"]').hover();
  await advance(page, 1_000);
  const requestId = await page.evaluate(() => window.storyHovers!.definitions[0]?.requestId);
  assert.ok(requestId !== undefined, "no definition request was sent");
  await page.evaluate((frame) => window.storyHovers!.reply(frame), {
    type: glossaryDefinitionSchema.shape.type.value, requestId, definition: DEFINITION, learnMoreUrl: "https://localhost/term", learnMoreLabel: "Learn more",
  });
  await page.locator("[data-glossary-popover][data-state=open] [data-glossary-definition]", { hasText: DEFINITION }).waitFor();
  await page.mouse.move(1_270, 790);
  await advance(page, 1_000);
  await page.locator("[data-glossary-popover]").waitFor({ state: "detached" });
  await ticketLink(page).hover();
  await advance(page, 250);
  await ticketBox(page).filter({ hasText: TITLE }).filter({ hasText: "In Review" }).waitFor();
  assert.deepEqual(await lookups(page), [["EBUSY"], ["CAI-6476"]]);
}

async function leaveTicket(page: Page): Promise<void> {
  await page.mouse.move(1_270, 790);
  await advance(page, 150);
  await page.locator("[data-ticket-popover]").waitFor({ state: "detached" });
}

void test("an open ask looks nothing up until a hover, which leaves the reply field and options alone", () =>
  withPage({ route: "/operator-asks/ask_HOVER", askDetails: [storedAsk] }, async (page) => {
    await assertNoLookupOnShow(page);
    const reply = page.getByRole("textbox", { name: "Reply" });
    await reply.fill("Half a reply");
    await assertHovers(page);
    await leaveTicket(page);
    assert.deepEqual(await reply.evaluate((field: HTMLTextAreaElement) => [field === document.activeElement, field.value]), [true, "Half a reply"]);
    assert.equal(await page.getByRole("button", { name: "Retry", exact: true }).getAttribute("aria-pressed"), "false");
  }));

void test("an answered ask opened from the list has both hovers", () =>
  withPage({ route: "/operator-asks", asks: 1, askDetails: [{ ...answeredAsk, delivery: "delivered" }], listedAsks: [answeredAsk] }, async (page) => {
    await page.getByText(answeredAsk.title).click();
    await assertNoLookupOnShow(page);
    await assertHovers(page);
  }));

void test("an answer looks nothing up until a hover and has both hovers", () =>
  withPage({ route: "/operator-answers/answer_HOVER", answers: [storedAnswer] }, async (page) => {
    await assertNoLookupOnShow(page);
    await assertHovers(page);
  }));

void test("an open hover stays through the delivery poll and sends no second lookup", () =>
  withPage({ route: "/operator-asks/ask_HOVER", askDetails: [answeredAsk] }, async (page) => {
    await ticketLink(page).hover();
    await advance(page, 250);
    await ticketBox(page).filter({ hasText: TITLE }).waitFor();
    await page.evaluate((ask) => window.storyAsks!.replace(ask), { ...answeredAsk, delivery: "not-delivered" as const, deliveryReason: "No posting agent" });
    await page.getByText("No posting agent").waitFor();
    assert.equal(await ticketBox(page).filter({ hasText: TITLE }).count(), 1);
    assert.deepEqual(await lookups(page), [[], ["CAI-6476"]]);
  }));

void test("a start-up ask offers the agent's terminal in place of the reply form", () => {
  const startup = { nodeId: "mac", agentId: "term_1", occurrenceId: "occurrence-1" };
  return withPage({ route: "/operator-asks/ask_HOVER", askDetails: [{ ...storedAsk, options: [], startup }] }, async (page) => {
    const link = page.getByRole("link", { name: "Open terminal" });
    await link.waitFor();
    assert.equal(await link.getAttribute("href"), "/agents/on/mac/term_1?occurrence=occurrence-1&view=ask-terminal");
    assert.equal(await page.getByRole("textbox", { name: "Reply" }).count(), 0);
  });
});

void test("an open start-up ask is read again, an ordinary open ask is not", async () => {
  const startup = { nodeId: "mac", agentId: "term_1", occurrenceId: "occurrence-1" };
  const cases: ReadonlyArray<readonly [OperatorAsk, boolean]> = [[{ ...storedAsk, options: [], startup }, true], [storedAsk, false]];
  for (const [ask, readAgain] of cases) {
    const page = await openDashboardPage(browser, { width: 1280, height: 800 }, {
      route: "/operator-asks/ask_HOVER", asks: 0, askDetails: [ask], prepare: context => context.clock.install(),
    });
    try {
      await page.getByRole("heading", { name: ask.title }).waitFor();
      await page.evaluate(() => window.storyAsks!.reads("hold"));
      await page.clock.runFor(pollMilliseconds);
      assert.equal(await page.evaluate(() => window.storyAsks!.unanswered() > 0), readAgain, String(readAgain));
    } finally {
      await closeDashboardPage(page);
    }
  }
});

const REFERENCES = "See #157, octo/other#9 and commit a1b2c3d4.";
const NAMED = `${GITHUB_WEB_ORIGIN}/octo/other/pull/9`;
const LINKED = [`${GITHUB_WEB_ORIGIN}/Owner/Name/pull/157`, NAMED, `${GITHUB_WEB_ORIGIN}/Owner/Name/commit/a1b2c3d4`];

async function textLinks(page: Page): Promise<(string | null)[]> {
  const text = page.locator("[data-chat-markdown]", { hasText: "See #157" });
  await text.waitFor();
  return text.locator("a").evaluateAll((links) => links.map((link) => link.getAttribute("href")));
}

void test("an ask's bare number and commit hash link to the repository it was posted from, open or answered", async () => {
  for (const stored of [storedAsk, { ...answeredAsk, delivery: "delivered" as const }]) {
    const ask: OperatorAsk = { ...stored, body: REFERENCES, githubRepo: "Owner/Name" };
    await withPage({ route: "/operator-asks/ask_HOVER", askDetails: [ask] }, async (page) => {
      assert.deepEqual(await textLinks(page), LINKED, ask.status);
    });
  }
});

void test("an answer's bare number and commit hash link to the repository it was posted from", () =>
  withPage({ route: "/operator-answers/answer_HOVER", answers: [{ ...storedAnswer, body: REFERENCES, githubRepo: "Owner/Name" }] }, async (page) => {
    assert.deepEqual(await textLinks(page), LINKED);
  }));

void test("an ask and an answer without a repository keep bare numbers and hashes plain", async () => {
  await withPage({ route: "/operator-asks/ask_HOVER", askDetails: [{ ...storedAsk, body: REFERENCES }] }, async (page) => {
    assert.deepEqual(await textLinks(page), [NAMED]);
  });
  await withPage({ route: "/operator-answers/answer_HOVER", answers: [{ ...storedAnswer, body: REFERENCES }] }, async (page) => {
    assert.deepEqual(await textLinks(page), [NAMED]);
  });
});

void test("an agent's name in an ask links to its page and shows the same box", () => {
  const ask: OperatorAsk = { ...storedAsk, body: "cairn-web-cai-2565 is waiting on you." };
  return withPage({ route: "/operator-asks/ask_HOVER", askDetails: [ask] }, async (page) => {
    const named = page.locator('a[data-agent-link="cairn-web-cai-2565"]');
    await named.hover();
    await advance(page, 250);
    const shown = page.locator("[data-agent-popover][data-state=open]");
    await shown.filter({ hasText: "jetliner" }).filter({ hasText: "question" }).waitFor();
    await named.click();
    await page.waitForFunction(() => window.dashboardHistory!.location.pathname !== "/operator-asks/ask_HOVER");
    assert.equal(await page.evaluate(() => window.dashboardHistory!.location.pathname), "/agents/session-cairn-web-cai-2565");
  });
});

const RUN_ASK = "ask_HOVER";
const RUN_ID = "11111111-1111-4111-8111-111111111111";
const TERMINAL = "22222222-2222-4222-8222-222222222222";
// Spaces in a row, a letter outside ASCII and one written right to left.
const COMMAND = "git   push  origin a\u18aa\u05d0b";
const commandAsk: OperatorAsk = { ...storedAsk, body: "Push it.", command: { nodeId: "mac", folder: "/work/a  folder", text: COMMAND } };
const ran = (state: NonNullable<OperatorAsk["run"]>["state"], rest: Partial<NonNullable<OperatorAsk["run"]>> = {}): OperatorAsk =>
  ({ ...commandAsk, run: { id: RUN_ID, state, terminalId: TERMINAL, ...rest } });

const withCommand = (ask: OperatorAsk, body: (page: Page) => Promise<void>, viewport?: { width: number; height: number }) =>
  withPage({ route: `/operator-asks/${RUN_ASK}`, askDetails: [ask] }, async (page) => {
    await card(page).waitFor();
    await body(page);
  }, viewport);
const card = (page: Page) => page.getByRole("region", { name: "Command" });
const runButton = (page: Page) => card(page).getByRole("button", { name: "Run", exact: true });
const stored = (page: Page, ask: OperatorAsk) => page.evaluate((next) => window.storyAsks!.replace(next), ask);
const sentFrames = (page: Page, type: string) => page.evaluate((wanted) => window.storyAsks!.sent.filter(frame => frame.type === wanted), type);
async function nextFrame(page: Page, type: string, after = 0) {
  await page.waitForFunction(([wanted, count]) => window.storyAsks!.sent.filter(frame => frame.type === wanted).length > Number(count), [type, after] as const);
  return (await sentFrames(page, type))[after]!;
}
const receive = (page: Page, frame: Record<string, unknown>) => page.evaluate((reply) => window.storyAsks!.receive(reply), frame);

void test("the card shows a command in full with its spaces, left to right, and marks each character outside ASCII", () =>
  withCommand(commandAsk, async (page) => {
    const field = (name: string) => card(page).locator(`[data-field="${name}"] bdo[dir="ltr"]`);
    assert.equal((await field("Command").innerText()).replaceAll(/U\+[0-9A-F]{4}/gu, ""), COMMAND);
    assert.deepEqual(await field("Command").locator("[data-marked]").allInnerTexts().then(marks => marks.map(mark => mark.replace(/\s/gu, ""))),
      ["\u18aaU+18AA", "\u05d0U+05D0"]);
    assert.equal(await field("Folder").innerText(), "/work/a  folder");
    assert.equal(await field("Machine").innerText(), "mac");
    assert.equal(await field("Posted from").innerText(), "mac");
  }));

void test("a card for a changed ask offers no Run until it was read again", () =>
  withCommand(ran("running"), async (page) => {
    await stored(page, { ...ran("exited", { exitCode: 7 }), updatedAt: "2026-12-22T12:05:00.000Z" });
    await card(page).getByText("Exited with code 7").waitFor();
    assert.equal(await runButton(page).count(), 0);
    await page.getByRole("button", { name: "Review updated ask" }).click();
    await runButton(page).waitFor();
  }));

void test("a click after an end names that run, a click without an end names none, and the answered run shows", () =>
  withCommand(commandAsk, async (page) => {
    await runButton(page).click();
    const first = await nextFrame(page, "operator.ask.run");
    assert.equal("endedRunId" in first, false);
    assert.equal((first as { updatedAt?: string }).updatedAt, commandAsk.updatedAt);
    await card(page).getByRole("button", { name: "Starting" }).waitFor();
    // The host answers with a run that already ended and starts nothing.
    await stored(page, ran("exited", { exitCode: 7 }));
    await receive(page, { type: "operator.ask.result", requestId: first.requestId,
      result: { kind: "run", askId: RUN_ASK, run: ran("exited", { exitCode: 7 }).run } });
    await card(page).getByText("Exited with code 7").waitFor();
    assert.equal((await sentFrames(page, "operator.ask.run")).length, 1);
    await runButton(page).click();
    const second = await nextFrame(page, "operator.ask.run", 1);
    assert.equal((second as { endedRunId?: string }).endedRunId, RUN_ID);
    assert.notEqual((second as { runId?: string }).runId, (first as { runId?: string }).runId);
    await receive(page, { type: "error", requestId: second.requestId, code: "unauthorized", message: "Operator sign-in required" });
    await card(page).getByText("Sign in again").waitFor();
    assert.equal((await sentFrames(page, "operator.ask.run")).length, 2);
  }));

void test("a refresh keeps a half-written answer and Send, and a failed one keeps the card", () =>
  withCommand(ran("running"), async (page) => {
    const reply = page.getByRole("textbox", { name: "Reply" });
    const send = page.getByRole("button", { name: "Send reply" });
    await reply.fill("Half an answer");
    await page.evaluate(() => window.storyAsks!.reads("hold"));
    await page.waitForFunction(() => window.storyAsks!.unanswered() > 0);
    assert.equal(await send.isDisabled(), false);
    await page.evaluate(() => window.storyAsks!.reads("fail"));
    // The held read fails now, and so does each one after it.
    await page.waitForFunction(() => window.storyAsks!.unanswered() > 1);
    // Counted first: a blanked page would leave the reads below waiting for elements that are gone.
    assert.equal(await card(page).getByText("No exit code yet").count(), 1);
    assert.equal(await send.isDisabled(), false);
    assert.equal(await reply.inputValue(), "Half an answer");
    const stale = page.getByRole("status").filter({ hasText: "Ask store unreadable" });
    assert.equal(await stale.count(), 1);
    await page.evaluate(() => window.storyAsks!.reads("answer"));
    await stale.waitFor({ state: "detached" });
  }));

void test("a going run links its terminal and Close closes that terminal", () =>
  withCommand(ran("running"), async (page) => {
    // Counted first: a read of a missing button waits for it.
    assert.equal(await runButton(page).count(), 1);
    assert.equal(await runButton(page).isDisabled(), true);
    assert.equal(await card(page).getByRole("link", { name: "Open terminal" }).getAttribute("href"), `/terminals/${TERMINAL}`);
    await card(page).getByRole("button", { name: "Close" }).click();
    const close = await nextFrame(page, "terminal.close");
    assert.equal((close as { id?: string }).id, TERMINAL);
    await card(page).getByRole("button", { name: "Closing" }).waitFor();
    await stored(page, ran("ended", { note: "Terminal closed" }));
    await receive(page, { type: "terminal.closed", requestId: close.requestId, id: TERMINAL });
    await card(page).getByText("Ended with no exit code").waitFor();
    await card(page).getByText("Terminal closed").waitFor();
    await runButton(page).waitFor();
  }));

void test("the output is folded plain text and the prepared answer is sent only by the operator", () =>
  withCommand(ran("exited", { exitCode: 0 }), async (page) => {
    const output = await nextFrame(page, "operator.ask.output");
    await receive(page, { type: "operator.ask.result", requestId: output.requestId,
      result: { kind: "output", askId: RUN_ASK, runId: RUN_ID, exitCode: 0, output: "**done**\n  two  spaces" } });
    assert.equal(await card(page).locator("pre").isVisible(), false);
    await card(page).getByText("Output", { exact: true }).click();
    assert.equal(await card(page).locator("pre").innerText(), "**done**\n  two  spaces");
    const prepared = page.getByRole("button", { name: "Ran on mac: exit 0" });
    const send = page.getByRole("button", { name: "Send reply" });
    assert.equal(await prepared.count(), 1);
    assert.equal(await prepared.getAttribute("aria-pressed"), "false");
    assert.equal(await send.isDisabled(), true);
    await prepared.click();
    assert.equal(await prepared.getAttribute("aria-pressed"), "true");
    assert.equal(await send.isDisabled(), false);
    await send.click();
    const answer = await nextFrame(page, "operator.ask.request");
    assert.equal((answer as unknown as { operation: { answer: string } }).operation.answer, "Ran on mac: exit 0");
  }));

void test("a settled ask shows how its command ended, with no Run and no output", () =>
  withCommand({ ...ran("exited", { exitCode: 7 }), status: "answered", answer: "Done", delivery: "delivered" }, async (page) => {
    await card(page).getByText("Exited with code 7").waitFor();
    assert.equal(await runButton(page).count(), 0);
    assert.equal(await card(page).getByText("Output", { exact: true }).count(), 0);
    assert.deepEqual(await sentFrames(page, "operator.ask.output"), []);
  }));

void test("a command for a machine that is away says so and cannot be run", () => {
  const fleet = storyFleet(rows => rows);
  const feeds = fleet.feeds.map(feed => feed.machine === "mac" ? { ...feed, feed: "dropped" as const } : feed);
  return withPage({ route: `/operator-asks/${RUN_ASK}`, askDetails: [commandAsk], snapshot: { ...fleet, feeds } }, async (page) => {
    await card(page).getByText("mac is offline").waitFor();
    assert.equal(await runButton(page).isDisabled(), true);
  });
});

const goOffline = (page: Page) => page.evaluate(() => {
  Object.defineProperty(navigator, "onLine", { get: () => false, configurable: true });
  window.dispatchEvent(new Event("offline"));
});
const goOnline = (page: Page) => page.evaluate(() => {
  Object.defineProperty(navigator, "onLine", { get: () => true, configurable: true });
  window.dispatchEvent(new Event("online"));
});

void test("a click sends no run until a fresh read is answered, offline too, and a failed click never sends one", async () => {
  await withCommand(commandAsk, async (page) => {
    await goOffline(page);
    await page.evaluate(() => window.storyAsks!.reads("hold"));
    await runButton(page).click();
    // The read is on its way at once, though the browser says it is offline.
    await page.waitForFunction(() => window.storyAsks!.unanswered() > 0 || window.storyAsks!.sent.some(frame => frame.type === "operator.ask.run"));
    assert.equal((await sentFrames(page, "operator.ask.run")).length, 0);
    await page.evaluate(() => window.storyAsks!.reads("fail"));
    await card(page).getByRole("alert").filter({ hasText: "Ask store unreadable" }).waitFor();
    await page.evaluate(() => window.storyAsks!.reads("answer"));
    await goOnline(page);
    assert.equal((await sentFrames(page, "operator.ask.run")).length, 0);
    await runButton(page).click();
    const run = await nextFrame(page, "operator.ask.run");
    await stored(page, ran("exited", { exitCode: 7 }));
    await receive(page, { type: "operator.ask.result", requestId: run.requestId,
      result: { kind: "run", askId: RUN_ASK, run: ran("exited", { exitCode: 7 }).run } });
    await card(page).getByText("Exited with code 7").waitFor();
    assert.equal((await sentFrames(page, "operator.ask.run")).length, 1);
  });
  await withCommand(ran("running"), async (page) => {
    await goOffline(page);
    await card(page).getByRole("button", { name: "Close" }).click();
    await card(page).getByRole("button", { name: "Closing" }).waitFor();
    assert.equal((await sentFrames(page, "terminal.close")).length, 1);
    const close = await nextFrame(page, "terminal.close");
    await goOnline(page);
    await receive(page, { type: "terminal.closed", requestId: close.requestId, id: TERMINAL });
    await card(page).getByRole("button", { name: "Close", exact: true }).waitFor();
    assert.equal((await sentFrames(page, "terminal.close")).length, 1);
  });
});

void test("Run keeps its place while a run goes and after it ends", () =>
  withCommand(ran("running"), async (page) => {
    assert.equal(await runButton(page).count(), 1);
    assert.equal(await runButton(page).isDisabled(), true);
    const during = await runButton(page).boundingBox();
    await stored(page, ran("exited", { exitCode: 7, note: "Terminal closed" }));
    await card(page).getByText("Exited with code 7").waitFor();
    assert.equal(await runButton(page).isDisabled(), false);
    assert.deepEqual(await runButton(page).boundingBox(), during);
  }, { width: 390, height: 844 }));

void test("an orchestrator under a director says that its lanes work, as its Fleet row does", () => {
  const working = workingLanesFleet("lanes-working");
  const director = { ...working.agents.find((row) => row.name === laneOrchestrator)!, id: "release-director", name: "release-director", agentName: "release-director",
    role: "director" as const, sessionId: "session-release-director", occurrenceId: "release-director" };
  const under = { parentId: "name:release-director", parentRef: { kind: "name" as const, node: director.machine, name: director.name } };
  const snapshot = { ...working, agents: [director, ...working.agents.map((row) => (row.name === laneOrchestrator ? { ...row, ...under } : row))] };
  const ask: OperatorAsk = { ...storedAsk, body: `${laneOrchestrator} is waiting on you.` };
  return withPage({ route: "/operator-asks/ask_HOVER", askDetails: [ask], snapshot }, async (page) => {
    await page.locator(`a[data-agent-link="${laneOrchestrator}"]`).hover();
    await advance(page, 250);
    const doing = page.locator("[data-agent-popover][data-state=open] dd").last();
    assert.equal(await doing.textContent(), "idle · 2 lanes working");
  });
});

void test("a pull request link in an ask shows the same hover", () => {
  const ask: OperatorAsk = { ...storedAsk, body: "See #157.", githubRepo: "Owner/Name" };
  return withPage({ route: "/operator-asks/ask_HOVER", askDetails: [ask] }, async (page) => {
    await page.context().route(`**${GITHUB_PULL_REQUEST_PATH}`, (route) => route.fulfill({
      json: {
        outcome: "read", readAt: WHEN,
        pullRequest: { title: TITLE, state: "open", checks: { state: "passed", counts: { passed: 3, failed: 0, skipped: 0, running: 0 } }, reviewDecision: "approved" },
      },
    }));
    const link = page.locator(`a[href="${GITHUB_WEB_ORIGIN}/Owner/Name/pull/157"]`);
    await link.waitFor();
    assert.equal(await link.getAttribute("data-pull-request-link"), "Owner/Name#157");
    await link.hover();
    await advance(page, 250);
    const box = page.locator("[data-pull-request-popover][data-state=open]");
    await box.filter({ hasText: TITLE }).filter({ hasText: "Approved" }).filter({ hasText: "3 passed" }).waitFor();
  });
});
